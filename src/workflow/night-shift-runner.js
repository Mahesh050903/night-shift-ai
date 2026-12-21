'use strict';

const crypto = require('crypto');
const path = require('path');
const { FileMemoryStore, InMemoryMemoryStore } = require('@future-agi/omega-memory');
const { saveCheckpoint } = require('../utils/checkpoint');
const { logJSONL } = require('../utils/jsonl-logger');
const { loadTasks, saveTasks, isTaskCompleted } = require('./task-state');
const { runSonarScout } = require('../agents/sonar-scout');
const { HANDOFF_STATUS, runFixOrchestrator } = require('../agents/fix-orchestrator');

const DEFAULT_RUNS_DIR = path.join(__dirname, '../../runs');
const DEFAULT_MAX_ISSUES = 10;
const DEFAULT_MEMORY_BACKEND = 'memory';

function createEncryptedMemoryStore(memoryFilePath) {
  // Default encryption (AES-256-GCM) MUST remain enabled. Do not pass encryption: false.
  return new FileMemoryStore(memoryFilePath);
}

function createInMemoryStore(options) {
  return options !== undefined ? new InMemoryMemoryStore(options) : new InMemoryMemoryStore();
}

function inferStoreBackendLabel(store, explicitLabel) {
  if (typeof explicitLabel === 'string' && explicitLabel.trim()) {
    return explicitLabel.trim();
  }
  if (store && typeof store.describe === 'function') {
    const desc = store.describe();
    if (desc && desc.capabilities && typeof desc.capabilities.backend === 'string') {
      return desc.capabilities.backend;
    }
  }
  return 'custom';
}

function resolveMemoryBackend(options = {}) {
  const {
    memoryStore: providedMemoryStore,
    memoryBackend,
    memoryFilePath,
    memoryOptions
  } = options;

  if (providedMemoryStore !== undefined) {
    if (
      !providedMemoryStore ||
      typeof providedMemoryStore.put !== 'function' ||
      typeof providedMemoryStore.list !== 'function'
    ) {
      throw new TypeError('memoryStore must implement put() and list().');
    }
    const label = inferStoreBackendLabel(providedMemoryStore, memoryBackend);
    return {
      memoryStore: providedMemoryStore,
      memoryBackend: label,
      memoryFilePath: label === 'file' ? memoryFilePath || null : null
    };
  }

  const selected = memoryBackend !== undefined ? memoryBackend : DEFAULT_MEMORY_BACKEND;

  if (selected === 'memory') {
    return {
      memoryStore: createInMemoryStore(memoryOptions),
      memoryBackend: 'memory',
      memoryFilePath: null
    };
  }

  if (selected === 'file') {
    if (typeof memoryFilePath !== 'string' || !memoryFilePath.trim()) {
      throw new TypeError('memoryFilePath must be a non-empty string when memoryBackend is "file".');
    }
    // Explicit opt-in only: FileMemoryStore uses symlink locking (fails with EPERM on unprivileged Windows).
    return {
      memoryStore: createEncryptedMemoryStore(memoryFilePath),
      memoryBackend: 'file',
      memoryFilePath
    };
  }

  throw new TypeError(`Unsupported memoryBackend "${String(selected)}". Expected "memory" or "file".`);
}

function defaultRetryDecision() {
  return false;
}

