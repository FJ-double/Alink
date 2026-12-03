package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const homeMarker = "Alink data directory v1\n"

type rootRule struct {
	Path   string `json:"path"`
	Read   *bool  `json:"read"`
	Write  bool   `json:"write"`
	Delete bool   `json:"delete"`
	Shell  bool   `json:"shell"`
	Agent  bool   `json:"agent"`
}

type hostConfig struct {
	snapshot  []byte
	Subagents json.RawMessage `json:"subagents"`
	Version   int             `json:"configVersion"`
	Server    struct {
		Host          string `json:"host"`
		Port          int    `json:"port"`
		PublicBaseURL string `json:"publicBaseUrl"`
	} `json:"server"`
	UI struct {
		Enabled *bool `json:"enabled"`
		Port    int   `json:"liteAdminPort"`
	} `json:"ui"`
	Storage struct {
		StateDir string `json:"stateDir"`
	} `json:"storage"`
	Workspaces struct {
		Roots     []string   `json:"allowedRoots"`
		Rules     []rootRule `json:"liteRootRules"`
		Worktrees string     `json:"worktreeRoot"`
	} `json:"workspaces"`
	Tools struct {
		Mode                         string   `json:"mode"`
		Allowed                      []string `json:"liteAllowedTools"`
		DangerouslySkipCommandReview bool     `json:"dangerouslySkipCommandReview"`
	} `json:"tools"`
	StaticTokens struct {
		Enabled bool `json:"enabled"`
	} `json:"staticTokens"`
}

func samePath(one, other string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(one, other)
	}
	return one == other
}

func loadHostConfig(home string) (hostConfig, error) {
	var cfg hostConfig
	if !filepath.IsAbs(home) {
		return cfg, errors.New("Alink home must be an absolute path")
	}
	physical, err := canonicalPath(home)
	if err != nil {
		return cfg, fmt.Errorf("resolve Alink home: %w", err)
	}
	root, err := os.OpenRoot(physical)
	if err != nil {
		return cfg, err
	}
	defer root.Close()
	marker, err := root.ReadFile(".alink-home")
	if err != nil || string(marker) != homeMarker {
		return cfg, errors.New("Alink data directory not initialized")
	}
	raw, err := root.ReadFile("config.jsonc")
	if err != nil {
		return cfg, fmt.Errorf("read Alink configuration: %w", err)
	}
	if err := parseJSONC(raw, &cfg); err != nil {
		return cfg, fmt.Errorf("parse Alink configuration: %w", err)
	}
	cfg.snapshot = raw
	if cfg.Version != 1 || cfg.Tools.Mode != "lite" {
		return cfg, errors.New("Refusing to open non-Alink configuration")
	}
	if cfg.Server.Host == "" {
		cfg.Server.Host = "127.0.0.1"
	}
	addr, err := netip.ParseAddr(cfg.Server.Host)
	if err != nil || !addr.IsLoopback() {
		return cfg, errors.New("The isolated prototype requires a loopback address")
	}
	if cfg.Server.Port < 1 || cfg.Server.Port > 65535 ||
		cfg.UI.Port < 1 || cfg.UI.Port > 65535 || cfg.Server.Port == cfg.UI.Port ||
		(cfg.UI.Enabled != nil && !*cfg.UI.Enabled) {
		return cfg, errors.New("Invalid Alink listener configuration")
	}
	for name, configured := range map[string]string{"state": cfg.Storage.StateDir, "worktrees": cfg.Workspaces.Worktrees} {
		expected := filepath.Join(physical, name)
		if !filepath.IsAbs(configured) || !samePath(filepath.Clean(configured), expected) {
			return cfg, errors.New("Alink state and worktree directories must remain inside its dedicated home")
		}
		if actual, err := canonicalPath(expected); err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				return cfg, err
			}
			// A missing directory is valid. A dangling link is not.
			if _, linkErr := os.Lstat(expected); !errors.Is(linkErr, fs.ErrNotExist) {
				return cfg, errors.New("Alink data directory could not be verified")
			}
		} else if !samePath(actual, expected) {
			return cfg, errors.New("Alink state and worktree directories must remain inside its dedicated home")
		}
	}
	return cfg, nil
}

// Keep comment length while stripping it, so JSON error positions remain useful.
func parseJSONC(data []byte, out any) error {
	text := append([]byte(nil), data...)
	for i := 0; i < len(text); i++ {
		switch {
		case text[i] == '"':
			for i++; i < len(text) && text[i] != '"'; i++ {
				if text[i] == '\\' {
					i++
				}
			}
		case i+1 < len(text) && text[i] == '/' && text[i+1] == '/':
			for ; i < len(text) && text[i] != '\r' && text[i] != '\n'; i++ {
				text[i] = ' '
			}
		case i+1 < len(text) && text[i] == '/' && text[i+1] == '*':
			end := strings.Index(string(text[i+2:]), "*/")
			if end < 0 {
				return errors.New("Unterminated JSONC block comment")
			}
			end += i + 4
			for ; i < end; i++ {
				if text[i] != '\r' && text[i] != '\n' {
					text[i] = ' '
				}
			}
			i--
		}
	}
	inString := false
	var previous byte
	for i := 0; i < len(text); i++ {
		switch {
		case inString && text[i] == '\\':
			i++
		case text[i] == '"':
			inString = !inString
			previous = '"'
		case !inString && !jsonSpace(text[i]):
			if text[i] == ',' && previous != 0 && !strings.ContainsRune("[{,:", rune(previous)) {
				next := i + 1
				for next < len(text) && jsonSpace(text[next]) {
					next++
				}
				if next < len(text) && (text[next] == ']' || text[next] == '}') {
					text[i] = ' '
					continue
				}
			}
			previous = text[i]
		}
	}
	return json.Unmarshal(text, out)
}

func jsonSpace(value byte) bool {
	return value == ' ' || value == '\t' || value == '\r' || value == '\n'
}
