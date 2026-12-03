package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var searchSchema = json.RawMessage(`{"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema",
	"properties":{"cwd":{"type":"string"},"paths":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"string","minLength":1}},
	"query":{"type":"string","minLength":1,"maxLength":500},"limit":{"type":"integer","exclusiveMinimum":0,"maximum":100,"default":50}},
	"required":["cwd","paths","query"]}`)

type searchArguments struct {
	CWD   string   `json:"cwd"`
	Paths []string `json:"paths"`
	Query string   `json:"query"`
	Limit *int     `json:"limit,omitempty"`
}

func searchTool(ctx context.Context, cfg hostConfig, claims *workspaceClaims, args searchArguments, raw json.RawMessage) (*mcp.CallToolResult, error) {
	if !filepath.IsAbs(args.CWD) {
		return nil, errors.New("An absolute cwd is required.")
	}
	cwd, _, err := authorizeWorkspacePath(cfg, args.CWD, "", nil)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(cwd)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("cwd must be a directory.")
	}
	claim, err := claims.acquire(ctx, cwd)
	if err != nil {
		return nil, err
	}
	reply, err := searchFiles(ctx, cfg, cwd, args, searchMatcher(args.Query, raw))
	if err := errors.Join(err, claims.release(claim)); err != nil {
		return nil, err
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: reply}}}, nil
}

func finishSearchReply(text []byte, truncated bool) string {
	text = strconv.AppendBool(append(text, `],"truncated":`...), truncated)
	return string(append(text, '}'))
}

func searchFiles(ctx context.Context, cfg hostConfig, cwd string, args searchArguments, matches func(string) bool) (string, error) {
	limit := 50
	if args.Limit != nil {
		limit = *args.Limit
	}
	reply := []byte(`{"matches":[`)
	found := 0
	for _, selected := range args.Paths {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		relative, text, err := readSearchSource(cfg, cwd, args.CWD, selected)
		if err != nil {
			return "", err
		}
		path := quoteSearchString(relative, 0)
		for lineNumber := 1; ; lineNumber++ {
			line, rest, more := strings.Cut(text, "\n")
			if more {
				line = strings.TrimSuffix(line, "\r")
			}
			if matches(line) {
				if found == limit {
					return finishSearchReply(reply, true), nil
				}
				if found != 0 {
					reply = append(reply, ',')
				}
				reply = append(reply, `{"path":`...)
				reply = append(reply, path...)
				reply = strconv.AppendInt(append(reply, `,"line":`...), int64(lineNumber), 10)
				reply = append(reply, `,"text":`...)
				reply = append(reply, searchPreview(line)...)
				reply = append(reply, '}')
				found++
			}
			if !more {
				break
			}
			text = rest
		}
	}
	return finishSearchReply(reply, false), nil
}

