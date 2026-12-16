const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_FILE_LOG = 'false'
process.env.AGENT_TURN_MAX_ATTEMPTS = '1'

const config = require('../src/config/index.js')
const { logger } = require('../src/utils/logger.js')
const {
  generateChatID,
  classifyCreateChatResponse,
  sendChatRequest
} = require('../src/utils/request.js')

describe('generateChatID observability & single-attempt completion budget on 401', () => {
  let server
  let baseUrl
  let requests = []
  let handler = null
  let origChatUrl
  let origLoggerError
  let errorLogs = []

  before(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body })
        if (handler) {
          handler(req, res, body)
        } else {
          res.writeHead(404).end('not found')
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`
  })

  after(async () => {
    await new Promise(resolve => server.close(resolve))
    try { require('../src/utils/account.js').destroy() } catch (_) {}
  })

  beforeEach(() => {
    requests = []
    handler = null
    errorLogs = []
    origChatUrl = config.qwenChatProxyUrl
    origLoggerError = logger.error
    config.qwenChatProxyUrl = baseUrl
    logger.error = (msg, ...rest) => {
      errorLogs.push(String(msg))
      return origLoggerError.call(logger, msg, ...rest)
    }
  })

  afterEach(() => {
    config.qwenChatProxyUrl = origChatUrl
    logger.error = origLoggerError
  })

  it('classifies valid chat id, business rejection, auth rejection, and missing chat id', () => {
    assert.deepEqual(
      classifyCreateChatResponse({ success: true, data: { id: 'chat-42' } }, 200),
      { ok: true, chatId: 'chat-42', kind: null, code: null, httpStatus: 200 }
    )
    assert.deepEqual(
      classifyCreateChatResponse({ success: false, data: { code: 'unauthorized', details: 'secret-raw' } }, 200),
      { ok: false, chatId: null, kind: 'auth', code: 'unauthorized', httpStatus: 200 }
    )
    assert.deepEqual(
      classifyCreateChatResponse({ success: false, data: { code: 'RateLimited' } }, 200),
      { ok: false, chatId: null, kind: 'business_rejected', code: 'RateLimited', httpStatus: 200 }
    )
    assert.deepEqual(
      classifyCreateChatResponse({ success: true, data: {} }, 200),
      { ok: false, chatId: null, kind: 'missing_chat_id', code: 'MISSING_CHAT_ID', httpStatus: 200 }
    )
  })

  it('logs sanitized code without leaking raw details or tokens and skips completion POST on chats/new failure', async () => {
    const account = { email: 'u@example.invalid', token: 'SUPER_SECRET_BEARER_TOKEN' }

    // 1. HTTP 200 business auth rejection
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: false,
        data: { code: 'unauthorized', details: 'RAW_UPSTREAM_SENSITIVE_DETAIL' }
      }))
    }
    const res1 = await sendChatRequest(
      { model: 'qwen3.8-max', messages: [{ role: 'user', content: 'hi' }] },
      { currentAccount: account }
    )
    assert.equal(res1.status, false)
    assert.deepEqual(requests.map(r => r.url), ['/api/v2/chats/new'])
    assert.ok(errorLogs.some(line => line.includes('code=unauthorized')))
    assert.ok(errorLogs.every(line => !line.includes('RAW_UPSTREAM_SENSITIVE_DETAIL') && !line.includes('SUPER_SECRET_BEARER_TOKEN')))

    // 2. HTTP 200 missing chat id
    requests = []
    errorLogs = []
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: {} }))
    }
    const chatId = await generateChatID(account.token, 'qwen3.8-max', account)
    assert.equal(chatId, null)
    assert.ok(errorLogs.some(line => line.includes('MISSING_CHAT_ID')))

    // 3. HTTP 401 on chats/new
    requests = []
    errorLogs = []
    handler = (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ detail: 'RAW_401_DETAIL' }))
    }
    const chatId401 = await generateChatID(account.token, 'qwen3.8-max', account)
    assert.equal(chatId401, null)
    assert.ok(errorLogs.some(line => line.includes('HTTP 401')))
    assert.ok(errorLogs.every(line => !line.includes('RAW_401_DETAIL')))
  })

  it('preserves single completion POST budget when /api/v2/chat/completions returns HTTP 401', async () => {
    const account = { email: 'c401@example.invalid', token: 'tok-401' }
    handler = (req, res) => {
      if (req.url === '/api/v2/chats/new') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { id: 'chat-ok-1' } }))
        return
      }
      if (req.url.startsWith('/api/v2/chat/completions')) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Unauthorized' }))
      }
    }

    const res = await sendChatRequest(
      { model: 'qwen3.8-max', messages: [{ role: 'user', content: 'hi' }] },
      { currentAccount: account }
    )
    assert.equal(res.status, false)
    const completionCalls = requests.filter(r => r.url.startsWith('/api/v2/chat/completions'))
    assert.equal(completionCalls.length, 1, 'HTTP 401 on completion must not trigger extra upstream POSTs')
  })
})
