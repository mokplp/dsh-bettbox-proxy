import { test } from 'node:test'
import assert from 'node:assert/strict'
import yaml from 'js-yaml'
import { buildRuntimeConfig, parseClashConfig } from '../lib/config-gen.js'
import { coreAssetName, extractZipEntry } from '../lib/core.js'
import zlib from 'node:zlib'

const USER_YAML = `
mixed-port: 7890
allow-lan: true
mode: rule
external-ui: ui
tun:
  enable: true
proxies:
  - name: node-a
    type: ss
    server: example.com
    port: 8388
    cipher: aes-128-gcm
    password: secret
proxy-groups:
  - name: PROXY
    type: select
    proxies: [node-a, DIRECT]
rules:
  - DOMAIN-SUFFIX,example.cn,DIRECT
  - MATCH,PROXY
`

test('runtime config forces loopback global egress', () => {
  const doc = parseClashConfig(USER_YAML)
  const runtime = yaml.load(buildRuntimeConfig(doc, {
    mixedPort: 17890,
    controllerPort: 19090,
    secret: 's3cret',
    forceGlobal: true,
    tun: false,
  }))
  assert.equal(runtime['mixed-port'], 17890)
  assert.equal(runtime['allow-lan'], false)
  assert.equal(runtime['bind-address'], '127.0.0.1')
  assert.equal(runtime['external-controller'], '127.0.0.1:19090')
  assert.equal(runtime.secret, 's3cret')
  assert.equal(runtime.mode, 'global')
  assert.equal(runtime.tun.enable, false)
  assert.equal(runtime['external-ui'], undefined)
  assert.equal(runtime.dns['enhanced-mode'], 'fake-ip')
  // User nodes survive untouched.
  assert.equal(runtime.proxies[0].name, 'node-a')
  // Input document is not mutated.
  assert.equal(doc.mode, 'rule')
  assert.equal(doc['allow-lan'], true)
})

test('parseClashConfig accepts base64-wrapped yaml, rejects link lists', () => {
  const encoded = Buffer.from(USER_YAML).toString('base64')
  assert.equal(parseClashConfig(encoded).proxies[0].name, 'node-a')
  assert.throws(() => parseClashConfig('vmess://eyJ2IjoiMiJ9\n'), /not a Clash/)
  assert.throws(() => parseClashConfig(''), /empty/)
})

test('core asset naming', () => {
  assert.equal(coreAssetName('win32', 'x64', 'v1.19.35'), 'mihomo-windows-amd64-compatible-v1.19.35.zip')
  assert.equal(coreAssetName('linux', 'x64', 'v1.19.35'), 'mihomo-linux-amd64-compatible-v1.19.35.gz')
  assert.equal(coreAssetName('darwin', 'arm64', 'v1.19.35'), 'mihomo-darwin-arm64-v1.19.35.gz')
  assert.equal(coreAssetName('freebsd', 'x64', 'v1.19.35'), undefined)
})

test('extractZipEntry reads a deflated entry', () => {
  // Build a minimal one-entry zip by hand.
  const name = Buffer.from('mihomo.exe')
  const data = Buffer.from('MZ-fake-binary-content')
  const compressed = zlib.deflateRawSync(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(8, 8) // method deflate
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE(0, 42) // local header offset
  const centralStart = 30 + name.length + compressed.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(46 + name.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  const zip = Buffer.concat([local, name, compressed, central, name, eocd])
  assert.deepEqual(extractZipEntry(zip, (n) => n.endsWith('.exe')), data)
})
