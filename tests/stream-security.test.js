/** Stream security: HKDF derivation and AES-GCM seal verification. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createCipheriv } from 'node:crypto'
import { deriveKey, openSeal, verifyCollected } from '../lib/stream-security.js'

const STREAM_INFO = 'ssh-remote-workspace/stream-v1'
import { hkdfSync } from 'node:crypto'

function makeSeal(capabilityHex, processId, plaintext) {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(capabilityHex, 'hex'), Buffer.from(processId), Buffer.from(STREAM_INFO), 32))
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([nonce, ciphertext, tag]).toString('base64')
}

test('deriveKey is deterministic and 32 bytes', () => {
  const cap = 'ab'.repeat(32)
  const a = deriveKey(cap, 'proc-1')
  const b = deriveKey(cap, 'proc-1')
  assert.equal(a.length, 32)
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, deriveKey(cap, 'proc-2'))
})

test('openSeal round-trips a sealed plaintext', () => {
  const cap = 'cd'.repeat(32)
  const plaintext = Buffer.from('sensitive output bytes')
  const seal = makeSeal(cap, 'p1', plaintext)
  assert.deepEqual(openSeal(cap, 'p1', seal), plaintext)
})

test('openSeal refuses wrong capability and tampering', () => {
  const cap = 'ef'.repeat(32)
  const seal = makeSeal(cap, 'p1', Buffer.from('data'))
  assert.throws(() => openSeal('00'.repeat(32), 'p1', seal))
  assert.throws(() => openSeal(cap, 'p2', seal))
  const blob = Buffer.from(seal, 'base64')
  blob[blob.length - 1] ^= 1
  assert.throws(() => openSeal(cap, 'p1', blob.toString('base64')))
})

test('verifyCollected returns verified tails and rejects tampering', () => {
  const cap = '11'.repeat(32)
  const plaintext = Buffer.from('hello')
  const seal = makeSeal(cap, 'p9', plaintext)
  const collected = {
    stdout: { tail: Buffer.from('garbage').toString('base64'), totalBytes: 5, seal },
    stderr: { tail: '', totalBytes: 0 },
  }
  const result = verifyCollected(cap, 'p9', collected)
  assert.equal(result.verified, 1)
  assert.equal(Buffer.from(result.snapshots.stdout.tail, 'base64').toString(), 'hello')
  assert.throws(() => verifyCollected('22'.repeat(32), 'p9', collected))
})
