/**
 * dsh-bettbox-proxy — force DeepSeek Harness egress through Bettbox/Mihomo.
 *
 * Two modes:
 *  - embedded: run the Mihomo core (the core Bettbox is built on) inside
 *    the plugin, from the user's Clash subscription or exported config,
 *    in global mode on a loopback mixed port.
 *  - external: use an already-running Bettbox (default mixed port 7890).
 *
 * Either way the plugin, synchronously on mount and before any bootstrap
 * work, (1) installs a proxy-only undici dispatcher as the process
 * global, (2) publishes HTTP(S)_PROXY/ALL_PROXY/NO_PROXY +
 * NODE_USE_ENV_PROXY for child processes, and (3) installs a fail-closed
 * guard that refuses direct TCP/TLS/DNS/UDP to non-loopback destinations.
 * If the proxy is down, requests fail — they never fall back to direct.
 *
 * @module dsh-bettbox-proxy
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Agent, Pool, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher, fetch as undiciFetch } from 'undici'
import z from '@deepseek-ai/schemastery'
import { installGuard, isLoopbackHost, runWithBootstrap } from './guard.js'
import { buildRuntimeConfig, parseClashConfig } from './config-gen.js'
import {
  DEFAULT_CORE_VERSION,
  downloadCore,
  findCore,
  probePort,
  randomSecret,
  readIfExists,
  spawnCore,
  waitForPort,
} from './core.js'

export const name = 'dsh-bettbox-proxy'

export const Config = z.object({
  enabled: z.boolean().description('Set false to disable the plugin entirely (no proxy, no guard).'),
  mode: z.union(['auto', 'embedded', 'external']).description('auto: embedded when subscriptionUrl/configPath is set, otherwise external Bettbox.'),
  proxyUrl: z.string().description('External mode proxy URL. Default http://127.0.0.1:7890 (Bettbox mixed port).'),
  controllerUrl: z.string().description('External mode Mihomo controller URL, for status only. Default http://127.0.0.1:9090.'),
  subscriptionUrl: z.string().description('Embedded mode: Clash-format subscription URL. Contains node credentials — treat as a secret.'),
  configPath: z.string().description('Embedded mode: path to a Clash/Mihomo YAML config (e.g. exported from Bettbox).'),
  corePath: z.string().description('Embedded mode: path to a Mihomo binary. Default: data dir, then PATH, then download.'),
  coreVersion: z.string().description('Mihomo release to download when no core is found, e.g. v1.19.35.'),
  coreSha256: z.string().description('Optional sha256 of the downloaded core archive; verified before first run.'),
  mixedPort: z.number().description('Embedded mode loopback mixed port. Default 17890.'),
  controllerPort: z.number().description('Embedded mode loopback controller port. Default 19090.'),
  globalNode: z.string().description('Embedded mode: node to select in the GLOBAL group after start.'),
  forceGlobal: z.boolean().description('Embedded mode: global mode so subscription rules can never pick DIRECT. Default true.'),
  tun: z.boolean().description('Embedded mode: Mihomo TUN for system-wide capture. Needs admin/root; affects the whole machine. Default false.'),
  failClosed: z.boolean().description('Block direct TCP/TLS/DNS/UDP egress in the host process. Default true. Turning this off re-opens direct leaks.'),
  guardDns: z.boolean().description('Refuse local DNS resolution of external names. Default true.'),
  guardUdp: z.boolean().description('Refuse UDP to non-loopback destinations. Default true.'),
  allowPrivateDirect: z.boolean().description('Let LAN (RFC1918) destinations connect directly. Default false.'),
  allowBootstrapDirect: z.boolean().description('Allow one direct fetch to download the core / refresh the subscription when no proxy is up yet. Default false.'),
  persistLaunchEnv: z.boolean().description('Write the proxy variables into $DSH_HOME/.env so the next launch is proxied before plugins mount. Default false.'),
  dataDir: z.string().description('Plugin data directory. Default $DSH_HOME/bettbox-proxy.'),
  checkUrl: z.string().description('URL the check tool fetches through the proxy to report the egress IP.'),
})

const PROXY_ENV_NAMES = [
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]

function normalizeConfig(config = {}) {
  const embeddedWanted = config.mode === 'embedded'
    || (config.mode !== 'external' && (config.subscriptionUrl || config.configPath))
  return {
    enabled: config.enabled !== false,
    mode: embeddedWanted ? 'embedded' : 'external',
    proxyUrl: config.proxyUrl ?? 'http://127.0.0.1:7890',
    controllerUrl: config.controllerUrl ?? 'http://127.0.0.1:9090',
    subscriptionUrl: config.subscriptionUrl,
    configPath: config.configPath,
    corePath: config.corePath,
    coreVersion: config.coreVersion ?? DEFAULT_CORE_VERSION,
    coreSha256: config.coreSha256,
    mixedPort: config.mixedPort ?? 17890,
    controllerPort: config.controllerPort ?? 19090,
    globalNode: config.globalNode,
    forceGlobal: config.forceGlobal !== false,
    tun: config.tun === true,
    failClosed: config.failClosed !== false,
    guardDns: config.guardDns !== false,
    guardUdp: config.guardUdp !== false,
    allowPrivateDirect: config.allowPrivateDirect === true,
    allowBootstrapDirect: config.allowBootstrapDirect === true,
    persistLaunchEnv: config.persistLaunchEnv === true,
    dataDir: config.dataDir ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'bettbox-proxy'),
    checkUrl: config.checkUrl ?? 'https://api.ipify.org?format=json',
  }
}

function log(message) {
  process.stderr.write(`dsh-bettbox-proxy: ${message}\n`)
}

/** Dispatcher: loopback direct, everything else through the proxy. No fallback. */
function createProxyDispatcher(proxyUrl) {
  const proxyAgent = new ProxyAgent({ uri: proxyUrl })
  const agent = new Agent({
    factory(origin, options) {
      const url = new URL(origin.toString())
      if (isLoopbackHost(url.hostname)) return new Pool(origin, options)
      return proxyAgent
    },
  })
  return { agent, proxyAgent }
}

