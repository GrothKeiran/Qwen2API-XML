'use strict';

const { jsonrepair } = require('jsonrepair');

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const deepEqual = (a, b) => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
};

/**
 * 解析 JSON 文本，严格解析失败时使用 jsonrepair 轻量容错修复兜底。
 * @param {string} rawText
 * @returns {{ ok: true, value: *, repaired: boolean } | { ok: false, error: string }}
 */
const repairAndParseJson = (rawText) => {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'empty json input' };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed), repaired: false };
  } catch (strictErr) {
    try {
      const repairedText = jsonrepair(trimmed);
      const parsed = JSON.parse(repairedText);
      return { ok: true, value: parsed, repaired: true };
    } catch (repairErr) {
      return {
        ok: false,
        error: repairErr?.message || strictErr?.message || 'invalid json'
      };
    }
  }
};

/**
 * 从 JSON Schema 属性节点中提取允许的类型列表。
 * 支持 type 字符串、type 数组、anyOf / oneOf 以及隐式 object/array（带 properties/items）。
 * @param {Object|null|undefined} propSchema
 * @returns {string[]}
 */
const extractSchemaTypes = (propSchema) => {
  if (!propSchema || typeof propSchema !== 'object') return [];
  const types = new Set();
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'string') {
      types.add(node.type);
    } else if (Array.isArray(node.type)) {
      for (const t of node.type) {
        if (typeof t === 'string') types.add(t);
      }
    } else {
      if (node.properties && typeof node.properties === 'object') types.add('object');
      if (node.items && typeof node.items === 'object') types.add('array');
    }
    if (Array.isArray(node.anyOf)) node.anyOf.forEach(collect);
    if (Array.isArray(node.oneOf)) node.oneOf.forEach(collect);
  };
  collect(propSchema);
  return [...types];
};

const actualJsonType = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

const matchesSingleType = (value, type) => {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
};

/**
 * 将 XML <param> 中的原始文本值按工具 JSON Schema 自动做类型转换。
 * string 保持原始值不做转义/解析；object/array 允许内部写 JSON 并使用 jsonrepair 兜底。
 * @param {string} rawValue
 * @param {Object|null|undefined} propSchema
 * @returns {{ ok: true, value: *, repaired?: boolean } | { ok: false, expected: string, actual: string, reason: string }}
 */
const coerceXmlParamValue = (rawValue, propSchema) => {
  const raw = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
  const types = extractSchemaTypes(propSchema);

  // 未声明具体类型：按原始字符串保留，避免篡改用户文本
  if (types.length === 0) {
    return { ok: true, value: raw };
  }

  // 纯 string 类型：严禁做 JSON.parse，完整保留引号、反斜杠、换行符
  if (types.length === 1 && types[0] === 'string') {
    return { ok: true, value: raw };
  }

  const trimmed = raw.trim();
  const allowsString = types.includes('string');

  const tryType = (type) => {
    if (type === 'null') {
      if (trimmed.toLowerCase() === 'null') return { ok: true, value: null };
      return null;
    }
    if (type === 'boolean') {
      const lower = trimmed.toLowerCase();
      if (lower === 'true') return { ok: true, value: true };
      if (lower === 'false') return { ok: true, value: false };
      return null;
    }
    if (type === 'integer') {
      if (/^[+-]?\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isSafeInteger(num)) return { ok: true, value: num };
      }
      return null;
    }
    if (type === 'number') {
      if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return { ok: true, value: num };
      }
      return null;
    }
    if (type === 'array') {
      const parsed = repairAndParseJson(trimmed);
      if (parsed.ok && Array.isArray(parsed.value)) {
        return { ok: true, value: parsed.value, repaired: parsed.repaired };
      }
      return null;
    }
    if (type === 'object') {
      const parsed = repairAndParseJson(trimmed);
      if (parsed.ok && isPlainObject(parsed.value)) {
        return { ok: true, value: parsed.value, repaired: parsed.repaired };
      }
      return null;
    }
    return null;
  };

  // 按最具体类型优先尝试：null -> array/object -> boolean -> integer/number
  const ordered = ['null', 'array', 'object', 'boolean', 'integer', 'number']
    .filter(t => types.includes(t));

  for (const type of ordered) {
    const converted = tryType(type);
    if (converted) return converted;
  }

  if (allowsString) {
    return { ok: true, value: raw };
  }

  return {
    ok: false,
    expected: types.join('|'),
    actual: 'string',
    reason: `cannot coerce value to ${types.join('|')}`
  };
};

