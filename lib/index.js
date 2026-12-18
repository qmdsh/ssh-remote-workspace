/**
 * ssh-remote-workspace — lightweight SSH remote workspace for DeepSeek Harness.
 *
 * A DSH bundle plugin that gives the agent a remote execution workspace over
 * OpenSSH. It deploys a tiny Go helper (~2.5 MB, no Node required on the remote
 * host) and exposes read / exec tools through DSH's native tool registry.
 *
 * Design notes:
 * - The upstream @deepseek-ai/dsh-ssh provider family targets a protocol-v3
 *   Node helper with process streams, TLS-PSK and a sandbox. The bundled Go
 *   helper is deliberately smaller: it implements exec and basic filesystem
 *   operations only. This plugin therefore speaks that protocol directly
 *   instead of mounting the v3 providers.
 * - Remote trust is owned by OpenSSH. Connections entered in the settings page
 *   may carry a password or private key (file path or inline content); these
 *   stay in the local 0600 store and are only handed to the ssh child process
 *   (SSH_ASKPASS env / -i), never to the agent or remote tools.
 */

import { Buffer } from 'node:buffer'
import path from 'node:path'
import { defineTool } from './tool-def.js'
import { ensureRemoteHelper, DEFAULT_HELPER_PATH } from './bootstrap.js'
import { HelperConnection } from './helper-client.js'
import { verifyCollected } from './stream-security.js'
import { Store, legacyConnection, normalizeRemotePath } from './store.js'
import { buildSshInvocation } from './ssh-auth.js'
import { createApiHandler } from './api.js'

export const name = 'ssh-remote-workspace'
export const inject = ['tools']

const MAX_RESULT_BYTES = 128 * 1024

/**
 * Plugin configuration, supplied by the profile patch layer.
 *
 * @typedef {object} Config
 * @property {string} host - OpenSSH destination alias already trusted by the user.
 * @property {string} workspace - Absolute remote default workspace.
 * @property {string[]} [sshArgs] - Extra OpenSSH arguments, e.g. ['-p', '2222'].
 * @property {string} [helperPath] - Absolute remote helper path.
 * @property {boolean} [deploy] - Deploy the bundled helper when the digest differs. Default true.
 * @property {string} [helperLocalPath] - Explicit local helper binary path.
 * @property {number} [requestTimeoutMs] - Per-request timeout. Default 30000.
 * @property {number} [leaseMs] - Remote helper lease. Default 30000.
 * @property {number} [maxOutputBytes] - Max stdout/stderr bytes per exec. Default 131072.
 * @property {boolean} [quiet] - Suppress SSH diagnostics in DSH logs. Default false.
 */

/** Keep only the newest bytes once output exceeds the configured bound. */
/** Build the default Landlock policy: system dirs read-only, writable roots RW. */
function buildSandboxPolicy(config, workspace) {
  const readOnlyDirs = config.sandbox?.readOnlyDirs ?? ['/bin', '/sbin', '/lib', '/lib64', '/usr']
  const writableDirs = [
    workspace,
    ...(config.sandbox?.writableDirs ?? []),
    ...(config.writableRoots ?? []),
  ]
  const readOnlyFiles = config.sandbox?.readOnlyFiles ?? [
    '/etc/resolv.conf', '/etc/hosts', '/etc/passwd', '/etc/group',
    '/etc/ssl/certs', '/etc/ssl/ca-certificates.crt',
  ]
  return { readOnlyDirs, writableDirs: [...new Set(writableDirs)], readOnlyFiles }
}

/** Normalize a remote POSIX path for allowlist comparison (no symlink resolution). */
function normalizeRemote(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return path
  const parts = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') { parts.pop(); continue }
    parts.push(segment)
  }
  return `/${parts.join('/')}`
}

function boundText(text, maxBytes) {
  const raw = Buffer.from(text)
  if (raw.length <= maxBytes) return { text, truncated: false }
  return { text: raw.subarray(raw.length - maxBytes).toString('utf8'), truncated: true }
}

