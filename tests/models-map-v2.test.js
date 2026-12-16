const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')

// Stub accountManager before requiring models-map.js so this test never touches persistence
const accountPath = require.resolve('../src/utils/account.js')
const authListeners = new Set()
let stubAccounts = []
let getAccountCalls = 0
const accountStub = {
  accountTokens: stubAccounts,
  hasAvailableAccount() {
    return stubAccounts.some(a => Boolean(a?.token))
  },
  getAccount() {
    getAccountCalls += 1
    return stubAccounts.find(a => Boolean(a?.token)) || null
  },
  onAuthStateChange(fn) {
    authListeners.add(fn)
    return () => authListeners.delete(fn)
  },
  _setAccounts(next, notify = true) {
    stubAccounts = next
    this.accountTokens = stubAccounts
    if (notify) {
      for (const fn of authListeners) fn()
    }
  },
  destroy() {}
}
require.cache[accountPath] = { id: accountPath, filename: accountPath, loaded: true, exports: accountStub }

const {
  getLatestModels,
  invalidateModelsCache,
  normalizeModelsResponse
} = require('../src/models/models-map.js')

const GUEST_MODELS = [{ id: 'qwen3.7-plus' }, { id: 'qwen3.8-max' }]
const AUTH_MODELS = [{ id: 'qwen4-max' }, { id: 'qwen3.8-max' }, { id: 'qwen3.7-plus' }]

