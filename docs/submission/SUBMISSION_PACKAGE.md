# NightShift AI — Hackathon Submission Package

> **Honesty notice:** Every capability and metric below distinguishes **verified** results from **blocked** or **planned** items. No screenshots, videos, deployments, or live endurance logs are fabricated.

### Official Hackathon Metadata Status
- **Event name:** Night Shift: Build AI agents that work while you sleep
- **Organizer:** WeMakeDevs | **Sponsors:** Sonar, Future AGI
- **Official deadline:** December 23, 2026, 11:59 PM IST
- **Official rules / eligibility:** `USER INPUT REQUIRED` (not stored in repository)
- **Judging criteria / rubric:** `USER INPUT REQUIRED` (not stored in repository)
- **Prizes:** `USER INPUT REQUIRED` (not stored in repository)
- **Official submission portal URL & registration details:** `USER INPUT REQUIRED` (not stored in repository)

## 1. Project Summary

**NightShift AI** is a safety-first, Node.js (CommonJS) autonomous tech-debt maintenance crew built for the **WeMakeDevs × Sonar × Future AGI Night Shift Hackathon**. It combines **Future AGI Omega** agents, **Sonar's Tirion** headless coding CLI, and a strictly **read-only SonarQube / SonarQube Cloud** verifier behind atomic checkpoints, crash recovery, strict subprocess sandboxing, and a mandatory human-review gate.

## 2. Problem Statement

Automated code-fixing tools often fail in production settings because they:
- Blindly trust an agent's exit code (`0`) as proof that a bug is fixed.
- Treat `CLOSED`, `RESOLVED`, or absent SonarQube issues as verified fixes (masking `WONTFIX`, `FALSE-POSITIVE`, or `REMOVED` outcomes).
- Repeat already-attempted coding edits after crashes or restarts.
- Execute unsafe shell commands, expose tokens in prompts/logs, or auto-merge unreviewed changes.

## 3. Proposed Solution

NightShift AI enforces a fail-closed, single-issue, restart-safe pipeline:
1. **Read-only discovery:** `Sonar Scout` (Omega agent) inspects SonarQube Cloud issues and Quality Gate status through a `GET`-only allowlisted client.
2. **Planning handoff:** `Fix Orchestrator` (Omega agent, zero write tools) emits a validated `handoff_ready` plan.
3. **Sandboxed execution:** `Tirion Worker` runs exactly one approved issue via `spawn(..., { shell: false })`, UTF-8 stdin prompt, strict env allowlist, `--access workspace`, `--shell-sandbox required`, and `--prompt-permission-mode fail-on-ask`.
4. **Evidence-based verification:** `Verification Runner` executes a fixed `{ command, args }` test command, computes a content SHA-256 workspace digest, checks SonarQube analysis freshness (`analyzedAt > tirionFinishedAt`), checks the Quality Gate bound exclusively to `analysisId` (must equal exact `OK`), confirms complete pagination, requires explicit `FIXED` issue resolution, and brackets with a post-analysis snapshot check.
5. **Human-in-the-loop completion:** Verified tasks stop at `awaiting_human_review`. Only an explicit separate `approveTaskCompletion()` call transitions a task to `completed`.

## 4. Technical Architecture

See [docs/ARCHITECTURE.md](../ARCHITECTURE.md) for the complete diagram and state-machine transitions.

- **Core workflow:** `index.js` → `src/workflow/night-shift-coordinator.js` → `src/workflow/state-machine.js`
- **Agents:** `src/agents/sonar-scout.js` (protected), `src/agents/fix-orchestrator.js`, `src/agents/tirion-worker.js`
- **SonarQube integration:** `src/agents/sonarqube-client.js` (protected) + `src/agents/sonarqube-cloud-adapter.js` (read-only `GET /api/issues/search` `components` → `componentKeys` compatibility wrapper)
- **Verification & reporting:** `src/workflow/verification-runner.js`, `src/reports/morning-report.js`
- **Durability:** `src/utils/checkpoint.js` (unique temp file + `fsyncSync` + atomic rename), `src/utils/jsonl-logger.js`, `src/workflow/task-state.js`

## 5. Key Features

