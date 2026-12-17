# ssh-remote-workspace

English | [中文](README.zh.md)

**DeepSeek Harness 的轻量 SSH 远程工作区插件。** 通过 OpenSSH 把一个小巧的 Go helper（约 2.5 MB，远端**无需 Node**）部署到目标机器，让 DSH 智能体在远端执行 shell、读取文件、列出目录。

## 为什么要做这个

DeepSeek Harness 上游自带一套完整的 POSIX SSH provider（`dsh-ssh` + `fs-ssh` + `subprocess-ssh` + `sandbox-ssh`），功能强，但远端 helper 内嵌 Node 运行时，占用内存较大。本插件改用从该 fork 抽出的 Go 版 `dsh-helper`：单文件、无 Node 依赖、启动快、内存占用低，只保留远程工作区最常用的能力（exec + 基础文件系统）。

> 协议说明：Go helper 使用私有 `protocol: 1`（4 字节大端长度 + JSON 帧），与 npm 上 `@deepseek-ai/dsh-ssh@0.2.2+`（v3）**不兼容**。本插件自带协议客户端，不依赖上游 SSH provider，二者可在同一 profile 中共存但不互相替代。

## 能力

| 工具 | 说明 |
|---|---|
| `ssh_exec` | 在远端工作区执行一条 shell 命令，返回 exit code / stdout / stderr（有字节上限） |
| `ssh_read_file` | 读取远端 UTF-8 文本文件，超大文件按字节截断 |
| `ssh_list_dir` | 列出远端目录，返回类型 / 大小 / 版本 |

连接生命周期：首次调用工具时才部署并连接，DSH 启动时不会因远端不可达而卡住；断线后所有挂起操作立即失败，不重连、不重放可能已执行的变更。

## 前置条件

- 本机 DSH（已测 `0.3.0-rc.3`，支持 `>=0.2.0 <0.4.0`）
- 本机已装 OpenSSH 客户端，且目标主机别名已在 `~/.ssh/config` 配好、密钥与 `known_hosts` 已被信任（插件强制 `BatchMode=yes` + `StrictHostKeyChecking=yes`）
- 远端为 Linux（x86_64 / aarch64）；**不支持 Windows，暂不提供 macOS helper**
- 远端对该主机下的 `~/.dsh/bin/` 有写权限（首次部署时）；也可预先放好 helper 并设 `deploy: false`

## 安装

```sh
dsh plugin --profile default add github:qmdsh/ssh-remote-workspace
```

安装后插件默认处于未配置状态（不会报错、不会连接）。在 profile 的 `cordis.patch.yml` 里按 id 覆盖那一行：

```yaml
- insert:
    - id: ssh-remote-workspace
      name: ssh-remote-workspace
      config:
        host: my-build-server        # ~/.ssh/config 里的别名
        workspace: /home/me/project   # 远端绝对路径
        sshArgs: []                   # 例如 ['-p', '2222', '-F', '/path/to/ssh_config']
        helperPath: ~/.dsh/bin/dsh-helper
        deploy: true
        requestTimeoutMs: 30000
        leaseMs: 30000
        maxOutputBytes: 131072
```

然后重启 DSH（或触发 profile 热加载）。第一次调用 `ssh_exec` 时会自动探测远端架构、上传并校验 helper 的 SHA-256；后续调用会复用连接，只在摘要变化时重新部署。

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | 必填 | OpenSSH 目标别名（含用户 / 密钥 / 跳板机配置） |
| `workspace` | 必填 | 远端默认工作目录（绝对路径） |
| `sshArgs` | `[]` | 传给每条 ssh 命令的额外参数 |
| `helperPath` | `~/.dsh/bin/dsh-helper` | 远端 helper 安装路径 |
| `deploy` | `true` | 远端摘要不符时是否自动上传 bundled helper |
| `helperLocalPath` | — | 显式指定本地 helper 二进制（默认用 `bin/`） |
| `requestTimeoutMs` | `30000` | 单次 RPC 超时 |
| `leaseMs` | `30000` | 远端 helper 租约（心跳续期） |
| `maxOutputBytes` | `131072` | 单次 exec 保留的 stdout/stderr 上限 |
| `quiet` | `false` | 不在 DSH 日志打印连接信息 |

## 安全模型

- 认证与主机信任完全交由 OpenSSH：插件不读取、不保存、不转发任何凭据。
- 每次连接都是一条非重连会话；断线使未完成操作失效，且不重放可能已经产生副作用的变更。
- helper 的 SHA-256 在部署后二次校验，摘要不符即拒绝连接。
- 远端命令以 SSH 登录用户身份运行，没有沙箱隔离；请用普通用户而非 root 连接。

## 开发

```sh
npm test                 # 协议 / bootstrap 单元测试
bash scripts/build-helper.sh   # 重新交叉编译 linux amd64/arm64 helper
```

重建 helper 后更新 `bin/metadata.json` 中的摘要并提交二进制。

## 已知限制 / 后续

- 只提供 exec + 基础 fs 的同步工具；不支持交互式终端、PTY、PTC 运行时或 LSP。
- 远端为 Linux-only；macOS helper 与 Windows 不在范围内。
- 文件写入工具（`ssh_write_file` / `ssh_edit_file`）尚未暴露，下一版可基于 Go helper 的 `fs.write` / `fs.edit` 加入。
- 无自动重连：断线后需重开会话重新触发工具调用。

## License

MIT
