'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSonarQubeClient } = require('../src/agents/sonarqube-client');
const { loadTasks, saveTasks } = require('../src/workflow/task-state');
const {
  STATES,
  StateTransitionError,
  assertValidTransition,
  authorizeRetry,
  reconcileLogEvents
} = require('../src/workflow/state-machine');
const {
  runCoordinatorShift,
  approveTaskCompletion,
  authorizeTaskRetry
} = require('../src/workflow/night-shift-coordinator');

const SECRET_TOKEN = 'squ_stage7_secret_do_not_leak_11111';
const MOCK_ENV = {
  SONARQUBE_URL: 'https://sonarqube.example.com',
  SONARQUBE_TOKEN: SECRET_TOKEN,
  SONARQUBE_PROJECT_KEY: 'night-shift-stage7'
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-stage7-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeFakeChild(pid = 3131) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.kill = () => true;
  return child;
}

function makeMockProvider() {
  return {
    id: 'mock-stage7',
    supports: ['text'],
    async generate(request) {
      if (request.agent.id === 'sonar-scout') {
        const toolMsgs = request.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          return {
            content: '',
            toolCalls: [
              { id: 'tc1', name: 'sonar_fetch_issues', arguments: {} },
              { id: 'tc2', name: 'sonar_fetch_quality_gate', arguments: {} }
            ]
          };
        }
        const issuesMsg = toolMsgs.find((m) => m.name === 'sonar_fetch_issues');
        const qgMsg = toolMsgs.find((m) => m.name === 'sonar_fetch_quality_gate');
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
            status: 'handoff_ready',
            summary: `Fix ${payload.issue.key}`,
            proposedSteps: ['Inspect file', 'Apply minimal patch']
          })
        };
      }
      throw new Error(`Unexpected agent ${request.agent.id}`);
    }
  };
}

function makeMockSonar({ openFirst = true } = {}) {
  let issueFetchCount = 0;
  const futureDate = new Date(Date.now() + 60_000).toISOString();

  return createSonarQubeClient({
    env: MOCK_ENV,
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      const respond = (body) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        async text() {
          return JSON.stringify(body);
        }
      });

      if (pathname === '/api/project_analyses/search') {
        return respond({
          paging: { pageIndex: 1, pageSize: 1, total: 1 },
          analyses: [{ key: 'analysis-post-tirion', date: futureDate }]
        });
      }
      if (pathname === '/api/qualitygates/project_status') {
        return respond({ projectStatus: { status: 'OK', ignoredConditions: false, conditions: [] } });
      }
      if (pathname === '/api/issues/search') {
        issueFetchCount += 1;
        if (openFirst && issueFetchCount === 1) {
          return respond({
            paging: { pageIndex: 1, pageSize: 100, total: 1 },
            issues: [{ key: 'S7-1', status: 'OPEN', severity: 'CRITICAL', type: 'BUG', component: 'a.js', message: 'bug' }]
          });
        }
        return respond({
          paging: { pageIndex: 1, pageSize: 100, total: 1 },
          issues: [{ key: 'S7-1', status: 'CLOSED', resolution: 'FIXED', severity: 'CRITICAL', type: 'BUG', component: 'a.js', message: 'bug' }]
        });
      }
      return respond({});
    }
  });
}

test('state machine enforces valid transitions, human approval for completed, and explicit retry', () => {
  assert.equal(assertValidTransition(STATES.PENDING, STATES.HANDOFF_READY), true);
  assert.equal(assertValidTransition(STATES.HANDOFF_READY, STATES.IN_PROGRESS), true);
  assert.equal(
    assertValidTransition(STATES.IN_PROGRESS, STATES.TIRION_SUCCEEDED, {
      evidence: { exitCode: 0, timedOut: false }
    }),
    true
  );

  // Reject skipping straight to completed.
  assert.throws(
    () => assertValidTransition(STATES.TIRION_SUCCEEDED, STATES.COMPLETED),
    (err) => err instanceof StateTransitionError && err.code === 'INVALID_TRANSITION'
  );

  // Reject completing from awaiting_human_review without human approval.
  assert.throws(
    () => assertValidTransition(STATES.AWAITING_HUMAN_REVIEW, STATES.COMPLETED),
    (err) => err instanceof StateTransitionError && err.code === 'HUMAN_APPROVAL_REQUIRED'
  );

  assert.equal(
    assertValidTransition(STATES.AWAITING_HUMAN_REVIEW, STATES.COMPLETED, {
      evidence: { humanApproved: true, approvedBy: 'reviewer@example.com' }
    }),
    true
  );

  // Explicit retry requires approvedBy and reason.
  const st = { completed: [], active: { 'R-1': { status: STATES.TIRION_FAILED } } };
  assert.throws(() => authorizeRetry({ state: st, issueKey: 'R-1', approvedBy: '', reason: 'retry' }), StateTransitionError);
  const retried = authorizeRetry({ state: st, issueKey: 'R-1', approvedBy: 'alice', reason: 'transient outage' });
  assert.equal(retried.status, STATES.HANDOFF_READY);
  assert.equal(retried.retryHistory.length, 1);

  // reconcileLogEvents ignores corrupt trailing line and flags in_progress task.
  const rec = reconcileLogEvents(
    { active: { 'INT-1': { status: STATES.IN_PROGRESS } } },
    '{"event":"coordinator.started"}\n{"corrupt":\n'
  );
  assert.equal(rec.totalValidEvents, 1);
  assert.equal(rec.corruptLines, 1);
  assert.deepEqual(rec.interruptedTasks, ['INT-1']);
});

