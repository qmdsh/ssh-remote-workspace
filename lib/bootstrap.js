/**
 * Deploy the bundled lightweight Go helper to an OpenSSH host.
 *
 * The helper is a single static-ish binary (~2.5 MB) and needs no Node on the
 * remote machine. We select the architecture with `uname -m`, compare the
 * remote SHA-256 with the bundled binary, and stream it over the existing SSH
 * identity only when they differ. Remote identity and trust stay owned by the
 * user's OpenSSH configuration — this module never handles credentials.
 */

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Default remote install location. */
export const DEFAULT_HELPER_PATH = '~/.dsh/bin/dsh-helper'

function execFileAsync(cmd, args, timeout = 15_000, env) {
  const options = { timeout, maxBuffer: 1024 * 1024 }
  if (env) options.env = { ...process.env, ...env }
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (error, stdout, stderr) => {
      if (error) reject(new Error(`${cmd} failed: ${stderr?.toString() || error.message}`))
      else resolve(stdout.trim())
    })
  })
}

/**
 * Map `uname -m` to a bundled binary name.
 * @param {string} machine
 * @returns {'dsh-helper-linux-amd64' | 'dsh-helper-linux-arm64'}
 */
export function binaryForMachine(machine) {
  if (machine === 'x86_64' || machine === 'amd64') return 'dsh-helper-linux-amd64'
  if (machine === 'aarch64' || machine === 'arm64') return 'dsh-helper-linux-arm64'
  throw new Error(`Unsupported SSH helper architecture: ${machine}`)
}

/**
 * Resolve a bundled helper binary path. `bin/` is shipped in the package; the
 * source-checkout location is also accepted for local development.
 * @param {string} binaryName
 * @param {string} [override] - caller-supplied explicit local binary path.
 */
export function findLocalBinary(binaryName, override) {
  const candidates = [
    override,
    join(here, '..', 'bin', binaryName),
    join(here, 'bin', binaryName),
    // Source-checkout build output (see scripts/build-helper.sh).
    resolve(here, '..', 'native', 'dsh-helper', 'bin', binaryName),
  ].filter(value => typeof value === 'string' && value.length > 0)
  const found = candidates.find(path => existsSync(path))
  if (!found) {
    throw new Error(
      `Bundled helper binary ${binaryName} not found. ` +
      `Run scripts/build-helper.sh or supply helperLocalPath in the plugin config.`)
  }
  return found
}

/** Lowercase SHA-256 of a file. */
export function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Ensure the helper is installed on the remote host.
 * @param {object} options
 * @param {string} options.host - OpenSSH destination alias.
 * @param {readonly string[]} [options.sshArgs] - full OpenSSH options built by ssh-auth.js.
 * @param {Record<string, string>} [options.env] - extra ssh child environment (password askpass).
 * @param {string} [options.remotePath] - remote install path.
 * @param {string} [options.helperLocalPath] - explicit local binary override.
 * @param {boolean} [options.deploy] - false to assume a preinstalled helper.
 * @returns {Promise<{remotePath: string, hash: string, deployed: boolean}>}
 */
export async function ensureRemoteHelper(options) {
  const { host, env, remotePath = DEFAULT_HELPER_PATH } = options
  const sshArgs = Array.isArray(options.sshArgs) && options.sshArgs.length > 0
    ? [...options.sshArgs]
    : ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new']
  const sshPrefix = sshArgs

  let machine
  try {
    machine = await execFileAsync('ssh', [...sshPrefix, host, 'uname -m'], 15_000, env)
  } catch (error) {
    throw new Error(`Cannot reach SSH host ${host}: ${error.message}`)
  }

  const binaryName = binaryForMachine(machine)
  const localBinary = findLocalBinary(binaryName, options.helperLocalPath)
  const localHash = digest(localBinary)

  // Expand `~` on the remote side without assuming a concrete home directory.
  const quotedRemote = `'${remotePath.replaceAll("'", "'\\''")}'`
  let remoteHash = ''
  try {
    remoteHash = await execFileAsync('ssh', [
      ...sshPrefix, host,
      `h=$(command -v sha256sum >/dev/null 2>&1 && sha256sum ${quotedRemote} 2>/dev/null | cut -d' ' -f1 || shasum -a 256 ${quotedRemote} 2>/dev/null | cut -d' ' -f1 || true); printf '%s' "$h"`,
    ], 15_000, env)
  } catch {
    // No readable remote binary yet; deploy below.
  }

  if (remoteHash.toLowerCase() === localHash) {
    return { remotePath, hash: localHash, deployed: false }
  }

  if (options.deploy === false) {
    throw new Error(
      `Remote helper digest differs from the bundled binary and deployment is disabled. ` +
      `Install ${binaryName} at ${remotePath} on ${host}, or set deploy: true.`)
  }

  const bytes = readFileSync(localBinary)
  await new Promise((resolve, reject) => {
    const remoteCommand = `mkdir -p "$(dirname ${quotedRemote})" && cat > ${quotedRemote} && chmod 700 ${quotedRemote}`
    const spawnOptions = { stdio: ['pipe', 'ignore', 'pipe'] }
    if (env) spawnOptions.env = { ...process.env, ...env }
    const child = spawn('ssh', [...sshPrefix, host, remoteCommand], spawnOptions)
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`Failed to deploy helper to ${host} (exit ${code}): ${stderr.trim()}`))
    })
    child.stdin.end(bytes)
  })

  // Verify what we actually installed.
  const verify = await execFileAsync('ssh', [
    ...sshPrefix, host,
    `h=$(command -v sha256sum >/dev/null 2>&1 && sha256sum ${quotedRemote} 2>/dev/null | cut -d' ' -f1 || shasum -a 256 ${quotedRemote} 2>/dev/null | cut -d' ' -f1 || true); printf '%s' "$h"`,
  ], 15_000, env)
  if (verify.toLowerCase() !== localHash) {
    throw new Error(`Remote helper verification failed after deployment to ${host}`)
  }
  return { remotePath, hash: localHash, deployed: true }
}
