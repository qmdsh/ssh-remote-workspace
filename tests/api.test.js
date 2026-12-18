import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'
import { createApiHandler } from '../lib/api.js'

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'srw-api-'))
  const store = new Store({ file: path.join(dir, 'config.json'), workspacesRoot: path.join(dir, 'workspaces') })
  const fakeConnection = {
    closed: false,
    exec: async (command) => ({
      exitCode: 0,
      stdout: String(command).includes('uname') ? 'Linux|x86_64|ubuntu|/home/ubuntu' : '/home/ubuntu',
      stderr: '',
    }),
    async request(method, params) {
      if (method === 'fs.resolve') {
        const p = params.path
        return { targetKey: p.startsWith('/') ? p : `/home/ubuntu/${p}`, displayPath: p }
      }
      if (method === 'fs.stat') {
        if (params.target.targetKey === '/nope') throw new Error('ENOENT')
        return { type: params.target.targetKey === '/home/ubuntu/notes.txt' ? 'file' : 'directory' }
      }
      if (method === 'fs.list') {
        return [
          { name: 'notes.txt', type: 'file', size: 5, target: { targetKey: '/home/ubuntu/notes.txt' } },
          { name: 'app', type: 'directory', size: 0, target: { targetKey: '/home/ubuntu/app' } },
        ]
      }
      throw new Error('unexpected ' + method)
    },
    async dispose() {},
  }
  const registryWorkspaces = []
  const registry = {
    list: () => registryWorkspaces,
    create: async (p, title) => {
      const w = { id: `dsh-${registryWorkspaces.length + 1}`, title, path: p }
      registryWorkspaces.push(w)
      return w
    },
    delete: async (id) => {
      const i = registryWorkspaces.findIndex(w => w.id === id)
      if (i < 0) return false
      registryWorkspaces.splice(i, 1)
      return true
    },
  }
  const resets = []
  const handler = createApiHandler({
    store,
    openConnection: async () => ({ connection: fakeConnection, bootstrap: { deployed: true, hash: 'a'.repeat(64), remotePath: '~/.dsh/bin/dsh-helper' } }),
    resetConnection: async (id) => { resets.push(id) },
    workspaceRegistry: () => registry,
  })
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/ssh-remote-workspace`
  const call = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }
  return { dir, store, call, registryWorkspaces, resets, close: () => new Promise(r => server.close(r)) }
}

test('connection CRUD, test probe and remote directory listing', async () => {
  const t = await setup()
  try {
    let r = await t.call('POST', '/connections', { connection: { name: 'dev', host: 'test-env', workspace: '/home/ubuntu/app' } })
    assert.equal(r.status, 200)
    assert.equal(r.data.connection.name, 'dev')
    const id = r.data.connection.id

    r = await t.call('POST', '/connections', { connection: { name: 'dev', host: 'other', workspace: '/x' } })
    assert.equal(r.status, 400)
    assert.match(r.data.message, /同名/)

    r = await t.call('GET', '/state')
    assert.equal(r.data.connections.length, 1)

    r = await t.call('POST', `/connections/${id}/test`)
    assert.equal(r.status, 200)
    assert.equal(r.data.ok, true)
    assert.equal(r.data.platform, 'Linux')
    assert.equal(r.data.arch, 'x86_64')
    assert.equal(r.data.user, 'ubuntu')
    assert.equal(r.data.home, '/home/ubuntu')
    assert.equal(r.data.workspaceExists, true)
    assert.equal(r.data.helper.deployed, true)

    r = await t.call('GET', `/remote/list?connection=${id}`)
    assert.equal(r.status, 200)
    assert.equal(r.data.path, '/home/ubuntu/app')
    assert.equal(r.data.home, '/home/ubuntu')
    assert.equal(r.data.entries[0].type, 'directory')
    assert.equal(r.data.entries[0].name, 'app')

    r = await t.call('GET', `/remote/list?connection=${id}&path=/nope`)
    assert.equal(r.status, 400)
    assert.match(r.data.message, /不存在/)
  } finally {
    await t.close()
  }
})

test('connection API accepts password and private key auth fields', async () => {
  const t = await setup()
  try {
    let r = await t.call('POST', '/connections', {
      connection: { name: 'pwd', host: '10.0.0.2', user: 'root', port: 22, authType: 'password', password: 'pw', workspace: '/root' },
    })
    assert.equal(r.status, 200)
    assert.equal(r.data.connection.authType, 'password')
    assert.equal(r.data.connection.user, 'root')
    assert.equal(r.data.connection.password, 'pw')

    r = await t.call('POST', '/connections', {
      connection: { name: 'key', host: '10.0.0.3', authType: 'privateKey', privateKeyMode: 'content', privateKeyContent: '-----BEGIN-----\nabc', workspace: '/home/u' },
    })
    assert.equal(r.status, 200)
    assert.equal(r.data.connection.privateKeyMode, 'content')

    r = await t.call('POST', '/connections', {
      connection: { name: 'bad', host: '10.0.0.4', authType: 'password', workspace: '/root' },
    })
    assert.equal(r.status, 400)
    assert.match(r.data.message, /密码/)

    r = await t.call('GET', '/state')
    assert.equal(r.data.connections.length, 2)
  } finally {
    await t.close()
  }
})

test('adding an SSH workspace registers a DSH workspace, dedupes and removes cleanly', async () => {
  const t = await setup()
  try {
    let r = await t.call('POST', '/connections', { connection: { name: 'dev', host: 'test-env', workspace: '/home/ubuntu/app' } })
    const id = r.data.connection.id

    r = await t.call('POST', '/workspaces', { connectionId: id, remotePath: '/home/ubuntu/app/' })
    assert.equal(r.status, 200)
    assert.equal(r.data.existing, false)
    assert.equal(r.data.workspace.title, 'SSH · dev · app')
    assert.equal(r.data.workspace.remotePath, '/home/ubuntu/app')
    assert.equal(r.data.workspaces.length, 1)
    assert.equal(t.registryWorkspaces.length, 1)
    const anchor = r.data.workspace.anchorPath
    assert.ok((await fs.stat(anchor)).isDirectory())
    const marker = JSON.parse(await fs.readFile(path.join(anchor, '.ssh-workspace.json'), 'utf8'))
    assert.equal(marker.remotePath, '/home/ubuntu/app')
    assert.equal(marker.connectionName, 'dev')

    // Same remote directory again resolves the existing record.
    r = await t.call('POST', '/workspaces', { connectionId: id, remotePath: '/home/ubuntu/app' })
    assert.equal(r.data.existing, true)
    assert.equal(r.data.workspaces.length, 1)
    assert.equal(t.registryWorkspaces.length, 1)

    // Non-directory remote paths are rejected.
    r = await t.call('POST', '/workspaces', { connectionId: id, remotePath: '/home/ubuntu/notes.txt' })
    assert.equal(r.status, 400)
    assert.match(r.data.message, /不是目录/)

    const wsId = r.data.workspaces ? r.data.workspaces[0].id : null
    const listed = await t.call('GET', '/workspaces')
    const targetWs = listed.data.workspaces[0]

    r = await t.call('DELETE', `/workspaces/${targetWs.id}`)
    assert.equal(r.status, 200)
    assert.equal(r.data.workspaces.length, 0)
    assert.equal(t.registryWorkspaces.length, 0)
    await assert.rejects(fs.stat(anchor))
    assert.ok(wsId === null || wsId === targetWs.id)
  } finally {
    await t.close()
  }
})

test('deleting a connection cascades its SSH workspaces and resets the helper session', async () => {
  const t = await setup()
  try {
    let r = await t.call('POST', '/connections', { connection: { name: 'dev', host: 'test-env', workspace: '/home/ubuntu/app' } })
    const id = r.data.connection.id
    r = await t.call('POST', '/workspaces', { connectionId: id, remotePath: '/home/ubuntu/app' })
    const anchor = r.data.workspace.anchorPath

    r = await t.call('DELETE', `/connections/${id}`)
    assert.equal(r.status, 200)
    assert.equal(r.data.connections.length, 0)
    assert.equal(r.data.workspaces.length, 0)
    assert.equal(t.registryWorkspaces.length, 0)
    assert.ok(t.resets.includes(id))
    await assert.rejects(fs.stat(anchor))
  } finally {
    await t.close()
  }
})
