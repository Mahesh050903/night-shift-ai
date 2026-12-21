# NightShift AI

NightShift AI is a safety-first Node.js (CommonJS) autonomous tech-debt maintenance crew built for the **WeMakeDevs × Sonar × Future AGI Night Shift Hackathon**.

## Current Status

| Capability | Status |
| --- | --- |
| Stage 2: Atomic checkpoints, JSONL logger, task-state persistence | Implemented & offline tested |
| Stage 3: Read-only SonarQube client (issues, analyses, Quality Gate, pagination, redaction) | Implemented & offline tested |
| Stage 4: Omega `Sonar Scout` & `Fix Orchestrator` agents + injectable memory backend | Implemented & offline tested |
| Stage 5: Tirion headless execution worker (single-flight, sandboxed flags, env allowlist) | Implemented & offline tested |
| Stage 6: Verification runner (test runner, SHA-256 workspace digest, freshness/QG/`FIXED` checks) | Implemented & offline tested |
| Stage 7: State machine + host workflow coordinator + Morning Report | Implemented & offline tested |
| CLI Entry Point (`index.js`): read-only preflight, live runner, reserved-file guard | Implemented & offline tested |
| Documentation, `.gitignore`, SonarQube Cloud template, submission kit | Prepared |
| Public GitHub repository & SonarQube Cloud project analysis | Connected (`main`, commit `e459042`, Automatic Analysis ON) |
| Live SonarQube Cloud authentication & project access | Verified read-only (`valid: true`, Quality Gate `NONE` — not yet `OK`) |
| Live SonarQube Cloud `fetchAllIssues()` compatibility | Resolved via separate read-only `src/agents/sonarqube-cloud-adapter.js` (`sonarqube-client.js` untouched) |
| Live Omega `AnthropicMessagesProvider` call | Blocked: configured `https://freemodel.in` token hit HTTP `402` quota limit |
| Live Tirion CLI & Windows sandbox | Verified ready (`tirion 0.5.0.983+a793bae22837`, `github-copilot` OAuth OK, sandbox OK) |
| Genuine ≥ 6-hour unattended run & pull-the-plug recovery evidence | Pending live execution |
| Demo video, feedback forms & hackathon submission | Pending user approval/action |

## Project Structure

- `index.js` — CLI entry point (`--preflight` read-only default, `--live` opt-in with lockfile & reserved-file guard, `--probe-omega`, `--json`)
- `src/utils/checkpoint.js` — Atomic JSON checkpoint read/write (`fsyncSync`, unique temp files, cleanup on error)
- `src/utils/jsonl-logger.js` — Append-only JSONL logger confined to `runs/` with enforced ISO `ts`
- `src/workflow/task-state.js` — Durable task state (`completed: string[]`, `active: Record<string, object>`)
- `src/workflow/state-machine.js` — Validated transitions, explicit retry authorization, JSONL log reconciliation
- `src/workflow/night-shift-runner.js` — Stage 4 Omega agent runner (defaults to `InMemoryMemoryStore`; encrypted `FileMemoryStore` explicit opt-in)
- `src/workflow/verification-runner.js` — Stage 6 deterministic test + SonarQube verification pipeline
- `src/workflow/night-shift-coordinator.js` — Stage 7 host-controlled coordinator & explicit `approveTaskCompletion()`
- `src/agents/sonarqube-client.js` — GET-only SonarQube Web API client (`redirect: 'error'`, strict endpoint allowlist, secret redaction)
- `src/agents/sonarqube-cloud-adapter.js` — Separate HTTPS-only SonarCloud `components` → `componentKeys` compatibility wrapper for `GET /api/issues/search`
- `src/agents/sonar-scout.js` — Omega agent wrapping read-only SonarQube tools
- `src/agents/fix-orchestrator.js` — Omega planning agent (zero write tools)
- `src/agents/tirion-worker.js` — Single-issue headless Tirion worker (`shell: false`, `--prompt -`, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`)
- `src/reports/morning-report.js` — Honest Morning Report generator (JSON + Markdown under `runs/`)
- `docs/ARCHITECTURE.md` — Architecture, state machine, recovery, log format & troubleshooting
- `docs/SUBMISSION_KIT.md` — GitHub publish guide, SonarQube Cloud setup, 6-hour run & pull-the-plug guide, ≤3-min demo script, feedback & social drafts
- `sonar-project.properties.example` — Template SonarQube Cloud config (placeholders only)
- `.env.example` — Placeholder environment variable names only

## Requirements

- Windows 11 (or POSIX), Node.js `>=22.18.0` with `require(esm)` support (verified on Node `v26.15.1`), npm `11.21.3`
- Git `2.56.1.windows.2`
- Tirion CLI (`0.5.0.983+a793bae22837` verified at `C:\Users\ANOKHI\AppData\Local\Programs\tirion\tirion.exe`)

## Running Tests & Read-Only Preflight

```powershell
npm test
node index.js --preflight --json
```

`index.js` defaults to read-only `--preflight` mode and never invokes Tirion or modifies files. Explicit `--live` mode requires all credentials, holds `runs/.nightshift-runner.lock`, refuses to run against protected reserved demonstration files without `--allow-reserved-targets`, and never auto-commits, pushes, or marks tasks `completed`.

All automated tests run offline using Node's built-in test runner (`node --test`), isolated temporary directories, mocked HTTP responses, mocked `ModelProvider`, and mocked `spawn`. Tests never modify `runs/task-state.json`.

## Security Highlights

- Read-only SonarQube access (`GET` only, 3-endpoint allowlist, origin validation, `redirect: 'error'`, Bearer auth).
- Strict secret redaction (raw, URL-encoded, Basic Base64, plain Base64, `Authorization:`, `Bearer `).
- Tirion and test runner execute via `spawn(..., { shell: false })` with strict environment allowlists, bounded stdout/stderr, timeouts, and Windows `taskkill /T /F` cleanup.
- Real-path workspace containment rejecting symlinks/junctions escaping the approved root.
- No automatic commits, pushes, merges, PR creation, or auto-completion (`approveTaskCompletion()` requires explicit human approval).
- On unprivileged Windows, `FileMemoryStore` fails with `EPERM` on `symlink()` in `@future-agi/omega-memory@1.9.0`; the runner defaults safely to `InMemoryMemoryStore` and keeps Stage 2 atomic files as the authoritative durable store.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SUBMISSION_KIT.md](docs/SUBMISSION_KIT.md) for full details.
