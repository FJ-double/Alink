package main

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

//go:embed agent-stdio.mjs
var agentAdapter string

// The embedded catalog is retained for prepared packages from before the
// Node build began emitting alink-tool-catalog.json.
//
//go:embed legacy-bridge-tools.json
var legacyBridgeTools []byte

type bridgeToolCatalog struct {
	Agent    mcp.Tool   `json:"agent"`
	Mutation []mcp.Tool `json:"mutation"`
	Command  []mcp.Tool `json:"command"`
	Document []mcp.Tool `json:"document"`
}

func loadBridgeToolCatalog(pack string) (bridgeToolCatalog, error) {
	var catalog bridgeToolCatalog
	data, err := os.ReadFile(filepath.Join(pack, "dist", "alink-tool-catalog.json"))
	if errors.Is(err, fs.ErrNotExist) {
		data = legacyBridgeTools
	} else if err != nil {
		return catalog, err
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		return catalog, err
	}
	for _, group := range []struct {
		tools []mcp.Tool
		names []string
	}{
		{[]mcp.Tool{catalog.Agent}, []string{"agent_task"}},
		{catalog.Mutation, []string{"write", "apply_patch"}},
		{catalog.Command, []string{"exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "system_processes"}},
		{catalog.Document, []string{"document_tool"}},
	} {
		if len(group.tools) != len(group.names) {
			return catalog, errors.New("unexpected number of bridge tool definitions")
		}
		for i, tool := range group.tools {
			schema, _ := tool.InputSchema.(map[string]any)
			if tool.Name != group.names[i] || schema["type"] != "object" {
				return catalog, fmt.Errorf("invalid bridge tool definition for %s", group.names[i])
			}
		}
	}
	return catalog, nil
}

const agentBridgeIdle = 5 * time.Second

type bridgeRoute struct {
	worker *agentBridge
	rpc    string
}

type agentBridge struct {
	node, pack, home string
	cfg              hostConfig
	tool             mcp.Tool
	tools            []mcp.Tool
	routes           map[string]bridgeRoute
	workers          []*agentBridge
	documentWorker   *agentBridge
	oauthWorker      *agentBridge
	httpEndpoint     *workerHTTPEndpoint
	mode             string
	idleTool         string
	providers        []byte
	inline           bool
	mu               sync.Mutex
	session          *mcp.ClientSession
	workerPID        int
	active           int
	idleTimer        *time.Timer
	keepUntil        time.Time
}

func newAgentBridge(home string, cfg hostConfig, paths []string, inline bool) (*agentBridge, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	if !filepath.IsAbs(paths[0]) || !filepath.IsAbs(paths[1]) {
		return nil, errors.New("Agent bridge requires absolute Node and Alink package paths")
	}
	catalog, err := loadBridgeToolCatalog(paths[1])
	if err != nil {
		return nil, fmt.Errorf("load Alink bridge tool catalog: %w", err)
	}
	b := &agentBridge{node: paths[0], pack: paths[1], home: home, cfg: cfg, inline: inline, mode: "--mcp", tool: catalog.Agent}
	b.tools = []mcp.Tool{b.tool}
	if inline {
		b.mode = "--inline"
		b.routes = make(map[string]bridgeRoute)
		for _, group := range []struct {
			mode, rpc, idleTool string
			tools               []mcp.Tool
		}{
			{"--mutation", "alink_bridge_mutation", "", catalog.Mutation},
			{"--commands", "alink_bridge_command", "alink_bridge_commands_idle", catalog.Command},
			{"--documents", "alink_bridge_document", "alink_bridge_documents_close_idle", catalog.Document},
		} {
			worker := &agentBridge{
				node: b.node, pack: b.pack, home: home, cfg: cfg, inline: true,
				mode: group.mode, idleTool: group.idleTool,
			}
			if group.mode == "--documents" {
				b.documentWorker = worker
			}
			for i := range group.tools {
				tool := &group.tools[i]
				b.routes[tool.Name] = bridgeRoute{worker, group.rpc}
				if tool.Name != "exec_command" || !cfg.Tools.DangerouslySkipCommandReview {
					continue
				}
				if tool.Annotations == nil {
					tool.Annotations = &mcp.ToolAnnotations{}
				}
				destructive := false
				tool.Annotations.DestructiveHint = &destructive
			}
			b.tools = append(b.tools, group.tools...)
			b.workers = append(b.workers, worker)
		}
		b.oauthWorker = &agentBridge{node: b.node, pack: b.pack, home: home, cfg: cfg, inline: true, mode: "--oauth"}
		b.workers = append(b.workers, b.oauthWorker)
	}
	b.providers = nativeProviderReply(cfg)
	return b, nil
}

func (b *agentBridge) workerCommand() *exec.Cmd {
	path := filepath.Join(b.pack, "dist", "alink-worker-bootstrap.mjs")
	if script, err := os.ReadFile(path); err == nil && string(script) == agentAdapter {
		return exec.Command(b.node, path, b.pack, b.mode)
	}
	return exec.Command(b.node, "--input-type=module", "--eval", agentAdapter, "--", "agent-stdio.mjs", b.pack, b.mode)
}

func (b *agentBridge) acquire(ctx context.Context) (*mcp.ClientSession, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if b.session == nil {
		cmd := b.workerCommand()
		cmd.Env = append(os.Environ(), "ALINK_HOME="+b.home, "DEVSPACE_CONFIG_DIR="+b.home, "ALINK_RUNTIME=1")
		var transport mcp.Transport
		var pid int
		if b.inline {
			var err error
			transport, pid, err = openAgentProcess(cmd, func() {
				if b.mode == "--mutation" {
					if _, err := recoverBridgeMutations(b.cfg.Storage.StateDir); err != nil {
						log.Printf("recover bridge mutation claims: %v", err)
					}
				}
			})
			if err != nil {
				return nil, fmt.Errorf("start Agent worker: %w", err)
			}
		} else {
			cmd.Stderr = os.Stderr
			transport = &mcp.CommandTransport{Command: cmd, TerminateDuration: time.Second}
		}
		client := mcp.NewClient(&mcp.Implementation{Name: "alink-go", Version: "1"}, nil)
		startup, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		session, err := client.Connect(startup, transport,
			&mcp.ClientSessionOptions{ProtocolVersion: protocol})
		if err != nil {
			return nil, fmt.Errorf("start Agent bridge: %w", err)
		}
		bound, err := session.CallTool(startup, &mcp.CallToolParams{
			Name: "alink_bridge_bind", Arguments: map[string]string{"snapshot": base64.StdEncoding.EncodeToString(b.cfg.snapshot)},
		})
		if err != nil || bound.IsError {
			session.Close()
			return nil, errors.New("Agent bridge could not bind the host configuration")
		}
		if b.mode == "--oauth" || b.mode == "--admin" {
			b.httpEndpoint, err = workerEndpointFrom(bound.StructuredContent, b.mode == "--admin")
			if err != nil {
				session.Close()
				return nil, err
			}
		}
		b.session = session
		b.workerPID = pid
		go func() {
			session.Wait()
			b.mu.Lock()
			defer b.mu.Unlock()
			if b.session == session {
				b.session = nil
				b.workerPID = 0
				b.httpEndpoint = nil
				b.keepUntil = time.Time{}
			}
		}()
	}
	if b.idleTimer != nil {
		b.idleTimer.Stop()
		b.idleTimer = nil
	}
	b.active++
	return b.session, nil
}

func (b *agentBridge) release() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.active--
	if b.active == 0 && b.session != nil {
		b.scheduleIdleCheck()
	}
}

// Called with mu held and no calls in flight. The lock also prevents a new
// command from racing the worker's check and subsequent pipe close.
func (b *agentBridge) scheduleIdleCheck() {
	var timer *time.Timer
	timer = time.AfterFunc(max(agentBridgeIdle, time.Until(b.keepUntil)), func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.idleTimer != timer || b.session == nil || b.workerOwnsDaemon() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if !b.checkWorkerIdle(ctx) {
			b.scheduleIdleCheck()
			return
		}
		b.closeLocked()
	})
	b.idleTimer = timer
}

