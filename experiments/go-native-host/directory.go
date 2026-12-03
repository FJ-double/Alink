package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var directorySchema = json.RawMessage(`{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema",
	"properties":{"path":{"type":"string"},"offset":{"type":"integer","minimum":0,"maximum":9007199254740991,"default":0},
	"limit":{"type":"integer","exclusiveMinimum":0,"maximum":500,"default":100}},"required":["path"]}`)

type directoryArguments struct {
	Path   string `json:"path"`
	Offset *int64 `json:"offset,omitempty"`
	Limit  *int64 `json:"limit,omitempty"`
}

type directoryEntry struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type directoryPage struct {
	Entries    []directoryEntry `json:"entries"`
	NextOffset *int             `json:"next_offset"`
}

func listDirectoryTool(ctx context.Context, cfg hostConfig, claims *workspaceClaims, args directoryArguments) (*mcp.CallToolResult, error) {
	offset, limit := int64(0), int64(100)
	if args.Offset != nil {
		offset = *args.Offset
	}
	if args.Limit != nil {
		limit = *args.Limit
	}
	dir, err := openAuthorizedPath(cfg, args.Path, true)
	if err != nil {
		return nil, err
	}
	claim, err := claims.acquire(ctx, dir.path)
	if err != nil {
		dir.Close()
		return nil, err
	}
	page, err := readDirectoryPage(dir, offset, limit)
	if err := errors.Join(err, dir.Close(), claims.release(claim)); err != nil {
		return nil, err
	}
	var text strings.Builder
	encoder := json.NewEncoder(&text)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(page); err != nil {
		return nil, err
	}
	return &mcp.CallToolResult{
		Content:           []mcp.Content{&mcp.TextContent{Text: strings.TrimSuffix(text.String(), "\n")}},
		StructuredContent: page,
	}, nil
}

func readDirectoryPage(dir *authorizedFile, offset, limit int64) (directoryPage, error) {
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return directoryPage{}, err
	}
	total := int64(len(entries))
	start := min(offset, total)
	end := min(start+limit, total)
	page := directoryPage{Entries: make([]directoryEntry, 0, end-start)}
	if end < total {
		next := int(end)
		page.NextOffset = &next
	}
	if start == end {
		return page, nil
	}
	type sortableEntry struct {
		entry fs.DirEntry
		name  string
		key   []uint16
	}
	sorted := make([]sortableEntry, len(entries))
	for i, entry := range entries {
		name := entry.Name()
		if !utf8.ValidString(name) {
			name = nodeUTF8([]byte(name))
		}
		sorted[i] = sortableEntry{entry: entry, name: name, key: utf16.Encode([]rune(name))}
	}
	slices.SortStableFunc(sorted, func(a, b sortableEntry) int {
		return slices.Compare(a.key, b.key)
	})
	for _, entry := range sorted[start:end] {
		page.Entries = append(page.Entries, directoryEntry{Name: entry.name, Type: directoryEntryType(dir.path, entry.entry)})
	}
	return page, nil
}

func directoryEntryType(path string, entry fs.DirEntry) string {
	mode := entry.Type()
	if mode&fs.ModeSymlink != 0 {
		return "link"
	}
	if runtime.GOOS == "windows" && mode&fs.ModeIrregular != 0 {
		// Go marks junctions irregular. Node exposes them as links.
		if _, err := os.Readlink(filepath.Join(path, entry.Name())); err == nil {
			return "link"
		}
	}
	if mode.IsDir() {
		return "directory"
	}
	if mode.IsRegular() {
		return "file"
	}
	return "other"
}
