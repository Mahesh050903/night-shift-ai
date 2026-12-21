'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { loadTasks, saveTasks, isTaskCompleted } = require('../workflow/task-state');
const { logJSONL } = require('../utils/jsonl-logger');
const { redactSecret } = require('./sonarqube-client');

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_KILL_GRACE_MS = 3000;
const DEFAULT_MAX_PROMPT_BYTES = 16 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const ALLOWED_RESULT_FORMATS = new Set(['result-json', 'jsonl', 'text']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTHORIZATION|COOKIE)/i;
const BEARER_PATTERN_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const AUTH_HEADER_PATTERN_RE = /Authorization\s*:\s*[^\r\n"']+/gi;

const DEFAULT_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'NUMBER_OF_PROCESSORS',
  'LANG',
  'LC_ALL',
  'TERM'
]);

const WORKER_STATES = Object.freeze({
  PENDING: 'pending',
  HANDOFF_READY: 'handoff_ready',
  IN_PROGRESS: 'in_progress',
  TIRION_SUCCEEDED: 'tirion_succeeded',
  TIRION_FAILED: 'tirion_failed',
  TESTS_PASSED: 'tests_passed',
  TESTS_FAILED: 'tests_failed',
  SONAR_VERIFIED: 'sonar_verified',
  AWAITING_HUMAN_REVIEW: 'awaiting_human_review',
  COMPLETED: 'completed'
});

const BLOCKED_RERUN_STATES = new Set([
  WORKER_STATES.IN_PROGRESS,
  WORKER_STATES.TIRION_SUCCEEDED,
  WORKER_STATES.TIRION_FAILED,
  WORKER_STATES.TESTS_PASSED,
  WORKER_STATES.TESTS_FAILED,
  WORKER_STATES.SONAR_VERIFIED,
  WORKER_STATES.AWAITING_HUMAN_REVIEW,
  WORKER_STATES.COMPLETED
]);

let singleFlightActive = false;

class TirionWorkerError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'TirionWorkerError';
    this.code = options.code || 'TIRION_WORKER_ERROR';
    this.issueKey = options.issueKey || null;
    this.state = options.state || null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeForComparison(filePath, platform = process.platform) {
  const normalized = path.resolve(filePath);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function collectSecrets(explicitSecrets = [], parentEnv = process.env) {
  const set = new Set();
  for (const s of explicitSecrets) {
    if (typeof s === 'string' && s.length >= 4) {
      set.add(s);
    }
  }
  if (parentEnv && typeof parentEnv === 'object') {
    for (const [key, value] of Object.entries(parentEnv)) {
      if (SENSITIVE_ENV_NAME_RE.test(key) && typeof value === 'string' && value.length >= 4) {
        set.add(value);
      }
    }
  }
  return Array.from(set);
}

function redactText(text, secrets = []) {
  if (typeof text !== 'string') return '';
  let result = text;
  for (const secret of secrets) {
    result = redactSecret(result, secret);
  }
  result = result.replace(AUTH_HEADER_PATTERN_RE, 'Authorization: [REDACTED]');
  result = result.replace(BEARER_PATTERN_RE, 'Bearer [REDACTED]');
  return result;
}

function buildAllowedEnv(parentEnv = process.env, allowlist = DEFAULT_ENV_ALLOWLIST, platform = process.platform) {
  const allowedKeys = new Map();
  for (const name of allowlist) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const trimmed = name.trim();
    if (SENSITIVE_ENV_NAME_RE.test(trimmed)) continue;
    const lookupKey = platform === 'win32' ? trimmed.toUpperCase() : trimmed;
    allowedKeys.set(lookupKey, trimmed);
  }

  const childEnv = Object.create(null);
  if (parentEnv && typeof parentEnv === 'object') {
    for (const [key, value] of Object.entries(parentEnv)) {
      if (typeof value !== 'string' || value.includes('\0')) continue;
      if (SENSITIVE_ENV_NAME_RE.test(key)) continue;
      const lookupKey = platform === 'win32' ? key.toUpperCase() : key;
      if (allowedKeys.has(lookupKey)) {
        childEnv[key] = value;
      }
    }
  }
  return childEnv;
}

