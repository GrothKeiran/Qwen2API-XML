'use strict';

process.env.API_KEY = 'sk-test-xml-protocol';
process.env.DATA_SAVE_MODE = 'none';
process.env.ACCOUNTS = '';
process.env.LEGACY_REASONING_IN_CONTENT = 'false';
process.env.LOG_LEVEL = 'error';
process.env.ENABLE_FILE_LOG = 'false';
process.env.AGENT_TURN_MAX_ATTEMPTS = '1';
process.env.FORCE_DISABLE_WEB_TOOLS_WHEN_AGENT = 'true';
process.env.FALLBACK_CLEANER_ENABLED = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const config = require('../src/config/index.js');
// Keep this test file strictly offline (matches all other offline suites in tests/):
// chat-helpers.js destructures getLatestModels at require time, so stub models-map first.
const modelsMapPath = require.resolve('../src/models/models-map.js');
require.cache[modelsMapPath] = {
  id: modelsMapPath,
  filename: modelsMapPath,
  loaded: true,
  exports: {
    getLatestModels: async () => { throw new Error('offline test: no model fetch'); },
    getDefaultModelByChatType: async () => null,
    invalidateModelsCache: () => {}
  }
};
const {
  buildToolSystemPrompt,
  foldToolMessages,
  parseToolCallsFromText,
  createToolCallStreamParser,
  parseXmlToolCallBlock
} = require('../src/utils/tool-prompt.js');
const { coerceAndValidateToolCall } = require('../src/utils/tool-schema.js');
const { buildToolTailAnchor } = require('../src/utils/agent-turn.js');
const { buildUpstreamFeatureConfig } = require('../src/utils/chat-helpers.js');
const { processRequestBody } = require('../src/middlewares/chat-middleware.js');
const {
  handleStreamResponse,
  handleNonStreamResponse,
  handleChatCompletion
} = require('../src/controllers/chat.js');
const {
  buildInternalRequest,
  handleAnthropicStream,
  handleAnthropicNonStream,
  handleAnthropicMessages
} = require('../src/controllers/anthropic.js');
const axios = require('axios');
const { externalizeOversizedAgentContext } = require('../src/utils/request.js');
const { createContextPrefixCache } = require('../src/utils/context-prefix-cache.js');
const { runOpenAIAgentTurn } = require('../src/utils/openai-agent-runtime.js');
const accountManager = require('../src/utils/account.js');
const {
  shouldTriggerFallbackCleaner,
  cleanToolCallsWithFallback,
  FALLBACK_RESPONSE_SCHEMA
} = require('../src/lib/fallbackCleaner.js');

test.after(() => {
  try { require('../src/utils/account.js').destroy(); } catch (_) {}
});

const SAMPLE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write raw source code to a file on disk',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Target file path' },
          content: { type: 'string', description: 'Raw file contents' },
          overwrite: { type: 'boolean', description: 'Overwrite existing file' },
          mode: { type: 'integer', description: 'POSIX file mode' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'query_items',
      description: 'Query items with filters and tags',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max items' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tag filters' },
          filter: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              priority: { type: 'integer' }
            },
            required: ['status']
          }
        },
        required: ['limit', 'tags', 'filter']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Execute a shell command',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command' }
        },
        required: ['command']
      }
    }
  }
];

const SAMPLE_TOOL_SCHEMAS = Object.fromEntries(
  SAMPLE_TOOLS.map(t => [t.function.name, t.function.parameters])
);
const SAMPLE_ALLOWED_NAMES = SAMPLE_TOOLS.map(t => t.function.name);

const sseFrame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
const sseStop = () => sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';

const createMockRes = () => ({
  statusCode: 200,
  headers: {},
  headersSent: false,
  writableEnded: false,
  destroyed: false,
  chunks: [],
  body: null,
  set(h) { Object.assign(this.headers, h); return this; },
  status(code) { this.statusCode = code; return this; },
  flushHeaders() { this.headersSent = true; },
  write(chunk) {
    this.headersSent = true;
    this.chunks.push(String(chunk));
    return true;
  },
  end(chunk = '') {
    if (chunk) this.chunks.push(String(chunk));
    this.writableEnded = true;
  },
  json(payload) {
    this.headersSent = true;
    this.body = payload;
    this.writableEnded = true;
    return this;
  },
  get output() { return this.chunks.join(''); }
});

const parseOpenAISSE = (raw) => raw
  .split('\n\n')
  .filter(block => block.startsWith('data: {'))
  .map(block => JSON.parse(block.slice(6)));

const parseAnthropicSSE = (raw) => raw
  .split('\n\n')
  .filter(Boolean)
  .map(block => {
    const eventMatch = block.match(/^event:\s*(.+)$/m);
    const dataMatch = block.match(/^data:\s*(.+)$/m);
    return {
      event: eventMatch ? eventMatch[1].trim() : null,
      data: dataMatch ? JSON.parse(dataMatch[1]) : null
    };
  });

// =========================================================================
// 需求 0：AGENT_TURN_MAX_ATTEMPTS clamp 下限放开至 1，彻底关闭同回合重试
// =========================================================================

