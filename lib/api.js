/**
 * Same-origin HTTP API mounted at /ssh-remote-workspace by the host plugin.
 *
 * The settings page (browser half) uses it to manage SSH connections and to
 * turn remote directories into DSH workspaces. The same-origin proxy is the
 * only transport: no credentials are stored here, OpenSSH config stays the
 * source of truth for authentication.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { anchorPathFor, newId, normalizeRemotePath } from './store.js'

export const API_PREFIX = '/ssh-remote-workspace'

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  error.userFacing = true
  return error
}

function errorMessage(error) {
  if (!error) return '未知错误'
  return String(error.message || error)
}

function sendJSON(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJSON(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw httpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpError(400, '请求体不是合法 JSON')
  }
}

/**
 * @param {object} deps
 * @param {import('./store.js').Store} deps.store
 * @param {(record: object) => Promise<{ connection: any, bootstrap?: object, home?: string }>} deps.openConnection
 * @param {(id: string) => Promise<void>} deps.resetConnection
 * @param {() => any} deps.workspaceRegistry
 * @param {{ warn?: Function }} [deps.logger]
 */
export function createApiHandler(deps) {
  const { store, openConnection, resetConnection, workspaceRegistry, logger } = deps

  const statePayload = async () => {
    await store.ensure()
    return { connections: store.listConnections(), workspaces: store.listWorkspaces() }
  }

  const remoteHome = async (state) => {
    if (state.home) return state.home
    try {
      const result = await state.connection.exec('printf %s "$HOME"')
      const home = String(result?.stdout ?? '').trim()
      if (home.startsWith('/')) state.home = home
    } catch {}
    return state.home || '/'
  }

  const unregisterWorkspace = async (workspace) => {
    const registry = workspaceRegistry()
    if (registry && typeof registry.delete === 'function' && workspace.dshWorkspaceId) {
      try {
        await registry.delete(workspace.dshWorkspaceId)
      } catch (error) {
        logger?.warn?.(`[ssh-remote-workspace] 移除 DSH 工作区失败: ${errorMessage(error)}`)
      }
    }
    if (workspace.anchorPath) {
      const rel = path.relative(store.workspacesRoot, workspace.anchorPath)
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        await fs.rm(workspace.anchorPath, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  async function handleConnectionTest(record) {
    try {
      const state = await openConnection(record)
      const connection = state.connection
      const probe = await connection.exec(
        'printf "%s|%s|%s|%s" "$(uname -s 2>/dev/null)" "$(uname -m 2>/dev/null)" "$(id -un 2>/dev/null)" "$HOME"',
      )
      const [platform = '', arch = '', user = '', home = ''] = String(probe?.stdout ?? '').split('|')
      let workspaceExists = false
      try {
        const target = await connection.request('fs.resolve', { path: record.workspace, cwd: '/' })
        const info = await connection.request('fs.stat', { target })
        workspaceExists = info?.type === 'directory'
      } catch {}
      return {
        ok: true,
        connectionId: record.id,
        platform: platform.trim(),
        arch: arch.trim(),
        user: user.trim(),
        home: home.trim(),
        workspaceExists,
        helper: {
          deployed: !!state.bootstrap?.deployed,
          hash: state.bootstrap?.hash || '',
          path: state.bootstrap?.remotePath || record.helperPath || '',
        },
      }
    } catch (error) {
      return { ok: false, connectionId: record.id, message: errorMessage(error) }
    }
  }

  async function handleRemoteList(url) {
    await store.ensure()
    const key = url.searchParams.get('connection') || ''
    const record = store.getConnection(key) || store.findConnection(key)
    if (!record) throw httpError(400, '请先选择一个有效的 SSH 连接')
    const state = await openConnection(record)
    const connection = state.connection
    const home = await remoteHome(state)
    const requested = (url.searchParams.get('path') || '').trim() || record.workspace || home
    let target
    try {
      target = await connection.request('fs.resolve', { path: requested, cwd: home })
    } catch (error) {
      throw httpError(400, `无法解析远端路径 ${requested}：${errorMessage(error)}`)
    }
    let info
    try {
      info = await connection.request('fs.stat', { target })
    } catch (error) {
      throw httpError(400, `远端目录不存在：${requested}`)
    }
    if (info?.type !== 'directory') throw httpError(400, `远端路径不是目录：${requested}`)
    const entries = await connection.request('fs.list', { target })
    const current = target?.targetKey || target?.displayPath || requested
    const mapped = (Array.isArray(entries) ? entries : []).map(entry => ({
      name: entry.name,
      type: entry.type,
      size: Number(entry.size ?? 0),
      path: entry.target?.targetKey ?? entry.target?.displayPath ?? path.posix.join(current, entry.name),
    }))
    mapped.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1))
    return {
      ok: true,
      connectionId: record.id,
      path: current,
      home,
      parent: current === '/' ? null : path.posix.dirname(current),
      entries: mapped,
    }
  }

  async function handleWorkspaceCreate(body) {
    await store.ensure()
    const key = String(body.connectionId ?? '').trim()
    const record = store.getConnection(key) || store.findConnection(key)
    if (!record) throw httpError(400, '请先选择一个有效的 SSH 连接')
    const remoteRaw = String(body.remotePath ?? '').trim()
    if (!remoteRaw.startsWith('/')) throw httpError(400, '远端目录必须是绝对路径')
    const remotePath = normalizeRemotePath(remoteRaw)

    const existing = store.workspaceForRemote(record.id, remotePath)
    if (existing) return { ok: true, existing: true, workspace: existing, ...(await statePayload()) }

    const state = await openConnection(record)
    let target
    try {
      target = await state.connection.request('fs.resolve', { path: remotePath, cwd: '/' })
    } catch (error) {
      throw httpError(400, `无法解析远端路径 ${remotePath}：${errorMessage(error)}`)
    }
    let info
    try {
      info = await state.connection.request('fs.stat', { target })
    } catch {
      throw httpError(400, `远端目录不存在：${remotePath}`)
    }
    if (info?.type !== 'directory') throw httpError(400, `远端路径不是目录：${remotePath}`)
    const resolvedRemote = target?.targetKey || target?.displayPath || remotePath

    const registry = workspaceRegistry()
    if (!registry || typeof registry.create !== 'function') {
      throw httpError(503, '当前 DSH 运行环境不支持注册工作区')
    }

    const wsId = newId('w')
    const anchorPath = anchorPathFor(store.workspacesRoot, record, resolvedRemote, wsId)
    const baseName = resolvedRemote === '/' ? '/' : path.posix.basename(resolvedRemote)
    let title = String(body.title ?? '').trim()
    if (!title) title = `SSH · ${record.name} · ${baseName}`
    try {
      const taken = new Set((registry.list?.() ?? []).map(w => w.title))
      if (taken.has(title)) {
        for (let i = 2; i < 100; i++) {
          const next = `${title} (${i})`
          if (!taken.has(next)) { title = next; break }
        }
      }
    } catch {}

    await fs.mkdir(anchorPath, { recursive: true })
    await fs.writeFile(path.join(anchorPath, '.ssh-workspace.json'), JSON.stringify({
      connectionId: record.id,
      connectionName: record.name,
      host: record.host,
      remotePath: resolvedRemote,
      createdAt: new Date().toISOString(),
    }, null, 2) + '\n', 'utf8').catch(() => {})

    let created
    try {
      created = await registry.create(anchorPath, title)
    } catch (error) {
      await fs.rm(anchorPath, { recursive: true, force: true }).catch(() => {})
      throw httpError(500, `注册 DSH 工作区失败：${errorMessage(error)}`)
    }

    const workspace = {
      id: wsId,
      connectionId: record.id,
      remotePath: resolvedRemote,
      title: String(created?.title || title),
      anchorPath,
      dshWorkspaceId: String(created?.id ?? ''),
      createdAt: new Date().toISOString(),
    }
    await store.addWorkspace(workspace)
    return { ok: true, existing: false, workspace, ...(await statePayload()) }
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://dsh.local')
      let sub = url.pathname
      if (sub.startsWith(API_PREFIX)) sub = sub.slice(API_PREFIX.length)
      sub = sub.replace(/\/+$/, '') || '/'
      const method = String(req.method || 'GET').toUpperCase()

      if (method === 'GET' && (sub === '/state' || sub === '/')) {
        return sendJSON(res, 200, { ok: true, ...(await statePayload()) })
      }
      if (method === 'GET' && sub === '/connections') {
        await store.ensure()
        return sendJSON(res, 200, { ok: true, connections: store.listConnections() })
      }
      if (method === 'GET' && sub === '/workspaces') {
        await store.ensure()
        return sendJSON(res, 200, { ok: true, workspaces: store.listWorkspaces() })
      }
      if (method === 'POST' && sub === '/connections') {
        const body = await readJSON(req)
        const input = body.connection && typeof body.connection === 'object' ? body.connection : body
        const result = await store.upsertConnection(input)
        await resetConnection(result.connection.id)
        return sendJSON(res, 200, { ok: true, connection: result.connection, created: result.created, ...(await statePayload()) })
      }

      let match = /^\/connections\/([^/]+)$/.exec(sub)
      if (method === 'DELETE' && match) {
        const id = decodeURIComponent(match[1])
        const removed = await store.removeConnection(id)
        if (!removed) throw httpError(404, '连接不存在')
        await resetConnection(id)
        for (const workspace of removed.workspaces) await unregisterWorkspace(workspace)
        return sendJSON(res, 200, { ok: true, ...(await statePayload()) })
      }

      match = /^\/connections\/([^/]+)\/test$/.exec(sub)
      if (method === 'POST' && match) {
        const id = decodeURIComponent(match[1])
        const record = store.getConnection(id)
        if (!record) throw httpError(404, '连接不存在')
        return sendJSON(res, 200, await handleConnectionTest(record))
      }

      if (method === 'GET' && sub === '/remote/list') {
        return sendJSON(res, 200, await handleRemoteList(url))
      }

      if (method === 'POST' && sub === '/workspaces') {
        const body = await readJSON(req)
        return sendJSON(res, 200, await handleWorkspaceCreate(body))
      }

      match = /^\/workspaces\/([^/]+)$/.exec(sub)
      if (method === 'DELETE' && match) {
        const id = decodeURIComponent(match[1])
        const removed = await store.removeWorkspace(id)
        if (!removed) throw httpError(404, 'SSH 工作区不存在')
        await unregisterWorkspace(removed)
        return sendJSON(res, 200, { ok: true, ...(await statePayload()) })
      }

      return sendJSON(res, 404, { error: 'not_found', message: '未知接口' })
    } catch (error) {
      const status = error && typeof error.status === 'number' ? error.status : (error?.userFacing ? 400 : 500)
      if (status >= 500) logger?.warn?.(`[ssh-remote-workspace] API 失败: ${errorMessage(error)}`)
      return sendJSON(res, status, {
        error: status >= 500 ? 'internal_error' : 'bad_request',
        message: status >= 500 && !error?.userFacing ? `内部错误：${errorMessage(error)}` : errorMessage(error),
      })
    }
  }
}
