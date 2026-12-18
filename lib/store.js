/**
 * Persistent store for SSH connections and SSH workspaces.
 *
 * The settings page (browser half) and the agent tools (host half) share one
 * JSON document at `$DSH_HOME/ssh-remote-workspace/config.json` so several SSH
 * targets can be managed without editing the profile patch file. Each SSH
 * workspace also owns a local anchor directory that is registered as a normal
 * DSH workspace, which is what makes it selectable in the workspace picker.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const STORE_VERSION = 1
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:\[\]-]*$/

/** DSH home directory (`$DSH_HOME` or `~/.dsh`). */
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function defaultStoreFile() {
  return path.join(dshHome(), 'ssh-remote-workspace', 'config.json')
}

export function defaultWorkspacesRoot() {
  return path.join(dshHome(), 'ssh-remote-workspaces')
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(4).toString('hex')}`
}

/** Normalize a remote POSIX path for comparisons (no symlink resolution). */
export function normalizeRemotePath(input) {
  if (typeof input !== 'string' || !input.startsWith('/')) return input
  const parts = []
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') { parts.pop(); continue }
    parts.push(segment)
  }
  return `/${parts.join('/')}`
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1 || value === '1') return true
  if (value === 'false' || value === 0 || value === '0') return false
  return fallback
}

function parsePort(value) {
  if (value === undefined || value === null || value === '') return undefined
  const n = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isInteger(n) || n < 0 || n > 65535) return NaN
  return n
}

function parseRoots(value) {
  if (value === undefined || value === null || value === '') return undefined
  const list = Array.isArray(value) ? value : String(value).split(/[\n,]/)
  const roots = []
  for (const item of list) {
    const p = trimString(String(item ?? ''))
    if (!p) continue
    if (!p.startsWith('/')) throw new Error(`可写目录必须是远端绝对路径：${p}`)
    const normalized = normalizeRemotePath(p)
    if (!roots.includes(normalized)) roots.push(normalized)
  }
  return roots
}

/**
 * Validate and normalize one connection record coming from the UI or the
 * legacy profile patch.
 * @param {object} input raw fields
 * @param {{ id?: string, existing?: object }} [options]
 * @returns {{ connection?: object, error?: string }}
 */
export function normalizeConnection(input, options = {}) {
  if (!input || typeof input !== 'object') return { error: '连接数据格式不正确' }
  const name = trimString(input.name) || trimString(input.host)
  if (!name) return { error: '请填写连接名称' }
  if (name.length > 64) return { error: '连接名称过长（最多 64 个字符）' }
  const host = trimString(input.host)
  if (!host) return { error: '请填写 SSH 目标（~/.ssh/config 别名或 user@host）' }
  if (!HOST_RE.test(host)) return { error: `SSH 目标包含不支持的字符：${host}` }
  const port = parsePort(input.port)
  if (Number.isNaN(port)) return { error: '端口必须是 0-65535 的整数' }
  const workspaceRaw = trimString(input.workspace)
  if (!workspaceRaw || !workspaceRaw.startsWith('/')) return { error: '默认远端工作区必须是绝对路径（以 / 开头）' }
  let writableRoots
  try {
    writableRoots = parseRoots(input.writableRoots)
  } catch (error) {
    return { error: error.message }
  }
  const sshArgs = Array.isArray(input.sshArgs)
    ? input.sshArgs.filter(a => typeof a === 'string' && a.length > 0)
    : []
  const connection = {
    id: options.id || trimString(input.id) || options.existing?.id || newId('c'),
    name,
    host,
    workspace: normalizeRemotePath(workspaceRaw),
    port,
    identityFile: trimString(input.identityFile) || undefined,
    sshArgs,
    writableRoots: writableRoots && writableRoots.length > 0 ? writableRoots : undefined,
    sandbox: parseBoolean(input.sandbox, true) !== false,
    deploy: parseBoolean(input.deploy, true) !== false,
    helperPath: trimString(input.helperPath) || undefined,
    createdAt: options.existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  // Preserve any extra fields the UI may carry so round-trips stay stable.
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (!(key in connection) && key !== 'id') connection[key] = value
  }
  return { connection }
}

/** Build a legacy connection from the old single-host plugin config. */
export function legacyConnection(config) {
  if (!config || typeof config !== 'object') return undefined
  const host = trimString(config.host)
  const workspace = trimString(config.workspace)
  if (!host || !workspace.startsWith('/')) return undefined
  const result = normalizeConnection({
    id: 'default',
    name: host,
    host,
    workspace,
    sshArgs: config.sshArgs,
    writableRoots: config.writableRoots,
    sandbox: config.sandbox === false ? false : true,
    deploy: config.deploy,
    helperPath: config.helperPath,
  }, { id: 'default' })
  return result.connection
}

const SAFE_SEGMENT = /[^A-Za-z0-9._-]+/g

function safeSegment(value, fallback = 'workspace') {
  const cleaned = String(value || '').replace(SAFE_SEGMENT, '_').replace(/^_+|_+$/g, '')
  return cleaned || fallback
}

/** Local anchor directory registered as a DSH workspace for one SSH workspace. */
export function anchorPathFor(workspacesRoot, connection, remotePath, workspaceId) {
  const base = remotePath === '/' ? 'root' : safeSegment(path.posix.basename(remotePath))
  return path.join(workspacesRoot, safeSegment(connection.name, 'ssh'), `${base}-${workspaceId.slice(-4)}`)
}

function emptyData() {
  return { version: STORE_VERSION, connections: [], workspaces: [] }
}

/** In-memory view + atomic persistence over the store file. */
export class Store {
  constructor(options = {}) {
    this.file = options.file || defaultStoreFile()
    this.workspacesRoot = options.workspacesRoot || defaultWorkspacesRoot()
    this.legacy = options.legacy || undefined
    this.logger = options.logger || undefined
    this.data = null
    this.loading = null
  }

  /** Synchronous snapshot for hot paths (system prompt); undefined before load. */
  peek() {
    return this.data
  }

  async ensure() {
    if (this.data) return this.data
    if (this.loading) return this.loading
    this.loading = this.#load().catch((error) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  async #load() {
    let raw = null
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const fileExisted = raw !== null
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw)
        const data = emptyData()
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.connections)) data.connections = parsed.connections.filter(c => c && typeof c === 'object')
          if (Array.isArray(parsed.workspaces)) data.workspaces = parsed.workspaces.filter(w => w && typeof w === 'object')
        }
        this.data = data
        return this.data
      } catch (error) {
        const backup = `${this.file}.corrupt-${Date.now()}`
        await fs.rename(this.file, backup).catch(() => {})
        this.logger?.warn?.(`[ssh-remote-workspace] 配置文件损坏，已备份到 ${backup} 并重新开始：${error.message}`)
      }
    }
    const data = emptyData()
    if (this.legacy && !fileExisted) {
      data.connections.push(this.legacy)
      this.data = data
      await this.save().catch(() => {})
      return this.data
    }
    this.data = data
    return this.data
  }

  async save() {
    const data = this.data || emptyData()
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    await fs.rename(tmp, this.file)
  }

  listConnections() {
    return this.data?.connections ?? []
  }

  getConnection(id) {
    return this.listConnections().find(c => c.id === id)
  }

  /** Resolve a connection by id, exact name, or case-insensitive name. */
  findConnection(idOrName) {
    const key = String(idOrName ?? '').trim()
    if (!key) return undefined
    const list = this.listConnections()
    return list.find(c => c.id === key)
      ?? list.find(c => c.name === key)
      ?? list.find(c => c.name.toLowerCase() === key.toLowerCase())
  }

  getWorkspace(id) {
    return this.listWorkspaces().find(w => w.id === id)
  }

  listWorkspaces() {
    return this.data?.workspaces ?? []
  }

  workspaceByAnchor(anchorPath) {
    if (!anchorPath) return undefined
    const normalized = path.resolve(anchorPath)
    return this.listWorkspaces().find(w => w.anchorPath && path.resolve(w.anchorPath) === normalized)
  }

  workspaceForRemote(connectionId, remotePath) {
    const normalized = normalizeRemotePath(remotePath)
    return this.listWorkspaces().find(w => w.connectionId === connectionId && normalizeRemotePath(w.remotePath) === normalized)
  }

  /**
   * Create or update one connection.
   * @returns {Promise<{ connection: object, created: boolean }>} throws on validation errors with `.userFacing = true`
   */
  async upsertConnection(input) {
    const data = await this.ensure()
    const id = trimString(input && input.id)
    const existing = id ? this.getConnection(id) : undefined
    const { connection, error } = normalizeConnection(input, { existing, id: existing ? existing.id : undefined })
    if (error) throw userError(error)
    const duplicate = data.connections.find(c => c.id !== connection.id && c.name === connection.name)
    if (duplicate) throw userError(`已存在同名连接「${connection.name}」，请换一个名称`)
    if (existing) {
      const index = data.connections.indexOf(existing)
      data.connections[index] = connection
    } else {
      data.connections.push(connection)
    }
    await this.save()
    return { connection, created: !existing }
  }

  /** Remove one connection and its workspace records; returns the removed workspaces. */
  async removeConnection(id) {
    const data = await this.ensure()
    const connection = this.getConnection(id)
    if (!connection) return undefined
    data.connections = data.connections.filter(c => c.id !== id)
    const removedWorkspaces = data.workspaces.filter(w => w.connectionId === id)
    data.workspaces = data.workspaces.filter(w => w.connectionId !== id)
    await this.save()
    return { connection, workspaces: removedWorkspaces }
  }

  async addWorkspace(record) {
    const data = await this.ensure()
    data.workspaces.push(record)
    await this.save()
    return record
  }

  async removeWorkspace(id) {
    const data = await this.ensure()
    const workspace = this.getWorkspace(id)
    if (!workspace) return undefined
    data.workspaces = data.workspaces.filter(w => w.id !== id)
    await this.save()
    return workspace
  }
}

/** An error whose message is safe to show directly to the user in the settings page. */
export function userError(message) {
  const error = new Error(message)
  error.userFacing = true
  return error
}
