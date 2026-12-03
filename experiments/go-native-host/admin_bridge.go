package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func readHostOwner(home string) (string, error) {
	root, err := os.OpenRoot(home)
	if err != nil {
		return "", err
	}
	defer root.Close()
	data, err := root.ReadFile("auth.json")
	if err != nil {
		return "", err
	}
	var auth struct {
		OwnerToken string `json:"ownerToken"`
	}
	if err := json.Unmarshal(data, &auth); err != nil || auth.OwnerToken == "" {
		return "", errors.New("Alink owner token is unavailable")
	}
	return auth.OwnerToken, nil
}

func (s *hostService) adminProjection() map[string]any {
	cfg := s.initial
	roots, allowed := []string{}, []string{}
	var listener, uptime any
	restart := true
	if current := s.live.Load(); current != nil {
		cfg = current.cfg
		roots, allowed = append(roots, cfg.Workspaces.Roots...), enabledHostTools(cfg, current.bridge)
		listener = map[string]any{"host": cfg.Server.Host, "port": cfg.Server.Port}
		uptime = time.Since(current.started).Seconds()
		raw, err := os.ReadFile(filepath.Join(s.home, "config.jsonc"))
		restart = err != nil || !bytes.Equal(raw, cfg.snapshot)
	}
	base := cfg.Server.PublicBaseURL
	if base == "" {
		base = "http://" + net.JoinHostPort(cfg.Server.Host, strconv.Itoa(cfg.Server.Port))
	}
	mcpURL := base
	if parsed, err := url.Parse(base); err == nil {
		mcpURL = parsed.ResolveReference(&url.URL{Path: "/mcp"}).String()
	}
	return map[string]any{"version": s.version, "state": s.state(), "restartRequired": restart,
		"listener": listener, "uptimeSeconds": uptime,
		"active": map[string]any{"mcpUrl": mcpURL, "roots": roots, "allowedTools": allowed,
			"staticTokensEnabled": cfg.StaticTokens.Enabled}}
}

func newHostAdmin(s *hostService, worker *agentBridge, owner string, stop func()) http.Handler {
	mux := http.NewServeMux()
	var closing atomic.Bool
	authorized := func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+r.Host {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return false
		}
		value := r.Header.Get("Authorization")
		if !strings.HasPrefix(value, "Bearer ") || subtle.ConstantTimeCompare([]byte(value[7:]), []byte(owner)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Owner authentication required."})
			return false
		}
		if closing.Load() {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "Alink is shutting down."})
			return false
		}
		return true
	}
	changeError := func(w http.ResponseWriter, err error) {
		if errors.Is(err, errServiceBusy) {
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error(), "state": s.state()})
			return
		}
		log.Printf("Alink service change: %v", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Service change failed; inspect local logs and settings.", "state": s.state()})
	}
	mux.HandleFunc("POST /api/shutdown", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(w, r) {
			return
		}
		if !closing.CompareAndSwap(false, true) {
			changeError(w, errServiceBusy)
			return
		}
		if err := s.change(context.WithoutCancel(r.Context()), "stop"); err != nil {
			closing.Store(false)
			changeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"stopped": true})
		stop()
	})
	if worker == nil {
		return mux
	}
	mux.HandleFunc("POST /api/service", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(w, r) {
			return
		}
		var input struct{ Action string }
		body := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024))
		body.DisallowUnknownFields()
		if err := body.Decode(&input); err != nil || body.Decode(new(any)) != io.EOF ||
			(input.Action != "start" && input.Action != "stop" && input.Action != "restart") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid configuration fields."})
			return
		}
		if err := s.change(context.WithoutCancel(r.Context()), input.Action); err != nil {
			changeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"state": s.state()})
	})
	relay := func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" && !authorized(w, r) {
			return
		}
		if r.Method == http.MethodPut {
			data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256*1024))
			r.Body.Close()
			if err != nil {
				http.Error(w, "Unable to read settings.", http.StatusBadRequest)
				return
			}
			// Keep the admission gate closed until the Node settings write
			// finishes, even if its browser stops waiting for the reply.
			r = r.WithContext(context.WithoutCancel(r.Context()))
			r.Body = io.NopCloser(bytes.NewReader(data))
			probe, cancel := context.WithTimeout(r.Context(), 8*time.Second)
			release, err := s.holdSettings(probe)
			cancel()
			if err != nil {
				changeError(w, err)
				return
			}
			defer release()
		}
		endpoint, err := worker.acquireHTTP(r.Context())
		if err != nil {
			http.Error(w, "Alink management is unavailable.", http.StatusBadGateway)
			return
		}
		defer worker.release()
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
			(r.URL.Path == "/api/settings" || r.URL.Path == "/api/runtime") {
			projection, err := json.Marshal(s.adminProjection())
			if err != nil {
				http.Error(w, "Alink management state is unavailable.", http.StatusBadGateway)
				return
			}
			r.Header.Set("X-Alink-Admin-Runtime", base64.StdEncoding.EncodeToString(projection))
		}
		endpoint.proxy.ServeHTTP(w, r)
	}
	for _, pattern := range []string{"GET /{$}", "GET /api/settings", "PUT /api/settings", "GET /api/runtime",
		"POST /api/tokens", "DELETE /api/tokens/{id}"} {
		mux.HandleFunc(pattern, relay)
	}
	return mux
}
