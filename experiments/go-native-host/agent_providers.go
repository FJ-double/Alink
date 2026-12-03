package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Generated from the Node devspaceConfigSchema input schema.
//
//go:embed agent-provider-config.schema.json
var providerConfigSchemaJSON []byte

type agentProviderInfo struct {
	ID        string `json:"id"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	WriteMode string `json:"write_mode,omitempty"`
}

// Configurations outside the shared schema or with Node-only refinements use
// the original Node handler.
func nativeProviderReply(cfg hostConfig) []byte {
	var raw map[string]any
	var schema jsonschema.Schema
	if parseJSONC(cfg.snapshot, &raw) != nil || json.Unmarshal(providerConfigSchemaJSON, &schema) != nil {
		return nil
	}
	validation, err := schema.Resolve(nil)
	if err != nil || validation.Validate(raw) != nil {
		return nil
	}
	var config struct {
		Enabled   bool `json:"enabled"`
		Providers []struct {
			agentProviderInfo
			Enabled bool            `json:"enabled"`
			Mode    string          `json:"writeMode"`
			Handoff json.RawMessage `json:"historyHandoff"`
			Limits  json.RawMessage `json:"reasoningLimits"`
		} `json:"providers"`
	}
	if len(cfg.Subagents) != 0 && json.Unmarshal(cfg.Subagents, &config) != nil {
		return nil
	}
	payload := struct {
		Providers []agentProviderInfo `json:"providers"`
	}{Providers: []agentProviderInfo{}}
	seen := make(map[string]bool, len(config.Providers))
	for _, entry := range config.Providers {
		if seen[entry.ID] || entry.Handoff != nil || entry.Limits != nil ||
			strings.TrimSpace(entry.Model) != entry.Model || strings.TrimSpace(entry.Effort) != entry.Effort ||
			strings.ContainsAny(entry.Model+entry.Effort, "\ufeff") {
			return nil
		}
		seen[entry.ID] = true
		if config.Enabled && entry.Enabled {
			info := entry.agentProviderInfo
			info.WriteMode = entry.Mode
			payload.Providers = append(payload.Providers, info)
		}
	}
	body, _ := json.Marshal(payload)
	return body
}

// Ordinary local paths use the same path resolution as the read tool. Delegate
// UNC, WSL, and ambiguous spellings to the existing Node implementation.
func nativeProviderPath(path string) bool {
	if !filepath.IsAbs(path) || strings.TrimSpace(path) != path {
		return false
	}
	volume := filepath.VolumeName(path)
	if runtime.GOOS == "windows" {
		if len(volume) != 2 || volume[1] != ':' {
			return false
		}
		for _, character := range path {
			if character > 127 {
				return false
			}
		}
	}
	clean := filepath.Clean(path)[len(volume):]
	for part := range strings.SplitSeq(clean, string(filepath.Separator)) {
		if strings.HasPrefix(part, "..") {
			return false
		}
	}
	return true
}

func (b *agentBridge) listProviders(arguments json.RawMessage) *mcp.CallToolResult {
	if b.providers == nil {
		return nil
	}
	var input map[string]string
	if json.Unmarshal(arguments, &input) != nil || len(input) != 2 || input["action"] != "providers" ||
		!nativeProviderPath(input["cwd"]) {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(b.home, "config.jsonc"))
	if err != nil || !bytes.Equal(b.cfg.snapshot, raw) {
		result := &mcp.CallToolResult{}
		result.SetError(errors.New("Alink config changed; restart the isolated host"))
		return result
	}
	for _, root := range b.cfg.Workspaces.Roots {
		if !nativeProviderPath(root) {
			return nil
		}
	}
	for _, rule := range b.cfg.Workspaces.Rules {
		if !nativeProviderPath(rule.Path) {
			return nil
		}
	}
	path, _, err := authorizeWorkspacePath(b.cfg, input["cwd"], "agent", func(rule rootRule) bool { return rule.Agent })
	if err != nil || !nativeProviderPath(path) {
		return nil
	}
	info, err := os.Stat(path)
	if err != nil || !info.IsDir() {
		return nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(b.providers)}}}
}
