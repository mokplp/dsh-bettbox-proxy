# dsh-bettbox-proxy

让 DeepSeek Harness（dsh）的流量**只能**经 Bettbox / Mihomo 代理出口，代理不通就断，绝不降级直连。

[English](README.md)

<img src="https://raw.githubusercontent.com/mokplp/dsh-bettbox-proxy/main/assets/ui.png" alt="DeepSeek Harness 中的 Bettbox 代理设置面板" width="720">

*设置 → Bettbox 代理：实时状态、节点切换与配置表单（测试环境实截，路径已匿名；中文环境下界面为中文）。*

## 它做什么

两种模式，二选一：

- **内嵌模式**：插件内直接运行 Mihomo 内核（Bettbox 底层就是 Mihomo；Bettbox 自带的 `BettboxCore.exe` 是给图形界面用的 IPC 服务，不能独立启动，所以内嵌的是上游 Mihomo 二进制）。读你的 Clash 订阅或从 Bettbox 导出的 YAML 配置，在本机回环端口起混合代理，**强制全局模式**——订阅规则里写了 `DIRECT` 也不会直连。
- **外部模式**：使用已经在运行的 Bettbox（默认混合端口 `127.0.0.1:7890`）。请把 Bettbox 本身也切到**全局模式**，否则 Bettbox 侧的规则仍可能把某些目标直连，插件管不到那一侧。

两种模式下，插件在挂载瞬间（同步，先于任何启动工作）做三件事：

1. 把进程全局 `fetch` 的 undici dispatcher 换成只走代理的版本（回环地址直连，其余全走代理，无直连回退）。模型调用、web 搜索/抓取、走 HTTP 的 MCP 都覆盖。
2. 发布 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` + `NODE_USE_ENV_PROXY=1`，让 dsh 拉起的子进程（bash 工具、`git`、`curl`、`npm`/`pnpm`、MCP 子进程、Node 22.21+ 脚本）继承同一出口。
3. 安装 **fail-closed 守卫**：宿主进程里任何绕过 `fetch` 的直连——`node:http`、WebSocket、遥测、其他插件的裸 socket——只要目标不是回环、也不是代理本身，一律拒绝；外部域名的本地 DNS 解析拒绝（防 DNS 泄漏，域名交给代理解析）；非回环 UDP 拒绝（HTTP 代理带不了 UDP，与其泄漏不如断）。

代理没起来、节点挂了、Bettbox 没开：请求直接失败，**不会**悄悄改走直连。这是和多数代理插件最大的区别。

## 安装

```sh
dsh plugin --profile web add dsh-bettbox-proxy
```

然后在 profile 的 `cordis.patch.yml` 里配置（`~/.dsh/profiles/web/cordis.patch.yml`），重启 dsh。

内嵌模式（推荐，不依赖 Bettbox 开着）：

```yaml
- id: dsh-bettbox-proxy
  config:
    mode: embedded
    subscriptionUrl: 'https://你的订阅地址'   # Clash 格式；含节点凭据，当密码保管
    # 或者用 Bettbox 导出的配置文件：
    # configPath: 'C:/Users/你/bettbox-profile.yaml'
    globalNode: '你的节点名'                  # 可选：启动后在 GLOBAL 组选这个节点
    persistLaunchEnv: true                    # 可选但推荐，见下
```

外部模式（Bettbox 已经开着，且已切全局模式）：

```yaml
- id: dsh-bettbox-proxy
  config:
    mode: external
    # proxyUrl: 'http://127.0.0.1:7890'       # Bettbox 混合端口改过才需要写
    persistLaunchEnv: true
