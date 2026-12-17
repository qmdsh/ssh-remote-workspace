package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

// Managed process states. Transitions are one-way: prepared -> started -> exited.
const (
	procPrepared = "prepared"
	procStarted  = "started"
	procExited   = "exited"
)

type streamEndpoint struct {
	Path       string `json:"path"`
	Capability string `json:"capability"`
}

type managedProcess struct {
	id       string
	state    string
	argv     []string
	cwd      string
	env      []string
	terminal bool

	cmd      *exec.Cmd
	ptmx     *os.File
	cancel   func()
	doneOnce sync.Once
	doneCh   chan struct{}

	mu        sync.Mutex
	listener  map[string]*net.UnixListener
	conns     map[string]net.Conn
	connReady map[string]chan struct{}
	// bounded output tails, kept even when a stream is piped to the client
	tails map[string]*tailBuffer

	exitCode   *int
	exitSignal string
	startedAt  time.Time
	endedAt    time.Time
}

type tailBuffer struct {
	mu    sync.Mutex
	data  []byte
	total uint64
	max   int
	sinks []io.Writer
}

func newTailBuffer(max int) *tailBuffer { return &tailBuffer{max: max} }

// Write collects a bounded tail immediately and fans out to any attached
// stream sink. It never blocks on a client, so output collection is
// independent of whether a shell stream consumer has attached.
func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	t.total += uint64(len(p))
	t.data = append(t.data, p...)
	if len(t.data) > t.max {
		t.data = append([]byte(nil), t.data[len(t.data)-t.max:]...)
	}
	sinks := append([]io.Writer(nil), t.sinks...)
	t.mu.Unlock()
	for _, sink := range sinks {
		_, _ = sink.Write(p)
	}
	return len(p), nil
}

func (t *tailBuffer) addSink(w io.Writer) {
	t.mu.Lock()
	t.sinks = append(t.sinks, w)
	t.mu.Unlock()
}

func (t *tailBuffer) snapshot() (tail []byte, total uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]byte(nil), t.data...), t.total
}

// processEngine owns all managed processes and their lifecycle.
type processEngine struct {
	mu        sync.Mutex
	processes map[string]*managedProcess
	root      string // tmpRoot for Unix socket paths
	maxTail   int
	sandbox   *sandboxPolicy
	security  *streamSecurity
}

func newProcessEngine(root string, maxTail int) *processEngine {
	// Unix socket paths are capped at ~104 bytes on macOS. Use a short,
	// explicit /tmp directory rather than the (long) os.TempDir on macOS.
	socketRoot, err := os.MkdirTemp("/tmp", "srw-")
	if err != nil {
		socketRoot = root
	}
	return &processEngine{processes: make(map[string]*managedProcess), root: socketRoot, maxTail: maxTail}
}

func (e *processEngine) dispose() {
	_ = os.RemoveAll(e.root)
}

func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func (e *processEngine) get(id string) (*managedProcess, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	p, ok := e.processes[id]
	return p, ok
}

func stringMap(value interface{}) map[string]interface{} {
	m, _ := value.(map[string]interface{})
	return m
}

