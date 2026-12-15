/**
 * Fail-closed egress guard for the DSH host process.
 *
 * Installing a proxy dispatcher only routes code that cooperates (fetch).
 * Anything else in the process — node:http, a WebSocket client, telemetry,
 * another plugin opening a raw socket — would still connect directly and
 * leak the real egress IP. This guard patches the process's socket, DNS
 * and UDP entry points so a non-loopback destination that is not the proxy
 * itself is refused instead of dialled.
 *
 * Loopback stays direct on purpose: the DSH web UI, local MCP servers and
 * the proxy's own mixed port live there, and loopback traffic never leaves
 * the machine.
 *
 * What this cannot see: child processes (they only inherit the proxy
 * environment variables), native addons that call connect(2) themselves,
 * and sockets opened before the plugin mounted. See README "边界".
 */

import net from 'node:net'
import tls from 'node:tls'
import dns from 'node:dns'
import dgram from 'node:dgram'
import { AsyncLocalStorage } from 'node:async_hooks'

const bootstrapContext = new AsyncLocalStorage()

/**
 * Run `fn` with the guard lifted for its async context. Used only for the
 * plugin's own bootstrap fetches (core download, subscription refresh),
 * which by definition happen before a proxy route exists — and only when
 * the user explicitly allowed a direct bootstrap.
 */
export function runWithBootstrap(fn) {
  return bootstrapContext.run(true, fn)
}

function inBootstrap() {
  return bootstrapContext.getStore() === true
}

/** True for hostnames/IPs that never leave this machine. */
export function isLoopbackHost(host) {
  if (host === undefined || host === null || host === '') return true
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0.0.0.0' || h === '::') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  return false
}

/** True for RFC1918 / link-local IPv4 literals. */
export function isPrivateHost(host) {
  const h = String(host ?? '').replace(/^\[|\]$/g, '')
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    return false
  }
  const lower = h.toLowerCase()
  return lower.startsWith('fe80:') || lower.startsWith('fc') && lower.includes(':') || lower.startsWith('fd') && lower.includes(':')
}

function blockedError(what, host, port) {
  const err = new Error(
    `dsh-bettbox-proxy: blocked direct ${what} to ${host}${port ? `:${port}` : ''} — ` +
    'all egress must go through the Bettbox/Mihomo proxy (fail-closed). ' +
    'If this destination is a LAN service you trust, set allowPrivateDirect: true.',
  )
  err.code = 'DSH_BETTBLOCKED'
  return err
}

/**
 * Install the guard.
 * @param {object} opts
 * @param {string} opts.proxyHost host of the proxy endpoint itself (allowed)
 * @param {number} opts.proxyPort port of the proxy endpoint itself (allowed)
 * @param {boolean} [opts.allowPrivateDirect] let LAN destinations connect directly
 * @param {boolean} [opts.guardDns] refuse local resolution of external names
 * @param {boolean} [opts.guardUdp] refuse UDP to non-loopback destinations
 * @returns {{restore: () => void, stats: {blockedTcp: number, blockedDns: number, blockedUdp: number}}}
 */
