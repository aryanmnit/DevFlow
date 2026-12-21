// k6 load test for the DevFlow API: webhook throughput, read-endpoint P95 latency,
// and webhook-receipt-to-WebSocket-delivery time.
//
// Run it with scripts/load-test.ps1, which starts a throwaway compose project with
// a raised webhook rate limit and runs this file in the grafana/k6 container.
//
// Environment (k6 __ENV):
//   BASE_URL               API base URL, default http://api:3000
//   GITHUB_WEBHOOK_SECRET  HMAC secret (read from .env by the runner; never printed)
//   JWT                    admin or viewer JWT for the read endpoints and /stream
//   REPO_NAME              repository full_name to subscribe to, default devflow-sim/shop
//   REPO_GITHUB_ID         its GitHub id, default 900001
//   WEBHOOK_RATE           webhooks per second, default 200
//   READ_RATE              read requests per second, default 20
//   DURATION               length of the load phase, default 60s
//   OUT                    JSON summary path, default /out/summary.json
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { setInterval, clearInterval, setTimeout } from 'k6/timers';
import { WebSocket } from 'k6/websockets';

const BASE = (__ENV.BASE_URL || 'http://api:3000').replace(/\/+$/, '');
const SECRET = __ENV.GITHUB_WEBHOOK_SECRET;
const JWT = __ENV.JWT;
const REPO_NAME = __ENV.REPO_NAME || 'devflow-sim/shop';
const REPO_GITHUB_ID = Number(__ENV.REPO_GITHUB_ID || '900001');
const WEBHOOK_RATE = Number(__ENV.WEBHOOK_RATE || '200');
const READ_RATE = Number(__ENV.READ_RATE || '20');
const DURATION = __ENV.DURATION || '60s';
const OUT = __ENV.OUT || '/out/summary.json';

if (!SECRET) throw new Error('GITHUB_WEBHOOK_SECRET is required');
if (!JWT) throw new Error('JWT is required');

const webhookAccepted = new Rate('webhook_accepted');
const webhookDuration = new Trend('webhook_duration', true);
const freshness = new Trend('ws_delivery_ms', true);
const freshnessMissed = new Counter('ws_delivery_missed');
const freshnessSeen = new Counter('ws_delivery_seen');

