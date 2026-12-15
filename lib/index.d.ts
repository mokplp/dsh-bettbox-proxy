export const name: 'dsh-bettbox-proxy'

export interface BettboxProxyConfig {
  enabled?: boolean
  mode?: 'auto' | 'embedded' | 'external'
  proxyUrl?: string
  controllerUrl?: string
  subscriptionUrl?: string
  configPath?: string
  corePath?: string
  coreVersion?: string
  coreSha256?: string
  mixedPort?: number
  controllerPort?: number
  globalNode?: string
  forceGlobal?: boolean
  tun?: boolean
  failClosed?: boolean
  guardDns?: boolean
  guardUdp?: boolean
  allowPrivateDirect?: boolean
  allowBootstrapDirect?: boolean
  persistLaunchEnv?: boolean
  dataDir?: string
  checkUrl?: string
}

export const Config: unknown

export interface BettboxProxyStatus {
  mode: 'embedded' | 'external'
  proxyUrl: string
  failClosed: boolean
  forceGlobal?: boolean
  tun?: boolean
  core: string
  proxyReachable: boolean
  controllerVersion?: string
  globalNode?: string
  lastError?: string
  startedAt: string
  blocked?: { blockedTcp: number; blockedDns: number; blockedUdp: number }
}

export function apply(
  ctx: unknown,
  config?: BettboxProxyConfig,
): { status: () => Promise<BettboxProxyStatus>; config: Required<BettboxProxyConfig>; state: BettboxProxyStatus } | undefined