// process.prepare creates stream sockets before any target code runs.
func (e *processEngine) prepare(params map[string]interface{}) (interface{}, error) {
	argv := stringSlice(params["argv"])
	if len(argv) == 0 {
		return nil, fmt.Errorf("argv required")
	}
	for _, a := range argv {
		if a == "" {
			return nil, fmt.Errorf("argv contains an empty argument")
		}
	}
	cwd, _ := params["cwd"].(string)
	if cwd == "" {
		return nil, fmt.Errorf("cwd required")
	}
	_, term := params["terminal"]

	// Wrap the target argv with the sandbox self-invocation when a policy is set.
	effectiveArgv := argv
	if e.sandbox != nil {
		wrapped, err := applySandboxToArgv(argv, e.sandbox)
		if err != nil {
			return nil, fmt.Errorf("sandbox policy rejected: %w", err)
		}
		effectiveArgv = wrapped
	}

	id := randomHex(8)
	proc := &managedProcess{
		id:        id,
		state:     procPrepared,
		argv:      effectiveArgv,
		cwd:       cwd,
		terminal:  term,
		doneCh:    make(chan struct{}),
		listener:  make(map[string]*net.UnixListener),
		conns:     make(map[string]net.Conn),
		connReady: make(map[string]chan struct{}),
		tails:     make(map[string]*tailBuffer),
	}
	if env := stringMap(params["env"]); len(env) > 0 {
		for k, v := range env {
			if s, ok := v.(string); ok {
				proc.env = append(proc.env, fmt.Sprintf("%s=%s", k, s))
			}
		}
	}

	streams := map[string]streamEndpoint{}
	kinds := []string{"stdin", "stdout", "stderr", "control"}
	if term {
		kinds = []string{"terminal", "control"}
	}
	for _, kind := range kinds {
		capability := randomHex(32)
		path := filepath.Join(e.root, fmt.Sprintf("p-%s-%s.sock", id, kind))
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
		if err != nil {
			e.cleanup(proc)
			return nil, fmt.Errorf("listen %s: %w", kind, err)
		}
		proc.listener[kind] = listener
		proc.connReady[kind] = make(chan struct{})
		proc.tails[kind] = newTailBuffer(e.maxTail)
		streams[kind] = streamEndpoint{Path: path, Capability: capability}
		// Accept one client connection per stream in the background.
		go acceptOnce(listener, proc, kind)
	}

	e.mu.Lock()
	e.processes[id] = proc
	e.mu.Unlock()
	return map[string]interface{}{"id": id, "streams": streams}, nil
}

// acceptOnce accepts a single connection for one stream and stores it.
func acceptOnce(listener *net.UnixListener, proc *managedProcess, kind string) {
	conn, err := listener.Accept()
	if err != nil {
		return
	}
	proc.mu.Lock()
	proc.conns[kind] = conn
	ready := proc.connReady[kind]
	tail := proc.tails[kind]
	proc.mu.Unlock()
	// stdout/stderr/terminal output streams receive everything the tail
	// collects; register the socket as a sink so late attach still works,
	// replaying the bounded tail first.
	if kind != "stdin" && kind != "control" && tail != nil {
		replay, _ := tail.snapshot()
		if len(replay) > 0 {
			_, _ = conn.Write(replay)
		}
		tail.addSink(conn)
	}
	if ready != nil {
		close(ready)
	}
}

// waitConn returns the stream connection, waiting briefly for the client to attach.
func waitConn(proc *managedProcess, kind string, timeout time.Duration) net.Conn {
	proc.mu.Lock()
	ready := proc.connReady[kind]
	proc.mu.Unlock()
	if ready == nil {
		return nil
	}
	select {
	case <-ready:
		proc.mu.Lock()
		conn := proc.conns[kind]
		proc.mu.Unlock()
		return conn
	case <-time.After(timeout):
		return nil
	}
}

// process.start launches the prepared process and wires its streams.
func (e *processEngine) start(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	proc.mu.Lock()
	if proc.state != procPrepared {
		proc.mu.Unlock()
		return nil, fmt.Errorf("process is not in prepared state")
	}
	proc.state = procStarted
	proc.startedAt = time.Now()
	proc.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	proc.cancel = cancel
	cmd := exec.CommandContext(ctx, proc.argv[0], proc.argv[1:]...)
	cmd.Dir = proc.cwd
	cmd.Env = append(os.Environ(), proc.env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	var ptmx *os.File
	if proc.terminal {
		ws := &pty.Winsize{Rows: 24, Cols: 80}
		if termRaw, ok := params["terminal"].(map[string]interface{}); ok {
			rows, _ := termRaw["rows"].(float64)
			cols, _ := termRaw["cols"].(float64)
			if rows > 0 {
				ws.Rows = uint16(rows)
			}
			if cols > 0 {
				ws.Cols = uint16(cols)
			}
		}
		// Setpgid lets terminate signal the whole foreground group.
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Setpgid: true}
		f, err := pty.StartWithAttrs(cmd, ws, cmd.SysProcAttr)
		if err != nil {
			cancel()
			return nil, fmt.Errorf("start pty: %w", err)
		}
		ptmx = f
		proc.ptmx = ptmx
		go bridgePTY(proc, ptmx)
	} else {
		stdinR, stdinW := io.Pipe()
		cmd.Stdin = stdinR
		// Tail buffers are the direct writers: output is always collected,
		// independent of whether a stream client attaches. Sinks are added
		// on connection by acceptOnce.
		cmd.Stdout = proc.tails["stdout"]
		cmd.Stderr = proc.tails["stderr"]
		if err := cmd.Start(); err != nil {
			cancel()
			stdinW.Close()
			return nil, fmt.Errorf("start process: %w", err)
		}
		go bridgeInto(proc, "stdin", stdinW)
	}
	proc.cmd = cmd

	go func() {
		err := cmd.Wait()
		code := 0
		signal := ""
		if err != nil {
			if exitErr, ok := err.(*exec.ExitError); ok {
				if status, ok := exitErr.Sys().(syscall.WaitStatus); ok {
					if status.Signaled() {
						signal = status.Signal().String()
					} else {
						code = status.ExitStatus()
					}
				} else {
					code = 1
				}
			} else {
				code = 127
			}
		}
		proc.mu.Lock()
		proc.exitCode = &code
		proc.exitSignal = signal
		proc.state = procExited
		proc.endedAt = time.Now()
		proc.mu.Unlock()
		e.cleanup(proc)
		close(proc.doneCh)
	}()

	return map[string]interface{}{"id": id, "started": true}, nil
}

