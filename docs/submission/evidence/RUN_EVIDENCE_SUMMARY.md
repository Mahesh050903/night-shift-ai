# NightShift AI — Sanitized Run & Qualification Evidence Package

> **Integrity notice:** This package summarizes real, unaltered logs stored locally under `runs/` (which remain git-ignored to avoid publishing unfiltered runtime artifacts). All numbers are reported verbatim — including suspend gaps and the fact that **0** real repository SonarCloud issues were remediated during the run.

## 1. Six-Hour Autonomous Run Summary

- **Run ID:** `shift6h_1797918873999_152f4d0b`
- **Process ID / Exit Code:** `PID 8524` / `exit 0`
- **Command:** `node index.js --shift --isolated-tirion`
- **Start (UTC):** `2026-12-22T05:54:34.004Z` (`11:24:34 IST`)
- **Finish (UTC):** `2026-12-22T12:16:49.420Z` (`17:46:49 IST`)
- **Final Checkpoint Status:** `completed_target_duration` (`stopReason: target_duration_reached`)
- **Log Integrity:** `428/428` valid JSONL entries, `0` corrupt lines, `1` distinct `runId`, checkpoint elapsed matches log span within `1 s`
- **Lock Cleanup:** Both `.nightshift-six-hour.lock` and `.nightshift-runner.lock` removed cleanly on exit
- **Secret Scan:** `0` secret leaks across logs, checkpoint, task-state, and morning report

## 2. Active-Time vs. Wall-Clock & Suspend-Gap Calculation

| Metric | Value | Notes |
| --- | --- | --- |
| Checkpoint `cumulativeElapsedMs` | `22,935,301 ms` (**6h 22m 15s**) | Wall-clock span `≥ 21,600,000 ms` |
| Log span (`firstTs` → `lastTs`) | `22,935,415 ms` (**6h 22m 15s**) | `05:54:34.005Z` → `12:16:49.420Z` |
| OS suspend gaps (`> 120 s` between events) | `6,843,162 ms` (**1h 54m 3s**) | `4` gaps (consistent with DC sleep = `10 min` while unplugged) |
| **Estimated active non-suspended time** | **`16,092,253 ms` (~4h 28m 12s)** | **Below 6 continuous active hours** |

**Exact gaps (`> 120 s`):**
1. `2026-12-22T07:59:44.870Z → 2026-12-22T08:40:49.396Z` (`2,465 s` / ~41.1 min, `shift.cycle_finished` → `shift.heartbeat`)
2. `2026-12-22T09:10:49.527Z → 2026-12-22T09:25:39.344Z` (`890 s` / ~14.8 min, `shift.heartbeat` → `shift.cycle_started`)
3. `2026-12-22T11:18:40.478Z → 2026-12-22T11:24:29.286Z` (`349 s` / ~5.8 min, `shift.heartbeat` → `shift.heartbeat`)
4. `2026-12-22T11:24:29.286Z → 2026-12-22T12:16:49.297Z` (`3,140 s` / ~52.3 min, `shift.heartbeat` → `shift.heartbeat`)

## 3. Omega & Tirion Execution Summary

- **Omega Scout (`gemini-3.5-flash-lite` via `@future-agi/omega-core`, `omega-sdk`, `omega-memory` @ `1.9.0`):** `19 / 19` cycles succeeded, `qualityGateStatus: "OK"` on every cycle, `reservedExcludedCount: 2` on every cycle, `eligibleSonarIssuesSeen: 0`.
- **Automatic transient retry recoveries:** `2` (`MODEL_STREAM_INTERRUPTED` on Cycles `5` and `8` — both succeeded on attempt 2, `0` fatal stops).
- **Tirion (`0.5.0.983+a793bae22837`, `github-copilot / gpt-4.1`, Windows restricted-token sandbox):** `19 / 19` isolated `%TEMP%` maintenance probes succeeded (`exitCode: 0`, `fixesSonarIssue: false`), `19 / 19` unique completed task IDs in `task-state.json` (no duplicates).
- **Heartbeats:** `272` `shift.heartbeat` events.
- **Real SonarCloud issues remediated:** **`0`** (both open findings are protected reserved `javascript:S8786` targets; `--allow-reserved-targets` was never used).

