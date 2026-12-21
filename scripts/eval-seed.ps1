# Rebuilds one simulator seed in a throwaway Docker Compose project and runs the AI evaluation.
#
#   pnpm build
#   ./scripts/eval-seed.ps1 -Seed 42          # mock provider only (pipeline check)
#   ./scripts/eval-seed.ps1 -Seed 42 -Real    # also the real provider from .env
#
# Uses compose project "devfloweval" and DELETES its volume (down -v) first, so every
# seed starts from an empty database. Your normal compose project is not touched.
# The worker and the one-shot scan always use the mock copilot, so only the
# evaluation step calls the real model. Then: node dist/ai/evaluate.js --report-only (in eval/).
param([Parameter(Mandatory)][int]$Seed, [switch]$Real)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $dc = @('compose', '-p', 'devfloweval', '-f', 'infra/docker-compose.yml', '--env-file', '.env')
  docker rm -f devfloweval-worker 2>&1 | Out-Null
  docker @dc down -v 2>&1 | Out-Null
  docker @dc up -d --wait db redis detector api 2>&1 | Out-Null
  docker @dc run -d --name devfloweval-worker -e LLM_API_KEY= -e LLM_PROVIDER=mock -e DETECTOR_SCAN_INTERVAL_MS=0 worker 2>&1 | Out-Null

  Set-Location simulator
  node dist/generate.js --seed $Seed --start 2025-01-06T00:00:00Z
  node --env-file=../.env dist/seed.js
  node --env-file=../.env dist/load.js
  node --env-file=../.env dist/send.js
  Start-Sleep 20  # let the worker drain the queue

  Set-Location ../apps/worker
  $env:LLM_PROVIDER = 'mock'
  node --env-file=../../.env dist/scan-once.js
  node --env-file=../../.env dist/correlate-once.js --replace

  Set-Location ../../eval
  node --env-file=../.env dist/ai/evaluate.js --expect-provider mock
  Remove-Item Env:LLM_PROVIDER
  if ($Real) { node --env-file=../.env dist/ai/evaluate.js --expect-provider openai }
}
finally {
  Remove-Item Env:LLM_PROVIDER -ErrorAction SilentlyContinue
  docker rm -f devfloweval-worker 2>&1 | Out-Null
  Pop-Location
}
