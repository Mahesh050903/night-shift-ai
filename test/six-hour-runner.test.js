'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DEFAULT_DURATION_MS,
  DEFAULT_LOCK_FILE,
  RESERVED_ISSUE_KEYS,
  classifyShiftError,
  partitionSonarIssues,
  computeBackoffMs,
  acquireOwnedLock,
  runIsolatedTirionProbe,
  validateShiftOptions,
  runSixHourShift
} = require('../src/workflow/six-hour-runner');
const { readCheckpoint } = require('../src/utils/checkpoint');
const { loadTasks } = require('../src/workflow/task-state');
const { parseArgs, runShiftMode } = require('../index');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-6h-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function makeFakeScout(issues, qgStatus = 'OK', traceId = 'trace_test_1') {
  return async () => ({
    runOutput: { traceId },
    scoutReport: {
      projectKey: 'Mahesh050903_night-shift-ai',
      total: issues.length,
      qualityGate: { status: qgStatus },
      prioritizedIssues: issues
    }
  });
}

function makeReservedIssues() {
  return [
    { key: RESERVED_ISSUE_KEYS[0], component: 'proj:src/agents/sonar-scout.js', status: 'OPEN' },
    { key: RESERVED_ISSUE_KEYS[1], component: 'proj:src/agents/sonarqube-client.js', status: 'OPEN' }
  ];
}

test('validateShiftOptions defaults to 6 hours and rejects invalid values', () => {
  const defaults = validateShiftOptions({});
  assert.equal(defaults.durationMs, 6 * 60 * 60 * 1000);
  assert.equal(DEFAULT_DURATION_MS, 21600000);
  assert.equal(defaults.maxRetries, 2);
  assert.throws(() => validateShiftOptions({ durationMs: 0 }), TypeError);
  assert.throws(() => validateShiftOptions({ intervalMs: -1 }), TypeError);
  assert.throws(() => validateShiftOptions({ heartbeatMs: 5 }), TypeError);
  assert.throws(() => validateShiftOptions({ maxRetries: -1 }), TypeError);
  assert.throws(() => validateShiftOptions({ maxCycles: 0 }), TypeError);
});

test('partitionSonarIssues excludes reserved keys and protected file paths', () => {
  const mixed = [
    ...makeReservedIssues(),
    { key: 'OTHER_PROTECTED', component: 'org:src\\agents\\sonar-scout.js', status: 'OPEN' },
    { key: 'SAFE_ISSUE_1', component: 'org:src/reports/morning-report.js', status: 'OPEN' }
  ];
  const { eligible, reserved } = partitionSonarIssues(mixed);
  assert.equal(reserved.length, 3);
  assert.deepEqual(eligible.map((i) => i.key), ['SAFE_ISSUE_1']);
});

test('classifyShiftError distinguishes fatal auth/billing/rate-limit from transient errors', () => {
  assert.equal(classifyShiftError({ status: 401, message: 'unauthorized' }).stopReason, 'fatal_auth_error');
  assert.equal(classifyShiftError({ status: 403, message: 'forbidden' }).stopReason, 'fatal_auth_error');
  assert.equal(classifyShiftError({ code: 'UNAUTHENTICATED', message: 'bad key' }).stopReason, 'fatal_auth_error');
  assert.equal(classifyShiftError({ status: 402, message: 'billing_error' }).stopReason, 'fatal_billing_error');
  assert.equal(classifyShiftError({ status: 429, message: 'rate limit' }).stopReason, 'fatal_rate_limit');
  assert.equal(classifyShiftError({ code: 'RESERVED_TARGETS_PROTECTED', message: 'blocked' }).stopReason, 'fatal_error');
  assert.equal(classifyShiftError({ code: 'ETIMEDOUT', message: 'socket timeout' }).fatal, false);
  assert.equal(computeBackoffMs(1, 100, 1000), 100);
  assert.equal(computeBackoffMs(2, 100, 1000), 200);
  assert.equal(computeBackoffMs(5, 100, 1000), 1000);
});

