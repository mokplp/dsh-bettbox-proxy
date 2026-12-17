# dsh-bettbox-proxy

Force DeepSeek Harness (`dsh`) egress through a Bettbox/Mihomo proxy — and only through it. If the proxy is down, requests fail; nothing silently falls back to a direct connection.

[中文说明](README.zh.md)

<img src="https://raw.githubusercontent.com/mokplp/dsh-bettbox-proxy/main/assets/ui.png" alt="Bettbox Proxy settings panel in DeepSeek Harness" width="720">

*Settings → Bettbox Proxy: live status, node switching and configuration (screenshot from a test install, paths anonymized).*

## What it does

Two modes:

- **Embedded** — runs the Mihomo core inside the plugin (Bettbox is a GUI around Mihomo; its bundled `BettboxCore` speaks a private IPC protocol and cannot run standalone, so the embedded binary is upstream Mihomo). It reads your Clash subscription or a YAML profile exported from Bettbox, serves a loopback mixed port, and forces **global mode**, so no subscription rule can pick `DIRECT`.
- **External** — uses an already-running Bettbox (default mixed port `127.0.0.1:7890`). Switch Bettbox itself to global mode too; the plugin cannot change Bettbox-side rules.

In both modes, synchronously on mount and before any bootstrap work, the plugin:

1. Installs a proxy-only undici dispatcher as the process global (loopback direct, everything else proxied, no fallback). Model calls, web search/fetch and HTTP MCP are covered.
2. Publishes `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` + `NODE_USE_ENV_PROXY=1` so child processes (bash tool, `git`, `curl`, `npm`/`pnpm`, MCP children, Node 22.21+ scripts) inherit the same egress.
3. Installs a **fail-closed guard**: any direct TCP/TLS from the host process to a non-loopback destination other than the proxy itself is refused (raw `node:http`, WebSockets, telemetry, other plugins' sockets); local DNS resolution of external names is refused (hostnames are resolved proxy-side); non-loopback UDP is refused rather than leaked.

## Install

```sh
dsh plugin --profile web add dsh-bettbox-proxy
```

Configure in the profile's `cordis.patch.yml`, then restart dsh.

Embedded (recommended; does not need Bettbox running):

```yaml
- id: dsh-bettbox-proxy
  config:
    mode: embedded
    subscriptionUrl: 'https://your-clash-subscription'
    # or: configPath: '/path/to/bettbox-profile.yaml'
    globalNode: 'your-node-name'   # optional
    persistLaunchEnv: true         # optional, recommended
```

External (Bettbox running, in global mode):

```yaml
- id: dsh-bettbox-proxy
  config:
    mode: external
    persistLaunchEnv: true
```

`persistLaunchEnv` writes the proxy variables into a managed block in `~/.dsh/.env`, so the launcher installs its proxy policy before any plugin mounts on the next start — closing the mount-order race. Until the embedded core is up, requests fail closed and recover automatically.

## Core acquisition (embedded)

Lookup order: `corePath` → `DSH_BETTBBOX_CORE`/`MIHOMO_PATH` → previously downloaded core in the data directory → `mihomo` on `PATH`. Otherwise the pinned release (default `v1.19.35`; `coreVersion`, optional `coreSha256`) is downloaded from the official MetaCubeX/mihomo GitHub releases into `~/.dsh/bettbox-proxy/core/`. The binary is never bundled in the npm tarball.

Bootstrap fetches (core download, subscription refresh) go through a running Bettbox on port 7890 when available. Otherwise they are refused unless `allowBootstrapDirect: true` explicitly permits one direct fetch. Subscriptions are cached (mode 600) and reused when a refresh fails.

## UI

After installing, dsh Settings gains a **Bettbox Proxy** section:

- Live status: mode, proxy URL, reachability, core version, current node, guard block counts;
- **Check egress IP** button;
- **Node switching**: click a node to switch the GLOBAL group (embedded mode always; external mode needs the Bettbox controller reachable);
- **Configuration form**: mode, subscription URL, local config path, Bettbox URL, default node, force-global / fail-closed / launch-env / TUN toggles. Saved to `ui-config.json` in the data dir (mode 600, overrides profile config) and applied on restart. The subscription URL is never echoed back — leave it blank to keep the stored one.

When the proxy is unreachable a toast warns you, because fail-closed means dsh has no egress at all in that state.

## Configuration

See the table in [README.zh.md](README.zh.md#配置项); every key is also described in the plugin's Config schema, which the settings UI renders.

## Status

- Agent tools: `bettbox_proxy_status`, `bettbox_proxy_check` (read-only; node switching stays a user decision).
- HTTP: `GET /dsh-bettbox-proxy/status` on the dsh web server.

## Boundaries

The guarantee covers the **dsh host process**. Not covered: child processes that ignore proxy environment variables (raw Python sockets, SSH git), model-authored workflow/ptc workers (dsh strips their proxy env; the guard lives in the host), native addons calling `connect(2)` directly, requests issued before the plugin mounts (use `persistLaunchEnv`), your browser, and UDP (refused, not proxied). For absolute capture including children, enable `tun: true` (embedded, needs admin/root, system-wide) or TUN in Bettbox. Loopback always stays direct — it never leaves the machine. DSH telemetry (OTLP) connects directly and will be blocked; set `DSH_TELEMETRY_MODE=DISABLED`.

## Security

Subscription URLs and node credentials stay in your config and data directory (mode 600) and are never sent anywhere except the subscription endpoint itself. The embedded core listens on loopback only, with a random controller secret; `allow-lan`, TUN and external-UI settings from a subscription are overridden. Plugin code is MIT; the Mihomo core is GPL-3.0 and is downloaded by your machine from the official release — see [NOTICE.md](NOTICE.md). Not affiliated with Bettbox, Mihomo, or DeepSeek.

## Development

```sh
npm install
npm test
```

Zero build: `lib/` is the shipped code.
