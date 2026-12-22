'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSonarQubeClient } = require('../src/agents/sonarqube-client');
const { WORKER_STATES } = require('../src/agents/tirion-worker');
const { loadTasks, saveTasks, markTaskCompleted } = require('../src/workflow/task-state');
const {
  VERIFICATION_STATES,
  VerificationError,
  resolveIssueCompatibilityQuery,
  computeWorkspaceDigest,
  runVerification
} = require('../src/workflow/verification-runner');

const SECRET_TOKEN = 'squ_stage6_secret_never_leak_67890';
const MOCK_ENV = {
  SONARQUBE_URL: 'https://sonarqube.example.com',
  SONARQUBE_TOKEN: SECRET_TOKEN,
  SONARQUBE_PROJECT_KEY: 'night-shift-stage6'
};
const TIRION_FINISHED_AT = '2026-12-21T20:00:00Z';
const FRESH_ANALYZED_AT = '2026-12-21T20:05:00Z';
const STALE_ANALYZED_AT = '2026-12-21T19:55:00Z';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-stage6-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function createFakeChild(pid = 5151) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killedSignals = [];
  child.kill = (sig) => {
    child.killedSignals.push(sig);
    return true;
  };
  return child;
}

function makePassingSpawn({ stdout = 'all tests passed', stderr = '' } = {}) {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = createFakeChild();
    calls.push({ cmd, args, opts });
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', 0, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

function makeMockSonar({
  analysesSequence,
  qualityGateStatus = 'OK',
  issues = [],
  total = issues.length,
  issuesStatusCode = 200,
  emptyPageBeforeTotal = false
} = {}) {
  let analysisCallCount = 0;
  const requests = [];
  const seq = analysesSequence || [
    { key: 'analysis-100', date: FRESH_ANALYZED_AT, revision: 'abc123' },
    { key: 'analysis-100', date: FRESH_ANALYZED_AT, revision: 'abc123' }
  ];

  const client = createSonarQubeClient({
    env: MOCK_ENV,
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      requests.push({
        pathname: parsed.pathname,
        params: Object.fromEntries(parsed.searchParams.entries()),
        method: options.method,
        redirect: options.redirect
      });

      const respond = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => null },
        async text() {
          return JSON.stringify(body);
        }
      });

      if (parsed.pathname === '/api/project_analyses/search') {
        const entry = seq[Math.min(analysisCallCount, seq.length - 1)];
        analysisCallCount += 1;
        return respond(200, {
          paging: { pageIndex: 1, pageSize: 1, total: entry ? 1 : 0 },
          analyses: entry ? [entry] : []
        });
      }

      if (parsed.pathname === '/api/qualitygates/project_status') {
        return respond(200, {
          projectStatus: { status: qualityGateStatus, ignoredConditions: false, conditions: [] }
        });
      }

      if (parsed.pathname === '/api/issues/search') {
        if (issuesStatusCode !== 200) {
          return respond(issuesStatusCode, { errors: [{ msg: `err token=${SECRET_TOKEN}` }] });
        }
        const page = Number(parsed.searchParams.get('p') || '1');
        if (emptyPageBeforeTotal && page > 1) {
          return respond(200, {
            paging: { pageIndex: page, pageSize: 100, total },
            issues: []
          });
        }
        return respond(200, {
          paging: { pageIndex: page, pageSize: 100, total },
          issues
        });
      }

      return respond(404, { errors: [{ msg: 'unexpected endpoint' }] });
    }
  });

  return { client, requests };
}

function makeWorkspace(dir) {
  const ws = path.join(dir, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'app.js'), 'module.exports = 42;\n', 'utf8');
  return ws;
}

function makeSuccessTirion() {
  return {
    status: WORKER_STATES.TIRION_SUCCEEDED,
    exitCode: 0,
    finishedAt: TIRION_FINISHED_AT
  };
}

test('resolveIssueCompatibilityQuery requires explicit legacy or modern mode', () => {
  assert.deepEqual(resolveIssueCompatibilityQuery('legacy'), {
    statuses: 'OPEN,CONFIRMED,REOPENED,RESOLVED,CLOSED'
  });
  assert.deepEqual(resolveIssueCompatibilityQuery('modern'), {
    issueStatuses: 'OPEN,CONFIRMED,FALSE_POSITIVE,ACCEPTED,FIXED'
  });
  for (const bad of [undefined, null, 'auto', 'both', '']) {
    assert.throws(
      () => resolveIssueCompatibilityQuery(bad),
      (err) => err instanceof VerificationError && err.code === 'INVALID_API_COMPATIBILITY'
    );
  }
});

