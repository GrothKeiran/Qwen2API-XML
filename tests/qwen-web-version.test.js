const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')
const {
  buildRequestHeaders,
  getQwenWebVersion,
  DEFAULT_QWEN_WEB_VERSION
} = require('../src/utils/header-profile.js')
const {
  getChatBaseUrl,
  getAuthBaseUrl,
  resolveAuthBaseUrl
} = require('../src/utils/proxy-helper.js')

describe('Qwen Web version config & header propagation', () => {
  it('defaults to 0.3.65 and supports runtime config override', () => {
    assert.equal(DEFAULT_QWEN_WEB_VERSION, '0.3.65')
    assert.equal(config.parseQwenWebVersion(undefined), '0.3.65')
    assert.equal(config.parseQwenWebVersion('   '), '0.3.65')
    assert.equal(config.parseQwenWebVersion('  0.3.72  '), '0.3.72')
    assert.equal(config.parseQwenWebVersion('0.4.0-rc.1'), '0.4.0-rc.1')

    assert.throws(() => config.parseQwenWebVersion('invalid'), /Invalid QWEN_WEB_VERSION/)
    assert.throws(() => config.parseQwenWebVersion('0.3.65\r\nX-Injected: 1'), /Invalid QWEN_WEB_VERSION/)
  })

  it('applies config.qwenWebVersion consistently in Tier-1 and legacy modes', () => {
    const origVersion = config.qwenWebVersion
    const origTier1 = config.antidetectTier1Enabled
    try {
      config.qwenWebVersion = '0.3.88'
      assert.equal(getQwenWebVersion(), '0.3.88')

      config.antidetectTier1Enabled = true
      const tier1Headers = buildRequestHeaders({ email: 'v@example.invalid' }, {
        chatBaseUrl: 'https://chat.qwen.ai'
      })
      assert.equal(tier1Headers.Version, '0.3.88')
      assert.equal(tier1Headers.source, 'web')
      assert.equal(tier1Headers.host, 'chat.qwen.ai')
      assert.equal(tier1Headers.origin, 'https://chat.qwen.ai')
      assert.equal(tier1Headers['sec-fetch-site'], 'same-origin')

      config.antidetectTier1Enabled = false
      const legacyHeaders = buildRequestHeaders({ email: 'v@example.invalid' }, {
        chatBaseUrl: 'https://chat.qwen.ai',
        targetBaseUrl: 'https://auth.qwen.ai'
      })
      assert.equal(legacyHeaders.Version, '0.3.88')
      assert.equal(legacyHeaders.host, 'auth.qwen.ai')
      assert.equal(legacyHeaders.origin, 'https://chat.qwen.ai')
      assert.equal(legacyHeaders.referer, 'https://chat.qwen.ai/')
      assert.equal(legacyHeaders['sec-fetch-site'], 'same-site')
    } finally {
      config.qwenWebVersion = origVersion
      config.antidetectTier1Enabled = origTier1
    }
  })

  it('extracts host and origin cleanly when chatBaseUrl includes a custom path prefix', () => {
    const headers = buildRequestHeaders(null, {
      chatBaseUrl: 'https://proxy.example.com/qwen/'
    })
    assert.equal(headers.host, 'proxy.example.com')
    assert.equal(headers.origin, 'https://proxy.example.com')
    assert.equal(headers.referer, 'https://proxy.example.com/qwen/')
  })
})

describe('Qwen Auth base URL resolution', () => {
  it('maps exact official chat hosts to auth hosts and trims trailing slashes', () => {
    assert.equal(resolveAuthBaseUrl('https://chat.qwen.ai'), 'https://auth.qwen.ai')
    assert.equal(resolveAuthBaseUrl('https://chat.qwen.ai/'), 'https://auth.qwen.ai')
    assert.equal(resolveAuthBaseUrl('https://qwen.ai///'), 'https://auth.qwen.ai')
    assert.equal(resolveAuthBaseUrl('https://chat.qwen.com'), 'https://auth.qwen.com')
    assert.equal(resolveAuthBaseUrl('https://qwen.com/'), 'https://auth.qwen.com')
  })

  it('keeps localhost, custom reverse proxies, path prefixes, and lookalike domains untouched', () => {
    assert.equal(resolveAuthBaseUrl('http://127.0.0.1:43210/'), 'http://127.0.0.1:43210')
    assert.equal(resolveAuthBaseUrl('http://localhost:8080'), 'http://localhost:8080')
    assert.equal(resolveAuthBaseUrl('https://proxy.example.com/qwen/'), 'https://proxy.example.com/qwen')
    assert.equal(resolveAuthBaseUrl('https://chat.qwen.ai/custom-prefix/'), 'https://chat.qwen.ai/custom-prefix')
    assert.equal(resolveAuthBaseUrl('https://chat.qwen.ai.evil.example/'), 'https://chat.qwen.ai.evil.example')
  })

  it('honors explicit QWEN_AUTH_PROXY_URL and rejects invalid URLs or schemes', () => {
    assert.equal(
      resolveAuthBaseUrl('https://chat.qwen.ai', '  https://auth-proxy.example.com/v2-edge/  '),
      'https://auth-proxy.example.com/v2-edge'
    )
    assert.throws(() => resolveAuthBaseUrl('https://chat.qwen.ai', 'not-a-url'), /Invalid QWEN_AUTH_PROXY_URL/)
    assert.throws(() => resolveAuthBaseUrl('https://chat.qwen.ai', 'ftp://auth.example.com'), /protocol must be http: or https:/)
    assert.throws(() => resolveAuthBaseUrl('https://chat.qwen.ai', 'javascript:alert(1)'), /protocol must be http: or https:/)
    assert.throws(() => config.parseOptionalBaseUrl('file:///etc/passwd', 'QWEN_AUTH_PROXY_URL'), /Invalid QWEN_AUTH_PROXY_URL/)
  })

  it('reads config.qwenChatProxyUrl and config.qwenAuthProxyUrl dynamically', () => {
    const origChat = config.qwenChatProxyUrl
    const origAuth = config.qwenAuthProxyUrl
    try {
      config.qwenChatProxyUrl = 'https://chat.qwen.ai/'
      config.qwenAuthProxyUrl = null
      assert.equal(getChatBaseUrl(), 'https://chat.qwen.ai')
      assert.equal(getAuthBaseUrl(), 'https://auth.qwen.ai')

      config.qwenAuthProxyUrl = 'https://custom-auth.example.com/edge/'
      assert.equal(getAuthBaseUrl(), 'https://custom-auth.example.com/edge')

      config.qwenChatProxyUrl = 'http://127.0.0.1:9999/'
      config.qwenAuthProxyUrl = ''
      assert.equal(getAuthBaseUrl(), 'http://127.0.0.1:9999')
    } finally {
      config.qwenChatProxyUrl = origChat
      config.qwenAuthProxyUrl = origAuth
    }
  })
})
