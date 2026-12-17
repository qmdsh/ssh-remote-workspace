package main

// Extended filesystem operations for protocol v2: guarded delete/move,
// bounded byte writes, hunk patch, and bounded streamed text reads.
// These follow the upstream @deepseek-ai/dsh-ssh schema shapes so the JS
// client can reuse the same result contracts.

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxByteWriteBytes = 8 * 1024 * 1024

type streamState struct {
	lines    []string
	position int
	lastUse  time.Time
}

type streamRegistry struct {
	mu      sync.Mutex
	streams map[string]*streamState
	counter uint64
}

func newStreamRegistry() *streamRegistry {
	return &streamRegistry{streams: make(map[string]*streamState)}
}

func (r *streamRegistry) create(lines []string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	id := fmt.Sprintf("s-%d-%s", atomic.AddUint64(&r.counter, 1), hex.EncodeToString(randomBytes(8)))
	r.streams[id] = &streamState{lines: lines, lastUse: time.Now()}
	return id
}

func (r *streamRegistry) next(id string) (done bool, value string, ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	state, found := r.streams[id]
	if !found {
		return false, "", false
	}
	state.lastUse = time.Now()
	if state.position >= len(state.lines) {
		return true, "", true
	}
	value = state.lines[state.position]
	state.position++
	return false, value, true
}

func (r *streamRegistry) close(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, found := r.streams[id]; !found {
		return false
	}
	delete(r.streams, id)
	return true
}

func (r *streamRegistry) reap(maxIdle time.Duration, maxStreams int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	for id, state := range r.streams {
		if now.Sub(state.lastUse) > maxIdle {
			delete(r.streams, id)
		}
	}
	for len(r.streams) > maxStreams {
		for id := range r.streams {
			delete(r.streams, id)
			break
		}
	}
}

func randomBytes(n int) []byte {
	buf := make([]byte, n)
	if _, err := io.ReadFull(cryptoRandReader{}, buf); err != nil {
		for i := range buf {
			buf[i] = byte(time.Now().UnixNano() >> uint(i%8))
		}
	}
	return buf
}

type cryptoRandReader struct{}

func (cryptoRandReader) Read(p []byte) (int, error) {
	f, err := os.Open("/dev/urandom")
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return f.Read(p)
}

func targetKey(params map[string]interface{}, field string) (string, error) {
	raw, ok := params[field].(map[string]interface{})
	if !ok {
		return "", fmt.Errorf("%s required", field)
	}
	key, _ := raw["targetKey"].(string)
	if key == "" {
		return "", fmt.Errorf("%s.targetKey required", field)
	}
	return key, nil
}

func guardMatches(expected interface{}, currentVersion string, exists bool) bool {
	if expected == nil {
		return true
	}
	intent, ok := expected.(map[string]interface{})
	if !ok {
		return false
	}
	kind, _ := intent["kind"].(string)
	switch kind {
	case "createIfAbsent":
		return !exists
	case "replaceIfVersion":
		version, _ := intent["version"].(string)
		return exists && version == currentVersion
	default:
		return false
	}
}

func versionOf(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x-%x", fi.ModTime().UnixNano(), fi.Size())
}

func atomicWriteBytes(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".dsh-write-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func versionGuardMatches(expected interface{}, currentVersion string, exists bool) bool {
	if expected == nil {
		return true
	}
	guard, ok := expected.(map[string]interface{})
	if !ok {
		return false
	}
	version, _ := guard["version"].(string)
	return exists && version == currentVersion
}

func boundedBasis(path string, maxBytes int) *string {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	if len(data) > maxBytes {
		data = data[:maxBytes]
	}
	text := string(data)
	return &text
}

func handleFsDelete(params map[string]interface{}) (interface{}, error) {
	key, err := targetKey(params, "target")
	if err != nil {
		return nil, err
	}
	_, statErr := os.Stat(key)
	exists := statErr == nil
	if !exists && !os.IsNotExist(statErr) {
		return nil, statErr
	}
	if !versionGuardMatches(params["expected"], versionOf(key), exists) {
		return nil, fmt.Errorf("version guard mismatch for delete")
	}
	before := boundedBasis(key, 64*1024)
	if exists {
		if err := os.Remove(key); err != nil {
			return nil, err
		}
	}
	return map[string]interface{}{"before": before}, nil
}