test('computeWorkspaceDigest hashes content deterministically and excludes node_modules and .git', async () => {
  await withTempDir((dir) => {
    const ws = makeWorkspace(dir);
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'x.js'), 'ignored', 'utf8');
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.git', 'HEAD'), 'ignored', 'utf8');

    const d1 = computeWorkspaceDigest(ws);
    assert.equal(d1.complete, true);
    assert.match(d1.digest, /^[a-f0-9]{64}$/);

    // Changing excluded dir must not change digest.
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'x.js'), 'ignored-2', 'utf8');
    const d2 = computeWorkspaceDigest(ws);
    assert.equal(d2.digest, d1.digest);

    // Changing real file must change digest.
    fs.writeFileSync(path.join(ws, 'app.js'), 'module.exports = 43;\n', 'utf8');
    const d3 = computeWorkspaceDigest(ws);
    assert.notEqual(d3.digest, d1.digest);

    // Limits fail closed with complete: false.
    const limited = computeWorkspaceDigest(ws, { maxFileBytes: 4 });
    assert.equal(limited.complete, false);
    assert.equal(limited.digest, null);
    assert.equal(limited.reason, 'max_file_bytes_exceeded');
  });
});

test('rejects failed Tirion result without running tests or SonarQube', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const { client, requests } = makeMockSonar();
    const { spawnImpl, calls } = makePassingSpawn();

    await assert.rejects(
      () =>
        runVerification({
          issue: { key: 'S-1' },
          tirionResult: { status: WORKER_STATES.TIRION_FAILED, finishedAt: TIRION_FINISHED_AT },
          workspaceDir: ws,
          sonarClient: client,
          sonarApiMode: 'legacy',
          spawnImpl
        }),
      (err) => err instanceof VerificationError && err.code === 'TIRION_NOT_SUCCEEDED'
    );
    assert.equal(calls.length, 0);
    assert.equal(requests.length, 0);
  });
});

test('test command failure and timeout persist tests_failed and skip SonarQube', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const { client, requests } = makeMockSonar();

    const failed = await runVerification({
      issue: { key: 'T-FAIL' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: client,
      sonarApiMode: 'legacy',
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      taskStateFile,
      runsDir,
      spawnImpl: () => {
        const child = createFakeChild();
        setImmediate(() => {
          child.stderr.emit('data', Buffer.from(`fail token=${SECRET_TOKEN}`));
          child.emit('close', 1, null);
        });
        return child;
      }
    });
    assert.equal(failed.status, VERIFICATION_STATES.TESTS_FAILED);
    assert.equal(failed.sonarResult, null);
    assert.equal(failed.testResult.stderr.includes(SECRET_TOKEN), false);
    assert.equal(requests.length, 0);

    let mainChild;
    const killed = [];
    const timedOut = await runVerification({
      issue: { key: 'T-TIMEOUT' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: client,
      sonarApiMode: 'legacy',
      testTimeoutMs: 25,
      platform: 'win32',
      spawnImpl: (cmd, args) => {
        if (cmd === 'taskkill') {
          killed.push(args);
          const killer = createFakeChild(9000);
          setImmediate(() => mainChild.emit('close', 143, 'SIGTERM'));
          return killer;
        }
        mainChild = createFakeChild(8888);
        return mainChild;
      }
    });
    assert.equal(timedOut.status, VERIFICATION_STATES.TESTS_FAILED);
    assert.equal(timedOut.testResult.timedOut, true);
    assert.deepEqual(killed[0], ['/PID', '8888', '/T', '/F']);
  });
});

