package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
)

func serveInstalled(probe bool) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	executable, err = canonicalPath(executable)
	if err != nil {
		return err
	}
	app := filepath.Dir(filepath.Dir(executable))
	destination := app
	if runtime.GOOS == "windows" {
		destination = filepath.Dir(app)
	}
	raw, err := os.ReadFile(filepath.Join(destination, "alink-install.json"))
	if err != nil {
		return err
	}
	var receipt struct {
		Product       string `json:"product"`
		Schema        int    `json:"schema"`
		Version       string `json:"version"`
		Destination   string `json:"destination"`
		Home          string `json:"home"`
		DataDirectory string `json:"dataDirectory"`
		Node          string `json:"node"`
	}
	if err := json.Unmarshal(bytes.TrimPrefix(raw, []byte("\ufeff")), &receipt); err != nil {
		return err
	}
	if receipt.Product != "Alink" || receipt.Schema != 1 || receipt.Version == "" || !samePath(receipt.Destination, destination) {
		return errors.New("Alink installed host receipt does not match its directory")
	}
	home, node := receipt.Home, receipt.Node
	if runtime.GOOS == "windows" {
		home = receipt.DataDirectory
		node = filepath.Join(destination, "runtime", "node.exe")
	}
	if !filepath.IsAbs(home) || !filepath.IsAbs(node) {
		return errors.New("Alink installed host receipt lacks absolute data and Node paths")
	}
	override := os.Getenv("ALINK_HOME")
	if probe {
		if !filepath.IsAbs(override) {
			return errors.New("Installed runtime verification requires a separate Alink home")
		}
		installedHome, err := canonicalPath(home)
		if err != nil {
			return err
		}
		probeHome, err := canonicalPath(override)
		if err != nil {
			return err
		}
		if samePath(installedHome, probeHome) {
			return errors.New("Installed runtime verification requires a separate Alink home")
		}
	}
	if override != "" {
		home = override
	}
	if err := serve(home, receipt.Version, []string{node, app}, true, probe); err != nil {
		return err
	}
	if probe {
		fmt.Println(receipt.Version)
	}
	return nil
}

func verifyInstalledListeners(ctx context.Context, mcpAddress, adminAddress, owner string) error {
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	read := func(address, path, authorization string, out any) error {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+path, nil)
		if err != nil {
			return err
		}
		if authorization != "" {
			request.Header.Set("Authorization", "Bearer "+authorization)
		}
		response, err := client.Do(request)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return fmt.Errorf("Alink verification request %s returned %s", path, response.Status)
		}
		return json.NewDecoder(response.Body).Decode(out)
	}
	var health struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
	}
	if err := read(mcpAddress, "/healthz", "", &health); err != nil {
		return err
	}
	var settings struct {
		Service struct {
			State string `json:"state"`
		} `json:"service"`
	}
	if err := read(adminAddress, "/api/settings", owner, &settings); err != nil {
		return err
	}
	if !health.OK || health.Name != "alink" || settings.Service.State != "running" {
		return errors.New("Alink candidate did not report a running MCP and management service")
	}
	return nil
}

func checkInstallationSettled(stateDir string) error {
	path := filepath.Join(stateDir, "alink-pending-installation.json")
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	interrupted := errors.New("An Alink installation switch was interrupted. Run recover-installation from a separate Alink package before starting or preparing an update.")
	if !info.Mode().IsRegular() {
		return interrupted
	}
	raw, err := os.ReadFile(path)
	var journal map[string]json.RawMessage
	var schema float64
	var status string
	if err != nil || json.Unmarshal(bytes.TrimPrefix(raw, []byte("\ufeff")), &journal) != nil ||
		json.Unmarshal(journal["schema"], &schema) != nil || json.Unmarshal(journal["status"], &status) != nil ||
		schema != 3 || status != "finished" {
		return interrupted
	}
	if runtime.GOOS == "darwin" {
		dir, err := os.Open(stateDir)
		if err != nil {
			return err
		}
		defer dir.Close()
		return dir.Sync()
	}
	return nil
}
