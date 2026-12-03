package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const textBytes = 40 * 1024
const imageBytes = 10 * 1024 * 1024

type fileContent struct {
	Type     string  `json:"type"`
	Text     *string `json:"text,omitempty"`
	Data     *string `json:"data,omitempty"`
	MIMEType string  `json:"mimeType,omitempty"`
}

var imageTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp",
}

func readFileContent(file io.Reader, path string, offset, limit int64) (fileContent, error) {
	if mime := imageTypes[strings.ToLower(filepath.Ext(path))]; mime != "" {
		data, err := io.ReadAll(io.LimitReader(file, imageBytes+1))
		if err != nil {
			return fileContent{}, err
		}
		if len(data) > imageBytes {
			return fileContent{}, errors.New("Image exceeds 10 MiB.")
		}
		encoded := base64.StdEncoding.EncodeToString(data)
		return fileContent{Type: "image", MIMEType: mime, Data: &encoded}, nil
	}
	if offset < 1 || limit < 1 {
		return fileContent{}, errors.New("Offset and limit must be positive line numbers.")
	}
	text, err := readTextPage(file, offset, limit)
	return fileContent{Type: "text", Text: &text}, err
}

func readTextPage(file io.Reader, offset, limit int64) (string, error) {
	end := int64(math.MaxInt64)
	if limit < end-offset {
		end = offset + limit
	}
	page := make([]byte, 0, textBytes+4)
	buffer := make([]byte, 256*1024)
	lines, probe := int64(1), 8192
	for {
		n, err := file.Read(buffer)
		chunk := buffer[:n]
		if probe > 0 {
			check := min(probe, n)
			if bytes.IndexByte(chunk[:check], 0) >= 0 {
				return "", errors.New("Binary file: use document_tool for XLSX/DOCX/PDF.")
			}
			probe -= check
		}
		start, stop := -1, 0
		if lines >= offset {
			start = 0
		}
		if lines < end {
			stop = len(chunk)
		}
		for cursor := 0; cursor < len(chunk); {
			newline := bytes.IndexByte(chunk[cursor:], '\n')
			if newline < 0 {
				break
			}
			cursor += newline + 1
			lines++
			if lines == offset {
				start = cursor
			}
			if lines == end {
				stop = cursor - 1
			}
		}
		stop = min(stop, start+cap(page)-len(page))
		if start >= 0 && stop > start {
			page = append(page, chunk[start:stop]...)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
	}
	if offset > lines {
		return "", nil
	}
	decoded := nodeUTF8(page)
	var selected []string
	var size int
	next := offset
	for line := range strings.SplitSeq(decoded, "\n") {
		if size+len(line)+1 > textBytes {
			if len(selected) != 0 {
				break
			}
			boundary := min(textBytes, len(line))
			for boundary > 0 && !utf8.ValidString(line[:boundary]) {
				boundary--
			}
			return line[:boundary] + fmt.Sprintf("\n[Line %d is truncated. Use workspace_context capture with line_offset to read the remaining text.]", next), nil
		}
		selected = append(selected, line)
		size += len(line) + 1
		next++
	}
	result := strings.Join(selected, "\n")
	if next <= lines {
		result += fmt.Sprintf("\n[Showing lines %d-%d of %d. Continue with offset=%d.]", offset, next-1, lines, next)
	}
	return result, nil
}

// Match Node Buffer.toString: replace one incomplete valid prefix at a time.
func nodeUTF8(source []byte) string {
	if utf8.Valid(source) {
		return string(source)
	}
	var output strings.Builder
	output.Grow(len(source))
	for len(source) > 0 {
		runeValue, width := utf8.DecodeRune(source)
		if runeValue != utf8.RuneError || width != 1 {
			output.Write(source[:width])
		} else {
			width = validUTF8Prefix(source)
			output.WriteRune(utf8.RuneError)
		}
		source = source[width:]
	}
	return output.String()
}

func validUTF8Prefix(source []byte) int {
	first := source[0]
	var expected int
	switch {
	case first >= 0xc2 && first <= 0xdf:
		expected = 2
	case first >= 0xe0 && first <= 0xef:
		expected = 3
	case first >= 0xf0 && first <= 0xf4:
		expected = 4
	default:
		return 1
	}
	width := 1
	for width < expected && width < len(source) {
		value := source[width]
		if value < 0x80 || value > 0xbf || width == 1 &&
			(first == 0xe0 && value < 0xa0 || first == 0xed && value > 0x9f ||
				first == 0xf0 && value < 0x90 || first == 0xf4 && value > 0x8f) {
			break
		}
		width++
	}
	return width
}

func withinPath(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && filepath.IsLocal(rel)
}

func relativeWithinPolicy(root, path string) (string, bool) {
	relative, err := filepath.Rel(root, path)
	return relative, err == nil && filepath.IsLocal(relative) && !strings.HasPrefix(relative, "..") &&
		!strings.Contains(relative, ".."+string(filepath.Separator))
}

func absoluteRoot(configured string) (string, error) {
	if configured == "~" || strings.HasPrefix(configured, "~/") || strings.HasPrefix(configured, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if configured == "~" {
			return home, nil
		}
		return filepath.Join(home, configured[2:]), nil
	}
	return filepath.Abs(configured)
}

func allowedByClosest(path string, rules []rootRule, resolve func(string) (string, error), allow func(rootRule) bool) bool {
	closest, allowed := -1, false
	for _, rule := range rules {
		root, err := resolve(rule.Path)
		if _, inside := relativeWithinPolicy(root, path); err != nil || !inside || len(root) < closest {
			continue
		}
		allows := allow(rule)
		if len(root) > closest {
			closest, allowed = len(root), allows
		} else {
			allowed = allowed && allows
		}
	}
	return allowed
}

// This is the file boundary. The calling tool must separately check the
// authenticated tool grant and take the existing workspace read claim.
type authorizedFile struct {
	*os.File
	path string
	info os.FileInfo
}

func authorizeWorkspacePath(cfg hostConfig, requested, permission string, allow func(rootRule) bool) (string, string, error) {
	if !filepath.IsAbs(requested) {
		return "", "", errors.New("An absolute path is required.")
	}
	requested = filepath.Clean(requested)
	denied := errors.New("Path is outside allowed roots: " + requested)
	var approvedRoots []string
	for _, configured := range cfg.Workspaces.Roots {
		root, err := absoluteRoot(configured)
		if err != nil {
			return "", "", err
		}
		approvedRoots = append(approvedRoots, root)
	}
	var logical bool
	for _, root := range approvedRoots {
		if _, inside := relativeWithinPolicy(root, requested); inside {
			logical = true
			break
		}
	}
	if !logical {
		return "", "", denied
	}
	canonical, err := canonicalPath(requested)
	if err != nil {
		return "", "", err
	}
	// Reuse each realpath only within this authorization decision.
	type resolution struct {
		path string
		err  error
	}
	cache := map[string]resolution{requested: {path: canonical}}
	resolve := func(root string) (string, error) {
		path, err := absoluteRoot(root)
		if err != nil {
			return "", err
		}
		actual, found := cache[path]
		if !found {
			actual.path, actual.err = canonicalPath(path)
			cache[path] = actual
		}
		return actual.path, actual.err
	}
	var boundary string
	for _, root := range approvedRoots {
		actual, err := resolve(root)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", "", err
		}
		if _, inside := relativeWithinPolicy(actual, canonical); inside && len(actual) > len(boundary) {
			boundary = actual
		}
	}
	if boundary == "" {
		return "", "", denied
	}
	if rules := cfg.Workspaces.Rules; allow != nil && rules != nil &&
		(!allowedByClosest(requested, rules, absoluteRoot, allow) || !allowedByClosest(canonical, rules, resolve, allow)) {
		return "", "", fmt.Errorf("Directory policy denies %s access.", permission)
	}
	return canonical, boundary, nil
}