function validateWorkspace(workspaceDir, allowedRootDir, platform = process.platform) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    throw new TirionWorkerError('workspaceDir must be a non-empty string.', {
      code: 'INVALID_WORKSPACE'
    });
  }
  if (typeof allowedRootDir !== 'string' || !allowedRootDir.trim()) {
    throw new TirionWorkerError('allowedRootDir must be a non-empty string.', {
      code: 'INVALID_WORKSPACE'
    });
  }

  let realRoot;
  let realWorkspace;
  try {
    realRoot = fs.realpathSync(path.resolve(allowedRootDir));
    realWorkspace = fs.realpathSync(path.resolve(workspaceDir));
  } catch (err) {
    throw new TirionWorkerError(
      `Workspace or allowed root path could not be resolved: ${err.code || err.message}`,
      { code: 'INVALID_WORKSPACE' }
    );
  }

  if (!fs.statSync(realRoot).isDirectory()) {
    throw new TirionWorkerError('allowedRootDir must be an existing directory.', {
      code: 'INVALID_WORKSPACE'
    });
  }
  if (!fs.statSync(realWorkspace).isDirectory()) {
    throw new TirionWorkerError('workspaceDir must be an existing directory.', {
      code: 'INVALID_WORKSPACE'
    });
  }

  const cmpRoot = normalizeForComparison(realRoot, platform);
  const cmpWorkspace = normalizeForComparison(realWorkspace, platform);
  const rootPrefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;

  if (cmpWorkspace !== cmpRoot && !cmpWorkspace.startsWith(rootPrefix)) {
    throw new TirionWorkerError(
      'workspaceDir escapes allowedRootDir after real-path resolution.',
      { code: 'WORKSPACE_ESCAPE' }
    );
  }

  return { workspaceDir: realWorkspace, allowedRootDir: realRoot };
}

function buildTirionArgs({ workspaceDir, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS, resultFormat = 'result-json' }) {
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) {
    throw new TirionWorkerError('timeoutSeconds must be a positive integer.', {
      code: 'INVALID_CONFIG'
    });
  }
  if (!ALLOWED_RESULT_FORMATS.has(resultFormat)) {
    throw new TirionWorkerError(`Unsupported resultFormat "${String(resultFormat)}".`, {
      code: 'INVALID_CONFIG'
    });
  }

  return [
    '--cd', workspaceDir,
    '--in-process',
    '--mode', 'build',
    '--access', 'workspace',
    '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask',
    '--no-subagents',
    '--no-memory-auto-save',
    '--timeout', String(timeoutSeconds),
    '--format', resultFormat,
    '--prompt', '-'
  ];
}

function assertNoSecretsInText(text, secrets, issueKey) {
  for (const secret of secrets) {
    if (text.includes(secret) || text.includes(encodeURIComponent(secret))) {
      throw new TirionWorkerError('Prompt contains a known secret value; refusing to invoke Tirion.', {
        code: 'SECRET_IN_PROMPT',
        issueKey
      });
    }
    const basicB64 = Buffer.from(`${secret}:`, 'utf8').toString('base64');
    const plainB64 = Buffer.from(secret, 'utf8').toString('base64');
    if ((basicB64 && text.includes(basicB64)) || (plainB64 && text.includes(plainB64))) {
      throw new TirionWorkerError('Prompt contains an encoded secret value; refusing to invoke Tirion.', {
        code: 'SECRET_IN_PROMPT',
        issueKey
      });
    }
  }
  if (/Authorization\s*:/i.test(text) || /Bearer\s+\S+/i.test(text)) {
    throw new TirionWorkerError('Prompt contains an Authorization or Bearer header pattern; refusing to invoke Tirion.', {
      code: 'SECRET_IN_PROMPT',
      issueKey
    });
  }
}

