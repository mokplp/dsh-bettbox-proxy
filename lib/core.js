/**
 * Mihomo core acquisition and lifecycle.
 *
 * Bettbox is a Flutter GUI around the Mihomo core; its bundled
 * BettboxCore executable speaks a private IPC protocol to the GUI and
 * cannot be started as a standalone proxy. The embedded mode therefore
 * runs the upstream Mihomo binary (the same core Bettbox is built on),
 * either one the user points at, one already on PATH, or one downloaded
 * from the official MetaCubeX/mihomo GitHub releases into the plugin's
 * data directory. The binary is never bundled in the npm tarball.
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import net from 'node:net'
import zlib from 'node:zlib'

export const DEFAULT_CORE_VERSION = 'v1.19.35'

/** Release asset name for this platform, or undefined if unsupported. */
export function coreAssetName(platform = process.platform, arch = process.arch, version = DEFAULT_CORE_VERSION) {
  const table = {
    'win32-x64': `mihomo-windows-amd64-compatible-${version}.zip`,
    'win32-arm64': `mihomo-windows-arm64-${version}.zip`,
    'darwin-x64': `mihomo-darwin-amd64-compatible-${version}.gz`,
    'darwin-arm64': `mihomo-darwin-arm64-${version}.gz`,
    'linux-x64': `mihomo-linux-amd64-compatible-${version}.gz`,
    'linux-arm64': `mihomo-linux-arm64-${version}.gz`,
  }
  return table[`${platform}-${arch}`]
}

export function coreBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'mihomo.exe' : 'mihomo'
}

/**
 * Find an existing core: explicit path, env override, the plugin data
 * directory (a previous download), then PATH. Bettbox's own BettboxCore
 * is deliberately not a candidate (private IPC, see header).
 */
export function findCore({ corePath, dataDir } = {}) {
  const candidates = []
  if (corePath) candidates.push(corePath)
  if (process.env.DSH_BETTBBOX_CORE) candidates.push(process.env.DSH_BETTBBOX_CORE)
  if (process.env.MIHOMO_PATH) candidates.push(process.env.MIHOMO_PATH)
  if (dataDir) candidates.push(join(dataDir, 'core', coreBinaryName()))
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  const names = process.platform === 'win32' ? ['mihomo.exe', 'clash-meta.exe'] : ['mihomo', 'clash-meta']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Download the pinned core release into `<dataDir>/core/`.
 * `fetchImpl(url)` must return a Response; the caller decides whether
 * that fetch is direct (explicit bootstrap) or via an existing proxy.
 */
export async function downloadCore({ dataDir, version = DEFAULT_CORE_VERSION, sha256, fetchImpl }) {
  const asset = coreAssetName(process.platform, process.arch, version)
  if (!asset) {
    throw new Error(`dsh-bettbox-proxy: no Mihomo release asset for ${process.platform}-${process.arch}; set corePath to a Mihomo binary`)
  }
  const url = `https://github.com/MetaCubeX/mihomo/releases/download/${version}/${asset}`
  const response = await fetchImpl(url)
  if (!response.ok) {
    throw new Error(`dsh-bettbox-proxy: core download failed: HTTP ${response.status} for ${asset}`)
  }
  const archive = Buffer.from(await response.arrayBuffer())
  if (sha256) {
    const actual = createHash('sha256').update(archive).digest('hex')
    if (actual.toLowerCase() !== String(sha256).toLowerCase()) {
      throw new Error(`dsh-bettbox-proxy: core archive sha256 mismatch (got ${actual}); refusing to run it`)
    }
  }
  const binary = asset.endsWith('.zip')
    ? extractZipEntry(archive, (name) => name.toLowerCase().endsWith('.exe'))
    : zlib.gunzipSync(archive)
  if (!binary || binary.length < 1024 * 1024) {
    throw new Error('dsh-bettbox-proxy: downloaded core archive did not contain a plausible binary')
  }
  const coreDir = join(dataDir, 'core')
  mkdirSync(coreDir, { recursive: true })
  const target = join(coreDir, coreBinaryName())
  writeFileSync(target, binary)
  if (process.platform !== 'win32') chmodSync(target, 0o755)
  writeFileSync(join(coreDir, 'VERSION'), `${version}\n${asset}\n`)
  return target
}

/** Minimal zip reader: first entry matching `pick`, store/deflate only. */
export function extractZipEntry(buffer, pick) {
  // End of central directory record: scan backwards for its signature.
  let eocd = -1
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 22 - 65536; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('dsh-bettbox-proxy: not a zip archive')
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    if (pick(name)) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26)
      const localExtraLength = buffer.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLength + localExtraLength
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
      if (method === 0) return Buffer.from(compressed)
      if (method === 8) return zlib.inflateRawSync(compressed)
      throw new Error(`dsh-bettbox-proxy: unsupported zip compression method ${method}`)
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  return undefined
}

/** Start the core against a runtime config file. Returns the child. */
export function spawnCore({ corePath, dataDir, configPath, onLog }) {
  // Strip proxy variables: the plugin published its own proxy into
  // process.env for DSH children, and the core must never dial its
  // nodes through itself.
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(name) || name === 'NODE_USE_ENV_PROXY') delete env[name]
  }
  const child = spawn(corePath, ['-d', dataDir, '-f', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  })
  const forward = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) onLog?.(line.trim())
    }
  }
  child.stdout?.on('data', forward)
  child.stderr?.on('data', forward)
  return child
}

/** Resolve true once something accepts TCP on 127.0.0.1:port. */
export function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() >= deadline) resolve(false)
        else setTimeout(attempt, 250)
      })
    }
    attempt()
  })
}

/** One TCP probe; resolves true if the port accepts. */
export function probePort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok) => { socket.destroy(); resolve(ok) }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export function randomSecret() {
  return randomBytes(24).toString('hex')
}

/** Read a file if present, else undefined. */
export function readIfExists(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}
