'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { loadTasks, saveTasks, isTaskCompleted } = require('./task-state');
const { logJSONL } = require('../utils/jsonl-logger');
const {
  classifyIssueResolution,
  evaluateAnalysisFreshness,
  isSameAnalysisSnapshot
} = require('../agents/sonarqube-client');
const {
  WORKER_STATES,
  DEFAULT_ENV_ALLOWLIST,
  validateWorkspace,
  buildAllowedEnv,
  redactText
} = require('../agents/tirion-worker');

const VERIFICATION_STATES = Object.freeze({
  TESTS_PASSED: WORKER_STATES.TESTS_PASSED,
  TESTS_FAILED: WORKER_STATES.TESTS_FAILED,
  SONAR_VERIFIED: WORKER_STATES.SONAR_VERIFIED,
  SONAR_VERIFICATION_FAILED: 'sonar_verification_failed',
  SONAR_VERIFICATION_INCONCLUSIVE: 'sonar_verification_inconclusive',
  QUALITY_GATE_FAILED: 'quality_gate_failed',
  AWAITING_HUMAN_REVIEW: WORKER_STATES.AWAITING_HUMAN_REVIEW
});

const LEGACY_ALL_STATUSES = 'OPEN,CONFIRMED,REOPENED,RESOLVED,CLOSED';
const MODERN_ALL_ISSUE_STATUSES = 'OPEN,CONFIRMED,FALSE_POSITIVE,ACCEPTED,FIXED';
const DEFAULT_TEST_TIMEOUT_MS = 120000;
const DEFAULT_KILL_GRACE_MS = 3000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTHORIZATION|COOKIE)/i;
const DEFAULT_EXCLUDE_DIRS = new Set(['node_modules', '.git']);
const DEFAULT_MAX_DIGEST_FILES = 1000;
const DEFAULT_MAX_DIGEST_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_DIGEST_TOTAL_BYTES = 50 * 1024 * 1024;

const DEFAULT_TEST_COMMAND = Object.freeze({
  command: process.execPath,
  args: Object.freeze(['--test'])
});

const activeVerifications = new Set();

class VerificationError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'VerificationError';
    this.code = options.code || 'VERIFICATION_ERROR';
    this.issueKey = options.issueKey || null;
    this.state = options.state || null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function resolveIssueCompatibilityQuery(apiMode) {
  if (apiMode === 'legacy') {
    return { statuses: LEGACY_ALL_STATUSES };
  }
  if (apiMode === 'modern') {
    return { issueStatuses: MODERN_ALL_ISSUE_STATUSES };
  }
  throw new VerificationError(
    `Invalid or missing sonarApiMode "${String(apiMode)}". Explicit "legacy" or "modern" is required.`,
    { code: 'INVALID_API_COMPATIBILITY' }
  );
}

function normalizeTestConfig(testCommand = DEFAULT_TEST_COMMAND) {
  if (!isPlainObject(testCommand)) {
    throw new VerificationError('testCommand must be a plain object { command, args }.', {
      code: 'INVALID_TEST_COMMAND'
    });
  }
  const { command, args = [] } = testCommand;
  if (typeof command !== 'string' || !command.trim() || CONTROL_CHAR_RE.test(command)) {
    throw new VerificationError('testCommand.command must be a non-empty string without control characters.', {
      code: 'INVALID_TEST_COMMAND'
    });
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || CONTROL_CHAR_RE.test(a))) {
    throw new VerificationError('testCommand.args must be an array of strings without control characters.', {
      code: 'INVALID_TEST_COMMAND'
    });
  }
  const normalized = { command: command.trim(), args: [...args] };
  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(normalized), 'utf8')
    .digest('hex');
  return { ...normalized, fingerprint };
}

