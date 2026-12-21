'use strict';

const { agent, runAgent } = require('@future-agi/omega-sdk');
const { parseJsonContent } = require('./sonar-scout');

const HANDOFF_STATUS = 'handoff_ready';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildHandoffInput(issue, qualityGate = null) {
  if (!isPlainObject(issue) || typeof issue.key !== 'string' || !issue.key) {
    throw new TypeError('issue must be an object with a non-empty string key.');
  }

  return {
    mode: 'plan_only',
    issue: {
      key: issue.key,
      type: typeof issue.type === 'string' ? issue.type : null,
      severity: typeof issue.severity === 'string' ? issue.severity : null,
      status: typeof issue.status === 'string' ? issue.status : null,
      component: typeof issue.component === 'string' ? issue.component : null,
      message: typeof issue.message === 'string' ? issue.message : null,
      metadata: isPlainObject(issue.metadata) ? { ...issue.metadata } : {}
    },
    qualityGateStatus: qualityGate && typeof qualityGate.status === 'string' ? qualityGate.status : null,
    constraints: [
      'Stage 4 produces an execution handoff plan only.',
      'Do not execute Tirion, modify repository files, create branches, push, or merge.',
      'Do not mark the task as completed.',
      'Never include API tokens, credentials, or Authorization headers.'
    ]
  };
}

function createFixOrchestratorAgent(options = {}) {
  const model = options.model || 'echo';

  return agent({
    id: 'fix-orchestrator',
    name: 'Fix Orchestrator',
    model,
    description: 'Coordinates Stage 4 remediation handoff planning without executing edits or external tools.',
    instructions: [
      'You are Fix Orchestrator for NightShift AI (Stage 4: planning handoff only).',
      'Produce a concise, actionable handoff plan for the provided SonarQube issue.',
      'Never include API tokens, secrets, or Authorization headers.',
      'Do not claim the issue is fixed or completed; status must be "handoff_ready".',
      'Return valid JSON matching: { "issueKey": string, "status": "handoff_ready", "summary": string, "proposedSteps": string[] }.'
    ].join('\n'),
    tools: [],
    memory: options.memoryPolicy !== undefined ? options.memoryPolicy : false,
    askPolicy: { from: 'none' }
  });
}

function parseHandoffPlan(content, expectedIssueKey) {
  const parsed = parseJsonContent(content, 'Fix Orchestrator');
  if (!isPlainObject(parsed)) {
    throw new TypeError('Fix Orchestrator response must be a JSON object.');
  }

  if (parsed.issueKey !== expectedIssueKey) {
    throw new Error(
      `Fix Orchestrator returned mismatched issueKey: expected "${expectedIssueKey}", got "${parsed.issueKey}".`
    );
  }

  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
    throw new TypeError('Fix Orchestrator response is missing a non-empty summary.');
  }

  if (!Array.isArray(parsed.proposedSteps) || parsed.proposedSteps.some((s) => typeof s !== 'string' || !s.trim())) {
    throw new TypeError('Fix Orchestrator response must include a proposedSteps array of non-empty strings.');
  }

  return {
    issueKey: expectedIssueKey,
    // Always enforce Stage 4 semantics even if a model attempts to report "completed".
    status: HANDOFF_STATUS,
    summary: parsed.summary.trim(),
    proposedSteps: parsed.proposedSteps.map((s) => s.trim())
  };
}

async function runFixOrchestrator(options = {}) {
  const {
    issue,
    qualityGate = null,
    providers,
    model,
    memory,
    sessionId,
    signal
  } = options;

  const handoffInput = buildHandoffInput(issue, qualityGate);
  const orchestratorAgent = createFixOrchestratorAgent({ model });

  const runOptions = {
    askAgents: false,
    run: {
      sessionId,
      signal,
      metadata: {
        stage: 4,
        role: 'fix-orchestrator',
        issueKey: handoffInput.issue.key,
        mode: 'plan_only'
      }
    }
  };
  if (providers) runOptions.providers = providers;
  if (memory) runOptions.memory = memory;

  const runOutput = await runAgent(orchestratorAgent, JSON.stringify(handoffInput), runOptions);
  const handoffPlan = parseHandoffPlan(runOutput.content, handoffInput.issue.key);

  return { runOutput, handoffPlan };
}

module.exports = {
  HANDOFF_STATUS,
  buildHandoffInput,
  createFixOrchestratorAgent,
  parseHandoffPlan,
  runFixOrchestrator
};
