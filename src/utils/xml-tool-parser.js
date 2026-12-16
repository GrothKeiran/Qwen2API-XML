'use strict';

const { coerceAndValidateToolCall, repairAndParseJson, isPlainObject } = require('./tool-schema.js');

const XML_OPEN_TAG_RE = /^<[ \t]*tool_call[ \t]*>/i;
const XML_CLOSE_TAG_SCAN_RE = /<[ \t]*\/[ \t]*tool_call[ \t]*>/gi;
const XML_OPEN_PREFIX_CANONICAL = '<tool_call>';
const XML_THINK_OPEN_RE = /^<[ \t]*(?:think|thinking)[ \t]*>/i;
const XML_THINK_CLOSE_RE = /^<[ \t]*\/[ \t]*(?:think|thinking)[ \t]*>/i;
const XML_THINK_OPEN_CANDIDATES = ['<think>', '<thinking>'];
const XML_THINK_CLOSE_CANDIDATES = ['</think>', '</thinking>'];

// 检测文本中是否存在工具调用 XML 标签痕迹（用于慢通道条件 1：残缺/未闭合 XML）
const XML_TOOL_TAG_SIGNAL_RE = /<[ \t]*\/?[ \t]*tool_call\b|<[ \t]*param[ \t]+name[ \t]*=/i;

/**
 * 判断 text（以 '<' 开头）是否是 <tool_call> 开标签的真前缀（支持标签内可选空格/Tab）。
 * 用于 SSE 流式前缀缓冲：一旦命中即暂停推送正文，直到确认是/不是工具标签。
 * @param {string} text
 * @returns {boolean}
 */
const isXmlToolCallOpenPrefix = (text) => {
  if (typeof text !== 'string' || !text.startsWith('<')) return false;
  if (text.length > 32) return false;
  // 去掉 '<' 后的可选空白，再检查剩余部分是否是 "tool_call" + 可选空白 + ">" 的前缀
  const afterLt = text.slice(1).replace(/^[ \t]*/, '');
  if (afterLt === '') return true;
  const lower = afterLt.toLowerCase();
  const keyword = 'tool_call';
  if (lower.length <= keyword.length) {
    return keyword.startsWith(lower);
  }
  if (!lower.startsWith(keyword)) return false;
  const rest = lower.slice(keyword.length);
  return /^[ \t]*$/.test(rest);
};

/**
 * 判断 text（以 '<' 开头）是否是 </tool_call> 闭标签的真前缀（支持标签内可选空白）。
 * 用于 SSE 流式前缀缓冲，防止跨 chunk 切开的孤儿 </tool_call> 泄漏进正文。
 * @param {string} text
 * @returns {boolean}
 */
const isXmlToolCallClosePrefix = (text) => {
  if (typeof text !== 'string' || !text.startsWith('<')) return false;
  if (text.length > 32) return false;
  const afterLt = text.slice(1).replace(/^[ \t]*/, '');
  if (afterLt === '') return true;
  if (!afterLt.startsWith('/')) return false;
  const afterSlash = afterLt.slice(1).replace(/^[ \t]*/, '');
  if (afterSlash === '') return true;
  const lower = afterSlash.toLowerCase();
  const keyword = 'tool_call';
  if (lower.length <= keyword.length) {
    return keyword.startsWith(lower);
  }
  if (!lower.startsWith(keyword)) return false;
  return /^[ \t]*$/.test(lower.slice(keyword.length));
};

/**
 * 判断 text（以 '<' 开头）是否是 <think>/<thinking> 或 </think>/</thinking> 的真前缀。
 * @param {string} text
 * @param {boolean} closing
 * @returns {boolean}
 */
const isXmlThinkTagPrefix = (text, closing = false) => {
  if (typeof text !== 'string' || !text.startsWith('<')) return false;
  if (text.length > 24) return false;
  const normalized = text.toLowerCase().replace(/^<[ \t]*/, '<').replace(/^<\/[ \t]*/, '</').replace(/[ \t]+>$/, '>');
  const candidates = closing ? XML_THINK_CLOSE_CANDIDATES : XML_THINK_OPEN_CANDIDATES;
  if (closing && normalized === '<') return true;
  if (closing && normalized === '</') return true;
  return candidates.some(tag => tag.startsWith(normalized) && tag !== normalized);
};

/**
 * 去掉 XML <param> 内部紧贴开/闭标签的至多单个排版换行，保留其余全部原始字符
 * （绝不 trim 缩进空格，绝不对引号/反斜杠/内部换行做反转义）。
 * 若值整体被 <![CDATA[...]]> 包裹则解包。
 * @param {string} raw
 * @returns {string}
 */
