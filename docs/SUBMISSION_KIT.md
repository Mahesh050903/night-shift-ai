# NightShift AI — Submission Kit, Demo Script & Ops Guide

> **Honesty notice:** All items below are templates/procedures. No live SonarQube Cloud scan, live 6-hour run, real pull-the-plug test, demo video, GitHub push, or feedback form submission has been executed yet.

---

## 1. GitHub Preparation (Manual Approval Required Before Running)

Verify `.gitignore` excludes `.env`, `*.key`, `runs/*`, `node_modules/`, `.tirion/`, and `.agents/`.
Then, when ready to publish:

```powershell
cd C:\Users\ANOKHI\Desktop\night-shift-ai
git init -b main
git status
# Confirm NO .env, NO *.key, NO real run tokens appear in status!
git add .
git status
git commit -m "feat: NightShift AI autonomous maintenance crew (Stages 2-7)"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

---

## 2. SonarQube Cloud Setup

1. Create a public/accessible SonarQube Cloud project for your GitHub repository.
2. Copy `sonar-project.properties.example` → `sonar-project.properties` and set real `sonar.organization` and `sonar.projectKey`.
3. Configure local environment variables securely (never paste tokens into chat or commit `.env`):
   - `SONARQUBE_URL=https://sonarcloud.io`
   - `SONARQUBE_TOKEN=<local-secret-env-or-user-scope>`
   - `SONARQUBE_PROJECT_KEY=<your-project-key>`
   - `SONARQUBE_ORGANIZATION=<your-org>`
   - `SONARQUBE_BRANCH=main`
   - `SONARQUBE_API_MODE=modern`
4. Run analysis on `main` (via SonarQube Cloud Automatic Analysis or GitHub Actions) and confirm a real passing Quality Gate URL/screenshot.

---

## 3. Genuine 6-Hour Unattended Run & Pull-the-Plug Recovery Procedure

**Prerequisites:**
- Approved target repository/workspace with a clean Git working tree and configured tests.
- Configured live Omega `ModelProvider` and Tirion auth profile (`tirion --version` verified: `0.5.0.983+a793bae22837`).
- Live read-only `SONARQUBE_URL`, `SONARQUBE_TOKEN`, `SONARQUBE_PROJECT_KEY`, `SONARQUBE_API_MODE` set in local environment.
- Dedicated branch or worktree (never run unattended on an unbacked-up production repo).

**Start & monitor notes:**
- Record real start timestamp when launching the shift process; do NOT accelerate timers or replay logs.
- Let the coordinator run for ≥ 6 real hours against scheduled/queued maintenance cycles, saving all JSONL logs under `runs/`.
- **Pull-the-plug test:**
  1. While a real task is in `in_progress`, record its PID and terminate it (`Stop-Process -Id <PID> -Force`).
  2. Confirm `runs/task-state.json` shows `in_progress`.
  3. Restart the coordinator pointing to the same `runs/` directory.
  4. Verify `coordinator.jsonl` logs `coordinator.recovered` with the interrupted issue key in `interruptedTasks`.
  5. Confirm Tirion is **not** automatically rerun, completed tasks are skipped, and no task enters `completed` without `approveTaskCompletion()`.
- **Generate real Morning Report after the shift:**
  ```powershell
  node -e "const { writeMorningReport } = require('./src/reports/morning-report'); const r = writeMorningReport({ runsDir: './runs' }); console.log('Saved:', r.targetPath, r.data.counts);"
  ```

---

## 4. Three-Minute Demo Script (Max 3:00)

- **0:00–0:25 — Problem & Architecture:** Show NightShift AI diagram (`docs/ARCHITECTURE.md`): Omega Sonar Scout + Fix Orchestrator → Tirion Worker → Verification Runner → Human Approval → Morning Report.
- **0:25–0:55 — Security & Read-Only Guardrails:** Highlight `shell: false`, env allowlist, `redirect: 'error'`, GET-only SonarQube client, explicit `FIXED` check, `analysisId`-bound Quality Gate, and human approval gate.
- **0:55–1:35 — Real Tirion Coding Task:** Show one real issue discovered by Sonar Scout, handed to Tirion (`--access workspace --shell-sandbox required --prompt-permission-mode fail-on-ask`), and the minimal code diff produced.
- **1:35–2:05 — Test & SonarQube Verification:** Show automated tests passing (`node --test`), fresh post-Tirion analysis ID, Quality Gate `OK`, and transition to `awaiting_human_review` (never auto-merged or auto-completed).
- **2:05–2:35 — Pull-the-Plug Recovery:** Show killing an active run, restarting, and `coordinator.recovered` skipping already-completed work and refusing to auto-rerun interrupted Tirion tasks.
- **2:35–3:00 — Morning Report & Wrap-Up:** Open the real `runs/morning-report.md` from the 6-hour run showing exact timestamps, counts, and items awaiting human review.

