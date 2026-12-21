'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { saveCheckpoint } = require('../utils/checkpoint');
const { logJSONL } = require('../utils/jsonl-logger');
const { loadTasks, saveTasks, isTaskCompleted, markTaskCompleted } = require('./task-state');
const { resolveMemoryBackend } = require('./night-shift-runner');
const { runSonarScout } = require('../agents/sonar-scout');
const { HANDOFF_STATUS, runFixOrchestrator } = require('../agents/fix-orchestrator');
const { runTirionFix } = require('../agents/tirion-worker');
const { runVerification } = require('./verification-runner');
const {
  STATES,
  NO_AUTO_RERUN_STATES,
  StateTransitionError,
  assertValidTransition,
  authorizeRetry,
  reconcileLogEvents
} = require('./state-machine');

const DEFAULT_RUNS_DIR = path.join(__dirname, '../../runs');
const DEFAULT_LOG_FILE = 'coordinator.jsonl';

let coordinatorActive = false;

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return '';
    throw err;
  }
}

function approveTaskCompletion({ taskStateFile, runsDir = DEFAULT_RUNS_DIR, logFileName = DEFAULT_LOG_FILE, issueKey, approvedBy, reason = 'Human review approved' }) {
  if (typeof issueKey !== 'string' || !issueKey.trim()) {
    throw new TypeError('issueKey must be a non-empty string.');
  }
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) {
    throw new StateTransitionError('approvedBy is required for human approval.', {
      code: 'HUMAN_APPROVAL_REQUIRED',
      toState: STATES.COMPLETED
    });
  }

  const state = loadTasks(taskStateFile);
  if (isTaskCompleted(issueKey, state)) {
    return { issueKey, alreadyCompleted: true, status: STATES.COMPLETED };
  }

  const existing = state.active && state.active[issueKey];
  if (!existing) {
    throw new StateTransitionError(`Task "${issueKey}" has no active record.`, {
      code: 'UNKNOWN_TASK',
      toState: STATES.COMPLETED
    });
  }

  assertValidTransition(existing.status, STATES.COMPLETED, {
    evidence: { humanApproved: true, approvedBy: approvedBy.trim() }
  });

  const approvedAt = new Date().toISOString();
  state.active[issueKey] = {
    ...existing,
    status: STATES.COMPLETED,
    humanApproval: {
      approved: true,
      approvedBy: approvedBy.trim(),
      reason: String(reason || '').trim(),
      approvedAt
    },
    updatedAt: approvedAt
  };
  markTaskCompleted(issueKey, state);
  saveTasks(state, taskStateFile);

  logJSONL(
    logFileName,
    {
      event: 'task.human_approved_completed',
      issueKey,
      approvedBy: approvedBy.trim(),
      reason: String(reason || '').trim()
    },
    runsDir
  );

  return { issueKey, alreadyCompleted: false, status: STATES.COMPLETED, approvedAt };
}

function authorizeTaskRetry({ taskStateFile, runsDir = DEFAULT_RUNS_DIR, logFileName = DEFAULT_LOG_FILE, issueKey, approvedBy, reason }) {
  const state = loadTasks(taskStateFile);
  const updated = authorizeRetry({ state, issueKey, approvedBy, reason });
  saveTasks(state, taskStateFile);
  logJSONL(
    logFileName,
    {
      event: 'task.retry_authorized',
      issueKey,
      approvedBy: approvedBy.trim(),
      reason: reason.trim()
    },
    runsDir
  );
  return updated;
}

