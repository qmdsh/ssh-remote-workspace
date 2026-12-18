# ssh-remote-workspace

[中文](README.zh.md) | English

**A lightweight SSH remote-workspace plugin for DeepSeek Harness (v0.2.1).** It deploys a Go helper (~2.9 MB, **no Node required on the remote host**) over OpenSSH, giving the DSH agent file read/write, an interactive PTY, long-running processes, a Linux sandbox, and sealed output streams.

## Why

Upstream DSH ships a full POSIX SSH provider family (`dsh-ssh` + `fs-ssh` + `subprocess-ssh` + `sandbox-ssh`). It is powerful, but its helper embeds a Node runtime and is memory-heavy. This plugin uses the Go `dsh-helper`: a single small binary with no Node dependency, fast to start and light on memory, now covering the operations a remote workspace actually uses.

> Protocol: private `protocol: 2` (4-byte big-endian length + JSON frame), **not compatible** with `@deepseek-ai/dsh-ssh@0.2.2+` (v3). The plugin carries its own protocol client; both can coexist in a profile but are not interchangeable.

## Tools (v0.2.1)

| Tool | Purpose |
|---|---|
| `ssh_exec` | One-shot shell command; exit code / stdout / stderr |
| `ssh_read_file` | Read a UTF-8 text file, truncating large files to a byte bound |
| `ssh_list_dir` | List a remote directory (type / size / version) |
| `ssh_write_file` | Atomic write with `createOnly` / `expectedVersion` guards |
| `ssh_edit_file` | Atomic literal string replacement with a version guard |
| `ssh_delete_file` | Delete a file with an optional version guard |
| `ssh_move_file` | Move / rename with an independent destination guard |
| `ssh_shell` | **Interactive PTY**: run TTY-needing programs, inject input, set rows/cols, return terminal output and exit code |
| `ssh_process` | **Long-running process**: argv launch, bounded wait, collected stdout/stderr, optional termination |

Security mechanisms:

- **Write allowlist** — all write tools are confined to `writableRoots` (default: workspace); out-of-range paths are refused.
- **Landlock sandbox** (Linux) — child processes are restricted to system read-only dirs + writable roots, **fail-closed** (no kernel support means refusal, never silent downgrade); macOS degrades gracefully (a policy is rejected rather than pretended).
- **HKDF + AES-GCM stream seals** — `hello` hands out a session capability; each process derives its own key via HKDF-SHA256 and output snapshots carry an AES-GCM seal, verified by the client before reaching the model. SSH already encrypts the channel; this is independent defense in depth.

Lifecycle: the helper is deployed and connected lazily on the first tool call. Once the channel is lost, pending operations fail immediately — no reconnect, no replay.

## Requirements

- DSH installed (tested on `0.3.0-rc.3`; supports `>=0.2.0 <0.4.0`)
- Local OpenSSH client; target alias in `~/.ssh/config` with a trusted host key (the plugin enforces `BatchMode=yes` + `StrictHostKeyChecking=yes`)
- Linux remote (x86_64 / aarch64); sandbox needs kernel ≥ 5.13 (otherwise sandboxed processes are refused, non-sandboxed still run)
- SSH user can write `~/.dsh/bin/` (or configured `helperPath`) on first deploy; or preinstall the helper with `deploy: false`
- **No macOS / Windows helper is shipped**

## Install & configure

```sh
dsh plugin --profile <name> add github:qmdsh/ssh-remote-workspace
```

The bundle loads inert. Override its row by `id` in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: ssh-remote-workspace
      name: ssh-remote-workspace
      config:
        host: my-build-server
        workspace: /home/me/project
        sshArgs: []
        deploy: true
        writableRoots: [/home/me/project]
        # sandbox: false
        # sandbox:
        #   readOnlyDirs: [/bin, /sbin, /lib, /lib64, /usr]
        #   readOnlyFiles: [/etc/resolv.conf, /etc/hosts, /etc/passwd]
```

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `host` | required | OpenSSH destination alias |
| `workspace` | required | Absolute remote default working directory |
| `sshArgs` | `[]` | Extra arguments for every ssh invocation |
| `helperPath` | `~/.dsh/bin/dsh-helper` | Remote helper install path |
| `deploy` | `true` | Upload the bundled helper when the digest differs |
| `helperLocalPath` | — | Explicit local binary path |
| `requestTimeoutMs` | `30000` | Per-RPC timeout |
| `leaseMs` | `30000` | Remote helper lease (heartbeat) |
| `maxOutputBytes` | `131072` | Retained output bytes per call |
| `writableRoots` | `[workspace]` | Roots the write tools may touch |
| `sandbox` | default policy / `false` | Landlock policy, or `false` to disable |
| `quiet` | `false` | Suppress connection logs |

## Security

- Authentication and host trust stay entirely with OpenSSH; no credentials are read, stored or forwarded.
- Each connection is a single non-reconnecting channel; loss invalidates pending operations without replaying side effects.
- The helper's SHA-256 is verified after deployment; a mismatch refuses the connection.
- Writes are allowlisted; the sandbox is a kernel allowlist with fail-closed; outputs carry AEAD seals.
- Remote commands run as the SSH login user and are **unconfined without the sandbox** — connect as an unprivileged user.

## Development

```sh
npm test                          # 16 tests incl. real-helper end-to-end
cd native/dsh-helper && go test   # Go unit tests
bash scripts/build-helper.sh      # cross-compile linux amd64/arm64
```

After rebuilding, update the digests in `bin/metadata.json` and commit the binaries.

## Limitations

- No automatic reconnect; output is a bounded tail (not byte-by-byte live streaming); no binary file read tool.
- Sandbox is Linux Landlock only; macOS refuses processes with a sandbox policy (no Landlock).
- Helper ships as Linux binaries only; no macOS / Windows deployment.
- Protocol v2 is not interoperable with the upstream v3 SSH provider.

## License

MIT
