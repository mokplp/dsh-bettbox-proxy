/**
 * Turn a user's Bettbox/Clash subscription or exported config into the
 * runtime config the embedded Mihomo core actually runs.
 *
 * The user's nodes, groups and providers are kept as-is. Everything that
 * decides where traffic can leave is overridden: a loopback-only mixed
 * port, no LAN listener, a loopback external-controller with a random
 * secret, and (by default) global mode so no rule in the subscription
 * can send a destination DIRECT.
 */

import yaml from 'js-yaml'

/**
 * Accept a Clash YAML document, or a base64 blob wrapping one (some
 * panels serve that). Anything else (vmess:// link lists, sing-box JSON)
 * is rejected with a message that says what to supply instead.
 */
export function parseClashConfig(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('dsh-bettbox-proxy: empty subscription/config content')
  }
  let doc = tryLoad(text)
  if (!isClashDoc(doc)) {
    const decoded = tryBase64(text.trim())
    if (decoded) doc = tryLoad(decoded)
  }
  if (!isClashDoc(doc)) {
    throw new Error(
      'dsh-bettbox-proxy: content is not a Clash/Mihomo YAML config (no proxies or proxy-providers). ' +
      'Use a Clash-format subscription URL, or export the profile from Bettbox as YAML and set configPath. ' +
      'Raw vmess/vless link lists and sing-box JSON are not supported.',
    )
  }
  return doc
}

function tryLoad(text) {
  try {
    return yaml.load(text)
  } catch {
    return undefined
  }
}

function tryBase64(text) {
  if (!/^[A-Za-z0-9+/=\s_-]+$/.test(text) || text.length < 40) return undefined
  try {
    const decoded = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return decoded.includes('proxies') ? decoded : undefined
  } catch {
    return undefined
  }
}

function isClashDoc(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return false
  const hasProxies = Array.isArray(doc.proxies) && doc.proxies.length > 0
  const hasProviders = doc['proxy-providers'] !== null
    && typeof doc['proxy-providers'] === 'object'
    && Object.keys(doc['proxy-providers']).length > 0
  return hasProxies || hasProviders
}

/**
 * Build the runtime YAML.
 * @param {object} userDoc parsed user config (not mutated)
 * @param {object} opts
 * @param {number} opts.mixedPort loopback mixed (HTTP+SOCKS) port
 * @param {number} opts.controllerPort loopback external-controller port
 * @param {string} opts.secret external-controller secret
 * @param {boolean} [opts.forceGlobal] global mode: everything via GLOBAL group
 * @param {boolean} [opts.tun] enable Mihomo TUN (needs admin/root)
 * @returns {string} YAML text
 */
export function buildRuntimeConfig(userDoc, opts) {
  const doc = structuredClone(userDoc)

  doc['mixed-port'] = opts.mixedPort
  doc.port = 0
  doc['socks-port'] = 0
  doc['redir-port'] = 0
  doc['tproxy-port'] = 0
  doc['allow-lan'] = false
  doc['bind-address'] = '127.0.0.1'
  doc['external-controller'] = `127.0.0.1:${opts.controllerPort}`
  doc.secret = opts.secret
  doc['log-level'] = doc['log-level'] ?? 'warning'
  doc.ipv6 = doc.ipv6 ?? true
  // The core must not phone home for geodata/UI on a direct route.
  delete doc['external-ui']
  delete doc['external-ui-url']

  if (opts.forceGlobal !== false) {
    // Global mode ignores rules entirely: every destination goes to the
    // GLOBAL group, so a subscription rule can never pick DIRECT.
    doc.mode = 'global'
  } else if (doc.mode === undefined) {
    doc.mode = 'rule'
  }

  // DNS: fake-ip so hostnames are resolved by the proxy side, and the
  // core's own resolver traffic is kept minimal and encrypted where the
  // user did not already configure something.
  const dns = (doc.dns !== null && typeof doc.dns === 'object' && !Array.isArray(doc.dns)) ? doc.dns : {}
  dns.enable = true
  dns['enhanced-mode'] = 'fake-ip'
  dns['fake-ip-range'] = dns['fake-ip-range'] ?? '198.18.0.1/16'
  dns['respect-rules'] = false
  dns.nameserver = dns.nameserver ?? ['https://dns.google/dns-query', 'https://cloudflare-dns.com/dns-query']
  dns['proxy-server-nameserver'] = dns['proxy-server-nameserver'] ?? dns.nameserver
  dns['default-nameserver'] = dns['default-nameserver'] ?? ['223.5.5.5', '119.29.29.29']
  doc.dns = dns

  if (opts.tun) {
    doc.tun = {
      enable: true,
      stack: 'mixed',
      'auto-route': true,
      'auto-detect-interface': true,
      'dns-hijack': ['any:53'],
    }
  } else if (doc.tun !== null && typeof doc.tun === 'object') {
    // A subscription must not silently turn on a system-wide TUN.
    doc.tun = { ...doc.tun, enable: false }
  }

  return yaml.dump(doc, { lineWidth: 120, noRefs: true })
}

/** Names of the selectable groups in a parsed config, GLOBAL first. */
export function groupNames(userDoc) {
  const names = ['GLOBAL']
  if (Array.isArray(userDoc?.['proxy-groups'])) {
    for (const group of userDoc['proxy-groups']) {
      if (group && typeof group.name === 'string') names.push(group.name)
    }
  }
  return names
}