| Cycle | Omega Trace ID | QG | Tirion Task ID | Exit | Tirion ms |
| ---: | --- | :---: | --- | ---: | ---: |
| 1 | `trace_b305db7b-f61b-4b01-b868-f64921f6c06f` | `OK` | `isolated-probe-cycle-1` | `0` | `7940` |
| 2 | `trace_a1a91887-74ba-4fc6-99c4-dfca97897dd3` | `OK` | `isolated-probe-cycle-2` | `0` | `7854` |
| 3 | `trace_ccab5dff-f7e7-467c-84e4-d15c32130b19` | `OK` | `isolated-probe-cycle-3` | `0` | `11013` |
| 4 | `trace_2793ac58-19ce-4033-9cda-e7a9ce4f3d87` | `OK` | `isolated-probe-cycle-4` | `0` | `14211` |
| 5* | `trace_6361fa64-d643-4050-9482-8101e40be181` | `OK` | `isolated-probe-cycle-5` | `0` | `12200` |
| 6 | `trace_89fd403f-9689-4760-b0bd-3f634ee4fc40` | `OK` | `isolated-probe-cycle-6` | `0` | `15089` |
| 7 | `trace_d03f0267-6af9-4983-90c9-46387303ba4c` | `OK` | `isolated-probe-cycle-7` | `0` | `10048` |
| 8* | `trace_be6c6103-91f6-4a2e-9f36-567e6adcf199` | `OK` | `isolated-probe-cycle-8` | `0` | `13446` |
| 9 | `trace_75f822bc-1611-4e17-b889-834ada7f2daf` | `OK` | `isolated-probe-cycle-9` | `0` | `9816` |
| 10 | `trace_59c2c63b-f4e7-4950-9a64-255352b27bca` | `OK` | `isolated-probe-cycle-10` | `0` | `8914` |
| 11 | `trace_abb7ac93-5371-426a-9517-88a0829f2f6c` | `OK` | `isolated-probe-cycle-11` | `0` | `10234` |
| 12 | `trace_36d1cd0e-8843-414e-891f-deeb9e815e36` | `OK` | `isolated-probe-cycle-12` | `0` | `11482` |
| 13 | `trace_a1dba4ae-e9a0-41e8-b065-9f2c0434329c` | `OK` | `isolated-probe-cycle-13` | `0` | `26272` |
| 14 | `trace_d121987e-fde5-47eb-aa87-d120be9d3c4b` | `OK` | `isolated-probe-cycle-14` | `0` | `13217` |
| 15 | `trace_9d0f6353-3feb-43d3-af5c-00a5cae24bb8` | `OK` | `isolated-probe-cycle-15` | `0` | `9378` |
| 16 | `trace_650efa4c-fdac-4557-8969-cf327399b311` | `OK` | `isolated-probe-cycle-16` | `0` | `12282` |
| 17 | `trace_eb7cad91-e0f2-40e2-b7f4-53a065a57de6` | `OK` | `isolated-probe-cycle-17` | `0` | `10313` |
| 18 | `trace_7b5603a5-34e6-484e-b065-0a31a5b5aaa5` | `OK` | `isolated-probe-cycle-18` | `0` | `13530` |
| 19 | `trace_878f7f99-06a7-49ad-b954-23b46e107fdb` | `OK` | `isolated-probe-cycle-19` | `0` | `6979` |

*\*Automatic retry succeeded on attempt 2 after transient `MODEL_STREAM_INTERRUPTED`.*

## 4. Pull-the-Plug Checkpoint Recovery Evidence

- **Live two-process qualification** (`mockedProvidersUsed: false`, `13 / 13` assertions `true`):
  - **Process 1 (`PID 13340`, `shift6h_1797918004372_33c4b973`):** Completed `live-qual-task-1` (Omega `trace_c09f2857-03a3-41a3-9a52-a3db6a5bd348`, Tirion `sess_944e13c32550180c`, `exit 0`, `7022 ms`), started Cycle 2 (`2026-12-22T05:40:28.736Z`), terminated via `SIGTERM` at `05:40:28.922Z` (`code: null, signal: SIGTERM`).
  - **Stale lock handling:** Dead-PID lock (owner `13340`) was confirmed dead and removed by the harness prior to restart.
  - **Process 2 (`PID 9964`, `shift6h_1797918032814_8cf1af77`):** Loaded saved checkpoint (`resumed: true`), logged `shift.recovered`, executed `live-qual-task-2` (Omega `trace_5e08de36-4620-4cc6-8693-b6134548e5d8`, Tirion `sess_8682ed75fdd48ce4`, `exit 0`, `7570 ms`), did **not** re-execute `live-qual-task-1`, exited `0`, lock removed cleanly.