function computeWorkspaceDigest(workspaceDir, options = {}) {
  const maxFiles = options.maxFiles !== undefined ? options.maxFiles : DEFAULT_MAX_DIGEST_FILES;
  const maxFileBytes = options.maxFileBytes !== undefined ? options.maxFileBytes : DEFAULT_MAX_DIGEST_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes !== undefined ? options.maxTotalBytes : DEFAULT_MAX_DIGEST_TOTAL_BYTES;
  const excludeDirs = options.excludeDirs ? new Set(options.excludeDirs) : DEFAULT_EXCLUDE_DIRS;

  let fileCount = 0;
  let totalBytes = 0;
  const files = [];

  const walk = (dirPath) => {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      return { ok: false, reason: 'unreadable_entry', errorCode: err && err.code ? err.code : 'UNKNOWN' };
    }

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch (err) {
        return { ok: false, reason: 'unreadable_entry', errorCode: err && err.code ? err.code : 'UNKNOWN' };
      }

      if (stat.isSymbolicLink()) {
        return { ok: false, reason: 'symlink_encountered', errorCode: null };
      }

      if (stat.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue;
        const nested = walk(fullPath);
        if (!nested.ok) return nested;
      } else if (stat.isFile()) {
        fileCount += 1;
        if (fileCount > maxFiles) {
          return { ok: false, reason: 'max_files_exceeded', errorCode: null };
        }
        if (stat.size > maxFileBytes) {
          return { ok: false, reason: 'max_file_bytes_exceeded', errorCode: null };
        }
        totalBytes += stat.size;
        if (totalBytes > maxTotalBytes) {
          return { ok: false, reason: 'max_total_bytes_exceeded', errorCode: null };
        }
        const relPath = path.relative(workspaceDir, fullPath).replace(/\\/g, '/');
        files.push({ relPath, fullPath, size: stat.size });
      }
    }
    return { ok: true };
  };

  const walked = walk(workspaceDir);
  if (!walked.ok) {
    return {
      digest: null,
      complete: false,
      reason: walked.reason,
      errorCode: walked.errorCode || null,
      fileCount,
      totalBytes
    };
  }

  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const hash = crypto.createHash('sha256');
  for (const file of files) {
    let data;
    try {
      data = fs.readFileSync(file.fullPath);
    } catch (err) {
      return {
        digest: null,
        complete: false,
        reason: 'unreadable_entry',
        errorCode: err && err.code ? err.code : 'UNKNOWN',
        fileCount,
        totalBytes
      };
    }
    hash.update(`${file.relPath}\0${data.length}\0`, 'utf8');
    hash.update(data);
    hash.update('\0', 'utf8');
  }

  return {
    digest: hash.digest('hex'),
    complete: true,
    reason: 'ok',
    errorCode: null,
    fileCount,
    totalBytes
  };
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
          // Ignore cleanup errors so timeout status is preserved.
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

async function runConfiguredTests({
  testConfig,
  workspaceDir,
  childEnv,
  timeoutMs,
  killGraceMs,
  maxOutputBytes,
  secrets,
  spawnImpl,
  platform
}) {
  const stdoutCollector = createBoundedCollector(maxOutputBytes);
  const stderrCollector = createBoundedCollector(maxOutputBytes);
  const startMs = Date.now();
  const startedAt = new Date(startMs).toISOString();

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
      child = spawnImpl(testConfig.command, testConfig.args, {
        cwd: workspaceDir,
        env: childEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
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
    }, timeoutMs);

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
  });

  const finishMs = Date.now();
  const finishedAt = new Date(finishMs).toISOString();
  const durationMs = Math.max(0, finishMs - startMs);

  const rawStdout = stdoutCollector.toResult();
  const rawStderr = stderrCollector.toResult();
  const stdout = redactText(rawStdout.text, secrets);
  const stderr = redactText(rawStderr.text, secrets);

  const passed =
    !outcome.spawnError &&
    !outcome.timedOut &&
    outcome.exitCode === 0 &&
    outcome.signal === null;

  const error = outcome.spawnError
    ? redactText(String(outcome.spawnError.message || outcome.spawnError), secrets)
    : outcome.timedOut
      ? `Test command timed out after ${timeoutMs}ms.`
      : !passed
        ? `Test command exited with code ${outcome.exitCode === null ? 'null' : outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ''}.`
        : null;

  return {
    passed,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    startedAt,
    finishedAt,
    durationMs,
    stdout,
    stderr,
    stdoutTruncated: rawStdout.truncated,
    stderrTruncated: rawStderr.truncated,
    stdoutTotalBytes: rawStdout.totalBytes,
    stderrTotalBytes: rawStderr.totalBytes,
    error
  };
}