test('runSixHourShift runs honest multi-cycle monitoring, isolated probes, heartbeat, and lock cleanup', async () => {
  await withTempDir(async (runsDir) => {
    let clockMs = 1_700_000_000_000;
    const probeCalls = [];

    const result = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 10,
      heartbeatMs: 25,
      maxCycles: 2,
      allowIsolatedTirionProbe: true,
      registerSignalHandlers: false,
      nowFn: () => {
        clockMs += 100;
        return clockMs;
      },
      sleepFn: async () => ({ aborted: false }),
      runScoutFn: makeFakeScout(makeReservedIssues(), 'OK', 'trace_scout_ok'),
      isolatedProbeRunner: async ({ taskSpec }) => {
        probeCalls.push(taskSpec.taskId);
        return {
          ok: true,
          origin: 'isolated_maintenance_probe',
          fixesSonarIssue: false,
          taskId: taskSpec.taskId,
          tirionStatus: 'tirion_succeeded',
          exitCode: 0,
          durationMs: 12,
          probeFileExists: true,
          probeContentMatched: true,
          error: null
        };
      }
    });

    assert.equal(result.ok, true);
    assert.equal(result.stopReason, 'max_cycles_reached');
    assert.equal(result.snapshot.cyclesCompleted, 2);
    assert.equal(result.snapshot.reachedTargetDuration, false);
    assert.equal(result.snapshot.isolatedProbesRun, 2);
    assert.equal(result.snapshot.isolatedProbesSucceeded, 2);
    assert.equal(result.snapshot.eligibleSonarIssuesSeen, 0);
    assert.deepEqual(probeCalls, ['isolated-probe-cycle-1', 'isolated-probe-cycle-2']);
    assert.equal(fs.existsSync(path.join(runsDir, DEFAULT_LOCK_FILE)), false);

    const events = readJsonl(result.logFile);
    assert.ok(events.some((e) => e.event === 'shift.started'));
    assert.ok(events.some((e) => e.event === 'shift.scout_completed' && e.reservedExcludedCount === 2 && e.eligibleCount === 0));
    assert.ok(events.some((e) => e.event === 'shift.no_eligible_sonar_issues'));
    assert.ok(events.some((e) => e.event === 'shift.isolated_tirion_succeeded' && e.fixesSonarIssue === false));
    assert.ok(events.some((e) => e.event === 'shift.finished' && e.reachedTargetDuration === false));

    const tasks = loadTasks(result.taskStateFile);
    assert.deepEqual(tasks.completed, ['isolated-probe-cycle-1', 'isolated-probe-cycle-2']);
  });
});

test('runSixHourShift reports reachedTargetDuration=true only when elapsed >= targetDurationMs', async () => {
  await withTempDir(async (runsDir) => {
    let t = 1_700_000_000_000;
    const result = await runSixHourShift({
      runsDir,
      durationMs: 21600000,
      intervalMs: 1000,
      heartbeatMs: 5000,
      registerSignalHandlers: false,
      nowFn: () => t,
      sleepFn: async () => {
        t += 21600000;
        return { aborted: false };
      },
      runScoutFn: makeFakeScout(makeReservedIssues(), 'OK', 'trace_6h')
    });

    assert.equal(result.status, 'completed_target_duration');
    assert.equal(result.stopReason, 'target_duration_reached');
    assert.equal(result.snapshot.reachedTargetDuration, true);
    assert.equal(result.snapshot.cumulativeElapsedMs, 21600000);
  });
});

test('runSixHourShift stops immediately on fatal auth/billing/rate-limit errors and redacts secrets', async () => {
  await withTempDir(async (runsDir) => {
    const fakeSecret = 'fake_test_credential_value_for_redaction_check';
    let calls = 0;

    const result = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      maxRetries: 3,
      heartbeatMs: 5000,
      registerSignalHandlers: false,
      parentEnv: { GEMINI_API_KEY: fakeSecret },
      sleepFn: async () => ({ aborted: false }),
      runScoutFn: async () => {
        calls += 1;
        const err = new Error(`HTTP 402 billing_error with ${fakeSecret}`);
        err.status = 402;
        throw err;
      }
    });

    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'stopped_fatal');
    assert.equal(result.stopReason, 'fatal_billing_error');
    assert.equal(fs.existsSync(path.join(runsDir, DEFAULT_LOCK_FILE)), false);

    const rawLog = fs.readFileSync(result.logFile, 'utf8');
    assert.equal(rawLog.includes(fakeSecret), false);
    const cp = fs.readFileSync(result.checkpointFile, 'utf8');
    assert.equal(cp.includes(fakeSecret), false);
  });
});