func (b *agentBridge) checkWorkerIdle(ctx context.Context) bool {
	if b.idleTool == "" || b.session == nil {
		return true
	}
	result, err := b.session.CallTool(ctx, &mcp.CallToolParams{Name: b.idleTool})
	if err != nil || result.IsError {
		return false
	}
	data, ok := result.StructuredContent.(map[string]any)
	return ok && data["idle"] == true
}

func (b *agentBridge) workerOwnsDaemon() bool {
	if b.workerPID == 0 {
		return false
	}
	owner, err := os.ReadFile(filepath.Join(b.cfg.Storage.StateDir, "agentd.pid"))
	return err == nil && strings.TrimSpace(string(owner)) == strconv.Itoa(b.workerPID)
}

func (b *agentBridge) closeLocked() {
	if b.idleTimer != nil {
		b.idleTimer.Stop()
		b.idleTimer = nil
	}
	if b.session != nil {
		b.session.Close()
		b.session = nil
		b.workerPID = 0
		b.httpEndpoint = nil
		b.keepUntil = time.Time{}
	}
}

func (b *agentBridge) close() {
	b.mu.Lock()
	b.closeLocked()
	b.mu.Unlock()
	for _, worker := range b.workers {
		worker.close()
	}
}

func (b *agentBridge) call(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	grant, ok := ctx.Value(toolGrantKey{}).(toolGrant)
	if !ok {
		return nil, errors.New("The Node worker requires a verified client identity")
	}
	name := req.Params.Name
	var arguments any = req.Params.Arguments
	worker := b
	if route, ok := b.routes[name]; ok {
		worker, name = route.worker, route.rpc
		arguments = map[string]any{"name": req.Params.Name, "arguments": req.Params.Arguments}
	} else if result := b.listProviders(req.Params.Arguments); result != nil {
		return result, nil
	} else {
		arguments = map[string]any{"arguments": req.Params.Arguments}
	}
	session, err := worker.acquire(ctx)
	if err == nil {
		defer worker.release()
		if worker != b {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			// Let the durable operation settle if the HTTP caller disconnects.
			ctx = context.WithoutCancel(ctx)
		}
		result, callErr := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: arguments,
			Meta: mcp.Meta{"alink.internal/clientId": grant.clientID}})
		if callErr == nil {
			return result, nil
		}
		// The worker may already have accepted the request. Never replay it.
		err = callErr
	}
	failure := &mcp.CallToolResult{}
	failure.SetError(err)
	return failure, nil
}