// bridgeInto copies socket bytes into the process stdin writer.
func bridgeInto(proc *managedProcess, kind string, toProc io.WriteCloser) {
	// Always close the process-side writer so cmd.Wait() is not blocked by a
	// stdin copy goroutine when no client ever attaches (bounded wait below).
	go func() {
		defer toProc.Close()
		conn := waitConn(proc, kind, 500*time.Millisecond)
		if conn == nil {
			return
		}
		buf := make([]byte, 32*1024)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				if _, werr := toProc.Write(buf[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
}

// bridgeFrom copies process output into the socket and a bounded tail buffer.
// bridgePTY copies PTY output into the tail (which fans out to the attached
// terminal sink) and socket input into the PTY master.
func bridgePTY(proc *managedProcess, ptmx *os.File) {
	proc.mu.Lock()
	tail := proc.tails["terminal"]
	proc.mu.Unlock()
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := ptmx.Read(buf)
			if n > 0 && tail != nil {
				_, _ = tail.Write(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	conn := waitConn(proc, "terminal", 10*time.Second)
	if conn != nil {
		go func() {
			buf := make([]byte, 32*1024)
			for {
				n, err := conn.Read(buf)
				if n > 0 {
					if _, werr := ptmx.Write(buf[:n]); werr != nil {
						return
					}
				}
				if err != nil {
					return
				}
			}
		}()
	}
}

func (e *processEngine) wait(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	timeout := 30 * time.Second
	if ms, ok := params["timeoutMs"].(float64); ok && ms > 0 {
		timeout = time.Duration(ms) * time.Millisecond
	}
	select {
	case <-proc.doneCh:
		return e.doneSnapshot(proc), nil
	case <-time.After(timeout):
		return map[string]interface{}{"done": false}, nil
	}
}

func (e *processEngine) doneSnapshot(proc *managedProcess) map[string]interface{} {
	proc.mu.Lock()
	code := proc.exitCode
	signal := proc.exitSignal
	proc.mu.Unlock()
	outcome := map[string]interface{}{"exitCode": nil, "signal": nil}
	if code != nil {
		outcome["exitCode"] = *code
	}
	if signal != "" {
		outcome["signal"] = signal
	}
	collected := map[string]interface{}{}
	for kind, tail := range proc.tails {
		data, total := tail.snapshot()
		collected[kind] = map[string]interface{}{
			"tail":       base64Encode(data),
			"totalBytes": total,
		}
	}
	if e.security != nil {
		collected = e.security.sealSnapshots(proc.id, collected)
	}
	return map[string]interface{}{
		"done":      true,
		"outcome":   outcome,
		"collected": collected,
		"spills":    map[string]interface{}{},
	}
}

func (e *processEngine) terminate(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	signal, _ := params["signal"].(string)
	if signal == "" {
		signal = "SIGTERM"
	}
	proc.mu.Lock()
	started := proc.state == procStarted
	cmd := proc.cmd
	ptmx := proc.ptmx
	proc.mu.Unlock()

	if !started || cmd == nil || cmd.Process == nil {
		return map[string]interface{}{"terminated": false}, nil
	}
	sig := signalFromName(signal)
	// Signal the process group when possible so children die too.
	if cmd.SysProcAttr != nil && (cmd.SysProcAttr.Setsid || cmd.SysProcAttr.Setpgid) {
		_ = syscall.Kill(-cmd.Process.Pid, sig)
	} else {
		_ = cmd.Process.Signal(sig)
	}
	if ptmx != nil {
		_ = ptmx.Close()
	}
	if proc.cancel != nil {
		proc.cancel()
	}
	return map[string]interface{}{"terminated": true}, nil
}

func signalFromName(name string) syscall.Signal {
	switch name {
	case "SIGKILL":
		return syscall.SIGKILL
	case "SIGINT":
		return syscall.SIGINT
	case "SIGHUP":
		return syscall.SIGHUP
	case "SIGQUIT":
		return syscall.SIGQUIT
	default:
		return syscall.SIGTERM
	}
}

func base64Encode(data []byte) string {
	return base64.StdEncoding.EncodeToString(data)
}

func (e *processEngine) shellWrite(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	data := []byte(paramsString(params, "data"))
	proc.mu.Lock()
	conn := proc.conns["terminal"]
	ptmx := proc.ptmx
	proc.mu.Unlock()
	if ptmx != nil {
		n, err := ptmx.Write(data)
		return map[string]interface{}{"written": n}, err
	}
	if conn != nil {
		n, err := conn.Write(data)
		return map[string]interface{}{"written": n}, err
	}
	return nil, fmt.Errorf("no writable terminal stream")
}

func (e *processEngine) shellResize(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	rows, _ := params["rows"].(float64)
	cols, _ := params["cols"].(float64)
	if rows <= 0 || cols <= 0 {
		return nil, fmt.Errorf("rows and cols must be positive")
	}
	proc.mu.Lock()
	ptmx := proc.ptmx
	proc.mu.Unlock()
	if ptmx == nil {
		return nil, fmt.Errorf("process has no terminal")
	}
	if err := pty.Setsize(ptmx, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)}); err != nil {
		return nil, err
	}
	return map[string]interface{}{"resized": true}, nil
}

func (e *processEngine) shellSignal(params map[string]interface{}) (interface{}, error) {
	return e.terminate(map[string]interface{}{"id": params["id"], "signal": params["signal"]})
}

func (e *processEngine) shellInspect(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	proc.mu.Lock()
	state := proc.state
	cmd := proc.cmd
	proc.mu.Unlock()
	foreground := map[string]interface{}{"processGroupId": 0, "inputWaiting": false}
	if cmd != nil && cmd.Process != nil {
		foreground["processGroupId"] = cmd.Process.Pid
	}
	return map[string]interface{}{
		"state":      state,
		"foreground": foreground,
	}, nil
}

func (e *processEngine) activity(params map[string]interface{}) (interface{}, error) {
	id, _ := params["id"].(string)
	proc, ok := e.get(id)
	if !ok {
		return nil, fmt.Errorf("unknown process id")
	}
	proc.mu.Lock()
	state := proc.state
	proc.mu.Unlock()
	activity := "busy"
	if state == procExited {
		activity = "idle"
	} else if state == procPrepared {
		activity = "unknown"
	}
	return map[string]interface{}{"state": activity, "revision": time.Now().UnixNano()}, nil
}

func paramsString(params map[string]interface{}, key string) string {
	s, _ := params[key].(string)
	return s
}

func (e *processEngine) cleanup(proc *managedProcess) {
	proc.mu.Lock()
	defer proc.mu.Unlock()
	for _, l := range proc.listener {
		_ = l.Close()
		_ = os.Remove(l.Addr().String())
	}
	for _, c := range proc.conns {
		_ = c.Close()
	}
	if proc.ptmx != nil {
		_ = proc.ptmx.Close()
	}
	if proc.cancel != nil {
		proc.cancel()
	}
}

func (e *processEngine) killAll() {
	e.mu.Lock()
	ids := make([]string, 0, len(e.processes))
	for id := range e.processes {
		ids = append(ids, id)
	}
	e.mu.Unlock()
	for _, id := range ids {
		if proc, ok := e.get(id); ok {
			_, _ = e.terminate(map[string]interface{}{"id": id, "signal": "SIGKILL"})
			e.cleanup(proc)
		}
	}
}
