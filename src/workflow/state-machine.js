'use strict';

const STATES = Object.freeze({
  PENDING: 'pending',
  HANDOFF_READY: 'handoff_ready',
  IN_PROGRESS: 'in_progress',
  TIRION_SUCCEEDED: 'tirion_succeeded',
  TIRION_FAILED: 'tirion_failed',
  TESTS_PASSED: 'tests_passed',
  TESTS_FAILED: 'tests_failed',
  SONAR_VERIFIED: 'sonar_verified',
  SONAR_VERIFICATION_FAILED: 'sonar_verification_failed',
  SONAR_VERIFICATION_INCONCLUSIVE: 'sonar_verification_inconclusive',
  QUALITY_GATE_FAILED: 'quality_gate_failed',
  AWAITING_HUMAN_REVIEW: 'awaiting_human_review',
  COMPLETED: 'completed'
});

const ALLOWED_TRANSITIONS = Object.freeze({
  [STATES.PENDING]: Object.freeze([STATES.HANDOFF_READY]),
  [STATES.HANDOFF_READY]: Object.freeze([STATES.IN_PROGRESS]),
  [STATES.IN_PROGRESS]: Object.freeze([STATES.TIRION_SUCCEEDED, STATES.TIRION_FAILED]),
  [STATES.TIRION_SUCCEEDED]: Object.freeze([STATES.TESTS_PASSED, STATES.TESTS_FAILED]),
  [STATES.TIRION_FAILED]: Object.freeze([]),
  [STATES.TESTS_PASSED]: Object.freeze([
    STATES.SONAR_VERIFIED,
    STATES.SONAR_VERIFICATION_FAILED,
    STATES.SONAR_VERIFICATION_INCONCLUSIVE,
    STATES.QUALITY_GATE_FAILED
  ]),
  [STATES.TESTS_FAILED]: Object.freeze([]),
  [STATES.SONAR_VERIFIED]: Object.freeze([STATES.AWAITING_HUMAN_REVIEW]),
  [STATES.SONAR_VERIFICATION_FAILED]: Object.freeze([]),
  [STATES.SONAR_VERIFICATION_INCONCLUSIVE]: Object.freeze([]),
  [STATES.QUALITY_GATE_FAILED]: Object.freeze([]),
  [STATES.AWAITING_HUMAN_REVIEW]: Object.freeze([STATES.COMPLETED]),
  [STATES.COMPLETED]: Object.freeze([])
});

const NO_AUTO_RERUN_STATES = new Set([
  STATES.IN_PROGRESS,
  STATES.TIRION_SUCCEEDED,
  STATES.TIRION_FAILED,
  STATES.TESTS_PASSED,
  STATES.TESTS_FAILED,
  STATES.SONAR_VERIFIED,
  STATES.SONAR_VERIFICATION_FAILED,
  STATES.SONAR_VERIFICATION_INCONCLUSIVE,
  STATES.QUALITY_GATE_FAILED,
  STATES.AWAITING_HUMAN_REVIEW,
  STATES.COMPLETED
]);

const EXPLICIT_RETRY_FROM_STATES = new Set([
  STATES.TIRION_FAILED,
  STATES.TESTS_FAILED,
  STATES.SONAR_VERIFICATION_FAILED,
  STATES.SONAR_VERIFICATION_INCONCLUSIVE,
  STATES.QUALITY_GATE_FAILED,
  STATES.IN_PROGRESS
]);

class StateTransitionError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'StateTransitionError';
    this.code = options.code || 'INVALID_TRANSITION';
    this.fromState = options.fromState || null;
    this.toState = options.toState || null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateEvidenceForTransition(toState, evidence) {
  if (toState === STATES.COMPLETED) {
    if (
      !isPlainObject(evidence) ||
      evidence.humanApproved !== true ||
      typeof evidence.approvedBy !== 'string' ||
      !evidence.approvedBy.trim()
    ) {
      throw new StateTransitionError(
        'Transition to "completed" requires explicit human approval ({ humanApproved: true, approvedBy }).',
        { code: 'HUMAN_APPROVAL_REQUIRED', toState }
      );
    }
    return;
  }

  if (toState === STATES.TIRION_SUCCEEDED) {
    if (!isPlainObject(evidence) || evidence.exitCode !== 0 || evidence.timedOut === true) {
      throw new StateTransitionError(
        'Transition to "tirion_succeeded" requires evidence { exitCode: 0, timedOut: false }.',
        { code: 'MISSING_EVIDENCE', toState }
      );
    }
    return;
  }

  if (toState === STATES.TESTS_PASSED) {
    if (!isPlainObject(evidence) || evidence.passed !== true || evidence.exitCode !== 0) {
      throw new StateTransitionError(
        'Transition to "tests_passed" requires evidence { passed: true, exitCode: 0 }.',
        { code: 'MISSING_EVIDENCE', toState }
      );
    }
    return;
  }

  if (toState === STATES.SONAR_VERIFIED) {
    if (
      !isPlainObject(evidence) ||
      evidence.freshnessVerified !== true ||
      evidence.issueOutcome !== 'fixed' ||
      evidence.qualityGateStatus !== 'OK'
    ) {
      throw new StateTransitionError(
        'Transition to "sonar_verified" requires fresh, explicitly FIXED, Quality Gate OK evidence.',
        { code: 'MISSING_EVIDENCE', toState }
      );
    }
  }
}

