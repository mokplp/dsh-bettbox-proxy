# Bettbox 代理出口

强制 DeepSeek Harness 的流量经 Bettbox 或内嵌 Mihomo 代理出口，代理不可用时阻断直连而不是降级。

- 内嵌模式：用你的 Clash 订阅或从 Bettbox 导出的配置运行 Mihomo 内核，强制全局模式。
- 外部模式：使用已运行的 Bettbox 混合端口。
- fail-closed 守卫拒绝宿主进程的直连 TCP/TLS、外部域名本地解析和非回环 UDP。
- 子进程继承代理环境变量。

在 profile patch 里配置 `mode`，内嵌模式填 `subscriptionUrl`/`configPath`，外部模式填 `proxyUrl`。完整配置表和保证边界见 README。
