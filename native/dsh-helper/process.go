package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type ProcessManager struct {
	mu        sync.Mutex
	processes map[string]*exec.Cmd
}

func NewProcessManager() *ProcessManager {
	return &ProcessManager{
		processes: make(map[string]*exec.Cmd),
	}
}

func (pm *ProcessManager) KillAll() {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, cmd := range pm.processes {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	}
	pm.processes = make(map[string]*exec.Cmd)
}

type ExecResult struct {
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	Error    string `json:"error,omitempty"`
}

// handleExec runs a command directly on the host and returns captured stdout/stderr.
func (pm *ProcessManager) handleExec(params map[string]interface{}) (interface{}, error) {
	command, _ := params["command"].(string)
	cwd, _ := params["cwd"].(string)
	timeoutMs := 120_000
	if tm, ok := params["timeoutMs"].(float64); ok && tm > 0 {
		timeoutMs = int(tm)
	}

	var argv []string
	if rawArgv, ok := params["argv"].([]interface{}); ok && len(rawArgv) > 0 {
		for _, a := range rawArgv {
			if s, ok := a.(string); ok {
				argv = append(argv, s)
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	var cmd *exec.Cmd
	if len(argv) > 0 {
		cmd = exec.CommandContext(ctx, argv[0], argv[1:]...)
	} else if command != "" {
		cmd = exec.CommandContext(ctx, "bash", "-c", command)
	} else {
		return nil, fmt.Errorf("command or argv required")
	}

	if cwd != "" {
		cmd.Dir = cwd
	}

	// Environment setup
	cmd.Env = os.Environ()
	if envMap, ok := params["env"].(map[string]interface{}); ok {
		for k, v := range envMap {
			if s, ok := v.(string); ok {
				cmd.Env = append(cmd.Env, fmt.Sprintf("%s=%s", k, s))
			}
		}
	}

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if status, ok := exitErr.Sys().(syscall.WaitStatus); ok {
				exitCode = status.ExitStatus()
			} else {
				exitCode = 1
			}
		} else {
			exitCode = 127
		}
	}

	return ExecResult{
		ExitCode: exitCode,
		Stdout:   stdoutBuf.String(),
		Stderr:   stderrBuf.String(),
		Error:    "",
	}, nil
}