function assertValidTransition(fromState, toState, options = {}) {
  const from = fromState || STATES.PENDING;
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed) {
    throw new StateTransitionError(`Unknown source state "${String(from)}".`, {
      code: 'UNKNOWN_STATE',
      fromState: from,
      toState
    });
  }
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, toState)) {
    throw new StateTransitionError(`Unknown target state "${String(toState)}".`, {
      code: 'UNKNOWN_STATE',
      fromState: from,
      toState
    });
  }

  if (options.explicitRetry === true) {
    if (
      !EXPLICIT_RETRY_FROM_STATES.has(from) ||
      toState !== STATES.HANDOFF_READY ||
      typeof options.approvedBy !== 'string' ||
      !options.approvedBy.trim() ||
      typeof options.reason !== 'string' ||
      !options.reason.trim()
    ) {
      throw new StateTransitionError(
        `Explicit retry from "${from}" to "${toState}" requires approvedBy, reason, and a retryable state.`,
        { code: 'INVALID_RETRY', fromState: from, toState }
      );
    }
    return true;
  }

  if (!allowed.includes(toState)) {
    throw new StateTransitionError(
      `Invalid state transition from "${from}" to "${toState}".`,
      { code: 'INVALID_TRANSITION', fromState: from, toState }
    );
  }

  validateEvidenceForTransition(toState, options.evidence);
  return true;
}

function authorizeRetry({ state, issueKey, approvedBy, reason }) {
  if (!isPlainObject(state) || !isPlainObject(state.active) || !isPlainObject(state.active[issueKey])) {
    throw new StateTransitionError(`Task "${issueKey}" has no active record to retry.`, {
      code: 'UNKNOWN_TASK'
    });
  }
  const existing = state.active[issueKey];
  assertValidTransition(existing.status, STATES.HANDOFF_READY, {
    explicitRetry: true,
    approvedBy,
    reason
  });

  const authorizedAt = new Date().toISOString();
  const retryHistory = Array.isArray(existing.retryHistory) ? [...existing.retryHistory] : [];
  retryHistory.push({
    fromStatus: existing.status,
    approvedBy: approvedBy.trim(),
    reason: reason.trim(),
    authorizedAt
  });

  state.active[issueKey] = {
    ...existing,
    status: STATES.HANDOFF_READY,
    retryHistory,
    updatedAt: authorizedAt
  };
  return state.active[issueKey];
}

function reconcileLogEvents(taskState, jsonlText = '') {
  const validEvents = [];
  let corruptLines = 0;
  const lines = typeof jsonlText === 'string' ? jsonlText.split(/\r?\n/) : [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        validEvents.push(parsed);
      } else {
        corruptLines += 1;
      }
    } catch (_) {
      corruptLines += 1;
    }
  }

  const interruptedTasks = [];
  const active = isPlainObject(taskState) && isPlainObject(taskState.active) ? taskState.active : {};
  for (const [issueKey, record] of Object.entries(active)) {
    if (isPlainObject(record) && record.status === STATES.IN_PROGRESS) {
      interruptedTasks.push(issueKey);
    }
  }

  const recoveryEvents = validEvents.filter(
    (ev) => typeof ev.event === 'string' && ev.event.includes('recover')
  );

  return {
    totalValidEvents: validEvents.length,
    corruptLines,
    interruptedTasks,
    recoveryEventsCount: recoveryEvents.length,
    events: validEvents
  };
}

module.exports = {
  STATES,
  ALLOWED_TRANSITIONS,
  NO_AUTO_RERUN_STATES,
  StateTransitionError,
  assertValidTransition,
  authorizeRetry,
  reconcileLogEvents
};
