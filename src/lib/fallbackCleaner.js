'use strict';

const axios = require('axios');
const config = require('../config/index.js');
const { logger } = require('../utils/logger.js');
const { generateUUID } = require('../utils/tools.js');
const {
  coerceAndValidateToolCall,
  repairAndParseJson,
  isPlainObject
} = require('../utils/tool-schema.js');
const {
  hasXmlToolTagSignal,
  stripThinkAndCodeForSignal
} = require('../utils/xml-tool-parser.js');

const FALLBACK_RESPONSE_SCHEMA = Object.freeze({
  type: 'json_schema',
  json_schema: {
    name: 'tool_call_extraction',
    strict: false,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'tool_calls'],
      properties: {
        status: {
          type: 'string',
          enum: ['ok', 'plain_text', 'missing_params']
        },
        tool_calls: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'arguments'],
            properties: {
              name: { type: 'string' },
              arguments: { type: 'object' }
            }
          }
        }
      }
    }
  }
});

const FALLBACK_JSON_OBJECT_FORMAT = Object.freeze({ type: 'json_object' });

const VALID_STATUSES = new Set(['ok', 'plain_text', 'missing_params']);

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeToolNameList = (allowedToolNames) => {
  if (!allowedToolNames) return [];
  const list = allowedToolNames instanceof Set ? [...allowedToolNames] : (Array.isArray(allowedToolNames) ? allowedToolNames : []);
  return [...new Set(list.filter(name => typeof name === 'string' && name.trim().length > 0))];
};

const isRequiredToolChoice = (toolChoice) => {
  if (toolChoice === 'required') return true;
  return !!(toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name);
};

/**
 * 构建小模型接口完整 URL：支持传入基础 URL（如 https://host/v1）或完整 /chat/completions 地址。
 * @param {string} baseUrl
 * @returns {string}
 */
const resolveCompletionsUrl = (baseUrl) => {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
};

/**
 * 检测主模型正文中是否存在未包裹的明显工具调用意图（慢通道条件 3b）。
 * 先剥离 <think> 块与代码围栏，防止对思考示例或普通文档误触发。
 * @param {string} rawText
 * @param {string[]} allowedNames
 * @param {Object<string, Object>|null} toolSchemas
 * @returns {boolean}
 */
const detectUnwrappedToolIntent = (rawText, allowedNames, toolSchemas) => {
  if (!rawText || allowedNames.length === 0) return false;
  const visible = stripThinkAndCodeForSignal(rawText).trim();
  if (!visible) return false;

  // 1. 裸 JSON 工具调用负载：{"name": "<allowedTool>", "arguments": ...}
  for (const name of allowedNames) {
    const escaped = escapeRegExp(name);
    const jsonNameRe = new RegExp(`"(?:name|tool|function)"\\s*:\\s*"${escaped}"`, 'i');
    if (jsonNameRe.test(visible) && /"(?:arguments|parameters|args)"\s*:/i.test(visible)) {
      return true;
    }
    // 2. 函数调用语法：<tool>({...}) 或 <tool>(param=...)
    const fnCallRe = new RegExp(`\\b${escaped}\\s*\\(\\s*(?:\\{|[a-zA-Z_][\\w-]*\\s*=)`, 'm');
    if (fnCallRe.test(visible)) {
      return true;
    }
    // 3. 出现精确工具名 + 该工具声明参数结构的 JSON 对象片段
    const schema = toolSchemas && Object.prototype.hasOwnProperty.call(toolSchemas, name)
      ? toolSchemas[name]
      : null;
    const propNames = schema?.properties && typeof schema.properties === 'object'
      ? Object.keys(schema.properties)
      : [];
    if (propNames.length > 0) {
      const wordRe = new RegExp(`\\b${escaped}\\b`);
      if (wordRe.test(visible) && visible.includes('{')) {
        const hasDeclaredParamKey = propNames.some(prop => {
          const propEsc = escapeRegExp(prop);
          return new RegExp(`["']?${propEsc}["']?\\s*:`).test(visible);
        });
        if (hasDeclaredParamKey) return true;
      }
    }
  }

  return false;
};

