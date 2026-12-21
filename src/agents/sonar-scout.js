'use strict';

const { agent, tool, runAgent } = require('@future-agi/omega-sdk');
const { isTaskCompleted } = require('../workflow/task-state');

const SEVERITY_RANK = Object.freeze({
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripJsonFence(text) {
  const trimmed = String(text || '').trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

function parseJsonContent(content, label) {
  if (typeof content !== 'string') {
    throw new TypeError(`${label} returned non-string content.`);
  }
  const cleaned = stripJsonFence(content);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new SyntaxError(`${label} returned invalid JSON: ${err.message}`);
  }
}

function sanitizeIssueForState(raw) {
  if (!isPlainObject(raw) || typeof raw.key !== 'string' || !raw.key) {
    throw new TypeError('Invalid issue object: missing string key.');
  }
  return {
    key: raw.key,
    type: typeof raw.type === 'string' ? raw.type : null,
    severity: typeof raw.severity === 'string' ? raw.severity : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    component: typeof raw.component === 'string' ? raw.component : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    metadata: isPlainObject(raw.metadata) ? { ...raw.metadata } : {}
  };
}

function prioritizeIssues(issues, taskState = null) {
  if (!Array.isArray(issues)) {
    throw new TypeError('issues must be an array.');
  }

  const seen = new Set();
  const remaining = [];

  for (const raw of issues) {
    const issue = sanitizeIssueForState(raw);
    if (seen.has(issue.key)) continue;
    seen.add(issue.key);
    if (taskState && isTaskCompleted(issue.key, taskState)) continue;
    remaining.push(issue);
  }

  remaining.sort((a, b) => {
    const rankA = SEVERITY_RANK[a.severity] || 0;
    const rankB = SEVERITY_RANK[b.severity] || 0;
    if (rankB !== rankA) return rankB - rankA;
    return a.key.localeCompare(b.key);
  });

  return remaining;
}

function createSonarScoutTools(sonarClient) {
  if (
    !sonarClient ||
    typeof sonarClient.fetchAllIssues !== 'function' ||
    typeof sonarClient.fetchQualityGateStatus !== 'function'
  ) {
    throw new TypeError('sonarClient must expose fetchAllIssues and fetchQualityGateStatus.');
  }

  const fetchIssuesTool = tool({
    name: 'sonar_fetch_issues',
    description: 'Fetch read-only SonarQube issues for the configured project.',
    annotations: {
      title: 'Fetch SonarQube Issues',
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: true
    },
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string' },
        pullRequest: { type: 'string' },
        types: { type: 'string' },
        severities: { type: 'string' },
        statuses: { type: 'string' },
        pageSize: { type: 'integer', minimum: 1, maximum: 500 },
        maxPages: { type: 'integer', minimum: 1 }
      },
      additionalProperties: false
    },
    async execute(input) {
      const result = await sonarClient.fetchAllIssues(input || {});
      return {
        projectKey: result.projectKey,
        total: result.total,
        pagesFetched: result.pagesFetched,
        truncated: Boolean(result.truncated),
        issues: Array.isArray(result.issues) ? result.issues.map(sanitizeIssueForState) : []
      };
    }
  });

  const fetchQualityGateTool = tool({
    name: 'sonar_fetch_quality_gate',
    description: 'Fetch read-only SonarQube Quality Gate status for the configured project.',
    annotations: {
      title: 'Fetch SonarQube Quality Gate',
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: true
    },
    mutating: false,
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string' },
        pullRequest: { type: 'string' }
      },
      additionalProperties: false
    },
    async execute(input) {
      return sonarClient.fetchQualityGateStatus(input || {});
    }
  });

  return [fetchIssuesTool, fetchQualityGateTool];
}

function createSonarScoutAgent(options = {}) {
  const tools = options.sonarClient ? createSonarScoutTools(options.sonarClient) : [];
  const model = options.model || 'echo';

  return agent({
    id: 'sonar-scout',
    name: 'Sonar Scout',
    model,
    description: 'Read-only agent that retrieves and prioritizes SonarQube issues and Quality Gate status.',
    instructions: [
      'You are Sonar Scout, a read-only code-quality analyst.',
      'Use sonar_fetch_issues and sonar_fetch_quality_gate to inspect the project.',
      'Never request or output secrets, API tokens, or Authorization headers.',
      'Do not modify code, trigger analyses, create branches, push, or merge.',
      'Return valid JSON matching: { "projectKey": string, "qualityGate": object|null, "total": number, "truncated": boolean, "prioritizedIssues": array }.'
    ].join('\n'),
    tools,
    memory: options.memoryPolicy !== undefined ? options.memoryPolicy : false,
    askPolicy: { from: 'none' }
  });
}

function validateScoutReport(parsed, fallbackIssues, taskState) {
  if (!isPlainObject(parsed)) {
    throw new TypeError('Sonar Scout response must be a JSON object.');
  }

  const rawIssues = Array.isArray(parsed.prioritizedIssues)
    ? parsed.prioritizedIssues
    : Array.isArray(fallbackIssues)
      ? fallbackIssues
      : [];

  return {
    projectKey: typeof parsed.projectKey === 'string' ? parsed.projectKey : null,
    qualityGate: isPlainObject(parsed.qualityGate) ? parsed.qualityGate : null,
    total: Number.isInteger(parsed.total) && parsed.total >= 0 ? parsed.total : rawIssues.length,
    truncated: Boolean(parsed.truncated),
    prioritizedIssues: prioritizeIssues(rawIssues, taskState)
  };
}

async function runSonarScout(options = {}) {
  const {
    sonarClient,
    taskState = null,
    providers,
    model,
    memory,
    sessionId,
    filters = {},
    signal
  } = options;

  const scoutAgent = createSonarScoutAgent({ sonarClient, model });
  const prompt = JSON.stringify({
    task: 'scout_sonarqube_issues',
    completedTaskKeys: taskState && Array.isArray(taskState.completed) ? [...taskState.completed] : [],
    filters
  });

  const runOptions = {
    askAgents: false,
    run: {
      sessionId,
      signal,
      metadata: { stage: 4, role: 'sonar-scout', readOnly: true }
    }
  };
  if (providers) runOptions.providers = providers;
  if (memory) runOptions.memory = memory;

  const runOutput = await runAgent(scoutAgent, prompt, runOptions);
  const parsed = parseJsonContent(runOutput.content, 'Sonar Scout');

  // If the tool returned issues, fall back to tool issues only when model omitted them.
  const issuesToolResult = Array.isArray(runOutput.toolResults)
    ? runOutput.toolResults.find((tr) => tr && tr.name === 'sonar_fetch_issues' && tr.ok && isPlainObject(tr.content))
    : null;
  const fallbackIssues = issuesToolResult ? issuesToolResult.content.issues : [];

  const scoutReport = validateScoutReport(parsed, fallbackIssues, taskState);
  if (!scoutReport.projectKey && issuesToolResult && typeof issuesToolResult.content.projectKey === 'string') {
    scoutReport.projectKey = issuesToolResult.content.projectKey;
  }

  return { runOutput, scoutReport };
}

module.exports = {
  SEVERITY_RANK,
  prioritizeIssues,
  createSonarScoutTools,
  createSonarScoutAgent,
  runSonarScout,
  parseJsonContent
};