function canReusePersistedTestResult(existingTestResult, currentDigest, testConfigFingerprint) {
  if (!isPlainObject(existingTestResult)) return false;
  return (
    existingTestResult.passed === true &&
    existingTestResult.workspaceDigestComplete === true &&
    typeof existingTestResult.workspaceDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(existingTestResult.workspaceDigest) &&
    existingTestResult.testConfigFingerprint === testConfigFingerprint &&
    currentDigest.complete === true &&
    currentDigest.digest === existingTestResult.workspaceDigest
  );
}

async function runVerification(options = {}) {
  const {
    issue,
    tirionResult,
    workspaceDir,
    allowedRootDir = workspaceDir,
    sonarClient,
    sonarApiMode,
    branch = null,
    pullRequest = null,
    testCommand = DEFAULT_TEST_COMMAND,
    testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    digestOptions = {},
    parentEnv = process.env,
    envAllowlist = DEFAULT_ENV_ALLOWLIST,
    secrets: explicitSecrets = [],
    taskStateFile = null,
    taskState: providedTaskState = null,
    runsDir = null,
    logFileName = 'verification.jsonl',
    allowRerun = false,
    spawnImpl = spawn,
    platform = process.platform
  } = options;

  if (!isPlainObject(issue) || typeof issue.key !== 'string' || !issue.key.trim()) {
    throw new VerificationError('issue must be an object with a non-empty string key.', {
      code: 'INVALID_ISSUE'
    });
  }
  const issueKey = issue.key.trim();

  if (activeVerifications.has(issueKey)) {
    throw new VerificationError(`Verification is already running for task "${issueKey}".`, {
      code: 'CONCURRENT_VERIFICATION',
      issueKey
    });
  }

  activeVerifications.add(issueKey);
  try {
    if (!isPlainObject(tirionResult) || tirionResult.status !== WORKER_STATES.TIRION_SUCCEEDED) {
      throw new VerificationError('Verification requires a successful Tirion result (tirion_succeeded).', {
        code: 'TIRION_NOT_SUCCEEDED',
        issueKey
      });
    }
    if (typeof tirionResult.finishedAt !== 'string' || !Number.isFinite(Date.parse(tirionResult.finishedAt))) {
      throw new VerificationError('Verification requires a valid ISO tirionResult.finishedAt timestamp.', {
        code: 'INVALID_TIRION_TIMESTAMP',
        issueKey
      });
    }

    if (
      !sonarClient ||
      typeof sonarClient.fetchProjectAnalyses !== 'function' ||
      typeof sonarClient.fetchQualityGateStatus !== 'function' ||
      typeof sonarClient.fetchAllIssues !== 'function' ||
      typeof sonarClient.getConfigSummary !== 'function'
    ) {
      throw new VerificationError('sonarClient is missing required read-only methods.', {
        code: 'INVALID_SONAR_CLIENT',
        issueKey
      });
    }

    if (!Number.isInteger(testTimeoutMs) || testTimeoutMs < 1) {
      throw new VerificationError('testTimeoutMs must be a positive integer.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1) {
      throw new VerificationError('maxOutputBytes must be a positive integer.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }
    if (typeof spawnImpl !== 'function') {
      throw new VerificationError('spawnImpl must be a function.', {
        code: 'INVALID_CONFIG',
        issueKey
      });
    }

    const compatQuery = resolveIssueCompatibilityQuery(sonarApiMode);
    const testConfig = normalizeTestConfig(testCommand);
    const validatedPaths = validateWorkspace(workspaceDir, allowedRootDir, platform);
    const secrets = collectSecrets(explicitSecrets, parentEnv);
    const childEnv = buildAllowedEnv(parentEnv, envAllowlist, platform);
    const expectedProjectKey = sonarClient.getConfigSummary().projectKey;

    const state = taskStateFile ? loadTasks(taskStateFile) : providedTaskState;
    if (state) {
      if (isTaskCompleted(issueKey, state)) {
        throw new VerificationError(`Task "${issueKey}" is already completed; refusing verification.`, {
          code: 'TASK_ALREADY_COMPLETED',
          issueKey
        });
      }
      const existing = isPlainObject(state.active) ? state.active[issueKey] : null;
      if (
        existing &&
        existing.status === VERIFICATION_STATES.AWAITING_HUMAN_REVIEW &&
        !allowRerun
      ) {
        throw new VerificationError(
          `Task "${issueKey}" is already awaiting_human_review; pass allowRerun=true to re-verify.`,
          {
            code: 'ALREADY_VERIFIED',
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

    const existingRecord = state && isPlainObject(state.active) && isPlainObject(state.active[issueKey])
      ? state.active[issueKey]
      : {};

    const persist = (patch) => {
      const updated = {
        ...existingRecord,
        ...(state && isPlainObject(state.active) && isPlainObject(state.active[issueKey])
          ? state.active[issueKey]
          : {}),
        ...patch,
        workspaceDir: validatedPaths.workspaceDir,
        verificationUpdatedAt: new Date().toISOString()
      };
      if (state) {
        if (!isPlainObject(state.active)) state.active = {};
        state.active[issueKey] = updated;
        if (taskStateFile) {
          saveTasks(state, taskStateFile);
        }
      }
      return updated;
    };

    // Step 1: Test execution (or reuse ONLY when workspace SHA-256 digest and test config match).
    const currentDigest = computeWorkspaceDigest(validatedPaths.workspaceDir, digestOptions);
    let testResult;
    let testsReused = false;

    if (canReusePersistedTestResult(existingRecord.testResult, currentDigest, testConfig.fingerprint)) {
      testResult = { ...existingRecord.testResult };
      testsReused = true;
      emitLog('verification.tests_reused', {
        workspaceDigest: currentDigest.digest,
        testConfigFingerprint: testConfig.fingerprint
      });
    } else {
      const runTest = await runConfiguredTests({
        testConfig,
        workspaceDir: validatedPaths.workspaceDir,
        childEnv,
        timeoutMs: testTimeoutMs,
        killGraceMs,
        maxOutputBytes,
        secrets,
        spawnImpl,
        platform
      });

      testResult = {
        passed: runTest.passed,
        exitCode: runTest.exitCode,
        signal: runTest.signal,
        timedOut: runTest.timedOut,
        startedAt: runTest.startedAt,
        finishedAt: runTest.finishedAt,
        durationMs: runTest.durationMs,
        stdoutTruncated: runTest.stdoutTruncated,
        stderrTruncated: runTest.stderrTruncated,
        stdoutTotalBytes: runTest.stdoutTotalBytes,
        stderrTotalBytes: runTest.stderrTotalBytes,
        stdout: runTest.stdout,
        stderr: runTest.stderr,
        error: runTest.error,
        workspaceDigest: currentDigest.digest,
        workspaceDigestComplete: currentDigest.complete,
        workspaceDigestReason: currentDigest.reason,
        testConfigFingerprint: testConfig.fingerprint
      };

      // Omit potentially large stdout/stderr from persisted task-state checkpoint (keep metadata & redacted error).
      const checkpointTestResult = {
        passed: testResult.passed,
        exitCode: testResult.exitCode,
        signal: testResult.signal,
        timedOut: testResult.timedOut,
        startedAt: testResult.startedAt,
        finishedAt: testResult.finishedAt,
        durationMs: testResult.durationMs,
        stdoutTruncated: testResult.stdoutTruncated,
        stderrTruncated: testResult.stderrTruncated,
        stdoutTotalBytes: testResult.stdoutTotalBytes,
        stderrTotalBytes: testResult.stderrTotalBytes,
        error: testResult.error,
        workspaceDigest: testResult.workspaceDigest,
        workspaceDigestComplete: testResult.workspaceDigestComplete,
        workspaceDigestReason: testResult.workspaceDigestReason,
        testConfigFingerprint: testResult.testConfigFingerprint
      };

      if (!testResult.passed) {
        persist({
          status: VERIFICATION_STATES.TESTS_FAILED,
          testResult: checkpointTestResult
        });
        emitLog('verification.tests_failed', {
          status: VERIFICATION_STATES.TESTS_FAILED,
          exitCode: testResult.exitCode,
          timedOut: testResult.timedOut,
          durationMs: testResult.durationMs,
          error: testResult.error
        });
        return {
          issueKey,
          status: VERIFICATION_STATES.TESTS_FAILED,
          testsReused,
          testResult,
          sonarResult: null
        };
      }

      persist({
        status: VERIFICATION_STATES.TESTS_PASSED,
        testResult: checkpointTestResult
      });
      emitLog('verification.tests_passed', {
        status: VERIFICATION_STATES.TESTS_PASSED,
        durationMs: testResult.durationMs,
        workspaceDigest: testResult.workspaceDigest,
        workspaceDigestComplete: testResult.workspaceDigestComplete
      });
    }

    const finalizeSonarOutcome = (status, sonarResult, logEvent) => {
      persist({ status, sonarResult });
      emitLog(logEvent, {
        status,
        reason: sonarResult.reason,
        analysisId: sonarResult.analysisId || null,
        qualityGateStatus: sonarResult.qualityGateStatus || null,
        errorCode: sonarResult.errorCode || null,
        error: sonarResult.error || null
      });
      return {
        issueKey,
        status,
        testsReused,
        testResult,
        sonarResult
      };
    };

    const checkedAt = new Date().toISOString();

    // Step 2: Authoritative SonarQube analysis freshness check.
    if (pullRequest !== null && pullRequest !== undefined && String(pullRequest).trim() !== '') {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        {
          checkedAt,
          reason: 'pull_request_freshness_unsupported',
          freshnessVerified: false,
          analysisId: null,
          analyzedAt: null,
          qualityGateStatus: null,
          issueFound: null,
          issueOutcome: null,
          errorCode: null,
          error: 'Pull request analysis history is not supported by /api/project_analyses/search.'
        },
        'verification.sonar_inconclusive'
      );
    }

    let preAnalyses;
    try {
      preAnalyses = await sonarClient.fetchProjectAnalyses({
        ...(branch ? { branch } : {}),
        page: 1,
        pageSize: 1
      });
    } catch (err) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_FAILED,
        {
          checkedAt,
          reason: 'analysis_fetch_error',
          freshnessVerified: false,
          analysisId: null,
          analyzedAt: null,
          qualityGateStatus: null,
          issueFound: null,
          issueOutcome: null,
          errorCode: err && err.code ? err.code : 'SONARQUBE_ERROR',
          httpStatus: err && err.status !== undefined ? err.status : null,
          retryAfterSeconds: err && err.retryAfterSeconds !== undefined ? err.retryAfterSeconds : null,
          error: redactText(String((err && err.message) || err), secrets)
        },
        'verification.sonar_failed'
      );
    }

    const freshness = evaluateAnalysisFreshness(preAnalyses, {
      tirionFinishedAt: tirionResult.finishedAt,
      expectedProjectKey,
      expectedBranch: branch || null
    });

    if (!freshness.fresh) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        {
          checkedAt,
          reason: freshness.reason,
          freshnessVerified: false,
          analysisId: freshness.analysisId || null,
          analyzedAt: freshness.analyzedAt || null,
          qualityGateStatus: null,
          issueFound: null,
          issueOutcome: null,
          errorCode: null,
          error: null
        },
        'verification.sonar_inconclusive'
      );
    }

    // Step 3: Fetch Quality Gate bound to the exact analysisId (never send projectKey simultaneously).
    let qg;
    try {
      qg = await sonarClient.fetchQualityGateStatus({ analysisId: freshness.analysisId });
    } catch (err) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_FAILED,
        {
          checkedAt,
          reason: 'quality_gate_fetch_error',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: null,
          issueFound: null,
          issueOutcome: null,
          errorCode: err && err.code ? err.code : 'SONARQUBE_ERROR',
          httpStatus: err && err.status !== undefined ? err.status : null,
          retryAfterSeconds: err && err.retryAfterSeconds !== undefined ? err.retryAfterSeconds : null,
          error: redactText(String((err && err.message) || err), secrets)
        },
        'verification.sonar_failed'
      );
    }

    if (!isPlainObject(qg) || qg.status !== 'OK') {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.QUALITY_GATE_FAILED,
        {
          checkedAt,
          reason: 'quality_gate_not_ok',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: isPlainObject(qg) && typeof qg.status === 'string' ? qg.status : null,
          issueFound: null,
          issueOutcome: null,
          errorCode: null,
          error: null
        },
        'verification.quality_gate_failed'
      );
    }

    // Step 4: Fetch complete issue set using explicit API compatibility mode (no restrictive type/severity filters).
    // NOTE: api/issues/search does not accept analysisId; pre/post bracketing detects superseding analyses
    // across the verification window but does NOT provide cryptographic snapshot isolation.
    let issuesResult;
    try {
      issuesResult = await sonarClient.fetchAllIssues({
        ...compatQuery,
        ...(branch ? { branch } : {})
      });
    } catch (err) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_FAILED,
        {
          checkedAt,
          reason: 'issues_fetch_error',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          issueFound: null,
          issueOutcome: null,
          errorCode: err && err.code ? err.code : 'SONARQUBE_ERROR',
          httpStatus: err && err.status !== undefined ? err.status : null,
          retryAfterSeconds: err && err.retryAfterSeconds !== undefined ? err.retryAfterSeconds : null,
          error: redactText(String((err && err.message) || err), secrets)
        },
        'verification.sonar_failed'
      );
    }

    if (
      !isPlainObject(issuesResult) ||
      !Array.isArray(issuesResult.issues) ||
      issuesResult.truncated === true ||
      issuesResult.incomplete === true ||
      issuesResult.issues.length < issuesResult.total
    ) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        {
          checkedAt,
          reason: 'results_incomplete_or_truncated',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          resultsTruncated: Boolean(issuesResult && issuesResult.truncated),
          resultsIncomplete: Boolean(issuesResult && issuesResult.incomplete),
          issueFound: null,
          issueOutcome: null,
          errorCode: null,
          error: null
        },
        'verification.sonar_inconclusive'
      );
    }

    const targetIssue = issuesResult.issues.find((entry) => entry && entry.key === issueKey);
    if (!targetIssue) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        {
          checkedAt,
          reason: 'issue_missing_from_results',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          issueFound: false,
          issueOutcome: 'inconclusive',
          errorCode: null,
          error: null
        },
        'verification.sonar_inconclusive'
      );
    }

    const resolutionVerdict = classifyIssueResolution(targetIssue);
    if (resolutionVerdict.outcome !== 'fixed') {
      const targetState =
        resolutionVerdict.outcome === 'inconclusive'
          ? VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE
          : VERIFICATION_STATES.SONAR_VERIFICATION_FAILED;
      const logEvent =
        resolutionVerdict.outcome === 'inconclusive'
          ? 'verification.sonar_inconclusive'
          : 'verification.sonar_failed';

      return finalizeSonarOutcome(
        targetState,
        {
          checkedAt,
          reason: resolutionVerdict.reason,
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          issueFound: true,
          issueStatus: targetIssue.status || null,
          issueResolution: targetIssue.resolution || null,
          issueOutcome: resolutionVerdict.outcome,
          errorCode: null,
          error: null
        },
        logEvent
      );
    }

    // Step 5: Post-check analysis history to detect a superseding analysis during verification.
    let postAnalyses;
    try {
      postAnalyses = await sonarClient.fetchProjectAnalyses({
        ...(branch ? { branch } : {}),
        page: 1,
        pageSize: 1
      });
    } catch (err) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_FAILED,
        {
          checkedAt,
          reason: 'post_analysis_fetch_error',
          freshnessVerified: true,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          issueFound: true,
          issueOutcome: 'fixed',
          errorCode: err && err.code ? err.code : 'SONARQUBE_ERROR',
          httpStatus: err && err.status !== undefined ? err.status : null,
          retryAfterSeconds: err && err.retryAfterSeconds !== undefined ? err.retryAfterSeconds : null,
          error: redactText(String((err && err.message) || err), secrets)
        },
        'verification.sonar_failed'
      );
    }

    if (!isSameAnalysisSnapshot(preAnalyses, postAnalyses)) {
      return finalizeSonarOutcome(
        VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        {
          checkedAt,
          reason: 'analysis_superseded',
          freshnessVerified: false,
          analysisId: freshness.analysisId,
          analyzedAt: freshness.analyzedAt,
          qualityGateStatus: qg.status,
          issueFound: true,
          issueOutcome: 'fixed',
          errorCode: null,
          error: null
        },
        'verification.sonar_inconclusive'
      );
    }

    // Step 6: All checks passed — transition sonar_verified -> awaiting_human_review.
    // NEVER call markTaskCompleted() in Stage 6.
    const sonarResult = {
      checkedAt,
      reason: 'verified_fixed_and_qg_ok',
      freshnessVerified: true,
      analysisId: freshness.analysisId,
      analyzedAt: freshness.analyzedAt,
      qualityGateStatus: qg.status,
      issueFound: true,
      issueStatus: targetIssue.status || null,
      issueResolution: targetIssue.resolution || null,
      issueOutcome: 'fixed',
      snapshotIsolationGuaranteed: false,
      errorCode: null,
      error: null
    };

    persist({
      status: VERIFICATION_STATES.SONAR_VERIFIED,
      sonarResult
    });
    emitLog('verification.sonar_verified', {
      status: VERIFICATION_STATES.SONAR_VERIFIED,
      analysisId: freshness.analysisId,
      qualityGateStatus: qg.status
    });

    persist({
      status: VERIFICATION_STATES.AWAITING_HUMAN_REVIEW,
      sonarResult
    });
    emitLog('verification.awaiting_human_review', {
      status: VERIFICATION_STATES.AWAITING_HUMAN_REVIEW,
      analysisId: freshness.analysisId,
      qualityGateStatus: qg.status
    });

    return {
      issueKey,
      status: VERIFICATION_STATES.AWAITING_HUMAN_REVIEW,
      testsReused,
      testResult,
      sonarResult
    };
  } finally {
    activeVerifications.delete(issueKey);
  }
}

module.exports = {
  VERIFICATION_STATES,
  DEFAULT_TEST_COMMAND,
  LEGACY_ALL_STATUSES,
  MODERN_ALL_ISSUE_STATUSES,
  VerificationError,
  resolveIssueCompatibilityQuery,
  normalizeTestConfig,
  computeWorkspaceDigest,
  runVerification
};