/**
 * 判定是否需要触发慢通道 fallbackCleaner。
 *
 * 【快通道】本地 XML 解析出合法调用、无错误且全部通过 JSON Schema 严格校验时，直接放行，绝不触发小模型。
 * 【慢通道】仅在以下 3 种场景触发：
 *   1) 检测到工具标签但 XML 残缺/未闭合；
 *   2) 解析出的参数未通过工具 Schema 校验；
 *   3) 正文无完整标签，但命中明显未包裹工具调用意图（如 tool_choice=required 仅返回文本，或含裸工具名+参数结构）。
 *
 * @param {Object} ctx
 * @returns {{ trigger: boolean, reason: string|null }}
 */
const shouldTriggerFallbackCleaner = (ctx = {}) => {
  if (!ctx.hasTools) return { trigger: false, reason: null };

  const toolCalls = Array.isArray(ctx.toolCalls) ? ctx.toolCalls : [];
  const errors = Array.isArray(ctx.errors) ? ctx.errors : [];
  const rawText = String(ctx.rawText || '');
  const allowedNames = normalizeToolNameList(ctx.allowedToolNames);
  const toolSchemas = ctx.toolSchemas && typeof ctx.toolSchemas === 'object' ? ctx.toolSchemas : null;

  // 验证快通道已有调用是否全部合法
  const allExistingCallsValid = toolCalls.length > 0 && toolCalls.every(call => {
    const name = call?.function?.name;
    let parsedArgs;
    try {
      parsedArgs = typeof call?.function?.arguments === 'string'
        ? JSON.parse(call.function.arguments || '{}')
        : (call?.function?.arguments ?? {});
    } catch (_) {
      return false;
    }
    const checked = coerceAndValidateToolCall(name, parsedArgs, {
      allowedToolNames: allowedNames,
      toolSchemas,
      isRawXmlParams: false
    });
    return checked.valid;
  });

  // 快通道：已有有效调用、零错误、全部通过 Schema 严格校验 -> 直接放行，绝不调用小模型
  if (allExistingCallsValid && errors.length === 0) {
    return { trigger: false, reason: null };
  }

  const hasTagSignal = ctx.hadTagSignal === true || hasXmlToolTagSignal(rawText);

  // 触发条件 1：明确检测到 XML 语法/截断错误
  const hasXmlSyntaxError = errors.some(e =>
    e?.type === 'truncated_tool_call' || e?.type === 'malformed_xml' || e?.type === 'invalid_json'
  );
  if (hasXmlSyntaxError) {
    return { trigger: true, reason: 'malformed_or_unclosed_xml' };
  }

  // 触发条件 2：解析出的参数未通过工具 Schema 校验或工具名非法
  const hasSchemaOrArgError = errors.some(e =>
    e?.type === 'schema_mismatch' ||
    e?.type === 'unknown_tool' ||
    e?.type === 'invalid_arguments' ||
    e?.type === 'missing_tool_name' ||
    e?.type === 'truncated_native_call'
  );
  if (hasSchemaOrArgError || (toolCalls.length > 0 && !allExistingCallsValid)) {
    return { trigger: true, reason: 'schema_validation_failed' };
  }

  // 触发条件 1 兜底：存在工具标签信号但未解析出任何有效工具调用（孤立/残缺标签）
  if (hasTagSignal && toolCalls.length === 0) {
    return { trigger: true, reason: 'malformed_or_unclosed_xml' };
  }

  // 触发条件 3：正文中无完整标签，但命中明显的未包裹工具调用意图
  if (toolCalls.length === 0 && rawText.trim()) {
    if (isRequiredToolChoice(ctx.toolChoice)) {
      return { trigger: true, reason: 'required_tool_missing' };
    }
    if (detectUnwrappedToolIntent(rawText, allowedNames, toolSchemas)) {
      return { trigger: true, reason: 'unwrapped_tool_intent' };
    }
  }

  return { trigger: false, reason: null };
};

/**
 * 构建小模型受限解码请求提示词（防幻觉约束 + 可用工具精简 Schema）。
 */
