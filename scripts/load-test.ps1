# Runs the k6 load test (eval/load/devflow.k6.js) against a throwaway compose project.
#
#   pnpm build
#   ./scripts/load-test.ps1 [-WebhookRate 200] [-ReadRate 20] [-Duration 60s] [-Keep]
#
# Uses compose project "devflowbench" with infra/docker-compose.loadtest.yml, which
# raises WEBHOOK_RATE_LIMIT for this project only. DELETES that project's volume
# (down -v) before the run and, unless -Keep, after it. Your normal project is not touched.
# k6 runs in the grafana/k6 container on the compose network and reads
# GITHUB_WEBHOOK_SECRET from .env via --env-file; nothing secret is printed.
# Results: eval/load/results/<timestamp>.json, plus the worker drain time on stdout.
param(
  [int]$WebhookRate = 200,
  [int]$ReadRate = 20,
  [string]$Duration = '60s',
  [switch]$Keep
)
# Continue: docker writes progress to stderr; exit codes are checked instead.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $project = 'devflowbench'
  $dc = @('compose', '-p', $project, '-f', 'infra/docker-compose.yml', '-f', 'infra/docker-compose.loadtest.yml', '--env-file', '.env')
  docker @dc down -v 2>&1 | Out-Null
  docker @dc up -d --build --wait db redis detector api worker
  if ($LASTEXITCODE -ne 0) { throw 'compose up failed' }
  # Realistic read data: simulator seed 42 (metrics, events, incidents, suspects).
  Push-Location simulator
  node dist/generate.js --seed 42 --start 2025-01-06T00:00:00Z
  node --env-file=../.env dist/seed.js
  node --env-file=../.env dist/load.js
  node --env-file=../.env dist/send.js
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw 'simulator data load failed' }
  Pop-Location
  Start-Sleep 20  # let the worker drain the queue
  Push-Location apps/worker
  $env:LLM_PROVIDER = 'mock'
  node --env-file=../../.env dist/scan-once.js | Out-Null
  node --env-file=../../.env dist/correlate-once.js --replace | Out-Null
  Remove-Item Env:LLM_PROVIDER
  Pop-Location

  $env:JWT = (node --env-file=.env scripts/mint-dev-jwt.mjs --role viewer --ttl 1h).Trim()
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $results = Join-Path $root 'eval/load/results'
  New-Item -ItemType Directory -Force $results | Out-Null
  docker run --rm --network "${project}_default" `
    -v "${root}/eval/load:/scripts:ro" -v "${results}:/out" `
    --env-file .env -e JWT -e BASE_URL=http://api:3000 `
    -e WEBHOOK_RATE=$WebhookRate -e READ_RATE=$ReadRate -e DURATION=$Duration -e OUT=/out/$stamp.json `
    grafana/k6:latest run --quiet /scripts/devflow.k6.js
  $k6Exit = $LASTEXITCODE
  $k6Done = Get-Date

  # Worker drain: time until the events queue has no waiting or active jobs.
  $redis = "${project}-redis-1"
  do {
    $waiting = [int](docker exec $redis redis-cli LLEN bull:events:wait)
    $active = [int](docker exec $redis redis-cli LLEN bull:events:active)
    if ($waiting + $active -gt 0) { Start-Sleep -Milliseconds 500 }
  } while ($waiting + $active -gt 0)
  $drain = ((Get-Date) - $k6Done).TotalSeconds
  $events = docker exec "${project}-db-1" sh -c "psql -U `$POSTGRES_USER -d `$POSTGRES_DB -tAc 'SELECT count(*) FROM events'"
  $completed = docker exec $redis redis-cli ZCARD bull:events:completed
  $failed = docker exec $redis redis-cli ZCARD bull:events:failed
  Write-Output ("events rows={0} completed jobs={1} failed jobs={2} drain after k6={3:N1}s k6 exit={4}" -f $events.Trim(), $completed, $failed, $drain, $k6Exit)
}
finally {
  Remove-Item Env:JWT -ErrorAction SilentlyContinue
  Remove-Item Env:LLM_PROVIDER -ErrorAction SilentlyContinue
  if (-not $Keep) { docker compose -p devflowbench -f infra/docker-compose.yml --env-file .env down -v 2>&1 | Out-Null }
  Pop-Location
}
