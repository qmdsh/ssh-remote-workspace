/**
 * Framed JSON-RPC client for the lightweight Go `dsh-helper`.
 *
 * The helper speaks a private, length-prefixed protocol over stdin/stdout:
 * a 4-byte big-endian length followed by one JSON request frame. This client
 * owns one SSH `exec` channel running that helper and never reconnects — a
 * lost channel invalidates every pending operation instead of replaying a
 * possibly executed mutation (the same ownership rule as upstream DSH SSH).
 *
 * Wire protocol version is deliberately pinned to 1: the Go helper reports
 * `protocol: 1` and implements a small method set (hello / heartbeat / close /
 * exec / executable / terminal.environment / fs.*). It is intentionally NOT
 * compatible with the v3 Node helper used by @deepseek-ai/dsh-ssh.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** Wire version implemented by the bundled Go helper. */
export const HELPER_PROTOCOL = 1

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_FRAME_BYTES = 64 * 1024 * 1024

/** Default SSH process factory; runs the helper over a single exec channel. */
function defaultSshSpawn(argv) {
  return spawn('ssh', argv, { stdio: ['pipe', 'pipe', 'pipe'] })
}

/** SHA-256 of a local file, lowercase hex. */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Encode one request frame: 4-byte BE length + JSON body. */
export function encodeFrame(frame) {
  const body = Buffer.from(JSON.stringify(frame))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

/** Error returned for a typed helper failure. */
export class RemoteOperationError extends Error {
  constructor(message, code, name) {
    super(message)
    this.name = name || 'RemoteOperationError'
    this.code = code
  }
}

/**
 * One non-reconnecting RPC connection to the remote Go helper over SSH.
 *
 * All framing state lives here; callers use `request()` and `exec()`. On SSH
 * loss every pending promise rejects and subsequent calls fail fast.
 */
export class HelperConnection {
  /**
   * @param {object} options
   * @param {string} options.host - OpenSSH destination / alias already trusted by the user.
   * @param {string} options.helperPath - Absolute remote path to the installed Go helper.
   * @param {string} options.workspace - Absolute remote default workspace.
   * @param {readonly string[]} [options.sshArgs] - Extra OpenSSH arguments (e.g. -p, -F).
   * @param {string} [options.expectedHash] - SHA-256 the helper must report in `hello`.
   * @param {number} [options.requestTimeoutMs] - RPC deadline.
   * @param {number} [options.leaseMs] - Remote helper lease; heartbeat keeps it alive.
   * @param {import('node:stream').Writable} [options.stderr] - Sink for SSH diagnostics.
   * @param {(argv: string[]) => import('node:child_process').ChildProcessWithoutNullStreams} [options.spawnSsh]
   *   - Override the ssh process factory (used by tests with a local fake helper).
   */
  constructor(options) {
    this.host = options.host
    this.helperPath = options.helperPath
    this.workspace = options.workspace
    this.sshArgs = options.sshArgs ?? []
    this.expectedHash = options.expectedHash
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.leaseMs = options.leaseMs ?? 30_000
    this.stderrSink = options.stderr
    this.spawnSsh = options.spawnSsh ?? defaultSshSpawn

    this.pending = new Map()
    this.nextId = 0
    this.buffer = Buffer.alloc(0)
    this.closed = false
    this.failure = undefined
    this.heartbeat = undefined
    this.child = undefined
    this.ready = this.#start()
  }

  /** Wait until the remote helper has answered `hello` with a matching digest. */
  async opened() {
    return await this.ready
  }

  /**
   * Send one helper operation. Cancellation never replays the mutation.
   * @param {string} method
   * @param {unknown} params
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>}
   */
  async request(method, params, signal) {
    if (this.closed) throw this.failure ?? new Error('SSH helper connection is closed')
    await this.ready
    if (this.closed) throw this.failure ?? new Error('SSH helper connection is closed')
    return await this.#call(method, params, signal)
  }

  /** Run one shell command on the remote host and return captured output. */
  async exec(command, options = {}) {
    return await this.request('exec', {
      command: options.command ?? command,
      argv: options.argv,
      cwd: options.cwd ?? this.workspace,
      env: options.env,
      timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
    }, options.signal)
  }

  /** Ask the helper which executable name resolves on the remote PATH. */
  async executable(command, signal) {
    return await this.request('executable', { command }, signal)
  }

  /** Tear down the remote helper and release the SSH channel. */
  async dispose() {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    try {
      await this.ready
      // Best effort: the helper owns its own cleanup on EOF / signal as well.
      await this.#call('close', {}, AbortSignal.timeout(2000))
    } catch {
      // Disposal must not throw on an already-broken transport.
    } finally {
      this.#fail(new Error('SSH helper connection is closing'))
      this.child?.kill('SIGTERM')
      await new Promise((resolve) => {
        if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) return resolve()
        const done = () => resolve()
        this.child.once('close', done)
        setTimeout(done, 2000).unref?.()
      })
    }
  }

  /** Send a frame and wait for its reply without awaiting `ready` (used by handshake). */
  #call(method, params, signal) {
    if (this.child === undefined || this.closed) {
      return Promise.reject(this.failure ?? new Error('SSH helper connection is closed'))
    }
    const combined = signal === undefined
      ? AbortSignal.timeout(this.requestTimeoutMs)
      : AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)])
    if (combined.aborted) return Promise.reject(combined.reason)

    const id = String(++this.nextId)
    const result = Promise.withResolvers()
    this.pending.set(id, result)
    const cleanup = () => {
      this.pending.delete(id)
      combined.removeEventListener('abort', aborted)
    }
    const aborted = () => {
      cleanup()
      result.reject(combined.reason instanceof Error
        ? combined.reason
        : new Error('SSH helper request aborted'))
    }
    combined.addEventListener('abort', aborted, { once: true })

    try {
      this.child.stdin.write(encodeFrame({ type: 'request', id, method, params }))
    } catch (error) {
      cleanup()
      return Promise.reject(error)
    }
    return result.promise.finally(cleanup)
  }

  async #start() {
    const remoteCommand = `exec ${JSON.stringify(this.helperPath)}`
    const argv = [
      '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
      '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      ...this.sshArgs,
      this.host,
      remoteCommand,
    ]
    const child = this.spawnSsh(argv)
    this.child = child
    child.stderr?.resume()
    if (this.stderrSink) child.stderr?.pipe(this.stderrSink, { end: false })
    child.stdout.on('data', chunk => this.#receive(chunk))
    child.once('error', error => this.#fail(error))
    child.once('close', () => this.#fail(new Error('SSH helper disconnected; remote outcomes are unknown')))

    const hello = await this.#call('hello', {
      protocol: HELPER_PROTOCOL,
      workspace: this.workspace,
      leaseMs: this.leaseMs,
    })
    if (hello.protocol !== HELPER_PROTOCOL) {
      throw new Error(`SSH helper protocol mismatch: expected ${HELPER_PROTOCOL}, got ${hello.protocol}`)
    }
    if (this.expectedHash !== undefined && hello.hash !== this.expectedHash) {
      throw new Error('SSH helper digest differs from the bundled binary')
    }

    this.heartbeat = setInterval(() => {
      void this.#call('heartbeat', {}, AbortSignal.timeout(this.leaseMs)).catch(error => this.#fail(error))
    }, Math.max(1000, Math.floor(this.leaseMs / 3)))
    this.heartbeat.unref?.()
    return hello
  }

  #receive(chunk) {
    if (this.closed) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0)
      if (length <= 0 || length > MAX_FRAME_BYTES) {
        this.#fail(new Error(`Invalid SSH helper frame length: ${length}`))
        return
      }
      if (this.buffer.length < 4 + length) return
      const body = this.buffer.subarray(4, 4 + length)
      this.buffer = this.buffer.subarray(4 + length)
      let frame
      try { frame = JSON.parse(body.toString('utf8')) } catch (error) {
        this.#fail(new Error(`Invalid SSH helper frame JSON: ${error.message}`))
        return
      }
      this.#dispatch(frame)
    }
  }

  #dispatch(frame) {
    const pending = this.pending.get(frame.id)
    if (pending === undefined) return
    if (frame.type === 'result') pending.resolve(frame.value)
    else if (frame.type === 'error') {
      const detail = frame.error ?? {}
      pending.reject(new RemoteOperationError(
        detail.message ?? 'SSH helper operation failed',
        detail.code,
        detail.name,
      ))
    } else pending.reject(new Error(`Unexpected SSH helper frame type: ${frame.type}`))
  }

  #fail(error) {
    if (this.failure === undefined) this.failure = error instanceof Error ? error : new Error(String(error))
    this.closed = true
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    for (const pending of this.pending.values()) pending.reject(this.failure)
    this.pending.clear()
  }
}