const buildCleanerMessages = ({ rawText, allowedNames, toolSchemas, toolChoice, triggerReason }) => {
  const toolCatalog = allowedNames.map(name => {
    const schema = toolSchemas && Object.prototype.hasOwnProperty.call(toolSchemas, name)
      ? toolSchemas[name]
      : { type: 'object', properties: {} };
    return {
      name,
      parameters: schema
    };
  });

  // 严密隔离思考块：绝不把 <think>...</think> 里的示例送给小模型提取
  const sanitizedText = String(rawText || '')
    .replace(/<[ \t]*(?:think|thinking)[ \t]*>[\s\S]*?<[ \t]*\/[ \t]*(?:think|thinking)[ \t]*>/gi, '')
    .trim();

  const systemPrompt = [
    'You are a strict, zero-hallucination tool-call extractor and schema validator.',
    'Extract tool invocations from the model output and return ONLY a JSON object with exact shape:',
    '{"status": "ok" | "plain_text" | "missing_params", "tool_calls": [{"name": "<tool_name>", "arguments": {<params>}}]}',
    '',
    'STRICT ANTI-HALLUCINATION RULES:',
    '1. NEVER invent, guess, or fabricate ANY parameter value that is not explicitly present in the model output.',
    '2. Every tool name MUST exactly match one of the Allowed Tools below.',
    '3. Every required parameter MUST be explicitly present in the model output and converted to its exact JSON Schema type (string/number/integer/boolean/array/object).',
    '4. If the model clearly intended to call a tool, but ANY required parameter value is missing/truncated/ambiguous in the output, you MUST return {"status": "missing_params", "tool_calls": []}.',
    '5. If the model output is normal conversational text or explanation with NO tool invocation intent, you MUST return {"status": "plain_text", "tool_calls": []}.',
    '6. Return {"status": "ok", "tool_calls": [...]} ONLY when every tool call is valid, complete, schema-compliant, and grounded verbatim in the model output.'
  ].join('\n');

  const userPrompt = [
    `Trigger reason: ${triggerReason || 'unknown'}`,
    `tool_choice: ${typeof toolChoice === 'string' ? toolChoice : JSON.stringify(toolChoice || 'auto')}`,
    'Allowed Tools (JSON Schema):',
    JSON.stringify(toolCatalog),
    '',
    'Model Raw Output (extract strictly from this text only):',
    '<<<RAW_OUTPUT>>>',
    sanitizedText,
    '<<<END_RAW_OUTPUT>>>'
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];
};

/**
 * 判断外部小模型报错是否属于“不支持 response_format: json_schema”，以便自动降级为 json_object。
 */
const isJsonSchemaUnsupportedError = (error) => {
  const status = Number(error?.response?.status);
  if (status !== 400 && status !== 422 && status !== 501) return false;
  const bodyText = typeof error?.response?.data === 'string'
    ? error.response.data
    : JSON.stringify(error?.response?.data || error?.message || '');
  return /json_schema|response_format|structured|grammar|unsupported|invalid.*format/i.test(bodyText);
};

/**
 * 从小模型响应体提取 content 文本并解析 JSON（兼容 markdown code fence）。
 */
const extractCleanerJson = (responseData) => {
  const messageContent = responseData?.choices?.[0]?.message?.content;
  if (typeof messageContent !== 'string' || !messageContent.trim()) {
    return { ok: false, error: 'empty cleaner response content' };
  }
  let text = messageContent.trim();
  const fenceMatch = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) text = fenceMatch[1].trim();
  return repairAndParseJson(text);
};

const createStandardToolCall = (name, argsObj, index) => ({
  index,
  id: `call_${generateUUID().replace(/-/g, '').slice(0, 24)}`,
  type: 'function',
  function: {
    name,
    arguments: JSON.stringify(argsObj ?? {})
  }
});

/**
 * 调用外部 OpenAI 兼容小模型进行受限解码兜底清洗，并做防幻觉二次 Schema 严格校验。
 * 任何非 ok 状态（plain_text / missing_params / 校验失败 / 超时 / 错误 / 未配置）均返回
 * fallbackToRawText: true，由调用方安全退回把主模型原始文本透传给客户端。
 *
 * @param {Object} params
 * @param {string} params.rawText - 主模型原始回答文本
 * @param {Array<string>|Set<string>} params.allowedToolNames - 允许的工具名白名单
 * @param {Object<string, Object>|null} [params.toolSchemas] - 工具 JSON Schema 映射
 * @param {string|Object} [params.toolChoice] - tool_choice 约束
 * @param {string} [params.triggerReason] - 慢通道触发原因
 * @param {Object} [params.cleanerConfig] - 可选配置覆盖（默认读 src/config/index.js）
 * @param {Function} [params.httpPost] - 可选 POST 实现注入（测试用，默认 axios.post）
 * @returns {Promise<{
 *   triggered: boolean,
 *   usedFallback: boolean,
 *   ok: boolean,
 *   status: string,
 *   reason: string|null,
 *   toolCalls: Array<Object>,
 *   fallbackToRawText: boolean,
 *   downgradedToJsonObject?: boolean
 * }>}
 */
