# NightShift AI — Pull-the-Plug Recovery Test Guide

> **Current status:**
> - **Offline mocked recovery tests:** `PASS` (`test/stage2.test.js`, `test/stage5-tirion-worker.test.js`, `test/stage6-verification.test.js`, `test/stage7-integration.test.js`).
> - **Live real process-kill demonstration:** `NOT RUN` (requires explicit user authorization + active live Omega provider; never count offline unit tests as a live pull-the-plug demonstration).

## Safe Live Test Procedure (After Approval)

1. Confirm a clean, authorized test workspace/branch and active Omega + SonarCloud + Tirion readiness.
2. Record `runs/task-state.json` and `runs/coordinator.jsonl` before starting.
3. Launch one live bounded task (`node index.js --live --max-issues 1` — with `--allow-reserved-targets` **only** if explicitly authorized).
4. Once `runs/task-state.json` records `status: "in_progress"` (verify checkpoint timestamp written on disk), record the Node process PID and terminate it:
   ```powershell
   Stop-Process -Id <PID> -Force
   ```
5. Confirm `runs/task-state.json` remains valid JSON (atomic temp-file + `fsyncSync` + rename prevents partial writes) and still shows `in_progress`.
6. Check that PID `<PID>` is no longer running before removing any stale `runs/.nightshift-runner.lock` (log the manual lock cleanup timestamp in evidence notes).
7. Restart the runner against the **same** `runs/` directory.
8. **Capture & verify evidence:**
   - `runs/coordinator.jsonl` logs `coordinator.recovered` with the interrupted issue key in `interruptedTasks`.
   - The interrupted task is skipped (`blocked_state:in_progress`) — **Tirion is NOT automatically rerun**.
   - Any already-`completed` task is skipped (`already_completed`) — **completed work is NOT repeated**.
   - No task transitions to `completed` without explicit `approveTaskCompletion()`.
9. Only after inspecting the workspace diff, authorize retry explicitly via `authorizeTaskRetry({ issueKey, approvedBy, reason })` if desired.
10. Record real stop timestamp, restart timestamp, log excerpts, and `runs/morning-report.md` (zero fabricated evidence).