const normalizeXmlParamRawValue = (raw) => {
  let text = String(raw ?? '');
  // 剥离紧贴开/闭标签的单个排版换行
  if (text.startsWith('\r\n')) text = text.slice(2);
  else if (text.startsWith('\n')) text = text.slice(1);
  if (text.endsWith('\r\n')) text = text.slice(0, -2);
  else if (text.endsWith('\n')) text = text.slice(0, -1);

  const cdataMatch = text.match(/^[ \t]*<!\[CDATA\[([\s\S]*)\]\]>[ \t]*$/);
  if (cdataMatch) return cdataMatch[1];
  return text;
};

/**
 * 在 blockText 中从 start 开始查找对应 </tool_call> 的结束范围。
 * 若候选 </tool_call> 落在未闭合的 <param ...> 内部且后方仍有 </param> + </tool_call>，
 * 则跳过内嵌的字面 </tool_call>，避免代码编辑参数含示例标签时被提前截断。
 * @param {string} text - 从 <tool_call> 开标签**之后**开始的文本
 * @returns {{ closeStart: number, closeEnd: number } | null}
 */
const findXmlToolCallClose = (text, options = {}) => {
  const waitForParamClose = options.waitForParamClose === true;
  XML_CLOSE_TAG_SCAN_RE.lastIndex = 0;
  const matches = [];
  let m;
  while ((m = XML_CLOSE_TAG_SCAN_RE.exec(text)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length });
  }
  if (matches.length === 0) return null;

  for (let i = 0; i < matches.length; i += 1) {
    const candidate = matches[i];
    const before = text.slice(0, candidate.start);
    const openParams = (before.match(/<[ \t]*param\b[^>]*>/gi) || []).length;
    const closeParams = (before.match(/<[ \t]*\/[ \t]*param[ \t]*>/gi) || []).length;
    if (openParams <= closeParams) {
      return { closeStart: candidate.start, closeEnd: candidate.end };
    }
    const afterCandidate = text.slice(candidate.end);
    // 流式尚未结束时：若当前候选 </tool_call> 处于未闭合的 <param> 内部，且后方尚未出现新的 <tool_call>，
    // 继续等待后续 chunk，避免代码参数中的字面 </tool_call> 造成提前截断。
    if (waitForParamClose && i === matches.length - 1 && !/<[ \t]*tool_call\b/i.test(afterCandidate)) {
      return null;
    }
    // 仍有未闭合 <param>：只有当后方在下一个 <tool_call> / <param> 开标签之前就出现 </param>，
    // 才说明此处的 </tool_call> 是嵌在参数正文里的字面文本；否则当前块本身缺 </param>，照常在此闭合。
    const nextCloseParam = afterCandidate.search(/<[ \t]*\/[ \t]*param[ \t]*>/i);
    const nextOpenBlock = afterCandidate.search(/<[ \t]*(?:tool_call|param)\b/i);
    const closedInsideSameParam = nextCloseParam !== -1 && (nextOpenBlock === -1 || nextCloseParam < nextOpenBlock);
    if (!closedInsideSameParam) {
      return { closeStart: candidate.start, closeEnd: candidate.end };
    }
  }
  if (waitForParamClose) return null;
  const last = matches[matches.length - 1];
  return { closeStart: last.start, closeEnd: last.end };
};

/**
 * 从 <tool_call> 内部提取所有 <param name="...">...</param> 键值对。
 * 容错处理参数值中恰好出现字面 `</param>` 的情况：优先选择后面紧跟 `<param` 或正文末尾的闭合标签。
 * @param {string} body - 去掉 <name>...</name> 后的剩余文本
 * @returns {{ ok: true, params: Record<string, string> } | { ok: false, error: Object }}
 */
