# NightShift AI — Presentation Outline (≤ 3:00 Video / Slide Deck)

## Slide 1 — Problem (0:00–0:25)
- Autonomous code-fixing demos often confuse `exit code 0` with a verified fix.
- `CLOSED`/`RESOLVED`/absent issues can hide `WONTFIX`, `FALSE-POSITIVE`, or `REMOVED` outcomes.
- Crashes can duplicate edits, leak tokens, or auto-merge unreviewed code.

## Slide 2 — Architecture (0:25–0:55)
- **Verified locally:** Omega `Sonar Scout` + `Fix Orchestrator` → `Tirion Worker` → `Verification Runner` → `Human Approval` → `Morning Report`.
- Separate read-only SonarCloud adapter (`src/agents/sonarqube-cloud-adapter.js`) solves SonarCloud's `componentKeys` requirement without modifying the protected Stage 3 client.

## Slide 3 — Security & Safety Guardrails (0:55–1:30)
- **Verified locally:** `GET`-only SonarQube client, `redirect: 'error'`, secret redaction (raw/URL/Base64/Bearer).
- `spawn(..., { shell: false })`, strict env allowlist, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, Windows `taskkill /T /F`.
- Reserved-target guard (`RESERVED_TARGETS_PROTECTED`), no auto-commit, no auto-push, no auto-completion.

## Slide 4 — Live Readiness & Honest Verification (1:30–2:15)
- **Verified live (read-only):** SonarCloud auth (`valid: true`), project access, adapter `fetchAllIssues()` (`total: 2, incomplete: false`), revoked exposed token, Tirion `0.5.0.983+a793bae22837` + `github-copilot` OAuth + Windows `restricted_token` sandbox (`2199 ms`).
- **Honest fail-closed gaps (clearly labeled):** Omega `https://freemodel.in` endpoint currently blocked by `HTTP 402` quota exhaustion; Quality Gate currently `NONE` (pending second analysis on `main`).

## Slide 5 — Safe Demo & Recovery Model (2:15–2:40)
- Show `npm test` (all offline tests passing) + `node index.js --preflight --json`.
- Show Stage 7 coordinator test proving interrupted `in_progress` tasks never auto-rerun Tirion and require explicit human approval for `completed`.

## Slide 6 — Roadmap (2:40–3:00)
- **Planned (requires separate authorization):** Restore Omega live quota, push changes for computed Quality Gate, run live Tirion fix on the two reserved `javascript:S8786` issues, capture real pull-the-plug recovery and ≥ 6-hour run logs + Morning Report.
