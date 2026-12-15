import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'

/** A fake HTTP forward proxy: records CONNECT targets, answers 200 + a canned HTTP response. */
function startFakeProxy() {
  const connects = []
  const server = http.createServer((req, res) => {
    // Plain-HTTP proxying arrives as absolute-form requests.
    connects.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('via-proxy')
  })
  server.on('connect', (req, socket) => {
    connects.push(req.url)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 9\r\n\r\nvia-proxy')
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, connects, port: server.address().port }))
  })
}

test('external mode routes fetch through the proxy and blocks direct sockets', async () => {
  const { server, connects, port } = await startFakeProxy()
  const { apply } = await import('../lib/index.js')
  let cleanup
  const ctx = {
    effect(cb) { cleanup = cb() },
    inject() {},
  }
  const beforeEnv = process.env.HTTPS_PROXY
  const handle = apply(ctx, { mode: 'external', proxyUrl: `http://127.0.0.1:${port}` })
  try {
    assert.equal(process.env.HTTPS_PROXY, `http://127.0.0.1:${port}`)
    assert.equal(process.env.NODE_USE_ENV_PROXY, '1')

    const res = await fetch('http://example.com/hello')
    assert.equal(await res.text(), 'via-proxy')
    assert.deepEqual(connects, ['example.com:80'])

    // A raw direct socket to a public IP is refused by the guard.
    const err = await new Promise((resolve) => {
      const socket = net.connect({ host: '192.0.2.1', port: 443 })
      socket.on('error', resolve)
      socket.on('connect', () => resolve(new Error('connected?!')))
    })
    assert.equal(err.code, 'DSH_BETTBLOCKED')

    const status = await handle.status()
    assert.equal(status.mode, 'external')
    assert.equal(status.proxyReachable, true)
    assert.ok(status.blocked.blockedTcp >= 1)
  } finally {
    await cleanup()
    server.close()
  }
  assert.equal(process.env.HTTPS_PROXY, beforeEnv)
})

test('proxy down means fetch fails, never direct', async () => {
  const { apply } = await import('../lib/index.js')
  let cleanup
  const ctx = { effect(cb) { cleanup = cb() }, inject() {} }
  // Port 1 on loopback: nothing listens there.
  apply(ctx, { mode: 'external', proxyUrl: 'http://127.0.0.1:1' })
  try {
    await assert.rejects(() => fetch('https://example.com/'))
  } finally {
    await cleanup()
  }
})