test('full end-to-end shift runs Omega Scout -> Orchestrator -> Tirion -> Verification -> awaiting_human_review and requires explicit human approval for completed', async () => {
  await withTempDir(async (dir) => {
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.js'), 'module.exports = 1;\n', 'utf8');

    let tirionSpawns = 0;
    let testSpawns = 0;
    const provider = makeMockProvider();
    const sonarClient = makeMockSonar({ openFirst: true });

    const shift = await runCoordinatorShift({
      sonarClient,
      sonarApiMode: 'legacy',
      providers: [provider],
      model: provider.id,
      workspaceDir: ws,
      runsDir,
      taskStateFile,
      maxIssues: 1,
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      tirionSpawnImpl: () => {
        tirionSpawns += 1;
        const c = makeFakeChild();
        setImmediate(() => {
          c.stdout.emit('data', Buffer.from(`patched ${SECRET_TOKEN}`));
          c.emit('close', 0, null);
        });
        return c;
      },
      testSpawnImpl: () => {
        testSpawns += 1;
        const c = makeFakeChild();
        setImmediate(() => {
          c.stdout.emit('data', Buffer.from('tests ok'));
          c.emit('close', 0, null);
        });
        return c;
      }
    });

    assert.equal(tirionSpawns, 1);
    assert.equal(testSpawns, 1);
    assert.equal(shift.outcomes.length, 1);
    assert.equal(shift.outcomes[0].status, STATES.AWAITING_HUMAN_REVIEW);
    assert.deepEqual(shift.state.completed, []);

    const rawLog = fs.readFileSync(path.join(runsDir, 'coordinator.jsonl'), 'utf8');
    assert.equal(rawLog.includes(SECRET_TOKEN), false);

    // Explicit manual human approval transitions awaiting_human_review -> completed.
    const approved = approveTaskCompletion({
      taskStateFile,
      runsDir,
      issueKey: 'S7-1',
      approvedBy: 'lead-dev',
      reason: 'Reviewed diff and verified checks.'
    });
    assert.equal(approved.status, STATES.COMPLETED);

    const finalState = loadTasks(taskStateFile);
    assert.deepEqual(finalState.completed, ['S7-1']);
    assert.equal(finalState.active['S7-1'].humanApproval.approvedBy, 'lead-dev');
  });
});

test('restart recovery never automatically reruns interrupted in_progress Tirion task and supports explicit retry authorization', async () => {
  await withTempDir(async (dir) => {
    const repoTasksFile = path.join(__dirname, '../runs/task-state.json');
    const repoTasksBefore = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.js'), 'module.exports = 1;\n', 'utf8');

    saveTasks(
      {
        completed: [],
        active: {
          'S7-1': { status: STATES.IN_PROGRESS, type: 'BUG', severity: 'CRITICAL', component: 'a.js' }
        }
      },
      taskStateFile
    );

    let tirionSpawns = 0;
    const provider = makeMockProvider();
    const shift = await runCoordinatorShift({
      sonarClient: makeMockSonar({ openFirst: false }),
      sonarApiMode: 'legacy',
      providers: [provider],
      model: provider.id,
      workspaceDir: ws,
      runsDir,
      taskStateFile,
      maxIssues: 1,
      tirionSpawnImpl: () => {
        tirionSpawns += 1;
        return makeFakeChild();
      },
      testSpawnImpl: () => makeFakeChild()
    });

    assert.equal(tirionSpawns, 0);
    assert.deepEqual(shift.recovery.interruptedTasks, ['S7-1']);
    assert.equal(shift.skippedTasks.length, 1);
    assert.equal(shift.skippedTasks[0].reason, 'blocked_state:in_progress');
    assert.deepEqual(shift.state.completed, []);

    // Explicit human retry authorization moves it back to handoff_ready.
    const retried = authorizeTaskRetry({
      taskStateFile,
      runsDir,
      issueKey: 'S7-1',
      approvedBy: 'lead-dev',
      reason: 'Confirmed workspace is clean after crash.'
    });
    assert.equal(retried.status, STATES.HANDOFF_READY);

    // Workspace runs/task-state.json remains untouched.
    const repoTasksAfter = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    assert.equal(repoTasksAfter, repoTasksBefore);
  });
});