export function installGuard(opts) {
  const stats = { blockedTcp: 0, blockedDns: 0, blockedUdp: 0 }
  const restores = []

  const allowed = (host, port) => {
    if (inBootstrap()) return true
    if (isLoopbackHost(host)) return true
    if (String(host).toLowerCase() === String(opts.proxyHost).toLowerCase()
      && Number(port) === Number(opts.proxyPort)) return true
    if (opts.allowPrivateDirect && isPrivateHost(host)) return true
    return false
  }
  const allowedName = (host) => {
    if (inBootstrap()) return true
    if (isLoopbackHost(host)) return true
    if (String(host).toLowerCase() === String(opts.proxyHost).toLowerCase()) return true
    if (opts.allowPrivateDirect && isPrivateHost(host)) return true
    return false
  }

  // --- TCP: net.Socket.prototype.connect covers net.connect, http/https
  // agents, ws, undici's direct Pool, and anything built on them. The
  // proxy tunnel itself connects to the (loopback) proxy, so it passes.
  const origConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function patchedConnect(...args) {
    let host
    let port
    let path
    // net.connect() normalizes to an array: socket.connect([options, cb]).
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (first !== null && typeof first === 'object') {
      host = first.host
      port = first.port
      path = first.path
    } else {
      port = first
      if (typeof args[1] === 'string') host = args[1]
    }
    if (path !== undefined || allowed(host, port)) {
      return origConnect.apply(this, args)
    }
    stats.blockedTcp += 1
    const err = blockedError('TCP connection', host, port)
    // Destroy on the next tick so the caller can attach its error handler.
    process.nextTick(() => this.destroy(err))
    return this
  }
  restores.push(() => { net.Socket.prototype.connect = origConnect })

  // --- TLS: tls.connect normally rides on net, but patch it too so a
  // caller passing a pre-connected socket factory cannot slip past.
  const origTlsConnect = tls.connect
  tls.connect = function patchedTlsConnect(...args) {
    const first = args[0]
    let host
    let port
    if (first !== null && typeof first === 'object') {
      host = first.host ?? first.servername
      port = first.port
      if (first.socket !== undefined) return origTlsConnect.apply(this, args)
    } else {
      port = first
      if (typeof args[1] === 'string') host = args[1]
    }
    if (allowed(host, port)) return origTlsConnect.apply(this, args)
    stats.blockedTcp += 1
    const socket = new tls.TLSSocket(new net.Socket())
    const err = blockedError('TLS connection', host, port)
    process.nextTick(() => socket.destroy(err))
    return socket
  }
  restores.push(() => { tls.connect = origTlsConnect })

  // --- DNS: resolving an external name locally leaks it to the local
  // resolver even if the connection later goes through the proxy. Proxied
  // requests hand the hostname to the proxy, so nothing legitimate in
  // this process needs local resolution of external names.
  if (opts.guardDns !== false) {
    const origLookup = dns.lookup
    dns.lookup = function patchedLookup(hostname, ...rest) {
      const callback = rest[rest.length - 1]
      if (allowedName(hostname) || net.isIP(String(hostname))) {
        return origLookup.call(this, hostname, ...rest)
      }
      stats.blockedDns += 1
      const err = blockedError('DNS lookup', hostname)
      err.code = 'ENOTFOUND'
      err.hostname = hostname
      if (typeof callback === 'function') process.nextTick(() => callback(err))
      return undefined
    }
    restores.push(() => { dns.lookup = origLookup })

    if (dns.promises?.lookup) {
      const origPromisesLookup = dns.promises.lookup
      dns.promises.lookup = async function patchedPromisesLookup(hostname, options) {
        if (allowedName(hostname) || net.isIP(String(hostname))) {
          return origPromisesLookup.call(this, hostname, options)
        }
        stats.blockedDns += 1
        const err = blockedError('DNS lookup', hostname)
        err.code = 'ENOTFOUND'
        err.hostname = hostname
        throw err
      }
      restores.push(() => { dns.promises.lookup = origPromisesLookup })
    }

    for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveTxt', 'resolveMx', 'resolveSrv', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveNaptr', 'resolveCaa', 'reverse']) {
      const orig = dns[method]
      if (typeof orig !== 'function') continue
      dns[method] = function patchedResolve(hostname, ...rest) {
        const callback = rest[rest.length - 1]
        if (allowedName(hostname)) return orig.call(this, hostname, ...rest)
        stats.blockedDns += 1
        const err = blockedError(`DNS ${method}`, hostname)
        err.code = 'ENOTFOUND'
        err.hostname = hostname
        if (typeof callback === 'function') process.nextTick(() => callback(err))
        return undefined
      }
      restores.push(() => { dns[method] = orig })
    }
  }

  // --- UDP: no HTTP proxy carries it, so the only fail-closed answer is
  // to refuse non-loopback UDP (QUIC, raw DNS, STUN, …) outright.
  if (opts.guardUdp !== false) {
    const origSend = dgram.Socket.prototype.send
    dgram.Socket.prototype.send = function patchedSend(...args) {
      // send(msg[, offset, length], port[, address][, callback])
      // send(msg[, offset, length][, callback])  — connected socket
      let address
      let port
      for (const arg of args) {
        if (typeof arg === 'string') address = arg
        else if (typeof arg === 'number') port = arg
      }
      const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined
      // A connected socket stores its peer; send() without address uses it.
      if (address === undefined) {
        try { address = this.remoteAddress?.().address } catch { address = undefined }
      }
      if (address === undefined || allowed(address, port)) {
        return origSend.apply(this, args)
      }
      stats.blockedUdp += 1
      const err = blockedError('UDP datagram', address, port)
      if (callback) process.nextTick(() => callback(err))
      else process.nextTick(() => this.emit('error', err))
      return undefined
    }
    restores.push(() => { dgram.Socket.prototype.send = origSend })

    const origUdpConnect = dgram.Socket.prototype.connect
    dgram.Socket.prototype.connect = function patchedUdpConnect(port, address, callback) {
      if (address === undefined || allowed(address, port)) {
        return origUdpConnect.call(this, port, address, callback)
      }
      stats.blockedUdp += 1
      const err = blockedError('UDP connect', address, port)
      if (typeof callback === 'function') process.nextTick(() => callback(err))
      else if (typeof address === 'function') process.nextTick(() => address(err))
      else process.nextTick(() => this.emit('error', err))
      return undefined
    }
    restores.push(() => { dgram.Socket.prototype.connect = origUdpConnect })
  }

  let restored = false
  return {
    stats,
    restore() {
      if (restored) return
      restored = true
      for (const restore of restores.reverse()) restore()
    },
  }
}
