# NightShift AI — Six-Hour Unattended Run Guide

> **Current status:** `IMPLEMENTED, NOT STARTED` — Do **not** launch until Windows AC power settings are adjusted with user approval and you explicitly authorize starting the shift. Never fabricate timestamps, replay logs, or count idle/mock runs as a verified six-hour autonomous run.

## 1. Prerequisites

1. **Preflight passes (`10/10 PASS`):**
   ```powershell
   node index.js --preflight --probe-omega --json
   ```
   Verified state: `OMEGA_PROVIDER=google` (`gemini-3.5-flash-lite`), `SONARQUBE_URL=https://sonarcloud.io`, `Quality Gate: OK`, `Tirion: github-copilot / gpt-4.1`.
2. **Windows AC power settings:** Current machine has `STANDBYIDLE` AC = `15 min` and `HIBERNATEIDLE` AC = `3 hours`. With explicit approval, disable sleep/hibernate while plugged into AC before starting a 6-hour run:
   ```powershell
   powercfg /change standby-timeout-ac 0
   powercfg /change hibernate-timeout-ac 0
   ```
   Restore them afterward (`15` / `180`).
3. **Reserved issue protection:** The only two open SonarCloud findings (`AaKXmYuJWTaYTaJU8F4t`, `AaKXmYvoWTaYTaJU8F4u`, rule `javascript:S8786`) are reserved and protected. `--shift` **always** excludes them and refuses `--allow-reserved-targets`.

## 2. How to Start the Six-Hour Run

Implemented in `src/workflow/six-hour-runner.js` and invoked via `index.js --shift`:

```powershell
Set-Location 'C:\Users\ANOKHI\Desktop\night-shift-ai'

# Default: 6 hours (21600000 ms), 15-min polling interval, 1-min heartbeat,
# read-only SonarCloud + live Omega Scout, NO repo edits, NO --allow-reserved-targets.
# Add --isolated-tirion to also run one bounded Tirion probe per cycle in a disposable %TEMP% directory.
node index.js --shift --isolated-tirion
```

Supported options:
- `--hours <n>` / `--duration-ms <ms>` (default: `6h` / `21600000 ms`)
- `--interval-ms <ms>` (default: `15 min` / `900000 ms`)
- `--heartbeat-ms <ms>` (default: `1 min` / `60000 ms`)
- `--max-cycles <n>` (optional cap for short verification runs)
- `--max-retries <n>` (default: `2`, exponential backoff for transient errors only)
- `--isolated-tirion` (runs harmless Tirion sandbox checks in disposable `%TEMP%` directories; explicitly tagged `origin: "isolated_maintenance_probe"`, `fixesSonarIssue: false`)

## 3. Safe Live Task Strategy

- **Real SonarCloud inspection:** Every cycle fetches project issues and Quality Gate status read-only through `sonarqube-cloud-adapter.js` + `runSonarScout()` (Gemini + Omega).
- **Zero fake Sonar fixes:** Reserved `javascript:S8786` issues are never targeted, suppressed, resolved, or modified.
- **Isolated Tirion probes (`--isolated-tirion`):** Executed inside a fresh `os.tmpdir()/nightshift-isolated-*` workspace, verified by file output, logged honestly with `fixesSonarIssue: false`, and deleted in `finally`.
- **Fail-closed Quality Gate:** No fresh Quality Gate verification is claimed unless a genuinely newer SonarCloud analysis exists. The runner never pushes, commits, or merges code.

## 4. Monitoring, Shutdown & Recovery

- **Monitor:** Tail `runs/six-hour-shift.jsonl` and inspect `runs/six-hour-checkpoint.json` / `runs/task-state.json`.
- **Graceful stop:** Press `Ctrl+C` (`SIGINT`) or send `SIGTERM`. The runner logs `shift.shutdown_requested`, saves the atomic checkpoint, logs `shift.finished`, and removes `runs/.nightshift-six-hour.lock`.
- **Unexpected exit / restart recovery:** Re-run `node index.js --shift --isolated-tirion` pointing at the same `runs/` directory. It detects the prior checkpoint, emits `shift.recovered`, resumes `cumulativeElapsedMs` and cycle numbering, skips any task IDs already recorded in `task-state.json`'s `completed[]`, and never claims six hours until `cumulativeElapsedMs >= targetDurationMs`.
- **Fatal stops (no retry loop):** Auth (`401`/`403`), billing (`402`), rate-limit (`429`), and safety violations stop immediately and persist `stopped_fatal`.

## 5. Evidence Files Produced Under `runs/`

- `runs/six-hour-shift.jsonl` — timestamped events (`shift.started`, `shift.recovered`, `shift.heartbeat`, `shift.scout_completed`, `shift.isolated_tirion_*`, `shift.task_skipped_duplicate`, `shift.fatal_stop`, `shift.finished`)
- `runs/six-hour-checkpoint.json` — atomic checkpoint with `originalStartedAt`, `sessionStartedAt`, `sessionElapsedMs`, `cumulativeElapsedMs`, `reachedTargetDuration`, `cyclesCompleted`, `lastScoutTraceId`, `lastQualityGateStatus`
- `runs/task-state.json` — authoritative `completed[]` and `active{}` records
- `runs/.nightshift-six-hour.lock` — PID-owned single-flight lock (removed on exit)
- `runs/morning-report.md` — generated automatically at shift finish