```

`mode: auto`（默认）：填了 `subscriptionUrl`/`configPath` 就内嵌，否则外部。

### 为什么推荐 `persistLaunchEnv: true`

dsh 启动器在任何插件挂载**之前**就按环境变量装好代理策略。插件挂载后再改，只能覆盖挂载之后的请求；其他插件若在挂载竞速中抢先发了请求，那一发可能直连（守卫装上之后就不会了）。`persistLaunchEnv` 把代理变量写进 `~/.dsh/.env` 的托管区块，下次启动从第一毫秒就走代理；内嵌内核还没起来时请求会失败（fail-closed），起来后自动恢复。卸载插件时删掉 `.env` 里那段托管区块即可。

## 内核从哪来（内嵌模式）

按顺序找：`corePath` 配置 → 环境变量 `DSH_BETTBBOX_CORE`/`MIHOMO_PATH` → 插件数据目录里上次下载的 → `PATH` 里的 `mihomo`。都找不到时，从官方 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo/releases) 发布下载锁定版本（默认 `v1.19.35`，可用 `coreVersion` 改、`coreSha256` 校验）到 `~/.dsh/bettbox-proxy/core/`。内核二进制不打包进 npm 包。

首次下载内核 / 刷新订阅时代理可能还没起来（先有鸡还是先有蛋）。插件的顺序是：先探 Bettbox 的 7890，能走它就走它；不行且 `allowBootstrapDirect: false`（默认）就拒绝并报错——你可以先开 Bettbox、或手动放好内核/配置、或临时设 `allowBootstrapDirect: true` 允许这一次直连下载。订阅会缓存到数据目录（权限 600），之后刷新失败用缓存。

## 界面（UI）

装好后打开 dsh 设置，左侧多一个 **Bettbox 代理** 分区：

- 实时状态：模式、代理地址、是否可达、内核版本、当前节点、守卫拦截计数；
- **检查出口 IP** 按钮：一键验证出口；
- **节点切换**：点节点名即切换 GLOBAL 组（内嵌模式直接可用；外部模式需 Bettbox 控制器可访问）；
- **配置表单**：模式、订阅地址、本地配置路径、Bettbox 地址、默认节点、强制全局 / fail-closed / 启动环境 / TUN 等开关，保存后重启 dsh 生效。订阅地址保存后不再回显（留空保持不变），存在数据目录 `ui-config.json`（权限 600），优先级高于 profile 配置。

代理不可达时，界面右上角还会弹 Toast 警告（此时 fail-closed 生效，dsh 无网络出口）。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 完全停用（无代理、无守卫） |
| `mode` | `auto` | `embedded` / `external` / `auto` |
| `proxyUrl` | `http://127.0.0.1:7890` | 外部模式代理地址 |
| `controllerUrl` | `http://127.0.0.1:9090` | 外部模式控制器地址（仅状态查询） |
| `subscriptionUrl` | — | 内嵌模式 Clash 订阅地址 |
| `configPath` | — | 内嵌模式 Clash YAML 配置路径 |
| `corePath` | — | Mihomo 二进制路径 |
| `coreVersion` | `v1.19.35` | 下载的内核版本 |
| `coreSha256` | — | 下载包 sha256 校验 |
| `mixedPort` | `17890` | 内嵌模式混合端口（回环） |
| `controllerPort` | `19090` | 内嵌模式控制器端口（回环，随机 secret） |
| `globalNode` | — | 启动后在 GLOBAL 组选的节点名 |
| `forceGlobal` | `true` | 强制全局模式，订阅规则不能选 DIRECT |
| `tun` | `false` | Mihomo TUN 全系统捕获，需管理员/root，影响整台机器 |
| `failClosed` | `true` | 直连守卫总开关；关掉就重新打开直连泄漏 |
| `guardDns` | `true` | 拒绝外部域名本地解析 |
| `guardUdp` | `true` | 拒绝非回环 UDP |
| `allowPrivateDirect` | `false` | 允许局域网地址直连 |
| `allowBootstrapDirect` | `false` | 允许首次下载内核/订阅时直连一次 |
| `persistLaunchEnv` | `false` | 把代理变量写入 `~/.dsh/.env` |
| `dataDir` | `~/.dsh/bettbox-proxy` | 数据目录（内核、缓存订阅、运行时配置） |
| `checkUrl` | `https://api.ipify.org?format=json` | 出口检查工具访问的地址 |

## 查看状态

- Agent 工具：`bettbox_proxy_status`（模式、代理可达性、内核状态、当前节点、守卫拦了多少次直连）、`bettbox_proxy_check`（经代理查出口 IP）。只读，换节点是用户配置的事，不交给模型。
- HTTP：`GET /dsh-bettbox-proxy/status`（dsh web 服务上）。

## 边界（说清楚，不夸大）

插件能保证的是 **dsh 宿主进程** 的出口。以下不在保证内：

- **不读代理环境变量的子进程**：模型在 bash 里跑的 Python 裸 socket、`git clone git@…`（SSH）等，继承了变量也可能不用。要连这些一起管，开 `tun: true`（内嵌模式，需管理员）或在 Bettbox 里开 TUN——那是全系统捕获，不只 dsh。
- **模型编写代码的 worker**：dsh 出于安全会剥掉 workflow / ptc-runtime worker 的代理变量，本插件的守卫也只在宿主进程。它们的直连请求受 dsh 执行沙箱约束；要绝对封死同样靠 TUN。
- **原生插件**直接调用系统 `connect` 的，JS 层守卫看不见。
- **挂载之前**已经发出的请求：用 `persistLaunchEnv` 关掉这个窗口。
- **回环地址永远直连**：dsh 自己的 Web UI、本地 MCP、代理端口都在回环上，且回环流量不出机器。
- **UDP 是断而不是代理**：QUIC、裸 DNS、STUN 在宿主进程里会被拒。需要 UDP 走代理请用 TUN。
- **遥测**：dsh 的 OTLP 导出器走直连，会被守卫拦下并静默失败；建议同时设 `DSH_TELEMETRY_MODE=DISABLED`。
- **浏览器**：你打开 dsh Web UI 的浏览器不在插件管辖内，它的流量走你自己的系统代理设置。

## 安全说明

- 订阅地址和节点凭据只存在你的配置与数据目录（`subscription.yaml`、`runtime.yaml`，权限 600），插件不向任何第三方发送。`bettbox_proxy_check` 会访问 `checkUrl`，对方能看到你的代理出口 IP，仅在你调用时发生。
- 内嵌内核只监听回环，控制器带随机 secret；订阅里若有 `allow-lan`、TUN、外部 UI 等设置，运行时配置会强制改掉（`tun` 除非你显式开启）。
- 插件代码 MIT；Mihomo 内核 GPL-3.0，由你机器从官方发布下载，见 [NOTICE.md](NOTICE.md)。本插件与 Bettbox、Mihomo、DeepSeek 均无隶属关系。

## 开发

```sh
npm install
npm test
```

零构建：`lib/` 就是发布代码，`dsh plugin add` 从 GitHub 源码安装也不需要构建授权。
