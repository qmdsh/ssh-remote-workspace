/** Tests for architecture selection and local binary resolution in bootstrap. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { binaryForMachine, findLocalBinary, digest } from '../lib/bootstrap.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('binaryForMachine maps uname -m values to bundled binaries', () => {
  assert.equal(binaryForMachine('x86_64'), 'dsh-helper-linux-amd64')
  assert.equal(binaryForMachine('amd64'), 'dsh-helper-linux-amd64')
  assert.equal(binaryForMachine('aarch64'), 'dsh-helper-linux-arm64')
  assert.equal(binaryForMachine('arm64'), 'dsh-helper-linux-arm64')
  assert.throws(() => binaryForMachine('riscv64'), /Unsupported SSH helper architecture/)
})

test('bundled helper binaries are present and executable', () => {
  for (const name of ['dsh-helper-linux-amd64', 'dsh-helper-linux-arm64']) {
    const path = findLocalBinary(name)
    assert.ok(existsSync(path), `${name} missing`)
    assert.ok(statSync(path).size > 1_000_000, `${name} unexpectedly small`)
    assert.match(digest(path), /^[0-9a-f]{64}$/)
  }
})

test('findLocalBinary honours an explicit override', () => {
  const override = join(root, 'bin', 'dsh-helper-linux-amd64')
  assert.equal(findLocalBinary('dsh-helper-linux-amd64', override), override)
})
