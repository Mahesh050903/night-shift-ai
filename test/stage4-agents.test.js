'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileMemoryStore, InMemoryMemoryStore } = require('@future-agi/omega-memory');
const { createSonarQubeClient } = require('../src/agents/sonarqube-client');
const { prioritizeIssues, runSonarScout } = require('../src/agents/sonar-scout');
const { HANDOFF_STATUS, parseHandoffPlan, runFixOrchestrator } = require('../src/agents/fix-orchestrator');
const {
  createEncryptedMemoryStore,
  createInMemoryStore,
  resolveMemoryBackend,
  runNightShift
} = require('../src/workflow/night-shift-runner');
const { loadTasks, saveTasks, markTaskCompleted } = require('../src/workflow/task-state');
const { readCheckpoint } = require('../src/utils/checkpoint');

const MOCK_SECRET = 'squ_stage4_mock_secret_never_persist_12345';
const MOCK_ENV = {
  SONARQUBE_URL: 'https://sonarqube.example.com',
  SONARQUBE_TOKEN: MOCK_SECRET,
  SONARQUBE_PROJECT_KEY: 'night-shift-stage4'
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-stage4-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeMockSonarClient(issues, qualityGate = { status: 'ERROR', ignoredConditions: false, conditions: [] }) {
  const requests = [];
  const client = createSonarQubeClient({
    env: MOCK_ENV,
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method, redirect: options.redirect });
      const pathname = new URL(url).pathname;
      const body =
        pathname === '/api/qualitygates/project_status'
          ? { projectStatus: qualityGate }
          : {
              paging: { pageIndex: 1, pageSize: 100, total: issues.length },
              issues
            };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async text() {
          return JSON.stringify(body);
        }
      };
    }
  });
  return { client, requests };
}

function createMockProvider() {
  const calls = [];
  const provider = {
    id: 'mock-stage4',
    supports: ['text'],
    async generate(request) {
      calls.push({
        agentId: request.agent.id,
        toolNames: request.tools.map((t) => t.name),
        messageCount: request.messages.length
      });

      if (request.agent.id === 'sonar-scout') {
        const toolMessages = request.messages.filter((m) => m.role === 'tool');
        if (toolMessages.length === 0) {
          return {
            content: '',
            toolCalls: [
              { id: 'tc_issues_1', name: 'sonar_fetch_issues', arguments: {} },
              { id: 'tc_qg_1', name: 'sonar_fetch_quality_gate', arguments: {} }
            ]
          };
        }

        const issuesMsg = toolMessages.find((m) => m.name === 'sonar_fetch_issues');
        const qgMsg = toolMessages.find((m) => m.name === 'sonar_fetch_quality_gate');
        const issuesData = JSON.parse(typeof issuesMsg.content === 'string' ? issuesMsg.content : JSON.stringify(issuesMsg.content));
        const qgData = JSON.parse(typeof qgMsg.content === 'string' ? qgMsg.content : JSON.stringify(qgMsg.content));

        return {
          content: JSON.stringify({
            projectKey: issuesData.projectKey,
            qualityGate: qgData,
            total: issuesData.total,
            truncated: issuesData.truncated,
            prioritizedIssues: issuesData.issues
          })
        };
      }

      if (request.agent.id === 'fix-orchestrator') {
        const userMsg = [...request.messages].reverse().find((m) => m.role === 'user');
        const payload = JSON.parse(userMsg.content);
        return {
          content: JSON.stringify({
            issueKey: payload.issue.key,
            // Deliberately emit "completed" to prove Stage 4 overrides it to handoff_ready.
            status: 'completed',
            summary: `Plan remediation for ${payload.issue.key} in ${payload.issue.component}.`,
            proposedSteps: [
              `Inspect ${payload.issue.component} around the reported issue`,
              'Prepare minimal fix for Stage 5 execution'
            ]
          })
        };
      }

      throw new Error(`Unexpected agent id in mock provider: ${request.agent.id}`);
    }
  };
  return { provider, calls };
}

