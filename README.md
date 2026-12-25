# LLM Guardrail Proxy

A local HTTP proxy between your app and OpenAI or Anthropic APIs. No dependencies.

- **Schema checks:** invalid model output returns `422`
- **PII redaction:** emails, phones, SSNs, card numbers and common API keys, in requests and responses
- **Token budgets:** per-request and total limits return `429`
- **Record/replay:** saved responses make CI deterministic
- **Dashboard:** http://localhost:8787

## Quick start

Needs Node.js 18 or newer.

```bash
npm start
OPENAI_API_KEY=sk-... node examples/client.js
npm test
```

## Use with an SDK

```js
new OpenAI({ baseURL: 'http://localhost:8787/v1' });
new Anthropic({ baseURL: 'http://localhost:8787' });
```

Add the header `x-guard-schema: sentiment` to validate output against `schemas/sentiment.json`.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `GUARD_MODE` | `auto` | `live` (no fixtures), `record` (always call and save), `replay` (never call), `auto` (replay, else call and save) |
| `MAX_REQUEST_TOKENS` | `8000` | Estimated limit per request |
| `MAX_TOTAL_TOKENS` | `100000` | Limit until restart or reset |
| `PORT` | `8787` | Listening port |
| `OPENAI_UPSTREAM`, `ANTHROPIC_UPSTREAM` | official APIs | Upstream base URLs |
| `FIXTURES_DIR`, `SCHEMAS_DIR` | `./fixtures`, `./schemas` | Folders |

On Windows PowerShell: `$env:GUARD_MODE="replay"; npm start`

## CI

Record locally with `GUARD_MODE=record`, review the files in `fixtures/`, remove `fixtures/` from `.gitignore`, commit them, and run CI with `GUARD_MODE=replay`.

## Limitations

- Only `POST /v1/chat/completions` and `POST /v1/messages`. No streaming.
- Redaction is pattern-based and best effort. It misses names and addresses, and does not inspect images, files or numeric JSON values. It is not a compliance guarantee.
- Schema support: `type`, `properties`, `required`, `additionalProperties: false`, `items`, `enum`, min/max for numbers, lengths and items. Other keywords are rejected.
- Schema checks apply to text output, not tool calls.
- Token estimates are approximate, so budgets are a safety net, not a billing cap. Counters reset on restart.
- Fixture keys are unsalted hashes of the original request. Do not publish fixtures made from real personal data.
- Local use only. It has no authentication, so do not expose it to a network.

## License

MIT