const extractXmlParams = (body) => {
  const params = Object.create(null);
  let cursor = 0;
  const openRe = /<[ \t]*param\b([^>]*)>/gi;
  const closeRe = /<[ \t]*\/[ \t]*param[ \t]*>/gi;

  while (cursor < body.length) {
    openRe.lastIndex = cursor;
    const openMatch = openRe.exec(body);
    if (!openMatch) {
      const leftover = body.slice(cursor).trim();
      // 残余未闭合 <param 或游离非空白内容
      if (/<[ \t]*param\b/i.test(leftover) || /<[ \t]*\/[ \t]*param\b/i.test(leftover)) {
        return {
          ok: false,
          error: { type: 'malformed_xml', raw: leftover, reason: 'unclosed or stray <param> tag' }
        };
      }
      break;
    }

    const gap = body.slice(cursor, openMatch.index).trim();
    if (gap && /<[ \t]*\/?[ \t]*(?:param|name|tool_call)\b/i.test(gap)) {
      return {
        ok: false,
        error: { type: 'malformed_xml', raw: gap, reason: 'unexpected XML tag between <param> elements' }
      };
    }

    const attrs = openMatch[1] || '';
    const nameMatch = attrs.match(/\bname[ \t]*=[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/i);
    const paramName = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim();
    if (!paramName) {
      return {
        ok: false,
        error: { type: 'malformed_xml', raw: openMatch[0], reason: '<param> missing name attribute' }
      };
    }

    const valueStart = openMatch.index + openMatch[0].length;
    closeRe.lastIndex = valueStart;
    const closeCandidates = [];
    let cm;
    while ((cm = closeRe.exec(body)) !== null) {
      closeCandidates.push({ start: cm.index, end: cm.index + cm[0].length });
    }
    if (closeCandidates.length === 0) {
      return {
        ok: false,
        error: { type: 'malformed_xml', raw: body.slice(openMatch.index), reason: `unclosed <param name="${paramName}">` }
      };
    }

    // 选择第一个后面紧跟空白+<param 或空白+结尾的 </param>，防代码正文里含字面 </param>
    let chosen = null;
    for (const candidate of closeCandidates) {
      const after = body.slice(candidate.end);
      if (/^[ \t\r\n]*$/.test(after) || /^[ \t\r\n]*<[ \t]*param\b/i.test(after)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) chosen = closeCandidates[0];

    const rawValue = normalizeXmlParamRawValue(body.slice(valueStart, chosen.start));
    params[paramName] = rawValue;
    cursor = chosen.end;
  }

  return { ok: true, params };
};

/**
 * 解析单个 <tool_call>...</tool_call> 块的内部文本，并执行快通道 Schema 类型转换与严格校验。
 * 主协议：纯 XML `<name>...</name><param name="...">...</param>`；
 * 容错：若模型惯性在 <tool_call> 内输出 JSON 负载，则经 jsonrepair 解析并走同一套 Schema 严格校验。
 *
 * @param {string} blockInner - <tool_call> 与 </tool_call> 之间的文本
 * @param {{ allowedToolNames?: Set<string>|Array<string>|null, toolSchemas?: Object|null }} [options]
 * @returns {{
 *   payload?: { name: string, arguments: Object },
 *   repaired?: boolean,
 *   error?: Object,
 *   errors?: Array<Object>,
 *   format?: 'xml' | 'json_compat'
 * }}
 */
const parseXmlToolCallBlock = (blockInner, options = {}) => {
  const inner = String(blockInner ?? '');
  const trimmed = inner.trim();
  if (!trimmed) {
    return {
      error: { type: 'malformed_xml', raw: inner, reason: 'empty <tool_call> block' }
    };
  }

  const nameMatch = inner.match(/<[ \t]*name[ \t]*>([\s\S]*?)<[ \t]*\/[ \t]*name[ \t]*>/i);
  if (nameMatch) {
    const toolName = nameMatch[1].trim();
    if (!toolName) {
      return {
        error: { type: 'missing_tool_name', raw: inner, reason: 'empty <name> tag' }
      };
    }
    const beforeName = inner.slice(0, nameMatch.index);
    const afterName = inner.slice(nameMatch.index + nameMatch[0].length);
    const paramRegion = `${beforeName}\n${afterName}`;

    const extracted = extractXmlParams(paramRegion);
    if (!extracted.ok) {
      return { error: extracted.error };
    }

    const validated = coerceAndValidateToolCall(toolName, extracted.params, {
      allowedToolNames: options.allowedToolNames,
      toolSchemas: options.toolSchemas,
      isRawXmlParams: true
    });

    if (!validated.valid) {
      return {
        error: validated.errors[0],
        errors: validated.errors,
        format: 'xml'
      };
    }

    return {
      payload: { name: toolName, arguments: validated.arguments },
      repaired: validated.repaired,
      format: 'xml'
    };
  }

  // 兼容：若没有 <name> 标签，但内部是裸 JSON 对象（例如模型 RL 惯性输出 JSON）
  if (trimmed.startsWith('{')) {
    const jsonResult = repairAndParseJson(trimmed);
    if (!jsonResult.ok || !isPlainObject(jsonResult.value)) {
      return {
        error: { type: 'invalid_json', raw: inner, reason: jsonResult.error || 'not an object' }
      };
    }
    const obj = jsonResult.value;
    const toolName = typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : (typeof obj.tool === 'string' && obj.tool.trim()
        ? obj.tool.trim()
        : (typeof obj.function === 'string' && obj.function.trim() ? obj.function.trim() : ''));
    if (!toolName) {
      return {
        error: { type: 'missing_tool_name', raw: inner, reason: 'JSON tool call missing name' }
      };
    }
    let rawArgs = obj.arguments ?? obj.parameters ?? obj.args ?? {};
    if (typeof rawArgs === 'string') {
      const parsedArgs = repairAndParseJson(rawArgs);
      if (!parsedArgs.ok || !isPlainObject(parsedArgs.value)) {
        return {
          error: { type: 'invalid_arguments', name: toolName, raw: inner, reason: 'arguments string is not valid JSON object' }
        };
      }
      rawArgs = parsedArgs.value;
    }
    if (!isPlainObject(rawArgs)) {
      return {
        error: { type: 'invalid_arguments', name: toolName, raw: inner, reason: 'arguments must be an object' }
      };
    }

    const validated = coerceAndValidateToolCall(toolName, rawArgs, {
      allowedToolNames: options.allowedToolNames,
      toolSchemas: options.toolSchemas,
      isRawXmlParams: false
    });
    if (!validated.valid) {
      return {
        error: validated.errors[0],
        errors: validated.errors,
        format: 'json_compat'
      };
    }
    return {
      payload: { name: toolName, arguments: validated.arguments },
      repaired: jsonResult.repaired,
      format: 'json_compat'
    };
  }

  const hasParamTag = /<[ \t]*param\b/i.test(inner);
  return {
    error: {
      type: hasParamTag ? 'missing_tool_name' : 'malformed_xml',
      raw: inner,
      reason: 'missing <name> tag in <tool_call>'
    }
  };
};

/**
 * 将历史 assistant.tool_calls 的单个调用序列化为规范 XML <tool_call> 块，
 * 以便多轮历史回写完全遵循新 XML 协议。
 * @param {string} name
 * @param {Object|string|null|undefined} rawArgs
 * @returns {string}
 */
const formatToolCallAsXml = (name, rawArgs) => {
  let argsObj = rawArgs;
  if (typeof argsObj === 'string') {
    const parsed = repairAndParseJson(argsObj);
    if (parsed.ok && isPlainObject(parsed.value)) {
      argsObj = parsed.value;
    } else {
      argsObj = {};
    }
  }
  if (!isPlainObject(argsObj)) argsObj = {};

  const lines = ['<tool_call>', `<name>${String(name || 'unknown')}</name>`];
  for (const [key, val] of Object.entries(argsObj)) {
    if (val === undefined) continue;
    const serialized = typeof val === 'string'
      ? val
      : (val === null ? 'null' : (typeof val === 'object' ? JSON.stringify(val) : String(val)));
    lines.push(`<param name="${key}">${serialized}</param>`);
  }
  lines.push('</tool_call>');
  return lines.join('\n');
};

/**
 * 去除代码围栏与 <think> 块后再检测是否含 XML 工具标签痕迹，避免对文档或思考内容误判。
 * @param {string} text
 * @returns {boolean}
 */
const stripThinkAndCodeForSignal = (text) => String(text || '')
  .replace(/<[ \t]*(?:think|thinking)[ \t]*>[\s\S]*?<[ \t]*\/[ \t]*(?:think|thinking)[ \t]*>/gi, '')
  .replace(/```[\s\S]*?```/g, '')
  .replace(/`[^`\n]*`/g, '');

const hasXmlToolTagSignal = (text) => XML_TOOL_TAG_SIGNAL_RE.test(stripThinkAndCodeForSignal(text));

module.exports = {
  XML_OPEN_TAG_RE,
  XML_CLOSE_TAG_SCAN_RE,
  XML_OPEN_PREFIX_CANONICAL,
  XML_THINK_OPEN_RE,
  XML_THINK_CLOSE_RE,
  isXmlToolCallOpenPrefix,
  isXmlToolCallClosePrefix,
  isXmlThinkTagPrefix,
  normalizeXmlParamRawValue,
  findXmlToolCallClose,
  extractXmlParams,
  parseXmlToolCallBlock,
  formatToolCallAsXml,
  stripThinkAndCodeForSignal,
  hasXmlToolTagSignal
};