---

## 5. Feedback Form Draft Notes (Do NOT submit without review)

**Tirion Feedback (factual observations from this build):**
- Version tested: `tirion 0.5.0.983+a793bae22837` on Windows 11.
- Strengths: `--prompt -` stdin piping, `--cd`, `--in-process`, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, `--timeout` (exit `143`), `--format result-json`, and clear exit code contract (`0/1/2/3/75/130/143`).
- Friction/suggestions: Document `--format result-json` schema and built-in tool names directly in `tirion help headless` so CI orchestrators can configure `--deny-tool` and parse results without trial runs; clarify Windows OS sandbox backend behavior for `--shell-sandbox required`.

**Omega Feedback (factual observations from this build):**
- Packages tested: `@future-agi/omega-core@1.9.0`, `@future-agi/omega-sdk@1.9.0`, `@future-agi/omega-memory@1.9.0` on Node.js `v26.15.1` (CommonJS via native `require(esm)`).
- Strengths: Clean `runAgent()` / `agent()` / `tool()` APIs, explicit `ModelProvider` contract for deterministic offline testing, `askPolicy` / `askAgents: false` control, and AES-256-GCM default encryption on `FileMemoryStore`.
- Bug/friction to report: On unprivileged Windows (without Developer Mode / symlink privilege), `FileMemoryStore.flush()` unconditionally calls `symlink()` inside `withMemoryFileDispatchTurn()` (`dist/stores/memory.js:477`) and throws `EPERM` with no fallback (e.g., `open(..., 'wx')`). We had to default to `InMemoryMemoryStore` and keep `FileMemoryStore` explicit opt-in.

---

## 6. Social Post Drafts (DO NOT post without explicit approval)

### X Draft
> Built **NightShift AI** for the WeMakeDevs × Sonar × Future AGI Night Shift Hackathon!
>
> An autonomous maintenance crew that pairs Future AGI Omega agents, Sonar's Tirion CLI (`--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`), and a read-only SonarQube verifier — with atomic checkpoints, pull-the-plug recovery, and a strict human-review gate before anything is marked complete.
>
> Repo: `<INSERT_PUBLIC_GITHUB_URL>`
> Demo: `<INSERT_DEMO_VIDEO_URL>`

### LinkedIn Draft
> For the WeMakeDevs × Sonar × Future AGI Night Shift Hackathon, I built **NightShift AI** — a safety-first autonomous maintenance workflow in Node.js.
>
> Key engineering choices:
> - **Omega multi-agent orchestration** (`Sonar Scout` + `Fix Orchestrator`) with explicit host control and offline deterministic test coverage.
> - **Sonar Tirion headless worker** running one issue at a time with `shell: false`, strict env allowlisting, workspace real-path containment, bounded output, secret redaction, and timeout cleanup.
> - **Fail-closed verification**: runs configured tests with SHA-256 workspace digests, checks SonarQube analysis freshness (`GET /api/project_analyses/search`), binds Quality Gate checks to exact `analysisId`, and refuses to treat `CLOSED`/`RESOLVED`/absent issues as `FIXED`.
> - **Human-in-the-loop**: produces a Morning Report under `runs/` and requires explicit human approval before any task is marked `completed` — zero auto-merge or auto-push.
>
> Repository: `<INSERT_PUBLIC_GITHUB_URL>` | Demo: `<INSERT_DEMO_VIDEO_URL>`

---

## 7. Final Hackathon Submission Checklist

- [x] Stage 2–7 core implementation + Morning Report implemented and offline-tested
- [x] `.gitignore`, `.env.example`, `sonar-project.properties.example`, `docs/ARCHITECTURE.md` prepared
- [ ] Public GitHub repository created and pushed (requires user approval)
- [ ] SonarQube Cloud project configured with real passing Quality Gate on `main`
- [ ] Live Tirion + Omega + SonarQube integration run completed on an approved target repo
- [ ] Genuine ≥ 6-hour unattended run log captured under `runs/`
- [ ] Genuine pull-the-plug process restart/recovery evidence captured under `runs/`
- [ ] Real `runs/morning-report.md` generated from actual shift evidence
- [ ] Demo video recorded (≤ 3:00)
- [ ] Tirion feedback form submitted
- [ ] Omega feedback form submitted
- [ ] Social posts & final hackathon submission form completed
