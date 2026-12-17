//go:build !linux

package main

// Non-Linux builds have no Landlock: sandbox policies are refused (fail
// closed) rather than silently ignored. The helper itself still works with
// no sandbox policy, matching the pre-v0.2 lightweight mode.

import "fmt"

type sandboxPolicy struct {
	ReadOnlyDirs  []string `json:"readOnlyDirs,omitempty"`
	WritableDirs  []string `json:"writableDirs,omitempty"`
	ReadOnlyFiles []string `json:"readOnlyFiles,omitempty"`
}

func trySandboxChild() {}

func applySandboxToArgv(argv []string, policy *sandboxPolicy) ([]string, error) {
	if policy == nil || (len(policy.ReadOnlyDirs) == 0 && len(policy.WritableDirs) == 0 && len(policy.ReadOnlyFiles) == 0) {
		return argv, nil
	}
	return nil, fmt.Errorf("sandbox policy requires Linux (Landlock); this helper was built for a non-Linux platform")
}