async function runNightShift(options = {}) {
  const {
    sonarClient,
    providers,
    model,
    runsDir = DEFAULT_RUNS_DIR,
    taskStateFile = path.join(runsDir, 'task-state.json'),
    scoutCheckpointFile = path.join(runsDir, 'scout-checkpoint.json'),
    memoryFilePath = path.join(runsDir, 'omega-memory', 'memory.json'),
    logFileName = 'night-shift.jsonl',
    filters = {},
    maxIssues = DEFAULT_MAX_ISSUES,
    shouldRetryExistingHandoff = defaultRetryDecision,
    runId = `run_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    signal
  } = options;

  if (!Number.isInteger(maxIssues) || maxIssues < 1) {
    throw new TypeError('maxIssues must be a positive integer.');
  }
  if (typeof shouldRetryExistingHandoff !== 'function') {
    throw new TypeError('shouldRetryExistingHandoff must be a function.');
  }

  // Supplementary Omega memory; Stage 2 checkpoint/task-state files remain authoritative.
  const resolvedMemory = resolveMemoryBackend({
    memoryStore: options.memoryStore,
    memoryBackend: options.memoryBackend,
    memoryFilePath,
    memoryOptions: options.memoryOptions
  });
  const { memoryStore, memoryBackend } = resolvedMemory;

  const emitLog = (event, payload = {}) => {
    logJSONL(logFileName, { runId, event, ...payload }, runsDir);
  };

  const state = loadTasks(taskStateFile);
  emitLog('run.started', {
    stage: 4,
    memoryBackend,
    completedCount: state.completed.length,
    existingActiveCount: Object.keys(state.active).length
  });

  const { runOutput: scoutRunOutput, scoutReport } = await runSonarScout({
    sonarClient,
    taskState: state,
    providers,
    model,
    memory: memoryStore,
    sessionId: `${runId}:scout`,
    filters,
    signal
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

  // Record supplementary summary in selected Omega memory store (no secrets).
  await memoryStore.put({
    kind: 'episodic',
    scope: 'agent',
    agentId: 'sonar-scout',
    sessionId: runId,
    content: `Scouted ${scoutReport.prioritizedIssues.length} prioritized open issues for project ${scoutReport.projectKey || 'unknown'}.`,
    tags: ['stage4', 'sonar-scout', scoutReport.projectKey || 'unknown-project'],
    importance: 0.6,
    metadata: {
      runId,
      memoryBackend,
      total: scoutReport.total,
      truncated: scoutReport.truncated
    }
  });

  const selectedIssues = scoutReport.prioritizedIssues.slice(0, maxIssues);
  const handoffsCreated = [];
  const skippedCompleted = [];
  const skippedExistingHandoff = [];

  for (const issue of selectedIssues) {
    if (isTaskCompleted(issue.key, state)) {
      skippedCompleted.push(issue.key);
      emitLog('task.skipped_completed', { issueKey: issue.key });
      continue;
    }

    const existingActive = state.active[issue.key];
    if (existingActive && existingActive.status === HANDOFF_STATUS) {
      const retry = await shouldRetryExistingHandoff(issue, existingActive);
      if (!retry) {
        skippedExistingHandoff.push(issue.key);
        emitLog('task.skipped_existing_handoff', {
          issueKey: issue.key,
          existingStatus: existingActive.status,
          existingTraceId: existingActive.traceId || null
        });
        continue;
      }
    }

    const { runOutput: orchRunOutput, handoffPlan } = await runFixOrchestrator({
      issue,
      qualityGate: scoutReport.qualityGate,
      providers,
      model,
      memory: memoryStore,
      sessionId: `${runId}:orchestrator:${issue.key}`,
      signal
    });

    const record = {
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

    // Stage 4 NEVER calls markTaskCompleted; only records handoff_ready under state.active.
    state.active[issue.key] = record;
    saveTasks(state, taskStateFile);

    handoffsCreated.push({ issueKey: issue.key, ...record });
    emitLog('task.handoff_ready', {
      issueKey: issue.key,
      traceId: orchRunOutput.traceId,
      severity: issue.severity,
      status: HANDOFF_STATUS
    });

    await memoryStore.put({
      kind: 'episodic',
      scope: 'agent',
      agentId: 'fix-orchestrator',
      sessionId: runId,
      content: `Prepared handoff_ready plan for issue ${issue.key}: ${handoffPlan.summary}`,
      tags: ['stage4', 'fix-orchestrator', HANDOFF_STATUS, issue.key],
      importance: 0.7,
      metadata: {
        runId,
        memoryBackend,
        issueKey: issue.key,
        status: HANDOFF_STATUS,
        traceId: orchRunOutput.traceId
      }
    });
  }

  emitLog('run.finished', {
    projectKey: scoutReport.projectKey,
    memoryBackend,
    handoffsCreatedCount: handoffsCreated.length,
    skippedCompletedCount: skippedCompleted.length,
    skippedExistingHandoffCount: skippedExistingHandoff.length,
    completedCount: state.completed.length
  });

  return {
    runId,
    memoryBackend,
    memoryFilePath: resolvedMemory.memoryFilePath,
    projectKey: scoutReport.projectKey,
    qualityGate: scoutReport.qualityGate,
    handoffsCreated,
    skippedCompleted,
    skippedExistingHandoff,
    completedCount: state.completed.length,
    state,
    taskStateFile,
    scoutCheckpointFile
  };
}

module.exports = {
  DEFAULT_MEMORY_BACKEND,
  createEncryptedMemoryStore,
  createInMemoryStore,
  resolveMemoryBackend,
  runNightShift
};