- **Read-only SonarQube Cloud integration** (`GET`-only, 3-endpoint allowlist, origin validation, `redirect: 'error'`, Bearer auth, SonarCloud `componentKeys` adapter).
- **Strict secret redaction** across raw, URL-encoded, Basic Base64, plain Base64, `Authorization:`, and `Bearer ` forms.
- **Sandboxed single-flight Tirion worker** with Windows `taskkill /T /F` timeout cleanup and real-path workspace containment.
- **Fail-closed verification** refusing stale analyses, `NONE`/`ERROR` Quality Gates, incomplete pagination, or non-`FIXED` resolutions.
- **Crash & restart recovery** preserving completed steps and refusing to auto-rerun interrupted/attempted Tirion tasks without explicit `authorizeTaskRetry()`.
- **Reserved-target guard** in `index.js --live` refusing to run against protected demonstration files unless explicitly authorized.
- **Honest Morning Report** (`runs/morning-report.md`) separating attempted, Tirion-succeeded, tests-passed, Sonar-verified, awaiting-human-review, human-approved, and completed counts.

## 6. Innovation & Differentiation

- **Separates "agent exited 0" from "SonarQube verified FIXED"** using `analysisId`-bound Quality Gate checks and explicit `FIXED` classification.
- **Host-enforced safety boundaries** (no AI-generated shell commands, no auto-push, no auto-merge, no auto-completion).
- **Transparent cross-platform design** documenting real upstream friction (`@future-agi/omega-memory@1.9.0` Windows `symlink()` `EPERM`, SonarCloud `componentKeys` vs `components`, and `omega-core` `run.maxModelCalls` quirk) instead of hiding it.

## 7. Technology Stack

- **Runtime:** Node.js `v26.15.1` (CommonJS), npm `11.21.3`, Git `2.56.1.windows.2` (Windows 11 / PowerShell 5.1)
- **Agents & SDK:** `@future-agi/omega-core@1.9.0`, `@future-agi/omega-memory@1.9.0`, `@future-agi/omega-sdk@1.9.0` (`omega` CLI `1.8.3`)
- **Coding Agent CLI:** Sonar Tirion `0.5.0.983+a793bae22837` (`github-copilot` OAuth active, Windows `restricted_token` sandbox)
- **Static Analysis:** SonarQube Cloud (`Mahesh050903_night-shift-ai`, Free plan, Automatic Analysis ON)
- **Testing:** Node built-in test runner (`node --test`), zero extra dev dependencies

## 8. Installation & Setup Instructions

1. Clone `https://github.com/Mahesh050903/night-shift-ai.git` and run `npm install`.
2. Copy `.env.example` to `.env` (git-ignored) and set `SONARQUBE_URL`, `SONARQUBE_TOKEN`, `SONARQUBE_ORGANIZATION`, `SONARQUBE_PROJECT_KEY`, `SONARQUBE_BRANCH=main`, `SONARQUBE_API_MODE=modern`, and live LLM provider credentials.
3. Run offline tests: `npm test`.
4. Run read-only preflight: `node index.js --preflight --json`.
5. Run live probe after configuring an active LLM provider: `node index.js --preflight --probe-omega --json`.

## 9. Testing & Verification Evidence

| Verification | Status | Evidence |
| --- | --- | --- |
| Offline automated test suite (`npm test`) | **Verified PASS** | **`85 passed, 0 failed, 0 cancelled, 0 skipped`** (exact output in `runs/final-readiness-report.md`) |
| Authenticated SonarCloud read-only API | **Verified PASS** | `/api/authentication/validate` `valid: true`, project & branch accessible, adapter `fetchAllIssues` returns `total: 2, incomplete: false` |
| Tirion CLI & Windows sandbox | **Verified PASS** | `tirion 0.5.0.983+a793bae22837`, `github-copilot` OAuth `+ ok`, sandbox started in `2199 ms` |
| Live Omega `AnthropicMessagesProvider` call | **BLOCKED** | `https://freemodel.in` (`claude-haiku-5-5`) returned HTTP `402 billing_error` (free 1M tokens exhausted until Jan 17, 09:52 UTC) |
| SonarQube Cloud Quality Gate | **FAIL / NOT COMPUTED (`NONE`)** | Single initial analysis only (`da9ced0f-3f43-45e2-be5b-945b03c7068e`); next push to `main` evaluates Quality Gate |
| Live autonomous remediation, pull-the-plug test, ≥ 6-hour run | **Not executed** | Pending separate explicit user authorization |

## 10. Security & Safety Design

