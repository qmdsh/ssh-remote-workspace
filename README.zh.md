# ssh-remote-workspace

[English](README.md) | 中文

**DeepSeek Harness 的轻量 SSH 远程工作区插件（v0.4.0）。** 在 DSH 设置页管理**多个 SSH 连接**，把**远端目录添加为 DSH 工作区**（侧边栏与「选择工作区」里可直接选），会话中智能体自动通过 SSH 工具在远端读写文件、执行命令。底层用 OpenSSH 部署一个 Go helper（约 2.9 MB，远端**无需 Node**），并带交互式 PTY、长驻进程、Landlock 沙箱与流封印。

## 为什么要做这个

上游 DSH 的 POSIX SSH provider（`dsh-ssh`+`fs-ssh`+`subprocess-ssh`+`sandbox-ssh`）功能完整，但 helper 内嵌 Node 运行时、内存占用大。本插件用 Go 版 `dsh-helper`：单文件、无 Node 依赖、启动快、内存低，同时补齐了远程工作区最常用的能力，并把「连接管理 → 选为工作区 → 会话指向远端」做成完整闭环。

> 协议：私有 `protocol: 2`（4 字节大端长度 + JSON 帧），与 npm `@deepseek-ai/dsh-ssh@0.2.2+`（v3）**不兼容**。插件自带协议客户端，两套可在同一 profile 共存但不可互换。

## 使用（设置页闭环）

1. 安装后重启 DSH，打开 **设置 → SSH 远程工作区**。
2. 点击 **＋ 新增 SSH 连接**：填名称、SSH 主机（IP/主机名或 `~/.ssh/config` 的 Host 别名）、用户名、可选端口，选择**认证方式**——🔒 密码登录（自动通过 OpenSSH `SSH_ASKPASS` 回答密码）、🔑 私钥登录（私钥文件路径，或直接粘贴/导入私钥内容）、⚙️ 默认（走 ssh config / ssh-agent）；再填默认远端工作区、可写目录、是否启用沙箱与自动部署 helper。
3. 卡片上点 **测试连接**：确认平台/架构/用户/home、默认工作区是否存在、helper 是否部署校验通过。
4. 点 **＋ 选择远端目录添加为工作区**：在远端目录浏览器里选一个目录 → **添加为工作区**。它会在 `$DSH_HOME/ssh-remote-workspaces/` 下创建一个本地占位目录并注册成普通 DSH 工作区，名字形如 `SSH · 连接名 · 目录名`。
5. 回到 DSH 主界面：该工作区出现在**左侧栏**和会话的**选择工作区**下拉里。选中它开会话，系统提示词会自动把连接与远端目录告诉智能体，智能体用 `ssh_*` 工具在远端工作（读写限制在该工作区对应的远端目录内）。
6. 不再需要时，在设置页「SSH 工作区」里点 **移除**（只取消注册并删除本地占位目录，不会删远端文件）；删除连接会连带移除其工作区。

工具都支持可选参数 `connection`（连接名称或 id），可在任意会话显式指定目标机器；省略时优先用当前会话所属 SSH 工作区的连接，否则用第一个连接。

## 能力(v0.4.0)

| 工具 | 说明 |
|---|---|
| `ssh_exec` | 一次性 shell 命令，返回 exit code / stdout / stderr |
| `ssh_read_file` | 读取 UTF-8 文本，超大文件按字节截断 |
| `ssh_list_dir` | 列出远端目录（类型 / 大小 / 版本） |
| `ssh_write_file` | 原子写文件，支持 `createOnly` / `expectedVersion` 乐观锁 |
| `ssh_edit_file` | 精确字符串替换（原子），带版本守卫 |
| `ssh_delete_file` | 删除文件，带版本守卫 |
| `ssh_move_file` | 移动 / 重命名，支持目标覆盖守卫 |
| `ssh_shell` | **PTY 交互终端**：跑需要 TTY 的程序，可注入输入、指定行列、返回终端输出与退出码 |
| `ssh_process` | **长驻进程**：argv 启动、有界等待、收集 stdout/stderr、可选终止 |

配套安全机制：

- **写操作白名单** — 所有写工具限制在连接的 `writableRoots` 与当前 SSH 工作区的远端目录内，越界直接拒绝。
- **Landlock 沙箱**（Linux）— 子进程限制在系统只读目录 + 可写根目录内，**fail-closed**（内核不支持就拒绝执行，绝不静默放行）；macOS graceful 降级（策略会被拒绝而不是假装生效）。
- **HKDF + AES-GCM 流封印** — `hello` 下发会话 capability，每个进程用 HKDF-SHA256 派生独立密钥，输出快照带 AES-GCM 封印，客户端验证后再交给模型；篡改即报错。SSH 通道本身已加密，这层是独立的纵深防御。

连接生命周期：首次调用工具或测试连接时才部署并连接，不拖慢 DSH 启动；断线使挂起操作立即失败，不重连、不重放可能已执行的变更。

