#!/usr/bin/env node
// Mints an HS256 JWT for local development, signed with JWT_SECRET.
//
//   node --env-file=.env scripts/mint-dev-jwt.mjs [--role admin|viewer] [--sub NAME] [--ttl 8h] [--repos 1,2]
//
// Prints only the token. Never prints the secret. For local use only: real
// users sign in with GitHub (GET /auth/github/login). These tokens carry no uid,
// so the API uses their role and repos claims as they are, and refuses them when
// AUTH_DEV_TOKENS=false.
import { createHmac } from 'node:crypto';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const secret = process.env.JWT_SECRET;
if (!secret || secret.length < 32) fail('JWT_SECRET must be set (at least 32 characters), e.g. node --env-file=.env ...');

const role = arg('role', 'viewer');
if (role !== 'admin' && role !== 'viewer') fail('--role must be admin or viewer');

const sub = arg('sub', `dev-${role}`);

const ttlRaw = arg('ttl', '8h');
const m = /^(\d+)([smhd])$/.exec(ttlRaw);
if (!m) fail('--ttl must look like 30m, 8h or 7d');
const ttl = Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
if (ttl < 1 || ttl > 30 * 86400) fail('--ttl must be between 1s and 30d');

const reposRaw = arg('repos', null);
let repos;
if (reposRaw !== null) {
  repos = reposRaw.split(',').map((r) => r.trim()).filter(Boolean);
  if (repos.length === 0 || !repos.every((r) => /^[1-9][0-9]{0,18}$/.test(r))) fail('--repos must be a comma-separated list of repository ids');
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const payload = { sub, role, iat: now, exp: now + ttl, ...(repos ? { repos } : {}) };
const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
const signature = createHmac('sha256', secret).update(unsigned).digest('base64url');
process.stdout.write(`${unsigned}.${signature}\n`);