/**
 * 递归校验单个字段值是否符合 JSON Schema（类型、enum、嵌套 object/array）。
 * @param {*} value
 * @param {Object} propSchema
 * @param {string} toolName
 * @param {string} fieldPath
 * @param {Array<Object>} errors
 */
const validateValueAgainstSchema = (value, propSchema, toolName, fieldPath, errors) => {
  if (!propSchema || typeof propSchema !== 'object') return;

  const types = extractSchemaTypes(propSchema);
  if (types.length > 0 && !types.some(t => matchesSingleType(value, t))) {
    errors.push({
      type: 'schema_mismatch',
      subtype: 'invalid_type',
      name: toolName,
      field: fieldPath,
      expected: types.join('|'),
      actual: actualJsonType(value),
      reason: `field "${fieldPath}" expected ${types.join('|')}, got ${actualJsonType(value)}`
    });
    return;
  }

  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    if (!propSchema.enum.some(candidate => deepEqual(candidate, value))) {
      errors.push({
        type: 'schema_mismatch',
        subtype: 'enum_mismatch',
        name: toolName,
        field: fieldPath,
        reason: `field "${fieldPath}" value is not in allowed enum`
      });
      return;
    }
  }

  // 嵌套 object 校验
  if (isPlainObject(value)) {
    const objectSchema = propSchema.properties || propSchema.required
      ? propSchema
      : (Array.isArray(propSchema.anyOf)
        ? propSchema.anyOf.find(s => extractSchemaTypes(s).includes('object') && (s.properties || s.required))
        : (Array.isArray(propSchema.oneOf)
          ? propSchema.oneOf.find(s => extractSchemaTypes(s).includes('object') && (s.properties || s.required))
          : null));
    if (objectSchema) {
      const required = Array.isArray(objectSchema.required) ? objectSchema.required : [];
      const props = isPlainObject(objectSchema.properties) ? objectSchema.properties : {};
      for (const reqKey of required) {
        const hasKey = Object.prototype.hasOwnProperty.call(value, reqKey) && value[reqKey] !== undefined;
        const propTypes = extractSchemaTypes(props[reqKey]);
        const allowsNull = propTypes.includes('null');
        if (!hasKey || (value[reqKey] === null && !allowsNull)) {
          errors.push({
            type: 'schema_mismatch',
            subtype: 'missing_required',
            name: toolName,
            field: fieldPath ? `${fieldPath}.${reqKey}` : reqKey,
            reason: `missing required field "${fieldPath ? `${fieldPath}.${reqKey}` : reqKey}"`
          });
        }
      }
      for (const [k, v] of Object.entries(value)) {
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          validateValueAgainstSchema(v, props[k], toolName, fieldPath ? `${fieldPath}.${k}` : k, errors);
        } else if (objectSchema.additionalProperties === false) {
          errors.push({
            type: 'schema_mismatch',
            subtype: 'unexpected_property',
            name: toolName,
            field: fieldPath ? `${fieldPath}.${k}` : k,
            reason: `unexpected property "${k}"`
          });
        }
      }
    }
  }

  // 嵌套 array 元素校验
  if (Array.isArray(value)) {
    const itemsSchema = propSchema.items && isPlainObject(propSchema.items)
      ? propSchema.items
      : null;
    if (itemsSchema) {
      for (let i = 0; i < value.length; i += 1) {
        validateValueAgainstSchema(value[i], itemsSchema, toolName, `${fieldPath}[${i}]`, errors);
      }
    }
  }
};

/**
 * 统一的工具调用参数转换 + JSON Schema 严格校验入口（快通道与慢通道二次校验共用）。
 * @param {string} name - 工具名
 * @param {Object} rawArgs - 原始参数对象（XML 模式下值为原始字符串）
 * @param {Object} [options]
 * @param {Set<string>|Array<string>|null} [options.allowedToolNames]
 * @param {Object<string, Object>|null} [options.toolSchemas]
 * @param {boolean} [options.isRawXmlParams=false] - 是否执行 XML 字符串到 Schema 类型的自动转换
 * @returns {{ valid: boolean, arguments: Object, errors: Array<Object>, repaired: boolean }}
 */
