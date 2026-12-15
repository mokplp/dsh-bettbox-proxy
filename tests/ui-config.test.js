import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeUiConfig, UI_CONFIG_FIELDS } from '../lib/index.js'

test('ui config merges over profile config, blank subscription keeps existing', () => {
  const merged = mergeUiConfig(
    { mode: 'auto', subscriptionUrl: 'https://example.com/sub?token=secret', mixedPort: 17890 },
    { mode: 'embedded', subscriptionUrl: '', globalNode: 'HK', evil: 'x' },
  )
  assert.equal(merged.mode, 'embedded')
  assert.equal(merged.subscriptionUrl, 'https://example.com/sub?token=secret')
  assert.equal(merged.globalNode, 'HK')
  assert.equal(merged.evil, undefined)
})

test('ui config can replace subscription and only whitelisted fields pass', () => {
  const merged = mergeUiConfig({}, { subscriptionUrl: 'https://a.example/s', dataDir: '/tmp/x' })
  assert.equal(merged.subscriptionUrl, 'https://a.example/s')
  assert.equal(merged.dataDir, undefined)
  assert.ok(UI_CONFIG_FIELDS.includes('mode'))
})
