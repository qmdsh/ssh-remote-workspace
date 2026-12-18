import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  Store, normalizeConnection, legacyConnection, anchorPathFor, normalizeRemotePath, newId,
} from '../lib/store.js'

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'srw-store-'))
}

test('normalizeConnection validates required fields', () => {
  assert.match(normalizeConnection({}).error, /名称|目标/)
  assert.match(normalizeConnection({ name: 'x', host: 'bad host!' , workspace: '/srv' }).error, /字符/)
  assert.match(normalizeConnection({ name: 'x', host: 'dev', workspace: 'relative' }).error, /绝对路径/)
  assert.match(normalizeConnection({ name: 'x', host: 'dev', workspace: '/srv', port: 70000 }).error, /端口/)
  assert.match(normalizeConnection({ name: 'x', host: 'dev', workspace: '/srv', writableRoots: 'rel' }).error, /绝对路径/)
  const { connection } = normalizeConnection({
    name: ' dev ', host: 'dev', workspace: '/srv/app/', port: '2222', sandbox: 'false', deploy: 'true',
  })
  assert.equal(connection.name, 'dev')
  assert.equal(connection.workspace, '/srv/app')
  assert.equal(connection.port, 2222)
  assert.equal(connection.sandbox, false)
  assert.equal(connection.deploy, true)
  assert.match(connection.id, /^c_[0-9a-f]{8}$/)
})

test('normalizeConnection supports password and private key auth', () => {
  const pwd = normalizeConnection({ name: 'p', host: 'ubuntu@10.0.0.2', password: 'pw', workspace: '/srv' })
  assert.equal(pwd.error, undefined)
  assert.equal(pwd.connection.user, 'ubuntu')
  assert.equal(pwd.connection.host, '10.0.0.2')
  assert.equal(pwd.connection.authType, 'password')
  assert.equal(pwd.connection.password, 'pw')
  assert.match(normalizeConnection({ name: 'p', host: '10.0.0.2', authType: 'password', workspace: '/srv' }).error, /密码/)
  assert.match(normalizeConnection({ name: 'p', host: 'root@10.0.0.2', user: 'bad user!', workspace: '/srv' }).error, /用户名/)
  assert.match(normalizeConnection({ name: 'p', host: '10.0.0.2', authType: 'bogus', workspace: '/srv' }).error, /认证方式/)

  const key = normalizeConnection({
    name: 'k', host: '10.0.0.3', authType: 'privateKey', privateKeyMode: 'content', privateKeyContent: ' KEY ', workspace: '/srv',
  })
  assert.equal(key.connection.authType, 'privateKey')
  assert.equal(key.connection.privateKeyMode, 'content')
  assert.equal(key.connection.privateKeyContent, 'KEY')
  assert.equal(key.connection.password, undefined)
  assert.match(normalizeConnection({ name: 'k', host: '10.0.0.3', authType: 'privateKey', privateKeyMode: 'content', workspace: '/srv' }).error, /私钥内容/)
  assert.match(normalizeConnection({ name: 'k', host: '10.0.0.3', authType: 'privateKey', privateKeyMode: 'file', workspace: '/srv' }).error, /私钥文件/)

  const keyFile = normalizeConnection({
    name: 'k', host: '10.0.0.3', authType: 'privateKey', privateKeyMode: 'file', identityFile: '~/.ssh/id_rsa', workspace: '/srv',
  })
  assert.equal(keyFile.connection.identityFile, '~/.ssh/id_rsa')
  assert.equal(keyFile.connection.privateKeyContent, undefined)
})

test('editing a connection preserves sshArgs and drops stale credentials', async () => {
  const dir = await tempDir()
  const store = new Store({ file: path.join(dir, 'config.json'), workspacesRoot: path.join(dir, 'ws') })
  const { connection } = await store.upsertConnection({
    name: 'dev', host: 'dev', workspace: '/srv', sshArgs: ['-o', 'X=1'], authType: 'password', password: 'pw',
  })
  const updated = await store.upsertConnection({
    id: connection.id, name: 'dev', host: 'dev2', workspace: '/srv', authType: 'default',
  })
  assert.deepEqual(updated.connection.sshArgs, ['-o', 'X=1'])
  assert.equal(updated.connection.password, undefined)
  assert.equal(updated.connection.authType, 'default')
  const stat = await fs.stat(path.join(dir, 'config.json'))
  assert.equal(stat.mode & 0o777, 0o600)
})

