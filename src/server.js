#!/usr/bin/env node
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redact, checkOutput } from './guards.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODES = ['live', 'record', 'replay', 'auto'];
const FORWARD = ['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'openai-organization'];

export function configFromEnv(env = process.env) {
  return {
    mode: env.GUARD_MODE || 'auto',
    maxRequest: Number(env.MAX_REQUEST_TOKENS || 8000),
    maxTotal: Number(env.MAX_TOTAL_TOKENS || 100000),
    openai: env.OPENAI_UPSTREAM || 'https://api.openai.com',
    anthropic: env.ANTHROPIC_UPSTREAM || 'https://api.anthropic.com',
    fixtures: env.FIXTURES_DIR || join(ROOT, 'fixtures'),
    schemas: env.SCHEMAS_DIR || join(ROOT, 'schemas'),
  };
}

const stable = (v) => Array.isArray(v) ? v.map(stable)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 2_000_000) throw new HttpError(413, 'Request body is over 2 MB');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object') return body;
  } catch { /* reported below */ }
  throw new HttpError(400, 'Request body must be a JSON object');
}

export function createProxy(config = configFromEnv()) {
  if (!MODES.includes(config.mode)) throw new Error(`GUARD_MODE must be one of ${MODES.join(', ')}`);
  if (![config.maxRequest, config.maxTotal].every((n) => Number.isFinite(n) && n > 0)) {
    throw new Error('Token limits must be positive numbers');
  }
  const state = { used: 0, requests: 0, blocked: 0, replayed: 0, redactions: 0, log: [] };

  async function handle(req, res, entry) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Send application/json');
    const body = await readBody(req);
    if (body.stream) throw new HttpError(400, 'Streaming is not supported: set "stream": false');
    entry.model = String(body.model || '');

    const name = req.headers['x-guard-schema'];
    let schema;
    if (name) {
      if (!/^[\w-]+$/.test(name)) throw new HttpError(400, 'Invalid schema name');
      try { schema = JSON.parse(await readFile(join(config.schemas, `${name}.json`), 'utf8')); }
      catch { throw new HttpError(400, `Schema "${name}" is missing or is not valid JSON`); }
    }

    const counts = {};
    const safe = redact(body, counts);
    // The key hashes the original request, so two different emails never share a fixture.
    const key = createHash('sha256').update(JSON.stringify(stable([req.url, name || null, body]))).digest('hex').slice(0, 24);
    const file = join(config.fixtures, `${key}.json`);
    let status, data, source = 'live';

    if (config.mode === 'replay' || config.mode === 'auto') {
      try { ({ status, response: data } = JSON.parse(await readFile(file, 'utf8'))); source = 'replay'; }
      catch (err) {
        if (err.code !== 'ENOENT') throw new HttpError(500, `Fixture ${key} is unreadable`);
        if (config.mode === 'replay') throw new HttpError(404, `No fixture for this request (${key})`);
      }
    }

    let reserved = 0;
    if (source === 'live') {
      // Rough estimate (4 characters per token), corrected by the provider's usage numbers.
      const estimate = Math.ceil(JSON.stringify(safe).length / 4)
        + Number(body.max_completion_tokens || body.max_tokens || 1024) * Number(body.n || 1);
      if (estimate > config.maxRequest) throw new HttpError(429, `Request needs about ${estimate} tokens; limit is ${config.maxRequest}`);
      if (state.used + estimate > config.maxTotal) throw new HttpError(429, 'Total token budget is used up');
      state.used += (reserved = estimate);

      try {
        const base = req.url === '/v1/messages' ? config.anthropic : config.openai;
        const headers = { 'content-type': 'application/json' };
        for (const h of FORWARD) if (req.headers[h]) headers[h] = req.headers[h];
        const upstream = await fetch(base + req.url, {
          method: 'POST', headers, body: JSON.stringify(safe), signal: AbortSignal.timeout(120_000),
        });
        status = upstream.status;
        data = await upstream.json();
      } catch {
        state.used -= reserved;
        throw new HttpError(502, 'Upstream request failed or returned non-JSON');
      }
      const u = data.usage;
      const actual = !u ? (status < 300 ? reserved : 0)
        : u.total_tokens ?? (u.input_tokens || 0) + (u.output_tokens || 0)
          + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      state.used += actual - reserved;
      entry.tokens = actual;
    }

    entry.source = source;
    const ok = status >= 200 && status < 300;
    if (ok) data = redact(data, counts);
    entry.redactions = Object.values(counts).reduce((a, b) => a + b, 0);
    state.redactions += entry.redactions;

    if (ok && schema) {
      const errors = checkOutput(data, schema);
      if (errors.length) throw new HttpError(422, 'Model output does not match the schema', errors.slice(0, 20));
    }
    if (ok && source === 'live' && config.mode !== 'live') {
      await mkdir(config.fixtures, { recursive: true });
      await writeFile(file, JSON.stringify({ path: req.url, request: safe, status, response: data }, null, 2));
    }
    if (source === 'replay') state.replayed++;
    entry.status = status;
    send(res, status, data, { 'x-guard-source': source, 'x-guard-fixture': key });
  }

  return http.createServer(async (req, res) => {
    const entry = { time: new Date().toISOString(), path: req.url, model: '', tokens: 0, redactions: 0, source: '-' };
    try {
      // Blocks DNS rebinding from web pages.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) throw new HttpError(403, 'Local access only');
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(await readFile(join(ROOT, 'public', 'index.html')));
      }
      if (req.method === 'GET' && req.url === '/api/state') {
        const files = await readdir(config.fixtures).catch(() => []);
        return send(res, 200, { ...state, mode: config.mode, maxTotal: config.maxTotal,
          maxRequest: config.maxRequest, fixtures: files.filter((f) => f.endsWith('.json')).length });
      }
      if (req.method === 'POST' && req.url === '/api/reset') {
        if (!req.headers['x-guard-ui']) throw new HttpError(403, 'Missing x-guard-ui header');
        Object.assign(state, { used: 0, requests: 0, blocked: 0, replayed: 0, redactions: 0, log: [] });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && ['/v1/chat/completions', '/v1/messages'].includes(req.url)) {
        state.requests++;
        try { await handle(req, res, entry); }
        catch (err) {
          state.blocked++;
          entry.status = err.status || 500;
          entry.note = err.status ? err.message : 'Internal error';
          throw err;
        } finally {
          state.log = [entry, ...state.log].slice(0, 100);
        }
        return;
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (!err.status) console.error(err);
      send(res, err.status || 500, { error: { message: err.status ? err.message : 'Internal error', details: err.details } });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configFromEnv();
  const port = Number(process.env.PORT || 8787);
  createProxy(config).listen(port, '127.0.0.1', () => console.log(`Guardrail proxy (${config.mode}) on http://localhost:${port}`));
}
