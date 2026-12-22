'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { saveCheckpoint, readCheckpoint } = require('../utils/checkpoint');
const { logJSONL } = require('../utils/jsonl-logger');
const { loadTasks, saveTasks, isTaskCompleted, markTaskCompleted } = require('./task-state');
const { resolveMemoryBackend } = require('./night-shift-runner');
const { runSonarScout } = require('../agents/sonar-scout');
const { runTirionFix, redactText } = require('../agents/tirion-worker');
const { writeMorningReport } = require('../reports/morning-report');

const DEFAULT_DURATION_MS = 6 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 60 * 1000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_BACKOFF_MS = 15 * 1000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60 * 1000;
const DEFAULT_CHECKPOINT_FILE = 'six-hour-checkpoint.json';
const DEFAULT_TASK_STATE_FILE = 'task-state.json';
const DEFAULT_LOG_FILE = 'six-hour-shift.jsonl';
const DEFAULT_LOCK_FILE = '.nightshift-six-hour.lock';
const DEFAULT_TIRION_TIMEOUT_SECONDS = 90;

const RESERVED_ISSUE_KEYS = Object.freeze([
  'AaKXmYuJWTaYTaJU8F4t',
  'AaKXmYvoWTaYTaJU8F4u'
]);

const PROTECTED_RELATIVE_PATHS = Object.freeze([
  'src/agents/sonar-scout.js',
  'src/agents/sonarqube-client.js'
]);

const FATAL_AUTH_CODES = new Set([
  'AUTH_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'INVALID_API_KEY',
  'SONAR_AUTH_FAILED',
  'MISSING_GEMINI_API_KEY',
  'MISSING_OMEGA_CREDENTIALS'
]);

const FATAL_BILLING_CODES = new Set([
  'BILLING_ERROR',
  'INSUFFICIENT_QUOTA',
  'QUOTA_EXCEEDED',
  'PAYMENT_REQUIRED'
]);

const FATAL_RATE_LIMIT_CODES = new Set([
  'RATE_LIMITED',
  'RATE_LIMIT',
  'RESOURCE_EXHAUSTED',
  'TOO_MANY_REQUESTS'
]);

const FATAL_SAFETY_CODES = new Set([
  'RESERVED_TARGETS_PROTECTED',
  'SECRET_IN_PROMPT',
  'WORKSPACE_ESCAPE',
  'DUPLICATE_RUN',
  'INVALID_CONFIG'
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectSecrets(env = process.env) {
  const out = [];
  if (!isPlainObject(env)) return out;
  for (const [key, value] of Object.entries(env)) {
    if (/(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTHORIZATION|COOKIE)/i.test(key)) {
      if (typeof value === 'string' && value.length >= 4) {
        out.push(value);
      }
    }
  }
  return out;
}

function sanitizeError(err, env = process.env) {
  const raw = err && typeof err.message === 'string' ? err.message : String(err);
  return redactText(raw, collectSecrets(env));
}

function classifyShiftError(err) {
  const status = err && Number.isInteger(err.status) ? err.status : null;
  const code = err && typeof err.code === 'string' ? err.code.toUpperCase() : '';
  const msg = err && typeof err.message === 'string' ? err.message : String(err || '');

  if (status === 401 || status === 403 || FATAL_AUTH_CODES.has(code) || /\b(401|403|unauthenticated|unauthorized|invalid api key)\b/i.test(msg)) {
    return { fatal: true, category: 'auth', stopReason: 'fatal_auth_error', code: code || `HTTP_${status || 'AUTH'}` };
  }
  if (status === 402 || FATAL_BILLING_CODES.has(code) || /\b(402|billing_error|insufficient quota|quota exceeded|payment required)\b/i.test(msg)) {
    return { fatal: true, category: 'billing', stopReason: 'fatal_billing_error', code: code || `HTTP_${status || 'BILLING'}` };
  }
  if (status === 429 || FATAL_RATE_LIMIT_CODES.has(code) || /\b(429|rate[_ -]?limit|resource[_ -]?exhausted|too many requests)\b/i.test(msg)) {
    return { fatal: true, category: 'rate_limit', stopReason: 'fatal_rate_limit', code: code || `HTTP_${status || 'RATE_LIMIT'}` };
  }
  if ((err && err.fatal === true) || FATAL_SAFETY_CODES.has(code)) {
    return { fatal: true, category: 'safety', stopReason: 'fatal_error', code: code || 'FATAL_ERROR' };
  }
  return { fatal: false, category: 'transient', stopReason: null, code: code || 'TRANSIENT_ERROR' };
}

function isProtectedPath(component) {
  if (typeof component !== 'string' || !component.trim()) return false;
  const normalized = component.replace(/\\/g, '/').toLowerCase();
  return PROTECTED_RELATIVE_PATHS.some((p) => normalized.endsWith(p.toLowerCase()));
}

function partitionSonarIssues(issues, reservedKeys = RESERVED_ISSUE_KEYS) {
  const reservedSet = new Set(reservedKeys);
  const eligible = [];
  const reserved = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue.key !== 'string') continue;
    if (reservedSet.has(issue.key) || isProtectedPath(issue.component)) {
      reserved.push(issue);
    } else {
      eligible.push(issue);
    }
  }
  return { eligible, reserved };
}