export const options = {
  discardResponseBodies: false,
  scenarios: {
    webhooks: {
      executor: 'constant-arrival-rate',
      exec: 'webhook',
      rate: WEBHOOK_RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 400,
    },
    reads: {
      executor: 'constant-arrival-rate',
      exec: 'reads',
      rate: READ_RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 10,
      maxVUs: 50,
    },
    freshness: {
      executor: 'per-vu-iterations',
      exec: 'freshnessProbe',
      vus: 1,
      iterations: 1,
      maxDuration: '10m',
    },
  },
  // Sub-metrics only reach handleSummary when a threshold names them, hence
  // the always-true `max>=0` entries.
  thresholds: {
    webhook_accepted: ['rate>0.99'],
    'http_req_failed{scenario:reads}': ['rate<0.01'],
    'http_reqs{name:POST /webhooks/github}': ['count>=0'],
    'http_req_duration{name:POST /webhooks/github}': ['max>=0'],
    'http_req_duration{name:GET /incidents}': ['max>=0'],
    'http_req_duration{name:GET /incidents/:id}': ['max>=0'],
    'http_req_duration{name:GET /deployments}': ['max>=0'],
    'http_req_duration{name:GET /services}': ['max>=0'],
    'http_req_duration{name:GET /analytics}': ['max>=0'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

/** RFC 4122 version 4 GUID, like GitHub's X-GitHub-Delivery. */
function guid() {
  const b = new Uint8Array(crypto.randomBytes(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function pushPayload(deliveryId) {
  return JSON.stringify({
    ref: 'refs/heads/main',
    after: crypto.sha1(deliveryId, 'hex'),
    repository: { id: REPO_GITHUB_ID, full_name: REPO_NAME },
    sender: { login: 'k6-load' },
    commits: [],
  });
}

function signedWebhook(deliveryId) {
  const body = pushPayload(deliveryId);
  return {
    body,
    params: {
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'push',
        'X-GitHub-Delivery': deliveryId,
        'X-Hub-Signature-256': `sha256=${crypto.hmac('sha256', SECRET, body, 'hex')}`,
      },
      tags: { name: 'POST /webhooks/github' },
    },
  };
}

const auth = { headers: { Authorization: `Bearer ${JWT}` } };

export function setup() {
  const res = http.get(`${BASE}/services`, auth);
  if (res.status !== 200) throw new Error(`GET /services returned ${res.status}`);
  const repo = res.json().find((s) => s.repo === REPO_NAME);
  if (!repo) throw new Error(`repository ${REPO_NAME} not found; run the simulator seed first`);
  const incidents = http.get(`${BASE}/incidents?limit=1`, auth).json();
  return { repoId: repo.repoId, incidentId: incidents.length > 0 ? incidents[0].id : null };
}

export function webhook() {
  const { body, params } = signedWebhook(guid());
  const res = http.post(`${BASE}/webhooks/github`, body, params);
  webhookAccepted.add(res.status === 202);
  webhookDuration.add(res.timings.duration);
}

export function reads(data) {
  const paths = ['/incidents', '/deployments?limit=100', '/services', '/analytics'];
  if (data.incidentId) paths.push(`/incidents/${data.incidentId}`);
  const path = paths[Math.floor(Math.random() * paths.length)];
  const name = `GET ${path.split('?')[0].replace(/\/\d+$/, '/:id')}`;
  const res = http.get(`${BASE}${path}`, { headers: auth.headers, tags: { name } });
  check(res, { 'read 200': (r) => r.status === 200 });
}

/**
 * One WebSocket subscribed to the repository. Sends one webhook per second
 * while the load runs and records, per delivery id, the time from sending the
 * webhook to receiving its `event` update on /stream.
 */
export function freshnessProbe(data) {
  const sent = new Map();
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/stream`, null, { headers: auth.headers });
  let timer = null;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'ready') {
      ws.send(JSON.stringify({ type: 'subscribe', repos: [data.repoId] }));
      return;
    }
    if (m.type === 'subscribed' && timer === null) {
      timer = setInterval(() => {
        const id = guid();
        const { body, params } = signedWebhook(id);
        sent.set(id, Date.now());
        http.asyncRequest('POST', `${BASE}/webhooks/github`, body, params);
      }, 1000);
      // Stop sending with the load phase, then wait 20 s for stragglers.
      setTimeout(() => {
        clearInterval(timer);
        setTimeout(() => {
          freshnessMissed.add(sent.size);
          ws.close();
        }, 20000);
      }, parseSeconds(DURATION) * 1000);
      return;
    }
    if (m.type === 'update' && m.update.type === 'event' && sent.has(m.update.deliveryId)) {
      freshness.add(Date.now() - sent.get(m.update.deliveryId));
      freshnessSeen.add(1);
      sent.delete(m.update.deliveryId);
    }
  };
  ws.onerror = (e) => console.error(`websocket error: ${e.error}`);
}

function parseSeconds(d) {
  const m = /^(\d+)(s|m)$/.exec(d);
  if (!m) throw new Error('DURATION must look like 60s or 2m');
  return Number(m[1]) * (m[2] === 'm' ? 60 : 1);
}

export function handleSummary(data) {
  const pick = (name) => (data.metrics[name] ? data.metrics[name].values : null);
  const byName = {};
  for (const [k, v] of Object.entries(data.metrics)) {
    const m = /^http_req_duration\{name:(.+)\}$/.exec(k);
    if (m) byName[m[1]] = v.values;
  }
  const accepted = pick('webhook_accepted');
  const result = {
    config: { webhookRate: WEBHOOK_RATE, readRate: READ_RATE, duration: DURATION },
    // Accepted (202) webhooks from the load scenario per second of the load phase.
    // k6's own http_reqs rate divides by the whole run, including the 20 s WebSocket tail.
    webhookThroughputPerSec: accepted ? accepted.passes / parseSeconds(DURATION) : null,
    webhookRequests: pick('http_reqs{name:POST /webhooks/github}'),
    webhookAccepted: pick('webhook_accepted'),
    webhookDuration: pick('webhook_duration'),
    readDurationByEndpoint: byName,
    readFailed: pick('http_req_failed{scenario:reads}'),
    wsDelivery: pick('ws_delivery_ms'),
    wsDeliverySeen: pick('ws_delivery_seen'),
    wsDeliveryMissed: pick('ws_delivery_missed'),
  };
  return { [OUT]: JSON.stringify(result, null, 2), stdout: JSON.stringify(result, null, 2) + '\n' };
}
