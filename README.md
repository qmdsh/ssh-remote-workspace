# ssh-remote-workspace

[中文](README.zh.md) | English

**A lightweight SSH remote-workspace plugin for DeepSeek Harness.** It deploys a tiny Go helper (~2.5 MB, **no Node required on the remote host**) over OpenSSH, and gives the DSH agent remote exec / file-read / directory-list tools.

## Why

Upstream DSH ships a full POSIX SSH provider family (`dsh-ssh` + `fs-ssh` + `subprocess-ssh` + `sandbox-ssh`). It is powerful, but its helper embeds a Node runtime and is memory-heavy on the remote host. This plugin uses the Go `dsh-helper` extracted from that fork: a single small binary with no Node dependency, fast to start and light on memory, covering the operations a remote workspace uses most (exec + basic filesystem).

> Protocol note: the Go helper speaks a private `protocol: 1` wire format (4-byte big-endian length + JSON frame) and is **not compatible** with `@deepseek-ai/dsh-ssh@0.2.2+` (v3). This plugin carries its own protocol client and does not mount the upstream SSH providers; both can coexist in a profile but do not substitute for each other.

## Tools

| Tool | Purpose |
|---|---|
| `ssh_exec` | Run one shell command in the remote workspace; returns exit code / stdout / stderr (byte-bounded) |
| `ssh_read_file` | Read a UTF-8 text file from the remote host, truncating large files to a byte bound |
| `ssh_list_dir` | List a remote directory with type / size / version |

Lifecycle: the helper is deployed and connected lazily on the first tool call, so DSH startup never blocks on an unreachable host. Once the channel is lost, all pending operations fail immediately — no reconnect, no replay of a possibly executed mutation.

## Requirements

- DSH installed (tested on `0.3.0-rc.3`; supports `>=0.2.0 <0.4.0`)
- OpenSSH client locally, with the target alias configured in `~/.ssh/config` and its host key already trusted (the plugin enforces `BatchMode=yes` + `StrictHostKeyChecking=yes`)
- Linux remote host (x86_64 / aarch64); **no Windows and no macOS helper** are shipped
- Read/write access to `~/.dsh/bin/` (or your configured `helperPath`) for the SSH user

## Install

```sh
dsh plugin --profile <name> add github:qmdsh/ssh-remote-workspace
```

The bundle loads inert until you configure a host. Override its row by `id` in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: ssh-remote-workspace
      name: ssh-remote-workspace
      config:
        host: my-build-server        # alias from ~/.ssh/config
        workspace: /home/me/project   # absolute remote path
        sshArgs: []
        deploy: true
```

Restart DSH. The first `ssh_exec` call detects the remote architecture, uploads the helper and verifies its SHA-256; later calls reuse that connection and only redeploy if the digest changes.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `host` | required | OpenSSH destination alias (user / key / jump host from your SSH config) |
| `workspace` | required | Absolute remote default working directory |
| `sshArgs` | `[]` | Extra arguments passed to every ssh invocation |
| `helperPath` | `~/.dsh/bin/dsh-helper` | Absolute remote helper install path |
| `deploy` | `true` | Upload the bundled helper when the remote digest differs |
| `helperLocalPath` | — | Explicit local binary path (defaults to `bin/`) |
| `requestTimeoutMs` | `30000` | Per-RPC timeout |
| `leaseMs` | `30000` | Remote helper lease; heartbeat keeps it alive |
| `maxOutputBytes` | `131072` | Retained stdout/stderr bytes per exec |
| `quiet` | `false` | Suppress connection info in DSH logs |

## Security

- Authentication and host trust stay entirely with OpenSSH: no credentials are read, stored or forwarded by this plugin.
- Every connection is a single non-reconnecting channel; loss invalidates pending operations without replaying side effects.
- The helper's SHA-256 is verified after deployment, and a digest mismatch refuses the connection.
- Remote commands run as the SSH login user with no sandbox. Connect as an unprivileged user, not root.

## Development

```sh
npm test                            # protocol / bootstrap unit tests
bash scripts/build-helper.sh        # cross-compile linux amd64/arm64 helpers
```

After rebuilding the helper, update the digests in `bin/metadata.json` and commit the binaries.

## Limitations / deferred

- Synchronous exec + basic fs only; no interactive terminal, PTY, PTC runtime or LSP.
- Linux-only remote; macOS helper and Windows are out of scope.
- Write tools (`ssh_write_file` / `ssh_edit_file`) are not exposed yet; they can be added on top of the helper's `fs.write` / `fs.edit`.
- No automatic reconnect: reopen the session and trigger a tool call after a disconnect.

## License

MIT
