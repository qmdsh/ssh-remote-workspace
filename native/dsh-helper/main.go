package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"syscall"
	"time"
)

type HelloResponse struct {
	Protocol         int    `json:"protocol"`
	Hash             string `json:"hash"`
	Platform         string `json:"platform"`
	NodeVersion      string `json:"nodeVersion"`
	Node             string `json:"node"`
	Root             string `json:"root"`
	Workspace        string `json:"workspace"`
	StreamCapability string `json:"streamCapability,omitempty"`
}

type TerminalEnvResponse struct {
	Platform     string `json:"platform"`
	DefaultShell string `json:"defaultShell,omitempty"`
}

func computeSelfHash() string {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Sprintf("%x", sha256.Sum256([]byte("dsh-helper-binary")))
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return fmt.Sprintf("%x", sha256.Sum256([]byte(exe)))
	}
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func main() {
	// Private self-invocation mode: apply Landlock then exec the target.
	// This path never returns when it is a sandbox child.
	trySandboxChild()

	selfHash := computeSelfHash()
	tmpRoot, err := os.MkdirTemp("", "dsh-ssh-*")
	if err != nil {
		tmpRoot = "/tmp/dsh-ssh-fallback"
	}
	defer os.RemoveAll(tmpRoot)

	transport := NewTransport()
	procMgr := NewProcessManager()
	defer procMgr.KillAll()
	streams := newStreamRegistry()
	procEngine := newProcessEngine(tmpRoot, 256*1024)
	defer procEngine.killAll()
	security, secErr := newStreamSecurity()
	if secErr != nil {
		transport.WriteError("0", ErrorDetail{Name: "Error", Message: "cannot initialize stream security: " + secErr.Error()})
		return
	}
	procEngine.security = security

	// 30s Watchdog lease timer
	leaseDuration := 30 * time.Second
	var lastActivity int64
	atomic.StoreInt64(&lastActivity, time.Now().UnixNano())

	stopWatchdog := make(chan struct{})
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stopWatchdog:
				return
			case <-ticker.C:
				last := atomic.LoadInt64(&lastActivity)
				if time.Since(time.Unix(0, last)) > leaseDuration {
					procMgr.KillAll()
					_ = os.RemoveAll(tmpRoot)
					os.Exit(0)
				}
			}
		}
	}()
	defer close(stopWatchdog)

	// Clean signal teardown
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		<-sigChan
		procMgr.KillAll()
		_ = os.RemoveAll(tmpRoot)
		os.Exit(0)
	}()

	currentWorkspace, _ := os.Getwd()
	if currentWorkspace == "" {
		currentWorkspace = "/root"
	}

	// Main request processing loop over stdin
	for {
		req, err := transport.ReadFrame()
		if err != nil {
			if err == io.EOF {
				break
			}
			break
		}

		// Refresh lease on any incoming frame
		atomic.StoreInt64(&lastActivity, time.Now().UnixNano())

		if req.Type == "cancel" {
			continue
		}

		var params map[string]interface{}
		if len(req.Params) > 0 {
			_ = json.Unmarshal(req.Params, &params)
		}
		if params == nil {
			params = make(map[string]interface{})
		}

		go func(r *RequestFrame, p map[string]interface{}) {
			res, opErr := dispatchMethod(r.Method, p, procMgr, streams, procEngine, selfHash, tmpRoot, &currentWorkspace, &leaseDuration)
			if opErr != nil {
				_ = transport.WriteError(r.ID, ErrorDetail{
					Name:    "RemoteOperationError",
					Message: opErr.Error(),
					Code:    "FS_IO_ERROR",
				})
			} else {
				_ = transport.WriteResult(r.ID, res)
			}
		}(req, params)
	}

	procMgr.KillAll()
	_ = os.RemoveAll(tmpRoot)
}

