# NightShift AI — Final Demo Script (Maximum 3:00 / 180s)

> **Recording status:** `NOT YET RECORDED` — Record only genuine evidence. Explicitly state that the 6-hour run achieved `6h 22m 15s` wall-clock / `~4h 28m` active (4 suspend gaps) and performed isolated probes (`fixesSonarIssue: false`), not real Sonar issue remediation.

## Timestamped Script (Total: 3:00)

| Window | Duration | On-Screen Visual | Narration Key Points |
| --- | ---: | --- | --- |
| **0:00–0:20** | 20s | Title card + architecture overview | Introduce **NightShift AI** (*Night Shift: Build AI agents that work while you sleep*, WeMakeDevs × Sonar × Future AGI). Problem: autonomous tools blindly trust `exit 0`, treat `CLOSED` as fixed, rerun after crashes, and leak tokens. |
| **0:20–0:50** | 30s | Terminal: `tirion --version` + `node index.js --preflight --probe-omega --json` | Show **Tirion** (`0.5.0.983+a793bae22837`, `github-copilot / gpt-4.1`, Windows restricted-token sandbox) and **Omega** (`@future-agi/omega-core`, `omega-sdk`, `omega-memory` @ `1.9.0`, `OMEGA_PROVIDER=google`, `gemini-3.5-flash-lite`) passing `10/10` preflight checks with unchanged SHA-256 hashes and zero exposed secrets. |
| **0:50–1:25** | 35s | Terminal: `npm test` + brief scroll of `src/agents/sonarqube-cloud-adapter.js` & `src/workflow/six-hour-runner.js` | Show automated test suite passing offline + deterministic OS-spawn recovery tests, HTTPS-only SonarCloud adapter, `shell: false` sandboxing, mid-cycle checkpoint separation (`lastCompletedCycleIndex` vs `activeCycleIndex`), and strict `--allow-reserved-targets` guard. |
| **1:25–1:55** | 30s | Live or recorded isolated Tirion `%TEMP%` probe output | Show **Tirion** writing a verified file inside a disposable workspace (`sandbox_degraded: false`, `exit 0`, `fixesSonarIssue: false`) while keeping protected SonarCloud target files completely untouched. |
| **1:55–2:20** | 25s | Live SonarCloud dashboard (`Mahesh050903_night-shift-ai`) | Show public `main` branch Quality Gate **`OK`** (`ccd6f55a-4b19-4e87-97eb-2808e1f40973`, `0.7%` duplication), and both reserved `javascript:S8786` issues still `OPEN`. |
| **2:20–2:42** | 22s | `docs/submission/evidence/RUN_EVIDENCE_SUMMARY.md` | Show real **pull-the-plug recovery** (`PID 13340` → `SIGTERM` → `PID 9964` resumed, `13/13` assertions, zero duplicate task runs) with honest caveats. |
| **2:42–3:00** | 18s | `sanitized-six-hour-summary.json` + closing slide | Show honest run summary (`shift6h_1797918873999_152f4d0b`: `19/19` live Omega+Tirion cycles, `2` auto-recovered transient retries, `6h 22m 15s` wall-clock / `~4h 28m` active across 4 sleep gaps, `0` secrets leaked). Note human approval is mandatory before any real fix is marked `completed`. |

## Recording Checklist

- [ ] 1080p, crisp terminal font, zero `.env` or tokens visible anywhere
- [ ] Duration ≤ **3:00** (`≤ 180 s`)
- [ ] Clearly distinguishes isolated probes (`fixesSonarIssue: false`) from real issue fixes
- [ ] Clearly reports wall-clock (`6h 22m 15s`) vs active (`~4h 28m`) time
- [ ] Uploaded to an accessible URL and pasted into the hackathon submission portal