test('full happy path transitions sonar_verified -> awaiting_human_review using analysisId-only QG and never marks completed', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const { client, requests } = makeMockSonar({
      issues: [{ key: 'FIX-1', status: 'CLOSED', resolution: 'FIXED' }]
    });
    const { spawnImpl, calls } = makePassingSpawn({ stdout: `ok ${SECRET_TOKEN}` });

    const res = await runVerification({
      issue: { key: 'FIX-1' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: client,
      sonarApiMode: 'legacy',
      branch: 'main',
      taskStateFile,
      runsDir,
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      spawnImpl
    });

    assert.equal(res.status, VERIFICATION_STATES.AWAITING_HUMAN_REVIEW);
    assert.equal(res.sonarResult.snapshotIsolationGuaranteed, false);
    assert.equal(res.testResult.stdout.includes(SECRET_TOKEN), false);
    assert.equal(calls[0].opts.shell, false);
    assert.equal('SONARQUBE_TOKEN' in calls[0].opts.env, false);

    // Verify exact ordering and analysisId-only QG request.
    assert.deepEqual(
      requests.map((r) => r.pathname),
      [
        '/api/project_analyses/search',
        '/api/qualitygates/project_status',
        '/api/issues/search',
        '/api/project_analyses/search'
      ]
    );
    assert.equal(requests[1].params.analysisId, 'analysis-100');
    assert.equal('projectKey' in requests[1].params, false);
    assert.equal(requests[2].params.statuses, 'OPEN,CONFIRMED,REOPENED,RESOLVED,CLOSED');
    assert.equal('issueStatuses' in requests[2].params, false);

    const state = loadTasks(taskStateFile);
    assert.deepEqual(state.completed, []);
    assert.equal(state.active['FIX-1'].status, VERIFICATION_STATES.AWAITING_HUMAN_REVIEW);

    const logs = fs
      .readFileSync(path.join(runsDir, 'verification.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      logs.map((e) => e.event),
      ['verification.tests_passed', 'verification.sonar_verified', 'verification.awaiting_human_review']
    );
    assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
  });
});

test('handles modern issueStatuses API mode and explicit FIXED issueStatus', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const { client, requests } = makeMockSonar({
      issues: [{ key: 'MOD-1', issueStatus: 'FIXED' }]
    });
    const { spawnImpl } = makePassingSpawn();

    const res = await runVerification({
      issue: { key: 'MOD-1' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: client,
      sonarApiMode: 'modern',
      spawnImpl
    });
    assert.equal(res.status, VERIFICATION_STATES.AWAITING_HUMAN_REVIEW);
    assert.equal(requests[2].params.issueStatuses, 'OPEN,CONFIRMED,FALSE_POSITIVE,ACCEPTED,FIXED');
    assert.equal('statuses' in requests[2].params, false);
  });
});