test('runSixHourShift retries transient errors with bounded backoff and recovers cleanly', async () => {
  await withTempDir(async (runsDir) => {
    let attempts = 0;
    const sleeps = [];

    const okResult = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      maxRetries: 2,
      baseBackoffMs: 100,
      registerSignalHandlers: false,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        return { aborted: false };
      },
      runScoutFn: async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('temporary network hiccup');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        return makeFakeScout(makeReservedIssues(), 'OK', 'trace_after_retry')();
      }
    });

    assert.equal(okResult.ok, true);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [100, 200]);

    const events = readJsonl(okResult.logFile);
    assert.equal(events.filter((e) => e.event === 'shift.cycle_retry_scheduled').length, 2);
  });
});

test('runSixHourShift handles abort signal gracefully and prevents duplicate concurrent lock', async () => {
  await withTempDir(async (runsDir) => {
    const lock = acquireOwnedLock(runsDir, DEFAULT_LOCK_FILE, 'holder_run');
    await assert.rejects(
      () =>
        runSixHourShift({
          runsDir,
          durationMs: 10000,
          heartbeatMs: 5000,
          registerSignalHandlers: false,
          runScoutFn: makeFakeScout([])
        }),
      (err) => err && err.code === 'DUPLICATE_RUN'
    );
    lock.release();
    assert.equal(fs.existsSync(path.join(runsDir, DEFAULT_LOCK_FILE)), false);

    const controller = new AbortController();
    const res = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 60000,
      heartbeatMs: 5000,
      registerSignalHandlers: false,
      signal: controller.signal,
      runScoutFn: async () => {
        controller.abort();
        return makeFakeScout(makeReservedIssues())();
      }
    });

    assert.equal(res.status, 'interrupted');
    assert.equal(res.stopReason, 'aborted');
    assert.equal(fs.existsSync(path.join(runsDir, DEFAULT_LOCK_FILE)), false);
  });
});

test('runSixHourShift resumes from checkpoint, skips completed tasks, and finishes remaining work', async () => {
  await withTempDir(async (runsDir) => {
    const taskQueue = [
      { taskId: 'task-1', issue: { key: 'T1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok1' },
      { taskId: 'task-2', issue: { key: 'T2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok2' }
    ];
    const ranTaskIds = [];
    const probeRunner = async ({ taskSpec }) => {
      ranTaskIds.push(taskSpec.taskId);
      return {
        ok: true,
        origin: 'isolated_maintenance_probe',
        fixesSonarIssue: false,
        taskId: taskSpec.taskId,
        tirionStatus: 'tirion_succeeded',
        exitCode: 0,
        durationMs: 5,
        error: null
      };
    };

    const run1 = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout(makeReservedIssues(), 'OK', 'trace_r1'),
      isolatedProbeRunner: probeRunner
    });

    assert.equal(run1.resumed, false);
    assert.deepEqual(ranTaskIds, ['task-1']);

    // Run 2 starts fresh against the same runsDir; even if task-1 is queued again, duplicate prevention skips it.
    const run2 = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout(makeReservedIssues(), 'OK', 'trace_r2'),
      isolatedProbeRunner: probeRunner
    });

    assert.equal(run2.resumed, true);
    assert.equal(run2.snapshot.cyclesCompleted, 2);
    assert.deepEqual(ranTaskIds, ['task-1', 'task-2']);

    const cp = readCheckpoint(run2.checkpointFile);
    assert.equal(cp.cyclesCompleted, 2);
    assert.equal(cp.isolatedProbesSucceeded, 2);

    const events = readJsonl(run2.logFile);
    assert.ok(events.some((e) => e.event === 'shift.recovered'));
  });
});

