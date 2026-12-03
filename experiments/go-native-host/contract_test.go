package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestWorkerCommandUsesMatchingPackagedScript(t *testing.T) {
	pack := t.TempDir()
	dist := filepath.Join(pack, "dist")
	if err := os.Mkdir(dist, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dist, "alink-worker-bootstrap.mjs")
	bridge := agentBridge{node: "node", pack: pack, mode: "--inline"}
	embedded := []string{"node", "--input-type=module", "--eval", agentAdapter, "--", "agent-stdio.mjs", pack, bridge.mode}
	if got := bridge.workerCommand().Args; !reflect.DeepEqual(got, embedded) {
		t.Fatal("missing script did not use the embedded worker")
	}
	writeFixture(t, path, "different worker contents")
	if got := bridge.workerCommand().Args; !reflect.DeepEqual(got, embedded) {
		t.Fatal("different script replaced the embedded worker")
	}
	writeFixture(t, path, agentAdapter)
	if got := bridge.workerCommand().Args; !reflect.DeepEqual(got, []string{"node", path, pack, bridge.mode}) {
		t.Fatal("matching script did not use the file entry")
	}
}

func TestBridgeToolCatalogPrefersPackageAndPreservesLegacy(t *testing.T) {
	pack := t.TempDir()
	old, err := loadBridgeToolCatalog(pack)
	if err != nil || old.Agent.Name != "agent_task" {
		t.Fatalf("legacy tool catalog: %v (%v)", old.Agent.Name, err)
	}
	dist := filepath.Join(pack, "dist")
	if err := os.Mkdir(dist, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dist, "alink-tool-catalog.json")
	packaged := old
	packaged.Agent.Description = "catalog from the paired Node build"
	data, err := json.Marshal(packaged)
	if err != nil {
		t.Fatal(err)
	}
	writeFixture(t, path, string(data))
	actual, err := loadBridgeToolCatalog(pack)
	if err != nil || !reflect.DeepEqual(packaged, actual) {
		t.Fatalf("packaged tool catalog was not selected: %v", err)
	}
	writeFixture(t, path, `{"agent":{"name":"agent_task"}}`)
	if _, err := loadBridgeToolCatalog(pack); err == nil {
		t.Fatal("incomplete packaged tool catalog did not fail startup")
	}
}

func TestOAuthWorkerRetention(t *testing.T) {
	for _, item := range []struct {
		name, path, method, reset string
		want                      time.Duration
	}{
		{"registration remaining", "/register", "POST", "17", 17 * time.Second},
		{"token remaining", "/token", "POST", "12", 12 * time.Second},
		{"expired bucket", "/token", "POST", "0", 0},
		{"no rate limit header", "/register", "POST", "", time.Hour},
		{"invalid reset", "/authorize", "GET", "901", 15 * time.Minute},
	} {
		t.Run(item.name, func(t *testing.T) {
			var bridge agentBridge
			before := time.Now()
			bridge.retainOAuthState(item.path, item.method, item.reset)
			after := time.Now()
			got := bridge.keepUntil
			if got.Before(before.Add(item.want)) || got.After(after.Add(item.want)) {
				t.Fatalf("deadline from start = %s, expected %s", got.Sub(before), item.want)
			}
			bridge.retainOAuthState("/register", "OPTIONS", "3600")
			if bridge.keepUntil != got {
				t.Fatal("preflight extended retention")
			}
		})
	}
	var bridge agentBridge
	bridge.retainOAuthState("/register", "POST", "2400")
	registrationDeadline := bridge.keepUntil
	bridge.retainOAuthState("/token", "POST", "30")
	if bridge.keepUntil != registrationDeadline {
		t.Fatal("a shorter token bucket moved the registration deadline")
	}
}

