package main

import (
	"os"
	"os/exec"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Closing the MCP session closes these pipes. An Agent daemon already running
// in the child owns its lifecycle independently of the Go host.
func openAgentProcess(cmd *exec.Cmd, afterExit func()) (mcp.Transport, int, error) {
	childInput, input, err := os.Pipe()
	if err != nil {
		return nil, 0, err
	}
	defer childInput.Close()
	output, childOutput, err := os.Pipe()
	if err != nil {
		input.Close()
		return nil, 0, err
	}
	defer childOutput.Close()
	detachAgentProcess(cmd)
	cmd.Stdin, cmd.Stdout = childInput, childOutput
	if err := cmd.Start(); err != nil {
		input.Close()
		output.Close()
		return nil, 0, err
	}
	go func() {
		cmd.Wait()
		afterExit()
	}()
	return &mcp.IOTransport{Reader: output, Writer: input}, cmd.Process.Pid, nil
}
