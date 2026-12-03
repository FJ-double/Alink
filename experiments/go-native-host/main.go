package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const protocol = "2025-11-25"
const toolNotAllowed = "Tool is not allowed for this token"

var rootsSchema = json.RawMessage(`{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{}}`)
var readSchema = json.RawMessage(`{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema",
	"properties":{"path":{"type":"string"},"offset":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991},
	"limit":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991}},"required":["path"]}`)

type readArguments struct {
	Path   string `json:"path"`
	Offset *int64 `json:"offset,omitempty"`
	Limit  *int64 `json:"limit,omitempty"`
}

func readTool(ctx context.Context, cfg hostConfig, claims *workspaceClaims, args readArguments) (*mcp.CallToolResult, error) {
	offset, limit := int64(1), int64(2000)
	if args.Offset != nil {
		offset = *args.Offset
	}
	if args.Limit != nil {
		limit = *args.Limit
	}
	file, err := openAuthorizedFile(cfg, args.Path)
	if err != nil {
		return nil, err
	}
	claim, err := claims.acquire(ctx, filepath.Dir(file.path))
	if err != nil {
		file.Close()
		return nil, err
	}
	content, err := readFileContent(file, args.Path, offset, limit)
	if err := errors.Join(err, file.Close(), claims.release(claim)); err != nil {
		return nil, err
	}
	var body mcp.Content
	if content.Type == "image" {
		data, err := base64.StdEncoding.DecodeString(*content.Data)
		if err != nil {
			return nil, err
		}
		body = &mcp.ImageContent{Data: data, MIMEType: content.MIMEType}
	} else {
		body = &mcp.TextContent{Text: *content.Text}
	}
	return &mcp.CallToolResult{Content: []mcp.Content{body}}, nil
}

func mcpServer(cfg hostConfig, version string, toolNames []string, claims *workspaceClaims, bridge *agentBridge) *mcp.Server {
	server := mcp.NewServer(&mcp.Implementation{Name: "alink", Title: "Alink", Version: version,
		Description: "Direct tools for authorized local directories."}, &mcp.ServerOptions{
		Instructions:              "Discover authorized directories with list_roots. Use absolute paths with read.",
		Capabilities:              &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{ListChanged: true}},
		SupportedProtocolVersions: []string{protocol},
		// The local tool catalog fits in a single page before applying grants.
		PageSize: len(toolNames),
	})
	annotation := &mcp.ToolAnnotations{ReadOnlyHint: true}
	if slices.Contains(toolNames, "list_directory") {
		mcp.AddTool(server, &mcp.Tool{Name: "list_directory",
			Description: "List a page of entries in an authorized absolute directory.",
			InputSchema: directorySchema, Annotations: annotation},
			func(ctx context.Context, _ *mcp.CallToolRequest, input directoryArguments) (*mcp.CallToolResult, any, error) {
				result, err := listDirectoryTool(ctx, cfg, claims, input)
				return result, nil, err
			})
	}
	if slices.Contains(toolNames, "list_roots") {
		mcp.AddTool(server, &mcp.Tool{Name: "list_roots", Description: "List directories authorized by the local owner.",
			InputSchema: rootsSchema, Annotations: annotation},
			func(_ context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
				listing, err := listHostRoots(cfg)
				if err != nil {
					return nil, nil, err
				}
				var value any = listing.Roots
				if listing.Permissions != nil {
					value = listing
				}
				data, err := json.Marshal(value)
				if err != nil {
					return nil, nil, err
				}
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(data)}},
					StructuredContent: listing}, nil, nil
			})
	}
	if slices.Contains(toolNames, "read") {
		mcp.AddTool(server, &mcp.Tool{Name: "read",
			Description: "Read an authorized absolute file path. Use offset and limit for line ranges.",
			InputSchema: readSchema, Annotations: annotation},
			func(ctx context.Context, _ *mcp.CallToolRequest, input readArguments) (*mcp.CallToolResult, any, error) {
				result, err := readTool(ctx, cfg, claims, input)
				return result, nil, err
			})
	}
	if slices.Contains(toolNames, "search") {
		mcp.AddTool(server, &mcp.Tool{Name: "search",
			Description: "Search literal text in selected UTF-8 files under authorized cwd. Use list_directory to discover files.",
			InputSchema: searchSchema, Annotations: annotation},
			func(ctx context.Context, req *mcp.CallToolRequest, input searchArguments) (*mcp.CallToolResult, any, error) {
				result, err := searchTool(ctx, cfg, claims, input, req.Params.Arguments)
				return result, nil, err
			})
	}
	if bridge != nil {
		for _, tool := range bridge.tools {
			if slices.Contains(toolNames, tool.Name) {
				server.AddTool(&tool, bridge.call)
			}
		}
	}
	server.AddReceivingMiddleware(withToolGrants)
	return server
}

