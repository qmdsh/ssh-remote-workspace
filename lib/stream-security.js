/**
 * Application-level stream security verifier (protocol v2).
 *
 * The Go helper derives a per-process AES-256 key with HKDF-SHA256 from the
 * session capability advertised in `hello` and seals each collected output
 * snapshot with AES-GCM. This module re-derives the same key and verifies the
 * seal, so a tampered observation is detected even though it arrived over the
 * authenticated SSH channel.
 *
 * This is defense in depth, not the primary trust boundary: SSH transport
 * already authenticates and encrypts every byte.
 */

import { Buffer } from 'node:buffer'
import { createDecipheriv, hkdfSync } from 'node:crypto'

const STREAM_INFO = 'ssh-remote-workspace/stream-v1'

/** Derive the 32-byte per-process key via HKDF-SHA256. */
export function deriveKey(capabilityHex, processId) {
  const ikm = Buffer.from(capabilityHex, 'hex')
  const salt = Buffer.from(processId, 'utf8')
  const derived = hkdfSync('sha256', ikm, salt, Buffer.from(STREAM_INFO, 'utf8'), 32)
  return Buffer.from(derived)
}

/** Verify an AES-GCM seal and return the plaintext, or throw on tampering. */
export function openSeal(capabilityHex, processId, sealBase64) {
  const key = deriveKey(capabilityHex, processId)
  const blob = Buffer.from(sealBase64, 'base64')
  if (blob.length < 28) throw new Error('SSH stream seal is too short')
  const nonce = blob.subarray(0, 12)
  const ciphertext = blob.subarray(12)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const plaintext = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ])
  return plaintext
}

/**
 * Verify every sealed snapshot in a `collected` map, returning the verified
 * tail bytes as base64 (the same representation the client already consumes).
 * Snapshots without a seal are passed through unchanged for backward
 * compatibility with v1-era helpers.
 *
 * @returns {{ snapshots: Record<string, {tail:string, totalBytes:number}>, verified: number }}
 */
export function verifyCollected(capabilityHex, processId, collected) {
  const snapshots = {}
  let verified = 0
  for (const [kind, raw] of Object.entries(collected ?? {})) {
    if (!raw || typeof raw !== 'object') continue
    if (typeof raw.seal === 'string' && capabilityHex) {
      const plaintext = openSeal(capabilityHex, processId, raw.seal)
      snapshots[kind] = {
        tail: plaintext.toString('base64'),
        totalBytes: Number(raw.totalBytes ?? plaintext.length),
      }
      verified++
    } else {
      snapshots[kind] = { tail: String(raw.tail ?? ''), totalBytes: Number(raw.totalBytes ?? 0) }
    }
  }
  return { snapshots, verified }
}
