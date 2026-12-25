import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy, configFromEnv } from '../src/server.js';
import { redact } from '../src/guards.js';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

test('redacts PII but leaves ordinary numbers', () => {
  assert.equal(redact('a@b.co 4111 1111 1111 1111'), '[EMAIL] [CARD]');
  assert.equal(redact('order 1234567890'), 'order 1234567890');
});

test('records, replays, validates and enforces budget', async (t) => {
  let calls = 0, seen = '';
  const upstream = http.createServer(async (req, res) => {
    calls++;
    seen = '';
    for await (const c of req) seen += c;
    res.end(JSON.stringify({ choices: [{ message: { content: '{"n":1}' } }], usage: { total_tokens: 10 } }));
  });
  const dir = await mkdtemp(join(tmpdir(), 'guard-'));
  await writeFile(join(dir, 'num.json'), '{"type":"object","required":["n"]}');
  await writeFile(join(dir, 'str.json'), '{"type":"string"}');
  const proxy = createProxy({ ...configFromEnv({}), openai: await listen(upstream), fixtures: join(dir, 'fx'), schemas: dir, maxRequest: 2000 });
  const url = await listen(proxy);
  t.after(() => { proxy.close(); upstream.close(); });
  const call = (schema, extra = {}) => fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-guard-schema': schema },
    body: JSON.stringify({ model: 'm', max_tokens: 50, messages: [{ role: 'user', content: 'x@y.com' }], ...extra }),
  });

  assert.equal((await call('num')).headers.get('x-guard-source'), 'live');
  assert.ok(seen.includes('[EMAIL]') && !seen.includes('x@y.com'));
  assert.equal((await call('num')).headers.get('x-guard-source'), 'replay');
  assert.equal(calls, 1);
  assert.equal((await call('str')).status, 422);
  assert.equal((await call('num', { max_tokens: 5000 })).status, 429);
});