- `.env` ignored (`.gitignore:5:.env`) and untracked; zero real secrets committed.
- Zero `shell: true`, `eval()`, `new Function`, `exec()`, or `execSync()` across the repository.
- Previously exposed token `nightshift-ai-local` confirmed revoked/removed on SonarCloud (host-verified browser metadata).
- Protected files (`src/agents/sonar-scout.js`, `src/agents/sonarqube-client.js`) remain byte-for-byte unchanged and both `javascript:S8786` issues remain `OPEN`.

## 11. Known Limitations

- Not yet production-ready: live LLM provider quota is exhausted (`HTTP 402`), Quality Gate is `NONE`, and live ≥ 6-hour / pull-the-plug evidence has not yet been executed.
- `FileMemoryStore` requires symlink privileges on Windows (`EPERM`); default runtime uses `InMemoryMemoryStore` with Stage 2 atomic checkpoint files as authoritative durable state.
- SonarQube `/api/issues/search` lacks `analysisId`-bound snapshot isolation; PR freshness fails closed.
- `test/` files (`2,905` NCLOC) are currently analyzed as source under default Automatic Analysis; coverage upload is unavailable with Automatic Analysis.

## 12. Demo Walkthrough

See [docs/submission/DEMO_WALKTHROUGH.md](./DEMO_WALKTHROUGH.md).

## 13. Future Roadmap

1. Restore live Omega provider quota (or switch to an authorized active provider) and re-run `node index.js --preflight --probe-omega --json`.
2. Commit & push prepared changes to `origin/main` so SonarQube Cloud computes the Quality Gate.
3. Run the separately authorized live Tirion + Omega remediation against the two reserved `javascript:S8786` issues and verify post-scan Quality Gate `OK`.
4. Capture genuine pull-the-plug restart recovery evidence and a ≥ 6-hour unattended shift log + `runs/morning-report.md`.
5. Optionally add `.sonarcloud.properties` to classify `test/` files cleanly and consider narrowing the `SonarQubeCloud` GitHub App from `All repositories` to `Only select repositories`.

## 14. Presentation Outline

See [docs/submission/PRESENTATION_OUTLINE.md](./PRESENTATION_OUTLINE.md).

See [docs/submission/final/](file:///c:/Users/ANOKHI/Desktop/night-shift-ai/docs/submission/final/) for the consolidated final submission folder (`FINAL_SUBMISSION_CHECKLIST.md`, `FINAL_DEMO_SCRIPT.md`, `TECHNICAL_ARCHITECTURE.md`, `SIX_HOUR_RUN_GUIDE.md`, `PULL_THE_PLUG_TEST_GUIDE.md`, `FEEDBACK_FORM_DRAFTS.md`, `SOCIAL_MEDIA_DRAFTS.md`, `FINAL_SUBMISSION_STATUS.md`).

## 15. Final Submission Checklist

- [x] Core implementation (Stages 2–7, Morning Report, CLI `index.js`, HTTPS-only SonarCloud adapter) complete and offline-tested (`85/85` pass)
- [x] Authenticated SonarCloud read-only access verified (`valid: true`, `fetchAllIssues` working via adapter)
- [x] Tirion CLI (`0.5.0.983+a793bae22837`), `github-copilot` OAuth, and Windows sandbox verified
- [x] Compromised token `nightshift-ai-local` revoked (prior host-verified metadata) & `.env` ignored/untracked; zero real secrets in repo
- [x] Protected files unchanged & both reserved `javascript:S8786` issues `OPEN`
- [x] Documentation, architecture guide, demo walkthrough, presentation outline, and submission package prepared
- [ ] **Official hackathon metadata verified (`USER INPUT REQUIRED`):** rules, judging criteria, deadline, prizes, portal URL, registration details
- [ ] Live Omega provider quota active and `node index.js --preflight --probe-omega --json` passing
- [ ] Local changes reviewed, staged, committed, and pushed to `origin/main` (requires user approval)
- [ ] SonarQube Cloud Quality Gate computed as `OK` (currently `NONE`)
- [ ] Live Tirion remediation demo executed (requires separate authorization)
- [ ] Genuine pull-the-plug recovery evidence captured (requires separate authorization)
- [ ] Genuine ≥ 6-hour unattended run + Morning Report captured (requires separate authorization)
- [ ] Demo video (≤ 3:00), feedback forms, and official hackathon portal submission completed