test('prioritizeIssues filters completed tasks, deduplicates, and sorts by severity then key', () => {
  const issues = [
    { key: 'I-3', severity: 'MINOR', type: 'CODE_SMELL', status: 'OPEN', component: 'c', message: 'm3' },
    { key: 'I-2', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'c', message: 'm2' },
    { key: 'I-1', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'c', message: 'm1' },
    { key: 'I-4', severity: 'BLOCKER', type: 'VULNERABILITY', status: 'OPEN', component: 'c', message: 'm4' },
    { key: 'I-1', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'c', message: 'dup' }
  ];
  const state = { completed: ['I-4'], active: {} };
  const result = prioritizeIssues(issues, state);
  assert.deepEqual(result.map((i) => i.key), ['I-1', 'I-2', 'I-3']);
});

test('parseHandoffPlan enforces handoff_ready status and rejects mismatched issueKey', () => {
  const plan = parseHandoffPlan(
    JSON.stringify({
      issueKey: 'S-1',
      status: 'completed',
      summary: 'Review and fix S-1',
      proposedSteps: ['Open file', 'Apply patch later']
    }),
    'S-1'
  );
  assert.equal(plan.status, HANDOFF_STATUS);

  assert.throws(
    () =>
      parseHandoffPlan(
        JSON.stringify({ issueKey: 'OTHER', status: 'handoff_ready', summary: 'x', proposedSteps: ['y'] }),
        'S-1'
      ),
    /mismatched issueKey/
  );
});

test('runSonarScout invokes read-only Omega tools and disables implicit ask_agent', async () => {
  const issues = [
    { key: 'S-LOW', severity: 'MINOR', type: 'CODE_SMELL', status: 'OPEN', component: 'a.js', message: 'minor' },
    { key: 'S-HIGH', severity: 'BLOCKER', type: 'BUG', status: 'OPEN', component: 'b.js', message: 'blocker' }
  ];
  const { client, requests } = makeMockSonarClient(issues);
  const { provider, calls } = createMockProvider();

  const { runOutput, scoutReport } = await runSonarScout({
    sonarClient: client,
    taskState: { completed: [], active: {} },
    providers: [provider],
    model: provider.id,
    sessionId: 'scout-unit-test'
  });

  assert.equal(requests.length, 2);
  assert.equal(requests.every((r) => r.method === 'GET' && r.redirect === 'error'), true);
  assert.deepEqual(calls[0].toolNames.sort(), ['sonar_fetch_issues', 'sonar_fetch_quality_gate']);
  assert.equal(calls[0].toolNames.includes('ask_agent'), false);
  assert.equal(runOutput.toolResults.length, 2);
  assert.deepEqual(scoutReport.prioritizedIssues.map((i) => i.key), ['S-HIGH', 'S-LOW']);
  assert.equal(JSON.stringify(scoutReport).includes(MOCK_SECRET), false);
});

test('runFixOrchestrator runs with no tools and returns handoff_ready without secret leakage', async () => {
  const { provider, calls } = createMockProvider();
  const issue = {
    key: 'S-1',
    severity: 'CRITICAL',
    type: 'BUG',
    status: 'OPEN',
    component: 'src/app.js',
    message: 'Null dereference',
    metadata: { line: 42 }
  };

  const { handoffPlan } = await runFixOrchestrator({
    issue,
    qualityGate: { status: 'ERROR' },
    providers: [provider],
    model: provider.id,
    sessionId: 'orch-unit-test'
  });

  assert.deepEqual(calls[0].toolNames, []);
  assert.equal(handoffPlan.issueKey, 'S-1');
  assert.equal(handoffPlan.status, 'handoff_ready');
  assert.equal(JSON.stringify(handoffPlan).includes(MOCK_SECRET), false);
});

test('InMemoryMemoryStore initializes, writes, lists, searches, and reports backend "memory"', async () => {
  const store = createInMemoryStore();
  assert.equal(store instanceof InMemoryMemoryStore, true);
  assert.equal(store.describe().capabilities.backend, 'memory');

  const saved = await store.put({
    kind: 'episodic',
    scope: 'agent',
    agentId: 'sonar-scout',
    content: 'In-memory Stage 4 verification record',
    tags: ['stage4', 'verify'],
    importance: 0.6
  });
  assert.equal(typeof saved.id, 'string');

  const listed = await store.list('agent');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].content, 'In-memory Stage 4 verification record');

  const found = await store.search({
    text: 'verification',
    scopes: ['agent'],
    agentId: 'sonar-scout'
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].record.id, saved.id);
});

