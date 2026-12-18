import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'

function createFakeCtx(registry) {
  const tools = {}
  const routes = []
  const sections = []
  const disposers = []
  const ctx = {
    logger: { warn() {}, info() {} },
    tools: { register(tool) { tools[tool.name] = tool } },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    get(name) {
      if (name === 'webServer') {
        return { register(route) { routes.push(route); return () => {} } }
      }
      if (name === 'systemPrompt') {
        return { section(section) { sections.push(section); return () => {} } }
      }
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
  }
  return { ctx, tools, routes, sections, disposers }
}

async function withDshHome(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'srw-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await fn(dir)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

test('unconfigured plugin registers all tools and reports where to configure them', async () => {
  await withDshHome(async () => {
    const fake = createFakeCtx()
    apply(fake.ctx, { host: '', workspace: '' })
    assert.equal(Object.keys(fake.tools).length, 9)
    assert.equal(fake.routes.length, 1)
    assert.equal(fake.routes[0].path, '/ssh-remote-workspace')
    assert.equal(fake.sections.length, 1)
    assert.equal(fake.sections[0].name, 'ssh-remote-workspace')
    assert.equal(fake.sections[0].text({ session: { header: { cwd: '/tmp/other' } } }), '')
    await assert.rejects(
      fake.tools.ssh_exec.execute({ command: 'ls' }, { signal: new AbortController().signal }),
      /设置 → SSH 远程工作区/,
    )
  })
})

test('legacy profile config migrates into the store and drives the system prompt section', async () => {
  await withDshHome(async (dir) => {
    const fake = createFakeCtx()
    apply(fake.ctx, { host: 'test-env', workspace: '/home/ubuntu/app' })

    // The store loads asynchronously on mount.
    const file = path.join(dir, 'ssh-remote-workspace', 'config.json')
    let stored
    for (let i = 0; i < 40; i++) {
      try {
        stored = JSON.parse(await fs.readFile(file, 'utf8'))
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    assert.ok(stored, 'legacy config should be migrated to config.json')
    assert.equal(stored.connections.length, 1)
    assert.equal(stored.connections[0].name, 'test-env')
    assert.equal(stored.connections[0].workspace, '/home/ubuntu/app')

    // Add a workspace record and check the prompt names the connection + remote path.
    const anchor = path.join(dir, 'ssh-remote-workspaces', 'test-env', 'app-0001')
    await fs.mkdir(anchor, { recursive: true })
    stored.workspaces.push({
      id: 'w_0001', connectionId: stored.connections[0].id, remotePath: '/home/ubuntu/app',
      title: 'SSH · test-env · app', anchorPath: anchor, dshWorkspaceId: 'dsh-1',
    })
    await fs.writeFile(file, JSON.stringify(stored), 'utf8')

    // Use a fresh plugin instance so the updated file is loaded.
    const second = createFakeCtx()
    apply(second.ctx, { host: '', workspace: '' })
    await new Promise(resolve => setTimeout(resolve, 30))
    const text = second.sections[0].text({ session: { header: { cwd: anchor } } })
    assert.match(text, /SSH 远程工作区/)
    assert.match(text, /test-env/)
    assert.match(text, /\/home\/ubuntu\/app/)
    assert.match(text, /ssh_exec/)
  })
})

test('tool schemas expose the optional connection parameter', async () => {
  await withDshHome(async () => {
    const fake = createFakeCtx()
    apply(fake.ctx, { host: '', workspace: '' })
    for (const name of ['ssh_exec', 'ssh_read_file', 'ssh_list_dir', 'ssh_write_file', 'ssh_edit_file', 'ssh_delete_file', 'ssh_move_file', 'ssh_shell', 'ssh_process']) {
      const params = fake.tools[name].parameters
      assert.equal(params.type, 'object', name)
      assert.ok(params.properties.connection, `${name} should expose connection`)
      assert.equal(params.properties.connection.type, 'string')
    }
  })
})
