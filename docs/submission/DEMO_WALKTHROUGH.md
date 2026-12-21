# NightShift AI — Safe Hackathon Demo Walkthrough

This walkthrough uses **only safe read-only checks and isolated offline tests**. It does **not** touch reserved files, suppress issues, execute live remediation, or trigger commits/pushes.

## Part A — Safe Repeatable Demo Flow (Ready Today)

1. **Project Health Check & Automated Verification**
   ```powershell
   npm test
   ```
   Demonstrates all Stages 2–7, Morning Report, SonarCloud adapter, `index.js` CLI, security/redaction, and Omega `HTTP 402` handling tests passing offline in isolated temp directories.

2. **Authenticated Read-Only Preflight & SonarCloud Inspection**
   ```powershell
   node index.js --preflight --json
   ```
   Shows:
   - `workspace`, `git`, `reserved_files` (`2/2` SHA-256 baseline match), `env_config`, `sonarqube_auth` (`valid: true`, project `Mahesh050903_night-shift-ai`, `openIssues: 2`, `reservedOpen: true`), `sonarqube_client_compat` (`PASS` via `sonarqube-cloud-adapter.js`), `tirion_cli` (`0.5.0.983+a793bae22837`), and `runs_dir`.
   - Honest fail-closed reporting of `quality_gate: FAIL` (`NONE`, never misreported as `PASS`).

3. **Issue Identification & Coordinator Decision Logic (Simulated)**
   Run the Stage 4 & Stage 7 integration tests (`node --test test/stage4-agents.test.js test/stage7-integration.test.js`) to demonstrate:
   - `Sonar Scout` prioritizing open issues and filtering out completed tasks.
   - `Fix Orchestrator` emitting a validated `handoff_ready` plan (overriding any model attempt to claim `completed`).
   - Coordinator enforcing single-flight transitions, running mocked Tirion + verification, stopping at `awaiting_human_review`, and requiring explicit `approveTaskCompletion()`.

4. **Protected Target Rejection**
   Demonstrated by `runLiveShift blocks execution when reserved demonstration files are protected` in `test/index-runner.test.js` (`RESERVED_TARGETS_PROTECTED` thrown before acquiring any lock or launching Tirion).

5. **Logging, Checkpointing & Secret Redaction**
   Demonstrated by `test/stage2.test.js` and `test/morning-report.test.js` (atomic temp-file + `fsyncSync` + rename writes, ISO JSONL logs confined to `runs/`, secret masking across raw/URL/Base64/Bearer forms, and honest Morning Report aggregation).

6. **Tirion Worker & Sandbox Readiness**
   ```powershell
   & "C:\Users\ANOKHI\AppData\Local\Programs\tirion\tirion.exe" doctor --no-update-check --no-repo-profile --only sandbox --only provider --only config
   ```
   Shows `github-copilot` OAuth active and Windows `restricted_token` sandbox operational.

## Part B — Future Separately Authorized Live Activities (Do NOT Run Without Approval)

1. **Restore Omega provider quota** (after `Jan 17, 09:52 UTC` reset or with an authorized credential in `.env`), then verify:
   ```powershell
   node index.js --preflight --probe-omega --json
   ```
2. **Commit & push approved changes** to `origin/main` so SonarQube Cloud Automatic Analysis computes the Quality Gate.
3. **Live remediation of reserved `javascript:S8786` issues** (explicitly requires user authorization):
   ```powershell
   node index.js --live --allow-reserved-targets --max-issues 1
   ```
4. **Live pull-the-plug recovery test**: terminate an active `in_progress` process, restart pointing at the same `runs/` directory, and verify `coordinator.recovered` logs without auto-rerunning Tirion.
5. **Genuine ≥ 6-hour unattended endurance run**: run on a dedicated branch/worktree with Windows sleep disabled, collecting real JSONL logs and generating `runs/morning-report.md`.