test('runNightShift defaults to InMemoryMemoryStore, never initializes FileMemoryStore, persists checkpoints, and avoids repeating handoffs on restart', async () => {
  await withTempDir(async (dir) => {
    const repoTasksFile = path.join(__dirname, '../runs/task-state.json');
    const repoTasksBefore = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const scoutCheckpointFile = path.join(runsDir, 'scout-checkpoint.json');
    const memoryFilePath = path.join(runsDir, 'omega-memory', 'memory.json');

    // Pre-mark S-DONE as already completed from a hypothetical prior verified stage.
    const preState = loadTasks(taskStateFile);
    markTaskCompleted('S-DONE', preState);
    saveTasks(preState, taskStateFile);

    const issues = [
      { key: 'S-DONE', severity: 'BLOCKER', type: 'BUG', status: 'OPEN', component: 'done.js', message: 'already done' },
      { key: 'S-CRIT', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'crit.js', message: 'fix me' },
      { key: 'S-MIN', severity: 'MINOR', type: 'CODE_SMELL', status: 'OPEN', component: 'min.js', message: 'cleanup' }
    ];

    const { client } = makeMockSonarClient(issues);
    const { provider, calls } = createMockProvider();

    // First run (default backend — no memoryBackend or memoryStore passed)
    const first = await runNightShift({
      sonarClient: client,
      providers: [provider],
      model: provider.id,
      runsDir,
      taskStateFile,
      scoutCheckpointFile,
      memoryFilePath,
      logFileName: 'events.jsonl',
      runId: 'run-1'
    });

    assert.equal(first.memoryBackend, 'memory');
    assert.equal(first.memoryFilePath, null);
    assert.equal(first.completedCount, 1);
    assert.deepEqual(first.state.completed, ['S-DONE']);
    assert.deepEqual(first.handoffsCreated.map((h) => h.issueKey), ['S-CRIT', 'S-MIN']);
    assert.equal(first.state.active['S-CRIT'].status, 'handoff_ready');
    assert.equal(first.state.active['S-MIN'].status, 'handoff_ready');

    // FileMemoryStore must NOT be initialized by default.
    assert.equal(fs.existsSync(memoryFilePath), false);
    assert.equal(fs.existsSync(`${memoryFilePath}.key`), false);

    const scoutCheckpoint = readCheckpoint(scoutCheckpointFile);
    assert.equal(scoutCheckpoint.memoryBackend, 'memory');
    assert.equal(scoutCheckpoint.projectKey, 'night-shift-stage4');
    assert.deepEqual(scoutCheckpoint.prioritizedIssues.map((i) => i.key), ['S-CRIT', 'S-MIN']);

    // Verify no secret leaked into checkpoints, task-state, or JSONL log, and backend is logged.
    const rawState = fs.readFileSync(taskStateFile, 'utf8');
    const rawScout = fs.readFileSync(scoutCheckpointFile, 'utf8');
    const rawLog = fs.readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8');
    assert.equal(rawState.includes(MOCK_SECRET), false);
    assert.equal(rawScout.includes(MOCK_SECRET), false);
    assert.equal(rawLog.includes(MOCK_SECRET), false);
    assert.equal(rawLog.includes('Authorization'), false);

    const logEntries = rawLog.trim().split('\n').map((line) => JSON.parse(line));
    const started = logEntries.find((e) => e.event === 'run.started');
    const finished = logEntries.find((e) => e.event === 'run.finished');
    assert.equal(started.memoryBackend, 'memory');
    assert.equal(finished.memoryBackend, 'memory');

    // Second run (simulated restart): existing handoffs must NOT be blindly repeated.
    const orchCallsBeforeRestart = calls.filter((c) => c.agentId === 'fix-orchestrator').length;
    assert.equal(orchCallsBeforeRestart, 2);

    const second = await runNightShift({
      sonarClient: client,
      providers: [provider],
      model: provider.id,
      runsDir,
      taskStateFile,
      scoutCheckpointFile,
      memoryFilePath,
      logFileName: 'events.jsonl',
      runId: 'run-2'
    });

    const orchCallsAfterRestart = calls.filter((c) => c.agentId === 'fix-orchestrator').length;
    assert.equal(orchCallsAfterRestart, 2);
    assert.equal(second.memoryBackend, 'memory');
    assert.equal(second.handoffsCreated.length, 0);
    assert.deepEqual(second.skippedExistingHandoff, ['S-CRIT', 'S-MIN']);
    assert.deepEqual(second.state.completed, ['S-DONE']);

    // Confirm workspace runs/task-state.json was untouched.
    const repoTasksAfter = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    assert.equal(repoTasksAfter, repoTasksBefore);
  });
});

