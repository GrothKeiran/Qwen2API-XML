const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')
const accountManager = require('../src/utils/account.js')
const AccountRotator = require('../src/utils/account-rotator.js')

const makeJwt = (payload) => [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify(payload)).toString('base64url'),
  'stub-sig'
].join('.')

describe('Account refresh consistency, rotator sync, and short-TTL scheduler', () => {
  let origSaveMode
  let origAutoRefresh
  let origAutoRefreshInterval
  let origSaveAccount
  let origRefreshToken
  let origDelay
  let origAccounts
  let origRotator

  beforeEach(async () => {
    await accountManager._initPromise
    origSaveMode = config.dataSaveMode
    origAutoRefresh = config.autoRefresh
    origAutoRefreshInterval = config.autoRefreshInterval
    origSaveAccount = accountManager.dataPersistence.saveAccount
    origRefreshToken = accountManager.tokenManager.refreshToken
    origDelay = accountManager._delay
    origAccounts = [...accountManager.accountTokens]
    origRotator = accountManager.accountRotator

    accountManager.isInitialized = true
    accountManager._delay = async () => {}
    accountManager._inFlightAccountRefreshes.clear()
    accountManager._autoRefreshRunning = false
    accountManager.accountRotator = new AccountRotator()
  })

  afterEach(() => {
    config.dataSaveMode = origSaveMode
    config.autoRefresh = origAutoRefresh
    config.autoRefreshInterval = origAutoRefreshInterval
    accountManager.dataPersistence.saveAccount = origSaveAccount
    accountManager.tokenManager.refreshToken = origRefreshToken
    accountManager._delay = origDelay
    accountManager.accountTokens = origAccounts
    accountManager.accountRotator = origRotator
    accountManager.accountRotator.setAccounts(origAccounts)
    accountManager.destroy()
  })

  it('keeps accountTokens and accountRotator pointing to the exact same object after manual refreshes of 3 accounts', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const accounts = ['a@example.invalid', 'b@example.invalid', 'c@example.invalid'].map((email, idx) => ({
      email,
      password: 'pw',
      token: makeJwt({ id: `old-${idx}`, exp: now + 60 }),
      expires: now + 60,
      proxy: idx === 1 ? 'http://127.0.0.1:8080' : null,
      stats: { chat: { input: 100 + idx, output: 50 }, cli: { calls: 0, input: 0, output: 0 } },
      cli_info: idx === 0 ? { access_token: 'cli-keep' } : null
    }))

    accountManager.accountTokens = [...accounts]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)
    // Pre-populate rotator runtime metadata that must survive token refresh
    accountManager.accountRotator.lastUsedTimes.set('a@example.invalid', 123456)
    accountManager.accountRotator.quotaCooldownUntil.set('c@example.invalid', Date.now() + 600_000)

    const saved = []
    accountManager.dataPersistence.saveAccount = async (email, data) => {
      saved.push({ email, data })
      return true
    }
    accountManager.tokenManager.refreshToken = async (acc) => ({
      ...acc,
      token: makeJwt({ id: `new-${acc.email}`, exp: now + 900 }),
      expires: now + 900,
      _tokenIssuedAt: now
    })

    for (const acc of accounts) {
      const ok = await accountManager.refreshAccountToken(acc.email)
      assert.equal(ok, true)
    }

    assert.equal(saved.length, 3)
    for (let i = 0; i < accounts.length; i++) {
      const email = accounts[i].email
      const fromManager = accountManager.accountTokens[i]
      const fromRotator = accountManager.accountRotator.accounts[i]
      assert.strictEqual(fromManager, accounts[i], 'must preserve account object identity')
      assert.strictEqual(fromRotator, fromManager, 'rotator must share exact same object reference')
      assert.equal(fromManager.expires, now + 900)
      assert.equal(accountManager.getAccountByToken(fromManager.token), fromManager)
      if (email !== 'c@example.invalid') {
        assert.strictEqual(accountManager.getAccountByEmail(email), fromManager)
      }
    }

    // Preserved stats, cli_info, proxy, lastUsedTimes, and quotaCooldownUntil
    assert.equal(accounts[0].stats.chat.input, 100)
    assert.equal(accounts[0].cli_info.access_token, 'cli-keep')
    assert.equal(accounts[1].proxy, 'http://127.0.0.1:8080')
    assert.ok(accountManager.accountRotator.quotaCooldownUntil.has('c@example.invalid'))
    // Next getAccount() sees fresh tokens (never old tokens)
    const picked = accountManager.getAccount()
    assert.ok(picked.expires === now + 900)

    // Subsequent autoRefreshTokens early return leaves no stale object in rotator
    const count = await accountManager.autoRefreshTokens(24)
    assert.equal(count, 0)
    assert.strictEqual(accountManager.accountRotator.accounts[0], accountManager.accountTokens[0])
  })

  it('makes the first refreshed account visible immediately while the second is still refreshing', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const acc1 = { email: 'first@example.invalid', password: 'pw', token: makeJwt({ id: '1', exp: now - 10 }), expires: now - 10 }
    const acc2 = { email: 'second@example.invalid', password: 'pw', token: makeJwt({ id: '2', exp: now - 10 }), expires: now - 10 }
    accountManager.accountTokens = [acc1, acc2]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)

    let releaseSecond
    const secondGate = new Promise(resolve => { releaseSecond = resolve })
    let secondStarted
    const secondStartedPromise = new Promise(resolve => { secondStarted = resolve })

    accountManager.dataPersistence.saveAccount = async () => true
    let notifyCount = 0
    const unsub = accountManager.onAuthStateChange(() => { notifyCount += 1 })

    accountManager.tokenManager.refreshToken = async (acc) => {
      if (acc.email === 'first@example.invalid') {
        return { ...acc, token: makeJwt({ id: '1-new', exp: now + 900 }), expires: now + 900, _tokenIssuedAt: now }
      }
      secondStarted()
      await secondGate
      return { ...acc, token: makeJwt({ id: '2-new', exp: now + 900 }), expires: now + 900, _tokenIssuedAt: now }
    }

    try {
      const batchPromise = accountManager.autoRefreshTokens(24)
      await secondStartedPromise

      // Before second finishes, first is ALREADY updated in rotator and notified
      assert.equal(accountManager.accountRotator.accounts[0].expires, now + 900)
      assert.equal(notifyCount, 1)

      releaseSecond()
      const refreshedCount = await batchPromise
      assert.equal(refreshedCount, 2)
      assert.equal(accountManager.accountRotator.accounts[1].expires, now + 900)
      assert.equal(notifyCount, 2)
    } finally {
      unsub()
    }
  })

  it('does not resurrect or persist an account deleted during an in-flight refresh', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const acc = { email: 'transient@example.invalid', password: 'pw', token: makeJwt({ id: 't', exp: now - 5 }), expires: now - 5 }
    accountManager.accountTokens = [acc]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)

    let saveCalls = 0
    accountManager.dataPersistence.saveAccount = async () => { saveCalls += 1; return true }

    let releaseRefresh
    const gate = new Promise(resolve => { releaseRefresh = resolve })
    accountManager.tokenManager.refreshToken = async (a) => {
      await gate
      return { ...a, token: makeJwt({ id: 't-new', exp: now + 900 }), expires: now + 900, _tokenIssuedAt: now }
    }

    const refreshPromise = accountManager.refreshAccountToken(acc.email)
    // Delete account while refresh is in flight
    await accountManager.removeAccount(acc.email)
    releaseRefresh()

    const result = await refreshPromise
    assert.equal(result, false)
    assert.equal(saveCalls, 0, 'must never persist a deleted account')
    assert.equal(accountManager.accountTokens.length, 0, 'must never resurrect deleted account')
    assert.equal(accountManager.accountRotator.accounts.length, 0)
  })

  it('coalesces concurrent manual and scheduled refreshes so saveAccount and notifications fire only once', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const acc = { email: 'race@example.invalid', password: 'pw', token: makeJwt({ id: 'r', exp: now - 5 }), expires: now - 5 }
    accountManager.accountTokens = [acc]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)

    let upstreamCalls = 0
    let saveCalls = 0
    let notifyCalls = 0
    const unsub = accountManager.onAuthStateChange(() => { notifyCalls += 1 })
    accountManager.dataPersistence.saveAccount = async () => { saveCalls += 1; return true }
    accountManager.tokenManager.refreshToken = async (a) => {
      upstreamCalls += 1
      await new Promise(resolve => setTimeout(resolve, 25))
      return { ...a, token: makeJwt({ id: 'r-new', exp: now + 900 }), expires: now + 900, _tokenIssuedAt: now }
    }

    try {
      const [manual1, manual2, autoCount] = await Promise.all([
        accountManager.refreshAccountToken(acc.email),
        accountManager.refreshAccountToken(acc.email),
        accountManager.autoRefreshTokens(24)
      ])
      assert.equal(manual1, true)
      assert.equal(manual2, true)
      assert.equal(autoCount, 1)
      assert.equal(upstreamCalls, 1)
      assert.equal(saveCalls, 1)
      assert.equal(notifyCalls, 1)
    } finally {
      unsub()
    }
  })

  it('does not falsely report success when persistence returns false in file mode', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const oldToken = makeJwt({ id: 'old', exp: now + 100 })
    const acc = { email: 'diskfail@example.invalid', password: 'pw', token: oldToken, expires: now + 100 }
    accountManager.accountTokens = [acc]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)

    accountManager.dataPersistence.saveAccount = async () => false
    accountManager.tokenManager.refreshToken = async (a) => ({
      ...a,
      token: makeJwt({ id: 'new', exp: now + 900 }),
      expires: now + 900,
      _tokenIssuedAt: now
    })

    const ok = await accountManager.refreshAccountToken(acc.email)
    assert.equal(ok, false)
    assert.equal(acc.token, oldToken, 'in-memory token must remain unchanged when persistence fails')
    assert.equal(acc.expires, now + 100)
  })

  it('supports explicit admin force refresh even for fresh 15-minute short-TTL tokens without iat', async () => {
    config.dataSaveMode = 'file'
    const now = Math.floor(Date.now() / 1000)
    const freshShortToken = makeJwt({ id: 'short-no-iat', exp: now + 900 })
    const acc = {
      email: 'short@example.invalid',
      password: 'pw',
      token: freshShortToken,
      expires: now + 900,
      _tokenIssuedAt: now
    }
    accountManager.accountTokens = [acc]
    accountManager.accountRotator.setAccounts(accountManager.accountTokens)

    let refreshCalls = 0
    accountManager.dataPersistence.saveAccount = async () => true
    accountManager.tokenManager.refreshToken = async (a) => {
      refreshCalls += 1
      return { ...a, token: makeJwt({ id: 'forced-new', exp: now + 900 }), expires: now + 900, _tokenIssuedAt: now }
    }

    // Normal threshold check MUST NOT trigger a refresh loop for a fresh 15-min token
    assert.equal(accountManager.getAccountsNeedingRefresh(24).length, 0)
    assert.equal(await accountManager.autoRefreshTokens(24), 0)
    assert.equal(refreshCalls, 0)

    // Explicit force:true MUST refresh all accounts regardless of adaptive short-TTL cap
    assert.equal(await accountManager.autoRefreshTokens(24, { force: true }), 1)
    assert.equal(refreshCalls, 1)
    assert.notEqual(acc.token, freshShortToken)
  })

  it('reconfigures and clears the auto-refresh scheduler dynamically', () => {
    config.autoRefresh = true
    config.autoRefreshInterval = 3600
    accountManager.configureAutoRefreshScheduler()
    assert.ok(accountManager.refreshInterval, 'scheduler should be active when enabled')

    config.autoRefresh = false
    accountManager.configureAutoRefreshScheduler()
    assert.equal(accountManager.refreshInterval, null, 'scheduler should stop when disabled')
  })
})
