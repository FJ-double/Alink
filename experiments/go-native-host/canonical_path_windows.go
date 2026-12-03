package main

import (
	"fmt"
	"os"
	"strings"

	"golang.org/x/sys/windows"
)

// Resolve directory junctions using the filesystem's opened target.
func canonicalPath(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	buffer := make([]uint16, windows.MAX_PATH)
	for {
		length, err := windows.GetFinalPathNameByHandle(windows.Handle(file.Fd()), &buffer[0], uint32(len(buffer)), 0)
		if err != nil {
			return "", &os.PathError{Op: "resolve", Path: path, Err: err}
		}
		if length >= uint32(len(buffer)) {
			buffer = make([]uint16, length+1)
			continue
		}
		final := windows.UTF16ToString(buffer[:length])
		if remote, ok := strings.CutPrefix(final, `\\?\UNC\`); ok {
			return `\\` + remote, nil
		}
		if local, ok := strings.CutPrefix(final, `\\?\`); ok && len(local) >= 3 && local[1:3] == `:\` {
			return local, nil
		}
		return "", fmt.Errorf("unsupported Windows target path: %s", final)
	}
}
