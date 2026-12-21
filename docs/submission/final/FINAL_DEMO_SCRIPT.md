# NightShift AI — Final Demo Script (Maximum 3:00 / 180s)

> **Recording rule:** Only show genuine captured evidence. Do **not** present offline mocks as live 6-hour execution or claim Quality Gate `PASS` until SonarQube Cloud actually reports `OK`.

## Timestamped Script (Total: 3:00)

| Window | Duration | On-Screen Visual | Narration Key Points |
| --- | ---: | --- | --- |
| **0:00–0:20** | 20s | Title card + problem slide | Introduce **NightShift AI** for *Night Shift: Build AI agents that work while you sleep* (WeMakeDevs × Sonar × Future AGI). Problem: autonomous coding tools blindly trust `exit 0`, treat `CLOSED`/`WONTFIX` as fixed, repeat edits after crashes, and leak tokens. |
| **0:20–0:45** | 25s | Terminal: `tirion --version` + `tirion doctor --only sandbox --only provider` + architecture diagram (`TECHNICAL_ARCHITECTURE.md`) | Show **Tirion** (`0.5.0.983+a793bae22837`, `github-copilot` OAuth, Windows `restricted_token` sandbox) and the **Omega** team (`@future-agi/omega-core`, `omega-sdk`, `omega-memory` @ `1.9.0`): `Sonar Scout` → `Fix Orchestrator` → `Tirion Worker` → `Verification Runner` → `Human Approval` → `Morning Report`. |
| **0:45–1:15** | 30s | Terminal: `npm test` (85/85) + `node index.js --preflight --json` | Show read-only authenticated SonarCloud inspection via `sonarqube-cloud-adapter.js` (HTTPS-only `components` → `componentKeys`), unchanged SHA-256 hashes, secret redaction, `shell: false`, and strict `--allow-reserved-targets` guard. |
| **1:15–1:50** | 35s | Real live run output *(after authorized live run)* | Show real **Omega** handoff (`handoff_ready`), **Tirion** executing one bounded issue inside `--access workspace --shell-sandbox required --prompt-permission-mode fail-on-ask`, real diff, and tests passing. |
| **1:50–2:15** | 25s | Real `runs/coordinator.jsonl` + `runs/task-state.json` from 6-hour run | Show genuine ≥ 6-hour timestamped logs under `runs/`, task progress, errors/skips, and checkpoint durability. |
| **2:15–2:35** | 20s | Pull-the-plug clip (`Stop-Process` → restart → `coordinator.recovered`) | Show interrupting an active task, restarting, loading saved state, skipping completed work, and refusing to auto-rerun Tirion. |
| **2:35–2:50** | 15s | Live SonarQube Cloud dashboard (`Mahesh050903_night-shift-ai`) | Show branch `main`, fresh analysis ID, resolved issues, and **real Quality Gate status** (must show `OK` for qualification). |
| **2:50–3:00** | 10s | Real `runs/morning-report.md` + closing slide | Show honest Morning Report distinguishing attempted, Tirion-succeeded, tests-passed, Sonar-verified, `awaiting_human_review`, and `completed` (human-approved only). |

## Recording Checklist

- [ ] Resolution 1080p, crisp readable terminal font (no `.env` file or tokens anywhere on screen!)
- [ ] Duration ≤ **3:00** (verify final export is `≤ 180s`)
- [ ] Shows real Tirion usage (not mock only)
- [ ] Shows real Omega agent handoffs
- [ ] Shows genuine ≥ 6-hour `runs/` timestamps
- [ ] Shows genuine pull-the-plug stop + restart recovery
- [ ] Shows SonarQube Cloud Quality Gate **`OK`**
- [ ] Shows real `runs/morning-report.md`
- [ ] Audio clear, uploaded to accessible URL, link saved for submission form