func openAuthorizedFile(cfg hostConfig, requested string) (*authorizedFile, error) {
	return openAuthorizedPath(cfg, requested, false)
}

func allowsRead(rule rootRule) bool {
	return rule.Read == nil || *rule.Read
}

func openAuthorizedPath(cfg hostConfig, requested string, directory bool) (*authorizedFile, error) {
	canonical, boundary, err := authorizeWorkspacePath(cfg, requested, "read", allowsRead)
	if err != nil {
		return nil, err
	}
	return openAuthorizedTarget(canonical, boundary, directory)
}

func openAuthorizedTarget(canonical, boundary string, directory bool) (*authorizedFile, error) {
	expectedRoot, err := os.Lstat(boundary)
	if err != nil {
		return nil, err
	}
	if !expectedRoot.IsDir() {
		return nil, errors.New("Authorized root is no longer a directory.")
	}
	root, err := os.OpenRoot(boundary)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	actualRoot, err := root.Stat(".")
	if err != nil || !os.SameFile(expectedRoot, actualRoot) {
		return nil, errors.New("Directory identity changed during authorization.")
	}
	relative, err := filepath.Rel(boundary, canonical)
	if err != nil {
		return nil, err
	}
	info, err := root.Lstat(relative)
	if err != nil {
		return nil, err
	}
	if directory && !info.IsDir() {
		return nil, errors.New("Listing requires a directory.")
	}
	if !directory && !info.Mode().IsRegular() {
		return nil, errors.New("Read requires a regular file.")
	}
	file, err := root.Open(relative)
	if err != nil {
		return nil, err
	}
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		file.Close()
		return nil, errors.New("File identity changed during authorization.")
	}
	return &authorizedFile{File: file, path: canonical, info: opened}, nil
}