test('runNightShift supports injected InMemoryMemoryStore and keeps secrets out of stored records', async () => {
  await withTempDir(async (dir) => {
    const runsDir = path.join(dir, 'runs');
    const injectedStore = createInMemoryStore();
    const { client } = makeMockSonarClient([
      { key: 'INJ-1', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'src/x.js', message: 'bug' }
    ]);
    const { provider } = createMockProvider();

    const result = await runNightShift({
      sonarClient: client,
      providers: [provider],
      model: provider.id,
      runsDir,
      memoryStore: injectedStore,
      runId: 'run-injected'
    });

    assert.equal(result.memoryBackend, 'memory');
    assert.equal(result.memoryFilePath, null);
    assert.equal(result.handoffsCreated.length, 1);

    const records = await injectedStore.list('agent');
    assert.equal(records.length, 2);
    assert.equal(JSON.stringify(records).includes(MOCK_SECRET), false);
    assert.equal(JSON.stringify(records).includes('Authorization'), false);
    assert.equal(records.some((r) => r.agentId === 'sonar-scout'), true);
    assert.equal(records.some((r) => r.agentId === 'fix-orchestrator'), true);
  });
});

test('FileMemoryStore remains explicit opt-in with default encryption and surfaces symlink EPERM loudly on unprivileged Windows', async () => {
  await withTempDir(async (dir) => {
    const memoryFilePath = path.join(dir, 'omega-memory', 'memory.json');
    const resolved = resolveMemoryBackend({ memoryBackend: 'file', memoryFilePath });
    assert.equal(resolved.memoryBackend, 'file');
    assert.equal(resolved.memoryFilePath, memoryFilePath);
    assert.equal(resolved.memoryStore instanceof FileMemoryStore, true);

    const store = createEncryptedMemoryStore(memoryFilePath);
    try {
      await store.put({
        kind: 'episodic',
        scope: 'agent',
        agentId: 'sonar-scout',
        content: 'ENCRYPTED_MARKER_TEXT',
        tags: ['test'],
        importance: 0.5
      });
      // Environments with symlink privilege must seal data at rest with a keyfile.
      assert.equal(fs.existsSync(memoryFilePath), true);
      assert.equal(fs.existsSync(`${memoryFilePath}.key`), true);
      assert.equal(fs.readFileSync(memoryFilePath, 'utf8').includes('ENCRYPTED_MARKER_TEXT'), false);
      const reopened = createEncryptedMemoryStore(memoryFilePath);
      const records = await reopened.list('agent');
      assert.equal(records.length, 1);
      assert.equal(records[0].content, 'ENCRYPTED_MARKER_TEXT');
    } catch (err) {
      // Unprivileged Windows environment: upstream FileMemoryStore.flush() fails on symlink().
      assert.equal(err.code, 'EPERM');
      assert.equal(err.syscall, 'symlink');
    }
  });
});

test('memory backend failures and invalid options are reported explicitly without silent swallowing', async () => {
  assert.throws(
    () => resolveMemoryBackend({ memoryBackend: 'unknown-backend' }),
    /Unsupported memoryBackend/
  );
  assert.throws(
    () => resolveMemoryBackend({ memoryBackend: 'file', memoryFilePath: '' }),
    /memoryFilePath/
  );
  assert.throws(
    () => resolveMemoryBackend({ memoryStore: {} }),
    /put\(\) and list\(\)/
  );

  await withTempDir(async (dir) => {
    const runsDir = path.join(dir, 'runs');
    const failingStore = {
      describe() {
        return { capabilities: { backend: 'failing-test' } };
      },
      async put() {
        throw new Error('simulated memory write failure');
      },
      async list() {
        return [];
      },
      async search() {
        return [];
      },
      async delete() {
        return false;
      }
    };

    const { client } = makeMockSonarClient([
      { key: 'ERR-1', severity: 'MAJOR', type: 'BUG', status: 'OPEN', component: 'src/e.js', message: 'bug' }
    ]);
    const { provider } = createMockProvider();

    await assert.rejects(
      () =>
        runNightShift({
          sonarClient: client,
          providers: [provider],
          model: provider.id,
          runsDir,
          memoryStore: failingStore,
          runId: 'run-fail'
        }),
      /simulated memory write failure/
    );
  });
});
