# NightShift AI — Official Feedback Form Drafts

> **Status:** `NOT SUBMITTED — USER ACTION REQUIRED`. Review carefully and submit manually on the official forms.

## 1. Sonar Tirion Feedback Form Draft

- **Version tested:** `tirion 0.5.0.983+a793bae22837` on Windows 11 (PowerShell 5.1)
- **Auth & sandbox used live:** `github-copilot` OAuth (`gpt-4.1`), Windows `windows-restricted-token` (MXC) sandbox (`sandbox_degraded: false`, `approval_bypass: false`).
- **Live results achieved:** 21+ verified live isolated runs (`19/19` in the six-hour monitoring shift + `2/2` in live pull-the-plug recovery qualification + pre-launch probes), all `exit 0`, zero permission denials, `$0.00` reported cost via Copilot OAuth.
- **What worked well:**
  - Clean headless flags (`--prompt -`, `--cd`, `--in-process`, `--mode build`, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, `--no-subagents`, `--no-memory-auto-save`, `--timeout`, `--format result-json`).
  - Clear exit-code contract (`0/1/2/3/75/130/143`) for safe host-side retry classification.
  - `tirion doctor` and `tirion config validate` accurately surfaced auth route mismatches (e.g., `github-copilot` hyphen vs `github_copilot` underscore profile naming and an invalid stored Google key).
- **Friction / suggestions:**
  - Document the `--format result-json` schema and built-in tool names directly in `tirion help headless`.
  - Improve CLI error messages when `--build-provider-profile` passes a vendor underscore name (`github_copilot`) instead of a saved hyphenated profile name (`github-copilot`).
- **Personal overall rating / comments:** `[USER INPUT REQUIRED]`

## 2. Future AGI Omega Feedback Form Draft

- **Packages tested:** `@future-agi/omega-core@1.9.0`, `@future-agi/omega-sdk@1.9.0`, `@future-agi/omega-memory@1.9.0` on Node.js `v26.15.1` (CommonJS via native `require(esm)`). Zero `@omega/`-scope packages used.
- **Live provider used:** `ChatCompletionsCompatibleProvider` targeting Google Gemini Developer API (`gemini-3.5-flash-lite`) with real multi-step read-only SonarCloud tool calling (`19/19` Scout cycles passed across the 6-hour shift; `2` transient `MODEL_STREAM_INTERRUPTED` errors recovered cleanly on attempt 2 via bounded host retry).
- **What worked well:**
  - Ergonomic `agent()`, `tool()`, and `runAgent()` APIs with clean `ModelProvider` injection for deterministic offline tests and `askPolicy` / `askAgents: false` isolation.
  - `FileMemoryStore` enables AES-256-GCM encryption by default.
- **Bugs / friction discovered (real evidence):**
  1. **Unprivileged Windows `FileMemoryStore` symlink `EPERM`:** `FileMemoryStore.flush()` unconditionally calls `symlink()`, failing with `EPERM` on standard Windows without Developer Mode. Falling back to `open(..., 'wx')` lockfiles would allow durable encrypted memory out-of-the-box on Windows.
  2. **`runAgent()` + `run.maxModelCalls` quirk:** Passing `run: { maxModelCalls: 1 }` threw `Error: Unknown agent: <prompt>` due to swapped dispatch arguments.
  3. **Occasional `MODEL_STREAM_INTERRUPTED` errors** on SSE streams (handled cleanly by host-side bounded retry).
- **Personal overall rating / comments:** `[USER INPUT REQUIRED]`