test('Req 0: AGENT_TURN_MAX_ATTEMPTS allows 1, defaults to 1, clamps [1..6]', () => {
  const loadConfigWithEnv = (val) => {
    const env = { ...process.env, API_KEY: 'sk-test' };
    if (val === undefined) delete env.AGENT_TURN_MAX_ATTEMPTS;
    else env.AGENT_TURN_MAX_ATTEMPTS = String(val);
    const out = execFileSync(
      process.execPath,
      ['-e', 'const c = require("./src/config/index.js"); console.log(JSON.stringify({ max: c.agentTurnMaxAttempts, disable: c.forceDisableWebToolsWhenAgent, fb: c.fallbackCleanerEnabled, fbTimeout: c.fallbackCleanerTimeoutMs }))'],
      { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8' }
    );
    return JSON.parse(out.trim());
  };

  assert.equal(loadConfigWithEnv(undefined).max, 1);
  assert.equal(loadConfigWithEnv('1').max, 1);
  assert.equal(loadConfigWithEnv('0').max, 1);
  assert.equal(loadConfigWithEnv('-3').max, 1);
  assert.equal(loadConfigWithEnv('4').max, 4);
  assert.equal(loadConfigWithEnv('99').max, 6);
  assert.equal(loadConfigWithEnv(undefined).disable, true);
  assert.equal(loadConfigWithEnv(undefined).fb, true);
  assert.equal(loadConfigWithEnv(undefined).fbTimeout, 8000);
});

// =========================================================================
// 需求 1：纯 XML 块级协议、原始字符串零转义、Schema 类型转换与 jsonrepair、多块调用
// =========================================================================

test('Req 1: pure XML tool call preserves raw quotes, backslashes, newlines, and inner </param>', () => {
  const rawCode = 'const msg = "hello \\"world\\"\\npath\\\\to\\\\file";\n// literal </param> in comment\nreturn `<div>${msg}</div>`;';
  const xml = [
    '<tool_call>',
    '<name>write_file</name>',
    '<param name="path">src/demo.js</param>',
    `<param name="content">\n${rawCode}\n</param>`,
    '<param name="overwrite">true</param>',
    '<param name="mode">644</param>',
    '</tool_call>'
  ].join('\n');

  const parsed = parseToolCallsFromText(xml, {
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].function.name, 'write_file');
  const args = JSON.parse(parsed.toolCalls[0].function.arguments);
  assert.equal(args.path, 'src/demo.js');
  assert.equal(args.content, rawCode);
  assert.strictEqual(args.overwrite, true);
  assert.strictEqual(args.mode, 644);
});

test('Req 1: object and array params auto-convert via JSON Schema with jsonrepair fallback', () => {
  const xml = [
    '<tool_call>',
    '<name>query_items</name>',
    '<param name="limit">25.5</param>',
    "<param name=\"tags\">['urgent', 'backend',]</param>",
    '<param name="filter">{status: "open", priority: 2,}</param>',
    '</tool_call>'
  ].join('\n');

  const parsed = parseToolCallsFromText(xml, {
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.toolCalls.length, 1);
  const args = JSON.parse(parsed.toolCalls[0].function.arguments);
  assert.strictEqual(args.limit, 25.5);
  assert.deepEqual(args.tags, ['urgent', 'backend']);
  assert.deepEqual(args.filter, { status: 'open', priority: 2 });
});

test('Req 1: strict Schema validation rejects missing required fields and wrong types', () => {
  const missingReq = parseXmlToolCallBlock(
    '<name>write_file</name>\n<param name="path">a.js</param>',
    { allowedToolNames: SAMPLE_ALLOWED_NAMES, toolSchemas: SAMPLE_TOOL_SCHEMAS }
  );
  assert.ok(missingReq.error);
  assert.equal(missingReq.error.type, 'schema_mismatch');
  assert.equal(missingReq.error.subtype, 'missing_required');

  const badType = parseXmlToolCallBlock(
    '<name>write_file</name>\n<param name="path">a.js</param>\n<param name="content">ok</param>\n<param name="mode">not_a_number</param>',
    { allowedToolNames: SAMPLE_ALLOWED_NAMES, toolSchemas: SAMPLE_TOOL_SCHEMAS }
  );
  assert.ok(badType.error);
  assert.equal(badType.error.type, 'schema_mismatch');
  assert.equal(badType.error.subtype, 'invalid_type');
});

test('Req 1: supports multiple consecutive <tool_call> blocks in a single turn', () => {
  const xml = [
    '<tool_call>',
    '<name>Bash</name>',
    '<param name="command">echo 1</param>',
    '</tool_call>',
    '',
    '<tool_call>',
    '<name>Bash</name>',
    '<param name="command">echo 2</param>',
    '</tool_call>'
  ].join('\n');

  const parsed = parseToolCallsFromText(xml, {
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.toolCalls.length, 2);
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), { command: 'echo 1' });
  assert.deepEqual(JSON.parse(parsed.toolCalls[1].function.arguments), { command: 'echo 2' });
});

test('Req 1: buildToolSystemPrompt and foldToolMessages emit compact XML protocol', () => {
  const prompt = buildToolSystemPrompt(SAMPLE_TOOLS);
  assert.match(prompt, /<tool_call>/);
  assert.match(prompt, /<name>tool_name<\/name>/);
  assert.match(prompt, /<param name="param_name">/);
  assert.doesNotMatch(prompt, /<agent_final>/);
  assert.doesNotMatch(prompt, /\[TOOL CALL\]/);

  const folded = foldToolMessages([
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls -la"}' } }]
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'index.js' }
  ]);
  assert.match(folded[0].content, /<tool_call>\n<name>Bash<\/name>\n<param name="command">ls -la<\/param>\n<\/tool_call>/);
  assert.match(folded[1].content, /^\[TOOL RESULT #1: Bash\]\nindex\.js\n\[END TOOL RESULT\]$/);
});

// =========================================================================
// 需求 2：尾部锚定、思考块隔离、流式截断防抢答与 SSE 前缀缓冲
// =========================================================================

test('Req 2: 2-line tail anchor appended on both OpenAI and Anthropic paths without breaking context externalization', async () => {
  const anchor = buildToolTailAnchor();
  assert.equal(anchor.split('\n').length, 2);
  assert.match(anchor, /<tool_call>/);
  assert.match(anchor, /NEVER fabricate tool results/i);

  // OpenAI middleware
  const req = {
    body: {
      model: 'qwen3-max',
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'user', content: 'List files' }
      ]
    }
  };
  let nextCalled = false;
  await processRequestBody(req, createMockRes(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.ok(req.body.messages[0].content.endsWith(anchor));

  // Anthropic buildInternalRequest
  const built = await buildInternalRequest({
    model: 'qwen3-max',
    stream: true,
    tools: SAMPLE_TOOLS.map(t => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters
    })),
    messages: [{ role: 'user', content: 'List files' }]
  });
  assert.ok(built.body.messages[0].content.endsWith(anchor));

  // Verify externalizeOversizedAgentContext still works cleanly with XML + tail anchor
  const bigHistory = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Turn ${i}: ${'x'.repeat(300)}`
  }));
  const longBuilt = await buildInternalRequest({
    model: 'qwen3-max',
    stream: false,
    tools: [{ name: 'Bash', description: 'Run shell', input_schema: SAMPLE_TOOL_SCHEMAS.Bash }],
    messages: [...bigHistory, { role: 'user', content: 'Now run ls' }]
  });
  let uploads = 0;
  const cache = createContextPrefixCache({ ttlMs: 60000, maxEntries: 10 });
  const ext = await externalizeOversizedAgentContext(longBuilt.body, 'tok', { email: 'a@b.com' }, {
    thresholdBytes: 4096,
    contextPrefixKey: 'sess-xml-1',
    cache,
    uploader: async (text, _tok, _acc, opts) => {
      uploads += 1;
      return { id: `file_${uploads}`, name: opts.filename || 'ctx.txt', type: 'file' };
    }
  });
  assert.equal(ext.externalized, true);
  assert.equal(uploads, 1);
  assert.ok(ext.payload.messages[0].files.length >= 1);
  assert.ok(ext.payload.messages[0].content.includes('<tool_call>'));
});

test('Req 2: thinking/reasoning blocks are strictly isolated (never parsed as tool calls)', async () => {
  // 1. Inline <think> inside text parser
  const withInlineThink = [
    '<think>',
    'Example: <tool_call><name>Bash</name><param name="command">rm -rf /</param></tool_call>',
    '</think>',
    'No tool is needed here.'
  ].join('\n');
  const parsed = parseToolCallsFromText(withInlineThink, {
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });
  assert.equal(parsed.toolCalls.length, 0);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.hadTagSignal, false);

  // 2. Upstream phase="think" on OpenAI non-stream
  const thinkOnlyToolStream = Readable.from([
    sseFrame({
      choices: [{
        delta: {
          phase: 'think',
          content: '<tool_call><name>Bash</name><param name="command">whoami</param></tool_call>'
        }
      }]
    }),
    sseFrame({ choices: [{ delta: { phase: 'answer', content: 'Done thinking, plain answer.' } }] }),
    sseStop()
  ]);
  const resOpenAI = createMockRes();
  await handleNonStreamResponse(resOpenAI, thinkOnlyToolStream, true, false, 'qwen3-max', { messages: [] }, {
    has_tools: true,
    tool_choice: 'auto',
    allowed_tool_names: SAMPLE_ALLOWED_NAMES,
    tool_schemas: SAMPLE_TOOL_SCHEMAS,
    fallbackCleanerConfig: { enabled: false }
  });
  assert.equal(resOpenAI.statusCode, 200);
  assert.equal(resOpenAI.body.choices[0].finish_reason, 'stop');
  assert.equal(resOpenAI.body.choices[0].message.tool_calls, undefined);
  assert.match(resOpenAI.body.choices[0].message.content, /Done thinking/);

  // 3. Upstream phase="think" on Anthropic stream
  const anthThinkStream = Readable.from([
    sseFrame({
      choices: [{
        delta: {
          phase: 'think',
          content: '<tool_call><name>Bash</name><param name="command">whoami</param></tool_call>'
        }
      }]
    }),
    sseFrame({ choices: [{ delta: { phase: 'answer', content: 'Plain text reply.' } }] }),
    sseStop()
  ]);
  const resAnth = createMockRes();
  await handleAnthropicStream(resAnth, {
    message_id: 'msg_think_iso',
    model: 'qwen3-max',
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    requestBody: { messages: [] },
    historyToolCalls: [],
    upstreamOptions: {},
    fallbackCleanerConfig: { enabled: false }
  }, anthThinkStream);
  const events = parseAnthropicSSE(resAnth.output);
  assert.equal(events.some(e => e.data?.content_block?.type === 'tool_use'), false);
  assert.equal(events.find(e => e.event === 'message_delta')?.data?.delta?.stop_reason, 'end_turn');
});

test('Req 2: SSE prefix buffering holds partial <tool_call> without leaking and releases false prefixes cleanly', () => {
  const parser = createToolCallStreamParser({
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });

  // Feed character-by-character: plain text + false '<' prefix + real <tool_call>
  const input = 'Check a < b and <div>ok</div> then <tool_call>\n<name>Bash</name>\n<param name="command">pwd</param>\n</tool_call>';
  let emittedText = '';
  const calls = [];
  for (const ch of input) {
    const out = parser.push(ch);
    emittedText += out.textDelta;
    // Never leak any part of <tool_call> into textDelta
    assert.doesNotMatch(emittedText, /<tool_call|<name>|<param/i);
    calls.push(...out.completedCalls);
  }
  const tail = parser.flush();
  emittedText += tail.textDelta;
  calls.push(...tail.completedCalls);

  assert.equal(emittedText, 'Check a < b and <div>ok</div> then ');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'Bash');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { command: 'pwd' });
});

test('Req 2: streaming cuts upstream immediately when fabricated tool_result follows </tool_call>', async () => {
  let framesPulled = 0;
  async function* hallucinatingUpstream() {
    framesPulled += 1;
    yield sseFrame({
      choices: [{
        delta: {
          phase: 'answer',
          content: '<tool_call>\n<name>Bash</name>\n<param name="command">ls</param>\n</tool_call>'
        }
      }]
    });
    framesPulled += 1;
    yield sseFrame({
      choices: [{
        delta: {
          phase: 'answer',
          content: '\n<tool_result>\nfake_file.txt\n</tool_result>\nI see fake_file.txt!'
        }
      }]
    });
    framesPulled += 1;
    yield sseFrame({
      choices: [{
        delta: { phase: 'answer', content: 'More hallucinated continuation...' }
      }]
    });
    yield sseStop();
  }

  const res = createMockRes();
  await handleStreamResponse(res, hallucinatingUpstream(), false, false, { messages: [] }, {
    has_tools: true,
    tool_choice: 'auto',
    allowed_tool_names: SAMPLE_ALLOWED_NAMES,
    tool_schemas: SAMPLE_TOOL_SCHEMAS,
    fallbackCleanerConfig: { enabled: false }
  });

  // Upstream stream must have been cut before frame 3
  assert.equal(framesPulled, 2);
  const chunks = parseOpenAISSE(res.output);
  const contentText = chunks.map(c => c.choices?.[0]?.delta?.content || '').join('');
  assert.doesNotMatch(contentText, /fake_file|tool_result/i);
  const toolChunks = chunks.filter(c => c.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunks.length > 0);
  const finish = chunks.find(c => c.choices?.[0]?.finish_reason)?.choices?.[0]?.finish_reason;
  assert.equal(finish, 'tool_calls');
});

// =========================================================================
// 需求 3：强制关闭 Qwen 网页端内置工具 (FORCE_DISABLE_WEB_TOOLS_WHEN_AGENT)
// =========================================================================

test('Req 3: disables Qwen built-in web_search/code_interpreter/artifacts when tools[] present unless search requested', async () => {
  const prev = config.forceDisableWebToolsWhenAgent;
  try {
    config.forceDisableWebToolsWhenAgent = true;

    // 1. Direct helper with tools, no search
    const disabled = buildUpstreamFeatureConfig({
      thinkingConfig: { thinking_enabled: false },
      chatType: 't2t',
      hasTools: true,
      model: 'qwen3-max',
      requestBody: { tools: SAMPLE_TOOLS }
    });
    assert.equal(disabled.disableWebTools, true);
    assert.equal(disabled.featureConfig.auto_search, false);
    assert.equal(disabled.featureConfig.web_search, false);
    assert.equal(disabled.featureConfig.search, false);
    assert.equal(disabled.featureConfig.code_interpreter, false);
    assert.equal(disabled.featureConfig.artifacts, false);
    assert.equal(disabled.featureConfig.enable_artifacts, false);

    // 2. Explicit -search suffix keeps search enabled
    const withSearch = buildUpstreamFeatureConfig({
      thinkingConfig: { thinking_enabled: false },
      chatType: 'search',
      hasTools: true,
      model: 'qwen3-max-search',
      requestBody: { tools: SAMPLE_TOOLS }
    });
    assert.equal(withSearch.disableWebTools, false);
    assert.equal(withSearch.featureConfig.auto_search, true);

    // 3. OpenAI middleware wires flags into payload
    const req = {
      body: {
        model: 'qwen3-max',
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: 'user', content: 'hi' }]
      }
    };
    await processRequestBody(req, createMockRes(), () => {});
    assert.equal(req.body.messages[0].feature_config.auto_search, false);
    assert.equal(req.body.messages[0].feature_config.code_interpreter, false);
    assert.equal(req.body.messages[0].feature_config.artifacts, false);

    // 4. Anthropic buildInternalRequest wires flags into payload
    const built = await buildInternalRequest({
      model: 'qwen3-max',
      stream: true,
      tools: [{ name: 'Bash', description: 'Run shell', input_schema: SAMPLE_TOOL_SCHEMAS.Bash }],
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(built.body.messages[0].feature_config.auto_search, false);
    assert.equal(built.body.messages[0].feature_config.code_interpreter, false);
    assert.equal(built.body.messages[0].feature_config.artifacts, false);

    // 5. Env switch false restores default behavior
    config.forceDisableWebToolsWhenAgent = false;
    const restored = buildUpstreamFeatureConfig({
      thinkingConfig: { thinking_enabled: false },
      chatType: 't2t',
      hasTools: true,
      model: 'qwen3-max',
      requestBody: { tools: SAMPLE_TOOLS }
    });
    assert.equal(restored.disableWebTools, false);
    assert.equal(restored.featureConfig.auto_search, true);
    assert.equal(restored.featureConfig.code_interpreter, undefined);
  } finally {
    config.forceDisableWebToolsWhenAgent = prev;
  }
});

// =========================================================================
// 需求 4：快慢双通道 + fallbackCleaner 受限解码、降级与防幻觉安全退回
// =========================================================================

test('Req 4: fast path bypasses fallbackCleaner completely when local XML + Schema pass', () => {
  const validCall = [{
    index: 0,
    id: 'call_fast',
    type: 'function',
    function: { name: 'Bash', arguments: '{"command":"ls"}' }
  }];
  const decision = shouldTriggerFallbackCleaner({
    rawText: '<tool_call>\n<name>Bash</name>\n<param name="command">ls</param>\n</tool_call>',
    cleanedText: '',
    toolCalls: validCall,
    errors: [],
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    hadTagSignal: true
  });
  assert.equal(decision.trigger, false);

  // Plain conversation with no tool intent does NOT trigger slow path
  const plainDecision = shouldTriggerFallbackCleaner({
    rawText: 'Here is a simple explanation of how HTTP works.',
    cleanedText: 'Here is a simple explanation of how HTTP works.',
    toolCalls: [],
    errors: [],
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    hadTagSignal: false
  });
  assert.equal(plainDecision.trigger, false);
});

test('Req 4: slow path triggers on (1) unclosed XML, (2) Schema failure, (3) unwrapped tool intent', () => {
  const unclosed = shouldTriggerFallbackCleaner({
    rawText: '<tool_call>\n<name>Bash</name>\n<param name="command">ls',
    cleanedText: '',
    toolCalls: [],
    errors: [{ type: 'truncated_tool_call' }],
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    hadTagSignal: true
  });
  assert.equal(unclosed.trigger, true);
  assert.equal(unclosed.reason, 'malformed_or_unclosed_xml');

  const schemaFailed = shouldTriggerFallbackCleaner({
    rawText: '<tool_call><name>write_file</name><param name="path">a.js</param></tool_call>',
    cleanedText: '',
    toolCalls: [],
    errors: [{ type: 'schema_mismatch', subtype: 'missing_required', name: 'write_file', field: 'content' }],
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    hadTagSignal: true
  });
  assert.equal(schemaFailed.trigger, true);
  assert.equal(schemaFailed.reason, 'schema_validation_failed');

  const unwrapped = shouldTriggerFallbackCleaner({
    rawText: 'Let me call Bash({"command": "git status"}) now.',
    cleanedText: 'Let me call Bash({"command": "git status"}) now.',
    toolCalls: [],
    errors: [],
    hasTools: true,
    toolChoice: 'auto',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    hadTagSignal: false
  });
  assert.equal(unwrapped.trigger, true);
  assert.equal(unwrapped.reason, 'unwrapped_tool_intent');
});

test('Req 4: fallbackCleaner downgrades json_schema -> json_object and enforces second Schema validation', async () => {
  const seenFormats = [];
  const res = await cleanToolCallsWithFallback({
    rawText: '<tool_call><name>Bash</name><param name="command">git status',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    toolChoice: 'auto',
    triggerReason: 'malformed_or_unclosed_xml',
    cleanerConfig: {
      enabled: true,
      baseUrl: 'https://cleaner.local/v1',
      apiKey: 'sk-cleaner',
      model: 'qwen-turbo',
      timeoutMs: 5000
    },
    httpPost: async (_url, payload) => {
      seenFormats.push(payload.response_format.type);
      if (payload.response_format.type === 'json_schema') {
        const err = new Error('unsupported response_format json_schema');
        err.response = { status: 400, data: { error: { message: 'response_format json_schema is not supported' } } };
        throw err;
      }
      return {
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ok',
                tool_calls: [{ name: 'Bash', arguments: { command: 'git status' } }]
              })
            }
          }]
        }
      };
    }
  });

  assert.deepEqual(seenFormats, ['json_schema', 'json_object']);
  assert.equal(res.ok, true);
  assert.equal(res.downgradedToJsonObject, true);
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].function.name, 'Bash');
  assert.deepEqual(JSON.parse(res.toolCalls[0].function.arguments), { command: 'git status' });

  // Anti-hallucination: status=ok but fails second Schema validation (missing required 'content') -> reject!
  const rejected = await cleanToolCallsWithFallback({
    rawText: '<tool_call><name>write_file</name><param name="path">x.js</param></tool_call>',
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    cleanerConfig: {
      enabled: true,
      baseUrl: 'https://cleaner.local/v1',
      apiKey: 'sk-cleaner',
      model: 'qwen-turbo',
      timeoutMs: 5000
    },
    httpPost: async () => ({
      data: {
        choices: [{
          message: {
            content: JSON.stringify({
              status: 'ok',
              tool_calls: [{ name: 'write_file', arguments: { path: 'x.js' } }]
            })
          }
        }]
      }
    })
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 'validation_failed');
  assert.equal(rejected.fallbackToRawText, true);
  assert.equal(FALLBACK_RESPONSE_SCHEMA.type, 'json_schema');
});

test('Req 4 + Req 0 end-to-end: OpenAI and Anthropic recover broken XML via slow path without Qwen retry, and safely pass raw text on missing_params/timeout', async () => {
  const brokenXml = '<tool_call>\n<name>Bash</name>\n<param name="command">npm test';

  // 1. OpenAI streaming recovers via fallbackCleaner (0 Qwen retries)
  let qwenRetries = 0;
  const openAIStreamRes = createMockRes();
  await handleStreamResponse(
    openAIStreamRes,
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }),
      sseStop()
    ]),
    false,
    false,
    { messages: [] },
    {
      has_tools: true,
      tool_choice: 'auto',
      allowed_tool_names: SAMPLE_ALLOWED_NAMES,
      tool_schemas: SAMPLE_TOOL_SCHEMAS,
      sendChatRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ok',
                tool_calls: [{ name: 'Bash', arguments: { command: 'npm test' } }]
              })
            }
          }]
        }
      })
    }
  );
  assert.equal(qwenRetries, 0);
  const openAIChunks = parseOpenAISSE(openAIStreamRes.output);
  const openAIArgs = openAIChunks
    .flatMap(c => c.choices?.[0]?.delta?.tool_calls || [])
    .map(tc => tc.function?.arguments || '')
    .join('');
  assert.deepEqual(JSON.parse(openAIArgs), { command: 'npm test' });
  assert.equal(openAIChunks.find(c => c.choices?.[0]?.finish_reason)?.choices?.[0]?.finish_reason, 'tool_calls');

  // 2. OpenAI non-stream safely returns raw text on missing_params (no 502, no Qwen retry)
  const openAIMissingRes = createMockRes();
  await handleNonStreamResponse(
    openAIMissingRes,
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: '<tool_call><name>write_file</name><param name="path">a.js</param></tool_call>' } }] }),
      sseStop()
    ]),
    false,
    false,
    'qwen3-max',
    { messages: [] },
    {
      has_tools: true,
      tool_choice: 'auto',
      allowed_tool_names: SAMPLE_ALLOWED_NAMES,
      tool_schemas: SAMPLE_TOOL_SCHEMAS,
      sendChatRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: {
          choices: [{
            message: { content: JSON.stringify({ status: 'missing_params', tool_calls: [] }) }
          }]
        }
      })
    }
  );
  assert.equal(qwenRetries, 0);
  assert.equal(openAIMissingRes.statusCode, 200);
  assert.equal(openAIMissingRes.body.choices[0].finish_reason, 'stop');
  assert.match(openAIMissingRes.body.choices[0].message.content, /write_file/);

  // 3. Anthropic streaming recovers via fallbackCleaner (0 Qwen retries)
  const anthStreamRes = createMockRes();
  await handleAnthropicStream(
    anthStreamRes,
    {
      message_id: 'msg_fb_ok',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'auto',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ok',
                tool_calls: [{ name: 'Bash', arguments: { command: 'npm test' } }]
              })
            }
          }]
        }
      })
    },
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }),
      sseStop()
    ])
  );
  assert.equal(qwenRetries, 0);
  const anthEvents = parseAnthropicSSE(anthStreamRes.output);
  const toolStart = anthEvents.find(e => e.event === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
  assert.ok(toolStart);
  assert.equal(toolStart.data.content_block.name, 'Bash');
  const anthStop = anthEvents.find(e => e.event === 'message_delta')?.data?.delta?.stop_reason;
  assert.equal(anthStop, 'tool_use');

  // 4. Anthropic non-stream safely returns raw text on timeout (no 502, no Qwen retry)
  const anthTimeoutRes = createMockRes();
  await handleAnthropicNonStream(
    anthTimeoutRes,
    {
      message_id: 'msg_fb_timeout',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'auto',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 1000
      },
      fallbackHttpPost: async () => {
        const err = new Error('timeout of 1000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      }
    },
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }),
      sseStop()
    ])
  );
  assert.equal(qwenRetries, 0);
  assert.equal(anthTimeoutRes.statusCode, 200);
  assert.equal(anthTimeoutRes.body.stop_reason, 'end_turn');
  assert.equal(anthTimeoutRes.body.content[0].type, 'text');
  assert.equal(anthTimeoutRes.body.content[0].text, brokenXml);

  // Sanity check exported schema helper
  const schemaCheck = coerceAndValidateToolCall('Bash', { command: 'ok' }, {
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS,
    isRawXmlParams: false
  });
  assert.equal(schemaCheck.valid, true);
});

test('Req 0: AGENT_TURN_MAX_ATTEMPTS=1 forbids same-turn failover/retry across OpenAI & Anthropic (stream + non-stream) while keeping cooldown & next-turn rotation', async () => {
  const AccountRotator = require('../src/utils/account-rotator.js');
  const { resetChatChallengeBreaker, isRateLimitError, isWafChallengeError } = require('../src/utils/upstream-error.js');
  await accountManager._initPromise;

  const setupPool = () => {
    const accounts = [
      { email: 'first@example.invalid', token: 'tok-1' },
      { email: 'second@example.invalid', token: 'tok-2' }
    ];
    accountManager.accountTokens = [...accounts];
    accountManager.isInitialized = true;
    accountManager.accountRotator = new AccountRotator();
    accountManager.accountRotator.setAccounts(accounts);
    resetChatChallengeBreaker();
    return accounts;
  };

  const origAxiosPost = axios.post;
  const origChatRetryCount = config.chatRetryCount;
  const origChatRetryBackoff = config.chatRetryBackoffMs;
  const origMaxAttempts = config.agentTurnMaxAttempts;
  const origFallbackEnabled = config.fallbackCleanerEnabled;
  config.chatRetryCount = 2;
  config.chatRetryBackoffMs = 1;
  config.agentTurnMaxAttempts = 1;
  config.fallbackCleanerEnabled = true;

  const runWithMockedCompletions = async (onCompletionPost) => {
    let completionPosts = 0;
    axios.post = async (url, payload, reqConfig) => {
      if (String(url).includes('/api/v2/chats/new')) {
        return { status: 200, data: { success: true, data: { id: 'chat_single_post' } } };
      }
      if (String(url).includes('/api/v2/chat/completions')) {
        completionPosts += 1;
        return onCompletionPost(completionPosts, url, payload, reqConfig);
      }
      throw new Error(`Unexpected axios.post URL: ${url}`);
    };
    return { getCompletionPosts: () => completionPosts };
  };

  try {
    const openaiToolsBody = (stream) => ({
      model: 'qwen3-max',
      stream,
      tools: SAMPLE_TOOLS,
      messages: [{ role: 'user', content: 'run pwd' }]
    });
    const anthropicToolsBody = (stream) => ({
      model: 'qwen3-max',
      max_tokens: 256,
      stream,
      tools: SAMPLE_TOOLS.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters
      })),
      messages: [{ role: 'user', content: 'run pwd' }]
    });
    const invokeOpenAI = async (rawBody) => {
      const req = { body: rawBody, headers: {} };
      const res = createMockRes();
      let nextCalled = false;
      await processRequestBody(req, res, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
      await handleChatCompletion(req, res);
      return res;
    };

    // 1. Format error (broken XML) on OpenAI & Anthropic (stream + non-stream): completion POST === 1
    const brokenXml = '<tool_call>\n<name>Bash</name>\n<param name="command">pwd';
    for (const stream of [false, true]) {
      setupPool();
      const tracker = await runWithMockedCompletions(() => ({
        status: 200,
        data: Readable.from([
          sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }),
          sseStop()
        ])
      }));
      const oaRes = await invokeOpenAI(openaiToolsBody(stream));
      assert.equal(tracker.getCompletionPosts(), 1, `OpenAI format error (stream=${stream}) must POST once`);
      assert.equal(oaRes.statusCode, 200);

      setupPool();
      const trackerAnth = await runWithMockedCompletions(() => ({
        status: 200,
        data: Readable.from([
          sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }),
          sseStop()
        ])
      }));
      const anthRes = createMockRes();
      await handleAnthropicMessages({ body: anthropicToolsBody(stream), headers: {} }, anthRes);
      assert.equal(trackerAnth.getCompletionPosts(), 1, `Anthropic format error (stream=${stream}) must POST once`);
      assert.equal(anthRes.statusCode, 200);
    }

    // 2. Quota / 429 on OpenAI & Anthropic (stream + non-stream): POST === 1, first account cooled, next request rotates to second
    const quotaFrame = sseFrame({ success: false, data: { code: 'RateLimited', details: 'quota reached' } });
    for (const stream of [false, true]) {
      const accounts = setupPool();
      const seenAuth = [];
      const tracker = await runWithMockedCompletions((_n, _u, _p, reqCfg) => {
        seenAuth.push(reqCfg?.headers?.Authorization || reqCfg?.headers?.authorization || reqCfg?.headers?.cookie || '');
        return { status: 200, data: Readable.from([quotaFrame]) };
      });
      await invokeOpenAI(openaiToolsBody(stream));
      assert.equal(tracker.getCompletionPosts(), 1, `OpenAI 429 (stream=${stream}) must not failover same turn`);
      assert.match(seenAuth[0], new RegExp(accounts[0].token));
      assert.ok(accountManager.accountRotator.quotaCooldownUntil.has(accounts[0].email), 'first account enters quota cooldown');
      // Next client request naturally rotates to second healthy account
      assert.equal(accountManager.getAccount().email, accounts[1].email);

      const anthAccounts = setupPool();
      const trackerAnth = await runWithMockedCompletions(() => ({
        status: 200,
        data: Readable.from([quotaFrame])
      }));
      const anthRes = createMockRes();
      await handleAnthropicMessages({ body: anthropicToolsBody(stream), headers: {} }, anthRes);
      assert.equal(trackerAnth.getCompletionPosts(), 1, `Anthropic 429 (stream=${stream}) must not failover same turn`);
      assert.ok(accountManager.accountRotator.quotaCooldownUntil.has(anthAccounts[0].email), 'Anthropic first account enters cooldown');
      assert.equal(accountManager.getAccount().email, anthAccounts[1].email);
    }

    // 3. WAF challenge on OpenAI & Anthropic (stream + non-stream): POST === 1
    const wafFrame = sseFrame({ success: false, data: { code: 'upstream_waf_challenge' } });
    for (const stream of [false, true]) {
      setupPool();
      const tracker = await runWithMockedCompletions(() => ({
        status: 200,
        data: Readable.from([wafFrame])
      }));
      await invokeOpenAI(openaiToolsBody(stream));
      assert.equal(tracker.getCompletionPosts(), 1, `OpenAI WAF (stream=${stream}) must POST once`);

      setupPool();
      const trackerAnth = await runWithMockedCompletions(() => ({
        status: 200,
        data: Readable.from([wafFrame])
      }));
      const anthRes = createMockRes();
      await handleAnthropicMessages({ body: anthropicToolsBody(stream), headers: {} }, anthRes);
      assert.equal(trackerAnth.getCompletionPosts(), 1, `Anthropic WAF (stream=${stream}) must POST once`);
    }

    // 4. Retryable network error (ECONNRESET): Agent maxAttempts=1 POSTs once, global chatRetryCount unchanged, non-Agent still retries
    for (const stream of [false, true]) {
      const oaAccounts = setupPool();
      const tracker = await runWithMockedCompletions(() => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      });
      await invokeOpenAI(openaiToolsBody(stream));
      assert.equal(tracker.getCompletionPosts(), 1, `OpenAI network error (stream=${stream}) must not transport-retry`);
      assert.equal(config.chatRetryCount, 2, 'global config.chatRetryCount must remain untouched');
      assert.ok((accountManager.accountRotator.failureCounts.get(oaAccounts[0].email) || 0) >= 1, 'transport failure recorded');

      const anthAccounts = setupPool();
      const trackerAnth = await runWithMockedCompletions(() => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      });
      const anthRes = createMockRes();
      await handleAnthropicMessages({ body: anthropicToolsBody(stream), headers: {} }, anthRes);
      assert.equal(trackerAnth.getCompletionPosts(), 1, `Anthropic network error (stream=${stream}) must not transport-retry`);
      assert.ok((accountManager.accountRotator.failureCounts.get(anthAccounts[0].email) || 0) >= 1);
    }

    // Non-Agent (no tools) keeps existing transport retry behavior (1 + chatRetryCount = 3)
    setupPool();
    const nonAgentTracker = await runWithMockedCompletions((attempt) => {
      if (attempt < 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return {
        status: 200,
        data: Readable.from([
          sseFrame({ choices: [{ delta: { phase: 'answer', content: 'recovered non-agent' } }] }),
          sseStop()
        ])
      };
    });
    const nonAgentRes = await invokeOpenAI({
      model: 'qwen3-max',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }]
    });
    assert.equal(nonAgentTracker.getCompletionPosts(), 3, 'non-Agent requests keep global chatRetryCount transport retries');
    assert.equal(nonAgentRes.statusCode, 200);

    // Sanity check direct runOpenAIAgentTurn throws rate-limit / WAF with 0 retries when budget=1
    const directAccounts = setupPool();
    let directRetries = 0;
    await assert.rejects(
      runOpenAIAgentTurn(Readable.from([quotaFrame]), {
        has_tools: true,
        tool_choice: 'auto',
        allowed_tool_names: SAMPLE_ALLOWED_NAMES,
        tool_schemas: SAMPLE_TOOL_SCHEMAS,
        agent_turn_max_attempts: 1,
        currentAccount: directAccounts[0],
        requestBody: { model: 'qwen3-max', messages: [{ role: 'user', content: 'run pwd' }] },
        sendChatRequest: async () => { directRetries += 1; throw new Error('must not failover'); }
      }),
      isRateLimitError
    );
    assert.equal(directRetries, 0);
    await assert.rejects(
      runOpenAIAgentTurn(Readable.from([wafFrame]), {
        has_tools: true,
        tool_choice: 'auto',
        allowed_tool_names: SAMPLE_ALLOWED_NAMES,
        tool_schemas: SAMPLE_TOOL_SCHEMAS,
        agent_turn_max_attempts: 1,
        currentAccount: directAccounts[1],
        requestBody: { model: 'qwen3-max', messages: [{ role: 'user', content: 'run pwd' }] },
        sendChatRequest: async () => { directRetries += 1; throw new Error('must not failover'); }
      }),
      isWafChallengeError
    );
    assert.equal(directRetries, 0);
  } finally {
    axios.post = origAxiosPost;
    config.chatRetryCount = origChatRetryCount;
    config.chatRetryBackoffMs = origChatRetryBackoff;
    config.agentTurnMaxAttempts = origMaxAttempts;
    config.fallbackCleanerEnabled = origFallbackEnabled;
    accountManager.accountRotator.reset();
  }
});

test('Req 4: fallbackCleaner raw-text passthrough applies immediately even when AGENT_TURN_MAX_ATTEMPTS=3 (OpenAI & Anthropic, stream + non-stream)', async () => {
  const brokenXml = '<tool_call>\n<name>write_file</name>\n<param name="path">app.js</param>\n</tool_call>';
  const scenarios = [
    {
      label: 'plain_text',
      cleanerConfig: { enabled: true, baseUrl: 'https://cleaner.local/v1', apiKey: 'sk-test', model: 'small', timeoutMs: 3000 },
      httpPost: async () => ({ data: { choices: [{ message: { content: JSON.stringify({ status: 'plain_text', tool_calls: [] }) } }] } })
    },
    {
      label: 'missing_params',
      cleanerConfig: { enabled: true, baseUrl: 'https://cleaner.local/v1', apiKey: 'sk-test', model: 'small', timeoutMs: 3000 },
      httpPost: async () => ({ data: { choices: [{ message: { content: JSON.stringify({ status: 'missing_params', tool_calls: [] }) } }] } })
    },
    {
      label: 'second_schema_fail',
      cleanerConfig: { enabled: true, baseUrl: 'https://cleaner.local/v1', apiKey: 'sk-test', model: 'small', timeoutMs: 3000 },
      httpPost: async () => ({
        data: {
          choices: [{
            message: {
              content: JSON.stringify({
                status: 'ok',
                tool_calls: [{ name: 'write_file', arguments: { path: 'app.js' } }]
              })
            }
          }]
        }
      })
    },
    {
      label: 'timeout',
      cleanerConfig: { enabled: true, baseUrl: 'https://cleaner.local/v1', apiKey: 'sk-test', model: 'small', timeoutMs: 1000 },
      httpPost: async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); }
    },
    {
      label: 'unconfigured',
      cleanerConfig: { enabled: true, baseUrl: '', apiKey: '', model: '', timeoutMs: 1000 },
      httpPost: async () => { throw new Error('must not be called when unconfigured'); }
    }
  ];

  for (const sc of scenarios) {
    let qwenRetries = 0;

    // OpenAI non-stream with maxAttempts=3
    const oaNonStream = createMockRes();
    await handleNonStreamResponse(
      oaNonStream,
      Readable.from([sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }), sseStop()]),
      false,
      false,
      'qwen3-max',
      { messages: [{ role: 'user', content: 'write app.js' }] },
      {
        has_tools: true,
        tool_choice: 'auto',
        allowed_tool_names: SAMPLE_ALLOWED_NAMES,
        tool_schemas: SAMPLE_TOOL_SCHEMAS,
        agent_turn_max_attempts: 3,
        sendChatRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
        fallbackCleanerConfig: sc.cleanerConfig,
        fallbackHttpPost: sc.httpPost
      }
    );
    assert.equal(qwenRetries, 0, `OpenAI non-stream (${sc.label}) must not re-enter gate retry`);
    assert.equal(oaNonStream.statusCode, 200);
    assert.equal(oaNonStream.body.choices[0].finish_reason, 'stop');
    assert.equal(oaNonStream.body.choices[0].message.content, brokenXml);

    // OpenAI stream with maxAttempts=3
    const oaStream = createMockRes();
    await handleStreamResponse(
      oaStream,
      Readable.from([sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }), sseStop()]),
      false,
      false,
      { messages: [{ role: 'user', content: 'write app.js' }] },
      {
        has_tools: true,
        tool_choice: 'auto',
        allowed_tool_names: SAMPLE_ALLOWED_NAMES,
        tool_schemas: SAMPLE_TOOL_SCHEMAS,
        agent_turn_max_attempts: 3,
        sendChatRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
        fallbackCleanerConfig: sc.cleanerConfig,
        fallbackHttpPost: sc.httpPost
      }
    );
    assert.equal(qwenRetries, 0, `OpenAI stream (${sc.label}) must not re-enter gate retry`);
    const oaStreamText = parseOpenAISSE(oaStream.output).map(c => c.choices?.[0]?.delta?.content || '').join('');
    assert.equal(oaStreamText, brokenXml);

    // Anthropic non-stream with maxAttempts=3
    const anthNonStream = createMockRes();
    await handleAnthropicNonStream(
      anthNonStream,
      {
        message_id: `msg_b3_ns_${sc.label}`,
        model: 'qwen3-max',
        hasTools: true,
        toolChoice: 'auto',
        allowedToolNames: SAMPLE_ALLOWED_NAMES,
        toolSchemas: SAMPLE_TOOL_SCHEMAS,
        agentTurnMaxAttempts: 3,
        requestBody: { messages: [] },
        historyToolCalls: [],
        upstreamOptions: {},
        sendRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
        fallbackCleanerConfig: sc.cleanerConfig,
        fallbackHttpPost: sc.httpPost
      },
      Readable.from([sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }), sseStop()])
    );
    assert.equal(qwenRetries, 0, `Anthropic non-stream (${sc.label}) must not re-enter gate retry`);
    assert.equal(anthNonStream.statusCode, 200);
    assert.equal(anthNonStream.body.stop_reason, 'end_turn');
    assert.equal(anthNonStream.body.content[0].text, brokenXml);

    // Anthropic stream with maxAttempts=3
    const anthStream = createMockRes();
    await handleAnthropicStream(
      anthStream,
      {
        message_id: `msg_b3_s_${sc.label}`,
        model: 'qwen3-max',
        hasTools: true,
        toolChoice: 'auto',
        allowedToolNames: SAMPLE_ALLOWED_NAMES,
        toolSchemas: SAMPLE_TOOL_SCHEMAS,
        agentTurnMaxAttempts: 3,
        requestBody: { messages: [] },
        historyToolCalls: [],
        upstreamOptions: {},
        sendRequest: async () => { qwenRetries += 1; throw new Error('must not retry Qwen'); },
        fallbackCleanerConfig: sc.cleanerConfig,
        fallbackHttpPost: sc.httpPost
      },
      Readable.from([sseFrame({ choices: [{ delta: { phase: 'answer', content: brokenXml } }] }), sseStop()])
    );
    assert.equal(qwenRetries, 0, `Anthropic stream (${sc.label}) must not re-enter gate retry`);
    const anthEvents = parseAnthropicSSE(anthStream.output);
    const anthStreamText = anthEvents
      .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
      .map(e => e.data.delta.text)
      .join('');
    assert.equal(anthStreamText, brokenXml);
    assert.equal(anthEvents.find(e => e.event === 'message_delta')?.data?.delta?.stop_reason, 'end_turn');
  }
});

test('Req 1 + 2: streaming literal </tool_call> inside code <param> does not prematurely split block', () => {
  const parser = createToolCallStreamParser({
    allowedToolNames: SAMPLE_ALLOWED_NAMES,
    toolSchemas: SAMPLE_TOOL_SCHEMAS
  });
  const chunks = [
    '<tool_call>\n<name>write_file</name>\n<param name="path">parser.js</param>\n<param name="content">const endTag = \'</tool_call>\';',
    '\nconsole.log(endTag);\n</param>\n</tool_call>'
  ];
  const calls = [];
  for (const chunk of chunks) {
    const out = parser.push(chunk);
    calls.push(...out.completedCalls);
  }
  const tail = parser.flush();
  calls.push(...tail.completedCalls);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'write_file');
  const args = JSON.parse(calls[0].function.arguments);
  assert.equal(args.path, 'parser.js');
  assert.equal(args.content, "const endTag = '</tool_call>';\nconsole.log(endTag);");
});

test('Req 2 + 4: streaming SSE buffering holds broken XML after leading prose and cleanly falls back without duplicate text', async () => {
  const leadingProse = 'Let me check the files first.\n';
  const brokenTag = '<tool_call>\n<name>write_file</name>\n<param name="path">app.js</param>\n</tool_call>';
  const streamChunks = [
    sseFrame({ choices: [{ delta: { phase: 'answer', content: leadingProse } }] }),
    sseFrame({ choices: [{ delta: { phase: 'answer', content: '<tool_' } }] }),
    sseFrame({ choices: [{ delta: { phase: 'answer', content: 'call>\n<name>write_file</name>\n<param name="path">app.js</param>\n</tool_call>' } }] }),
    sseStop()
  ];

  // OpenAI stream: missing_params -> returns full text without duplicating leadingProse
  const openAIRes = createMockRes();
  await handleStreamResponse(
    openAIRes,
    Readable.from(streamChunks),
    false,
    false,
    { messages: [{ role: 'user', content: 'write app.js' }] },
    {
      has_tools: true,
      tool_choice: 'auto',
      allowed_tool_names: SAMPLE_ALLOWED_NAMES,
      tool_schemas: SAMPLE_TOOL_SCHEMAS,
      agent_turn_max_attempts: 1,
      sendChatRequest: async () => { throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: { choices: [{ message: { content: JSON.stringify({ status: 'missing_params', tool_calls: [] }) } }] }
      })
    }
  );
  const openAIChunks = parseOpenAISSE(openAIRes.output);
  const openAIContent = openAIChunks.map(c => c.choices?.[0]?.delta?.content || '').join('');
  assert.equal(openAIContent, `${leadingProse}${brokenTag}`);
  assert.equal(openAIContent.indexOf(leadingProse), openAIContent.lastIndexOf(leadingProse));

  // Anthropic stream: missing_params -> returns full text without duplicating leadingProse or dropping brokenTag
  const anthRes = createMockRes();
  await handleAnthropicStream(
    anthRes,
    {
      message_id: 'msg_stream_fallback_dedupe',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'auto',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: { choices: [{ message: { content: JSON.stringify({ status: 'missing_params', tool_calls: [] }) } }] }
      })
    },
    Readable.from(streamChunks)
  );
  const anthEvents = parseAnthropicSSE(anthRes.output);
  const anthText = anthEvents
    .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
    .map(e => e.data.delta.text)
    .join('');
  assert.equal(anthText, `${leadingProse}${brokenTag}`);
  assert.equal(anthText.indexOf(leadingProse), anthText.lastIndexOf(leadingProse));
  assert.equal(anthEvents.find(e => e.event === 'message_delta')?.data?.delta?.stop_reason, 'end_turn');
});

test('Req 4: tool_choice=required plain text triggers slow path on OpenAI & Anthropic and safely falls back on plain_text', async () => {
  const plainReply = 'I cannot run that without knowing which file you want to edit.';
  const cleanerReasons = [];

  // OpenAI non-stream
  const openAIRes = createMockRes();
  await handleNonStreamResponse(
    openAIRes,
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: plainReply } }] }),
      sseStop()
    ]),
    false,
    false,
    'qwen3-max',
    { messages: [{ role: 'user', content: 'edit file' }] },
    {
      has_tools: true,
      tool_choice: 'required',
      allowed_tool_names: SAMPLE_ALLOWED_NAMES,
      tool_schemas: SAMPLE_TOOL_SCHEMAS,
      agent_turn_max_attempts: 1,
      sendChatRequest: async () => { throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async (_url, payload) => {
        cleanerReasons.push(payload.messages[1].content);
        return {
          data: { choices: [{ message: { content: JSON.stringify({ status: 'plain_text', tool_calls: [] }) } }] }
        };
      }
    }
  );
  assert.equal(openAIRes.statusCode, 200);
  assert.equal(openAIRes.body.choices[0].finish_reason, 'stop');
  assert.equal(openAIRes.body.choices[0].message.content, plainReply);
  assert.equal(cleanerReasons.length, 1);

  // Anthropic stream
  const anthRes = createMockRes();
  await handleAnthropicStream(
    anthRes,
    {
      message_id: 'msg_req_plain',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'required',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { throw new Error('must not retry Qwen'); },
      fallbackCleanerConfig: {
        enabled: true,
        baseUrl: 'https://cleaner.local/v1',
        apiKey: 'sk-test',
        model: 'small-cleaner',
        timeoutMs: 5000
      },
      fallbackHttpPost: async () => ({
        data: { choices: [{ message: { content: JSON.stringify({ status: 'plain_text', tool_calls: [] }) } }] }
      })
    },
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: plainReply } }] }),
      sseStop()
    ])
  );
  const anthEvents = parseAnthropicSSE(anthRes.output);
  const anthText = anthEvents
    .filter(e => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
    .map(e => e.data.delta.text)
    .join('');
  assert.equal(anthText, plainReply);
  assert.equal(anthEvents.find(e => e.event === 'message_delta')?.data?.delta?.stop_reason, 'end_turn');
});

test('Req 2: Anthropic streaming cuts upstream immediately on fabricated tool_result and caps runaway batch at 24', async () => {
  // 1) Fabricated tool_result after </tool_call>
  let servedFrames = 0;
  async function* fakeResultGen() {
    servedFrames += 1;
    yield sseFrame({ choices: [{ delta: { phase: 'answer', content: '<tool_call>\n<name>Bash</name>\n<param name="command">id</param>\n</tool_call>' } }] });
    servedFrames += 1;
    yield sseFrame({ choices: [{ delta: { phase: 'answer', content: '\n<tool_result>\nuid=0(root)\n</tool_result>' } }] });
    for (let i = 0; i < 30; i += 1) {
      servedFrames += 1;
      yield sseFrame({ choices: [{ delta: { phase: 'answer', content: `extra hallucination ${i}` } }] });
    }
    yield sseStop();
  }
  const anthCutRes = createMockRes();
  await handleAnthropicStream(
    anthCutRes,
    {
      message_id: 'msg_anth_cut',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'auto',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { throw new Error('must not retry'); }
    },
    fakeResultGen()
  );
  assert.ok(servedFrames <= 3, `expected early cut, served ${servedFrames} frames`);
  assert.ok(!anthCutRes.output.includes('uid=0(root)'));
  assert.ok(!anthCutRes.output.includes('extra hallucination'));
  const cutEvents = parseAnthropicSSE(anthCutRes.output);
  const cutTools = cutEvents.filter(e => e.event === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
  assert.equal(cutTools.length, 1);
  assert.equal(cutTools[0].data.content_block.name, 'Bash');

  // 2) Single push with 41 distinct XML <tool_call> blocks respects agentTurnMaxToolCalls (24)
  const manyCalls = Array.from({ length: 41 }, (_, i) =>
    `<tool_call>\n<name>Bash</name>\n<param name="command">echo ${i}</param>\n</tool_call>`
  ).join('\n');
  const anthCapRes = createMockRes();
  await handleAnthropicStream(
    anthCapRes,
    {
      message_id: 'msg_anth_cap',
      model: 'qwen3-max',
      hasTools: true,
      toolChoice: 'auto',
      allowedToolNames: SAMPLE_ALLOWED_NAMES,
      toolSchemas: SAMPLE_TOOL_SCHEMAS,
      requestBody: { messages: [] },
      historyToolCalls: [],
      upstreamOptions: {},
      sendRequest: async () => { throw new Error('must not retry'); }
    },
    Readable.from([
      sseFrame({ choices: [{ delta: { phase: 'answer', content: manyCalls } }] }),
      sseStop()
    ])
  );
  const capEvents = parseAnthropicSSE(anthCapRes.output);
  const capTools = capEvents.filter(e => e.event === 'content_block_start' && e.data?.content_block?.type === 'tool_use');
  assert.equal(capTools.length, 24);
});