test('rejects stale, missing, pullRequest, superseded analyses and non-OK Quality Gate', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const { spawnImpl } = makePassingSpawn();

    const stale = await runVerification({
      issue: { key: 'A-STALE' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar({
        analysesSequence: [{ key: 'old', date: STALE_ANALYZED_AT }]
      }).client,
      sonarApiMode: 'legacy',
      spawnImpl
    });
    assert.equal(stale.status, VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE);
    assert.equal(stale.sonarResult.reason, 'analysis_not_newer_than_tirion');

    const missing = await runVerification({
      issue: { key: 'A-MISS' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar({ analysesSequence: [null] }).client,
      sonarApiMode: 'legacy',
      spawnImpl
    });
    assert.equal(missing.status, VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE);
    assert.equal(missing.sonarResult.reason, 'missing_analysis');

    const pr = await runVerification({
      issue: { key: 'A-PR' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar().client,
      sonarApiMode: 'legacy',
      pullRequest: '12',
      spawnImpl
    });
    assert.equal(pr.status, VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE);
    assert.equal(pr.sonarResult.reason, 'pull_request_freshness_unsupported');

    const superseded = await runVerification({
      issue: { key: 'A-SUP' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar({
        analysesSequence: [
          { key: 'a-1', date: FRESH_ANALYZED_AT },
          { key: 'a-2', date: '2026-12-21T20:06:00Z' }
        ],
        issues: [{ key: 'A-SUP', status: 'CLOSED', resolution: 'FIXED' }]
      }).client,
      sonarApiMode: 'legacy',
      spawnImpl
    });
    assert.equal(superseded.status, VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE);
    assert.equal(superseded.sonarResult.reason, 'analysis_superseded');

    for (const qgStatus of ['ERROR', 'WARN', 'NONE']) {
      const qgFail = await runVerification({
        issue: { key: `QG-${qgStatus}` },
        tirionResult: makeSuccessTirion(),
        workspaceDir: ws,
        sonarClient: makeMockSonar({
          qualityGateStatus: qgStatus,
          issues: [{ key: `QG-${qgStatus}`, status: 'CLOSED', resolution: 'FIXED' }]
        }).client,
        sonarApiMode: 'legacy',
        spawnImpl
      });
      assert.equal(qgFail.status, VERIFICATION_STATES.QUALITY_GATE_FAILED);
    }
  });
});

test('classifies REMOVED, WONTFIX, OPEN, REOPENED, ambiguous CLOSED, missing issue, incomplete pagination, and API errors safely', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const { spawnImpl } = makePassingSpawn();

    const cases = [
      { key: 'I-REM', issues: [{ key: 'I-REM', status: 'CLOSED', resolution: 'REMOVED' }], expected: VERIFICATION_STATES.SONAR_VERIFICATION_FAILED, reason: 'issue_removed' },
      { key: 'I-WF', issues: [{ key: 'I-WF', status: 'RESOLVED', resolution: 'WONTFIX' }], expected: VERIFICATION_STATES.SONAR_VERIFICATION_FAILED, reason: 'issue_wontfix_or_accepted' },
      { key: 'I-OPEN', issues: [{ key: 'I-OPEN', status: 'OPEN' }], expected: VERIFICATION_STATES.SONAR_VERIFICATION_FAILED, reason: 'issue_still_open' },
      { key: 'I-REOPEN', issues: [{ key: 'I-REOPEN', status: 'REOPENED' }], expected: VERIFICATION_STATES.SONAR_VERIFICATION_FAILED, reason: 'issue_still_open' },
      { key: 'I-CL-NO-RES', issues: [{ key: 'I-CL-NO-RES', status: 'CLOSED' }], expected: VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE, reason: 'missing_or_ambiguous_resolution' },
      { key: 'I-MISS', issues: [], expected: VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE, reason: 'issue_missing_from_results' }
    ];

    for (const tc of cases) {
      const res = await runVerification({
        issue: { key: tc.key },
        tirionResult: makeSuccessTirion(),
        workspaceDir: ws,
        sonarClient: makeMockSonar({ issues: tc.issues }).client,
        sonarApiMode: 'legacy',
        spawnImpl
      });
      assert.equal(res.status, tc.expected, tc.key);
      assert.equal(res.sonarResult.reason, tc.reason, tc.key);
    }

    const incomplete = await runVerification({
      issue: { key: 'I-INC' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar({
        issues: [{ key: 'I-INC', status: 'CLOSED', resolution: 'FIXED' }],
        total: 5,
        emptyPageBeforeTotal: true
      }).client,
      sonarApiMode: 'legacy',
      spawnImpl
    });
    assert.equal(incomplete.status, VERIFICATION_STATES.SONAR_VERIFICATION_INCONCLUSIVE);
    assert.equal(incomplete.sonarResult.reason, 'results_incomplete_or_truncated');

    const apiErr = await runVerification({
      issue: { key: 'I-429' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: makeMockSonar({ issuesStatusCode: 429 }).client,
      sonarApiMode: 'legacy',
      spawnImpl
    });
    assert.equal(apiErr.status, VERIFICATION_STATES.SONAR_VERIFICATION_FAILED);
    assert.equal(apiErr.sonarResult.errorCode, 'RATE_LIMITED');
    assert.equal(apiErr.sonarResult.error.includes(SECRET_TOKEN), false);
  });
});

