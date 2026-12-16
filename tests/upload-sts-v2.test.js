const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')
const {
  requestStsToken,
  resolveOssEndpoint
} = require('../src/utils/upload.js')

const VALID_STS_DATA = {
  access_key_id: 'sts-ak-id',
  access_key_secret: 'sts-ak-secret',
  security_token: 'sts-sec-token',
  file_url: 'https://cdn.example.invalid/files/doc.txt',
  file_path: 'uploads/doc.txt',
  bucketname: 'qwen-test-bucket',
  region: 'oss-cn-hangzhou',
  endpoint: 'https://oss-accelerate.aliyuncs.com/',
  file_id: 'file-v2-1'
}

describe('upload STS v2 migration & endpoint validation', () => {
  let server
  let baseUrl
  let requests = []
  let handler = null
  let origChatUrl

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
    config.qwenChatProxyUrl = baseUrl
  })

  afterEach(() => {
    config.qwenChatProxyUrl = origChatUrl
  })

  it('resolves valid STS endpoint (URL or hostname), falls back to region, and rejects untrusted endpoints', () => {
    assert.equal(resolveOssEndpoint({ endpoint: 'https://oss-accelerate.aliyuncs.com/' }), 'oss-accelerate.aliyuncs.com')
    assert.equal(resolveOssEndpoint({ endpoint: 'oss-cn-shanghai.aliyuncs.com' }), 'oss-cn-shanghai.aliyuncs.com')
    assert.equal(resolveOssEndpoint({ endpoint: 'http://127.0.0.1:9000/' }), 'http://127.0.0.1:9000')
    assert.equal(resolveOssEndpoint({ region: 'oss-cn-hangzhou' }), 'oss-cn-hangzhou.aliyuncs.com')
    assert.equal(resolveOssEndpoint({}), '')

    assert.throws(() => resolveOssEndpoint({ endpoint: 'ftp://evil.example' }), /不受支持的 OSS endpoint 协议/)
    assert.throws(() => resolveOssEndpoint({ endpoint: 'https://user:pass@evil.example' }), /不受信任的 OSS endpoint/)
    assert.throws(() => resolveOssEndpoint({ endpoint: 'https://evil.example/steal' }), /不受信任的 OSS endpoint/)
  })

  it('calls POST /api/v2/files/getstsToken with full browser headers and uses STS endpoint', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: VALID_STS_DATA }))
    }

    const result = await requestStsToken('context.txt', 128, 'file', 'tok-123')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/api/v2/files/getstsToken')
    assert.equal(requests[0].headers.version, config.qwenWebVersion)
    assert.equal(requests[0].headers.source, 'web')
    assert.equal(requests[0].headers.authorization, 'Bearer tok-123')
    assert.equal(requests[0].headers.origin, baseUrl)
    assert.ok(requests[0].headers['x-request-id'])

    assert.equal(result.file_info.endpoint, 'oss-accelerate.aliyuncs.com')
    assert.equal(result.file_info.id, 'file-v2-1')
    assert.equal(result.credentials.access_key_id, 'sts-ak-id')
  })

  it('falls back once to /api/v1/files/getstsToken on 404 or 405', async () => {
    for (const status of [404, 405]) {
      requests = []
      handler = (req, res) => {
        if (req.url === '/api/v2/files/getstsToken') {
          res.writeHead(status).end('legacy only')
          return
        }
        if (req.url === '/api/v1/files/getstsToken') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          const legacyData = { ...VALID_STS_DATA }
          delete legacyData.endpoint
          res.end(JSON.stringify(legacyData))
        }
      }

      const result = await requestStsToken('legacy.txt', 64, 'file', 'tok-legacy')
      assert.deepEqual(requests.map(r => r.url), ['/api/v2/files/getstsToken', '/api/v1/files/getstsToken'])
      assert.equal(result.file_info.endpoint, 'oss-cn-hangzhou.aliyuncs.com')
      assert.notEqual(requests[0].headers['x-request-id'], requests[1].headers['x-request-id'])
    }
  })

  it('does NOT fall back to v1 on 401/403/429/business rejection and validates required fields', async () => {
    for (const status of [401, 403, 429]) {
      requests = []
      handler = (_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'denied' }))
      }
      await assert.rejects(requestStsToken('denied.txt', 64, 'file', 'tok-bad'))
      assert.deepEqual(requests.map(r => r.url), ['/api/v2/files/getstsToken'])
    }

    requests = []
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, data: { code: 'RateLimited', details: 'quota exceeded' } }))
    }
    await assert.rejects(requestStsToken('limit.txt', 64, 'file', 'tok-bad'), /quota exceeded/)
    assert.deepEqual(requests.map(r => r.url), ['/api/v2/files/getstsToken'])

    requests = []
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { access_key_id: 'only-one-field' } }))
    }
    await assert.rejects(requestStsToken('incomplete.txt', 64, 'file', 'tok-bad'), /STS响应数据不完整/)
  })
})
