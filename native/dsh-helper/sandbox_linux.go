//go:build linux

package main

// Landlock sandbox: restrict a child process to a filesystem whitelist.
// Applied through a self re-exec: the helper launches itself with a private
// __sandbox argument, the child locks itself down, then syscall.Exec replaces
// the process image with the target command. The lock is inherited by all
// descendants and cannot be lifted.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"syscall"

	"github.com/landlock-lsm/go-landlock/landlock"
)

// sandboxPolicy is passed to the sandbox child via a JSON argument.
type sandboxPolicy struct {
	ReadOnlyDirs  []string `json:"readOnlyDirs,omitempty"`
	WritableDirs  []string `json:"writableDirs,omitempty"`
	ReadOnlyFiles []string `json:"readOnlyFiles,omitempty"`
}

// sandboxArgPrefix marks the private self-invocation mode.
const sandboxArgPrefix = "__sandbox:"

// sandboxCommand returns an argv that re-execs this helper in sandbox mode
// wrapping the target argv. The caller replaces its cmd with these argv.
func sandboxCommand(policy sandboxPolicy, argv []string) ([]string, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(policy)
	if err != nil {
		return nil, err
	}
	wrapped := []string{self, sandboxArgPrefix + string(encoded), "--"}
	wrapped = append(wrapped, argv...)
	return wrapped, nil
}

// trySandboxChild detects the private sandbox mode. If the first argument is
// the sandbox marker, it applies Landlock (fail-closed) and never returns.
func trySandboxChild() {
	if len(os.Args) < 3 {
		return
	}
	if len(os.Args[1]) < len(sandboxArgPrefix) || os.Args[1][:len(sandboxArgPrefix)] != sandboxArgPrefix {
		return
	}
	encoded := os.Args[1][len(sandboxArgPrefix):]
	var policy sandboxPolicy
	if err := json.Unmarshal([]byte(encoded), &policy); err != nil {
		fmt.Fprintln(os.Stderr, "sandbox policy decode failed:", err)
		os.Exit(126)
	}
	if os.Args[2] != "--" || len(os.Args) < 4 {
		fmt.Fprintln(os.Stderr, "sandbox invocation missing target command")
		os.Exit(126)
	}

	rules := make([]landlock.Rule, 0, len(policy.ReadOnlyDirs)+len(policy.WritableDirs)+len(policy.ReadOnlyFiles))
	for _, dir := range policy.ReadOnlyDirs {
		rules = append(rules, landlock.RODirs(dir))
	}
	for _, dir := range policy.WritableDirs {
		rules = append(rules, landlock.RWDirs(dir))
	}
	for _, file := range policy.ReadOnlyFiles {
		rules = append(rules, landlock.ROFiles(file).IgnoreIfMissing())
	}

	// Fail closed: never BestEffort. If the kernel cannot enforce the policy,
	// refuse to run rather than silently executing without confinement.
	if err := landlock.V1.RestrictPaths(rules...); err != nil {
		fmt.Fprintln(os.Stderr, "landlock restriction failed:", err)
		os.Exit(126)
	}

	target := os.Args[3:]
	path, err := lookPath(target[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandbox target not found:", err)
		os.Exit(127)
	}
	if err := syscall.Exec(path, target, os.Environ()); err != nil {
		fmt.Fprintln(os.Stderr, "sandbox exec failed:", err)
		os.Exit(127)
	}
}

func lookPath(file string) (string, error) {
	if len(file) > 0 && (file[0] == '/' || file[0] == '.') {
		return file, nil
	}
	return exec.LookPath(file)
}

// applySandboxToArgv wraps argv with the sandbox self-invocation when a
// policy is present. Returns argv unchanged on empty policy.
func applySandboxToArgv(argv []string, policy *sandboxPolicy) ([]string, error) {
	if policy == nil || (len(policy.ReadOnlyDirs) == 0 && len(policy.WritableDirs) == 0 && len(policy.ReadOnlyFiles) == 0) {
		return argv, nil
	}
	return sandboxCommand(*policy, argv)
}
