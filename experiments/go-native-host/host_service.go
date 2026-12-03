package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

var errServiceBusy = errors.New("Tasks, claims or another service change are active.")

type hostRuntime struct {
	cfg       hostConfig
	bridge    *agentBridge
	claims    *workspaceClaims
	tokens    *sql.DB
	admission hostAdmission
	listener  net.Listener
	server    *http.Server
	started   time.Time
}

func openHostRuntime(home, version string, cfg hostConfig, paths []string, inline bool, failed chan<- error) (_ *hostRuntime, err error) {
	runtime := &hostRuntime{cfg: cfg}
	defer func() {
		if err != nil {
			runtime.close()
		}
	}()
	if err := checkInstallationSettled(cfg.Storage.StateDir); err != nil {
		return nil, err
	}
	mutationsRecovered, err := recoverBridgeMutations(cfg.Storage.StateDir)
	if err != nil {
		return nil, err
	}
	if runtime.bridge, err = newAgentBridge(home, cfg, paths, inline); err != nil {
		return nil, err
	}
	if cfg.StaticTokens.Enabled {
		runtime.tokens, err = openStateDB(cfg.Storage.StateDir, "static-tokens.sqlite", "ro")
		if err != nil {
			return nil, fmt.Errorf("open Alink static token database: %w", err)
		}
	}
	if runtime.claims, err = openWorkspaceClaims(cfg.Storage.StateDir); err != nil {
		return nil, err
	}
	if runtime.bridge != nil && runtime.bridge.documentWorker != nil {
		var hasDocumentClaims bool
		if err := runtime.claims.db.QueryRow("select exists(select 1 from alink_native_document_claims)").Scan(&hasDocumentClaims); err != nil {
			return nil, fmt.Errorf("check document claims: %w", err)
		}
		if hasDocumentClaims {
			probe, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			if err := runtime.bridge.recoverDocuments(probe); err != nil {
				log.Printf("recover document claims: %v", err)
			}
			cancel()
		}
	}
	runtime.admission.orphanMutation.Store(!mutationsRecovered)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": "alink"})
	})
	mux.Handle("/mcp", http.NewCrossOriginProtection().Handler(
		mcpEndpoint(cfg, version, runtime.tokens, runtime.claims, &runtime.admission, runtime.bridge)))
	if runtime.bridge != nil && runtime.bridge.oauthWorker != nil {
		runtime.bridge.oauthWorker.registerOAuthRoutes(mux, &runtime.admission)
	}

	runtime.listener, err = net.Listen("tcp", net.JoinHostPort(cfg.Server.Host, strconv.Itoa(cfg.Server.Port)))
	if err != nil {
		return nil, err
	}
	runtime.server = &http.Server{Handler: loopbackHandler(cfg.Server.Host, mux), ReadHeaderTimeout: 5 * time.Second}
	runtime.started = time.Now()
	go func() {
		if err := runtime.server.Serve(runtime.listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			select {
			case failed <- err:
			default:
			}
		}
	}()
	return runtime, nil
}

func (r *hostRuntime) close() {
	if r.server != nil {
		r.server.Close()
	}
	if r.listener != nil {
		r.listener.Close()
	}
	if r.bridge != nil {
		r.bridge.close()
	}
	if r.claims != nil {
		r.claims.close()
	}
	if r.tokens != nil {
		r.tokens.Close()
	}
}

func (r *hostRuntime) pause(ctx context.Context) bool {
	if !r.admission.stopIdle() {
		return false
	}
	recovered, err := recoverBridgeMutations(r.cfg.Storage.StateDir)
	if err != nil || !recovered || !r.claims.idle(ctx) || (r.bridge != nil && !r.bridge.stopWorkersIfIdle(ctx)) {
		r.admission.cancelStop()
		return false
	}
	const documentLease = "alink-document-lifecycle.sqlite"
	if _, err := os.Lstat(filepath.Join(r.cfg.Storage.StateDir, documentLease)); !errors.Is(err, os.ErrNotExist) {
		release, err := acquireSQLiteLease(r.cfg.Storage.StateDir, documentLease)
		if err != nil {
			r.admission.cancelStop()
			return false
		}
		release()
	}
	return true
}

func (r *hostRuntime) prepareStop(ctx context.Context) bool {
	if !r.pause(ctx) {
		return false
	}
	if r.bridge != nil && !r.bridge.stopDaemonIfIdle(ctx) {
		r.admission.cancelStop()
		return false
	}
	return true
}
func enabledHostTools(cfg hostConfig, bridge *agentBridge) []string {
	supported := slices.Clone(readTools)
	if bridge != nil {
		for _, tool := range bridge.tools {
			supported = append(supported, tool.Name)
		}
	}
	return visibleHostTools(cfg, supported, supported)
}

type hostService struct {
	home, version string
	initial       hostConfig
	paths         []string
	inline        bool
	probe         bool
	mu            sync.Mutex
	changing      atomic.Bool
	live          atomic.Pointer[hostRuntime]
	failed        chan error
}

func (s *hostService) state() string {
	if s.changing.Load() {
		return "changing"
	}
	if s.live.Load() != nil {
		return "running"
	}
	return "stopped"
}

func (s *hostService) change(ctx context.Context, action string) error {
	if !s.mu.TryLock() {
		return errServiceBusy
	}
	defer s.mu.Unlock()
	s.changing.Store(true)
	defer s.changing.Store(false)
	current := s.live.Load()
	if action == "start" && current != nil {
		return nil
	}
	var next hostConfig
	if action != "stop" {
		var err error
		if next, err = loadHostConfig(s.home); err != nil {
			return err
		}
		if next.UI.Port != s.initial.UI.Port || !samePath(next.Storage.StateDir, s.initial.Storage.StateDir) {
			return errors.New("Changing Alink service identity requires a host restart.")
		}
	}
	if current != nil {
		probe, cancel := context.WithTimeout(ctx, 8*time.Second)
		idle := current.prepareStop(probe)
		cancel()
		if !idle {
			return errServiceBusy
		}
		current.close()
		s.live.Store(nil)
	}
	if action == "stop" {
		return nil
	}
	if s.probe {
		next.Server.Port = 0
	}
	runtime, err := openHostRuntime(s.home, s.version, next, s.paths, s.inline, s.failed)
	if err != nil {
		return err
	}
	s.live.Store(runtime)
	return nil
}

func (s *hostService) holdSettings(ctx context.Context) (func(), error) {
	if !s.mu.TryLock() {
		return nil, errServiceBusy
	}
	current := s.live.Load()
	if current != nil && !current.pause(ctx) {
		s.mu.Unlock()
		return nil, errServiceBusy
	}
	return func() {
		if current != nil {
			current.admission.cancelStop()
		}
		s.mu.Unlock()
	}, nil
}
