# Design decisions

## Queue design

- The API acknowledges a webhook after storing it and enqueuing its delivery
  id. GitHub gets a fast 202, and bursts wait in Redis instead of the request.
- Redis holds only delivery ids. Payloads stay in Postgres, so a Redis loss
  does not lose event data, and secrets in payloads are not copied to Redis.
- BullMQ retries failed jobs with exponential backoff (`QUEUE_BACKOFF_DELAY_MS`).
  After the last attempt the worker writes a `dead_letters` row
  (`ON CONFLICT DO NOTHING`, so repeated failure handlers write one row). A
  reconciler covers jobs that failed while the writer was down.
  `POST /dlq/:id/replay` re-enqueues a dead letter.
- Kafka was not used: one Redis instance covers the measured load of a
  self-hosted install, and BullMQ gives retries and failed-job state for free.

## Idempotency layers

1. **Delivery**: `events.delivery_id` is unique. A repeated `X-GitHub-Delivery`
   gets 200 `duplicate` and is not enqueued.
2. **Queue**: the BullMQ job id is the delivery id, so a retry or a second
   enqueue of the same delivery maps to the same job.
3. **Processing**: worker writes are upserts keyed on the event, so a worker
   killed after writing and then retried does not duplicate rows.
4. **Incidents**: anomalies and incidents use a deterministic `dedupe_key`
   from service, metric and onset window; `incidents.dedupe_key` is unique.

The replay test (`pnpm test:e2e`, `apps/worker/e2e/replay.e2e.ts`) sends one
signed delivery 1,000 times while killing the worker at least 3 times and
asserts one event row, one deployment row and no dead letters.

## Median and MAD

The baseline is the median of a trailing window (default 1 hour), and the
spread is the median absolute deviation. The score is the distance from the
median in MAD units. A past spike moves the median and MAD very little, while
it inflates a mean and standard deviation and hides the next spike. A MAD
floor (relative and absolute) stops near-constant series from scoring tiny
changes as anomalies. An anomaly needs several consecutive points above the
threshold, which filters one-point blips.

## Weighted scoring

Each deployment in the lookback window gets five scores in [0, 1]:
temporal proximity (`exp(-dt/tau)`, tau 15 min), service overlap from
`services.yaml`, change risk (size, migrations, config, CI failures), blast
radius from the dependency map, and history. The final score is a weighted
sum (0.35 / 0.30 / 0.15 / 0.10 / 0.10). The breakdown is stored and shown, so
an engineer can see why a deployment ranks first and disagree with it. The
weights can be measured and changed, unlike a learned model with no labeled
production data to train on. If the top score is under the threshold (0.3),
the engine answers "no deployment".

## Why the LLM does not rank suspects

The ranking is deterministic, reproducible and evaluated on its own. The LLM
only explains the ranking and the evidence. Letting it rank would make results
depend on the model, the prompt and the gateway, and a confident wrong answer
would replace a transparent score. The dashboard always shows the engine's
ranking next to the summary. PR descriptions, diffs and logs are untrusted
input: they are sent as delimited data, and the system prompt tells the model
not to follow instructions inside them.

## Citation validation

The copilot builds an allow-list of ids from the evidence it sent (suspect
event ids, anomaly ids). The response must parse as JSON and match a strict
schema (exact keys, no extras). Every `cites` entry and a non-null
`likely_cause.suspect_id` must be in the allow-list. A response with an
unknown id is stored with `validated = false` and shown as unverified.
Unparseable or schema-invalid responses are not stored. The AI evaluation
counts invalid citations and unverified summaries separately from accuracy.

## Login sessions and membership checks

GitHub OAuth issues the same HS256 JWT the API already verified, so the guard,
the WebSocket and `pnpm mint-dev-jwt` keep one token format. The JWT is a
pointer (`uid`), not a permission list: role and memberships are read from
Postgres on every request, so a revoked membership or a demotion applies on the
next request instead of when an 8-hour token expires. The cost is one indexed
query per request. Memberships are replaced from GitHub on each login, so GitHub
stays the source of truth for who can see a repository. The token reaches the
dashboard in a URL fragment and is kept in localStorage, as before; it is a
bearer header, never a cookie, so there is no CSRF surface on the API. The static
`DLQ_ADMIN_TOKEN` was removed: it could not be scoped to repositories or revoked
per person.
