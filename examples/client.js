// Run the proxy first, then: OPENAI_API_KEY=... node examples/client.js
const res = await fetch('http://localhost:8787/v1/chat/completions', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.OPENAI_API_KEY || 'replay-only'}`,
    'x-guard-schema': 'sentiment',
  },
  body: JSON.stringify({
    model: process.env.MODEL || 'gpt-4o-mini',
    max_tokens: 100,
    response_format: { type: 'json_object' },
    messages: [{ role: 'user', content: 'Reply as JSON with "sentiment" (positive, neutral, negative) and "confidence" (0-1): "Great service!" from jane@example.com' }],
  }),
});
console.log(res.status, res.headers.get('x-guard-source'));
console.log(JSON.stringify(await res.json(), null, 2));