func readSearchSource(cfg hostConfig, cwd, originalCWD, selected string) (string, string, error) {
	drive := len(selected) >= 2 && selected[1] == ':' &&
		(selected[0] >= 'A' && selected[0] <= 'Z' || selected[0] >= 'a' && selected[0] <= 'z')
	windowsRooted := runtime.GOOS == "windows" && (strings.HasPrefix(selected, "/") || strings.HasPrefix(selected, `\`))
	if selected == "" || filepath.IsAbs(selected) || drive || windowsRooted ||
		strings.ContainsFunc(selected, func(r rune) bool { return r < ' ' }) {
		return "", "", errors.New("Context paths must be workspace-relative.")
	}
	target := filepath.Join(cwd, selected)
	if _, inside := relativeWithinPolicy(cwd, target); !inside {
		return "", "", fmt.Errorf("Path is outside allowed roots: %s", selected)
	}
	canonical, boundary, err := authorizeWorkspacePath(cfg, target, "read", allowsRead)
	if err != nil {
		return "", "", err
	}
	if originalCWD != cwd {
		original, _, err := authorizeWorkspacePath(cfg, filepath.Join(originalCWD, selected), "read", allowsRead)
		if err != nil {
			return "", "", err
		}
		if !samePath(original, canonical) {
			return "", "", errors.New("Directory identity changed.")
		}
	}
	relative, inside := relativeWithinPolicy(cwd, canonical)
	if !inside {
		return "", "", errors.New("Context file is outside the workspace.")
	}
	file, err := openAuthorizedTarget(canonical, boundary, false)
	if err != nil {
		return "", "", err
	}
	defer file.Close()
	const maxBytes = 512 * 1024
	before := file.info
	if before.Size() > maxBytes {
		return "", "", errors.New("Context input must be a regular file no larger than 512 KiB.")
	}
	body, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return "", "", err
	}
	after, err := os.Stat(file.path)
	if err != nil {
		return "", "", err
	}
	if len(body) > maxBytes || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return "", "", errors.New("Context input changed while reading; recapture it.")
	}
	if bytes.IndexByte(body, 0) >= 0 {
		return "", "", errors.New("Binary context inputs are not accepted.")
	}
	if !utf8.Valid(body) {
		return "", "", errors.New("Context input must be valid UTF-8; invalid bytes cannot be paged losslessly.")
	}
	return filepath.ToSlash(relative), string(body), nil
}

func searchPreview(line string) json.RawMessage {
	units := 0
	for i, r := range line {
		if units == 200 {
			return quoteSearchString(line[:i], 0)
		}
		units++
		if r > 0xffff {
			if units == 200 {
				high, _ := utf16.EncodeRune(r)
				return quoteSearchString(line[:i], high)
			}
			units++
		}
	}
	return quoteSearchString(line, 0)
}

// Use the JSON.stringify escapes, including a lone high surrogate when a
// preview ends between the two code units of a non-BMP character.
func quoteSearchString(value string, high rune) json.RawMessage {
	result := make([]byte, 0, len(value)+2)
	result = append(result, '"')
	const hexDigits = "0123456789abcdef"
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch c {
		case '"', '\\':
			result = append(result, '\\', c)
		case '\b', '\t', '\n', '\f', '\r':
			result = append(result, '\\', "btn fr"[c-'\b'])
		default:
			if c < 0x20 {
				result = append(result, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&15])
			} else {
				result = append(result, c)
			}
		}
	}
	if high != 0 {
		result = strconv.AppendInt(append(result, '\\', 'u'), int64(high), 16)
	}
	return append(result, '"')
}

func searchMatcher(query string, raw json.RawMessage) func(string) bool {
	if strings.Contains(query, "\n") {
		return func(string) bool { return false }
	}
	if strings.ContainsRune(query, utf8.RuneError) {
		var original struct{ Query json.RawMessage }
		if json.Unmarshal(raw, &original) == nil && bytes.Contains(original.Query, []byte(`\u`)) {
			pattern := utf16Binary(rawUTF16String(original.Query))
			return func(line string) bool {
				target := utf16Binary(utf16.Encode([]rune(line)))
				for start := 0; start < len(target); {
					offset := strings.Index(target[start:], pattern)
					if offset < 0 {
						return false
					}
					if (start+offset)%2 == 0 {
						return true
					}
					start += offset + 1
				}
				return false
			}
		}
	}
	return func(line string) bool { return strings.Contains(line, query) }
}

// raw is a validated JSON string. Keep explicit surrogate units for matching.
func rawUTF16String(raw []byte) []uint16 {
	value := raw[1 : len(raw)-1]
	units := make([]uint16, 0, len(value))
	for len(value) > 0 {
		r, width := utf8.DecodeRune(value)
		if r == '\\' {
			c := value[1]
			if c == 'u' {
				unit, _ := strconv.ParseUint(string(value[2:6]), 16, 16)
				units = append(units, uint16(unit))
				value = value[6:]
				continue
			}
			escapes := map[byte]rune{'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t'}
			r = rune(c)
			if escaped, ok := escapes[c]; ok {
				r = escaped
			}
			width = 2
		}
		units = utf16.AppendRune(units, r)
		value = value[width:]
	}
	return units
}

func utf16Binary(units []uint16) string {
	data := make([]byte, 2*len(units))
	for i, unit := range units {
		binary.LittleEndian.PutUint16(data[i*2:], unit)
	}
	return string(data)
}