func dispatchMethod(
	method string,
	params map[string]interface{},
	pm *ProcessManager,
	streams *streamRegistry,
	eng *processEngine,
	selfHash string,
	tmpRoot string,
	workspace *string,
	leaseDuration *time.Duration,
) (interface{}, error) {
	switch method {
	case "hello":
		if ws, ok := params["workspace"].(string); ok && ws != "" {
			*workspace = ws
		}
		if leaseMs, ok := params["leaseMs"].(float64); ok && leaseMs >= 3000 {
			*leaseDuration = time.Duration(leaseMs) * time.Millisecond
		}
		// Optional sandbox policy, applied to all managed processes.
		if raw, ok := params["sandbox"].(map[string]interface{}); ok {
			policy := &sandboxPolicy{
				ReadOnlyDirs:  stringSlice(raw["readOnlyDirs"]),
				WritableDirs:  stringSlice(raw["writableDirs"]),
				ReadOnlyFiles: stringSlice(raw["readOnlyFiles"]),
			}
			if wrapped, err := applySandboxToArgv([]string{"true"}, policy); err != nil {
				return nil, err // fail closed: reject an unenforceable policy at handshake
			} else if len(wrapped) > 1 {
				eng.sandbox = policy
			}
		}
		exe, _ := os.Executable()
		plat := runtime.GOOS
		if plat != "linux" && plat != "darwin" {
			plat = "linux"
		}
		hello := HelloResponse{
			Protocol:    2,
			Hash:        selfHash,
			Platform:    plat,
			NodeVersion: "native-go",
			Node:        exe,
			Root:        tmpRoot,
			Workspace:   *workspace,
		}
		if eng.security != nil {
			hello.StreamCapability = eng.security.capabilityHex()
		}
		return hello, nil

	case "heartbeat":
		return nil, nil

	case "close":
		go func() {
			time.Sleep(100 * time.Millisecond)
			pm.KillAll()
			_ = os.RemoveAll(tmpRoot)
			os.Exit(0)
		}()
		return nil, nil

	case "executable":
		cmd, _ := params["command"].(string)
		if cmd == "" {
			return "", fmt.Errorf("command required")
		}
		path, err := exec.LookPath(cmd)
		if err != nil {
			return "", err
		}
		return filepath.Abs(path)

	case "terminal.environment":
		shell := os.Getenv("SHELL")
		if shell == "" {
			shell = "/bin/bash"
		}
		return TerminalEnvResponse{
			Platform:     "posix",
			DefaultShell: shell,
		}, nil

	case "exec":
		return pm.handleExec(params)

	case "process.prepare":
		return eng.prepare(params)
	case "process.start":
		return eng.start(params)
	case "process.wait":
		return eng.wait(params)
	case "process.done":
		id, _ := params["id"].(string)
		if proc, ok := eng.get(id); ok {
			select {
			case <-proc.doneCh:
				return eng.doneSnapshot(proc), nil
			default:
				return map[string]interface{}{"done": false}, nil
			}
		}
		return nil, fmt.Errorf("unknown process id")
	case "process.terminate":
		return eng.terminate(params)
	case "terminal.write":
		return eng.shellWrite(params)
	case "terminal.resize":
		return eng.shellResize(params)
	case "terminal.signal":
		return eng.shellSignal(params)
	case "terminal.inspect":
		return eng.shellInspect(params)
	case "terminal.activity":
		return eng.activity(params)

	case "fs.resolve":
		return handleFsResolve(params)
	case "fs.stat":
		return handleFsStat(params)
	case "fs.lstat":
		return handleFsLstat(params)
	case "fs.readText":
		return handleFsReadText(params)
	case "fs.readBytes":
		return handleFsReadBytes(params)
	case "fs.readRange":
		return handleFsReadRange(params)
	case "fs.list":
		return handleFsList(params)
	case "fs.write":
		return handleFsWrite(params)
	case "fs.edit":
		return handleFsEdit(params)
	case "fs.delete":
		return handleFsDelete(params)
	case "fs.move":
		return handleFsMove(params)
	case "fs.writeBytes":
		return handleFsWriteBytes(params)
	case "fs.patch":
		return handleFsPatch(params)
	case "fs.stream":
		return handleFsStream(params, streams)
	case "fs.next":
		return handleFsNext(params, streams)
	case "fs.streamClose":
		return handleFsStreamClose(params, streams)

	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}
