import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
  buildSshInvocation, ensureAskpassHelper, materializePrivateKey, resolveAuthType, expandHome,
} from '../lib/ssh-auth.js'

async function withDshHome(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'srw-auth-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await fn(dir)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

test('default auth builds BatchMode options and user@host destination', () => {
  const inv = buildSshInvocation({
    host: '192.168.1.10', user: 'ubuntu', port: 2222, authType: 'default', workspace: '/srv',
  })
  assert.equal(inv.destination, 'ubuntu@192.168.1.10')
  assert.equal(inv.authType, 'default')
  assert.equal(inv.env, undefined)
  assert.ok(inv.sshArgs.includes('BatchMode=yes'))
  assert.ok(inv.sshArgs.includes('StrictHostKeyChecking=accept-new'))
  const p = inv.sshArgs.indexOf('-p')
  assert.deepEqual(inv.sshArgs.slice(p, p + 2), ['-p', '2222'])
})

test('password auth uses SSH_ASKPASS with the password only in the child env', async () => {
  const inv = buildSshInvocation({
    host: '10.0.0.5', user: 'root', authType: 'password', password: 's3cret', workspace: '/',
  })
  assert.equal(inv.destination, 'root@10.0.0.5')
  assert.equal(inv.authType, 'password')
  assert.equal(inv.env.DSH_SSH_PASSWORD, 's3cret')
  assert.equal(inv.env.SSH_ASKPASS_REQUIRE, 'force')
  assert.equal(inv.env.SSH_ASKPASS, ensureAskpassHelper())
  assert.ok(inv.sshArgs.includes('BatchMode=no'))
  assert.ok(!inv.sshArgs.includes('BatchMode=yes'))
  assert.ok(inv.sshArgs.includes('PubkeyAuthentication=no'))
  assert.ok(inv.sshArgs.includes('PreferredAuthentications=password,keyboard-interactive'))
  assert.ok(inv.sshArgs.includes('StrictHostKeyChecking=accept-new'))
  const out = await new Promise((resolve, reject) => {
    execFile('sh', [inv.env.SSH_ASKPASS], {
      env: { PATH: process.env.PATH, DSH_SSH_PASSWORD: inv.env.DSH_SSH_PASSWORD },
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
  assert.equal(out, 's3cret')
})

test('privateKey file auth passes -i with an expanded path and BatchMode', () => {
  const inv = buildSshInvocation({
    host: 'dev', authType: 'privateKey', privateKeyMode: 'file', identityFile: '~/.ssh/id_ed25519', workspace: '/',
  })
  assert.equal(inv.destination, 'dev')
  assert.ok(inv.sshArgs.includes('BatchMode=yes'))
  assert.ok(inv.sshArgs.includes('IdentitiesOnly=yes'))
  const i = inv.sshArgs.indexOf('-i')
  assert.equal(inv.sshArgs[i + 1], path.join(os.homedir(), '.ssh/id_ed25519'))
  assert.equal(inv.env, undefined)
})

test('privateKey content auth materializes a 0600 key file under DSH_HOME', async () => {
  await withDshHome(async (dir) => {
    const content = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'
    const inv = buildSshInvocation({
      host: 'dev', authType: 'privateKey', privateKeyMode: 'content', privateKeyContent: content, workspace: '/',
    })
    const i = inv.sshArgs.indexOf('-i')
    const keyPath = inv.sshArgs[i + 1]
    assert.ok(keyPath.startsWith(path.join(dir, 'ssh-keys')))
    const stat = await fs.stat(keyPath)
    assert.equal(stat.mode & 0o777, 0o600)
    assert.equal(await fs.readFile(keyPath, 'utf8'), `${content}\n`)
    // Same content maps to the same content-addressed file.
    assert.equal(materializePrivateKey(content), keyPath)
  })
})

test('legacy records infer auth type and missing credentials fail clearly', () => {
  assert.equal(resolveAuthType({ host: 'x' }), 'default')
  assert.equal(resolveAuthType({ host: 'x', identityFile: '~/.ssh/id_rsa' }), 'privateKey')
  assert.equal(resolveAuthType({ host: 'x', password: 'pw' }), 'password')
  assert.throws(
    () => buildSshInvocation({ host: 'x', authType: 'password', password: '' }),
    /密码/,
  )
  assert.throws(
    () => buildSshInvocation({ host: 'x', authType: 'privateKey', privateKeyMode: 'content', privateKeyContent: '' }),
    /私钥内容/,
  )
  assert.equal(expandHome('~/a'), path.join(os.homedir(), 'a'))
})