test('runSixHourShift skips duplicate already-completed task IDs explicitly', async () => {
  await withTempDir(async (runsDir) => {
    const taskSpec = { taskId: 'dup-task-1', issue: { key: 'D1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok' };
    let probeRuns = 0;

    await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue: [taskSpec],
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout([]),
      isolatedProbeRunner: async () => {
        probeRuns += 1;
        return { ok: true, exitCode: 0, durationMs: 1, error: null };
      }
    });

    const dupRun = await runSixHourShift({
      runsDir,
      durationMs: 60000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue: [taskSpec, taskSpec],
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout([]),
      isolatedProbeRunner: async () => {
        probeRuns += 1;
        return { ok: true, exitCode: 0, durationMs: 1, error: null };
      }
    });

    assert.equal(probeRuns, 1);
    const events = readJsonl(dupRun.logFile);
    assert.ok(events.some((e) => e.event === 'shift.task_skipped_duplicate' && e.taskId === 'dup-task-1'));
  });
});

test('runIsolatedTirionProbe cleans up disposable temp workspace even on failure', async () => {
  await withTempDir(async (tmpRootDir) => {
    const probeRes = await runIsolatedTirionProbe({
      taskSpec: {
        taskId: 'iso-clean-1',
        issue: { key: 'ISO-1' },
        proposedSteps: [],
        expectedFile: 'probe.txt',
        expectedContent: 'EXPECTED'
      },
      tirionPath: 'tirion',
      timeoutSeconds: 10,
      parentEnv: {},
      tmpRootDir,
      tirionRunner: async ({ workspaceDir }) => {
        fs.writeFileSync(path.join(workspaceDir, 'probe.txt'), 'EXPECTED', 'utf8');
        return { status: 'tirion_succeeded', exitCode: 0, durationMs: 5, error: null };
      }
    });

    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.fixesSonarIssue, false);
    assert.deepEqual(fs.readdirSync(tmpRootDir), []);

    const failRes = await runIsolatedTirionProbe({
      taskSpec: {
        taskId: 'iso-clean-2',
        issue: { key: 'ISO-2' },
        proposedSteps: [],
        expectedFile: 'probe.txt',
        expectedContent: 'EXPECTED'
      },
      tirionPath: 'tirion',
      timeoutSeconds: 10,
      parentEnv: {},
      tmpRootDir,
      tirionRunner: async () => ({ status: 'tirion_failed', exitCode: 1, durationMs: 5, error: 'boom' })
    });

    assert.equal(failRes.ok, false);
    assert.deepEqual(fs.readdirSync(tmpRootDir), []);
  });
});

test('index.js parses --shift flags and refuses --allow-reserved-targets in shift mode', async () => {
  const opts = parseArgs(['--shift', '--hours', '6', '--interval-ms', '900000', '--max-cycles', '2', '--isolated-tirion']);
  assert.equal(opts.mode, 'shift');
  assert.equal(opts.durationMs, 21600000);
  assert.equal(opts.intervalMs, 900000);
  assert.equal(opts.maxCycles, 2);
  assert.equal(opts.isolatedTirion, true);

  await assert.rejects(
    () => runShiftMode({ allowReservedTargets: true }),
    (err) => err && err.code === 'RESERVED_TARGETS_PROTECTED'
  );
});