func handleFsMove(params map[string]interface{}) (interface{}, error) {
	source, err := targetKey(params, "source")
	if err != nil {
		return nil, err
	}
	destination, err := targetKey(params, "destination")
	if err != nil {
		return nil, err
	}
	options, _ := params["options"].(map[string]interface{})

	_, srcErr := os.Stat(source)
	srcExists := srcErr == nil
	if !srcExists && !os.IsNotExist(srcErr) {
		return nil, srcErr
	}
	sourceBefore := boundedBasis(source, 64*1024)
	if !versionGuardMatches(options["expectedSource"], versionOf(source), srcExists) {
		return nil, fmt.Errorf("source version guard mismatch")
	}

	_, dstErr := os.Stat(destination)
	dstExists := dstErr == nil
	version := versionOf(destination)
	var dstBefore *string
	if dstExists {
		dstBefore = boundedBasis(destination, 64*1024)
	}
	if intent, ok := options["expectedDestination"]; ok && !guardMatches(intent, version, dstExists) {
		return nil, fmt.Errorf("destination write intent mismatch")
	}

	if !srcExists {
		return nil, fmt.Errorf("move source does not exist")
	}

	var content []byte
	if hunks, ok := options["hunks"].([]interface{}); ok && len(hunks) > 0 {
		original, readErr := os.ReadFile(source)
		if readErr != nil {
			return nil, readErr
		}
		patched, patchErr := applyHunks(string(original), hunks)
		if patchErr != nil {
			return nil, patchErr
		}
		content = []byte(patched)
	} else {
		content, err = os.ReadFile(source)
		if err != nil {
			return nil, err
		}
	}

	operation := "create"
	if dstExists {
		operation = "update"
	}
	if err := atomicWriteBytes(destination, content); err != nil {
		return nil, err
	}
	newVersion := versionOf(destination)
	destinationResult := map[string]interface{}{
		"operation": operation, "version": newVersion,
		"before": dstBefore, "after": string(content),
	}

	if err := os.Remove(source); err != nil {
		return map[string]interface{}{
			"sourceBefore":  sourceBefore,
			"destination":   destinationResult,
			"sourceDeleted": false,
			"sourceFailure": map[string]interface{}{
				"code": "FS_IO_ERROR", "message": err.Error(),
			},
		}, nil
	}
	return map[string]interface{}{
		"sourceBefore":  sourceBefore,
		"destination":   destinationResult,
		"sourceDeleted": true,
	}, nil
}

func handleFsWriteBytes(params map[string]interface{}) (interface{}, error) {
	key, err := targetKey(params, "target")
	if err != nil {
		return nil, err
	}
	encoded, _ := params["data"].(string)
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("invalid base64 data: %w", err)
	}
	if len(data) > maxByteWriteBytes {
		return nil, fmt.Errorf("byte write exceeds the 8 MiB limit")
	}
	_, statErr := os.Stat(key)
	exists := statErr == nil
	if !guardMatches(params["expected"], versionOf(key), exists) {
		return nil, fmt.Errorf("write intent mismatch")
	}
	operation := "create"
	if exists {
		operation = "update"
	}
	if err := atomicWriteBytes(key, data); err != nil {
		return nil, err
	}
	return map[string]interface{}{"operation": operation, "version": versionOf(key)}, nil
}

func applyHunks(original string, hunks []interface{}) (string, error) {
	lines := strings.Split(original, "\n")
	offset := 0
	for i, raw := range hunks {
		hunk, ok := raw.(map[string]interface{})
		if !ok {
			return "", fmt.Errorf("hunk %d is not an object", i)
		}
		lineNumber, ok := hunk["lineNumber"].(float64)
		if !ok || lineNumber < 1 {
			return "", fmt.Errorf("hunk %d has invalid lineNumber", i)
		}
		oldLines := stringSlice(hunk["oldLines"])
		newLines := stringSlice(hunk["newLines"])
		start := int(lineNumber) - 1 + offset
		if start < 0 || start > len(lines) {
			return "", fmt.Errorf("hunk %d lineNumber out of range", i)
		}
		end := start + len(oldLines)
		if end > len(lines) {
			return "", fmt.Errorf("hunk %d exceeds file length", i)
		}
		for j := range oldLines {
			if lines[start+j] != oldLines[j] {
				return "", fmt.Errorf("hunk %d context mismatch at line %d", i, start+j+1)
			}
		}
		next := make([]string, 0, len(lines)-len(oldLines)+len(newLines))
		next = append(next, lines[:start]...)
		next = append(next, newLines...)
		next = append(next, lines[end:]...)
		lines = next
		offset += len(newLines) - len(oldLines)
	}
	return strings.Join(lines, "\n"), nil
}

func stringSlice(value interface{}) []string {
	raw, ok := value.([]interface{})
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func handleFsPatch(params map[string]interface{}) (interface{}, error) {
	key, err := targetKey(params, "target")
	if err != nil {
		return nil, err
	}
	beforeBytes, err := os.ReadFile(key)
	if err != nil {
		return nil, err
	}
	before := string(beforeBytes)
	if guard, ok := params["expected"].(map[string]interface{}); ok {
		if !versionGuardMatches(guard, versionOf(key), true) {
			return nil, fmt.Errorf("patch version guard mismatch")
		}
	}
	hunks, ok := params["hunks"].([]interface{})
	if !ok {
		return nil, fmt.Errorf("hunks required")
	}
	after, err := applyHunks(before, hunks)
	if err != nil {
		return nil, err
	}
	if err := atomicWriteBytes(key, []byte(after)); err != nil {
		return nil, err
	}
	return map[string]interface{}{"version": versionOf(key), "before": before, "after": after}, nil
}

func handleFsStream(params map[string]interface{}, registry *streamRegistry) (interface{}, error) {
	key, err := targetKey(params, "target")
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(key)
	if err != nil {
		return nil, err
	}
	registry.reap(5*time.Minute, 128)
	lines := strings.Split(string(data), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return map[string]interface{}{"id": registry.create(lines)}, nil
}

func handleFsNext(params map[string]interface{}, registry *streamRegistry) (interface{}, error) {
	id, _ := params["id"].(string)
	done, value, ok := registry.next(id)
	if !ok {
		return nil, fmt.Errorf("unknown stream id")
	}
	result := map[string]interface{}{"done": done}
	if !done {
		result["value"] = value
	}
	return result, nil
}

func handleFsStreamClose(params map[string]interface{}, registry *streamRegistry) (interface{}, error) {
	id, _ := params["id"].(string)
	registry.close(id)
	return nil, nil
}

func digestBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