test('restart reuses tests only when workspace digest and test config match, and always re-fetches SonarQube', async () => {
  await withTempDir(async (dir) => {
    const ws = makeWorkspace(dir);
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');

    // First run: tests pass, Sonar fails (still open).
    const spawn1 = makePassingSpawn();
    const sonar1 = makeMockSonar({ issues: [{ key: 'R-1', status: 'OPEN' }] });
    const first = await runVerification({
      issue: { key: 'R-1' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: sonar1.client,
      sonarApiMode: 'legacy',
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      taskStateFile,
      runsDir,
      spawnImpl: spawn1.spawnImpl
    });
    assert.equal(first.status, VERIFICATION_STATES.SONAR_VERIFICATION_FAILED);
    assert.equal(spawn1.calls.length, 1);

    // Restart with unchanged workspace: tests MUST be reused; SonarQube MUST be re-fetched.
    const spawn2 = makePassingSpawn();
    const sonar2 = makeMockSonar({ issues: [{ key: 'R-1', status: 'CLOSED', resolution: 'FIXED' }] });
    const second = await runVerification({
      issue: { key: 'R-1' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: sonar2.client,
      sonarApiMode: 'legacy',
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      taskStateFile,
      runsDir,
      spawnImpl: spawn2.spawnImpl
    });
    assert.equal(second.testsReused, true);
    assert.equal(spawn2.calls.length, 0);
    assert.equal(sonar2.requests.length, 4);
    assert.equal(second.status, VERIFICATION_STATES.AWAITING_HUMAN_REVIEW);

    // Modifying workspace forces test rerun even with allowRerun=true.
    fs.writeFileSync(path.join(ws, 'app.js'), 'module.exports = 99;\n', 'utf8');
    const spawn3 = makePassingSpawn();
    const sonar3 = makeMockSonar({ issues: [{ key: 'R-1', status: 'CLOSED', resolution: 'FIXED' }] });
    const third = await runVerification({
      issue: { key: 'R-1' },
      tirionResult: makeSuccessTirion(),
      workspaceDir: ws,
      sonarClient: sonar3.client,
      sonarApiMode: 'legacy',
      parentEnv: { PATH: 'C:\\Windows\\System32', SONARQUBE_TOKEN: SECRET_TOKEN },
      taskStateFile,
      runsDir,
      allowRerun: true,
      spawnImpl: spawn3.spawnImpl
    });
    assert.equal(third.testsReused, false);
    assert.equal(spawn3.calls.length, 1);
  });
});

test('propagates checkpoint/logger errors, refuses completed tasks, and prevents duplicate verification', async () => {
  await withTempDir(async (dir) => {
    const repoTasksFile = path.join(__dirname, '../runs/task-state.json');
    const repoTasksBefore = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    const ws = makeWorkspace(dir);
    const { spawnImpl } = makePassingSpawn();
    const { client } = makeMockSonar({ issues: [{ key: 'C-1', status: 'CLOSED', resolution: 'FIXED' }] });

    // Checkpoint write failure (directory path as taskStateFile) must NOT be swallowed.
    const badStatePath = path.join(dir, 'state-is-dir');
    fs.mkdirSync(badStatePath);
    await assert.rejects(() =>
      runVerification({
        issue: { key: 'C-1' },
        tirionResult: makeSuccessTirion(),
        workspaceDir: ws,
        sonarClient: client,
        sonarApiMode: 'legacy',
        taskStateFile: badStatePath,
        spawnImpl
      })
    );

    // Completed task refusal.
    const doneFile = path.join(dir, 'done.json');
    const doneState = loadTasks(doneFile);
    markTaskCompleted('C-DONE', doneState);
    saveTasks(doneState, doneFile);
    await assert.rejects(
      () =>
        runVerification({
          issue: { key: 'C-DONE' },
          tirionResult: makeSuccessTirion(),
          workspaceDir: ws,
          sonarClient: client,
          sonarApiMode: 'legacy',
          taskStateFile: doneFile,
          spawnImpl
        }),
      (err) => err instanceof VerificationError && err.code === 'TASK_ALREADY_COMPLETED'
    );

    // Logger path-traversal error must propagate.
    await assert.rejects(() =>
      runVerification({
        issue: { key: 'C-LOG' },
        tirionResult: makeSuccessTirion(),
        workspaceDir: ws,
        sonarClient: client,
        sonarApiMode: 'legacy',
        runsDir: path.join(dir, 'runs'),
        logFileName: '../escape.jsonl',
        spawnImpl
      })
    );

    // Confirm workspace runs/task-state.json was untouched.
    const repoTasksAfter = fs.existsSync(repoTasksFile)
      ? require('node:crypto').createHash('sha256').update(fs.readFileSync(repoTasksFile)).digest('hex')
      : null;
    assert.equal(repoTasksAfter, repoTasksBefore);
  });
});
