/**
 * dsh-bettbox-proxy client half (browser).
 *
 * Hand-written in the DSH client module format (lazy-CJS factory) so the
 * package needs no build step: the loader calls the factory with a
 * require() that resolves platform externals (react, ui-primitives).
 *
 * Registers:
 *  - a "Bettbox 代理" settings section: live status, node switching,
 *    egress check, and the editable configuration form;
 *  - its settings-nav icon;
 *  - a shell.overlay toast when the proxy is unreachable (fail-closed
 *    means dsh has no egress at all in that state, so say so loudly).
 */
window.__ModuleLoader__.load({
  id: 'dsh-bettbox-proxy',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    let primitives = {}
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { /* optional */ }

    const name = 'dsh-bettbox-proxy'
    const inject = ['slots']
    const zh = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = zh
      ? {
          nav: 'Bettbox 代理', title: 'Bettbox 代理', subtitle: 'dsh 全部流量经代理出口，代理不通就断，绝不直连',
          modeEmbedded: '内嵌 Mihomo 内核', modeExternal: '外部 Bettbox', reachable: '代理可达',
          unreachable: '代理不可达（已断网保护）', core: '内核', node: '当前节点', failClosed: 'Fail-closed 守卫',
          on: '开', off: '关', blocked: '已拦截直连', check: '检查出口 IP', checking: '检查中…',
          refresh: '刷新', nodes: '节点切换', nodesUnavailable: '节点列表不可用（外部模式需 Bettbox 控制器可访问）',
          config: '配置', mode: '模式', modeAuto: '自动', subscription: '订阅地址（Clash YAML）',
          subscriptionSet: '已保存（留空保持不变）', configPath: '本地配置文件路径', proxyUrl: 'Bettbox 代理地址',
          globalNode: '默认节点', forceGlobal: '强制全局模式', persistLaunchEnv: '写入启动环境（下次启动即走代理）',
          allowBootstrapDirect: '允许首次下载内核/订阅时直连', tun: 'TUN 全系统捕获（需管理员）',
          save: '保存配置', saved: '已保存，重启 dsh 后生效', loading: '加载中…', error: '出错',
          toast: 'Bettbox 代理不可达：fail-closed 已生效，dsh 当前无网络出口',
        }
      : {
          nav: 'Bettbox Proxy', title: 'Bettbox Proxy', subtitle: 'All dsh traffic egresses via the proxy; if the proxy is down, traffic stops — never direct',
          modeEmbedded: 'Embedded Mihomo core', modeExternal: 'External Bettbox', reachable: 'Proxy reachable',
          unreachable: 'Proxy unreachable (fail-closed)', core: 'Core', node: 'Current node', failClosed: 'Fail-closed guard',
          on: 'on', off: 'off', blocked: 'Direct attempts blocked', check: 'Check egress IP', checking: 'Checking…',
          refresh: 'Refresh', nodes: 'Switch node', nodesUnavailable: 'Node list unavailable (external mode needs the Bettbox controller)',
          config: 'Configuration', mode: 'Mode', modeAuto: 'Auto', subscription: 'Subscription URL (Clash YAML)',
          subscriptionSet: 'Saved (leave blank to keep)', configPath: 'Local config path', proxyUrl: 'Bettbox proxy URL',
          globalNode: 'Default node', forceGlobal: 'Force global mode', persistLaunchEnv: 'Persist launch env (proxy from next start)',
          allowBootstrapDirect: 'Allow direct bootstrap download', tun: 'TUN system capture (admin)',
          save: 'Save', saved: 'Saved — restart dsh to apply', loading: 'Loading…', error: 'Error',
          toast: 'Bettbox proxy unreachable: fail-closed is active, dsh has no network egress',
        }

    const api = (path, init = {}) => fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { 'x-dsh-bettbox-proxy': '1', ...(init.headers || {}) },
    }).then(async (res) => {
      const body = await res.json().catch(() => ({}))
      if (!res.ok && body.error) throw new Error(body.error)
      return body
    })

    const styles = {
      root: { padding: '20px 24px', maxWidth: 640, display: 'flex', flexDirection: 'column', gap: 16, fontSize: 14, lineHeight: 1.5 },
      title: { fontSize: 18, fontWeight: 600, margin: 0 },
      subtitle: { opacity: 0.65, margin: '2px 0 0' },
      card: { border: '1px solid color-mix(in srgb, currentColor 18%, transparent)', borderRadius: 12, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 8 },
      row: { display: 'flex', justifyContent: 'space-between', gap: 16 },
      label: { opacity: 0.65 },
      badge: (ok) => ({
        padding: '1px 10px', borderRadius: 999, fontSize: 12, fontWeight: 600,
        color: ok ? '#137333' : '#b3261e',
        background: ok ? 'rgba(19,115,51,.12)' : 'rgba(179,38,30,.12)',
      }),
      button: {
        padding: '6px 14px', borderRadius: 8, cursor: 'pointer', fontSize: 13,
        border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
        background: 'transparent', color: 'inherit',
      },
      primary: {
        padding: '6px 14px', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600,
        border: 'none', background: '#3b6fe0', color: '#fff',
      },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: 8, fontSize: 13,
        border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
        background: 'transparent', color: 'inherit',
      },
      field: { display: 'flex', flexDirection: 'column', gap: 4 },
      check: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' },
      nodeGrid: { display: 'flex', flexWrap: 'wrap', gap: 8 },
      nodeBtn: (active) => ({
        padding: '5px 12px', borderRadius: 999, cursor: 'pointer', fontSize: 13,
        border: active ? '1px solid #3b6fe0' : '1px solid color-mix(in srgb, currentColor 25%, transparent)',
        background: active ? 'rgba(59,111,224,.14)' : 'transparent',
        color: 'inherit', fontWeight: active ? 600 : 400,
      }),
      mono: { fontFamily: 'ui-monospace, monospace', fontSize: 12.5, wordBreak: 'break-all' },
      error: { color: '#b3261e' },
    }

    function Row(props) {
      return h('div', { style: styles.row },
        h('span', { style: styles.label }, props.label),
        h('span', null, props.children))
    }

    function Panel() {
      const [status, setStatus] = React.useState(null)
      const [nodes, setNodes] = React.useState(null)
      const [config, setConfig] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [check, setCheck] = React.useState(null)
      const [checking, setChecking] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')

      const loadStatus = React.useCallback(() => {
        api('/dsh-bettbox-proxy/status').then(setStatus).catch((err) => setError(err.message))
        api('/dsh-bettbox-proxy/nodes').then(setNodes).catch(() => setNodes({ all: [] }))
      }, [])

      React.useEffect(() => {
        loadStatus()
        api('/dsh-bettbox-proxy/config').then((cfg) => {
          setConfig(cfg)
          setForm({
            mode: cfg.mode || 'auto',
            subscriptionUrl: '',
            configPath: cfg.configPath || '',
            proxyUrl: cfg.proxyUrl || 'http://127.0.0.1:7890',
            globalNode: cfg.globalNode || '',
            forceGlobal: cfg.forceGlobal !== false,
            failClosed: cfg.failClosed !== false,
            persistLaunchEnv: Boolean(cfg.persistLaunchEnv),
            allowBootstrapDirect: Boolean(cfg.allowBootstrapDirect),
            tun: Boolean(cfg.tun),
          })
        }).catch((err) => setError(err.message))
        const timer = setInterval(loadStatus, 3000)
        return () => clearInterval(timer)
      }, [loadStatus])

      const runCheck = () => {
        setChecking(true)
        api('/dsh-bettbox-proxy/check', { method: 'POST' })
          .then(setCheck)
          .catch((err) => setCheck({ ok: false, error: err.message }))
          .finally(() => setChecking(false))
      }

      const switchNode = (nodeName) => {
        api('/dsh-bettbox-proxy/node', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: nodeName }),
        }).then(loadStatus).catch((err) => setError(err.message))
      }

      const save = () => {
        api('/dsh-bettbox-proxy/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(form),
        }).then(() => setNotice(t.saved)).catch((err) => setError(err.message))
      }

      const set = (key) => (event) => {
        const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value
        setForm((prev) => ({ ...prev, [key]: value }))
      }

      if (!status && !error) return h('div', { style: styles.root }, t.loading)

      const blocked = status && status.blocked
        ? (status.blocked.blockedTcp || 0) + (status.blocked.blockedDns || 0) + (status.blocked.blockedUdp || 0)
        : 0

      return h('div', { style: styles.root },
        h('div', null,
          h('h2', { style: styles.title }, t.title),
          h('p', { style: styles.subtitle }, t.subtitle)),
        error ? h('div', { style: styles.error }, `${t.error}: ${error}`) : null,
        status ? h('div', { style: styles.card },
          h(Row, { label: status.mode === 'embedded' ? t.modeEmbedded : t.modeExternal },
            h('span', { style: styles.badge(status.proxyReachable) },
              status.proxyReachable ? t.reachable : t.unreachable)),
          h(Row, { label: 'Proxy' }, h('span', { style: styles.mono }, status.proxyUrl)),
          h(Row, { label: t.core }, status.core + (status.controllerVersion ? ` · ${status.controllerVersion}` : '')),
          status.globalNode ? h(Row, { label: t.node }, status.globalNode) : null,
          h(Row, { label: t.failClosed }, status.failClosed ? t.on : t.off),
          h(Row, { label: t.blocked }, String(blocked)),
          status.lastError ? h('div', { style: styles.error }, status.lastError) : null,
          h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
            h('button', { style: styles.primary, onClick: runCheck, disabled: checking },
              checking ? t.checking : t.check),
            h('button', { style: styles.button, onClick: loadStatus }, t.refresh)),
          check ? h('div', { style: styles.mono },
            check.ok ? check.body : `${t.error}: ${check.error || check.body || check.status}`) : null,
        ) : null,
        h('div', { style: styles.card },
          h('div', { style: { fontWeight: 600 } }, t.nodes),
          nodes && nodes.all && nodes.all.length
            ? h('div', { style: styles.nodeGrid },
                nodes.all.map((nodeName) => h('button', {
                  key: nodeName,
                  style: styles.nodeBtn(nodeName === nodes.now),
                  onClick: () => switchNode(nodeName),
                }, nodeName)))
            : h('div', { style: styles.label }, t.nodesUnavailable)),
        form ? h('div', { style: styles.card },
          h('div', { style: { fontWeight: 600 } }, t.config),
          h('label', { style: styles.field }, t.mode,
            h('select', { style: styles.input, value: form.mode, onChange: set('mode') },
              h('option', { value: 'auto' }, t.modeAuto),
              h('option', { value: 'embedded' }, t.modeEmbedded),
              h('option', { value: 'external' }, t.modeExternal))),
          h('label', { style: styles.field }, t.subscription,
            h('input', {
              style: styles.input, type: 'password', value: form.subscriptionUrl,
              placeholder: config && config.hasSubscriptionUrl ? `${t.subscriptionSet} (${config.subscriptionHost || ''})` : 'https://…',
              onChange: set('subscriptionUrl'),
            })),
          h('label', { style: styles.field }, t.configPath,
            h('input', { style: styles.input, value: form.configPath, onChange: set('configPath'), placeholder: 'C:/Users/you/bettbox-profile.yaml' })),
          h('label', { style: styles.field }, t.proxyUrl,
            h('input', { style: styles.input, value: form.proxyUrl, onChange: set('proxyUrl') })),
          h('label', { style: styles.field }, t.globalNode,
            h('input', { style: styles.input, value: form.globalNode, onChange: set('globalNode') })),
          ['forceGlobal', 'failClosed', 'persistLaunchEnv', 'allowBootstrapDirect', 'tun'].map((key) =>
            h('label', { key, style: styles.check },
              h('input', { type: 'checkbox', checked: form[key], onChange: set(key) }),
              t[key])),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } },
            h('button', { style: styles.primary, onClick: save }, t.save),
            notice ? h('span', { style: styles.label }, notice) : null),
        ) : null,
      )
    }

    function ProxyToast() {
      const [show, setShow] = React.useState(false)
      React.useEffect(() => {
        let cancelled = false
        const probe = () => api('/dsh-bettbox-proxy/status')
          .then((status) => { if (!cancelled) setShow(status.proxyReachable === false) })
          .catch(() => {})
        probe()
        const timer = setInterval(probe, 15000)
        return () => { cancelled = true; clearInterval(timer) }
      }, [])
      if (!show || !primitives.Toast) return null
      return h(primitives.Toast, { text: t.toast, onDone: () => setShow(false) })
    }

    function NavIcon(props) {
      const size = (props && props.size) || 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18' }))
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'bettbox-proxy',
        order: 45,
        label: () => t.nav,
      }, () => h(Panel)))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'bettbox-proxy',
      }, (props) => h(NavIcon, props)))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-bettbox-proxy-toast',
        label: () => 'dsh-bettbox-proxy',
      }, () => h(ProxyToast)))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})