test('real OS process interrupt & restart recovery skips completed task and resumes remaining task', async () => {
  await withTempDir(async (runsDir) => {
    const runnerModule = path.resolve(__dirname, '../src/workflow/six-hour-runner.js');
    const script1 = `
      const { runSixHourShift } = require(${JSON.stringify(runnerModule)});
      const taskQueue = [
        { taskId: 'os-task-1', issue: { key: 'O1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok' },
        { taskId: 'os-task-2', issue: { key: 'O2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok' }
      ];
      runSixHourShift({
        runsDir: ${JSON.stringify(runsDir)},
        durationMs: 60000,
        intervalMs: 60000,
        heartbeatMs: 5000,
        allowIsolatedTirionProbe: true,
        taskQueue,
        runScoutFn: async () => ({
          runOutput: { traceId: 'os_trace_1' },
          scoutReport: { projectKey: 'test', total: 2, qualityGate: { status: 'OK' }, prioritizedIssues: [] }
        }),
        isolatedProbeRunner: async ({ taskSpec }) => ({
          ok: true, origin: 'isolated_maintenance_probe', fixesSonarIssue: false,
          taskId: taskSpec.taskId, tirionStatus: 'tirion_succeeded', exitCode: 0, durationMs: 1, error: null
        })
      }).then((r) => {
        console.log('PROC1_DONE:' + JSON.stringify(r.snapshot.cyclesCompleted));
      });
    `;

    const proc1 = spawn(process.execPath, ['-e', script1], { stdio: ['ignore', 'pipe', 'pipe'] });
    const cpPath = path.join(runsDir, 'six-hour-checkpoint.json');
    // Allow extra startup headroom for cold-loading @future-agi/omega-* packages on Windows under parallel tests.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const cp = readCheckpoint(cpPath);
      if (cp && cp.cyclesCompleted >= 1) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    proc1.kill('SIGTERM');
    await new Promise((resolve) => proc1.once('exit', resolve));

    const tasksAfterKill = loadTasks(path.join(runsDir, 'task-state.json'));
    assert.deepEqual(tasksAfterKill.completed, ['os-task-1']);

    // Simulate clean restart (remove stale lock only if Windows hard-terminate bypassed SIGTERM handler).
    const lockPath = path.join(runsDir, DEFAULT_LOCK_FILE);
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);

    const script2 = `
      const { runSixHourShift } = require(${JSON.stringify(runnerModule)});
      const ran = [];
      const taskQueue = [
        { taskId: 'os-task-1', issue: { key: 'O1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok' },
        { taskId: 'os-task-2', issue: { key: 'O2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok' }
      ];
      runSixHourShift({
        runsDir: ${JSON.stringify(runsDir)},
        durationMs: 60000,
        intervalMs: 0,
        heartbeatMs: 5000,
        maxCycles: 1,
        allowIsolatedTirionProbe: true,
        taskQueue,
        runScoutFn: async () => ({
          runOutput: { traceId: 'os_trace_2' },
          scoutReport: { projectKey: 'test', total: 2, qualityGate: { status: 'OK' }, prioritizedIssues: [] }
        }),
        isolatedProbeRunner: async ({ taskSpec }) => {
          ran.push(taskSpec.taskId);
          return {
            ok: true, origin: 'isolated_maintenance_probe', fixesSonarIssue: false,
            taskId: taskSpec.taskId, tirionStatus: 'tirion_succeeded', exitCode: 0, durationMs: 1, error: null
          };
        }
      }).then((r) => {
        console.log('PROC2_RESULT:' + JSON.stringify({ resumed: r.resumed, ran, cycles: r.snapshot.cyclesCompleted }));
      });
    `;

    const proc2Out = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', script2], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.once('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`proc2 failed ${code}: ${err}`))));
    });

    const match = proc2Out.match(/PROC2_RESULT:(.+)/);
    assert.ok(match, `Missing PROC2_RESULT in output: ${proc2Out}`);
    const summary = JSON.parse(match[1]);
    assert.equal(summary.resumed, true);
    assert.deepEqual(summary.ran, ['os-task-2']);
    assert.equal(summary.cycles, 2);
  });
});

