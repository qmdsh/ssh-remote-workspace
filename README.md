# ssh-remote-workspace

[中文](README.zh.md) | English

**A lightweight SSH remote-workspace plugin for DeepSeek Harness (v0.4.0).** Manage **multiple SSH connections** in a DSH settings page and turn **remote directories into DSH workspaces** (selectable in the sidebar and the workspace picker). Inside such a session the agent automatically works on the remote host through the SSH tools. It deploys a Go helper (~2.9 MB, **no Node required on the remote host**) over OpenSSH, with an interactive PTY, long-running processes, a Linux sandbox, and sealed output streams.

## Why

Upstream DSH ships a full POSIX SSH provider family (`dsh-ssh` + `fs-ssh` + `subprocess-ssh` + `sandbox-ssh`). It is powerful, but its helper embeds a Node runtime and is memory-heavy. This plugin uses the Go `dsh-helper`: a single small binary with no Node dependency, fast to start and light on memory, and closes the loop from connection management → workspace selection → remote session.

> Protocol: private `protocol: 2` (4-byte big-endian length + JSON frame), **not compatible** with `@deepseek-ai/dsh-ssh@0.2.2+` (v3). The plugin carries its own protocol client; both can coexist in a profile but are not interchangeable.

## Usage (settings page loop)

1. After installing, restart DSH and open **Settings → SSH Remote Workspace**.
2. Click **＋ Add SSH connection**: name, SSH host (IP/hostname or `~/.ssh/config` Host alias), user, optional port, and an **auth type** — 🔒 password (answered automatically through OpenSSH `SSH_ASKPASS`), 🔑 private key (identity file path, or paste/import the key content), or ⚙️ default (ssh config / ssh-agent); plus default remote workspace, writable dirs, sandbox and helper auto-deploy.
3. Click **Test connection** on the card: checks platform/arch/user/home, whether the default workspace exists, and that the helper is deployed and verified.
4. Click **＋ Choose remote directory as workspace**: browse the remote tree, pick a directory → **Add as workspace**. A local anchor directory is created under `$DSH_HOME/ssh-remote-workspaces/` and registered as a normal DSH workspace named like `SSH · connection · dir`.
5. Back in the main UI the workspace shows up in the **sidebar** and in the **workspace picker**. Starting a session there makes the system prompt tell the agent which connection and remote path it owns; the agent uses the `ssh_*` tools (writes confined to that remote workspace).
6. To remove, click **Remove** under "SSH workspaces" (unregisters and deletes the local anchor only, never remote files). Deleting a connection removes its workspaces too.

Every tool accepts an optional `connection` argument (name or id) to target a specific host; when omitted it prefers the connection of the current session's SSH workspace, otherwise the first connection.

## Tools (v0.4.0)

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

- **Write allowlist** — all write tools are confined to the connection's `writableRoots` plus the current SSH workspace's remote path; out-of-range paths are refused.
- **Landlock sandbox** (Linux) — child processes are restricted to system read-only dirs + writable roots, **fail-closed** (no kernel support means refusal, never silent downgrade); macOS degrades gracefully (a policy is rejected rather than pretended).
- **HKDF + AES-GCM stream seals** — `hello` hands out a session capability; each process derives its own key via HKDF-SHA256 and output snapshots carry an AES-GCM seal, verified by the client before reaching the model. SSH already encrypts the channel; this is independent defense in depth.

Lifecycle: the helper is deployed and connected lazily on the first tool call or connection test, so DSH startup stays fast. Once the channel is lost, pending operations fail immediately — no reconnect, no replay.

## Requirements

- DSH installed (tested on `0.3.0-rc.3`; supports `>=0.2.0 <0.4.0`)
- Local OpenSSH client (`ssh`); password login uses `SSH_ASKPASS_REQUIRE=force` (OpenSSH ≥ 8.4). Host keys use `StrictHostKeyChecking=accept-new` (trust on first use, refuse changed keys), overridable via the connection `sshArgs`
- Linux remote (x86_64 / aarch64); sandbox needs kernel ≥ 5.13 (otherwise sandboxed processes are refused, non-sandboxed still run)
- SSH user can write `~/.dsh/bin/` (or configured `helperPath`) on first deploy; or preinstall the helper and disable auto-deploy
- **No macOS / Windows helper is shipped**

## Install

```sh
dsh plugin --profile <name> add github:qmdsh/ssh-remote-workspace
```

(Or install from the BlazeHub marketplace; restart DSH after install/update.)

Connections and workspaces live in `$DSH_HOME/ssh-remote-workspace/config.json` (default `~/.dsh/ssh-remote-workspace/config.json`), written by the settings page and shared live with the host tools — no manual edits needed.

**Legacy config**: an old single-connection `config` in `cordis.patch.yml` (`host` / `workspace` / `sshArgs` / `writableRoots` / `sandbox` / `deploy`, …) is migrated automatically on first start into a connection named `default`; from then on the settings page is the source of truth. Advanced profile-level fields can still be overridden by `id`:

```yaml
- insert:
    - id: ssh-remote-workspace
      name: ssh-remote-workspace
      config:
        sshArgs: []
        helperPath: ~/.dsh/bin/dsh-helper
        requestTimeoutMs: 30000
        leaseMs: 30000
        maxOutputBytes: 131072
        # sandbox:
        #   readOnlyDirs: [/bin, /sbin, /lib, /lib64, /usr]
        #   readOnlyFiles: [/etc/resolv.conf, /etc/hosts, /etc/passwd]
```

## Configuration

Per connection (settings page): name, `host` (host/IP or ssh config alias), `user`, `port`, `authType` (`password` / `privateKey` / `default`), `password`, `privateKeyMode` (`file` / `content`), `identityFile`, `privateKeyContent`, default remote `workspace`, `writableRoots` (comma separated), `sandbox`, `deploy`. Profile-level advanced fields:

| Field | Default | Meaning |
|---|---|---|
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

- OpenSSH performs authentication and host trust. Passwords are answered via `SSH_ASKPASS` and handed only to the ssh child process environment; inline private keys are materialized at `~/.dsh/ssh-keys/key-<hash>.pem` (0600); connection settings live in `~/.dsh/ssh-remote-workspace/config.json` (0600, local only). Credentials are never passed to agent tools or the remote.
- Each connection is a single non-reconnecting channel; loss invalidates pending operations without replaying side effects.
- The helper's SHA-256 is verified after deployment; a mismatch refuses the connection.
- Writes are allowlisted; the sandbox is a kernel allowlist with fail-closed; outputs carry AEAD seals.
- Remote commands run as the SSH login user and are **unconfined without the sandbox** — connect as an unprivileged user.

## Development

```sh
npm test                          # 40 tests (store / ssh-auth / API / plugin mount / client bundle / real-helper e2e)
cd native/dsh-helper && go test   # Go unit tests
bash scripts/build-helper.sh      # cross-compile linux amd64/arm64
```

After rebuilding, update the digests in `bin/metadata.json` and commit the binaries.

## Limitations

- No automatic reconnect; output is a bounded tail (not byte-by-byte live streaming); no binary file read tool.
- Sandbox is Linux Landlock only; macOS refuses processes with a sandbox policy (no Landlock).
- Helper ships as Linux binaries only; no macOS / Windows deployment.
- Protocol v2 is not interoperable with the upstream v3 SSH provider.
- SSH workspaces are backed by a local anchor directory; DSH's built-in file tree/terminal still sees an empty dir — actual I/O goes through the `ssh_*` tools.

## License

MIT
