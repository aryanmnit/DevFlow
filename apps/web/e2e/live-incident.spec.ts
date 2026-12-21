import { type ChildProcess, execFileSync, spawn } from 'child_process';
import { createHmac } from 'crypto';
import * as path from 'path';
import { expect, test } from '@playwright/test';

// Needs the stack running (docker compose ... up -d --wait) and `pnpm build`
// (for simulator/dist). Run with: pnpm test:ui
const API = (process.env.API_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const SIMULATOR = path.resolve(__dirname, '..', '..', '..', 'simulator');

/** A short-lived admin JWT signed with JWT_SECRET, the same claims as scripts/mint-dev-jwt.mjs. */
function devJwt(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be set in .env');
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'playwright', role: 'admin', iat: now, exp: now + 3600 })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

interface Row {
  id: string;
  service: string;
  topSuspect: string;
}

let live: ChildProcess | null = null;

test.afterAll(() => {
  live?.kill();
});

test('a simulated incident and its top suspect appear live, without a reload', async ({ page, request }) => {
  const token = devJwt();
  const auth = { Authorization: `Bearer ${token}` };

  // Repository and services must exist so the dashboard subscribes to the repository.
  execFileSync(process.execPath, ['dist/seed.js'], { cwd: SIMULATOR, stdio: 'ignore' });
  const before = await request.get(`${API}/incidents?limit=1000`, { headers: auth });
  expect(before.status()).toBe(200);
  const known = new Set(((await before.json()) as { id: string }[]).map((i) => i.id));

  // Open the incident list first; every later change must arrive over the WebSocket.
  let loads = 0;
  page.on('load', () => loads++);
  await page.addInitScript((t) => window.localStorage.setItem('devflow.jwt', t), token);
  await page.goto('/incidents');
  await expect(page.getByRole('heading', { name: 'Incidents' })).toBeVisible();
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));

  // Start one scenario in real time; the fault begins about 30 s from now.
  const expected = new Promise<string>((resolve, reject) => {
    live = spawn(process.execPath, ['dist/live.js', '--lead-seconds', '30'], { cwd: SIMULATOR, env: process.env });
    let out = '';
    live.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /expect an incident on (\S+) (\S+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    live.stderr!.on('data', (d: Buffer) => process.stderr.write(d));
    live.on('exit', (code) => reject(new Error(`live.js exited with ${code} before announcing the scenario`)));
  });
  const service = await expected;

  // Wait for a new incident row on that service whose top suspect has been ranked.
  const rows = () =>
    page.$$eval('tbody tr', (trs) =>
      trs.map((tr) => {
        const td = tr.querySelectorAll('td');
        return { id: td[0]?.textContent?.trim() ?? '', service: td[2]?.textContent?.trim() ?? '', topSuspect: td[6]?.textContent?.trim() ?? '' };
      }),
    );
  let row: Row | undefined;
  await expect
    .poll(
      async () => {
        row = (await rows()).find((r) => !known.has(r.id) && r.service === service && /^\d+\.\d{2}$/.test(r.topSuspect));
        return row !== undefined;
      },
      { timeout: 8 * 60_000, intervals: [2000] },
    )
    .toBe(true);

  // The row matches the API's ranking.
  const detail = (await (await request.get(`${API}/incidents/${row!.id}`, { headers: auth })).json()) as {
    topScore: number;
    suspects: { sha: string | null; score: number }[];
  };
  expect(detail.suspects.length).toBeGreaterThan(0);
  expect(row!.topSuspect).toBe(detail.topScore.toFixed(2));

  // Client-side navigation to the incident shows the same top suspect.
  await page.getByRole('link', { name: row!.id, exact: true }).click();
  const first = page.locator('ol > li').first();
  await expect(first).toContainText('#1');
  await expect(first).toContainText(detail.suspects[0]!.sha!.slice(0, 7));
  await expect(first).toContainText(detail.suspects[0]!.score.toFixed(3));

  expect(loads).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
});