func writeFixture(t *testing.T, path, data string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

func canonicalFixtureDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestJSONC(t *testing.T) {
	var decoded struct {
		URL   string
		Items []int
	}
	raw := []byte("{// comment\n" + `"URL":"https://fixture.invalid/a/*b*/", "Items": [1, /* comment */ 2,],}`)
	if err := parseJSONC(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.URL != "https://fixture.invalid/a/*b*/" || !reflect.DeepEqual(decoded.Items, []int{1, 2}) {
		t.Fatalf("wrong JSONC result: %+v", decoded)
	}
	for _, invalid := range []string{`[ , ]`, `{"a":1,,}`, `{"a":1 /* comment`} {
		var value any
		if parseJSONC([]byte(invalid), &value) == nil {
			t.Fatalf("invalid JSONC accepted: %s", invalid)
		}
	}
}

func TestIsolatedHome(t *testing.T) {
	home := canonicalFixtureDir(t)
	writeFixture(t, filepath.Join(home, ".alink-home"), homeMarker)
	cfg := hostConfig{Version: 1}
	cfg.Server.Host, cfg.Server.Port, cfg.UI.Port = "127.0.0.1", 8123, 8124
	cfg.Storage.StateDir = filepath.Join(home, "state")
	cfg.Workspaces.Worktrees = filepath.Join(home, "worktrees")
	cfg.Tools.Mode = "lite"
	writeConfig := func() {
		raw, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		writeFixture(t, filepath.Join(home, "config.jsonc"), "// generated fixture\n"+string(raw))
	}
	writeConfig()
	got, err := loadHostConfig(home)
	if err != nil || got.Storage.StateDir != cfg.Storage.StateDir {
		t.Fatalf("config rejected: %v", err)
	}
	outside := canonicalFixtureDir(t)
	cfg.Storage.StateDir = outside
	writeConfig()
	if _, err := loadHostConfig(home); err == nil || !strings.Contains(err.Error(), "dedicated home") {
		t.Fatalf("external state was not rejected: %v", err)
	}
	cfg.Storage.StateDir = filepath.Join(home, "state")
	cfg.Server.Host = "0.0.0.0"
	writeConfig()
	if _, err := loadHostConfig(home); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("non-loopback config was not rejected: %v", err)
	}
}

func TestNodeGeneratedHome(t *testing.T) {
	home := os.Getenv("ALINK_NATIVE_NODE_HOME")
	if home == "" {
		t.Skip("ALINK_NATIVE_NODE_HOME is unset")
	}
	cfg, err := loadHostConfig(home)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Version != 1 || !cfg.StaticTokens.Enabled || !reflect.DeepEqual(cfg.Tools.Allowed, []string{"list_roots", "read"}) {
		t.Fatalf("Node settings disagreed with the prototype subset: %+v", cfg)
	}
	listing, err := listHostRoots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(home, "workspace")
	if !reflect.DeepEqual(listing.Roots, []string{workspace}) || listing.Permissions == nil || len(*listing.Permissions) != 1 {
		t.Fatalf("Node workspace listing disagreed with the prototype: %+v", listing)
	}
	rule := (*listing.Permissions)[0]
	if rule.Path != workspace || rule.Read == nil || !*rule.Read || rule.Write || rule.Delete || rule.Shell || rule.Agent {
		t.Fatalf("unexpected Node root permissions: %+v", rule)
	}
	file, err := openAuthorizedFile(cfg, filepath.Join(home, "workspace", "sample.txt"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	result, err := readFileContent(file, file.Name(), 2, 1)
	if err != nil || result.Text == nil || *result.Text != "第二行🙂\r\n[Showing lines 2-2 of 4. Continue with offset=3.]" {
		t.Fatalf("unexpected Node fixture read: %v", err)
	}
}

func TestHostToolSurface(t *testing.T) {
	var cfg hostConfig
	listing, err := listHostRoots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(listing)
	if err != nil || string(encoded) != `{"roots":[]}` {
		t.Fatalf("unexpected listing with no rules: %s (%v)", encoded, err)
	}
	cfg.Workspaces.Rules = []rootRule{}
	listing, err = listHostRoots(cfg)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err = json.Marshal(listing)
	if err != nil || string(encoded) != `{"roots":[],"permissions":[]}` {
		t.Fatalf("unexpected listing with explicit empty rules: %s (%v)", encoded, err)
	}
	if got := visibleHostTools(cfg, []string{"read", "not-a-tool", "read"}, readTools); !reflect.DeepEqual(got, []string{"read"}) {
		t.Fatalf("unexpected token-specific tool list: %v", got)
	}
	cfg.Tools.Allowed = []string{"list_roots"}
	if got := visibleHostTools(cfg, []string{"read", "list_roots"}, readTools); !reflect.DeepEqual(got, []string{"list_roots"}) {
		t.Fatalf("configuration should further narrow available tools: %v", got)
	}
	cfg.Tools.Allowed = []string{}
	if got := visibleHostTools(cfg, []string{"read", "list_roots"}, readTools); len(got) != 0 {
		t.Fatalf("explicit empty tool list exposed %v", got)
	}
}

func TestContractRead(t *testing.T) {
	path := os.Getenv("ALINK_NATIVE_CONTRACT")
	if path == "" {
		t.Skip("ALINK_NATIVE_CONTRACT is unset")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		FixtureText string
		Input       struct{ ReadOffset, ReadLimit int64 }
		Read        struct {
			Result struct{ Content []fileContent }
		}
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	root := canonicalFixtureDir(t)
	target := filepath.Join(root, "sample.txt")
	writeFixture(t, target, contract.FixtureText)
	var cfg hostConfig
	cfg.Workspaces.Roots = []string{root}
	cfg.Workspaces.Rules = []rootRule{{Path: root}}
	file, err := openAuthorizedFile(cfg, target)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	got, err := readFileContent(file, target, contract.Input.ReadOffset, contract.Input.ReadLimit)
	if err != nil || len(contract.Read.Result.Content) != 1 || !reflect.DeepEqual(got, contract.Read.Result.Content[0]) {
		t.Fatalf("read disagrees with Node contract: %v", err)
	}
}

func TestReadBoundaries(t *testing.T) {
	wide := "x" + strings.Repeat("🐙", 70_000) + "\r\nsecond\r\nthird\n"
	cases := []struct {
		data          string
		offset, limit int64
		expected      string
	}{
		{wide, 2, 2, "second\r\nthird\n[Showing lines 2-3 of 4. Continue with offset=4.]"},
		{wide, 4, 1, ""},
		{wide, 5, 1, ""},
		{wide, 1, 1, "x" + strings.Repeat("🐙", 10_239) +
			"\n[Line 1 is truncated. Use workspace_context capture with line_offset to read the remaining text.]"},
		{string([]byte{0xf0, 0x9f, 0x0a, 0x61}), 1, 2, "�\na"},
		{string([]byte{0xff, 0xff}), 1, 2, "��"},
	}
	for index, c := range cases {
		result, err := readFileContent(strings.NewReader(c.data), "sample.txt", c.offset, c.limit)
		if err != nil || result.Text == nil || *result.Text != c.expected {
			t.Fatalf("read case %d disagrees: %v", index, err)
		}
	}
	if _, err := readFileContent(strings.NewReader("a\x00b"), "sample.txt", 1, 2); err == nil {
		t.Fatal("binary text was accepted")
	}
	image, err := readFileContent(bytes.NewReader([]byte{1, 2, 3}), "sample.PNG", 1, 1)
	if err != nil || image.Data == nil || *image.Data != "AQID" || image.MIMEType != "image/png" || image.Text != nil {
		t.Fatalf("image result disagrees: %+v %v", image, err)
	}
}

func TestDirectoryReadRules(t *testing.T) {
	root, outside := canonicalFixtureDir(t), canonicalFixtureDir(t)
	denied := filepath.Join(root, "denied")
	if err := os.Mkdir(denied, 0o700); err != nil {
		t.Fatal(err)
	}
	insideFile, deniedFile, outsideFile := filepath.Join(root, "inside.txt"), filepath.Join(denied, "private.txt"), filepath.Join(outside, "outside.txt")
	for _, path := range []string{insideFile, deniedFile, outsideFile} {
		writeFixture(t, path, "fixture")
	}
	var cfg hostConfig
	cfg.Workspaces.Roots = []string{root}
	noRead := false
	cfg.Workspaces.Rules = []rootRule{{Path: root}, {Path: denied, Read: &noRead}}
	file, err := openAuthorizedFile(cfg, insideFile)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	for _, path := range []string{outsideFile, deniedFile, root, "relative.txt"} {
		file, err := openAuthorizedFile(cfg, path)
		if err == nil {
			file.Close()
			t.Fatalf("unexpected authorization for %s", path)
		}
	}
	link := filepath.Join(root, "linked.txt")
	if err := os.Symlink(insideFile, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	file, err = openAuthorizedFile(cfg, link)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	for _, escaped := range []string{outsideFile, deniedFile} {
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(escaped, link); err != nil {
			t.Fatal(err)
		}
		file, err := openAuthorizedFile(cfg, link)
		if err == nil {
			file.Close()
			t.Fatalf("link to denied path was authorized")
		}
	}
}
