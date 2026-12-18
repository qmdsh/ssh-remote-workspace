/** End-to-end wire tests for HelperConnection against an in-process fake helper. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { HelperConnection, RemoteOperationError, HELPER_PROTOCOL } from '../lib/helper-client.js'

/**
 * Start a Node process that behaves like the Go helper on stdout/stdin.
 * It answers hello / exec / heartbeat / close and one typed error method.
 */
function fakeHelper(argv) {
  // Assert the SSH command runs the expected helper path.
  assert.ok(argv.includes('fake-host'))
  assert.ok(argv.some(a => a.includes('/opt/dsh-helper')))
  const script = `
    const fs = require('fs')
    let buf = Buffer.alloc(0)
    function send(o) {
      const b = Buffer.from(JSON.stringify(o))
      const h = Buffer.alloc(4); h.writeUInt32BE(b.length, 0)
      fs.writeSync(1, h); fs.writeSync(1, b)
    }
    process.stdin.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0)
        if (buf.length < 4 + len) return
        const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'))
        buf = buf.subarray(4 + len)
        switch (req.method) {
          case 'hello':
            send({ type: 'result', id: req.id, value: { protocol: ${HELPER_PROTOCOL}, hash: '${'a'.repeat(64)}', platform: 'linux', nodeVersion: 'native-go', node: '/opt/dsh-helper', root: '/tmp/dsh', workspace: req.params.workspace } })
            break
          case 'exec':
            send({ type: 'result', id: req.id, value: { exitCode: 0, stdout: 'hello from remote\\n', stderr: '' } })
            break
          case 'heartbeat':
            send({ type: 'result', id: req.id, value: null })
            break
          case 'close':
            send({ type: 'result', id: req.id, value: null })
            break
          case 'fs.resolve':
            send({ type: 'error', id: req.id, error: { name: 'RemoteOperationError', message: 'nope', code: 'FS_IO_ERROR' } })
            break
          default:
            send({ type: 'error', id: req.id, error: { name: 'Error', message: 'unknown method' } })
        }
      }
    })
  `
  return spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
}

test('HelperConnection completes handshake, exec, and typed errors', async () => {
  const conn = new HelperConnection({
    host: 'fake-host',
    helperPath: '/opt/dsh-helper',
    workspace: '/home/me',
    leaseMs: 60_000,
    expectedHash: 'a'.repeat(64),
    spawnSsh: fakeHelper,
  })

  const hello = await conn.opened()
  assert.equal(hello.protocol, HELPER_PROTOCOL)
  assert.equal(hello.workspace, '/home/me')

  const result = await conn.exec('echo hi')
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'hello from remote\n')

  await assert.rejects(
    () => conn.request('fs.resolve', { path: 'x' }),
    (error) => error instanceof RemoteOperationError && error.code === 'FS_IO_ERROR',
  )

  await conn.dispose()
})

test('HelperConnection forwards auth env and ssh args to the process factory', async () => {
  let seen
  const conn = new HelperConnection({
    host: 'fake-host',
    helperPath: '/opt/dsh-helper',
    workspace: '/home/me',
    leaseMs: 60_000,
    expectedHash: 'a'.repeat(64),
    sshArgs: ['-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=accept-new', '-p', '2222'],
    env: { SSH_ASKPASS_REQUIRE: 'force', DSH_SSH_PASSWORD: 'pw' },
    spawnSsh: (argv, env) => {
      seen = { argv, env }
      return fakeHelper(argv)
    },
  })
  await conn.opened()
  assert.ok(seen.argv.includes('BatchMode=no'))
  assert.ok(!seen.argv.includes('BatchMode=yes'))
  assert.ok(seen.argv.includes('2222'))
  assert.equal(seen.env.SSH_ASKPASS_REQUIRE, 'force')
  assert.equal(seen.env.DSH_SSH_PASSWORD, 'pw')
  await conn.dispose()
})

test('HelperConnection rejects a digest mismatch', async () => {
  const conn = new HelperConnection({
    host: 'fake-host',
    helperPath: '/opt/dsh-helper',
    workspace: '/home/me',
    leaseMs: 60_000,
    expectedHash: 'b'.repeat(64),
    spawnSsh: fakeHelper,
  })
  await assert.rejects(() => conn.opened(), /digest differs/)
  await conn.dispose()
})
