# NightShift AI — Technical Architecture

See also [docs/ARCHITECTURE.md](../../ARCHITECTURE.md) for the ASCII pipeline diagram and troubleshooting guide.

## 1. Real Developer Chore Automated

NightShift AI automates **overnight tech-debt triage, bounded remediation planning, sandboxed code fixing, automated testing, and SonarQube Cloud verification** — stopping at `awaiting_human_review` so a human approves every completion before merge or push.

## 2. Installed Stack (Zero `@omega`-Scope Packages)

- `@future-agi/omega-core@1.9.0` — runtime & `AnthropicMessagesProvider`
- `@future-agi/omega-sdk@1.9.0` — `agent()`, `tool()`, `runAgent()`
- `@future-agi/omega-memory@1.9.0` — `InMemoryMemoryStore` (default on unprivileged Windows) / opt-in encrypted `FileMemoryStore`
- Sonar Tirion CLI `0.5.0.983+a793bae22837` (`github-copilot` OAuth, Windows `restricted_token` sandbox)
- SonarQube Cloud (`Mahesh050903_night-shift-ai`, Free plan, Automatic Analysis ON)
- Node.js `v26.15.1` (CommonJS), `node --test` (85 offline tests passing)

## 3. Explicit Agent & Module Responsibilities

| Component | File | Role & Safety Boundary |
| --- | --- | --- |
| CLI Entry Point | `index.js` | `--preflight` (default, read-only), `--live` (fail-closed, lockfile `runs/.nightshift-runner.lock`, `--allow-reserved-targets` guard), `--probe-omega` |
| Sonar Scout (Omega Agent) | `src/agents/sonar-scout.js` *(protected)* | Read-only discovery via `sonar_fetch_issues` & `sonar_fetch_quality_gate`; filters completed tasks; sorts by severity |
| Fix Orchestrator (Omega Agent) | `src/agents/fix-orchestrator.js` | Zero write tools; outputs validated `handoff_ready` planning packet (never `completed`) |
| SonarQube Client | `src/agents/sonarqube-client.js` *(protected)* | `GET`-only, 3-endpoint allowlist, origin validation, `redirect: 'error'`, Bearer auth, secret redaction |
| SonarCloud Adapter | `src/agents/sonarqube-cloud-adapter.js` | Separate HTTPS-only wrapper translating `components` → `componentKeys` on `GET /api/issues/search` for `sonarcloud.io` without editing the protected client |
| Tirion Worker | `src/agents/tirion-worker.js` | Single-issue, single-flight `spawn(..., { shell: false })`, UTF-8 stdin `--prompt -`, strict env allowlist, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, Windows `taskkill /T /F` |
| Verification Runner | `src/workflow/verification-runner.js` | Fixed `{ command, args }` test runner, SHA-256 workspace digest, explicit `legacy`/`modern` API mode, analysis freshness check, `analysisId`-bound Quality Gate (`=== 'OK'`), explicit `FIXED` check, post-analysis bracket check |
| State Machine | `src/workflow/state-machine.js` | Strict transition validation, `NO_AUTO_RERUN_STATES`, `authorizeRetry()`, `reconcileLogEvents()` |
| Host Coordinator | `src/workflow/night-shift-coordinator.js` | Sequences Scout → Orchestrator → Tirion → Verification; exposes explicit `approveTaskCompletion()` and `authorizeTaskRetry()` |
| Checkpoints & Logs | `src/utils/checkpoint.js`, `src/utils/jsonl-logger.js`, `src/workflow/task-state.js` | Atomic unique-temp + `fsyncSync` + rename checkpoints; append-only ISO JSONL confined to `runs/` |
| Morning Report | `src/reports/morning-report.js` | Generates honest `runs/morning-report.md` from real state & logs (no fabricated metrics) |

## 4. Crash-Safe Persistence & Recovery

- **Authoritative durable state:** Stage 2 atomic `runs/task-state.json` (`completed: string[]`, `active: Record<string, object>`), `runs/scout-checkpoint.json`, and `runs/coordinator-checkpoint.json`.
- **Supplementary Omega memory:** Defaults to `InMemoryMemoryStore` because `@future-agi/omega-memory@1.9.0`'s `FileMemoryStore` calls `symlink()`, which throws `EPERM` on unprivileged Windows hosts. `FileMemoryStore` (AES-256-GCM default encryption) remains explicit opt-in.
- **Restart guarantees:**
  - `completed` tasks are skipped.
  - `in_progress`, `tirion_failed`, `tests_failed`, inconclusive, and `awaiting_human_review` tasks are **never** auto-rerun by Tirion without explicit `authorizeTaskRetry()`.
  - Verification reuses `testResult` only when workspace SHA-256 digest and test config fingerprint match; SonarQube evidence is always re-fetched fresh.
  - Upstream note: `runAgent()` in `omega-core@1.9.0` (`dist/framework.js:1267`) has an argument-order quirk if `run.maxModelCalls` is passed; NightShift AI omits `maxModelCalls`.

## 5. Known Technical Limitations

- SonarQube `/api/issues/search` lacks `analysisId`-bound snapshot isolation (mitigated via pre/post analysis bracketing, not mathematical isolation).
- Pull-request freshness fails closed as inconclusive (`GET /api/project_analyses/search` lacks PR history).
- `test/` files (`2,905` NCLOC) are currently analyzed as source under Automatic Analysis; coverage upload is unavailable with Automatic Analysis.
- Live Omega provider (`https://freemodel.in`) currently returns `HTTP 402 billing_error` (exhausted free quota).