test('heartbeat during unfinished cycle preserves lastCompletedCycleIndex and restart resumes interrupted cycle without skipping', async () => {
  await withTempDir(async (runsDir) => {
    const taskQueue = [
      { taskId: 'hb-task-1', issue: { key: 'H1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok1' },
      { taskId: 'hb-task-2', issue: { key: 'H2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok2' },
      { taskId: 'hb-task-3', issue: { key: 'H3' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok3' }
    ];
    const ranTaskIds = [];
    let midCycleHeartbeatObserved = null;
    const runnerModule = path.resolve(__dirname, '../src/workflow/six-hour-runner.js');
    const cpPath = path.join(runsDir, 'six-hour-checkpoint.json');
    const logPath = path.join(runsDir, 'six-hour-shift.jsonl');

    // Child process completes cycle 1, enters cycle 2, waits long enough for heartbeat(s) to fire mid-cycle 2, then gets killed.
    const crashScript = `
      const { runSixHourShift } = require(${JSON.stringify(runnerModule)});
      const taskQueue = ${JSON.stringify(taskQueue)};
      let cycleCount = 0;
      runSixHourShift({
        runsDir: ${JSON.stringify(runsDir)},
        durationMs: 600000,
        intervalMs: 0,
        heartbeatMs: 25,
        allowIsolatedTirionProbe: true,
        taskQueue,
        runScoutFn: async () => {
          cycleCount += 1;
          if (cycleCount === 2) {
            await new Promise((r) => setTimeout(r, 1500));
          }
          return {
            runOutput: { traceId: 'hb_trace_' + cycleCount },
            scoutReport: { projectKey: 'test', total: 2, qualityGate: { status: 'OK' }, prioritizedIssues: [] }
          };
        },
        isolatedProbeRunner: async ({ taskSpec }) => ({
          ok: true, origin: 'isolated_maintenance_probe', fixesSonarIssue: false,
          taskId: taskSpec.taskId, tirionStatus: 'tirion_succeeded', exitCode: 0, durationMs: 1, error: null
        })
      });
    `;

    const proc1 = spawn(process.execPath, ['-e', crashScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Allow extra startup headroom for cold-loading @future-agi/omega-* packages on Windows under parallel tests.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const cp = readCheckpoint(cpPath);
      const events = readJsonl(logPath);
      const hbMidC2 = events.find((e) => e.event === 'shift.heartbeat' && e.activeCycleIndex === 2);
      if (cp && cp.activeCycleIndex === 2 && hbMidC2) {
        midCycleHeartbeatObserved = { cp, hbMidC2 };
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Kill immediately after mid-cycle-2 heartbeat fires.
    proc1.kill('SIGTERM');
    await new Promise((resolve) => proc1.once('exit', resolve));

    assert.ok(midCycleHeartbeatObserved, 'Expected heartbeat to fire during unfinished cycle 2.');
    assert.equal(midCycleHeartbeatObserved.cp.cyclesCompleted, 1);
    assert.equal(midCycleHeartbeatObserved.cp.lastCompletedCycleIndex, 1);
    assert.equal(midCycleHeartbeatObserved.cp.lastCycleIndex, 1);
    assert.equal(midCycleHeartbeatObserved.cp.activeCycleIndex, 2);
    assert.equal(midCycleHeartbeatObserved.hbMidC2.lastCompletedCycleIndex, 1);
    assert.equal(midCycleHeartbeatObserved.hbMidC2.cyclesCompleted, 1);
    assert.ok(midCycleHeartbeatObserved.cp.cumulativeElapsedMs > 0);
    const elapsedBeforeRestart = midCycleHeartbeatObserved.cp.cumulativeElapsedMs;

    // Remove dead-PID lock left by Windows hard SIGTERM.
    const lockPath = path.join(runsDir, DEFAULT_LOCK_FILE);
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);

    // Restart: must resume cycle 2 (hb-task-2), NOT skip to cycle 3 (hb-task-3), and must NOT rerun hb-task-1.
    const resumed = await runSixHourShift({
      runsDir,
      durationMs: 600000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 2,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout(makeReservedIssues(), 'OK', 'hb_trace_resumed'),
      isolatedProbeRunner: async ({ taskSpec }) => {
        ranTaskIds.push(taskSpec.taskId);
        return {
          ok: true, origin: 'isolated_maintenance_probe', fixesSonarIssue: false,
          taskId: taskSpec.taskId, tirionStatus: 'tirion_succeeded', exitCode: 0, durationMs: 1, error: null
        };
      }
    });

    assert.equal(resumed.resumed, true);
    assert.deepEqual(ranTaskIds, ['hb-task-2', 'hb-task-3']);
    assert.equal(resumed.snapshot.cyclesCompleted, 3);
    assert.equal(resumed.snapshot.lastCompletedCycleIndex, 3);
    assert.equal(resumed.snapshot.activeCycleIndex, null);
    assert.ok(resumed.snapshot.cumulativeElapsedMs >= elapsedBeforeRestart);

    const events = readJsonl(resumed.logFile);
    const rec = events.find((e) => e.event === 'shift.recovered');
    assert.ok(rec);
    assert.equal(rec.previousLastCompletedCycleIndex, 1);
    assert.equal(rec.interruptedCycleIndex, 2);

    const tasks = loadTasks(resumed.taskStateFile);
    assert.deepEqual(tasks.completed, ['hb-task-1', 'hb-task-2', 'hb-task-3']);
  });
});

test('legacy checkpoint with bumped lastCycleIndex falls back to cyclesCompleted and avoids duplicate completed tasks', async () => {
  await withTempDir(async (runsDir) => {
    const { saveCheckpoint } = require('../src/utils/checkpoint');
    const { saveTasks } = require('../src/workflow/task-state');

    // Simulate a checkpoint written by the older buggy code where lastCycleIndex jumped to 2 while cyclesCompleted stayed 1.
    saveCheckpoint(path.join(runsDir, 'six-hour-checkpoint.json'), {
      schemaVersion: 1,
      status: 'running',
      runId: 'legacy_bug_run',
      originalStartedAt: '2026-12-22T00:00:00.000Z',
      sessionStartedAt: '2026-12-22T00:00:00.000Z',
      cumulativeElapsedMs: 10000,
      cyclesCompleted: 1,
      lastCycleIndex: 2
    });
    saveTasks({ completed: ['leg-task-1'], active: {} }, path.join(runsDir, 'task-state.json'));

    const taskQueue = [
      { taskId: 'leg-task-1', issue: { key: 'L1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok1' },
      { taskId: 'leg-task-2', issue: { key: 'L2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok2' }
    ];
    const ran = [];

    const res = await runSixHourShift({
      runsDir,
      durationMs: 600000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout([]),
      isolatedProbeRunner: async ({ taskSpec }) => {
        ran.push(taskSpec.taskId);
        return { ok: true, exitCode: 0, durationMs: 1, error: null };
      }
    });

    assert.deepEqual(ran, ['leg-task-2']);
    assert.equal(res.snapshot.cyclesCompleted, 2);
    assert.equal(res.snapshot.lastCompletedCycleIndex, 2);
    assert.equal(res.snapshot.cumulativeElapsedMs >= 10000, true);
  });
});

test('normal completed-cycle restart advances cleanly and never repeats already-completed task IDs', async () => {
  await withTempDir(async (runsDir) => {
    const taskQueue = [
      { taskId: 'norm-1', issue: { key: 'N1' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok1' },
      { taskId: 'norm-2', issue: { key: 'N2' }, proposedSteps: [], expectedFile: 'p.txt', expectedContent: 'ok2' }
    ];
    const ran = [];
    const probeRunner = async ({ taskSpec }) => {
      ran.push(taskSpec.taskId);
      return { ok: true, exitCode: 0, durationMs: 1, error: null };
    };

    const r1 = await runSixHourShift({
      runsDir,
      durationMs: 600000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout([]),
      isolatedProbeRunner: probeRunner
    });

    assert.equal(r1.snapshot.lastCompletedCycleIndex, 1);
    assert.equal(r1.snapshot.activeCycleIndex, null);

    const r2 = await runSixHourShift({
      runsDir,
      durationMs: 600000,
      intervalMs: 0,
      heartbeatMs: 5000,
      maxCycles: 1,
      allowIsolatedTirionProbe: true,
      taskQueue,
      registerSignalHandlers: false,
      runScoutFn: makeFakeScout([]),
      isolatedProbeRunner: probeRunner
    });

    assert.equal(r2.resumed, true);
    assert.equal(r2.snapshot.lastCompletedCycleIndex, 2);
    assert.equal(r2.snapshot.activeCycleIndex, null);
    assert.deepEqual(ran, ['norm-1', 'norm-2']);
  });
});