async function runCoordinatorShift(options = {}) {
  const {
    sonarClient,
    sonarApiMode,
    branch = null,
    pullRequest = null,
    providers,
    model,
    memoryStore: providedMemoryStore,
    memoryBackend: requestedMemoryBackend,
    memoryFilePath,
    memoryOptions,
    workspaceDir,
    allowedRootDir = workspaceDir,
    tirionPath = 'tirion',
    tirionTimeoutSeconds,
    watchdogTimeoutMs,
    testCommand,
    testTimeoutMs,
    runsDir = DEFAULT_RUNS_DIR,
    taskStateFile = path.join(runsDir, 'task-state.json'),
    scoutCheckpointFile = path.join(runsDir, 'scout-checkpoint.json'),
    coordinatorCheckpointFile = path.join(runsDir, 'coordinator-checkpoint.json'),
    logFileName = DEFAULT_LOG_FILE,
    maxIssues = 1,
    parentEnv = process.env,
    spawnImpl,
    tirionSpawnImpl = spawnImpl,
    testSpawnImpl = spawnImpl,
    executeTirion = true,
    executeVerification = true,
    filters = {},
    runId = `shift_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    platform = process.platform
  } = options;

  if (coordinatorActive) {
    throw new StateTransitionError('Another coordinator shift is already active.', {
      code: 'CONCURRENT_SHIFT'
    });
  }

  coordinatorActive = true;
  try {
    if (!Number.isInteger(maxIssues) || maxIssues < 1) {
      throw new TypeError('maxIssues must be a positive integer.');
    }

    const { memoryStore, memoryBackend } = resolveMemoryBackend({
      memoryStore: providedMemoryStore,
      memoryBackend: requestedMemoryBackend,
      memoryFilePath: memoryFilePath || path.join(runsDir, 'omega-memory', 'memory.json'),
      memoryOptions
    });

    const emitLog = (event, payload = {}) => {
      logJSONL(logFileName, { runId, event, ...payload }, runsDir);
    };

    let state = loadTasks(taskStateFile);
    const existingLogText = readTextIfExists(path.join(runsDir, logFileName));
    const recovery = reconcileLogEvents(state, existingLogText);

    const startedAt = new Date().toISOString();
    emitLog('coordinator.started', {
      runId,
      startedAt,
      memoryBackend,
      completedCount: state.completed.length,
      activeCount: Object.keys(state.active).length,
      interruptedTasks: recovery.interruptedTasks,
      corruptLogLines: recovery.corruptLines
    });

    if (recovery.interruptedTasks.length > 0 || recovery.corruptLines > 0) {
      emitLog('coordinator.recovered', {
        interruptedTasks: recovery.interruptedTasks,
        corruptLogLines: recovery.corruptLines,
        note: 'Interrupted tasks will NOT be automatically rerun by Tirion.'
      });
    }

    // Step 1: Run Omega Sonar Scout directly (never overwrites existing in_progress/failed/verified active records).
    const { runOutput: scoutRunOutput, scoutReport } = await runSonarScout({
      sonarClient,
      taskState: state,
      providers,
      model,
      memory: memoryStore,
      sessionId: `${runId}:scout`,
      filters
    });

    saveCheckpoint(scoutCheckpointFile, {
      runId,
      memoryBackend,
      projectKey: scoutReport.projectKey,
      qualityGate: scoutReport.qualityGate,
      total: scoutReport.total,
      truncated: scoutReport.truncated,
      scoutTraceId: scoutRunOutput.traceId,
      prioritizedIssues: scoutReport.prioritizedIssues
    });

    emitLog('scout.completed', {
      projectKey: scoutReport.projectKey,
      traceId: scoutRunOutput.traceId,
      totalIssues: scoutReport.total,
      prioritizedCount: scoutReport.prioritizedIssues.length,
      truncated: scoutReport.truncated,
      qualityGateStatus: scoutReport.qualityGate ? scoutReport.qualityGate.status : null
    });

    await memoryStore.put({
      kind: 'episodic',
      scope: 'agent',
      agentId: 'sonar-scout',
      sessionId: runId,
      content: `Scouted ${scoutReport.prioritizedIssues.length} prioritized open issues for project ${scoutReport.projectKey || 'unknown'}.`,
      tags: ['stage7', 'sonar-scout', scoutReport.projectKey || 'unknown-project'],
      importance: 0.6,
      metadata: { runId, memoryBackend, total: scoutReport.total, truncated: scoutReport.truncated }
    });

    // Step 2: Process at most maxIssues sequentially (one issue per execution, single-flight).
    const candidateIssues = scoutReport.prioritizedIssues.slice(0, maxIssues);
    const outcomes = [];
    const skippedTasks = [];

    for (const issue of candidateIssues) {
      const issueKey = issue.key;
      state = loadTasks(taskStateFile);

      if (isTaskCompleted(issueKey, state)) {
        skippedTasks.push({ issueKey, reason: 'already_completed' });
        emitLog('coordinator.task_skipped', { issueKey, reason: 'already_completed' });
        continue;
      }

      let activeRecord = state.active[issueKey] || null;

      // Never overwrite or automatically rerun interrupted/attempted/failed/review tasks.
      if (
        activeRecord &&
        NO_AUTO_RERUN_STATES.has(activeRecord.status) &&
        activeRecord.status !== STATES.TIRION_SUCCEEDED &&
        activeRecord.status !== STATES.TESTS_PASSED
      ) {
        skippedTasks.push({ issueKey, reason: `blocked_state:${activeRecord.status}` });
        emitLog('coordinator.task_skipped', {
          issueKey,
          reason: 'no_auto_rerun',
          status: activeRecord.status
        });
        continue;
      }

      // Create validated Omega Fix Orchestrator handoff ONLY if not yet in active state.
      if (!activeRecord) {
        assertValidTransition(STATES.PENDING, STATES.HANDOFF_READY);
        const { runOutput: orchRunOutput, handoffPlan } = await runFixOrchestrator({
          issue,
          qualityGate: scoutReport.qualityGate,
          providers,
          model,
          memory: memoryStore,
          sessionId: `${runId}:orchestrator:${issueKey}`
        });

        activeRecord = {
          status: HANDOFF_STATUS,
          traceId: orchRunOutput.traceId,
          runId,
          severity: issue.severity,
          type: issue.type,
          component: issue.component,
          summary: handoffPlan.summary,
          proposedSteps: handoffPlan.proposedSteps,
          updatedAt: new Date().toISOString()
        };
        state.active[issueKey] = activeRecord;
        saveTasks(state, taskStateFile);
        emitLog('task.handoff_ready', {
          issueKey,
          traceId: orchRunOutput.traceId,
          severity: issue.severity,
          status: HANDOFF_STATUS
        });
      }

      let tirionResult = null;
      if (executeTirion && (activeRecord.status === STATES.HANDOFF_READY || activeRecord.status === STATES.PENDING)) {
        assertValidTransition(activeRecord.status, STATES.IN_PROGRESS);
        tirionResult = await runTirionFix({
          issue: {
            key: issueKey,
            type: activeRecord.type || issue.type,
            severity: activeRecord.severity || issue.severity,
            component: activeRecord.component || issue.component,
            message: activeRecord.summary || issue.message
          },
          proposedSteps: activeRecord.proposedSteps || [],
          workspaceDir,
          allowedRootDir,
          tirionPath,
          timeoutSeconds: tirionTimeoutSeconds,
          watchdogTimeoutMs,
          parentEnv,
          taskStateFile,
          runsDir,
          logFileName,
          spawnImpl: tirionSpawnImpl,
          platform
        });
      } else if (activeRecord.status === STATES.TIRION_SUCCEEDED || activeRecord.status === STATES.TESTS_PASSED) {
        tirionResult = {
          status: STATES.TIRION_SUCCEEDED,
          exitCode: activeRecord.exitCode !== undefined ? activeRecord.exitCode : 0,
          finishedAt: activeRecord.finishedAt
        };
      }

      let verificationResult = null;
      if (executeVerification && tirionResult && tirionResult.status === STATES.TIRION_SUCCEEDED) {
        verificationResult = await runVerification({
          issue: { key: issueKey },
          tirionResult,
          workspaceDir,
          allowedRootDir,
          sonarClient,
          sonarApiMode,
          branch,
          pullRequest,
          testCommand,
          testTimeoutMs,
          parentEnv,
          taskStateFile,
          runsDir,
          logFileName,
          spawnImpl: testSpawnImpl,
          platform
        });
      }

      const finalState = loadTasks(taskStateFile);
      const finalRecord = finalState.active[issueKey] || null;
      outcomes.push({
        issueKey,
        status: finalRecord ? finalRecord.status : null,
        tirionStatus: tirionResult ? tirionResult.status : null,
        verificationStatus: verificationResult ? verificationResult.status : null
      });

      emitLog('coordinator.task_finished', {
        issueKey,
        status: finalRecord ? finalRecord.status : null,
        tirionStatus: tirionResult ? tirionResult.status : null,
        verificationStatus: verificationResult ? verificationResult.status : null
      });
    }

    const finishedAt = new Date().toISOString();
    const finalState = loadTasks(taskStateFile);
    const summary = {
      runId,
      startedAt,
      finishedAt,
      memoryBackend,
      projectKey: scoutReport.projectKey,
      qualityGate: scoutReport.qualityGate,
      recovery: {
        interruptedTasks: recovery.interruptedTasks,
        corruptLogLines: recovery.corruptLines
      },
      outcomes,
      skippedTasks,
      completedCount: finalState.completed.length
    };

    saveCheckpoint(coordinatorCheckpointFile, summary);
    emitLog('coordinator.finished', {
      finishedAt,
      outcomesCount: outcomes.length,
      skippedCount: skippedTasks.length,
      completedCount: finalState.completed.length
    });

    return { ...summary, state: finalState, taskStateFile, coordinatorCheckpointFile };
  } finally {
    coordinatorActive = false;
  }
}

module.exports = {
  runCoordinatorShift,
  approveTaskCompletion,
  authorizeTaskRetry
};
