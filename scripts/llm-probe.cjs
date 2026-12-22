// One chat call to the configured gateway, no retries. Prints the HTTP status and rate-limit
// headers only (never the key or the response body).
//   node --env-file=.env scripts/llm-probe.cjs
'use strict';
const base = (process.env.LLM_BASE_URL || '').replace(/\/+$/, '');
if (!base || !process.env.LLM_API_KEY || !process.env.LLM_MODEL) {
  console.error('LLM_BASE_URL, LLM_API_KEY and LLM_MODEL must be set');
  process.exit(2);
}
fetch(`${base}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.LLM_API_KEY}` },
  body: JSON.stringify({ model: process.env.LLM_MODEL, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8 }),
})
  .then((r) => {
    console.log(`status ${r.status}`);
    for (const [k, v] of r.headers) if (/ratelimit|retry-after/i.test(k)) console.log(`${k}: ${v}`);
    process.exitCode = r.status === 429 ? 3 : r.ok ? 0 : 1;
  })
  .catch((err) => {
    console.error(`request failed: ${err.name}`);
    process.exitCode = 1;
  });
