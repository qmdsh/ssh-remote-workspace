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
 * - Remote trust is owned by the user's OpenSSH config (known_hosts / keys).
 *   No credentials are read, stored or forwarded by this plugin.
 */

import { Buffer } from 'node:buffer'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ensureRemoteHelper, DEFAULT_HELPER_PATH } from './bootstrap.js'
import { HelperConnection } from './helper-client.js'

export const name = 'ssh-remote-workspace'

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

/**
 * Validate config without aborting plugin load. An unconfigured bundle must
 * stay inert instead of taking down DSH startup; the first tool call reports
 * the configuration problem through the normal tool error path.
 * @param {unknown} config
 * @returns {string | undefined} a human-readable configuration error, if any.
 */
function configError(config) {
  if (config === null || typeof config !== 'object') return 'config must be an object'
  if (typeof config.host !== 'string' || config.host.length === 0) {
    return 'config.host (OpenSSH alias) is required; override the ssh-remote-workspace row in your profile cordis.patch.yml'
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/.test(config.host)) {
    return `invalid config.host ${JSON.stringify(config.host)}`
  }
  if (typeof config.workspace !== 'string' || !config.workspace.startsWith('/')) {
    return 'config.workspace must be an absolute remote path'
  }
  if (config.sshArgs !== undefined && (!Array.isArray(config.sshArgs) || config.sshArgs.some(a => typeof a !== 'string'))) {
    return 'config.sshArgs must be a string array'
  }
  if (config.helperPath !== undefined && typeof config.helperPath !== 'string') {
    return 'config.helperPath must be a string'
  }
  if (config.deploy !== undefined && typeof config.deploy !== 'boolean') {
    return 'config.deploy must be a boolean'
  }
  return undefined
}

/** Keep only the newest bytes once output exceeds the configured bound. */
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
  const invalid = configError(config)
  if (invalid !== undefined) {
    // Stay loaded but inert: override the row in the profile patch to configure.
    const message = `[ssh-remote-workspace] not configured: ${invalid}`
    ctx.logger?.warn?.(message)
    registerUnconfiguredTools(ctx, message)
    return
  }

  const host = config.host
  const workspace = config.workspace
  const sshArgs = config.sshArgs ?? []
  const helperPath = config.helperPath ?? DEFAULT_HELPER_PATH
  const deploy = config.deploy ?? true
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000
  const leaseMs = config.leaseMs ?? 30_000
  const maxOutputBytes = config.maxOutputBytes ?? MAX_RESULT_BYTES

  let connection
  let pending
  const diagnostics = { chunks: [] }

  const getConnection = () => {
    if (connection && !connection.closed) return connection
    if (pending) return pending
    pending = (async () => {
      const bootstrap = await ensureRemoteHelper({
        host, sshArgs, remotePath: helperPath, deploy,
        helperLocalPath: config.helperLocalPath,
      })
      connection = new HelperConnection({
        host, sshArgs, workspace, helperPath: bootstrap.remotePath,
        expectedHash: bootstrap.hash, requestTimeoutMs, leaseMs,
      })
      await connection.opened()
      if (!config.quiet) {
        ctx.logger?.info?.(
          `[ssh-remote-workspace] connected to ${host}; helper ${bootstrap.deployed ? 'deployed' : 'verified'} (${bootstrap.hash.slice(0, 12)})`,
        )
      }
      return connection
    })().catch((error) => {
      pending = undefined
      throw error
    }).finally(() => { pending = undefined })
    return pending
  }

  ctx.effect(() => async () => {
    pending = undefined
    if (connection) await connection.dispose()
    connection = undefined
  })

  ctx.tools.register(defineTool({
    name: 'ssh_exec',
    description:
      'Run one shell command in the configured SSH remote workspace and return its exit code, stdout and stderr. ' +
      'The command runs on the remote host, not on the machine running DSH. Use relative paths against the workspace. ' +
      'Long-running interactive processes are not supported; use a bounded command instead.',
    parameters: {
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
      const conn = await getConnection()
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
      const conn = await getConnection()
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
      const conn = await getConnection()
      const target = await conn.request('fs.resolve', { path: args.path ?? '.', cwd: workspace }, exec.signal)
      const entries = await conn.request('fs.list', { target }, exec.signal)
      return entries.map(entry => ({
        name: entry.name,
        type: entry.type,
        size: Number(entry.size ?? 0),
        path: entry.target?.targetKey ?? entry.target?.displayPath ?? entry.name,
      }))
    },
    presentCall: args => ({ card: 'generic', title: `SSH list ${args.path ?? workspace}`, kind: 'read' }),
  }))
}

/**
 * Register inert stubs while unconfigured. The bundle must still satisfy the
 * tool registry contract, but every call explains how to configure it.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} message
 */
function registerUnconfiguredTools(ctx, message) {
  const stub = (name, description) => ctx.tools.register(defineTool({
    name,
    description,
    parameters: { reason: { type: 'string', description: 'Why this tool was called.' } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() { return message },
    presentCall: () => ({ card: 'generic', title: `${name} (unconfigured)`, kind: 'read' }),
  }))
  stub('ssh_exec', 'Remote shell. Currently unconfigured; see the plugin README.')
  stub('ssh_read_file', 'Remote file read. Currently unconfigured; see the plugin README.')
  stub('ssh_list_dir', 'Remote directory listing. Currently unconfigured; see the plugin README.')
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

export default apply
