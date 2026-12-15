# Bettbox proxy egress

Forces DeepSeek Harness traffic through a Bettbox or embedded Mihomo proxy and blocks direct egress when the proxy is unavailable.

- Embedded mode runs the Mihomo core from your Clash subscription or exported Bettbox profile, in global mode.
- External mode uses a running Bettbox on its mixed port.
- A fail-closed guard refuses direct TCP/TLS, external DNS resolution, and non-loopback UDP from the host process.
- Child processes inherit the proxy environment variables.

Configure `mode`, `subscriptionUrl`/`configPath` (embedded) or `proxyUrl` (external) in the profile patch. See the README for the full configuration table and the exact boundaries of the guarantee.