test('normalizeRemotePath collapses dot segments', () => {
  assert.equal(normalizeRemotePath('/a/./b/../c/'), '/a/c')
  assert.equal(normalizeRemotePath('/'), '/')
})

test('legacy config migrates into a connection when no store file exists', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'config.json')
  const legacy = legacyConnection({ host: 'test-env', workspace: '/home/u/app', sshArgs: ['-o', 'X=1'] })
  assert.ok(legacy)
  const store = new Store({ file, workspacesRoot: path.join(dir, 'ws'), legacy })
  const data = await store.ensure()
  assert.equal(data.connections.length, 1)
  assert.equal(data.connections[0].name, 'test-env')
  assert.deepEqual(data.connections[0].sshArgs, ['-o', 'X=1'])
  // The migrated store is persisted so later UI edits survive restarts.
  const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(onDisk.connections.length, 1)
})

test('upsert, find, remove connection and cascade workspaces', async () => {
  const dir = await tempDir()
  const store = new Store({ file: path.join(dir, 'config.json'), workspacesRoot: path.join(dir, 'ws') })
  const { connection, created } = await store.upsertConnection({ name: 'dev', host: 'dev', workspace: '/srv/app' })
  assert.equal(created, true)
  const second = await store.upsertConnection({ name: 'prod', host: 'prod', workspace: '/srv/prod' })
  assert.equal(second.created, true)
  assert.equal(store.findConnection('DEV').id, connection.id)
  assert.equal(store.findConnection('prod').id, second.connection.id)
  await assert.rejects(store.upsertConnection({ name: 'dev', host: 'other', workspace: '/x' }), /同名/)
  const updated = await store.upsertConnection({ id: connection.id, name: 'dev', host: 'dev2', workspace: '/srv/app', port: 2022 })
  assert.equal(updated.created, false)
  assert.equal(updated.connection.host, 'dev2')
  assert.equal(store.listConnections().length, 2)

  const wsId = newId('w')
  const anchor = anchorPathFor(store.workspacesRoot, updated.connection, '/srv/app', wsId)
  await store.addWorkspace({ id: wsId, connectionId: connection.id, remotePath: '/srv/app', title: 'SSH · dev · app', anchorPath: anchor, dshWorkspaceId: 'w-1' })
  assert.equal(store.workspaceByAnchor(anchor).id, wsId)
  assert.equal(store.workspaceForRemote(connection.id, '/srv/app/').id, wsId)

  const removed = await store.removeConnection(connection.id)
  assert.equal(removed.workspaces.length, 1)
  assert.equal(store.listConnections().length, 1)
  assert.equal(store.listWorkspaces().length, 0)
})

test('corrupt store file is backed up and replaced', async () => {
  const dir = await tempDir()
  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, '{not json', 'utf8')
  const store = new Store({ file, workspacesRoot: path.join(dir, 'ws') })
  const data = await store.ensure()
  assert.deepEqual(data.connections, [])
  const files = await fs.readdir(dir)
  assert.ok(files.some(name => name.startsWith('config.json.corrupt-')))
})

test('anchorPathFor produces a safe local path', () => {
  const wsId = 'w_1234abcd'
  const p = anchorPathFor('/root/ws', { name: 'my dev@host' }, '/srv/my app', wsId)
  assert.equal(p, path.join('/root/ws', 'my_dev_host', 'my_app-abcd'))
  const root = anchorPathFor('/root/ws', { name: 'x' }, '/', 'w_0000aaaa')
  assert.equal(root, path.join('/root/ws', 'x', 'root-aaaa'))
})