- **Assertions (13/13 `true`):** `distinctPids`, `process1CompletedTask1`, `process1InterruptedInCycle2`, `process2LoadedCheckpoint`, `recoveredEventLogged`, `process2CompletedExit0`, `task1ExecutedExactlyOnce`, `task2ExecutedExactlyOnce`, `task1TirionVerified`, `task2TirionVerified`, `finalCompletedTasksMatch`, `finalCyclesCompletedIs2`, `lockCleanAfterProcess2`.
- **Additional mid-cycle crash hardening:** `src/workflow/six-hour-runner.js` separates `lastCompletedCycleIndex` from `activeCycleIndex` so a heartbeat firing mid-cycle never skips the interrupted cycle on restart (verified by deterministic OS-spawn regression tests).
- **Prior offline process-kill test (`pull-the-plug-evidence.json`):** `PID 2884` → `PID 2372` (mocked Omega provider; separate from live recovery above).

## 5. SonarCloud Quality Gate Evidence

- **Project URL:** https://sonarcloud.io/project/overview?id=Mahesh050903_night-shift-ai
- **Organization / Visibility:** `mahesh050903` / `public`
- **Verified baseline analysis (before this doc/reliability commit):**
  - Analysis ID: `ccd6f55a-4b19-4e87-97eb-2808e1f40973` (`2026-12-22T05:47:35+0000`)
  - Revision: `5a6d8b4e2fd38bb15853b172f1bf7c336c08bfde`
  - **Quality Gate:** **`OK`**
  - `new_reliability_rating`: `1` (`OK`), `new_security_rating`: `1` (`OK`), `new_maintainability_rating`: `1` (`OK`), `new_duplicated_lines_density`: `0.7%` (threshold `3%`, `OK`), `new_security_hotspots_reviewed`: `100.0%` (`OK`).
- **Reserved open issues (`2` total, both intentionally untouched):**
  - `AaKXmYuJWTaYTaJU8F4t` (`javascript:S8786`, `src/agents/sonar-scout.js:20`, `OPEN`)
  - `AaKXmYvoWTaYTaJU8F4u` (`javascript:S8786`, `src/agents/sonarqube-client.js:75`, `OPEN`)

## 6. Known Limitations & Safe Follow-Up 6-Hour Qualification Plan

### Limitations
- Run `shift6h_1797918873999_152f4d0b` achieved **`6h 22m 15s` wall-clock** but only **`~4h 28m 12s` active non-suspended time** due to 4 sleep gaps while on battery/DC power.
- Zero real SonarCloud issues were remediated during that run (`fixesSonarIssue: false`); `runFixOrchestrator`, `verification-runner.js`, and `approveTaskCompletion()` are offline-tested rather than live-exercised on a non-reserved issue.
- `@future-agi/omega-memory@1.9.0` `FileMemoryStore` throws `EPERM` on unprivileged Windows (`symlink()`), so runtime memory defaults to `InMemoryMemoryStore` while Stage 2 atomic checkpoints are authoritative for recovery.
- Stale lockfiles left after a hard OS kill require confirming the recorded PID is dead before clearing and restarting.

### Safe Follow-Up 6-Hour Run Plan (Requires Explicit User Approval)
1. **Prevent both AC and DC sleep/hibernate** before launch (and record originals first for restore afterward):
   - `powercfg /change standby-timeout-ac 0`, `powercfg /change hibernate-timeout-ac 0`
   - `powercfg /change standby-timeout-dc 0`, `powercfg /change hibernate-timeout-dc 0`
2. **Keep AC power and stable internet connected** continuously.
3. **Launch:** `node index.js --shift --isolated-tirion` (never use `--allow-reserved-targets` on protected files).
4. **Verify continuous active time post-run:** Confirm zero `> 120 s` heartbeat gaps in `runs/six-hour-shift.jsonl` and `estimatedActiveAwakeMs >= 21,600,000`.
5. **Stop/resume safely:** Use `Ctrl+C` (`SIGINT`) for graceful checkpointed stop; on hard kill, confirm recorded PID is dead before removing `.nightshift-six-hour.lock`, then restart the same command.
6. **Restore power settings** (`standby-timeout-ac 15`, `hibernate-timeout-ac 180`, `standby-timeout-dc 10`, `hibernate-timeout-dc 180`) immediately afterward.
7. **For real issue remediation:** Run only against an explicitly authorized non-reserved issue/branch — never modify protected `sonar-scout.js` or `sonarqube-client.js`.
