# NightShift AI — Official Feedback Form Drafts

> **Status:** `USER INPUT REQUIRED` — Review, verify against your own experience, and submit manually on the official forms. **Nothing has been submitted.**

## 1. Sonar Tirion Feedback Form Draft

- **Version tested:** `tirion 0.5.0.983+a793bae22837` on Windows 11 (PowerShell 5.1)
- **Auth & sandbox observed:** `github-copilot` OAuth (`+ ok`), Windows `windows-restricted-token` (MXC) sandbox verified operational (`sandbox - start` in `2199 ms`).
- **What worked well:**
  - Clean headless flags: `--prompt -` (UTF-8 stdin), `--cd`, `--in-process`, `--mode build`, `--access workspace`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`, `--no-subagents`, `--no-memory-auto-save`, `--timeout`, `--format result-json`.
  - Clear, well-documented exit code contract (`0/1/2/3/75/130/143`) allowing safe host-side retry classification (`75` only).
  - `tirion doctor` gives clear visibility into sandbox posture, auth sources, and Windows idle sleep timers.
- **Friction / suggestions:**
  - Document the exact `--format result-json` output schema and built-in tool names directly in `tirion help headless` so orchestrators can configure `--deny-tool` and parse results reliably without trial runs.
  - Note clearly when `github_copilot/gpt-4.1` treats browser screenshot coordinates as inspection-only in `tirion doctor` output (already helpful, could be labeled non-blocking for headless coding).
- **Overall live coding task experience:** `USER INPUT REQUIRED` *(fill in honestly after running your live Tirion remediation session)*

## 2. Future AGI Omega Feedback Form Draft

- **Packages tested:** `@future-agi/omega-core@1.9.0`, `@future-agi/omega-sdk@1.9.0`, `@future-agi/omega-memory@1.9.0` (CLI `1.8.3`) on Node.js `v26.15.1` (CommonJS via native `require(esm)`). Zero `@omega`-scope packages used.
- **What worked well:**
  - Clean `agent()`, `tool()`, and `runAgent()` ergonomics, injectable `ModelProvider` contract for deterministic offline testing, explicit `askPolicy` / `askAgents: false` isolation, and built-in `AnthropicMessagesProvider` supporting `oauth` and `apiKey` token-resolver modes.
  - `FileMemoryStore` ships with AES-256-GCM encryption enabled by default.
- **Bugs / friction discovered (real evidence):**
  1. **Unprivileged Windows `FileMemoryStore` symlink `EPERM`:** `FileMemoryStore.flush()` (`@future-agi/omega-memory@1.9.0`, `dist/stores/memory.js:477`) unconditionally calls `symlink()`, throwing `EPERM` on standard Windows without Developer Mode. Adding a fallback (e.g., `open(..., 'wx')` lockfile) would make durable memory work out-of-the-box on Windows.
  2. **`runAgent()` + `run.maxModelCalls` quirk:** Passing `run: { maxModelCalls: 1 }` to `runAgent()` (`@future-agi/omega-core@1.9.0`, `dist/framework.js:1267`) throws `Error: Unknown agent: <prompt>` due to swapped argument dispatch in `app.run(...)`.
- **Overall live multi-agent experience:** `USER INPUT REQUIRED` *(fill in honestly after running with active live quota)*
