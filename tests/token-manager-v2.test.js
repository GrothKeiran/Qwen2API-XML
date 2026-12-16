const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')
const TokenManager = require('../src/utils/token-manager.js')
const { sha256Encrypt } = require('../src/utils/tools.js')

const makeJwt = (payload) => [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify(payload)).toString('base64url'),
  'stub-signature'
].join('.')

describe('TokenManager v2 signin & token lifecycle', () => {
  let server
  let baseUrl
  let requests = []
  let handler = null
  let origChatUrl
  let origAuthUrl

  before(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        requests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body
        })
        if (handler) {
          handler(req, res, body)
        } else {
          res.writeHead(404).end('not found')
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    baseUrl = `http://127.0.0.1:${port}`
  })

  after(async () => {
    await new Promise(resolve => server.close(resolve))
  })

  beforeEach(() => {
    requests = []
    handler = null
    origChatUrl = config.qwenChatProxyUrl
    origAuthUrl = config.qwenAuthProxyUrl
    config.qwenChatProxyUrl = 'https://chat.qwen.ai'
    config.qwenAuthProxyUrl = baseUrl
  })

  afterEach(() => {
    config.qwenChatProxyUrl = origChatUrl
    config.qwenAuthProxyUrl = origAuthUrl
  })

  it('normalizes v2 access_token, v2 token, legacy token, and rejects failures cleanly', () => {
    const r1 = TokenManager.normalizeSigninResponse({
      success: true,
      data: { access_token: 'v2-access-tok', expires_at: 1800000000 }
    })
    assert.deepEqual(r1, {
      ok: true,
      token: 'v2-access-tok',
      expiresAt: 1800000000,
      code: null,
      details: null
    })

    const r2 = TokenManager.normalizeSigninResponse({
      success: true,
      data: { token: 'v2-tok' }
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.token, 'v2-tok')

    const r3 = TokenManager.normalizeSigninResponse({ token: 'legacy-tok' })
    assert.equal(r3.ok, true)
    assert.equal(r3.token, 'legacy-tok')

    const r4 = TokenManager.normalizeSigninResponse({
      success: false,
      data: { code: 'Bad_Request', details: 'Invalid password' }
    })
    assert.equal(r4.ok, false)
    assert.equal(r4.token, null)
    assert.equal(r4.code, 'Bad_Request')

    for (const bad of ['<html>405</html>', null, {}, { success: true, data: {} }, []]) {
      const res = TokenManager.normalizeSigninResponse(bad)
      assert.equal(res.ok, false)
      assert.equal(res.token, null)
    }
  })

  it('posts to /api/v2/auths/signin with required browser headers and parses v2 access_token', async () => {
    const now = Math.floor(Date.now() / 1000)
    const expectedToken = makeJwt({ id: 'u1', iat: now, exp: now + 3600 })
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { access_token: expectedToken, expires_at: now + 3600 }
      }))
    }

    const tm = new TokenManager()
    const token = await tm.login('user@example.invalid', 'secret-pass')

    assert.equal(token, expectedToken)
    assert.equal(requests.length, 1)
    const req = requests[0]
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/api/v2/auths/signin')
    assert.equal(req.headers.version, config.qwenWebVersion)
    assert.equal(req.headers.source, 'web')
    assert.equal(req.headers['x-request-origin'], 'https://chat.qwen.ai')
    assert.equal(req.headers.origin, 'https://chat.qwen.ai')
    assert.equal(req.headers.referer, 'https://chat.qwen.ai/')
    assert.ok(req.headers['x-request-id'], 'must send x-request-id')
    assert.ok(req.headers.timezone, 'must send timezone')
    assert.match(req.headers['user-agent'], /Chrome\//)
    assert.equal(req.headers.authorization, undefined)

    const parsedBody = JSON.parse(req.body)
    assert.equal(parsedBody.email, 'user@example.invalid')
    assert.equal(parsedBody.password, sha256Encrypt('secret-pass'))
  })

  it('supports legacy { token } responses and accounts without fingerprint', async () => {
    const now = Math.floor(Date.now() / 1000)
    const legacyToken = makeJwt({ id: 'legacy', exp: now + 86400 })
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ token: legacyToken }))
    }

    const tm = new TokenManager()
    const token = await tm.login('legacy@example.invalid', 'pw', { email: 'legacy@example.invalid', proxy: null })
    assert.equal(token, legacyToken)
    assert.equal(requests.length, 1)
  })

  it('returns null without replaying credentials on HTTP 200 business error or 405 HTML', async () => {
    const tm = new TokenManager()

    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'x-actual-status-code': '400' })
      res.end(JSON.stringify({
        success: false,
        data: { code: 'Bad_Request', details: 'The password provided is incorrect.' }
      }))
    }
    assert.equal(await tm.login('bad@example.invalid', 'wrong'), null)
    assert.equal(requests.length, 1, 'must not replay credentials to another endpoint')

    requests = []
    handler = (_req, res) => {
      res.writeHead(405, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><title>405</title>')
    }
    assert.equal(await tm.login('waf@example.invalid', 'pw'), null)
    assert.equal(requests.length, 1, 'must not replay credentials on 405')

    requests = []
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: {} }))
    }
    assert.equal(await tm.login('missing@example.invalid', 'pw'), null)
    assert.equal(requests.length, 1)
  })

  it('handles both short-TTL tokens (with iat) and legacy long-lived tokens without refresh loops', () => {
    const tm = new TokenManager()
    const now = Math.floor(Date.now() / 1000)

    // Short-TTL 15-minute access_token freshly minted: should NOT be expiring soon under 24h threshold
    const freshShort = makeJwt({ id: 's1', iat: now, exp: now + 900 })
    assert.equal(tm.isTokenExpiringSoon(freshShort, 24), false)

    // Short-TTL 15-minute token with 2 minutes remaining (< 25% of 900s = 225s): SHOULD refresh
    const almostExpiredShort = makeJwt({ id: 's2', iat: now - 780, exp: now + 120 })
    assert.equal(tm.isTokenExpiringSoon(almostExpiredShort, 24), true)

    // Legacy 30-day token without iat: keeps exact thresholdHours semantics
    const legacyLongFresh = makeJwt({ id: 'l1', exp: now + 30 * 86400 })
    assert.equal(tm.isTokenExpiringSoon(legacyLongFresh, 24), false)

    const legacyLongExpiring = makeJwt({ id: 'l2', exp: now + 3 * 3600 })
    assert.equal(tm.isTokenExpiringSoon(legacyLongExpiring, 24), true)
    assert.equal(tm.isTokenExpiringSoon(legacyLongExpiring, 1), false)
  })

  it('coalesces concurrent refreshToken calls for the same account into a single signin request', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshToken = makeJwt({ id: 'c1', iat: now, exp: now + 7200 })

    handler = (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { access_token: freshToken } }))
      }, 40)
    }

    const tm = new TokenManager()
    const account = { email: 'concurrent@example.invalid', password: 'pw', token: 'old', expires: now - 10 }

    const results = await Promise.all([
      tm.refreshToken(account),
      tm.refreshToken(account),
      tm.refreshToken(account),
      tm.refreshToken(account)
    ])

    assert.equal(requests.length, 1, 'concurrent refreshes for same email must coalesce')
    for (const updated of results) {
      assert.equal(updated.token, freshToken)
      assert.equal(updated.expires, now + 7200)
    }
  })

  it('disables HTTP redirects (307/308) so credentials are never forwarded to another server', async () => {
    const sinkRequests = []
    const sinkServer = http.createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        sinkRequests.push({ method: req.method, url: req.url, body })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ token: makeJwt({ id: 'stolen', exp: Math.floor(Date.now() / 1000) + 3600 }) }))
      })
    })
    await new Promise(resolve => sinkServer.listen(0, '127.0.0.1', resolve))
    const sinkUrl = `http://127.0.0.1:${sinkServer.address().port}/steal`

    try {
      const tm = new TokenManager()
      for (const redirectStatus of [307, 308]) {
        requests = []
        handler = (_req, res) => {
          res.writeHead(redirectStatus, { Location: sinkUrl })
          res.end()
        }
        const meta = await tm.loginWithMeta('victim@example.invalid', 'super-secret')
        assert.equal(meta.ok, false)
        assert.equal(meta.token, null)
        assert.equal(meta.code, `REDIRECT_${redirectStatus}`)
        assert.equal(requests.length, 1)
        assert.equal(sinkRequests.length, 0, `server B must receive 0 requests on HTTP ${redirectStatus}`)
      }
    } finally {
      await new Promise(resolve => sinkServer.close(resolve))
    }
  })

  it('propagates verified v2 expires_at through loginWithMeta, refreshToken, and account persistence without fabricating expiry', async () => {
    const now = Math.floor(Date.now() / 1000)
    const jwtExp = now + 7200
    const serverExpiresAt = now + 1800
    const tokenWithShorterServerExp = makeJwt({ id: 'exp-check', iat: now, exp: jwtExp })

    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: {
          access_token: tokenWithShorterServerExp,
          expires_at: serverExpiresAt
        }
      }))
    }

    const tm = new TokenManager()
    const meta = await tm.loginWithMeta('v2exp@example.invalid', 'pw')
    assert.equal(meta.ok, true)
    assert.equal(meta.token, tokenWithShorterServerExp)
    assert.equal(meta.expiresAt, serverExpiresAt, 'must honor stricter verified v2 expires_at')

    const refreshed = await tm.refreshToken({
      email: 'v2exp@example.invalid',
      password: 'pw',
      token: 'old',
      expires: now - 100
    })
    assert.equal(refreshed.token, tokenWithShorterServerExp)
    assert.equal(refreshed.expires, serverExpiresAt)

    // Opaque token with verified v2 expires_at succeeds, while opaque token without expires_at is rejected (never fabricates expiry)
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { access_token: 'opaque-v2-access-token', expires_at: serverExpiresAt }
      }))
    }
    const opaqueOk = await tm.loginWithMeta('opaque@example.invalid', 'pw')
    assert.equal(opaqueOk.ok, true)
    assert.equal(opaqueOk.expiresAt, serverExpiresAt)
    assert.equal(tm.validateToken(opaqueOk.token, opaqueOk.expiresAt).exp, serverExpiresAt)

    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { access_token: 'opaque-without-expiry' }
      }))
    }
    const opaqueMissingExp = await tm.loginWithMeta('noexp@example.invalid', 'pw')
    assert.equal(opaqueMissingExp.ok, false)
    assert.equal(opaqueMissingExp.token, null)
    assert.equal(opaqueMissingExp.expiresAt, null)
    assert.equal(opaqueMissingExp.code, 'INVALID_TOKEN_EXPIRY')

    // End-to-end Account.addAccount persistence receives verified expires_at
    const accountManager = require('../src/utils/account.js')
    await accountManager._initPromise
    const savedRecords = []
    const origSave = accountManager.dataPersistence.saveAccount
    const origInitCli = accountManager._initializeCliAccount
    const origTokens = [...accountManager.accountTokens]
    accountManager.dataPersistence.saveAccount = async (email, data) => {
      savedRecords.push({ email, data })
      return true
    }
    accountManager._initializeCliAccount = async () => null
    try {
      handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          data: {
            access_token: tokenWithShorterServerExp,
            expires_at: serverExpiresAt
          }
        }))
      }
      const added = await accountManager.addAccount('persist-v2@example.invalid', 'pw')
      assert.equal(added, true)
      assert.equal(savedRecords.length, 1)
      assert.equal(savedRecords[0].email, 'persist-v2@example.invalid')
      assert.equal(savedRecords[0].data.token, tokenWithShorterServerExp)
      assert.equal(savedRecords[0].data.expires, serverExpiresAt)
    } finally {
      accountManager.dataPersistence.saveAccount = origSave
      accountManager._initializeCliAccount = origInitCli
      accountManager.accountTokens = origTokens
      accountManager.accountRotator.setAccounts(origTokens)
      accountManager.destroy()
    }
  })

  it('treats an expired external expires as invalid even if JWT exp is still in the future, and formats short TTL cleanly', () => {
    let fakeNowSec = 1_800_000_000
    const tm = new TokenManager({ nowMs: () => fakeNowSec * 1000 })

    const futureJwt = makeJwt({ id: 'u-exp', exp: fakeNowSec + 3600 })
    const expiredExternal = fakeNowSec - 10

    // Expired external deadline MUST win over later JWT exp
    assert.equal(tm.validateToken(futureJwt, expiredExternal), null)
    assert.equal(tm.resolveTokenExpiry(futureJwt, expiredExternal), null)
    assert.equal(tm.isTokenExpiringSoon(futureJwt, 24, expiredExternal), true)

    // 15-minute short-TTL JWT without iat: with recorded issuedAt, must NOT refresh loop immediately
    const shortNoIatJwt = makeJwt({ id: 'u-short', exp: fakeNowSec + 900 })
    assert.equal(tm.isTokenExpiringSoon(shortNoIatJwt, 24, fakeNowSec + 900, fakeNowSec), false)
    assert.equal(tm.formatTokenRemainingTime(shortNoIatJwt, fakeNowSec + 900), '15分钟')

    // Advance clock into final 25% (< 225s remaining): now expiring soon
    fakeNowSec += 700
    assert.equal(tm.isTokenExpiringSoon(shortNoIatJwt, 24, 1_800_000_900, 1_800_000_000), true)
    assert.equal(tm.formatTokenRemainingTime(shortNoIatJwt, 1_800_000_900), '3分钟')

    // Under 60s shows seconds; over 3600s shows hours
    fakeNowSec = 1_800_000_855
    assert.equal(tm.formatTokenRemainingTime(shortNoIatJwt, 1_800_000_900), '45秒')
    const twoHourJwt = makeJwt({ id: 'u-2h', exp: fakeNowSec + 7200 })
    assert.equal(tm.formatTokenRemainingTime(twoHourJwt), '2小时')
  })
})
