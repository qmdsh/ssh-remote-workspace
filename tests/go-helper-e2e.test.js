/**
 * End-to-end contract test: real compiled Go helper <-> JS client.
 * Skips when no helper binary is available (tests run on any platform).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HelperConnection, HELPER_PROTOCOL } from '../lib/helper-client.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const helperBin = '/tmp/dsh-helper-v2'

function helperAvailable() {
  if (!existsSync(helperBin)) return false
  try { execFileSync(helperBin, [], { timeout: 500, stdio: 'ignore' }); return true } catch { return true }
}

const describe = helperAvailable() ? test : test.skip

describe('real Go helper v2 fs contract', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'srw-e2e-'))
  let conn
  try {
    conn = new HelperConnection({
      host: 'unused',
      helperPath: '/unused',
      workspace: dir,
      expectedHash: undefined,
      leaseMs: 600_000,
      spawnSsh: () => spawn(helperBin, [], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] }),
    })
    const hello = await conn.opened()
    assert.equal(hello.protocol, HELPER_PROTOCOL)
    assert.ok(hello.hash.match(/^[0-9a-f]{64}$/))

    const writePath = join(dir, 'note.txt')
    const created = await conn.writeText({ targetKey: writePath, displayPath: writePath }, 'alpha\nbeta')
    assert.equal(created.operation, 'create')

    const edited = await conn.editText(
      { targetKey: writePath, displayPath: writePath },
      { oldString: 'alpha', newString: 'ALPHA', replaceAll: false },
      { version: created.version },
    )
    assert.equal(edited.before, 'alpha\nbeta')
    assert.equal(edited.after, 'ALPHA\nbeta')

    const bytesPath = join(dir, 'blob.bin')
    await conn.writeBytes({ targetKey: bytesPath, displayPath: bytesPath }, Buffer.from([0, 1, 255]))

    const streamId = await conn.streamText({ targetKey: writePath, displayPath: writePath })
    const lines = []
    for (;;) {
      const frame = await conn.nextStream(streamId)
      if (frame.done) break
      lines.push(frame.value)
    }
    await conn.closeStream(streamId)
    assert.deepEqual(lines, ['ALPHA', 'beta'])

    const movedTo = join(dir, 'moved.txt')
    const moveResult = await conn.move(
      { targetKey: writePath, displayPath: writePath },
      { targetKey: movedTo, displayPath: movedTo },
      {},
    )
    assert.equal(moveResult.sourceDeleted, true)
    assert.equal(readFileSync(movedTo, 'utf8'), 'ALPHA\nbeta')

    const delResult = await conn.delete({ targetKey: movedTo, displayPath: movedTo }, { version: moveResult.destination.version })
    assert.ok(delResult.before !== null)
  } finally {
    if (conn) await conn.dispose()
  }
})

describe('real Go helper v2 process contract', async () => {
  let conn
  try {
    conn = new HelperConnection({
      host: 'unused', helperPath: '/unused', workspace: '/tmp',
      expectedHash: undefined, leaseMs: 600_000,
      spawnSsh: () => spawn(helperBin, [], { cwd: '/tmp', stdio: ['pipe', 'pipe', 'pipe'] }),
    })
    await conn.opened()
    const prepared = await conn.prepareProcess({ argv: ['sh', '-c', 'printf hello; printf oops >&2; exit 5'], cwd: '/tmp' })
    assert.ok(prepared.id)
    assert.ok(prepared.streams.stdout?.path)
    const id = prepared.id
    await conn.startProcess(id, {})
    const waited = await conn.waitProcess(id, 5000)
    assert.equal(waited.done, true)
    assert.equal(waited.outcome.exitCode, 5)
    const stdout = Buffer.from(waited.collected.stdout.tail, 'base64').toString('utf8')
    const stderr = Buffer.from(waited.collected.stderr.tail, 'base64').toString('utf8')
    assert.equal(stdout, 'hello')
    assert.equal(stderr, 'oops')
    const done = await conn.processDone(id)
    assert.equal(done.done, true)
  } finally {
    if (conn) await conn.dispose()
  }
})

describe('real Go helper v2 stream seals', async () => {
  let conn
  try {
    conn = new HelperConnection({
      host: 'unused', helperPath: '/unused', workspace: '/tmp',
      expectedHash: undefined, leaseMs: 600_000,
      spawnSsh: () => spawn(helperBin, [], { cwd: '/tmp', stdio: ['pipe', 'pipe', 'pipe'] }),
    })
    const hello = await conn.opened()
    assert.ok(hello.streamCapability, 'hello must advertise a stream capability')
    assert.match(hello.streamCapability, /^[0-9a-f]{64}$/)

    const prepared = await conn.prepareProcess({ argv: ['sh', '-c', 'printf sealed'], cwd: '/tmp' })
    const id = prepared.id
    await conn.startProcess(id, {})
    const waited = await conn.waitProcess(id, 5000)
    assert.equal(waited.done, true)
    const snapshot = waited.collected.stdout
    assert.ok(snapshot.seal, 'collected snapshot must carry an AES-GCM seal')

    const { verifyCollected } = await import('../lib/stream-security.js')
    const verified = verifyCollected(hello.streamCapability, id, waited.collected)
    assert.ok(verified.verified >= 1, 'at least one stream seal must verify')
    assert.equal(Buffer.from(verified.snapshots.stdout.tail, 'base64').toString(), 'sealed')
    assert.throws(() => verifyCollected('00'.repeat(32), id, waited.collected))
  } finally {
    if (conn) await conn.dispose()
  }
})
