package main

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func shortTempRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "srw-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestProcessLifecycle(t *testing.T) {
	root := shortTempRoot(t)
	eng := newProcessEngine(root, 64*1024)
	cwd, _ := os.Getwd()

	prepared, err := eng.prepare(map[string]interface{}{
		"argv": []interface{}{"sh", "-c", "printf out; printf err >&2; exit 3"},
		"cwd":  cwd,
	})
	if err != nil {
		t.Fatal(err)
	}
	pm := prepared.(map[string]interface{})
	id := pm["id"].(string)
	streams := pm["streams"].(map[string]streamEndpoint)
	if _, ok := streams["stdout"]; !ok {
		t.Fatal("stdout endpoint missing")
	}
	if _, ok := streams["stderr"]; !ok {
		t.Fatal("stderr endpoint missing")
	}

	// Connect to output sockets before start so no output is lost.
	stdoutConn, err := net.Dial("unix", streams["stdout"].Path)
	if err != nil {
		t.Fatal(err)
	}
	defer stdoutConn.Close()
	stderrConn, err := net.Dial("unix", streams["stderr"].Path)
	if err != nil {
		t.Fatal(err)
	}
	defer stderrConn.Close()

	if _, err := eng.start(map[string]interface{}{"id": id}); err != nil {
		t.Fatal(err)
	}

	got, _ := io.ReadAll(stdoutConn)
	gotErr, _ := io.ReadAll(stderrConn)
	if string(got) != "out" || string(gotErr) != "err" {
		t.Fatalf("stream output mismatch: out=%q err=%q", got, gotErr)
	}

	waited, err := eng.wait(map[string]interface{}{"id": id, "timeoutMs": float64(5000)})
	if err != nil {
		t.Fatal(err)
	}
	snap := waited.(map[string]interface{})
	if snap["done"] != true {
		t.Fatalf("process should be done: %#v", snap)
	}
	outcome := snap["outcome"].(map[string]interface{})
	if outcome["exitCode"] != 3 {
		t.Fatalf("expected exit code 3: %#v", outcome)
	}
}

func TestProcessTerminate(t *testing.T) {
	root := shortTempRoot(t)
	eng := newProcessEngine(root, 64*1024)
	cwd, _ := os.Getwd()

	prepared, err := eng.prepare(map[string]interface{}{
		"argv": []interface{}{"sh", "-c", "sleep 30"},
		"cwd":  cwd,
	})
	if err != nil {
		t.Fatal(err)
	}
	id := prepared.(map[string]interface{})["id"].(string)
	if _, err := eng.start(map[string]interface{}{"id": id}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)

	result, err := eng.terminate(map[string]interface{}{"id": id, "signal": "SIGKILL"})
	if err != nil {
		t.Fatal(err)
	}
	if result.(map[string]interface{})["terminated"] != true {
		t.Fatalf("terminate failed: %#v", result)
	}
	waited, _ := eng.wait(map[string]interface{}{"id": id, "timeoutMs": float64(3000)})
	if waited.(map[string]interface{})["done"] != true {
		t.Fatal("process should exit after kill")
	}
}

func TestPTYLifecycle(t *testing.T) {
	if os.Getenv("SSH_RW_PTY_TEST") == "" {
		t.Skip("set SSH_RW_PTY_TEST=1 to run the PTY test (needs a TTY-capable environment)")
	}
	root := shortTempRoot(t)
	eng := newProcessEngine(root, 64*1024)
	cwd, _ := os.Getwd()

	prepared, err := eng.prepare(map[string]interface{}{
		"argv":     []interface{}{"sh"},
		"cwd":      cwd,
		"terminal": map[string]interface{}{"rows": float64(24), "cols": float64(80)},
	})
	if err != nil {
		t.Fatal(err)
	}
	pm := prepared.(map[string]interface{})
	id := pm["id"].(string)
	streams := pm["streams"].(map[string]streamEndpoint)
	conn, err := net.Dial("unix", streams["terminal"].Path)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if _, err := eng.start(map[string]interface{}{"id": id}); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.shellResize(map[string]interface{}{"id": id, "rows": float64(40), "cols": float64(120)}); err != nil {
		t.Fatalf("resize: %v", err)
	}
	_, _ = conn.Write([]byte("echo PTYOK\nexit\n"))
	data, _ := io.ReadAll(conn)
	if !contains(string(data), "PTYOK") {
		t.Fatalf("PTY output missing marker: %q", data)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestTailBuffer(t *testing.T) {
	buf := newTailBuffer(4)
	buf.Write([]byte("abcdef"))
	tail, total := buf.snapshot()
	if string(tail) != "cdef" || total != 6 {
		t.Fatalf("unexpected tail=%q total=%d", tail, total)
	}
}

func TestProcessSocketsCleanedUp(t *testing.T) {
	root := shortTempRoot(t)
	eng := newProcessEngine(root, 64*1024)
	cwd, _ := os.Getwd()
	prepared, _ := eng.prepare(map[string]interface{}{
		"argv": []interface{}{"true"},
		"cwd":  cwd,
	})
	id := prepared.(map[string]interface{})["id"].(string)
	eng.start(map[string]interface{}{"id": id})
	eng.wait(map[string]interface{}{"id": id, "timeoutMs": float64(3000)})
	preparedMap := prepared.(map[string]interface{})["streams"].(map[string]streamEndpoint)
	for kind, endpoint := range preparedMap {
		if _, err := os.Stat(filepath.Join(root, filepath.Base(endpoint.Path))); err == nil {
			t.Fatalf("%s socket not cleaned up: %s", kind, endpoint.Path)
		}
	}
}