function buildIssuePrompt({
  issue,
  proposedSteps = [],
  workspaceDir,
  maxPromptBytes = DEFAULT_MAX_PROMPT_BYTES,
  secrets = []
}) {
  if (!isPlainObject(issue) || typeof issue.key !== 'string' || !issue.key.trim()) {
    throw new TirionWorkerError('issue must be an object with a non-empty string key.', {
      code: 'INVALID_ISSUE'
    });
  }

  const sanitizedSteps = Array.isArray(proposedSteps)
    ? proposedSteps.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [];

  const sanitizedIssue = {
    key: issue.key.trim(),
    type: typeof issue.type === 'string' ? issue.type : null,
    severity: typeof issue.severity === 'string' ? issue.severity : null,
    status: typeof issue.status === 'string' ? issue.status : null,
    component: typeof issue.component === 'string' ? issue.component : null,
    message: typeof issue.message === 'string' ? issue.message : null,
    line: issue.metadata && Number.isInteger(issue.metadata.line) ? issue.metadata.line : null,
    rule: issue.metadata && typeof issue.metadata.rule === 'string' ? issue.metadata.rule : null
  };

  const lines = [
    `Fix exactly one SonarQube issue: ${sanitizedIssue.key}`,
    `Approved workspace: ${workspaceDir}`,
    '',
    'Issue details (JSON):',
    JSON.stringify(sanitizedIssue, null, 2)
  ];

  if (sanitizedSteps.length > 0) {
    lines.push('', 'Planned steps:');
    for (const [idx, step] of sanitizedSteps.entries()) {
      lines.push(`${idx + 1}. ${step}`);
    }
  }

  lines.push(
    '',
    'Mandatory constraints:',
    '- Modify only files inside the approved workspace.',
    '- Fix only this single issue with the smallest safe change.',
    '- Do not commit, push, merge, create branches, or deploy.',
    '- Do not make external network requests.',
    '- Do not read, print, or store credentials, tokens, or .env files.',
    '- Summarize the change and any local verification performed.'
  );

  const prompt = lines.join('\n');
  assertNoSecretsInText(prompt, secrets, sanitizedIssue.key);

  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > maxPromptBytes) {
    throw new TirionWorkerError(
      `Prompt size (${bytes} bytes) exceeds maxPromptBytes (${maxPromptBytes}).`,
      { code: 'PROMPT_TOO_LARGE', issueKey: sanitizedIssue.key }
    );
  }

  return prompt;
}

function createBoundedCollector(maxBytes) {
  const chunks = [];
  let keptBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (keptBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - keptBytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        keptBytes += remaining;
        truncated = true;
      } else {
        chunks.push(buf);
        keptBytes += buf.length;
      }
    },
    toResult() {
      return {
        text: Buffer.concat(chunks).toString('utf8'),
        totalBytes,
        truncated
      };
    }
  };
}

function killProcessTree({ child, spawnImpl, platform }) {
  if (!child) return;
  try {
    child.kill('SIGTERM');
  } catch (_) {
    // Ignore kill errors if process already exited.
  }

  if (platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      const killer = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true
      });
      if (killer && typeof killer.on === 'function') {
        killer.on('error', () => {
          // Ignore cleanup errors so original timeout error is preserved.
        });
      }
      if (killer && typeof killer.unref === 'function') {
        killer.unref();
      }
    } catch (_) {
      // Ignore cleanup errors if taskkill is unavailable.
    }
  }
}