function asExecResult(result, maxBytes, command) {
  const out = boundText(result?.stdout ?? '', maxBytes)
  const err = boundText(result?.stderr ?? '', maxBytes)
  return {
    exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : 127,
    signal: null,
    stdout: out.text,
    stderr: err.text,
    command,
    truncated: out.truncated || err.truncated,
  }
}

/**
 * Mount the plugin. A single helper connection is created lazily on the first
 * tool call and disposed with the context, so adding the bundle never stalls
 * DSH startup on an unreachable remote host.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Config} config
 */
export function apply(ctx, config) {
  const baseConfig = config && typeof config === 'object' ? config : {}
  const requestTimeoutMs = baseConfig.requestTimeoutMs ?? 30_000
  const leaseMs = baseConfig.leaseMs ?? 30_000
  const maxOutputBytes = baseConfig.maxOutputBytes ?? MAX_RESULT_BYTES

  // Connections and SSH workspaces live in $DSH_HOME/ssh-remote-workspace/config.json
  // and are managed by the settings page. An old single-host profile patch is
  // migrated once when no store file exists yet.
  const store = new Store({ legacy: legacyConnection(baseConfig), logger: ctx.logger })
  store.ensure().catch((error) => {
    ctx.logger?.warn?.(`[ssh-remote-workspace] 读取连接配置失败: ${error.message}`)
  })

  /** @type {Map<string, { connection?: HelperConnection, pending?: Promise<any>, bootstrap?: object, home?: string }>} */
  const states = new Map()
  const stateFor = (id) => {
    let state = states.get(id)
    if (!state) { state = {}; states.set(id, state) }
    return state
  }

  const connectionOptions = (record) => {
    const invocation = buildSshInvocation(record)
    return {
      host: invocation.destination,
      sshArgs: invocation.sshArgs,
      env: invocation.env,
      authType: invocation.authType,
      helperPath: record.helperPath || baseConfig.helperPath || DEFAULT_HELPER_PATH,
      deploy: record.deploy !== false,
      helperLocalPath: baseConfig.helperLocalPath,
    }
  }

  // One SSH helper session per configured connection, created lazily on first use.
  const openConnection = async (record) => {
    const state = stateFor(record.id)
    if (state.connection && !state.connection.closed) return state
    if (state.pending) return state.pending
    state.pending = (async () => {
      const options = connectionOptions(record)
      const bootstrap = await ensureRemoteHelper({
        host: options.host,
        sshArgs: options.sshArgs,
        env: options.env,
        remotePath: options.helperPath,
        deploy: options.deploy,
        helperLocalPath: options.helperLocalPath,
      })
      const sandboxPolicy = record.sandbox === false ? undefined : buildSandboxPolicy(record, record.workspace)
      const connection = new HelperConnection({
        host: options.host,
        sshArgs: options.sshArgs,
        env: options.env,
        workspace: record.workspace,
        helperPath: bootstrap.remotePath,
        expectedHash: bootstrap.hash,
        requestTimeoutMs,
        leaseMs,
        sandbox: sandboxPolicy,
      })
      await connection.opened()
      state.connection = connection
      state.bootstrap = bootstrap
      state.home = undefined
      if (!baseConfig.quiet) {
        ctx.logger?.info?.(
          `[ssh-remote-workspace] connected to ${options.host} (${record.name}); helper ${bootstrap.deployed ? 'deployed' : 'verified'} (${bootstrap.hash.slice(0, 12)})`,
        )
      }
      return state
    })().catch((error) => {
      state.pending = undefined
      throw error
    }).finally(() => { state.pending = undefined })
    return state.pending
  }

  const resetConnection = async (id) => {
    const state = states.get(id)
    if (!state) return
    states.delete(id)
    if (state.connection) await state.connection.dispose().catch(() => {})
  }

  ctx.effect(() => async () => {
    const active = [...states.values()]
    states.clear()
    for (const state of active) {
      if (state.connection) await state.connection.dispose().catch(() => {})
    }
  })

  /**
   * Resolve which SSH connection and remote workspace a tool call targets.
   * Priority: explicit `connection` argument > SSH workspace of the current
   * session (resolved through its local anchor directory) > first connection.
   */
  const resolveTarget = async (args, exec) => {
    await store.ensure()
    const connections = store.listConnections()
    if (connections.length === 0) {
      throw new Error(
        'ssh-remote-workspace: 尚未配置任何 SSH 连接。请打开 DSH「设置 → SSH 远程工作区」添加 SSH 连接，' +
        '并在该页面把远端目录添加为工作区。')
    }
    const sessionCwd = exec?.agent?.session?.header?.cwd
    const sessionWorkspace = sessionCwd ? store.workspaceByAnchor(sessionCwd) : undefined
    let record
    if (args.connection) {
      record = store.findConnection(args.connection)
      if (!record) {
        throw new Error(
          `ssh-remote-workspace: 未找到 SSH 连接 ${JSON.stringify(args.connection)}；可用连接：` +
          connections.map(c => `${c.name} (${c.host})`).join(', '))
      }
    } else if (sessionWorkspace) {
      record = store.getConnection(sessionWorkspace.connectionId)
    }
    if (!record) record = connections[0]
    const workspace = sessionWorkspace && sessionWorkspace.connectionId === record.id
      ? sessionWorkspace.remotePath
      : record.workspace
    const state = await openConnection(record)
    return { connection: record, conn: state.connection, state, workspace, sessionWorkspace }
  }

  const writableRootsFor = (connection, workspace) => {
    const configured = Array.isArray(connection.writableRoots) && connection.writableRoots.length > 0
      ? connection.writableRoots
      : [connection.workspace]
    const roots = []
    for (const candidate of [...configured, workspace]) {
      const normalized = normalizeRemotePath(candidate)
      if (normalized && !roots.includes(normalized)) roots.push(normalized)
    }
    return roots
  }

  const assertWritable = (connection, workspace, targetPath) => {
    const roots = writableRootsFor(connection, workspace)
    const normalized = normalizeRemotePath(targetPath)
    const allowed = roots.some(root => root === '/' || normalized === root || normalized.startsWith(`${root}/`))
    if (!allowed) {
      throw new Error(
        `ssh-remote-workspace: write refused for ${targetPath}; allowed roots: ${roots.join(', ')}. ` +
        '在 DSH「设置 → SSH 远程工作区」中调整该连接的可写目录。')
    }
  }

  const connectionParam = () => ({
    type: 'string',
    description:
      'Optional SSH connection name or id (configured in DSH Settings → SSH 远程工作区). ' +
      'Defaults to the SSH workspace of the current session, otherwise the first configured connection.',
  })

  ctx.tools.register(defineTool({
    name: 'ssh_exec',
    description:
      'Run one shell command in the configured SSH remote workspace and return its exit code, stdout and stderr. ' +
      'The command runs on the remote host, not on the machine running DSH. Use relative paths against the workspace. ' +
      'Long-running interactive processes are not supported; use a bounded command instead.',
    parameters: {
      connection: connectionParam(),
      command: { type: 'string', required: true, description: 'Shell command to execute on the remote host.' },
      cwd: { type: 'string', description: 'Optional absolute remote working directory; defaults to the configured workspace.' },
      timeoutMs: { type: 'integer', description: `Command timeout in milliseconds (default ${requestTimeoutMs}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exitCode: { type: 'integer', required: true },
          signal: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          command: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatExec(value) }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const result = await conn.exec(args.command, {
        cwd: args.cwd,
        timeoutMs: args.timeoutMs,
        signal: exec.signal,
      })
      return asExecResult(result, maxOutputBytes, args.command)
    },
    presentCall: args => ({ card: 'generic', title: `SSH exec: ${args.command}`, kind: 'exec' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_read_file',
    description:
      'Read a UTF-8 text file from the configured SSH remote workspace. ' +
      'Paths are absolute remote paths, or relative to the configured workspace.',
    parameters: {
      connection: connectionParam(),
      path: { type: 'string', required: true, description: 'Absolute or workspace-relative remote file path.' },
      maxBytes: { type: 'integer', description: `Maximum bytes to return (default ${maxOutputBytes}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          content: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.content }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const target = await conn.request('fs.resolve', { path: args.path, cwd: workspace }, exec.signal)
      const limit = args.maxBytes ?? maxOutputBytes
      // The helper's readText has no byte bound; use readRange with a bounded
      // length so a huge remote file cannot exhaust the conversation.
      const info = await conn.request('fs.stat', { target }, exec.signal)
      let content
      let truncated = false
      if (info && typeof info.size === 'number' && info.size > limit) {
        const encoded = await conn.request('fs.readRange', { target, offset: 0, length: limit }, exec.signal)
        content = Buffer.from(encoded, 'base64').toString('utf8')
        truncated = true
      } else {
        content = await conn.request('fs.readText', { target }, exec.signal)
      }
      return { path: target.targetKey ?? target.displayPath ?? args.path, content, truncated }
    },
    presentCall: args => ({ card: 'generic', title: `SSH read ${args.path}`, kind: 'read' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_list_dir',
    description:
      'List one directory in the configured SSH remote workspace. Returns immediate entries with type, size and version. ' +
      'Paths are absolute remote paths, or relative to the configured workspace.',
    parameters: {
      connection: connectionParam(),
      path: { type: 'string', description: 'Remote directory path; defaults to the configured workspace.' },
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            type: { type: 'string', required: true },
            size: { type: 'integer', required: true },
            path: { type: 'string', required: true },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.map(e => `${e.type}\t${e.size}\t${e.name}`).join('\n') || '(empty)' }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const target = await conn.request('fs.resolve', { path: args.path ?? '.', cwd: workspace }, exec.signal)
      const entries = await conn.request('fs.list', { target }, exec.signal)
      return entries.map(entry => ({
        name: entry.name,
        type: entry.type,
        size: Number(entry.size ?? 0),
        path: entry.target?.targetKey ?? entry.target?.displayPath ?? entry.name,
      }))
    },
    presentCall: args => ({ card: 'generic', title: `SSH list ${args.path ?? '(workspace)'}`, kind: 'read' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_write_file',
    description:
      'Write a UTF-8 text file in the SSH remote workspace (atomic create/update). ' +
      'Writes are confined to the configured writable roots (default: the workspace). ' +
      'Pass expectedVersion (from ssh_read_file meta) for optimistic concurrency, or createOnly to refuse overwrites.',
    parameters: {
      connection: connectionParam(),
      path: { type: 'string', required: true, description: 'Absolute or workspace-relative remote file path.' },
      content: { type: 'string', required: true, description: 'Full UTF-8 content to write.' },
      createOnly: { type: 'boolean', description: 'Refuse to overwrite an existing file.' },
      expectedVersion: { type: 'string', description: 'Only write if the current file version matches.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          operation: { type: 'string', required: true },
          version: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `wrote ${value.path} (${value.operation}, v${value.version.slice(0, 12)})` }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const target = await conn.resolve(args.path, workspace, exec.signal)
      assertWritable(connection, workspace, target.targetKey ?? target.displayPath)
      const expected = args.createOnly
        ? { kind: 'createIfAbsent' }
        : args.expectedVersion
          ? { kind: 'replaceIfVersion', version: args.expectedVersion }
          : undefined
      const result = await conn.writeText(target, args.content, expected, exec.signal)
      return {
        path: target.targetKey ?? target.displayPath,
        operation: result.operation,
        version: result.version,
      }
    },
    presentCall: args => ({ card: 'generic', title: `SSH write ${args.path}`, kind: 'write' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_edit_file',
    description:
      'Replace an exact string in a remote text file (atomic). ' +
      'Read the file first to obtain its version, then pass that version to avoid clobbering concurrent edits. ' +
      'Writes are confined to the configured writable roots.',
    parameters: {
      connection: connectionParam(),
      path: { type: 'string', required: true, description: 'Absolute or workspace-relative remote file path.' },
      oldString: { type: 'string', required: true, description: 'Exact text to replace.' },
      newString: { type: 'string', required: true, description: 'Replacement text.' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence; default replaces the first only.' },
      expectedVersion: { type: 'string', description: 'Only edit if the current file version matches.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          version: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `edited ${value.path} (changed=${value.changed})` }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const target = await conn.resolve(args.path, workspace, exec.signal)
      assertWritable(connection, workspace, target.targetKey ?? target.displayPath)
      const expected = args.expectedVersion ? { version: args.expectedVersion } : undefined
      const result = await conn.editText(target, {
        oldString: args.oldString,
        newString: args.newString,
        replaceAll: args.replaceAll ?? false,
      }, expected, exec.signal)
      return {
        path: target.targetKey ?? target.displayPath,
        version: result.version,
        changed: result.before !== result.after,
      }
    },
    presentCall: args => ({ card: 'generic', title: `SSH edit ${args.path}`, kind: 'write' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_delete_file',
    description:
      'Delete one remote file under an optional version guard. Writes are confined to the configured writable roots. ' +
      'Use with care: deletion is not recoverable from this tool.',
    parameters: {
      connection: connectionParam(),
      path: { type: 'string', required: true, description: 'Absolute or workspace-relative remote file path.' },
      expectedVersion: { type: 'string', description: 'Only delete if the current file version matches.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          deleted: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `deleted ${value.path} (existed=${value.deleted})` }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const target = await conn.resolve(args.path, workspace, exec.signal)
      assertWritable(connection, workspace, target.targetKey ?? target.displayPath)
      const before = await conn.stat(target, exec.signal)
      const expected = args.expectedVersion ? { version: args.expectedVersion } : undefined
      await conn.delete(target, expected, exec.signal)
      return { path: target.targetKey ?? target.displayPath, deleted: before !== null && before !== undefined }
    },
    presentCall: args => ({ card: 'generic', title: `SSH delete ${args.path}`, kind: 'write' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_move_file',
    description:
      'Move or rename one remote file atomically. Both source and destination must be inside the configured writable roots. ' +
      'Pass overwriteDestination to replace an existing destination.',
    parameters: {
      connection: connectionParam(),
      source: { type: 'string', required: true, description: 'Current absolute or workspace-relative path.' },
      destination: { type: 'string', required: true, description: 'Target absolute or workspace-relative path.' },
      overwriteDestination: { type: 'boolean', description: 'Allow replacing an existing destination file.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string', required: true },
          destination: { type: 'string', required: true },
          sourceDeleted: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `moved ${value.source} → ${value.destination} (sourceDeleted=${value.sourceDeleted})` }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const source = await conn.resolve(args.source, workspace, exec.signal)
      const destination = await conn.resolve(args.destination, workspace, exec.signal)
      assertWritable(connection, workspace, source.targetKey ?? source.displayPath)
      assertWritable(connection, workspace, destination.targetKey ?? destination.displayPath)
      const options = args.overwriteDestination
        ? {}
        : { expectedDestination: { kind: 'createIfAbsent' } }
      const result = await conn.move(source, destination, options, exec.signal)
      return {
        source: source.targetKey ?? source.displayPath,
        destination: destination.targetKey ?? destination.displayPath,
        sourceDeleted: result.sourceDeleted === true,
      }
    },
    presentCall: args => ({ card: 'generic', title: `SSH move ${args.source} → ${args.destination}`, kind: 'write' }),
  }))

  // ---- Long-running processes & interactive PTY ----

  ctx.tools.register(defineTool({
    name: 'ssh_shell',
    description:
      'Run a command in an interactive pseudo-terminal on the remote host and return its terminal output, exit code, and signal. ' +
      'Use this for programs that need a TTY (colors, prompts, sudo, editors in non-interactive mode) or for commands whose live output matters. ' +
      'Supply input to send bytes to the terminal (e.g. "y\\n"). Bounded by timeoutMs.',
    parameters: {
      connection: connectionParam(),
      command: { type: 'string', required: true, description: 'Shell command executed via sh -c in the PTY.' },
      input: { type: 'string', description: 'Bytes written to the PTY after launch.' },
      rows: { type: 'integer', description: 'PTY row count (default 24).' },
      cols: { type: 'integer', description: 'PTY column count (default 80).' },
      timeoutMs: { type: 'integer', description: `Max wait in milliseconds (default ${requestTimeoutMs}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          output: { type: 'string', required: true },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
          signal: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          timedOut: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatShell(value) }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const timeoutMs = args.timeoutMs ?? requestTimeoutMs
      const prepared = await conn.prepareProcess({
        argv: ['sh', '-c', args.command],
        cwd: workspace,
        terminal: { rows: args.rows ?? 24, cols: args.cols ?? 80 },
      }, exec.signal)
      const id = prepared.id
      try {
        await conn.startProcess(id, {}, exec.signal)
        if (args.input) await conn.terminalWrite(id, args.input, exec.signal)
        const waited = await conn.waitProcess(id, timeoutMs, exec.signal)
        if (waited.done !== true) {
          await conn.terminateProcess(id, 'SIGTERM').catch(() => {})
          return { output: collectTail(conn, waited, id, maxOutputBytes), exitCode: null, signal: null, timedOut: true }
        }
        return {
          output: collectTail(conn, waited, id, maxOutputBytes),
          exitCode: waited.outcome?.exitCode ?? null,
          signal: waited.outcome?.signal ?? null,
          timedOut: false,
        }
      } finally {
        await conn.terminateProcess(id, 'SIGKILL').catch(() => {})
      }
    },
    presentCall: args => ({ card: 'generic', title: `SSH shell: ${args.command}`, kind: 'exec' }),
  }))

  ctx.tools.register(defineTool({
    name: 'ssh_process',
    description:
      'Start a long-running process on the remote host, wait up to a bounded time for its output, and optionally terminate it. ' +
      'Use ssh_shell instead when the program needs a TTY. Returns collected stdout/stderr with byte offsets.',
    parameters: {
      connection: connectionParam(),
      argv: {
        type: 'array', required: true, items: { type: 'string' },
        description: 'Command as an argv array, e.g. ["python3", "train.py"].',
      },
      timeoutMs: { type: 'integer', description: `Max wait in milliseconds (default ${requestTimeoutMs}).` },
      terminate: { type: 'boolean', description: 'Terminate the process after collecting output (default true).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
          done: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `[stdout]\n${value.stdout}\n[stderr]\n${value.stderr}\n[exit ${value.exitCode}]` }],
    },
    async execute(args, exec) {
      const resolved = await resolveTarget(args, exec)
      const { conn, connection, workspace } = resolved
      const timeoutMs = args.timeoutMs ?? requestTimeoutMs
      const prepared = await conn.prepareProcess({ argv: args.argv, cwd: workspace }, exec.signal)
      const id = prepared.id
      try {
        await conn.startProcess(id, {}, exec.signal)
        const waited = await conn.waitProcess(id, timeoutMs, exec.signal)
        const snapshots = verifiedSnapshots(conn, waited, id)
        return {
          stdout: decodeTail(snapshots.stdout, maxOutputBytes),
          stderr: decodeTail(snapshots.stderr, maxOutputBytes),
          exitCode: waited.done ? (waited.outcome?.exitCode ?? null) : null,
          done: waited.done === true,
        }
      } finally {
        if (args.terminate !== false) await conn.terminateProcess(id, 'SIGKILL').catch(() => {})
      }
    },
    presentCall: args => ({ card: 'generic', title: `SSH process: ${args.argv.join(' ')}`, kind: 'exec' }),
  }))

  // ---- Settings page API (same-origin HTTP) ----
  let webServer = null
  try {
    webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
  } catch {}
  if (webServer && typeof webServer.register === 'function') {
    const route = {
      kind: 'prefix',
      path: '/ssh-remote-workspace',
      handler: createApiHandler({
        store,
        openConnection,
        resetConnection,
        workspaceRegistry: () => {
          try {
            return typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : ctx.workspaceRegistry
          } catch {
            return undefined
          }
        },
        logger: { warn: (...args) => ctx.logger?.warn?.(...args) },
      }),
    }
    try {
      ctx.effect(() => webServer.register(route))
    } catch (error) {
      ctx.logger?.warn?.(`[ssh-remote-workspace] 注册设置页接口失败: ${error.message}`)
    }
  } else {
    ctx.logger?.warn?.('[ssh-remote-workspace] 未找到 webServer，设置页接口不可用')
  }

  // ---- Tell the model when a session runs inside an SSH workspace ----
  let systemPrompt = null
  try {
    systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt
  } catch {}
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      ctx.effect(() => systemPrompt.section({
        name: 'ssh-remote-workspace',
        order: 3600,
        interpolate: false,
        text: (context) => {
          const cwd = context?.session?.header?.cwd
          const data = store.peek()
          if (!cwd || !data || !Array.isArray(data.workspaces)) return ''
          const normalized = path.resolve(cwd)
          const workspace = data.workspaces.find(w => w.anchorPath && path.resolve(w.anchorPath) === normalized)
          if (!workspace) return ''
          const connection = data.connections.find(c => c.id === workspace.connectionId)
          const label = connection ? `${connection.name}（${connection.host}）` : (workspace.connectionId || 'unknown')
          return [
            '## SSH 远程工作区',
            `当前会话所在的工作区是一个 SSH 远程工作区：连接 ${label}，远端目录 ${workspace.remotePath}。`,
            `本机目录 ${workspace.anchorPath} 只是占位锚点，里面没有该项目的文件。`,
            '读取/修改文件、浏览目录、执行命令请使用 ssh_* 工具（ssh_exec、ssh_read_file、ssh_list_dir、ssh_write_file、ssh_edit_file、ssh_delete_file、ssh_move_file、ssh_shell、ssh_process）；它们默认连接上述远端主机，相对路径基于该远端目录解析。',
            '不要用本机的 bash / read / write / edit 工具访问这个项目的文件。',
          ].join('\n')
        },
      }))
    } catch (error) {
      ctx.logger?.warn?.(`[ssh-remote-workspace] 注册系统提示词失败: ${error.message}`)
    }
  }
}

/** Verify AEAD seals on collected snapshots when the helper provided a capability. */
function verifiedSnapshots(conn, waited, processId) {
  const capability = conn.streamCapability
  if (!capability || !waited?.collected) return waited?.collected ?? {}
  try {
    return verifyCollected(capability, processId, waited.collected).snapshots
  } catch (error) {
    throw new Error(`SSH stream seal verification failed; refusing untrusted output: ${error.message}`)
  }
}

/** Decode a bounded `{ tail, totalBytes }` output snapshot, keeping the newest bytes. */
function decodeTail(snapshot, maxBytes) {
  if (!snapshot || typeof snapshot.tail !== 'string') return ''
  const text = Buffer.from(snapshot.tail, 'base64').toString('utf8')
  return boundText(text, maxBytes).text
}

/** Concatenate collected tails from a PTY process into one output string. */
function collectTail(conn, waited, processId, maxBytes) {
  const snapshots = verifiedSnapshots(conn, waited, processId)
  const terminal = decodeTail(snapshots.terminal, maxBytes)
  if (terminal) return terminal
  const stdout = decodeTail(snapshots.stdout, maxBytes)
  const stderr = decodeTail(snapshots.stderr, maxBytes)
  return [stdout, stderr].filter(Boolean).join('\n')
}

function formatShell(value) {
  const parts = [value.output || '(no output)']
  if (value.timedOut) parts.push('[timed out]')
  else parts.push(`[exit ${value.exitCode ?? '?'}${value.signal ? ` ${value.signal}` : ''}]`)
  return parts.join('\n')
}

function formatExec(value) {
  const parts = []
  parts.push(`$ ${value.command}`)
  if (value.stdout) parts.push(value.stdout)
  if (value.stderr) parts.push(`[stderr]\n${value.stderr}`)
  parts.push(`[exit ${value.exitCode}]`)
  if (value.truncated) parts.push('[output truncated]')
  return parts.join('\n')
}

