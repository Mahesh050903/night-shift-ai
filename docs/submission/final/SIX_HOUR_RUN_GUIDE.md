# NightShift AI — Six-Hour Unattended Run Guide

> **Current status:** `NOT RUN` — Do **not** launch until all prerequisites below pass and the user explicitly authorizes live execution. Never fabricate timestamps, replay logs, or count idle/mock runs as a verified autonomous run.

## 1. Prerequisites

1. **Active Omega live provider quota:** Verify `node index.js --preflight --probe-omega --json` reports `omega_provider: PASS` (currently `BLOCKED` by `HTTP 402` on `https://freemodel.in` until Jan 17, 09:52 UTC unless an authorized credential is supplied).
2. **All 10/10 preflight checks ready:** Valid `.env` (`SONARQUBE_URL`, `SONARQUBE_TOKEN`, `SONARQUBE_PROJECT_KEY`, `SONARQUBE_ORGANIZATION`, `SONARQUBE_BRANCH=main`, `SONARQUBE_API_MODE=modern`), `tirion_cli: PASS`, `sonarqube_client_compat: PASS`.
3. **Approved workspace & branch:** Dedicated branch/worktree (never run unattended against an unbacked-up production repo).
4. **Windows power settings:** Current machine has 15-min idle sleep / 3-hour hibernate. Disable sleep/hibernate (plugged into AC power) for the duration of the ≥ 6-hour run.
5. **Separate explicit authorization:** Decide whether the two reserved `javascript:S8786` files are authorized as targets (they are blocked unless `--allow-reserved-targets` is explicitly authorized).

## 2. Launch Instructions

Once authorized, record the real start timestamp and run bounded scheduled cycles (each cycle processes at most 1 issue safely, saving checkpoints and logs continuously):

```powershell
Set-Location 'C:\Users\ANOKHI\Desktop\night-shift-ai'
$start = (Get-Date).ToUniversalTime().ToString('o')
Write-Host "Shift start UTC: $start"

# Example single-cycle live command (add --allow-reserved-targets ONLY if explicitly authorized):
node index.js --live --max-issues 1
```

For ≥ 6 real hours of unattended operation, run the authorized cycle loop (e.g., polling every 15 minutes for 24+ cycles, halting on fatal auth/quota errors, preserving `runs/` across every cycle — never auto-retrying `tirion_failed` or `in_progress` tasks).

## 3. Monitoring & Stop / Restart

- **Monitor:** Inspect tail of `runs/coordinator.jsonl` and `runs/task-state.json` (never print `.env`).
- **Safe stop:** Send `Ctrl+C` (or `Stop-Process -Id <PID> -Force` for a pull-the-plug test). Confirm `runs/.nightshift-runner.lock` is removed after graceful exit (if force-killed mid-run, inspect PID first before manually removing a confirmed-dead lockfile).
- **Safe restart:** Re-run the same command pointing at the same `runs/` directory. Completed tasks are skipped; interrupted `in_progress` tasks log `coordinator.recovered` and are **not** auto-rerun by Tirion without `authorizeTaskRetry()`.

## 4. Expected Evidence Locations

- `runs/coordinator.jsonl` — shift start/recovery/scout/orchestrator/task/finish events with UTC ISO `ts`
- `runs/tirion-worker.jsonl` — Tirion invocation metadata, exit codes, durations (secrets redacted)
- `runs/verification.jsonl` — test command exit codes, SHA-256 workspace digests, SonarCloud freshness/QG/`FIXED` checks
- `runs/task-state.json` — authoritative durable state (`completed[]`, `active{}`)
- `runs/scout-checkpoint.json` & `runs/coordinator-checkpoint.json` — atomic checkpoints
- `runs/morning-report.md` — generated via `src/reports/morning-report.js`

## 5. Failure Handling & Completion Verification

- `HTTP 402` / `RATE_LIMITED` (`429`) / `AUTH_ERROR` (`401`): stop immediately, log failure honestly, do not loop-retry.
- `tirion_failed` / `tests_failed` / `sonar_verification_inconclusive`: leave recorded for human review; never mark `completed`.
- **Completion check:** Verify `(lastTs - firstTs) >= 6 hours` directly from real `runs/*.jsonl` entries, then generate/verify `runs/morning-report.md`:
  ```powershell
  node -e "const { writeMorningReport } = require('./src/reports/morning-report'); const r = writeMorningReport({ runsDir: './runs' }); console.log(r.targetPath, r.data.elapsedFormatted, r.data.counts);"
  ```