const coerceAndValidateToolCall = (name, rawArgs, options = {}) => {
  const errors = [];
  let repaired = false;

  if (typeof name !== 'string' || !name.trim()) {
    return {
      valid: false,
      arguments: {},
      errors: [{ type: 'missing_tool_name', reason: 'tool name is empty' }],
      repaired: false
    };
  }
  const toolName = name.trim();

  // 1. 白名单检查
  const allowed = options.allowedToolNames
    ? (options.allowedToolNames instanceof Set ? options.allowedToolNames : new Set(options.allowedToolNames))
    : null;
  if (allowed && allowed.size > 0 && !allowed.has(toolName)) {
    return {
      valid: false,
      arguments: {},
      errors: [{ type: 'unknown_tool', name: toolName, reason: `unknown tool "${toolName}"` }],
      repaired: false
    };
  }

  if (!isPlainObject(rawArgs)) {
    return {
      valid: false,
      arguments: {},
      errors: [{ type: 'invalid_arguments', name: toolName, reason: 'arguments must be a plain object' }],
      repaired: false
    };
  }

  const toolSchemas = options.toolSchemas && typeof options.toolSchemas === 'object'
    ? options.toolSchemas
    : null;
  if (toolSchemas?.__duplicated__ instanceof Set && toolSchemas.__duplicated__.has(toolName)) {
    return {
      valid: false,
      arguments: {},
      errors: [{
        type: 'schema_mismatch',
        subtype: 'ambiguous_schema',
        name: toolName,
        reason: `tool "${toolName}" has duplicated declarations with ambiguous schema`
      }],
      repaired: false
    };
  }
  const schema = toolSchemas && Object.prototype.hasOwnProperty.call(toolSchemas, toolName)
    ? toolSchemas[toolName]
    : null;
  const properties = schema && isPlainObject(schema.properties) ? schema.properties : null;

  // 2. XML 原始参数值按 Schema 自动做类型转换
  const coerced = {};
  if (options.isRawXmlParams) {
    for (const [key, value] of Object.entries(rawArgs)) {
      const propSchema = properties && Object.prototype.hasOwnProperty.call(properties, key)
        ? properties[key]
        : null;
      const converted = coerceXmlParamValue(value, propSchema);
      if (!converted.ok) {
        errors.push({
          type: 'schema_mismatch',
          subtype: 'invalid_type',
          name: toolName,
          field: key,
          expected: converted.expected,
          actual: converted.actual,
          reason: `field "${key}" ${converted.reason}`
        });
        coerced[key] = value;
      } else {
        if (converted.repaired) repaired = true;
        coerced[key] = converted.value;
      }
    }
  } else {
    Object.assign(coerced, rawArgs);
  }

  // 3. Schema 严格校验（必填字段 + 类型匹配 + enum + 嵌套结构）
  if (schema && isPlainObject(schema)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of required) {
      const hasKey = Object.prototype.hasOwnProperty.call(coerced, reqKey) && coerced[reqKey] !== undefined;
      const propSchema = properties && Object.prototype.hasOwnProperty.call(properties, reqKey)
        ? properties[reqKey]
        : null;
      const allowsNull = extractSchemaTypes(propSchema).includes('null');
      if (!hasKey || (coerced[reqKey] === null && !allowsNull)) {
        errors.push({
          type: 'schema_mismatch',
          subtype: 'missing_required',
          name: toolName,
          field: reqKey,
          reason: `missing required parameter "${reqKey}"`
        });
      }
    }

    if (properties) {
      for (const [key, value] of Object.entries(coerced)) {
        // 已在 XML 转换阶段报错的字段避免重复报一次
        if (errors.some(e => e.field === key)) continue;
        if (Object.prototype.hasOwnProperty.call(properties, key)) {
          validateValueAgainstSchema(value, properties[key], toolName, key, errors);
        } else if (schema.additionalProperties === false) {
          errors.push({
            type: 'schema_mismatch',
            subtype: 'unexpected_property',
            name: toolName,
            field: key,
            reason: `unexpected parameter "${key}"`
          });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    arguments: coerced,
    errors,
    repaired
  };
};

module.exports = {
  isPlainObject,
  repairAndParseJson,
  extractSchemaTypes,
  coerceXmlParamValue,
  coerceAndValidateToolCall
};
