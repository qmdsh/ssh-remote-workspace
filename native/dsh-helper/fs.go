package main

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type FsTarget struct {
	TargetKey   string `json:"targetKey"`
	DisplayPath string `json:"displayPath"`
}

type FsInfo struct {
	Version string `json:"version"`
	Type    string `json:"type"` // "file" | "directory" | "other"
	Size    int64  `json:"size,omitempty"`
}

type FsPathInfo struct {
	Version string `json:"version"`
	Type    string `json:"type"` // "file" | "directory" | "symlink" | "other"
	Size    int64  `json:"size,omitempty"`
}

type FsDirEntry struct {
	Name    string   `json:"name"`
	Type    string   `json:"type"` // "file" | "directory" | "other"
	Target  FsTarget `json:"target"`
	Version string   `json:"version,omitempty"`
	Size    int64    `json:"size,omitempty"`
}

type FsWriteOutcome struct {
	Operation string  `json:"operation"` // "create" | "update"
	Version   string  `json:"version"`
	Before    *string `json:"before"`
	After     string  `json:"after"`
}

type FsEditOutcome struct {
	Version string `json:"version"`
	Before  string `json:"before"`
	After   string `json:"after"`
}

// computeVersion generates an etag-like version string from mtime and size.
func computeVersion(fi os.FileInfo) string {
	return fmt.Sprintf("%x-%x", fi.ModTime().UnixNano(), fi.Size())
}

func resolvePath(p, cwd string) (string, error) {
	if !filepath.IsAbs(p) {
		if cwd != "" {
			p = filepath.Join(cwd, p)
		} else {
			dir, _ := os.Getwd()
			p = filepath.Join(dir, p)
		}
	}
	p = filepath.Clean(p)
	real, err := filepath.EvalSymlinks(p)
	if err == nil {
		return real, nil
	}
	return p, nil
}

func handleFsResolve(params map[string]interface{}) (interface{}, error) {
	p, _ := params["path"].(string)
	cwd, _ := params["cwd"].(string)
	if p == "" {
		p = "."
	}
	real, err := resolvePath(p, cwd)
	if err != nil {
		return nil, err
	}
	return FsTarget{
		TargetKey:   real,
		DisplayPath: real,
	}, nil
}

func handleFsStat(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	fi, err := os.Stat(targetKey)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	t := "other"
	if fi.IsDir() {
		t = "directory"
	} else if fi.Mode().IsRegular() {
		t = "file"
	}

	return FsInfo{
		Version: computeVersion(fi),
		Type:    t,
		Size:    fi.Size(),
	}, nil
}

func handleFsLstat(params map[string]interface{}) (interface{}, error) {
	p, _ := params["path"].(string)
	cwd, _ := params["cwd"].(string)
	real, err := resolvePath(p, cwd)
	if err != nil {
		return nil, err
	}
	fi, err := os.Lstat(real)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	t := "other"
	if fi.Mode()&os.ModeSymlink != 0 {
		t = "symlink"
	} else if fi.IsDir() {
		t = "directory"
	} else if fi.Mode().IsRegular() {
		t = "file"
	}

	return FsPathInfo{
		Version: computeVersion(fi),
		Type:    t,
		Size:    fi.Size(),
	}, nil
}

func handleFsReadText(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	data, err := os.ReadFile(targetKey)
	if err != nil {
		return nil, err
	}
	return string(data), nil
}

func handleFsReadBytes(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	maxBytes := 64 * 1024 * 1024
	if mb, ok := params["maxBytes"].(float64); ok && mb > 0 {
		maxBytes = int(mb)
	}

	f, err := os.Open(targetKey)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	buf := make([]byte, maxBytes)
	n, err := io.ReadFull(f, buf)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, err
	}
	return base64.StdEncoding.EncodeToString(buf[:n]), nil
}

func handleFsReadRange(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	offset, _ := params["offset"].(float64)
	length, _ := params["length"].(float64)

	f, err := os.Open(targetKey)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	if _, err := f.Seek(int64(offset), io.SeekStart); err != nil {
		return nil, err
	}

	buf := make([]byte, int(length))
	n, err := io.ReadFull(f, buf)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, err
	}
	return base64.StdEncoding.EncodeToString(buf[:n]), nil
}

func handleFsList(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	entries, err := os.ReadDir(targetKey)
	if err != nil {
		return nil, err
	}

	result := make([]FsDirEntry, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		t := "other"
		if entry.IsDir() {
			t = "directory"
		} else if info.Mode().IsRegular() {
			t = "file"
		}
		fullPath := filepath.Join(targetKey, entry.Name())
		result = append(result, FsDirEntry{
			Name: entry.Name(),
			Type: t,
			Target: FsTarget{
				TargetKey:   fullPath,
				DisplayPath: fullPath,
			},
			Version: computeVersion(info),
			Size:    info.Size(),
		})
	}
	return result, nil
}

func handleFsWrite(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	content, _ := params["content"].(string)

	var before *string
	operation := "create"
	if oldData, err := os.ReadFile(targetKey); err == nil {
		s := string(oldData)
		before = &s
		operation = "update"
	}

	// Atomic write via temp file
	dir := filepath.Dir(targetKey)
	_ = os.MkdirAll(dir, 0o755)
	tmpFile, err := os.CreateTemp(dir, ".dsh-write-*")
	if err != nil {
		return nil, err
	}
	tmpName := tmpFile.Name()
	defer os.Remove(tmpName)

	if _, err := tmpFile.WriteString(content); err != nil {
		tmpFile.Close()
		return nil, err
	}
	if err := tmpFile.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpName, targetKey); err != nil {
		return nil, err
	}

	fi, _ := os.Stat(targetKey)
	var ver string
	if fi != nil {
		ver = computeVersion(fi)
	} else {
		ver = fmt.Sprintf("%x", sha256.Sum256([]byte(content)))
	}

	return FsWriteOutcome{
		Operation: operation,
		Version:   ver,
		Before:    before,
		After:     content,
	}, nil
}

func handleFsEdit(params map[string]interface{}) (interface{}, error) {
	targetRaw, ok := params["target"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("target required")
	}
	targetKey, _ := targetRaw["targetKey"].(string)
	editMap, _ := params["edit"].(map[string]interface{})
	oldString, _ := editMap["oldString"].(string)
	newString, _ := editMap["newString"].(string)
	replaceAll, _ := editMap["replaceAll"].(bool)

	data, err := os.ReadFile(targetKey)
	if err != nil {
		return nil, err
	}
	before := string(data)

	if !strings.Contains(before, oldString) {
		return nil, fmt.Errorf("target string not found in file")
	}

	var after string
	if replaceAll {
		after = strings.ReplaceAll(before, oldString, newString)
	} else {
		after = strings.Replace(before, oldString, newString, 1)
	}

	// Atomic write via temp file
	dir := filepath.Dir(targetKey)
	tmpFile, err := os.CreateTemp(dir, ".dsh-edit-*")
	if err != nil {
		return nil, err
	}
	tmpName := tmpFile.Name()
	defer os.Remove(tmpName)

	if _, err := tmpFile.WriteString(after); err != nil {
		tmpFile.Close()
		return nil, err
	}
	if err := tmpFile.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpName, targetKey); err != nil {
		return nil, err
	}

	fi, _ := os.Stat(targetKey)
	var ver string
	if fi != nil {
		ver = computeVersion(fi)
	} else {
		ver = fmt.Sprintf("%x-%d", sha256.Sum256([]byte(after)), time.Now().UnixNano())
	}

	return FsEditOutcome{
		Version: ver,
		Before:  before,
		After:   after,
	}, nil
}