type toolGrantKey struct{}

func withToolGrants(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		grant, _ := ctx.Value(toolGrantKey{}).(toolGrant)
		if call, ok := req.(*mcp.CallToolRequest); ok && call.Params != nil &&
			!slices.Contains(grant.tools, call.Params.Name) {
			return nil, &jsonrpc.Error{Code: -32003, Message: toolNotAllowed}
		}
		result, err := next(ctx, method, req)
		if listed, ok := result.(*mcp.ListToolsResult); ok && err == nil {
			listed.Tools = slices.DeleteFunc(listed.Tools, func(tool *mcp.Tool) bool {
				return !slices.Contains(grant.tools, tool.Name)
			})
		}
		return result, err
	}
}

type hostAdmission struct {
	mu             sync.Mutex
	active         int
	stopping       bool
	orphanMutation atomic.Bool
}

func (a *hostAdmission) enter() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stopping {
		return false
	}
	a.active++
	return true
}

func (a *hostAdmission) leave() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.active--
}

func (a *hostAdmission) stopIdle() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.active != 0 || a.stopping {
		return false
	}
	a.stopping = true
	return true
}

func (a *hostAdmission) cancelStop() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stopping = false
}

func bearer(request *http.Request) string {
	scheme, token, _ := strings.Cut(request.Header.Get("Authorization"), " ")
	if strings.EqualFold(scheme, "Bearer") {
		return strings.TrimSpace(token)
	}
	return ""
}

func acceptsStream(header string) bool {
	var jsonOK, sseOK bool
	for value := range strings.SplitSeq(header, ",") {
		kind, params, err := mime.ParseMediaType(value)
		if err != nil || params["q"] == "0" {
			continue
		}
		jsonOK = jsonOK || kind == "application/json" || kind == "application/*" || kind == "*/*"
		sseOK = sseOK || kind == "text/event-stream" || kind == "text/*" || kind == "*/*"
	}
	return jsonOK && sseOK
}

func writeJSON(w http.ResponseWriter, status int, result any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(result)
}

func rpcError(w http.ResponseWriter, status, code int, message string) {
	writeJSON(w, status, map[string]any{"jsonrpc": "2.0", "id": nil,
		"error": map[string]any{"code": code, "message": message}})
}

func conflictingPatchAliases(raw json.RawMessage) bool {
	var args map[string]any
	if json.Unmarshal(raw, &args) != nil {
		return false
	}
	for _, names := range [][2]string{{"workspaceId", "workspace_id"}, {"workRunId", "work_run_id"}} {
		legacy, old := args[names[0]]
		canonical, current := args[names[1]]
		if old && current && !reflect.DeepEqual(legacy, canonical) {
			return true
		}
	}
	return false
}

func mcpEndpoint(cfg hostConfig, version string, tokens *sql.DB, claims *workspaceClaims, admission *hostAdmission, bridge *agentBridge) http.HandlerFunc {
	enabled := enabledHostTools(cfg, bridge)
	server := mcpServer(cfg, version, enabled, claims, bridge)
	stream := mcp.NewStreamableHTTPHandler(func(_ *http.Request) *mcp.Server {
		return server
	}, &mcp.StreamableHTTPOptions{Stateless: true})
	challenge := "Bearer"
	var oauth *agentBridge
	if bridge != nil && bridge.oauthWorker != nil {
		oauth = bridge.oauthWorker
		challenge = cfg.oauthChallenge()
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if !admission.enter() {
			http.Error(w, "Alink is stopping.", http.StatusServiceUnavailable)
			return
		}
		defer admission.leave()
		token := bearer(r)
		var grants toolGrant
		if oauth != nil && token != "" && !strings.HasPrefix(token, staticPrefix) {
			clientID, verified := oauth.verifyOAuth(w, r, token)
			if !verified {
				return
			}
			grants = toolGrant{clientID: clientID, tools: enabled}
		} else {
			var err error
			grants, err = staticToolGrants(r.Context(), tokens, token)
			if err != nil {
				w.Header().Set("WWW-Authenticate", challenge)
				rpcError(w, http.StatusUnauthorized, -32001, "Unauthorized")
				return
			}
		}
		if admission.orphanMutation.Load() {
			recovered, err := recoverBridgeMutations(cfg.Storage.StateDir)
			if err != nil {
				http.Error(w, "Could not recover interrupted Alink mutation claims.", http.StatusServiceUnavailable)
				return
			}
			if recovered {
				admission.orphanMutation.Store(false)
			}
		}
		grants.tools = visibleHostTools(cfg, grants.tools, enabled)
		if r.Method == http.MethodPost {
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024*1024))
			r.Body.Close()
			if err != nil {
				http.Error(w, "Unable to read MCP request.", http.StatusBadRequest)
				return
			}
			var request struct {
				Method string `json:"method"`
				Params struct {
					Name      string          `json:"name"`
					Arguments json.RawMessage `json:"arguments"`
				} `json:"params"`
			}
			if json.Unmarshal(body, &request) == nil && request.Method == "tools/call" && request.Params.Name != "" {
				name := request.Params.Name
				if (name == "write" || name == "apply_patch" || name == "document_tool") && len(body) > 100*1024 {
					http.Error(w, "Request entity too large.", http.StatusRequestEntityTooLarge)
					return
				}
				if name == "apply_patch" && conflictingPatchAliases(request.Params.Arguments) {
					rpcError(w, http.StatusBadRequest, -32602, "Conflicting legacy and canonical tool fields; no operation was performed.")
					return
				}
				if !slices.Contains(grants.tools, name) {
					rpcError(w, http.StatusForbidden, -32003, toolNotAllowed)
					return
				}
			}
			if !acceptsStream(r.Header.Get("Accept")) {
				http.Error(w, "Accept must include JSON and SSE.", http.StatusNotAcceptable)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		ctx := context.WithValue(r.Context(), toolGrantKey{}, grants)
		stream.ServeHTTP(w, r.WithContext(ctx))
	}
}