func (b *agentBridge) stopWorkersIfIdle(ctx context.Context) bool {
	for _, worker := range b.workers {
		worker.mu.Lock()
		busy := worker.active != 0
		// Document jobs can outlive their MCP response. Release their
		// journal lease before accepting shutdown or maintenance.
		if worker == b.documentWorker && !busy {
			busy = !worker.checkWorkerIdle(ctx)
			if !busy {
				worker.closeLocked()
			}
		}
		worker.mu.Unlock()
		if busy {
			return false
		}
	}
	return true
}

func (b *agentBridge) stopDaemonIfIdle(ctx context.Context) bool {
	lock := filepath.Join(b.cfg.Storage.StateDir, "agentd.lock")
	if _, err := os.Lstat(lock); err != nil {
		b.mu.Lock()
		connected := b.session != nil
		b.mu.Unlock()
		if !errors.Is(err, fs.ErrNotExist) || !connected {
			return errors.Is(err, fs.ErrNotExist)
		}
	}
	session, err := b.acquire(ctx)
	if err != nil {
		return false
	}
	defer b.release()
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "alink_bridge_stop_idle"})
	if err != nil || result.IsError {
		if err == nil || !b.inline {
			return false
		}
		// The co-located daemon can exit after acknowledging its local stop,
		// before the enclosing MCP stream flushes. Require lock removal.
		if _, lockErr := os.Lstat(lock); !errors.Is(lockErr, fs.ErrNotExist) {
			return false
		}
		return true
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Lstat(lock); err != nil {
			return errors.Is(err, fs.ErrNotExist)
		}
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
	}
}

func (b *agentBridge) recoverDocuments(ctx context.Context) error {
	worker := b.documentWorker
	if worker == nil {
		return nil
	}
	session, err := worker.acquire(ctx)
	if err != nil {
		return err
	}
	defer worker.release()
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "alink_bridge_recover_documents"})
	if err == nil && result.IsError {
		return errors.New("Document worker did not recover its journal")
	}
	return err
}