## 前置条件

- 本机 DSH（已测 `0.3.0-rc.3`，支持 `>=0.2.0 <0.4.0`）
- OpenSSH 客户端，目标主机 host key 已信任（强制 `BatchMode=yes` + `StrictHostKeyChecking=yes`；认证完全交给 ssh config / ssh-agent / 私钥）
- 远端为 Linux x86_64 / aarch64；沙箱需内核 ≥ 5.13（不满足则 fail-closed 拒绝沙箱进程，非沙箱进程仍可运行）
- 远端 SSH 用户对 `~/.dsh/bin/` 有写权限（首次部署）；也可预置 helper 并取消「自动部署」
- **不提供 macOS / Windows helper**

## 安装

```sh
dsh plugin --profile <name> add github:qmdsh/ssh-remote-workspace
```

（也可以从 BlazeHub 插件市场一键安装，安装/更新后重启 DSH。）

连接与工作区保存在 `$DSH_HOME/ssh-remote-workspace/config.json`（默认 `~/.dsh/ssh-remote-workspace/config.json`），由设置页读写并热同步给宿主工具，无需手改。

**兼容旧配置**：`cordis.patch.yml` 里旧的单连接 `config`（`host` / `workspace` / `sshArgs` / `writableRoots` / `sandbox` / `deploy` 等）在首次启动时自动迁移为一条名为 `default` 的连接，之后以设置页为准。高级字段仍可在 profile 的 `cordis.patch.yml` 按 id 覆盖：

```yaml
- insert:
    - id: ssh-remote-workspace
      name: ssh-remote-workspace
      config:
        sshArgs: []               # 每条 ssh 命令的额外参数
        helperPath: ~/.dsh/bin/dsh-helper
        requestTimeoutMs: 30000
        leaseMs: 30000
        maxOutputBytes: 131072
        # sandbox:
        #   readOnlyDirs: [/bin, /sbin, /lib, /lib64, /usr]
        #   readOnlyFiles: [/etc/resolv.conf, /etc/hosts, /etc/passwd]
```

## 配置项

设置页里每条连接可配：名称、`host`（主机/IP 或 ssh config 别名）、`user`、`port`、`authType`（`password` / `privateKey` / `default`）、`password`、`privateKeyMode`（`file` / `content`）、`identityFile`、`privateKeyContent`、默认远端 `workspace`、`writableRoots`（逗号分隔）、`sandbox`、`deploy`。profile 级高级项：

| 字段 | 默认 | 说明 |
|---|---|---|
| `sshArgs` | `[]` | 每条 ssh 命令的额外参数 |
| `helperPath` | `~/.dsh/bin/dsh-helper` | 远端 helper 路径 |
| `deploy` | `true` | 摘要不符时自动上传 bundled helper |
| `helperLocalPath` | — | 显式本地 helper 二进制路径 |
| `requestTimeoutMs` | `30000` | 单次 RPC 超时 |
| `leaseMs` | `30000` | helper 租约（心跳续期） |
| `maxOutputBytes` | `131072` | 单次输出保留上限 |
| `writableRoots` | `[workspace]` | 写工具允许的根目录 |
| `sandbox` | 默认策略 / `false` | Landlock 策略，或 `false` 关闭 |
| `quiet` | `false` | 抑制连接日志 |

## 安全模型

- 认证与主机信任交给 OpenSSH 执行；密码登录通过 `SSH_ASKPASS` 只把密码放进 `ssh` 子进程环境，内联私钥写入 `~/.dsh/ssh-keys/key-<hash>.pem`（0600），连接配置保存在 `~/.dsh/ssh-remote-workspace/config.json`（0600，仅本机）。凭据不会传给智能体工具或远端。
- 每条连接是一次性会话；断线使未完成操作失效，不重放副作用。
- helper 摘要部署后二次校验，不符拒绝连接。
- 写操作有远端路径白名单；沙箱用内核白名单 + fail-closed；输出带 AEAD 封印。
- 远端命令以 SSH 登录用户身份运行且**无沙箱时是全权限**——请用普通用户连接。

## 开发

```sh
npm test                          # 40 项测试（store / ssh-auth / API / 插件挂载 / 客户端 bundle / 真实 helper 端到端）
cd native/dsh-helper && go test   # Go 单元测试
bash scripts/build-helper.sh      # 交叉编译 linux amd64/arm64
```

重建 helper 后更新 `bin/metadata.json` 摘要并提交二进制。

## 已知限制

- 无自动重连；输出为有界 tail（非逐字节实时流）；无二进制文件读取工具。
- 沙箱仅 Linux Landlock；macOS 因无 Landlock 会拒绝带沙箱策略的进程。
- helper 仅 Linux 二进制；无 macOS / Windows 部署。
- 协议 v2 与上游 v3 SSH provider 不互通。
- SSH 工作区用本地占位目录注册，DSH 自带的文件树/终端仍看到空目录；实际读写走 `ssh_*` 工具。

## License

MIT
