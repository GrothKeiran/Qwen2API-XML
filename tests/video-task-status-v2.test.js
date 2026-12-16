const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

process.env.API_KEY = process.env.API_KEY || 'test-only-key'
process.env.ENABLE_FILE_LOG = 'false'

const config = require('../src/config/index.js')
const {
  normalizeTaskStatusResponse,
  getVideoTaskStatus,
  resolveVideoResultContentUrl
} = require('../src/controllers/chat.image.video.js')

describe('video task status v2 migration & polling behavior', () => {
  let server
  let baseUrl
  let requests = []
  let handler = null
  let origChatUrl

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
    origChatUrl = config.qwenChatProxyUrl
    config.qwenChatProxyUrl = baseUrl
  })

  afterEach(() => {
    config.qwenChatProxyUrl = origChatUrl
  })

  it('normalizes v2 nested and v1 flat task status payloads cleanly', () => {
    const v2Ok = normalizeTaskStatusResponse({
      success: true,
      data: { task_status: 'success', content: 'https://cdn.example.invalid/video.mp4' }
    })
    assert.deepEqual(v2Ok, {
      status: 'success',
      contentUrl: 'https://cdn.example.invalid/video.mp4',
      failed: false,
      errorMessage: null
    })

    const v1Ok = normalizeTaskStatusResponse({
      task_status: 'success',
      video_url: 'https://cdn.example.invalid/legacy.mp4'
    })
    assert.equal(v1Ok.contentUrl, 'https://cdn.example.invalid/legacy.mp4')
    assert.equal(v1Ok.failed, false)

    const running = normalizeTaskStatusResponse({
      success: true,
      data: { task_status: 'running' }
    })
    assert.equal(running.status, 'running')
    assert.equal(running.contentUrl, null)
    assert.equal(running.failed, false)

    const failed = normalizeTaskStatusResponse({
      success: true,
      data: { task_status: 'failed', error_msg: 'render error' }
    })
    assert.equal(failed.failed, true)
    assert.equal(failed.errorMessage, 'render error')

    const rejected = normalizeTaskStatusResponse({
      success: false,
      data: { code: 'Bad_Request', details: 'task rejected' }
    })
    assert.equal(rejected.failed, true)
    assert.equal(rejected.errorMessage, 'task rejected')
  })

  it('queries GET /api/v2/task/status/<id> first with Version and x-request-id headers', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { task_status: 'success', content: 'https://cdn.example.invalid/v2.mp4' }
      }))
    }

    const url = await getVideoTaskStatus('task-123', 'tok-video')
    assert.equal(url, 'https://cdn.example.invalid/v2.mp4')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/api/v2/task/status/task-123')
    assert.equal(requests[0].headers.version, config.qwenWebVersion)
    assert.equal(requests[0].headers.authorization, 'Bearer tok-video')
    assert.ok(requests[0].headers['x-request-id'])
  })

  it('remembers legacy /api/v1/tasks/status/<id> fallback across polls after a 404/405', async () => {
    let v1Polls = 0
    handler = (req, res) => {
      if (req.url === '/api/v2/task/status/task-legacy') {
        res.writeHead(404).end('not found')
        return
      }
      if (req.url === '/api/v1/tasks/status/task-legacy') {
        v1Polls += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (v1Polls < 3) {
          res.end(JSON.stringify({ task_status: 'running' }))
        } else {
          res.end(JSON.stringify({ task_status: 'success', content: 'https://cdn.example.invalid/v1.mp4' }))
        }
      }
    }

    const url = await resolveVideoResultContentUrl(
      { data: { task_id: 'task-legacy' } },
      'tok-video',
      null,
      { maxAttempts: 5, pollDelayMs: 0 }
    )
    assert.equal(url, 'https://cdn.example.invalid/v1.mp4')
    // Only ONE probe hit v2 (got 404); polls 1..3 all went to v1 without hitting v2 again
    assert.deepEqual(requests.map(r => r.url), [
      '/api/v2/task/status/task-legacy',
      '/api/v1/tasks/status/task-legacy',
      '/api/v1/tasks/status/task-legacy',
      '/api/v1/tasks/status/task-legacy'
    ])
  })

  it('does NOT fall back to v1 on 401/403/429 and terminates polling immediately on failed status', async () => {
    for (const status of [401, 403, 429]) {
      requests = []
      handler = (_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'denied' }))
      }
      const resUrl = await getVideoTaskStatus('task-denied', 'tok-video')
      assert.equal(resUrl, null)
      assert.deepEqual(requests.map(r => r.url), ['/api/v2/task/status/task-denied'])
    }

    requests = []
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: { task_status: 'failed', error_msg: 'content policy blocked' }
      }))
    }
    await assert.rejects(
      resolveVideoResultContentUrl(
        { data: { task_id: 'task-fail' } },
        'tok-video',
        null,
        { maxAttempts: 10, pollDelayMs: 0 }
      ),
      (err) => err && err.status === 502 && /content policy blocked/.test(err.error)
    )
    assert.equal(requests.length, 1, 'must stop polling immediately when task reports failed')
  })
})
