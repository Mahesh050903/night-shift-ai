# NightShift AI — Sanitized Public Run Evidence

> **Transparency Notice:**
> - All raw logs, checkpoints, and private reports remain unchanged locally (git-ignored).
> - **Do not treat these as six uninterrupted active hours.** The original run experienced **4 Windows suspend gaps** totaling **1h 54m 3s** while on battery/DC power.
> - The supplementary 1-hour run (`shift6h_1797943338068_08160857`) was a **separate, independent stability run** on commit `f25a9f20d8817509dadb804546663517deb36132`.
> - **Zero real SonarCloud issue fixes are claimed.** Both open SonarCloud issues (`AaKXmYuJWTaYTaJU8F4t`, `AaKXmYvoWTaYTaJU8F4u`, rule `javascript:S8786`) are protected reservation targets and remain `OPEN`. All Tirion executions below were isolated disposable-workspace probes (`fixesSonarIssue: false`).
> - Machine-readable sanitized log: [sanitized-public-run-log.jsonl](sanitized-public-run-log.jsonl)

## Run Comparison Table

| Metric | Original 6-Hour Run | Supplementary 1-Hour Run (Separate) |
| --- | --- | --- |
| **Run ID** | `shift6h_1797918873999_152f4d0b` | `shift6h_1797943338068_08160857` |
| **PID / Exit Code** | `8524` / `0` | `10672` / `0` |
| **Start (UTC)** | `2026-12-22T05:54:34.004Z` | `2026-12-22T12:42:18.074Z` |
| **Finish (UTC)** | `2026-12-22T12:16:49.420Z` | `2026-12-22T13:42:18.119Z` |
| **Wall-Clock Duration** | `6h 22m 15s` (`22935301 ms`) | `1h 0m 0s` (`3600003 ms`) |
| **Gaps > 120 s (Suspend / Pause)** | `4` gaps (`1h 54m 3s` / `6843162 ms`) | `1` gap (`0h 3m 14s` / `194992 ms`) |
| **Estimated Active Runtime** | **`4h 28m 12s`** (`16092253 ms`) | **`0h 56m 45s`** (`3405052 ms`) |
| **Raw JSONL Integrity** | `428` lines, `0` corrupt | `108` lines, `0` corrupt |
| **Heartbeats** | `272` | `57` |
| **Omega + Gemini Scout Cycles** | `19 / 19` succeeded (`gemini-3.5-flash-lite`) | `6 / 6` succeeded (`gemini-3.5-flash-lite`) |
| **Isolated Tirion Probes (`gpt-4.1`)** | `19 / 19` succeeded (`fixesSonarIssue: false`) | `6 / 6` succeeded (`fixesSonarIssue: false`) |
| **Unique Completed Task IDs** | `19` | `6` |
| **Auto-Recovered Transient Retries** | `2` (`MODEL_STREAM_INTERRUPTED`, Cycles 5 & 8) | `1` (`MODEL_STREAM_INTERRUPTED`, Cycle 2) |
| **Fatal Errors** | `0` | `0` |
| **SonarCloud Quality Gate** | `OK` | `OK` |
| **Eligible Real Issues Seen / Fixed** | `0` / `0` | `0` / `0` |
| **Secret Leaks** | `0` | `0` |

## Recorded Gaps (> 120 s)

### Original 6-Hour Run (`shift6h_1797918873999_152f4d0b`)
1. `2026-12-22T07:59:44.870Z` → `2026-12-22T08:40:49.396Z` (**`2465 s`**)
2. `2026-12-22T09:10:49.527Z` → `2026-12-22T09:25:39.344Z` (**`890 s`**)
3. `2026-12-22T11:18:40.478Z` → `2026-12-22T11:24:29.286Z` (**`349 s`**)
4. `2026-12-22T11:24:29.286Z` → `2026-12-22T12:16:49.297Z` (**`3140 s`**)

### Supplementary 1-Hour Run (`shift6h_1797943338068_08160857`, separate)
1. `2026-12-22T13:25:18.371Z` → `2026-12-22T13:28:33.363Z` (**`195 s`**)

## Live Pull-the-Plug Recovery Qualification (Separate)

- **Mocked providers used:** `false`
- **Process 1:** `PID 13340` (`live-qual-task-1`, Tirion `sess_944e13c32550180c`, interrupted via `SIGTERM` at `2026-12-22T05:40:28.922Z` after Cycle 2 started)
- **Process 2:** `PID 9964` (resumed from checkpoint, completed `live-qual-task-2`, Tirion `sess_8682ed75fdd48ce4`, task 1 not repeated)
- **Result:** `13 / 13` assertions `true` *(caveat: stale dead-PID lock was cleared after confirming PID `13340` was dead; tasks were isolated probes)*

## SonarCloud & Automated Test Verification

- **SonarCloud Project:** https://sonarcloud.io/project/overview?id=Mahesh050903_night-shift-ai
- **Latest Verified Analysis:** `ad50f57b-353a-4466-b783-51dfa8f02703` on commit `f25a9f20d8817509dadb804546663517deb36132` — Quality Gate **`OK`** (`0.7%` duplicated lines density, `100.0%` security hotspots reviewed, `0` new issues)
- **Automated Test Suite (`npm test`):** **`109 passed, 0 failed, 0 cancelled, 0 skipped`** (`exit 0`)