describe('models-map v2 migration & guest cache invalidation', () => {
  let server
  let baseUrl
  let requests = []
  let handler = null
  let origChatUrl
  let origTtl

  before(async () => {
    server = http.createServer((req, res) => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers
      })
      if (handler) {
        handler(req, res)
      } else {
        res.writeHead(404).end('not found')
      }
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
    getAccountCalls = 0
    origChatUrl = config.qwenChatProxyUrl
    origTtl = config.modelsCacheTtl
    config.qwenChatProxyUrl = baseUrl
    config.modelsCacheTtl = 3600
    accountStub._setAccounts([], true)
    invalidateModelsCache()
  })

  afterEach(() => {
    config.qwenChatProxyUrl = origChatUrl
    config.modelsCacheTtl = origTtl
    accountStub._setAccounts([], true)
    invalidateModelsCache()
  })

  it('normalizes v2 nested and v1 flat model lists while distinguishing business rejection', () => {
    assert.deepEqual(
      normalizeModelsResponse({ success: true, data: { data: GUEST_MODELS } }),
      { ok: true, models: GUEST_MODELS, reason: null }
    )
    assert.deepEqual(
      normalizeModelsResponse({ data: GUEST_MODELS }),
      { ok: true, models: GUEST_MODELS, reason: null }
    )
    const rejected = normalizeModelsResponse({
      success: false,
      data: { code: 'forbidden', details: 'denied' }
    })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'upstream_rejected')

    const bad = normalizeModelsResponse({ success: true, data: { unexpected: true } })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'incompatible_shape')
  })

  it('fetches guest models from /api/v2/models/ and immediately upgrades when an account is added', async () => {
    handler = (req, res) => {
      assert.equal(req.url, '/api/v2/models/')
      const isAuthed = Boolean(req.headers.authorization)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { data: isAuthed ? AUTH_MODELS : GUEST_MODELS }
      }))
    }

    // 1. First call without accounts -> guest list
    const first = await getLatestModels()
    assert.deepEqual(first.map(m => m.id), ['qwen3.7-plus', 'qwen3.8-max'])
    assert.equal(requests.length, 1)
    assert.equal(getAccountCalls, 0)

    // Warm guest cache hit must NOT call getAccount() or network
    const second = await getLatestModels()
    assert.deepEqual(second.map(m => m.id), ['qwen3.7-plus', 'qwen3.8-max'])
    assert.equal(requests.length, 1)
    assert.equal(getAccountCalls, 0)

    // 2. Account added while guest cache is still fresh -> immediately fetches authenticated list
    accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-a' }], true)
    const authed = await getLatestModels()
    assert.deepEqual(authed.map(m => m.id), ['qwen4-max', 'qwen3.8-max', 'qwen3.7-plus'])
    assert.equal(requests.length, 2)
    assert.equal(requests[1].headers.authorization, 'Bearer tok-a')
    assert.equal(getAccountCalls, 1)

    // 3. Subsequent authenticated cache hits must NOT advance getAccount()
    await getLatestModels()
    await getLatestModels()
    assert.equal(requests.length, 2)
    assert.equal(getAccountCalls, 1)
  })

  it('still invalidates guest cache when modelsCacheTtl=0 and when last account is deleted', async () => {
    config.modelsCacheTtl = 0
    handler = (req, res) => {
      const isAuthed = Boolean(req.headers.authorization)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { data: isAuthed ? AUTH_MODELS : GUEST_MODELS }
      }))
    }

    const guest = await getLatestModels()
    assert.equal(guest.length, 2)

    accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-a' }], true)
    const authed = await getLatestModels()
    assert.equal(authed[0].id, 'qwen4-max')

    // Deleting last account must not keep serving auth-only cached models
    accountStub._setAccounts([], true)
    const guestAgain = await getLatestModels()
    assert.deepEqual(guestAgain.map(m => m.id), ['qwen3.7-plus', 'qwen3.8-max'])
  })

  it('prevents an in-flight guest fetch from overwriting authenticated cache after login', async () => {
    let releaseGuest
    const guestGate = new Promise(resolve => { releaseGuest = resolve })

    handler = (req, res) => {
      if (!req.headers.authorization) {
        guestGate.then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { data: GUEST_MODELS } }))
        })
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { data: AUTH_MODELS } }))
    }

    const guestPromise = getLatestModels()
    // Ensure guest request has left the process
    await new Promise(resolve => setTimeout(resolve, 20))

    // Login completes before guest response arrives
    accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-a' }], true)
    const authed = await getLatestModels()
    assert.equal(authed[0].id, 'qwen4-max')

    // Now the stale guest fetch resolves
    releaseGuest()
    await guestPromise

    // Cache must still serve authenticated list, not overwritten by stale guest response
    const afterRace = await getLatestModels()
    assert.equal(afterRace[0].id, 'qwen4-max')
    assert.equal(requests.length, 2)
  })

  it('coalesces 10 concurrent identical-state requests into a single upstream call', async () => {
    accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-a' }], true)
    handler = (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { data: AUTH_MODELS } }))
      }, 30)
    }

    const all = await Promise.all(Array.from({ length: 10 }, () => getLatestModels()))
    assert.equal(requests.length, 1)
    assert.equal(getAccountCalls, 1)
    for (const list of all) {
      assert.equal(list[0].id, 'qwen4-max')
    }
  })

  it('falls back once to /api/models ONLY on 404/405/incompatible shape, never on 401/403/429/business error', async () => {
    // 1. 404 on v2 -> single fallback to /api/models
    handler = (req, res) => {
      if (req.url === '/api/v2/models/') {
        res.writeHead(404).end('not found')
        return
      }
      if (req.url === '/api/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: GUEST_MODELS }))
      }
    }
    const via404 = await getLatestModels(true)
    assert.equal(via404.length, 2)
    assert.deepEqual(requests.map(r => r.url), ['/api/v2/models/', '/api/models'])

    // 2. 401 / 403 / 429 / success:false must NOT fallback to /api/models
    for (const scenario of [
      { status: 401, body: { detail: 'Unauthorized' } },
      { status: 403, body: { detail: 'Forbidden' } },
      { status: 429, body: { detail: 'Rate limited' } },
      { status: 200, body: { success: false, data: { code: 'RateLimited', details: 'slow down' } } }
    ]) {
      requests = []
      invalidateModelsCache()
      handler = (req, res) => {
        res.writeHead(scenario.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(scenario.body))
      }
      const result = await getLatestModels(true)
      assert.deepEqual(result, [])
      assert.deepEqual(requests.map(r => r.url), ['/api/v2/models/'])
    }
  })

  it('returns stale same-bucket cache on refresh failure without extending cache TTL permanently', async () => {
    let shouldFail = false
    accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-a' }], true)
    handler = (_req, res) => {
      if (shouldFail) {
        res.writeHead(502).end('bad gateway')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { data: AUTH_MODELS } }))
    }

    config.modelsCacheTtl = 0.01 // 10ms TTL
    const initial = await getLatestModels()
    assert.equal(initial[0].id, 'qwen4-max')
    assert.equal(requests.length, 1)

    await new Promise(resolve => setTimeout(resolve, 25))
    shouldFail = true
    const onFail = await getLatestModels()
    assert.equal(onFail[0].id, 'qwen4-max', 'returns stale auth cache on transient error')
    assert.equal(requests.length, 2)

    // Next call after recovery MUST immediately retry (not locked out by a reset timestamp)
    shouldFail = false
    const recovered = await getLatestModels()
    assert.equal(recovered[0].id, 'qwen4-max')
    assert.equal(requests.length, 3)
  })

  it('discards mid-flight stale responses after invalidation while caching subsequent fetches cleanly and sanitizing error logs', async () => {
    const { logger } = require('../src/utils/logger.js')
    const origError = logger.error
    const logged = []
    logger.error = (msg, ...rest) => {
      logged.push(String(msg))
      return origError.call(logger, msg, ...rest)
    }

    try {
      accountStub._setAccounts([{ email: 'a@example.invalid', token: 'tok-old' }], true)
      let releaseFirst
      const firstGate = new Promise(resolve => { releaseFirst = resolve })
      let reqIdx = 0

      handler = (_req, res) => {
        reqIdx += 1
        if (reqIdx === 1) {
          firstGate.then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: { data: [{ id: 'stale-model' }] } }))
          })
          return
        }
        if (reqIdx === 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { data: AUTH_MODELS } }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: false,
          data: { code: 'unauthorized', details: 'RAW_SENSITIVE_DETAIL_TEXT' }
        }))
      }

      const firstPromise = getLatestModels()
      await new Promise(resolve => setTimeout(resolve, 20))

      // Invalidate mid-flight (simulating token refresh completing while request 1 is in flight)
      invalidateModelsCache()
      const fresh = await getLatestModels()
      assert.equal(fresh[0].id, 'qwen4-max')

      // Stale request 1 now resolves -> must NOT overwrite fresh cache
      releaseFirst()
      await firstPromise
      const cached = await getLatestModels()
      assert.equal(cached[0].id, 'qwen4-max')
      assert.equal(requests.length, 2, 'subsequent call must hit newly populated cache')

      // Error logging must carry sanitized HTTP status + code and NEVER leak raw details
      invalidateModelsCache()
      const failed = await getLatestModels()
      assert.deepEqual(failed, [])
      assert.ok(logged.some(line => line.includes('HTTP 200') && line.includes('code=unauthorized')))
      assert.ok(logged.every(line => !line.includes('RAW_SENSITIVE_DETAIL_TEXT')))
    } finally {
      logger.error = origError
    }
  })
})