function publishProxyEnv(proxyUrl) {
  const previous = {}
  for (const envName of PROXY_ENV_NAMES) previous[envName] = process.env[envName]
  const noProxy = 'localhost,127.0.0.1,::1'
  for (const envName of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    process.env[envName] = proxyUrl
  }
  process.env.NO_PROXY = noProxy
  process.env.no_proxy = noProxy
  process.env.NODE_USE_ENV_PROXY = '1'
  return () => {
    for (const [envName, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[envName]
      else process.env[envName] = value
    }
  }
}

/**
 * Optionally persist the proxy variables into $DSH_HOME/.env (managed
 * block) so the launcher installs its proxy policy before any plugin
 * mounts on the next start — closing the mount-order race completely.
 */
function persistLaunchEnv(proxyUrl) {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const envPath = join(dshHome, '.env')
  const block = [
    '# >>> dsh-bettbox-proxy (managed; remove this block to undo)',
    `HTTP_PROXY=${proxyUrl}`,
    `HTTPS_PROXY=${proxyUrl}`,
    `ALL_PROXY=${proxyUrl}`,
    'NO_PROXY=localhost,127.0.0.1,::1',
    '# <<< dsh-bettbox-proxy',
  ].join('\n')
  let existing = readIfExists(envPath) ?? ''
  existing = existing.replace(/# >>> dsh-bettbox-proxy[\s\S]*?# <<< dsh-bettbox-proxy\n?/, '')
  mkdirSync(dshHome, { recursive: true })
  writeFileSync(envPath, `${existing.replace(/\n*$/, '\n')}${block}\n`)
  log(`wrote launch proxy variables to ${envPath} (takes effect next start)`)
}

/** Fields the settings UI may edit; saved to <dataDir>/ui-config.json. */
export const UI_CONFIG_FIELDS = [
  'mode', 'proxyUrl', 'subscriptionUrl', 'configPath', 'globalNode',
  'forceGlobal', 'failClosed', 'guardDns', 'guardUdp', 'allowPrivateDirect',
  'allowBootstrapDirect', 'persistLaunchEnv', 'tun', 'mixedPort', 'controllerPort',
]

/**
 * Merge UI-saved config over profile config. An empty subscriptionUrl in
 * the UI layer means "keep the existing one" (the UI never receives the
 * stored secret, so it cannot echo it back).
 */
export function mergeUiConfig(rawConfig = {}, uiConfig = {}) {
  const merged = { ...rawConfig }
  for (const field of UI_CONFIG_FIELDS) {
    if (uiConfig[field] === undefined) continue
    if (field === 'subscriptionUrl' && uiConfig[field] === '') continue
    merged[field] = uiConfig[field]
  }
  return merged
}

function safeHost(url) {
  try { return new URL(url).host } catch { return undefined }
}

function loadUiConfig(dataDir) {
  try {
    const text = readIfExists(join(dataDir, 'ui-config.json'))
    return text ? JSON.parse(text) : {}
  } catch (err) {
    log(`ignoring unreadable ui-config.json: ${err.message}`)
    return {}
  }
}

export function apply(ctx, rawConfig) {
  const preliminary = normalizeConfig(rawConfig)
  const uiConfig = loadUiConfig(preliminary.dataDir)
  const config = normalizeConfig(mergeUiConfig(rawConfig, uiConfig))
  if (!config.enabled) {
    log('disabled by config; no proxy and no guard installed')
    return
  }

  const proxyUrl = config.mode === 'embedded'
    ? `http://127.0.0.1:${config.mixedPort}`
    : config.proxyUrl
  const proxy = new URL(proxyUrl)

  const state = {
    mode: config.mode,
    proxyUrl,
    failClosed: config.failClosed,
    forceGlobal: config.mode === 'embedded' ? config.forceGlobal : undefined,
    tun: config.mode === 'embedded' ? config.tun : undefined,
    core: 'not-started',
    proxyReachable: false,
    controllerVersion: undefined,
    globalNode: undefined,
    lastError: undefined,
    startedAt: new Date().toISOString(),
  }

  // 1) Route + guard first, synchronously. Until the embedded core is up
  //    (or if Bettbox is not running) requests fail closed, not direct.
  const previousDispatcher = getGlobalDispatcher()
  const { agent, proxyAgent } = createProxyDispatcher(proxyUrl)
  setGlobalDispatcher(agent)
  const restoreEnv = publishProxyEnv(proxyUrl)
  const guard = config.failClosed
    ? installGuard({
      proxyHost: proxy.hostname,
      proxyPort: Number(proxy.port),
      allowPrivateDirect: config.allowPrivateDirect,
      guardDns: config.guardDns,
      guardUdp: config.guardUdp,
    })
    : undefined
  if (config.persistLaunchEnv) {
    try { persistLaunchEnv(proxyUrl) } catch (err) { log(`could not persist launch env: ${err.message}`) }
  }
  log(`${config.mode} mode, egress via ${proxyUrl}, fail-closed ${config.failClosed ? 'on' : 'OFF'}`)

  let coreChild
  let disposed = false

  const controllerBase = config.mode === 'embedded'
    ? `http://127.0.0.1:${config.controllerPort}`
    : config.controllerUrl
  let controllerSecret

  async function controller(path, init = {}) {
    const headers = { ...(init.headers ?? {}) }
    if (controllerSecret) headers.authorization = `Bearer ${controllerSecret}`
    return undiciFetch(`${controllerBase}${path}`, {
      ...init,
      headers,
      dispatcher: new Agent(),
      signal: AbortSignal.timeout(3000),
    })
  }

  async function refreshStatus() {
    state.proxyReachable = await probePort(proxy.hostname, Number(proxy.port))
    try {
      const res = await controller('/version')
      if (res.ok) {
        const body = await res.json()
        state.controllerVersion = body.version ?? body.meta ?? 'mihomo'
      }
    } catch { /* controller is best-effort status */ }
    if (config.mode === 'embedded' && state.proxyReachable) {
      try {
        const res = await controller('/proxies/GLOBAL')
        if (res.ok) state.globalNode = (await res.json()).now
      } catch { /* best effort */ }
    }
    return { ...state, blocked: guard ? { ...guard.stats } : undefined }
  }

  /** Fetch used only for bootstrap (core download / subscription). */
  async function bootstrapFetch(url, init = {}) {
    // Prefer an already-running Bettbox so even bootstrap stays proxied.
    const externalUp = await probePort('127.0.0.1', 7890, 800)
    if (externalUp && !(config.mode === 'external')) {
      return runWithBootstrap(() => undiciFetch(url, {
        ...init,
        dispatcher: new ProxyAgent({ uri: 'http://127.0.0.1:7890' }),
        signal: AbortSignal.timeout(120000),
      }))
    }
    if (!config.allowBootstrapDirect) {
      throw new Error(
        'bootstrap fetch refused: no proxy is up yet and allowBootstrapDirect is false. ' +
        'Start Bettbox first, pre-place the core/config, or set allowBootstrapDirect: true once.',
      )
    }
    log(`bootstrap fetch going direct (allowBootstrapDirect): ${new URL(url).host}`)
    return runWithBootstrap(() => undiciFetch(url, {
      ...init,
      dispatcher: new Agent(),
      signal: AbortSignal.timeout(120000),
    }))
  }

  async function startEmbedded() {
    mkdirSync(config.dataDir, { recursive: true })
    let configText
    if (config.configPath) {
      configText = readFileSync(config.configPath, 'utf8')
    } else if (config.subscriptionUrl) {
      const cachePath = join(config.dataDir, 'subscription.yaml')
      try {
        const res = await bootstrapFetch(config.subscriptionUrl, {
          headers: { 'user-agent': 'clash.meta' },
        })
        if (!res.ok) throw new Error(`subscription fetch HTTP ${res.status}`)
        configText = await res.text()
        parseClashConfig(configText) // validate before caching
        writeFileSync(cachePath, configText, { mode: 0o600 })
        try { chmodSync(cachePath, 0o600) } catch { /* windows */ }
      } catch (err) {
        const cached = readIfExists(cachePath)
        if (!cached) throw err
        log(`subscription refresh failed (${err.message}); using cached copy`)
        configText = cached
      }
    } else {
      throw new Error('embedded mode needs subscriptionUrl or configPath')
    }

    const userDoc = parseClashConfig(configText)
    controllerSecret = randomSecret()
    const runtimeYaml = buildRuntimeConfig(userDoc, {
      mixedPort: config.mixedPort,
      controllerPort: config.controllerPort,
      secret: controllerSecret,
      forceGlobal: config.forceGlobal,
      tun: config.tun,
    })
    const runtimePath = join(config.dataDir, 'runtime.yaml')
    writeFileSync(runtimePath, runtimeYaml, { mode: 0o600 })
    try { chmodSync(runtimePath, 0o600) } catch { /* windows */ }

    let corePath = findCore({ corePath: config.corePath, dataDir: config.dataDir })
    if (!corePath) {
      state.core = 'downloading'
      corePath = await downloadCore({
        dataDir: config.dataDir,
        version: config.coreVersion,
        sha256: config.coreSha256,
        fetchImpl: (url) => bootstrapFetch(url),
      })
      log(`downloaded Mihomo core ${config.coreVersion} to ${corePath}`)
    }
    state.core = corePath

    coreChild = spawnCore({
      corePath,
      dataDir: config.dataDir,
      configPath: runtimePath,
      onLog: (line) => { if (/error|fatal/i.test(line)) log(`core: ${line}`) },
    })
    coreChild.once('exit', (code) => {
      if (!disposed) {
        state.lastError = `mihomo core exited with code ${code}`
        log(`${state.lastError} — egress stays fail-closed, nothing falls back to direct`)
      }
    })

    const up = await waitForPort(config.mixedPort, 20000)
    if (!up) throw new Error(`mihomo core did not open mixed port ${config.mixedPort} in time`)
    if (config.globalNode) {
      const res = await controller('/proxies/GLOBAL', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: config.globalNode }),
      })
      if (!res.ok) log(`could not select GLOBAL node "${config.globalNode}": HTTP ${res.status}`)
    }
    log(`embedded Mihomo up on ${proxyUrl}${config.forceGlobal ? ' (global mode)' : ''}${config.tun ? ' + TUN' : ''}`)
  }

  if (config.mode === 'embedded') {
    state.core = 'starting'
    startEmbedded()
      .then(() => refreshStatus())
      .catch((err) => {
        state.core = 'failed'
        state.lastError = err.message
        log(`embedded core failed: ${err.message} — egress stays fail-closed`)
      })
  }

  const timer = setInterval(() => { void refreshStatus() }, 5000)
  timer.unref()
  void refreshStatus()

  // HTTP routes for the settings UI. They sit behind the DSH web
  // server's own auth fence; POSTs additionally require a custom header
  // so a cross-site form cannot drive them (CSRF).
  ctx.inject?.(['webServer'], (hostCtx) => {
    const json = (response, status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    const readBody = (request) => new Promise((resolve, reject) => {
      const chunks = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
        catch (err) { reject(err) }
      })
      request.on('error', reject)
    })
    const guardPost = (request, response) => {
      if (request.method === 'POST' && request.headers['x-dsh-bettbox-proxy'] !== '1') {
        json(response, 403, { error: 'missing x-dsh-bettbox-proxy header' })
        return false
      }
      return true
    }
    const routes = [
      ['/dsh-bettbox-proxy/status', async (_request, response) => {
        json(response, 200, await refreshStatus())
      }],
      ['/dsh-bettbox-proxy/check', async (request, response) => {
        if (!guardPost(request, response)) return
        try {
          const res = await fetch(config.checkUrl, { signal: AbortSignal.timeout(15000) })
          const body = (await res.text()).slice(0, 500)
          json(response, res.ok ? 200 : 502, { ok: res.ok, status: res.status, proxyUrl, body })
        } catch (err) {
          json(response, 502, { ok: false, proxyUrl, error: err.message })
        }
      }],
      ['/dsh-bettbox-proxy/nodes', async (_request, response) => {
        try {
          const res = await controller('/proxies/GLOBAL')
          if (!res.ok) throw new Error(`controller HTTP ${res.status}`)
          const body = await res.json()
          json(response, 200, { now: body.now, all: body.all ?? [] })
        } catch (err) {
          json(response, 502, { error: `node list unavailable: ${err.message}` })
        }
      }],
      ['/dsh-bettbox-proxy/node', async (request, response) => {
        if (!guardPost(request, response)) return
        try {
          const { name } = await readBody(request)
          if (typeof name !== 'string' || name === '') throw new Error('name required')
          const res = await controller('/proxies/GLOBAL', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
          })
          if (!res.ok) throw new Error(`controller HTTP ${res.status}`)
          state.globalNode = name
          json(response, 200, { ok: true, now: name })
        } catch (err) {
          json(response, 502, { error: err.message })
        }
      }],
      ['/dsh-bettbox-proxy/config', async (request, response) => {
        if (request.method === 'POST') {
          if (!guardPost(request, response)) return
          try {
            const body = await readBody(request)
            const saved = {}
            for (const field of UI_CONFIG_FIELDS) {
              if (body[field] !== undefined) saved[field] = body[field]
            }
            // Keep the stored subscription when the UI sends it blank.
            const existing = loadUiConfig(config.dataDir)
            if (!saved.subscriptionUrl && existing.subscriptionUrl) {
              saved.subscriptionUrl = existing.subscriptionUrl
            }
            mkdirSync(config.dataDir, { recursive: true })
            const target = join(config.dataDir, 'ui-config.json')
            writeFileSync(target, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 })
            try { chmodSync(target, 0o600) } catch { /* windows */ }
            json(response, 200, { ok: true, restartRequired: true })
          } catch (err) {
            json(response, 400, { error: err.message })
          }
          return
        }
        const { subscriptionUrl, ...rest } = config
        json(response, 200, {
          ...rest,
          hasSubscriptionUrl: Boolean(subscriptionUrl),
          subscriptionHost: subscriptionUrl ? safeHost(subscriptionUrl) : undefined,
        })
      }],
    ]
    for (const [path, handler] of routes) {
      hostCtx.effect(() => hostCtx.webServer.register({ kind: 'exact', path, handler }),
        `dsh-bettbox-proxy: ${path}`)
    }
  })

  // Agent tools: status + egress check. Read-only on purpose — node
  // switching stays a user/config decision, not a model decision.
  ctx.inject?.(['tools'], async (hostCtx) => {
    try {
      const { defineTool } = await import('@deepseek-ai/dsh-tools')
      hostCtx.tools.register(defineTool({
        name: 'bettbox_proxy_status',
        description: 'Report the Bettbox/Mihomo egress proxy status: mode, proxy URL, reachability, core state, current GLOBAL node, and how many direct connection/DNS/UDP attempts the fail-closed guard has blocked.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute() {
          return JSON.stringify(await refreshStatus(), null, 2)
        },
      }))
      hostCtx.tools.register(defineTool({
        name: 'bettbox_proxy_check',
        description: 'Fetch the configured check URL through the proxy and report the egress IP as seen by the outside. Fails if the proxy is down; never falls back to a direct connection.',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(_args, exec) {
          const res = await fetch(config.checkUrl, { signal: exec?.signal })
          if (!res.ok) throw new Error(`check URL HTTP ${res.status}`)
          return `egress check via ${proxyUrl}: ${(await res.text()).slice(0, 500)}`
        },
      }))
    } catch (err) {
      log(`agent tools not registered: ${err.message}`)
    }
  })

  ctx.effect(() => async () => {
    disposed = true
    clearInterval(timer)
    guard?.restore()
    restoreEnv()
    setGlobalDispatcher(previousDispatcher)
    await agent.close().catch(() => {})
    await proxyAgent.close().catch(() => {})
    if (coreChild && !coreChild.killed) coreChild.kill()
  }, 'dsh-bettbox-proxy: egress')

  // Exposed for tests and for other plugins that want the status.
  return { status: refreshStatus, config, state }
}