async function runTirionFix(options = {}) {
  const {
    issue,
    proposedSteps = [],
    workspaceDir,
    allowedRootDir = workspaceDir,
    tirionPath = 'tirion',
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    watchdogTimeoutMs,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxPromptBytes = DEFAULT_MAX_PROMPT_BYTES,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    resultFormat = 'result-json',
    parentEnv = process.env,
    envAllowlist = DEFAULT_ENV_ALLOWLIST,
    secrets: explicitSecrets = [],
    taskStateFile = null,
    taskState: providedTaskState = null,
    runsDir = null,
    logFileName = 'tirion-worker.jsonl',
    spawnImpl = spawn,
    platform = process.platform
  } = options;

  if (singleFlightActive) {
    throw new TirionWorkerError('Another Tirion worker execution is already active.', {
      code: 'CONCURRENT_RUN',
      issueKey: isPlainObject(issue) && typeof issue.key === 'string' ? issue.key : null
    });
  }

  singleFlightActive = true;
  try {
    if (!isPlainObject(issue) || typeof issue.key !== 'string' || !issue.key.trim()) {
      throw new TirionWorkerError('issue must be an object with a non-empty string key.', {
        code: 'INVALID_ISSUE'
      });
    }
    const issueKey = issue.key.trim();

    if (typeof tirionPath !== 'string' || !tirionPath.trim() || CONTROL_CHAR_RE.test(tirionPath)) {
      throw new TirionWorkerError('tirionPath must be a non-empty string without control characters.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }
    if (!Number.isInteger(maxPromptBytes) || maxPromptBytes < 1) {
      throw new TirionWorkerError('maxPromptBytes must be a positive integer.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1) {
      throw new TirionWorkerError('maxOutputBytes must be a positive integer.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }
    if (typeof spawnImpl !== 'function') {
      throw new TirionWorkerError('spawnImpl must be a function.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }

    const validatedPaths = validateWorkspace(workspaceDir, allowedRootDir, platform);
    const args = buildTirionArgs({
      workspaceDir: validatedPaths.workspaceDir,
      timeoutSeconds,
      resultFormat
    });

    const secrets = collectSecrets(explicitSecrets, parentEnv);
    const prompt = buildIssuePrompt({
      issue,
      proposedSteps: proposedSteps.length > 0 ? proposedSteps : issue.proposedSteps,
      workspaceDir: validatedPaths.workspaceDir,
      maxPromptBytes,
      secrets
    });
    const childEnv = buildAllowedEnv(parentEnv, envAllowlist, platform);

    const state = taskStateFile ? loadTasks(taskStateFile) : providedTaskState;
    if (state) {
      if (isTaskCompleted(issueKey, state)) {
        throw new TirionWorkerError(`Task "${issueKey}" is already completed; refusing to rerun Tirion.`, {
          code: 'TASK_ALREADY_COMPLETED',
          issueKey,
          state: WORKER_STATES.COMPLETED
        });
      }
      const existing = isPlainObject(state.active) ? state.active[issueKey] : null;
      if (existing && typeof existing.status === 'string' && BLOCKED_RERUN_STATES.has(existing.status)) {
        throw new TirionWorkerError(
          `Task "${issueKey}" is in state "${existing.status}"; refusing to automatically rerun Tirion.`,
          {
            code: 'TASK_ALREADY_ATTEMPTED',
            issueKey,
            state: existing.status
          }
        );
      }
    }

    const emitLog = (event, payload = {}) => {
      if (!runsDir) return;
      logJSONL(logFileName, { event, issueKey, ...payload }, runsDir);
    };

    const persistState = (record) => {
      if (!state) return;
      if (!isPlainObject(state.active)) state.active = {};
      state.active[issueKey] = record;
      if (taskStateFile) {
        saveTasks(state, taskStateFile);
      }
    };

    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();

    const existingRecord = state && isPlainObject(state.active) && isPlainObject(state.active[issueKey])
      ? state.active[issueKey]
      : {};

    persistState({
      ...existingRecord,
      status: WORKER_STATES.IN_PROGRESS,
      workspaceDir: validatedPaths.workspaceDir,
      startedAt,
      updatedAt: startedAt
    });

    emitLog('tirion.started', {
      status: WORKER_STATES.IN_PROGRESS,
      workspaceDir: validatedPaths.workspaceDir,
      timeoutSeconds,
      resultFormat
    });

    const stdoutCollector = createBoundedCollector(maxOutputBytes);
    const stderrCollector = createBoundedCollector(maxOutputBytes);
    const effectiveWatchdogMs =
      Number.isInteger(watchdogTimeoutMs) && watchdogTimeoutMs > 0
        ? watchdogTimeoutMs
        : timeoutSeconds * 1000 + killGraceMs;

    const outcome = await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let spawnError = null;
      let watchdogTimer = null;
      let forceKillTimer = null;

      const finish = (exitCode, signal) => {
        if (settled) return;
        settled = true;
        if (watchdogTimer) clearTimeout(watchdogTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve({ exitCode, signal, timedOut, spawnError });
      };

      let child;
      try {
        child = spawnImpl(tirionPath, args, {
          cwd: validatedPaths.workspaceDir,
          env: childEnv,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        spawnError = err;
        finish(null, null);
        return;
      }

      watchdogTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree({ child, spawnImpl, platform });
        if (platform !== 'win32') {
          forceKillTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch (_) {
              // Ignore if already exited.
            }
          }, killGraceMs);
        }
      }, effectiveWatchdogMs);

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => stdoutCollector.push(chunk));
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => stderrCollector.push(chunk));
      }

      child.once('error', (err) => {
        spawnError = err;
        finish(null, null);
      });

      child.once('close', (code, signal) => {
        finish(typeof code === 'number' ? code : null, signal || null);
      });

      if (child.stdin) {
        if (typeof child.stdin.on === 'function') {
          child.stdin.on('error', () => {
            // Child may exit before consuming stdin; close event captures exit status.
          });
        }
        try {
          child.stdin.end(prompt, 'utf8');
        } catch (err) {
          spawnError = spawnError || err;
        }
      }
    });

    const finishMs = Date.now();
    const finishedAt = new Date(finishMs).toISOString();
    const durationMs = Math.max(0, finishMs - startMs);

    const rawStdout = stdoutCollector.toResult();
    const rawStderr = stderrCollector.toResult();
    const stdout = redactText(rawStdout.text, secrets);
    const stderr = redactText(rawStderr.text, secrets);

    const succeeded =
      !outcome.spawnError &&
      !outcome.timedOut &&
      outcome.exitCode === 0 &&
      outcome.signal === null;

    const status = succeeded ? WORKER_STATES.TIRION_SUCCEEDED : WORKER_STATES.TIRION_FAILED;
    const retryable = !outcome.timedOut && !outcome.spawnError && outcome.exitCode === 75;
    const errorMessage = outcome.spawnError
      ? redactText(String(outcome.spawnError.message || outcome.spawnError), secrets)
      : outcome.timedOut
        ? `Tirion worker timed out after ${effectiveWatchdogMs}ms.`
        : !succeeded
          ? `Tirion exited with code ${outcome.exitCode === null ? 'null' : outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ''}.`
          : null;

    // Stage 5 NEVER marks a task completed. Verification occurs in a later stage.
    persistState({
      ...existingRecord,
      status,
      workspaceDir: validatedPaths.workspaceDir,
      startedAt,
      finishedAt,
      durationMs,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      retryable,
      stdoutTruncated: rawStdout.truncated,
      stderrTruncated: rawStderr.truncated,
      stdoutTotalBytes: rawStdout.totalBytes,
      stderrTotalBytes: rawStderr.totalBytes,
      error: errorMessage,
      updatedAt: finishedAt
    });

    emitLog(succeeded ? 'tirion.succeeded' : 'tirion.failed', {
      status,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      retryable,
      durationMs,
      stdoutTruncated: rawStdout.truncated,
      stderrTruncated: rawStderr.truncated,
      error: errorMessage
    });

    return {
      issueKey,
      status,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      retryable,
      startedAt,
      finishedAt,
      durationMs,
      stdout,
      stderr,
      stdoutTruncated: rawStdout.truncated,
      stderrTruncated: rawStderr.truncated,
      stdoutTotalBytes: rawStdout.totalBytes,
      stderrTotalBytes: rawStderr.totalBytes,
      workspaceDir: validatedPaths.workspaceDir,
      args,
      error: errorMessage
    };
  } finally {
    singleFlightActive = false;
  }
}

module.exports = {
  WORKER_STATES,
  BLOCKED_RERUN_STATES,
  DEFAULT_ENV_ALLOWLIST,
  TirionWorkerError,
  buildAllowedEnv,
  validateWorkspace,
  buildTirionArgs,
  buildIssuePrompt,
  redactText,
  runTirionFix
};
