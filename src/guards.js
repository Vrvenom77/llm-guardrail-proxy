const luhn = (s) => {
  const d = s.replace(/\D/g, '').split('').reverse().map(Number);
  return d.reduce((sum, n, i) => sum + (i % 2 ? (n * 2 > 9 ? n * 2 - 9 : n * 2) : n), 0) % 10 === 0;
};

const RULES = [
  ['EMAIL', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['SECRET', /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/g],
  ['SSN', /\b\d{3}-\d{2}-\d{4}\b/g],
  ['CARD', /\b\d(?:[ -]?\d){12,18}\b/g, luhn],
  ['PHONE', /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]\d{3}[ .-]\d{4}\b|\+\d{10,14}\b/g],
];

// Identifiers and binary/signed payloads must pass through unchanged.
const SKIP = new Set(['id', 'model', 'data', 'signature', 'thinking', 'tool_use_id', 'tool_call_id']);

export function redact(value, counts = {}) {
  if (typeof value === 'string') {
    return RULES.reduce((text, [name, re, valid]) => text.replace(re, (m) => {
      if (valid && !valid(m)) return m;
      counts[name] = (counts[name] || 0) + 1;
      return `[${name}]`;
    }), value);
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, counts));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SKIP.has(k) ? v : redact(v, counts)]));
  }
  return value;
}

const KNOWN = new Set(['$schema', 'title', 'description', 'type', 'properties', 'required',
  'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']);

const isType = (v, t) =>
  t === 'null' ? v === null
  : t === 'array' ? Array.isArray(v)
  : t === 'integer' ? Number.isInteger(v)
  : t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
  : typeof v === t;

/** Validates a subset of JSON Schema. Unsupported keywords are errors, never silently ignored. */
export function validate(value, schema, path = '$') {
  const errors = Object.keys(schema).filter((k) => !KNOWN.has(k)).map((k) => `${path}: unsupported keyword "${k}"`);
  const fail = (msg) => errors.push(`${path}: ${msg}`);
  if (schema.type && ![schema.type].flat().some((t) => isType(value, t))) {
    fail(`expected ${schema.type}`);
    return errors;
  }
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) fail('not in enum');
  if (typeof value === 'number') {
    if (value < schema.minimum) fail(`below minimum ${schema.minimum}`);
    if (value > schema.maximum) fail(`above maximum ${schema.maximum}`);
  }
  if (typeof value === 'string' || Array.isArray(value)) {
    const [min, max] = Array.isArray(value) ? ['minItems', 'maxItems'] : ['minLength', 'maxLength'];
    if (value.length < schema[min]) fail(`shorter than ${min} ${schema[min]}`);
    if (value.length > schema[max]) fail(`longer than ${max} ${schema[max]}`);
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((v, i) => errors.push(...validate(v, schema.items, `${path}[${i}]`)));
  } else if (isType(value, 'object')) {
    const props = schema.properties || {};
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) fail(`missing "${key}"`);
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(props, key)) errors.push(...validate(v, props[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) fail(`unexpected "${key}"`);
    }
  }
  return errors;
}

/** Model output texts for OpenAI (choices) and Anthropic (content) responses. */
export function outputTexts(body) {
  if (body.choices) return body.choices.map((c) => c.message?.content ?? '');
  return [(body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')];
}

export function checkOutput(body, schema) {
  return outputTexts(body).flatMap((text) => {
    try { return validate(JSON.parse(text), schema); }
    catch { return ['$: output is not valid JSON']; }
  });
}
