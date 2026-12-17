/** Wire-level tests for the Go-helper framed protocol client. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFrame, HELPER_PROTOCOL, RemoteOperationError } from '../lib/helper-client.js'

/** Decode the 4-byte-length-prefixed frames emitted by the client. */
function decodeFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    offset += 4
    frames.push(JSON.parse(buffer.subarray(offset, offset + length).toString('utf8')))
    offset += length
  }
  return frames
}

test('encodeFrame prefixes a 4-byte big-endian JSON length', () => {
  const frame = encodeFrame({ type: 'request', id: '1', method: 'hello', params: {} })
  assert.equal(frame.readUInt32BE(0), frame.length - 4)
  assert.deepEqual(decodeFrames(frame), [{ type: 'request', id: '1', method: 'hello', params: {} }])
})

test('encodeFrame handles multi-byte UTF-8 payload lengths', () => {
  const frame = encodeFrame({ type: 'request', id: '1', method: 'exec', params: { command: 'echo 中文' } })
  assert.equal(frame.readUInt32BE(0), Buffer.byteLength(JSON.stringify({ type: 'request', id: '1', method: 'exec', params: { command: 'echo 中文' } })))
})

test('protocol version is pinned to the Go helper v1', () => {
  assert.equal(HELPER_PROTOCOL, 1)
})

test('RemoteOperationError preserves typed error codes', () => {
  const error = new RemoteOperationError('boom', 'FS_IO_ERROR', 'RemoteOperationError')
  assert.equal(error.code, 'FS_IO_ERROR')
  assert.equal(error.name, 'RemoteOperationError')
  assert.ok(error instanceof Error)
})
