package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestFsDeleteAndVersionGuard(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	version := versionOf(path)
	target := map[string]interface{}{"targetKey": path, "displayPath": path}

	result, err := handleFsDelete(map[string]interface{}{
		"target":   target,
		"expected": map[string]interface{}{"version": version},
	})
	if err != nil {
		t.Fatalf("delete with matching guard: %v", err)
	}
	out := result.(map[string]interface{})
	if out["before"] == nil || *out["before"].(*string) != "hello" {
		t.Fatalf("unexpected before: %#v", out["before"])
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("file should be deleted: %v", err)
	}
}

func TestFsDeleteGuardMismatch(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.txt")
	os.WriteFile(path, []byte("hello"), 0o644)
	target := map[string]interface{}{"targetKey": path, "displayPath": path}
	_, err := handleFsDelete(map[string]interface{}{
		"target":   target,
		"expected": map[string]interface{}{"version": "wrong"},
	})
	if err == nil {
		t.Fatal("expected guard mismatch")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("file must still exist after failed guard: %v", err)
	}
}

func TestFsWriteBytes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "b.bin")
	target := map[string]interface{}{"targetKey": path, "displayPath": path}
	data := []byte{0, 1, 2, 255}
	result, err := handleFsWriteBytes(map[string]interface{}{
		"target": target,
		"data":   base64.StdEncoding.EncodeToString(data),
	})
	if err != nil {
		t.Fatal(err)
	}
	out := result.(map[string]interface{})
	if out["operation"] != "create" {
		t.Fatalf("expected create, got %#v", out["operation"])
	}
	got, _ := os.ReadFile(path)
	if string(got) != string(data) {
		t.Fatalf("byte mismatch: %v", got)
	}
}

func TestFsWriteBytesIntent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "b.bin")
	target := map[string]interface{}{"targetKey": path, "displayPath": path}
	createIfAbsent := map[string]interface{}{"kind": "createIfAbsent"}
	if _, err := handleFsWriteBytes(map[string]interface{}{"target": target, "data": "", "expected": createIfAbsent}); err != nil {
		t.Fatal(err)
	}
	if _, err := handleFsWriteBytes(map[string]interface{}{"target": target, "data": "", "expected": createIfAbsent}); err == nil {
		t.Fatal("createIfAbsent must fail when file exists")
	}
}

func TestFsPatch(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "p.txt")
	os.WriteFile(path, []byte("alpha\nbeta\ngamma"), 0o644)
	target := map[string]interface{}{"targetKey": path, "displayPath": path}
	hunks := []interface{}{map[string]interface{}{
		"lineNumber": float64(2),
		"oldLines":   []interface{}{"beta"},
		"newLines":   []interface{}{"BETA", "inserted"},
	}}
	result, err := handleFsPatch(map[string]interface{}{"target": target, "hunks": hunks})
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(path)
	if string(got) != "alpha\nBETA\ninserted\ngamma" {
		t.Fatalf("unexpected patched content: %q", got)
	}
	out := result.(map[string]interface{})
	if out["before"] != "alpha\nbeta\ngamma" {
		t.Fatalf("unexpected before: %#v", out["before"])
	}
}

func TestFsMove(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.txt")
	dst := filepath.Join(dir, "dst.txt")
	os.WriteFile(src, []byte("content"), 0o644)
	result, err := handleFsMove(map[string]interface{}{
		"source":      map[string]interface{}{"targetKey": src, "displayPath": src},
		"destination": map[string]interface{}{"targetKey": dst, "displayPath": dst},
		"options":     map[string]interface{}{},
	})
	if err != nil {
		t.Fatal(err)
	}
	out := result.(map[string]interface{})
	if out["sourceDeleted"] != true {
		t.Fatalf("expected sourceDeleted true: %#v", out)
	}
	got, _ := os.ReadFile(dst)
	if string(got) != "content" {
		t.Fatalf("destination content mismatch: %q", got)
	}
}

func TestStreamLifecycle(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.txt")
	os.WriteFile(path, []byte("one\ntwo\nthree"), 0o644)
	registry := newStreamRegistry()
	target := map[string]interface{}{"targetKey": path, "displayPath": path}

	opened, err := handleFsStream(map[string]interface{}{"target": target}, registry)
	if err != nil {
		t.Fatal(err)
	}
	id := opened.(map[string]interface{})["id"].(string)

	want := []string{"one", "two", "three"}
	for _, expected := range want {
		next, err := handleFsNext(map[string]interface{}{"id": id}, registry)
		if err != nil {
			t.Fatal(err)
		}
		frame := next.(map[string]interface{})
		if frame["done"] != false || frame["value"] != expected {
			t.Fatalf("unexpected stream frame: %#v", frame)
		}
	}
	last, _ := handleFsNext(map[string]interface{}{"id": id}, registry)
	if last.(map[string]interface{})["done"] != true {
		t.Fatalf("expected done: %#v", last)
	}
	if _, err := handleFsStreamClose(map[string]interface{}{"id": id}, registry); err != nil {
		t.Fatal(err)
	}
	if _, err := handleFsNext(map[string]interface{}{"id": id}, registry); err == nil {
		t.Fatal("closed stream id must fail")
	}
}

func TestApplyHunksMismatch(t *testing.T) {
	_, err := applyHunks("a\nb", []interface{}{map[string]interface{}{
		"lineNumber": float64(1),
		"oldLines":   []interface{}{"WRONG"},
		"newLines":   []interface{}{"x"},
	}})
	if err == nil {
		t.Fatal("context mismatch must fail")
	}
}
