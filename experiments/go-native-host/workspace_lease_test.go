package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRecoverAbandonedGoReadClaim(t *testing.T) {
	const childEnv = "ALINK_NATIVE_LEASE_TEST_CHILD"
	home := os.Getenv("ALINK_NATIVE_NODE_HOME")
	if home == "" {
		t.Skip("requires the Node-generated Alink state fixture")
	}
	cfg, err := loadHostConfig(home)
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(home, "workspace")
	if os.Getenv(childEnv) == "1" {
		claims, err := openWorkspaceClaims(cfg.Storage.StateDir)
		if err != nil {
			t.Fatal(err)
		}
		defer claims.close()
		id, err := claims.acquire(context.Background(), root)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println(id)
		_, _ = io.Copy(io.Discard, os.Stdin)
		return
	}

	child := exec.Command(os.Args[0], "-test.run=^TestRecoverAbandonedGoReadClaim$")
	child.Env = append(os.Environ(), childEnv+"=1")
	child.Stderr = os.Stderr
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	defer func() {
		stdin.Close()
		if !waited {
			child.Process.Kill()
			child.Wait()
		}
	}()
	published := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(stdout).ReadString('\n')
		published <- strings.TrimSpace(line)
	}()
	var id string
	select {
	case id = <-published:
		if !strings.HasPrefix(id, "claim_") {
			t.Fatalf("lease holder did not publish a claim: %q", id)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("lease holder did not become ready")
	}
	other, err := openWorkspaceClaims(cfg.Storage.StateDir)
	if err == nil {
		other.close()
		t.Fatal("a second live Go host obtained the lease")
	}

	state, err := openStateDB(cfg.Storage.StateDir, "devspace.sqlite", "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	const unrelated = "claim_fixture_other_owner"
	if _, err := state.Exec(`insert into execution_claims
		(id, owner_id, owner_pid, kind, checkout_root, resources, acquired_at, access_mode)
		values (?, 'fixture-node-owner', ?, 'read', ?, '[]', ?, 'read')`,
		unrelated, os.Getpid(), root, time.Now().UTC().Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	defer state.Exec("delete from execution_claims where id=?", unrelated)
	check := func(wantAbandoned int) {
		t.Helper()
		for key, want := range map[string]int{id: wantAbandoned, unrelated: 1} {
			var got int
			if err := state.QueryRow("select count(*) from execution_claims where id=?", key).Scan(&got); err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Fatalf("claim %q count = %d, want %d", key, got, want)
			}
		}
	}
	check(1)
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	err = child.Wait()
	waited = true
	if err == nil {
		t.Fatal("lease holder unexpectedly exited normally")
	}
	check(1)
	recovered, err := openWorkspaceClaims(cfg.Storage.StateDir)
	if err != nil {
		t.Fatal(err)
	}
	defer recovered.close()
	check(0)
}
