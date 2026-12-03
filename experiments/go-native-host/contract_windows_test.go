package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestWindowsDirectoryJunctionsAndPathCase(t *testing.T) {
	root, outside := canonicalFixtureDir(t), canonicalFixtureDir(t)
	allowed, denied := filepath.Join(root, "Allowed"), filepath.Join(root, "Denied")
	for _, dir := range []string{allowed, denied} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{allowed, denied, outside} {
		writeFixture(t, filepath.Join(dir, "Sample.txt"), "fixture")
	}
	noRead := false
	var cfg hostConfig
	cfg.Workspaces.Roots = []string{root}
	cfg.Workspaces.Rules = []rootRule{{Path: root}, {Path: denied, Read: &noRead}}

	check := func(path string, wantRead bool) {
		t.Helper()
		file, err := openAuthorizedFile(cfg, path)
		if err == nil {
			file.Close()
		}
		if (err == nil) != wantRead {
			t.Fatalf("open %s: got %v, want readable=%t", path, err, wantRead)
		}
	}
	check(strings.ToUpper(filepath.Join(allowed, "Sample.txt")), true)
	check(strings.ToUpper(filepath.Join(denied, "Sample.txt")), false)
	for _, fixture := range []struct {
		name, target string
		wantRead     bool
	}{
		{"inside-junction", allowed, true},
		{"denied-junction", denied, false},
		{"outside-junction", outside, false},
	} {
		junction := filepath.Join(root, fixture.name)
		if output, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", junction, fixture.target).CombinedOutput(); err != nil {
			t.Fatalf("create directory junction: %v (%s)", err, output)
		}
		check(filepath.Join(junction, "sample.txt"), fixture.wantRead)
		check(filepath.Join(junction, "Sample.txt"), fixture.wantRead)
	}
}
