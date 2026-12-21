import * as fs from 'fs';
import * as path from 'path';
import { defineConfig } from '@playwright/test';

// UI test against a running stack (docker compose up). Not part of `pnpm test`.
// Reads the repo-root .env for JWT_SECRET, GITHUB_WEBHOOK_SECRET and DATABASE_URL.
const envFile = path.resolve(__dirname, '..', '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig({
  testDir: './e2e',
  timeout: 10 * 60_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.WEB_URL ?? 'http://localhost:3001',
    trace: 'retain-on-failure',
  },
});