function computeBackoffMs(attempt, baseBackoffMs, maxBackoffMs) {
  const exp = Math.max(0, attempt - 1);
  return Math.min(maxBackoffMs, Math.max(0, baseBackoffMs) * (2 ** exp));
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0h 0m 0s';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || (signal && signal.aborted)) {
    return Promise.resolve({ aborted: Boolean(signal && signal.aborted) });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (aborted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve({ aborted });
    };
    const onAbort = () => finish(true);
    const timer = setTimeout(() => finish(false), ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function acquireOwnedLock(runsDir, lockFileName = DEFAULT_LOCK_FILE, runId = 'unknown') {
  fs.mkdirSync(runsDir, { recursive: true });
  const lockPath = path.join(runsDir, lockFileName);
  const payload = JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }, null, 2);

  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* ignore close error */ }
    }
    if (err && err.code === 'EEXIST') {
      let detail = 'another process';
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (existing && existing.pid) {
          detail = `PID ${existing.pid} (runId=${existing.runId || 'unknown'}, started=${existing.startedAt || 'unknown'})`;
        }
      } catch (_) { /* ignore unreadable lock */ }
      const lockErr = new Error(`Refusing concurrent six-hour shift: lock "${lockPath}" is held by ${detail}.`);
      lockErr.code = 'DUPLICATE_RUN';
      lockErr.fatal = true;
      throw lockErr;
    }
    throw err;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (existing && existing.pid !== process.pid) {
        return;
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  };

  return { lockPath, release };
}

function buildDefaultIsolatedTaskSpec(cycleIndex) {
  const token = `NIGHTSHIFT_ISOLATED_CYCLE_${cycleIndex}_OK`;
  return {
    taskId: `isolated-probe-cycle-${cycleIndex}`,
    issue: {
      key: `ISOLATED-PROBE-C${cycleIndex}`,
      type: 'MAINTENANCE_PROBE',
      severity: 'INFO',
      status: 'ISOLATED',
      component: 'isolated-temp-workspace/probe.txt',
      message: `Create probe.txt containing exactly "${token}" and nothing else. This is an isolated sandbox health check, not a SonarCloud issue fix.`
    },
    proposedSteps: [
      `Write exactly "${token}" to probe.txt inside this disposable temp workspace.`,
      'Do not modify anything outside this temp workspace.'
    ],
    expectedFile: 'probe.txt',
    expectedContent: token
  };
}