func loopbackHandler(host string, handler http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			name = strings.Trim(r.Host, "[]")
		}
		if name != host && name != "127.0.0.1" && name != "::1" && !strings.EqualFold(name, "localhost") {
			http.Error(w, "Invalid Host header.", http.StatusForbidden)
			return
		}
		handler.ServeHTTP(w, r)
	})
}

func serve(home, version string, agentPaths []string, inlineAgent, probe bool) error {
	cfg, err := loadHostConfig(home)
	if err != nil {
		return err
	}
	releaseLifecycle, err := acquireSQLiteLease(cfg.Storage.StateDir, "alink-lifecycle.sqlite")
	if err != nil {
		return fmt.Errorf("acquire Alink lifecycle lease: %w", err)
	}
	defer releaseLifecycle()
	owner, err := readHostOwner(home)
	if err != nil {
		return err
	}
	service := &hostService{home: home, version: version, initial: cfg, paths: agentPaths,
		inline: inlineAgent, probe: probe, failed: make(chan error, 1)}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	var adminWorker *agentBridge
	if inlineAgent && len(agentPaths) == 2 {
		adminWorker = &agentBridge{node: agentPaths[0], pack: agentPaths[1], home: home,
			cfg: cfg, inline: true, mode: "--admin"}
		defer adminWorker.close()
	}
	adminPort := cfg.UI.Port
	if probe {
		adminPort = 0
	}
	adminListener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(adminPort)))
	if err != nil {
		return err
	}
	defer adminListener.Close()
	if err := service.change(ctx, "start"); err != nil {
		return err
	}
	admin := newHostAdmin(service, adminWorker, owner, stop)
	adminHTTP := &http.Server{Handler: loopbackHandler("127.0.0.1", http.NewCrossOriginProtection().Handler(admin)), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := adminHTTP.Serve(adminListener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			select {
			case service.failed <- err:
			default:
			}
		}
	}()
	if probe {
		check, cancel := context.WithTimeout(ctx, 8*time.Second)
		err = verifyInstalledListeners(check, service.live.Load().listener.Addr().String(), adminListener.Addr().String(), owner)
		cancel()
	} else {
		select {
		case <-ctx.Done():
		case err = <-service.failed:
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	adminErr := adminHTTP.Shutdown(shutdown)
	if adminErr != nil {
		adminHTTP.Close()
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if runtime := service.live.Load(); runtime != nil {
		err = errors.Join(err, runtime.server.Shutdown(shutdown))
		runtime.close()
	}
	return errors.Join(err, adminErr)
}

func main() {
	args := os.Args[1:]
	if len(args) == 1 && args[0] == "print-agent-cache-directory" {
		fmt.Println(".agent-compile-cache")
		return
	}
	if len(args) == 1 && args[0] == "print-worker-script" {
		if _, err := os.Stdout.WriteString(agentAdapter); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(args) == 1 && (args[0] == "serve-installed" || args[0] == "verify-installed") {
		if err := serveInstalled(args[0] == "verify-installed"); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(args) == 0 || args[0] != "serve" || (len(args) != 1 && (len(args) != 4 || args[1] != "--agent" && args[1] != "--agent-inline")) {
		log.Fatal("Usage: ALINK_HOME=/absolute/isolated/data alink-native-host-study serve [--agent|--agent-inline <node> <node-package>]")
	}
	var agentPaths []string
	inlineAgent := false
	if len(args) == 4 {
		agentPaths = args[2:]
		inlineAgent = args[1] == "--agent-inline"
	}
	if err := serve(os.Getenv("ALINK_HOME"), "0.1.1-dev.2", agentPaths, inlineAgent, false); err != nil {
		log.Fatal(err)
	}
}
