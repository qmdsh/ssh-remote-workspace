/**
 * OpenSSH authentication for one SSH connection record.
 *
 * Mirrors the authentication model of DSH's own SSH workspace settings:
 * - `default`    — ssh config / ssh-agent (BatchMode=yes)
 * - `privateKey` — identity file path or inline private key content
 *                  (content is written to `$DSH_HOME/ssh-keys/key-<hash>.pem` 0600)
 * - `password`   — OpenSSH SSH_ASKPASS helper (`SSH_ASKPASS_REQUIRE=force` +
 *                  `DSH_SSH_PASSWORD` in the ssh child environment only)
 *
 * Host keys use `StrictHostKeyChecking=accept-new` (trust on first use, refuse
 * changed keys) so a freshly typed IP:port can connect without a manual
 * `ssh-keyscan`; known_hosts stays the source of truth afterwards.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { dshHome } from './store.js'

export const AUTH_TYPES = ['default', 'password', 'privateKey']

/** Expand a leading `~/` to the local home directory. */
export function expandHome(value) {
  const raw = String(value ?? '').trim()
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2))
  return raw
}

let cachedAskpassPath

/** Write (once) the SSH_ASKPASS helper script that prints `$DSH_SSH_PASSWORD`. */
export function ensureAskpassHelper() {
  if (cachedAskpassPath !== undefined) return cachedAskpassPath
  const isWindows = process.platform === 'win32'
  const scriptPath = path.join(os.tmpdir(), isWindows ? 'dsh-ssh-askpass.cmd' : 'dsh-ssh-askpass.sh')
  try {
    if (isWindows) {
      writeFileSync(scriptPath, '@echo off\r\nset /p =%DSH_SSH_PASSWORD%<nul\r\n')
    } else {
      writeFileSync(scriptPath, '#!/bin/sh\nprintf "%s" "$DSH_SSH_PASSWORD"\n', { mode: 0o700 })
      chmodSync(scriptPath, 0o700)
    }
  } catch {
    // Let ssh surface the failure if the script cannot be written.
  }
  cachedAskpassPath = scriptPath
  return scriptPath
}

/**
 * Materialize inline private key content into a 0600 file under
 * `$DSH_HOME/ssh-keys/key-<sha256 prefix>.pem` and return its path.
 */
export function materializePrivateKey(content, options = {}) {
  const raw = String(content ?? '').trim()
  if (!raw) throw new Error('私钥认证需要填写私钥内容')
  const dir = options.dir || path.join(options.dshHome || dshHome(), 'ssh-keys')
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16)
  const file = path.join(dir, `key-${hash}.pem`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
  writeFileSync(file, raw.endsWith('\n') ? raw : `${raw}\n`, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch {}
  return file
}

/** Effective auth type for a record (handles records written by v0.3.x). */
export function resolveAuthType(record) {
  if (AUTH_TYPES.includes(record?.authType)) return record.authType
  if (record?.password) return 'password'
  if (record?.privateKeyContent || record?.identityFile) return 'privateKey'
  return 'default'
}

/**
 * Build destination, OpenSSH options and environment overrides for one record.
 * @param {object} record normalized connection record
 * @param {{ dshHome?: string, dir?: string }} [options]
 * @returns {{ destination: string, sshArgs: string[], env: Record<string, string> | undefined, authType: string }}
 */
export function buildSshInvocation(record, options = {}) {
  const rawHost = String(record?.host ?? '').trim()
  if (!rawHost) throw new Error('SSH 主机不能为空')
  const user = String(record?.user ?? '').trim()
  const destination = user && !rawHost.includes('@') ? `${user}@${rawHost}` : rawHost
  const authType = resolveAuthType(record)
  const extra = Array.isArray(record?.sshArgs)
    ? record.sshArgs.filter(a => typeof a === 'string' && a.length > 0)
    : []
  const hasFlag = (flag) => extra.includes(flag)
  const sshArgs = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15']
  let env
  if (Number.isInteger(record?.port) && record.port > 0 && !hasFlag('-p')) {
    sshArgs.push('-p', String(record.port))
  }
  if (authType === 'password') {
    const password = String(record.password ?? '')
    if (!password) throw new Error('SSH 密码认证需要填写密码')
    sshArgs.push(
      '-o', 'BatchMode=no',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1',
    )
    env = {
      SSH_ASKPASS: ensureAskpassHelper(),
      SSH_ASKPASS_REQUIRE: 'force',
      DSH_SSH_PASSWORD: password,
      DISPLAY: process.env.DISPLAY || 'dsh:0',
    }
  } else {
    sshArgs.push('-o', 'BatchMode=yes')
    if (authType === 'privateKey') {
      const useContent = record.privateKeyMode === 'content'
        || (!record.identityFile && !!record.privateKeyContent)
      const keyPath = useContent
        ? materializePrivateKey(record.privateKeyContent, options)
        : expandHome(record.identityFile)
      if (!keyPath) throw new Error('私钥认证需要填写私钥文件路径')
      if (!hasFlag('-i')) sshArgs.push('-i', keyPath, '-o', 'IdentitiesOnly=yes')
    } else if (record.identityFile && !hasFlag('-i')) {
      sshArgs.push('-i', expandHome(record.identityFile))
    }
  }
  sshArgs.push(...extra)
  return { destination, sshArgs, env, authType }
}
