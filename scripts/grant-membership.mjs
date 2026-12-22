#!/usr/bin/env node
// Admin step: grants (or revokes) a DevFlow user's membership of a repository
// that GitHub login cannot grant, for example the simulator's repository.
//
//   pnpm grant-membership --github-user <id|login> --repo <full_name|github_id> [--revoke]
//
// --github-user  the user's numeric GitHub id, or their login (looked up on api.github.com)
// --repo         repositories.name (e.g. devflow-sim/shop) or repositories.github_id
//
// The user must have signed in once (so the users row exists). Grants are stored
// with source 'manual' and are kept when the user signs in again; GitHub-derived
// memberships are replaced on every login. Needs DATABASE_URL; prints no secrets.
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { Client } = require('pg');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const userArg = arg('github-user');
const repoArg = arg('repo');
const revoke = process.argv.includes('--revoke');
if (!userArg || !repoArg) fail('usage: pnpm grant-membership --github-user <id|login> --repo <full_name|github_id> [--revoke]');
if (!process.env.DATABASE_URL) fail('DATABASE_URL must be set, e.g. node --env-file=.env ...');

async function githubId(value) {
  if (/^[1-9][0-9]{0,15}$/.test(value)) return Number(value);
  if (!/^[A-Za-z0-9-]{1,39}$/.test(value)) fail('--github-user must be a numeric id or a GitHub login');
  const res = await fetch(`https://api.github.com/users/${value}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'devflow' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) fail(`GitHub user ${value} not found (HTTP ${res.status}); pass the numeric id instead`);
  return (await res.json()).id;
}

const client = new Client({ connectionString: process.env.DATABASE_URL });
try {
  const ghId = await githubId(userArg);
  await client.connect();
  const user = (await client.query('SELECT id, role FROM users WHERE github_id = $1', [ghId])).rows[0];
  if (!user) fail(`no DevFlow user with GitHub id ${ghId}; sign in with GitHub once first`);
  const byId = /^[1-9][0-9]{0,15}$/.test(repoArg);
  const repo = (
    await client.query(`SELECT id, name FROM repositories WHERE ${byId ? 'github_id = $1' : 'name = $1'}`, [byId ? Number(repoArg) : repoArg])
  ).rows[0];
  if (!repo) fail(`no repository ${repoArg}; run the simulator seed (simulator/dist/seed.js) first`);
  if (revoke) {
    const r = await client.query('DELETE FROM memberships WHERE user_id = $1 AND repo_id = $2', [user.id, repo.id]);
    console.log(`${r.rowCount ? 'revoked' : 'no membership for'} user ${user.id} (GitHub ${ghId}) on ${repo.name} (id ${repo.id})`);
  } else {
    // A manual grant overrides a GitHub-derived row so the next login keeps it.
    await client.query(
      `INSERT INTO memberships (user_id, repo_id, source) VALUES ($1, $2, 'manual')
       ON CONFLICT (user_id, repo_id) DO UPDATE SET source = 'manual'`,
      [user.id, repo.id],
    );
    console.log(`granted user ${user.id} (GitHub ${ghId}, role ${user.role}) membership of ${repo.name} (id ${repo.id})`);
  }
} catch (err) {
  // Name and code only: connection errors can contain the database URL.
  fail(`grant-membership failed: ${err?.name ?? 'Error'}${err?.code ? ` ${err.code}` : ''}`);
} finally {
  await client.end().catch(() => {});
}
