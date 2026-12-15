import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import dns from 'node:dns'
import dgram from 'node:dgram'
import { installGuard, isLoopbackHost, isPrivateHost } from '../lib/guard.js'

test('loopback/private classification', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.5.6.7'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('8.8.8.8'), false)
  assert.equal(isPrivateHost('192.168.1.1'), true)
  assert.equal(isPrivateHost('172.20.0.1'), true)
  assert.equal(isPrivateHost('172.32.0.1'), false)
  assert.equal(isPrivateHost('8.8.8.8'), false)
})

test('guard blocks direct TCP, DNS and UDP, allows loopback', async () => {
  const server = net.createServer((socket) => socket.end('hi'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const guard = installGuard({ proxyHost: '127.0.0.1', proxyPort: 17890 })
  try {
    // Loopback still works.
    const data = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.on('data', (chunk) => resolve(String(chunk)))
      socket.on('error', reject)
    })
    assert.equal(data, 'hi')

    // Direct TCP to a public IP is refused by the guard, not dialled.
    const tcpError = await new Promise((resolve) => {
      const socket = net.connect({ host: '192.0.2.1', port: 443 })
      socket.on('error', resolve)
      socket.on('connect', () => resolve(new Error('connected?!')))
    })
    assert.equal(tcpError.code, 'DSH_BETTBLOCKED')

    // Direct TCP to a LAN IP is refused by default too.
    const lanError = await new Promise((resolve) => {
      const socket = net.connect({ host: '192.168.1.1', port: 80 })
      socket.on('error', resolve)
      socket.on('connect', () => resolve(new Error('connected?!')))
    })
    assert.equal(lanError.code, 'DSH_BETTBLOCKED')

    // External DNS resolution is refused; localhost resolves.
    const dnsError = await new Promise((resolve) => {
      dns.lookup('example.com', (err) => resolve(err))
    })
    assert.equal(dnsError.code, 'ENOTFOUND')
    const local = await dns.promises.lookup('localhost')
    assert.ok(local.address)

    // UDP to a public address is refused.
    const udp = dgram.createSocket('udp4')
    const udpError = await new Promise((resolve) => {
      udp.send(Buffer.from('x'), 53, '8.8.8.8', (err) => resolve(err))
    })
    assert.equal(udpError.code, 'DSH_BETTBLOCKED')
    udp.close()

    assert.ok(guard.stats.blockedTcp >= 2)
    assert.ok(guard.stats.blockedDns >= 1)
    assert.ok(guard.stats.blockedUdp >= 1)
  } finally {
    guard.restore()
    server.close()
  }
})

test('allowPrivateDirect lets LAN through the guard decision', async () => {
  const guard = installGuard({ proxyHost: '127.0.0.1', proxyPort: 17890, allowPrivateDirect: true })
  try {
    // 192.168.254.254:9 will not answer; we only assert the guard does
    // not produce its own block error synchronously/next tick.
    const socket = net.connect({ host: '192.168.254.254', port: 9 })
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('pending'), 300)
      socket.on('error', (err) => { clearTimeout(timer); resolve(err.code) })
      socket.on('connect', () => { clearTimeout(timer); resolve('connected') })
    })
    assert.notEqual(outcome, 'DSH_BETTBLOCKED')
    socket.destroy()
  } finally {
    guard.restore()
  }
})
