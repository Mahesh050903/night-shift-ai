# NightShift AI

NightShift AI is a safety-first Node.js (CommonJS) autonomous tech-debt maintenance crew built for the **WeMakeDevs × Sonar × Future AGI Night Shift Hackathon**.

- **GitHub:** https://github.com/Mahesh050903/night-shift-ai (`main`, public)
- **SonarCloud:** https://sonarcloud.io/project/overview?id=Mahesh050903_night-shift-ai (`Mahesh050903_night-shift-ai`, public)

## Verified Current Status

| Capability | Status |
| --- | --- |
| Core infrastructure (`checkpoint.js`, `jsonl-logger.js`, `task-state.js`, `state-machine.js`) | Implemented & tested |
| Read-only SonarQube client + HTTPS-only SonarCloud adapter (`components` → `componentKeys`) | Verified live (read-only) |
| Omega agent team (`@future-agi/omega-core`, `omega-sdk`, `omega-memory` @ `1.9.0`; zero `@omega/` scope) | Verified live (`OMEGA_PROVIDER=google`, `gemini-3.5-flash-lite`) |
| Tirion headless worker (`tirion 0.5.0.983+a793bae22837`, `github-copilot / gpt-4.1`, Windows restricted-token sandbox) | Verified live (isolated `%TEMP%` workspace) |
| SonarCloud `main` Quality Gate (analysis `ccd6f55a-4b19-4e87-97eb-2808e1f40973` on `5a6d8b4`) | **`OK`** (5/5 New Code conditions pass; `0.7%` duplication) |
| Bounded six-hour runner (`index.js --shift --isolated-tirion`) | Implemented; `shift6h_1797918873999_152f4d0b` ran `6h 22m 15s` wall-clock / `~4h 28m 12s` active (4 suspend gaps totaling `1h 54m 3s`; **0** real Sonar issues fixed) |
| Live pull-the-plug checkpoint recovery | Verified (`PID 13340` → `SIGTERM` → `PID 9964` resumed, `13/13` assertions; isolated probes, dead-PID lock cleared) |
| Demo video (≤ 3:00), feedback forms & portal submission | Pending human action |

See [docs/submission/evidence/RUN_EVIDENCE_SUMMARY.md](docs/submission/evidence/RUN_EVIDENCE_SUMMARY.md) for the complete sanitized evidence package.

## Project Structure

- `index.js` — CLI entry point (`--preflight` read-only default, `--live`, `--shift` bounded runner, `--probe-omega`, `--json`)
- `src/workflow/six-hour-runner.js` — Bounded autonomous shift runner (default 6 h, 15-min polling, 1-min heartbeat, mid-cycle-safe checkpoint accounting, retry/backoff, fatal stops, PID-owned lock)
- `src/workflow/night-shift-runner.js` — Stage 4 Omega runner (`InMemoryMemoryStore` default; encrypted `FileMemoryStore` explicit opt-in)
- `src/workflow/night-shift-coordinator.js` — Stage 7 coordinator & explicit `approveTaskCompletion()`
- `src/workflow/verification-runner.js` — Stage 6 deterministic test + SHA-256 digest + SonarQube freshness/QG/`FIXED` verification
- `src/workflow/task-state.js` & `src/workflow/state-machine.js` — Durable task state & strict transitions
- `src/utils/checkpoint.js` & `src/utils/jsonl-logger.js` — Atomic JSON checkpoints & ISO-timestamped JSONL logs under `runs/`
- `src/agents/sonarqube-client.js` — Protected GET-only SonarQube Web API client (`redirect: 'error'`, secret redaction)
- `src/agents/sonarqube-cloud-adapter.js` — Separate HTTPS-only SonarCloud compatibility adapter
- `src/agents/sonar-scout.js` — Protected Omega Scout agent wrapping read-only SonarQube tools
- `src/agents/fix-orchestrator.js` — Omega planning agent (zero write tools)
- `src/agents/tirion-worker.js` — Single-issue sandboxed headless Tirion worker (`shell: false`, `--prompt -`, env allowlist)
- `src/reports/morning-report.js` — Backward-compatible Morning Report generator supporting `scout-checkpoint.json` and `six-hour-checkpoint.json`

## Installation & Configuration

Requirements: Windows 11 (or POSIX), Node.js `>=22.18.0` (verified on `v26.15.1`), npm, Git, and Tirion CLI (`tirion 0.5.0.983+a793bae22837`).

```powershell
npm install
Copy-Item .env.example .env
# Fill in SONARQUBE_URL, SONARQUBE_TOKEN, SONARQUBE_PROJECT_KEY, SONARQUBE_ORGANIZATION,
# SONARQUBE_BRANCH=main, SONARQUBE_API_MODE=modern, OMEGA_PROVIDER=google, GEMINI_API_KEY, GEMINI_MODEL=gemini-3.5-flash-lite
```

Never commit `.env` (already ignored by `.gitignore`).

## Running Preflight, Tests & Shift Runner

```powershell
npm test                                      # Offline/isolated automated test suite (node --test)
node index.js --preflight --probe-omega --json  # Read-only SonarCloud + live Gemini ping + Tirion check
node index.js --shift --isolated-tirion         # Bounded 6-hour monitoring + isolated %TEMP% Tirion probes
```

Optional `--shift` flags: `--hours <n>`, `--duration-ms <ms>`, `--interval-ms <ms>`, `--heartbeat-ms <ms>`, `--max-cycles <n>`, `--max-retries <n>`. `--shift` refuses `--allow-reserved-targets`.

## Honest Limitations & Security Notes

- **Six-hour run qualification:** Run `shift6h_1797918873999_152f4d0b` recorded `6h 22m 15s` wall-clock span across `19` live Omega+Tirion cycles (`2` auto-recovered transient stream errors), but `4` OS suspend gaps totaled `1h 54m 3s`, leaving **`~4h 28m 12s` active awake time**.
- **No real Sonar issue fixes claimed:** The only two open SonarCloud issues (`AaKXmYuJWTaYTaJU8F4t`, `AaKXmYvoWTaYTaJU8F4u`, rule `javascript:S8786`) are protected reservation targets; all `19` Tirion executions in the shift were isolated `%TEMP%` maintenance probes (`fixesSonarIssue: false`).
- **Live orchestration gap:** `runFixOrchestrator`, `verification-runner.js`, and `approveTaskCompletion()` are covered by deterministic offline tests rather than a live fix against a non-reserved SonarCloud issue.
- **Windows memory store:** `@future-agi/omega-memory@1.9.0` `FileMemoryStore` requires symlink privileges (`EPERM` on unprivileged Windows); the runner defaults safely to `InMemoryMemoryStore` and uses atomic JSON checkpoints as the authoritative recovery source.
- **Stale lock on hard kill:** A Windows force-kill (`SIGTERM`/`taskkill /F`) bypasses JS cleanup handlers; verify the lock's PID is dead before clearing `.nightshift-six-hour.lock` and restarting.
- **Human approval required:** No automatic commits, pushes, merges, PRs, or `completed` transitions for code fixes.