const cleanToolCallsWithFallback = async (params = {}) => {
  const cfg = {
    enabled: params.cleanerConfig?.enabled ?? config.fallbackCleanerEnabled,
    baseUrl: params.cleanerConfig?.baseUrl ?? config.fallbackCleanerBaseUrl,
    apiKey: params.cleanerConfig?.apiKey ?? config.fallbackCleanerApiKey,
    model: params.cleanerConfig?.model ?? config.fallbackCleanerModel,
    timeoutMs: params.cleanerConfig?.timeoutMs ?? config.fallbackCleanerTimeoutMs
  };

  if (!cfg.enabled) {
    return {
      triggered: true,
      usedFallback: false,
      ok: false,
      status: 'disabled',
      reason: 'fallback cleaner disabled',
      toolCalls: [],
      fallbackToRawText: false
    };
  }

  const endpointUrl = resolveCompletionsUrl(cfg.baseUrl);
  if (!endpointUrl || !cfg.model) {
    logger.warn('FallbackCleaner 未配置 FALLBACK_CLEANER_BASE_URL 或 FALLBACK_CLEANER_MODEL，安全退回主模型原始文本', 'AGENT');
    return {
      triggered: true,
      usedFallback: false,
      ok: false,
      status: 'unconfigured',
      reason: 'missing base_url or model',
      toolCalls: [],
      fallbackToRawText: true
    };
  }

  const allowedNames = normalizeToolNameList(params.allowedToolNames);
  const toolSchemas = params.toolSchemas && typeof params.toolSchemas === 'object' ? params.toolSchemas : null;
  const messages = buildCleanerMessages({
    rawText: params.rawText,
    allowedNames,
    toolSchemas,
    toolChoice: params.toolChoice,
    triggerReason: params.triggerReason
  });

  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const httpPost = typeof params.httpPost === 'function' ? params.httpPost : axios.post;
  const totalTimeoutMs = Math.max(500, Number(cfg.timeoutMs) || 8000);
  const deadline = Date.now() + totalTimeoutMs;

  const postWithFormat = async (responseFormat) => {
    const remaining = deadline - Date.now();
    if (remaining <= 50) {
      const timeoutErr = new Error('Fallback cleaner timeout exceeded');
      timeoutErr.code = 'ECONNABORTED';
      throw timeoutErr;
    }
    const payload = {
      model: cfg.model,
      temperature: 0,
      stream: false,
      messages,
      response_format: responseFormat
    };
    return httpPost(endpointUrl, payload, { headers, timeout: remaining });
  };

  let response;
  let downgradedToJsonObject = false;
  try {
    try {
      response = await postWithFormat(FALLBACK_RESPONSE_SCHEMA);
    } catch (firstErr) {
      if (!isJsonSchemaUnsupportedError(firstErr)) throw firstErr;
      logger.warn('FallbackCleaner 上游不支持 response_format=json_schema，自动降级为 json_object', 'AGENT');
      downgradedToJsonObject = true;
      response = await postWithFormat(FALLBACK_JSON_OBJECT_FORMAT);
    }
  } catch (error) {
    const isTimeout = error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT' || /timeout/i.test(String(error?.message || ''));
    logger.warn(
      `FallbackCleaner 调用失败 (${isTimeout ? 'timeout' : (error?.response?.status || error?.code || 'error')})，安全退回主模型原始文本`,
      'AGENT'
    );
    return {
      triggered: true,
      usedFallback: true,
      ok: false,
      status: isTimeout ? 'timeout' : 'error',
      reason: error?.message || 'fallback request failed',
      toolCalls: [],
      fallbackToRawText: true,
      downgradedToJsonObject
    };
  }

  const parsed = extractCleanerJson(response?.data);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    logger.warn(`FallbackCleaner 返回非合法 JSON (${parsed.error || 'not an object'})，安全退回原始文本`, 'AGENT');
    return {
      triggered: true,
      usedFallback: true,
      ok: false,
      status: 'error',
      reason: parsed.error || 'invalid cleaner json',
      toolCalls: [],
      fallbackToRawText: true,
      downgradedToJsonObject
    };
  }

  const result = parsed.value;
  const status = typeof result.status === 'string' ? result.status.trim() : '';
  if (!VALID_STATUSES.has(status) || status !== 'ok') {
    const safeStatus = VALID_STATUSES.has(status) ? status : 'error';
    logger.info(`FallbackCleaner 裁决 status=${safeStatus}，安全退回主模型原始文本`, 'AGENT');
    return {
      triggered: true,
      usedFallback: true,
      ok: false,
      status: safeStatus,
      reason: `cleaner returned status=${safeStatus}`,
      toolCalls: [],
      fallbackToRawText: true,
      downgradedToJsonObject
    };
  }

  if (!Array.isArray(result.tool_calls) || result.tool_calls.length === 0) {
    return {
      triggered: true,
      usedFallback: true,
      ok: false,
      status: 'validation_failed',
      reason: 'status=ok but tool_calls is empty',
      toolCalls: [],
      fallbackToRawText: true,
      downgradedToJsonObject
    };
  }

  // 防幻觉二次 Schema 严格校验（每条调用都必须过工具名 + 必填项 + 类型校验）
  const validatedCalls = [];
  for (let i = 0; i < result.tool_calls.length; i += 1) {
    const item = result.tool_calls[i];
    if (!isPlainObject(item)) {
      return {
        triggered: true,
        usedFallback: true,
        ok: false,
        status: 'validation_failed',
        reason: `tool_calls[${i}] is not an object`,
        toolCalls: [],
        fallbackToRawText: true,
        downgradedToJsonObject
      };
    }
    const checked = coerceAndValidateToolCall(item.name, item.arguments, {
      allowedToolNames: allowedNames,
      toolSchemas,
      isRawXmlParams: false
    });
    if (!checked.valid) {
      logger.warn(
        `FallbackCleaner 输出未通过二次 Schema 校验 (${item.name || 'unnamed'}: ${checked.errors.map(e => e.reason || e.type).join('; ')})，安全退回原始文本`,
        'AGENT'
      );
      return {
        triggered: true,
        usedFallback: true,
        ok: false,
        status: 'validation_failed',
        reason: checked.errors.map(e => e.reason || e.type).join('; '),
        toolCalls: [],
        fallbackToRawText: true,
        downgradedToJsonObject
      };
    }
    validatedCalls.push(createStandardToolCall(item.name.trim(), checked.arguments, i));
  }

  // 若 tool_choice 指定了特定工具名，二次校验确保命中该工具
  const requiredSpecificName = params.toolChoice && typeof params.toolChoice === 'object'
    ? params.toolChoice.function?.name
    : null;
  if (requiredSpecificName && !validatedCalls.some(c => c.function.name === requiredSpecificName)) {
    logger.warn(
      `FallbackCleaner 提取结果未包含 tool_choice 指定的 ${requiredSpecificName}，安全退回原始文本`,
      'AGENT'
    );
    return {
      triggered: true,
      usedFallback: true,
      ok: false,
      status: 'validation_failed',
      reason: `missing required tool "${requiredSpecificName}"`,
      toolCalls: [],
      fallbackToRawText: true,
      downgradedToJsonObject
    };
  }

  logger.info(
    `FallbackCleaner 慢通道清洗成功并通过二次 Schema 校验（${validatedCalls.length} 个调用：${validatedCalls.map(c => c.function.name).join(', ')}）`,
    'AGENT'
  );
  return {
    triggered: true,
    usedFallback: true,
    ok: true,
    status: 'ok',
    reason: null,
    toolCalls: validatedCalls,
    fallbackToRawText: false,
    downgradedToJsonObject
  };
};

module.exports = {
  FALLBACK_RESPONSE_SCHEMA,
  FALLBACK_JSON_OBJECT_FORMAT,
  resolveCompletionsUrl,
  detectUnwrappedToolIntent,
  shouldTriggerFallbackCleaner,
  buildCleanerMessages,
  isJsonSchemaUnsupportedError,
  cleanToolCallsWithFallback
};
