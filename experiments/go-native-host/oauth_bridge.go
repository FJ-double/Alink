package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"time"
)

const oauthVerifyPath = "/alink-internal/verify"
const oauthCapabilityHeader = "X-Alink-OAuth-Bridge"
const oauthResourceMetadataPath = "/.well-known/oauth-protected-resource/mcp"

// A dedicated transport stays on the loopback hop and never uses an
// environment proxy. No client-provided destination is used.
var oauthTransport = &http.Transport{}
var oauthClient = &http.Client{
	Transport: oauthTransport,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

type workerHTTPEndpoint struct {
	url   *url.URL
	key   string
	proxy *httputil.ReverseProxy
}

func workerEndpointFrom(content any, preserveHost bool) (*workerHTTPEndpoint, error) {
	data, _ := content.(map[string]any)
	number, _ := data["port"].(json.Number)
	port, err := number.Int64()
	key, _ := data["key"].(string)
	if err != nil || port < 1 || port > 65535 || len(key) != 43 {
		return nil, errors.New("invalid Node worker endpoint")
	}
	endpoint := &workerHTTPEndpoint{url: &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port)))}, key: key}
	endpoint.proxy = &httputil.ReverseProxy{
		Transport: oauthTransport,
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(endpoint.url)
			if preserveHost {
				request.Out.Host = request.In.Host
			}
			request.Out.Header.Set(oauthCapabilityHeader, endpoint.key)
		},
	}
	return endpoint, nil
}

func (b *agentBridge) acquireHTTP(ctx context.Context) (*workerHTTPEndpoint, error) {
	session, err := b.acquire(ctx)
	if err != nil {
		return nil, err
	}
	b.mu.Lock()
	endpoint := b.httpEndpoint
	if b.session != session {
		endpoint = nil
	}
	b.mu.Unlock()
	if endpoint == nil {
		b.release()
		return nil, errors.New("Node worker stopped during startup")
	}
	return endpoint, nil
}

func (b *agentBridge) registerOAuthRoutes(mux *http.ServeMux, admission *hostAdmission) {
	for _, path := range []string{"/authorize", "/token", "/register", "/revoke",
		"/.well-known/oauth-authorization-server", oauthResourceMetadataPath} {
		handler := func(w http.ResponseWriter, r *http.Request) {
			if !admission.enter() {
				http.Error(w, "Alink is stopping.", http.StatusServiceUnavailable)
				return
			}
			defer admission.leave()
			endpoint, err := b.acquireHTTP(r.Context())
			if err != nil {
				http.Error(w, "Alink OAuth is unavailable.", http.StatusBadGateway)
				return
			}
			defer func() {
				b.retainOAuthState(path, r.Method, w.Header().Get("RateLimit-Reset"))
				b.release()
			}()
			endpoint.proxy.ServeHTTP(w, r)
		}
		mux.HandleFunc(path, handler)
		mux.HandleFunc(path+"/{$}", handler)
	}
}

func (b *agentBridge) retainOAuthState(path, method, reset string) {
	// The Node router retains rate-limit buckets for 15 minutes and
	// registration buckets for one hour. Authorization codes live for 5 minutes.
	var window time.Duration
	switch {
	case path == "/register" && method == http.MethodPost:
		window = time.Hour
	case path == "/authorize" && (method == http.MethodGet || method == http.MethodPost),
		(path == "/token" || path == "/revoke") && method == http.MethodPost:
		window = 15 * time.Minute
	}
	if window != 0 {
		// The SDK rounds the remaining bucket lifetime up to seconds. A
		// later request in the same bucket does not start a new window.
		if seconds, err := strconv.ParseInt(reset, 10, 32); err == nil && seconds >= 0 &&
			seconds <= int64(window/time.Second) {
			window = time.Duration(seconds) * time.Second
		}
		b.mu.Lock()
		if deadline := time.Now().Add(window); b.keepUntil.Before(deadline) {
			b.keepUntil = deadline
		}
		b.mu.Unlock()
	}
}

func (b *agentBridge) verifyOAuth(w http.ResponseWriter, r *http.Request, token string) (string, bool) {
	endpoint, err := b.acquireHTTP(r.Context())
	if err != nil {
		http.Error(w, "Alink OAuth is unavailable.", http.StatusBadGateway)
		return "", false
	}
	defer b.release()
	target := *endpoint.url
	target.Path = oauthVerifyPath
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target.String(), nil)
	if err != nil {
		http.Error(w, "Alink OAuth is unavailable.", http.StatusBadGateway)
		return "", false
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set(oauthCapabilityHeader, endpoint.key)
	response, err := oauthClient.Do(req)
	if err != nil {
		http.Error(w, "Alink OAuth is unavailable.", http.StatusBadGateway)
		return "", false
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		for _, header := range []string{"WWW-Authenticate", "Content-Type"} {
			if value := response.Header.Get(header); value != "" {
				w.Header().Set(header, value)
			}
		}
		w.WriteHeader(response.StatusCode)
		io.Copy(w, response.Body)
		return "", false
	}
	var verified struct {
		ClientID string `json:"client_id"`
	}
	if err := json.NewDecoder(response.Body).Decode(&verified); err != nil || verified.ClientID == "" {
		http.Error(w, "Alink OAuth is unavailable.", http.StatusBadGateway)
		return "", false
	}
	return verified.ClientID, true
}

func (cfg hostConfig) oauthChallenge() string {
	base := cfg.Server.PublicBaseURL
	if base == "" {
		base = "http://" + net.JoinHostPort(cfg.Server.Host, strconv.Itoa(cfg.Server.Port))
	}
	resource, err := url.Parse(base)
	if err != nil || resource.Host == "" || (resource.Scheme != "http" && resource.Scheme != "https") {
		return "Bearer"
	}
	resource.User = nil
	return `Bearer resource_metadata="` + resource.ResolveReference(&url.URL{Path: oauthResourceMetadataPath}).String() + `"`
}
