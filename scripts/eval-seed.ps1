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
#
# Safety: the host-side steps reach the stack through DATABASE_URL, REDIS_URL, the webhook
# URL and DETECTOR_URL from .env, i.e. through published localhost ports. The script refuses
# to start if those ports are already in use (for example by the main "infra" project), checks
# that the URLs point at the eval project's ports, and after startup checks that DATABASE_URL
# reaches the eval database cluster. Any failure exits non-zero before touching data.
param([Parameter(Mandatory)][int]$Seed, [switch]$Real)
$ErrorActionPreference = 'Continue'
$project = 'devfloweval'
$root = Split-Path -Parent $PSScriptRoot

function Fail([string]$msg) {
  Write-Host "eval-seed: FAILED: $msg" -ForegroundColor Red
  throw "eval-seed: $msg"
}
# Runs a native command; fails on a non-zero exit code. Output is shown, not swallowed.
function Step([string]$what, [scriptblock]$cmd) {
  Write-Host "eval-seed: $what"
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$what (exit $LASTEXITCODE)" }
}

$failed = $false
Push-Location $root
try {
  if (-not (Test-Path '.env')) { Fail '.env not found in the repository root' }
  $dc = @('compose', '-p', $project, '-f', 'infra/docker-compose.yml', '--env-file', '.env')

  # 1. Where will the host-side steps connect? (No credentials are printed.)
  $json = node --env-file=.env scripts/eval-seed-env.cjs targets
  if ($LASTEXITCODE -ne 0) { Fail 'could not resolve connection targets from .env' }
  $t = $json | ConvertFrom-Json
  $local = @('localhost', '127.0.0.1', '::1', '[::1]')
  foreach ($c in @(@('DATABASE_URL', $t.database, $t.ports.db), @('REDIS_URL', $t.redis, $t.ports.redis),
                   @('webhook URL', $t.webhook, $t.ports.api), @('DETECTOR_URL', $t.detector, $t.ports.detector))) {
    $name, $target, $port = $c
    if ($null -eq $target) { Fail "$name is not set" }
    if ($local -notcontains $target.host -or $target.port -ne $port) {
      Fail "$name points at $($target.host):$($target.port), not the eval project's published port localhost:$port"
    }
  }

  # 2. Tear down any previous eval run, then require every eval port to be free.
  docker rm -f "$project-worker" 2>&1 | Out-Null
  Step 'removing previous eval project (down -v)' { docker @dc down -v 2>&1 | Out-Host }
  $busy = foreach ($p in $t.ports.PSObject.Properties) {
    $l = Get-NetTCPConnection -State Listen -LocalPort ([int]$p.Value) -ErrorAction SilentlyContinue
    if ($l) {
      $owners = docker ps --filter "publish=$($p.Value)" --format '{{.Names}}'
      "$($p.Name) port $($p.Value) (in use by: $(if ($owners) { $owners -join ', ' } else { 'a non-Docker process' }))"
    }
  }
  if ($busy) { Fail "ports already in use, stop the other stack first (e.g. docker compose -p infra stop): $($busy -join '; ')" }

  # 3. Start the eval stack and confirm it owns the ports.
  Step 'starting db, redis, detector, api' { docker @dc up -d --wait db redis detector api 2>&1 | Out-Host }
  foreach ($p in $t.ports.PSObject.Properties) {
    $owners = @(docker ps --filter "publish=$($p.Value)" --format '{{.Names}}')
    if ($owners.Count -ne 1 -or $owners[0] -notlike "$project-*") {
      Fail "port $($p.Value) is published by '$($owners -join ', ')', expected a $project container"
    }
  }
  $evalId = ('SELECT system_identifier FROM pg_control_system();' | docker exec -i "$project-db-1" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -XAt')
  if ($LASTEXITCODE -ne 0 -or -not $evalId) { Fail 'could not read the eval database identity' }
  $urlId = node --env-file=.env scripts/eval-seed-env.cjs db-id
  if ($LASTEXITCODE -ne 0) { Fail 'could not connect with DATABASE_URL' }
  if ("$urlId".Trim() -ne "$evalId".Trim()) { Fail 'DATABASE_URL reaches a different database cluster than the eval db container' }
  Write-Host 'eval-seed: DATABASE_URL reaches the eval database'

  Step 'starting mock-copilot worker' {
    docker @dc run -d --name "$project-worker" -e LLM_API_KEY= -e LLM_PROVIDER=mock -e DETECTOR_SCAN_INTERVAL_MS=0 worker 2>&1 | Out-Host
  }

  # 4. Data and evaluation.
  Set-Location simulator
  Step 'generate' { node dist/generate.js --seed $Seed --start 2025-01-06T00:00:00Z }
  Step 'seed' { node --env-file=../.env dist/seed.js }
  Step 'load' { node --env-file=../.env dist/load.js }
  Step 'send' { node --env-file=../.env dist/send.js }
  Start-Sleep 20  # let the worker drain the queue

  Set-Location ../apps/worker
  $env:LLM_PROVIDER = 'mock'
  Step 'scan' { node --env-file=../../.env dist/scan-once.js }
  Step 'correlate' { node --env-file=../../.env dist/correlate-once.js --replace }

  Set-Location ../../eval
  Step 'evaluate (mock)' { node --env-file=../.env dist/ai/evaluate.js --expect-provider mock }
  Remove-Item Env:LLM_PROVIDER
  if ($Real) { Step 'evaluate (real provider)' { node --env-file=../.env dist/ai/evaluate.js --expect-provider openai } }
}
catch {
  $failed = $true
  if ("$_" -notlike 'eval-seed:*') { Write-Host "eval-seed: FAILED: $_" -ForegroundColor Red }
}
finally {
  Remove-Item Env:LLM_PROVIDER -ErrorAction SilentlyContinue
  docker rm -f "$project-worker" 2>&1 | Out-Null
  Pop-Location
}
if ($failed) { exit 1 }