async function runIsolatedTirionProbe({
  taskSpec,
  tirionPath,
  timeoutSeconds,
  parentEnv,
  runsDir,
  logFileName,
  spawnImpl,
  platform,
  tmpRootDir = os.tmpdir(),
  tirionRunner = runTirionFix
}) {
  const tmpDir = fs.mkdtempSync(path.join(tmpRootDir, 'nightshift-isolated-'));
  try {
    const result = await tirionRunner({
      issue: taskSpec.issue,
      proposedSteps: taskSpec.proposedSteps,
      workspaceDir: tmpDir,
      allowedRootDir: tmpDir,
      tirionPath,
      timeoutSeconds,
      parentEnv,
      runsDir,
      logFileName,
      spawnImpl,
      platform
    });

    const probeFilePath = path.join(tmpDir, taskSpec.expectedFile);
    const fileExists = fs.existsSync(probeFilePath);
    const fileContent = fileExists ? fs.readFileSync(probeFilePath, 'utf8').trim() : '';
    const verified =
      result.status === 'tirion_succeeded' &&
      result.exitCode === 0 &&
      fileExists &&
      fileContent === taskSpec.expectedContent;

    return {
      ok: verified,
      origin: 'isolated_maintenance_probe',
      fixesSonarIssue: false,
      taskId: taskSpec.taskId,
      tirionStatus: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      probeFileExists: fileExists,
      probeContentMatched: fileContent === taskSpec.expectedContent,
      error: verified ? null : (result.error || 'Isolated probe file verification failed.')
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function validateShiftOptions(options) {
  const durationMs = options.durationMs !== undefined ? options.durationMs : DEFAULT_DURATION_MS;
  const intervalMs = options.intervalMs !== undefined ? options.intervalMs : DEFAULT_INTERVAL_MS;
  const heartbeatMs = options.heartbeatMs !== undefined ? options.heartbeatMs : DEFAULT_HEARTBEAT_MS;
  const maxRetries = options.maxRetries !== undefined ? options.maxRetries : DEFAULT_MAX_RETRIES;
  const baseBackoffMs = options.baseBackoffMs !== undefined ? options.baseBackoffMs : DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs !== undefined ? options.maxBackoffMs : DEFAULT_MAX_BACKOFF_MS;
  const maxCycles = options.maxCycles !== undefined ? options.maxCycles : null;

  if (!Number.isInteger(durationMs) || durationMs < 1) {
    throw new TypeError('durationMs must be a positive integer.');
  }
  if (!Number.isInteger(intervalMs) || intervalMs < 0) {
    throw new TypeError('intervalMs must be a non-negative integer.');
  }
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < 10) {
    throw new TypeError('heartbeatMs must be an integer >= 10.');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('maxRetries must be a non-negative integer.');
  }
  if (!Number.isInteger(baseBackoffMs) || baseBackoffMs < 0) {
    throw new TypeError('baseBackoffMs must be a non-negative integer.');
  }
  if (!Number.isInteger(maxBackoffMs) || maxBackoffMs < 0) {
    throw new TypeError('maxBackoffMs must be a non-negative integer.');
  }
  if (maxCycles !== null && (!Number.isInteger(maxCycles) || maxCycles < 1)) {
    throw new TypeError('maxCycles must be a positive integer when specified.');
  }

  return { durationMs, intervalMs, heartbeatMs, maxRetries, baseBackoffMs, maxBackoffMs, maxCycles };
}

function buildCheckpointSnapshot(ctx, status, extra = {}) {
  const nowMs = ctx.nowFn();
  const sessionElapsedMs = Math.max(0, nowMs - ctx.sessionStartMs);
  const cumulativeElapsedMs = ctx.priorElapsedMs + sessionElapsedMs;
  return {
    schemaVersion: 1,
    status,
    runId: ctx.runId,
    sessionStartedAt: ctx.sessionStartedAt,
    originalStartedAt: ctx.originalStartedAt,
    updatedAt: new Date(nowMs).toISOString(),
    targetDurationMs: ctx.cfg.durationMs,
    sessionElapsedMs,
    cumulativeElapsedMs,
    remainingMs: Math.max(0, ctx.cfg.durationMs - cumulativeElapsedMs),
    reachedTargetDuration: cumulativeElapsedMs >= ctx.cfg.durationMs,
    cyclesCompleted: ctx.cyclesCompleted,
    lastCompletedCycleIndex: ctx.lastCompletedCycleIndex,
    lastCycleIndex: ctx.lastCompletedCycleIndex,
    activeCycleIndex: ctx.activeCycleIndex,
    projectKey: ctx.projectKey,
    lastTotalIssues: ctx.lastTotalIssues,
    lastScoutTraceId: ctx.lastScoutTraceId,
    lastQualityGateStatus: ctx.lastQualityGateStatus,
    lastError: ctx.lastError,
    stopReason: ctx.stopReason,
    reservedIssuesExcluded: RESERVED_ISSUE_KEYS,
    isolatedProbesRun: ctx.isolatedProbesRun,
    isolatedProbesSucceeded: ctx.isolatedProbesSucceeded,
    eligibleSonarIssuesSeen: ctx.eligibleSonarIssuesSeen,
    ...extra
  };
}

async function runSixHourShift(options = {}) {
  const cfg = validateShiftOptions(options);
  const {
    sonarClient,
    providers,
    model,
    memoryStore: providedMemoryStore,
    memoryBackend: requestedMemoryBackend,
    memoryFilePath,
    memoryOptions,
    branch = null,
    runsDir = path.join(__dirname, '../../runs'),
    checkpointFile = path.join(runsDir, DEFAULT_CHECKPOINT_FILE),
    taskStateFile = path.join(runsDir, DEFAULT_TASK_STATE_FILE),
    logFileName = DEFAULT_LOG_FILE,
    lockFileName = DEFAULT_LOCK_FILE,
    tirionPath = 'tirion',
    tirionTimeoutSeconds = DEFAULT_TIRION_TIMEOUT_SECONDS,
    parentEnv = process.env,
    allowIsolatedTirionProbe = false,
    isolatedTaskFactory = buildDefaultIsolatedTaskSpec,
    taskQueue = null,
    runScoutFn = runSonarScout,
    isolatedProbeRunner = runIsolatedTirionProbe,
    spawnImpl,
    platform = process.platform,
    tmpRootDir = os.tmpdir(),
    writeReport = false,
    reportFn = writeMorningReport,
    sleepFn = sleepAbortable,
    nowFn = () => Date.now(),
    signal: externalSignal = null,
    registerSignalHandlers = true,
    reservedIssueKeys = RESERVED_ISSUE_KEYS,
    runId = `shift6h_${nowFn()}_${crypto.randomBytes(4).toString('hex')}`
  } = options;

  const abortController = new AbortController();
  const onExternalAbort = () => abortController.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortController.abort();
    } else if (typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const lock = acquireOwnedLock(runsDir, lockFileName, runId);
  const onExitCleanup = () => {
    try { lock.release(); } catch (_) { /* best effort on process exit */ }
  };
  let shutdownSignal = null;
  const makeSignalHandler = (sig) => () => {
    shutdownSignal = sig;
    abortController.abort();
  };
  const onSigInt = makeSignalHandler('SIGINT');
  const onSigTerm = makeSignalHandler('SIGTERM');

  process.on('exit', onExitCleanup);
  if (registerSignalHandlers) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  const emitLog = (event, payload = {}) => {
    logJSONL(logFileName, { runId, event, ...payload }, runsDir);
  };

  let heartbeatTimer = null;

  try {
    const { memoryStore, memoryBackend } = resolveMemoryBackend({
      memoryStore: providedMemoryStore,
      memoryBackend: requestedMemoryBackend,
      memoryFilePath: memoryFilePath || path.join(runsDir, 'omega-memory', 'memory.json'),
      memoryOptions
    });

    const previousCheckpoint = readCheckpoint(checkpointFile);
    const isResume = isPlainObject(previousCheckpoint) && previousCheckpoint.status !== 'completed_target_duration';
    const taskState = loadTasks(taskStateFile);

    const sessionStartMs = nowFn();
    const ctx = {
      runId,
      cfg,
      nowFn,
      sessionStartMs,
      sessionStartedAt: new Date(sessionStartMs).toISOString(),
      originalStartedAt: isResume && typeof previousCheckpoint.originalStartedAt === 'string'
        ? previousCheckpoint.originalStartedAt
        : new Date(sessionStartMs).toISOString(),
      priorElapsedMs: isResume && Number.isFinite(previousCheckpoint.cumulativeElapsedMs)
        ? Math.max(0, previousCheckpoint.cumulativeElapsedMs)
        : 0,
      cyclesCompleted: isResume && Number.isInteger(previousCheckpoint.cyclesCompleted)
        ? previousCheckpoint.cyclesCompleted
        : 0,
      lastCompletedCycleIndex: isResume
        ? (Number.isInteger(previousCheckpoint.lastCompletedCycleIndex)
          ? previousCheckpoint.lastCompletedCycleIndex
          : (Number.isInteger(previousCheckpoint.cyclesCompleted) ? previousCheckpoint.cyclesCompleted : 0))
        : 0,
      activeCycleIndex: null,
      projectKey: isResume && typeof previousCheckpoint.projectKey === 'string'
        ? previousCheckpoint.projectKey
        : (() => {
          if (!sonarClient || typeof sonarClient.getConfigSummary !== 'function') return null;
          const summary = sonarClient.getConfigSummary();
          return summary && typeof summary === 'object' && typeof summary.projectKey === 'string'
            ? summary.projectKey
            : null;
        })(),
      lastTotalIssues: isResume && Number.isInteger(previousCheckpoint.lastTotalIssues)
        ? previousCheckpoint.lastTotalIssues
        : null,
      lastScoutTraceId: isResume ? (previousCheckpoint.lastScoutTraceId || null) : null,
      lastQualityGateStatus: isResume ? (previousCheckpoint.lastQualityGateStatus || null) : null,
      lastError: null,
      stopReason: null,
      isolatedProbesRun: isResume && Number.isInteger(previousCheckpoint.isolatedProbesRun)
        ? previousCheckpoint.isolatedProbesRun
        : 0,
      isolatedProbesSucceeded: isResume && Number.isInteger(previousCheckpoint.isolatedProbesSucceeded)
        ? previousCheckpoint.isolatedProbesSucceeded
        : 0,
      eligibleSonarIssuesSeen: isResume && Number.isInteger(previousCheckpoint.eligibleSonarIssuesSeen)
        ? previousCheckpoint.eligibleSonarIssuesSeen
        : 0
    };

    const saveCurrentCheckpoint = (status, extra) => {
      const snap = buildCheckpointSnapshot(ctx, status, extra);
      saveCheckpoint(checkpointFile, snap);
      return snap;
    };

    emitLog('shift.started', {
      runId,
      resumed: isResume,
      originalStartedAt: ctx.originalStartedAt,
      sessionStartedAt: ctx.sessionStartedAt,
      targetDurationMs: cfg.durationMs,
      intervalMs: cfg.intervalMs,
      heartbeatMs: cfg.heartbeatMs,
      maxRetries: cfg.maxRetries,
      memoryBackend,
      allowIsolatedTirionProbe,
      completedTasksCount: taskState.completed.length
    });

    if (isResume) {
      emitLog('shift.recovered', {
        previousRunId: previousCheckpoint.runId || null,
        previousStatus: previousCheckpoint.status || null,
        previousCyclesCompleted: ctx.cyclesCompleted,
        previousLastCompletedCycleIndex: ctx.lastCompletedCycleIndex,
        interruptedCycleIndex: Number.isInteger(previousCheckpoint.activeCycleIndex)
          ? previousCheckpoint.activeCycleIndex
          : null,
        priorElapsedMs: ctx.priorElapsedMs,
        completedTasksCount: taskState.completed.length
      });
    }

    saveCurrentCheckpoint('running');

    heartbeatTimer = setInterval(() => {
      try {
        const snap = saveCurrentCheckpoint('running');
        emitLog('shift.heartbeat', {
          cycle: ctx.activeCycleIndex !== null ? ctx.activeCycleIndex : ctx.lastCompletedCycleIndex,
          activeCycleIndex: ctx.activeCycleIndex,
          lastCompletedCycleIndex: ctx.lastCompletedCycleIndex,
          cyclesCompleted: ctx.cyclesCompleted,
          sessionElapsedMs: snap.sessionElapsedMs,
          cumulativeElapsedMs: snap.cumulativeElapsedMs,
          remainingMs: snap.remainingMs,
          status: 'running'
        });
      } catch (_) {
        // Heartbeat write errors must not crash active cycle teardown unexpectedly.
      }
    }, cfg.heartbeatMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    let sessionCyclesExecuted = 0;

    while (!abortController.signal.aborted) {
      const currentElapsed = ctx.priorElapsedMs + Math.max(0, nowFn() - ctx.sessionStartMs);
      if (currentElapsed >= cfg.durationMs) {
        ctx.stopReason = 'target_duration_reached';
        break;
      }
      if (cfg.maxCycles !== null && sessionCyclesExecuted >= cfg.maxCycles) {
        ctx.stopReason = 'max_cycles_reached';
        break;
      }

      const cycleIndex = ctx.lastCompletedCycleIndex + 1;
      const cycleId = `${runId}:cycle:${cycleIndex}`;
      ctx.activeCycleIndex = cycleIndex;

      emitLog('shift.cycle_started', { cycleIndex, cycleId });

      let cycleSucceeded = false;
      let cycleFatal = false;

      for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt += 1) {
        if (abortController.signal.aborted) break;

        try {
          const freshState = loadTasks(taskStateFile);
          const filters = branch ? { branch } : {};
          const { runOutput: scoutRunOutput, scoutReport } = await runScoutFn({
            sonarClient,
            taskState: freshState,
            providers,
            model,
            memory: memoryStore,
            sessionId: `${cycleId}:scout`,
            filters,
            signal: abortController.signal
          });

          const traceId = scoutRunOutput && scoutRunOutput.traceId ? scoutRunOutput.traceId : null;
          const qgStatus = scoutReport && scoutReport.qualityGate ? scoutReport.qualityGate.status : null;
          const allIssues = scoutReport && Array.isArray(scoutReport.prioritizedIssues)
            ? scoutReport.prioritizedIssues
            : [];
          const { eligible, reserved } = partitionSonarIssues(allIssues, reservedIssueKeys);

          if (scoutReport && typeof scoutReport.projectKey === 'string') {
            ctx.projectKey = scoutReport.projectKey;
          }
          if (scoutReport && Number.isInteger(scoutReport.total)) {
            ctx.lastTotalIssues = scoutReport.total;
          }
          ctx.lastScoutTraceId = traceId;
          ctx.lastQualityGateStatus = qgStatus;
          ctx.eligibleSonarIssuesSeen += eligible.length;

          emitLog('shift.scout_completed', {
            cycleIndex,
            cycleId,
            attempt,
            traceId,
            origin: 'real_sonarcloud_omega',
            qualityGateStatus: qgStatus,
            totalIssues: scoutReport ? scoutReport.total : allIssues.length,
            reservedExcludedCount: reserved.length,
            eligibleCount: eligible.length
          });

          if (eligible.length === 0) {
            emitLog('shift.no_eligible_sonar_issues', {
              cycleIndex,
              cycleId,
              reservedExcludedCount: reserved.length,
              note: 'Only reserved or zero open SonarCloud issues present; no repository edits performed.'
            });
          } else {
            emitLog('shift.eligible_issues_observed', {
              cycleIndex,
              cycleId,
              eligibleIssueKeys: eligible.map((i) => i.key),
              note: 'Autonomous repository edits remain gated on explicit target-workspace authorization.'
            });
          }

          if (allowIsolatedTirionProbe && !abortController.signal.aborted) {
            const taskSpec = Array.isArray(taskQueue)
              ? taskQueue[cycleIndex - 1] || null
              : isolatedTaskFactory(cycleIndex);

            if (taskSpec) {
              const latestState = loadTasks(taskStateFile);
              if (isTaskCompleted(taskSpec.taskId, latestState)) {
                emitLog('shift.task_skipped_duplicate', {
                  cycleIndex,
                  cycleId,
                  taskId: taskSpec.taskId,
                  reason: 'already_completed'
                });
              } else {
                latestState.active[taskSpec.taskId] = {
                  status: 'in_progress',
                  origin: 'isolated_maintenance_probe',
                  fixesSonarIssue: false,
                  cycleIndex,
                  cycleId,
                  startedAt: new Date(nowFn()).toISOString()
                };
                saveTasks(latestState, taskStateFile);

                emitLog('shift.isolated_tirion_started', {
                  cycleIndex,
                  cycleId,
                  taskId: taskSpec.taskId,
                  origin: 'isolated_maintenance_probe',
                  fixesSonarIssue: false
                });

                const probeResult = await isolatedProbeRunner({
                  taskSpec,
                  tirionPath,
                  timeoutSeconds: tirionTimeoutSeconds,
                  parentEnv,
                  runsDir,
                  logFileName,
                  spawnImpl,
                  platform,
                  tmpRootDir
                });

                ctx.isolatedProbesRun += 1;
                const postState = loadTasks(taskStateFile);
                if (probeResult.ok) {
                  ctx.isolatedProbesSucceeded += 1;
                  postState.active[taskSpec.taskId] = {
                    ...postState.active[taskSpec.taskId],
                    status: 'isolated_probe_succeeded',
                    origin: 'isolated_maintenance_probe',
                    fixesSonarIssue: false,
                    exitCode: probeResult.exitCode,
                    durationMs: probeResult.durationMs,
                    finishedAt: new Date(nowFn()).toISOString()
                  };
                  markTaskCompleted(taskSpec.taskId, postState);
                  saveTasks(postState, taskStateFile);
                  emitLog('shift.isolated_tirion_succeeded', {
                    cycleIndex,
                    cycleId,
                    taskId: taskSpec.taskId,
                    origin: 'isolated_maintenance_probe',
                    fixesSonarIssue: false,
                    exitCode: probeResult.exitCode,
                    durationMs: probeResult.durationMs
                  });
                } else {
                  postState.active[taskSpec.taskId] = {
                    ...postState.active[taskSpec.taskId],
                    status: 'isolated_probe_failed',
                    origin: 'isolated_maintenance_probe',
                    fixesSonarIssue: false,
                    exitCode: probeResult.exitCode,
                    durationMs: probeResult.durationMs,
                    error: probeResult.error,
                    finishedAt: new Date(nowFn()).toISOString()
                  };
                  saveTasks(postState, taskStateFile);
                  emitLog('shift.isolated_tirion_failed', {
                    cycleIndex,
                    cycleId,
                    taskId: taskSpec.taskId,
                    origin: 'isolated_maintenance_probe',
                    fixesSonarIssue: false,
                    exitCode: probeResult.exitCode,
                    durationMs: probeResult.durationMs,
                    error: probeResult.error
                  });
                }
              }
            }
          }

          cycleSucceeded = true;
          ctx.lastError = null;
          break;
        } catch (err) {
          const classified = classifyShiftError(err);
          const message = sanitizeError(err, parentEnv);
          ctx.lastError = { category: classified.category, code: classified.code, message, at: new Date(nowFn()).toISOString() };

          if (classified.fatal) {
            cycleFatal = true;
            ctx.stopReason = classified.stopReason;
            emitLog('shift.fatal_stop', {
              cycleIndex,
              cycleId,
              attempt,
              category: classified.category,
              errorCode: classified.code,
              message
            });
            saveCurrentCheckpoint('stopped_fatal');
            break;
          }

          if (attempt <= cfg.maxRetries && !abortController.signal.aborted) {
            const delayMs = computeBackoffMs(attempt, cfg.baseBackoffMs, cfg.maxBackoffMs);
            emitLog('shift.cycle_retry_scheduled', {
              cycleIndex,
              cycleId,
              attempt,
              maxRetries: cfg.maxRetries,
              backoffMs: delayMs,
              errorCode: classified.code,
              message
            });
            await sleepFn(delayMs, abortController.signal);
          } else {
            ctx.stopReason = 'max_retries_exceeded';
            emitLog('shift.fatal_stop', {
              cycleIndex,
              cycleId,
              attempt,
              category: 'retries_exhausted',
              errorCode: classified.code,
              message
            });
            saveCurrentCheckpoint('stopped_retries_exhausted');
          }
        }
      }

      if (cycleFatal || (!cycleSucceeded && !abortController.signal.aborted)) {
        ctx.activeCycleIndex = null;
        break;
      }

      if (cycleSucceeded) {
        ctx.cyclesCompleted += 1;
        ctx.lastCompletedCycleIndex = cycleIndex;
        ctx.activeCycleIndex = null;
        sessionCyclesExecuted += 1;
        saveCurrentCheckpoint('running');
        emitLog('shift.cycle_finished', {
          cycleIndex,
          cycleId,
          cyclesCompleted: ctx.cyclesCompleted,
          lastCompletedCycleIndex: ctx.lastCompletedCycleIndex,
          sessionCyclesExecuted
        });
      } else {
        ctx.activeCycleIndex = null;
      }

      if (abortController.signal.aborted) break;

      const afterElapsed = ctx.priorElapsedMs + Math.max(0, nowFn() - ctx.sessionStartMs);
      if (afterElapsed >= cfg.durationMs) {
        ctx.stopReason = 'target_duration_reached';
        break;
      }
      if (cfg.maxCycles !== null && sessionCyclesExecuted >= cfg.maxCycles) {
        ctx.stopReason = 'max_cycles_reached';
        break;
      }

      const sleepMs = Math.min(cfg.intervalMs, Math.max(0, cfg.durationMs - afterElapsed));
      if (sleepMs > 0) {
        await sleepFn(sleepMs, abortController.signal);
      }
    }

    if (abortController.signal.aborted && !ctx.stopReason) {
      ctx.stopReason = shutdownSignal ? `signal_${shutdownSignal.toLowerCase()}` : 'aborted';
      emitLog('shift.shutdown_requested', {
        signal: shutdownSignal || 'abort_signal',
        stopReason: ctx.stopReason
      });
    }

    const finalStatus = ctx.stopReason === 'target_duration_reached'
      ? 'completed_target_duration'
      : ctx.stopReason && ctx.stopReason.startsWith('fatal')
        ? 'stopped_fatal'
        : ctx.stopReason === 'max_retries_exceeded'
          ? 'stopped_retries_exhausted'
          : 'interrupted';

    const finalSnapshot = saveCurrentCheckpoint(finalStatus, { activeCycleIndex: null });
    let reportPath = null;
    if (writeReport) {
      const report = reportFn({
        runsDir,
        checkpointFile,
        logFiles: [logFileName, 'coordinator.jsonl', 'tirion-worker.jsonl']
      });
      reportPath = report.targetPath;
    }

    emitLog('shift.finished', {
      status: finalStatus,
      stopReason: ctx.stopReason,
      originalStartedAt: finalSnapshot.originalStartedAt,
      sessionStartedAt: finalSnapshot.sessionStartedAt,
      finishedAt: finalSnapshot.updatedAt,
      sessionElapsedMs: finalSnapshot.sessionElapsedMs,
      cumulativeElapsedMs: finalSnapshot.cumulativeElapsedMs,
      elapsedFormatted: formatDurationMs(finalSnapshot.cumulativeElapsedMs),
      targetDurationMs: cfg.durationMs,
      reachedTargetDuration: finalSnapshot.reachedTargetDuration,
      cyclesCompleted: finalSnapshot.cyclesCompleted,
      isolatedProbesRun: finalSnapshot.isolatedProbesRun,
      isolatedProbesSucceeded: finalSnapshot.isolatedProbesSucceeded,
      reportPath
    });

    return {
      ok: finalStatus === 'completed_target_duration' || finalStatus === 'interrupted' || ctx.stopReason === 'max_cycles_reached',
      status: finalStatus,
      stopReason: ctx.stopReason,
      runId,
      resumed: isResume,
      checkpointFile,
      taskStateFile,
      logFile: path.join(runsDir, logFileName),
      reportPath,
      snapshot: finalSnapshot
    };
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (registerSignalHandlers) {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    }
    process.removeListener('exit', onExitCleanup);
    lock.release();
  }
}

module.exports = {
  DEFAULT_DURATION_MS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_CHECKPOINT_FILE,
  DEFAULT_LOG_FILE,
  DEFAULT_LOCK_FILE,
  RESERVED_ISSUE_KEYS,
  PROTECTED_RELATIVE_PATHS,
  classifyShiftError,
  partitionSonarIssues,
  computeBackoffMs,
  formatDurationMs,
  acquireOwnedLock,
  buildDefaultIsolatedTaskSpec,
  runIsolatedTirionProbe,
  validateShiftOptions,
  runSixHourShift
};
