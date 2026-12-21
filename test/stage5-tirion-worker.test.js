'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  WORKER_STATES,
  TirionWorkerError,
  buildAllowedEnv,
  validateWorkspace,
  buildTirionArgs,
  buildIssuePrompt,
  runTirionFix
} = require('../src/agents/tirion-worker');
const { loadTasks, saveTasks, markTaskCompleted } = require('../src/workflow/task-state');

const SECRET_TOKEN = 'squ_stage5_secret_never_leak_54321';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-stage5-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function createFakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdinData = '';
  child.stdinEnded = false;
  child.killedSignals = [];
  child.stdin.end = (data) => {
    if (data !== undefined) child.stdinData += String(data);
    child.stdinEnded = true;
  };
  child.kill = (sig) => {
    child.killedSignals.push(sig);
    return true;
  };
  return child;
}

function makeIssue(key = 'SONAR-101') {
  return {
    key,
    type: 'BUG',
    severity: 'CRITICAL',
    status: 'OPEN',
    component: 'src/sample.js',
    message: 'Handle null reference safely',
    metadata: { line: 17, rule: 'javascript:S2259' }
  };
}

test('buildTirionArgs sets approved security flags and excludes unsafe flags', () => {
  const args = buildTirionArgs({ workspaceDir: 'C:\\repo\\app', timeoutSeconds: 120 });
  assert.deepEqual(args, [
    '--cd', 'C:\\repo\\app',
    '--in-process',
    '--mode', 'build',
    '--access', 'workspace',
    '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask',
    '--no-subagents',
    '--no-memory-auto-save',
    '--timeout', '120',
    '--format', 'result-json',
    '--prompt', '-'
  ]);
  assert.equal(args.includes('--allow-network'), false);
  assert.equal(args.includes('full'), false);
});

test('buildAllowedEnv strictly allowlists env vars and strips secrets', () => {
  const env = buildAllowedEnv(
    {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\demo',
      SONARQUBE_TOKEN: SECRET_TOKEN,
      OPENAI_API_KEY: 'sk-secret',
      CUSTOM_PASSWORD: 'pw',
      AUTHORIZATION: `Bearer ${SECRET_TOKEN}`,
      UNLISTED_VAR: 'should-not-leak'
    },
    ['PATH', 'USERPROFILE', 'SONARQUBE_TOKEN', 'OPENAI_API_KEY'],
    'win32'
  );

  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.USERPROFILE, 'C:\\Users\\demo');
  assert.equal('SONARQUBE_TOKEN' in env, false);
  assert.equal('OPENAI_API_KEY' in env, false);
  assert.equal('CUSTOM_PASSWORD' in env, false);
  assert.equal('AUTHORIZATION' in env, false);
  assert.equal('UNLISTED_VAR' in env, false);
});

test('validateWorkspace enforces real-path containment and rejects escapes', async () => {
  await withTempDir((dir) => {
    const allowedRoot = path.join(dir, 'root');
    const inside = path.join(allowedRoot, 'project');
    const outside = path.join(dir, 'root-sibling');
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const valid = validateWorkspace(inside, allowedRoot);
    assert.equal(fs.realpathSync(valid.workspaceDir), fs.realpathSync(inside));

    assert.throws(
      () => validateWorkspace(outside, allowedRoot),
      (err) => err instanceof TirionWorkerError && err.code === 'WORKSPACE_ESCAPE'
    );

    const filePath = path.join(allowedRoot, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'x', 'utf8');
    assert.throws(
      () => validateWorkspace(filePath, allowedRoot),
      (err) => err instanceof TirionWorkerError && err.code === 'INVALID_WORKSPACE'
    );

    // Symlink/junction escape check (use junction on Windows if symlink is blocked by EPERM)
    const linkPath = path.join(allowedRoot, 'escape-link');
    let linkCreated = false;
    try {
      fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch (_) {
      linkCreated = false;
    }
    if (linkCreated) {
      assert.throws(
        () => validateWorkspace(linkPath, allowedRoot),
        (err) => err instanceof TirionWorkerError && err.code === 'WORKSPACE_ESCAPE'
      );
    }
  });
});

test('buildIssuePrompt rejects secret leakage and oversized prompts', () => {
  const issue = makeIssue();
  const prompt = buildIssuePrompt({
    issue,
    proposedSteps: ['Check null guard'],
    workspaceDir: 'C:\\repo',
    secrets: [SECRET_TOKEN]
  });
  assert.equal(prompt.includes('SONAR-101'), true);
  assert.equal(prompt.includes(SECRET_TOKEN), false);

  assert.throws(
    () =>
      buildIssuePrompt({
        issue: { ...issue, message: `bad ${SECRET_TOKEN}` },
        workspaceDir: 'C:\\repo',
        secrets: [SECRET_TOKEN]
      }),
    (err) => err instanceof TirionWorkerError && err.code === 'SECRET_IN_PROMPT'
  );

  assert.throws(
    () =>
      buildIssuePrompt({
        issue: { ...issue, message: 'Authorization: Bearer abc123' },
        workspaceDir: 'C:\\repo'
      }),
    (err) => err instanceof TirionWorkerError && err.code === 'SECRET_IN_PROMPT'
  );

  assert.throws(
    () =>
      buildIssuePrompt({
        issue,
        workspaceDir: 'C:\\repo',
        maxPromptBytes: 32
      }),
    (err) => err instanceof TirionWorkerError && err.code === 'PROMPT_TOO_LARGE'
  );
});

test('successful Tirion execution records tirion_succeeded, captures redacted output, and never marks completed', async () => {
  await withTempDir(async (dir) => {
    const runsDir = path.join(dir, 'runs');
    const taskStateFile = path.join(runsDir, 'task-state.json');
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });

    let capturedSpawn = null;
    const result = await runTirionFix({
      issue: makeIssue('SONAR-200'),
      proposedSteps: ['Add null check in src/sample.js'],
      workspaceDir: workspace,
      allowedRootDir: workspace,
      taskStateFile,
      runsDir,
      parentEnv: {
        PATH: 'C:\\Windows\\System32',
        SONARQUBE_TOKEN: SECRET_TOKEN,
        EXTRA_SECRET: 'do-not-pass'
      },
      spawnImpl: (cmd, args, opts) => {
        const child = createFakeChild();
        capturedSpawn = { cmd, args, opts, child };
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from(`Fixed! note=${SECRET_TOKEN}`));
          child.stderr.emit('data', Buffer.from('Authorization: Bearer should-redact'));
          child.emit('close', 0, null);
        });
        return child;
      }
    });

    assert.equal(capturedSpawn.opts.shell, false);
    assert.equal(capturedSpawn.opts.cwd, fs.realpathSync(workspace));
    assert.equal('SONARQUBE_TOKEN' in capturedSpawn.opts.env, false);
    assert.equal('EXTRA_SECRET' in capturedSpawn.opts.env, false);
    assert.equal(capturedSpawn.child.stdinEnded, true);
    assert.equal(capturedSpawn.child.stdinData.includes('SONAR-200'), true);
    assert.equal(capturedSpawn.child.stdinData.includes(SECRET_TOKEN), false);

    assert.equal(result.status, WORKER_STATES.TIRION_SUCCEEDED);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.retryable, false);
    assert.equal(result.durationMs >= 0, true);
    assert.equal(result.stdout.includes(SECRET_TOKEN), false);
    assert.equal(result.stdout.includes('[REDACTED]'), true);
    assert.equal(result.stderr.includes('should-redact'), false);

    const savedState = loadTasks(taskStateFile);
    assert.deepEqual(savedState.completed, []);
    assert.equal(savedState.active['SONAR-200'].status, WORKER_STATES.TIRION_SUCCEEDED);

    const logContent = fs.readFileSync(path.join(runsDir, 'tirion-worker.jsonl'), 'utf8');
    assert.equal(logContent.includes(SECRET_TOKEN), false);
    const events = logContent.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(events.map((e) => e.event), ['tirion.started', 'tirion.succeeded']);
  });
});

test('non-zero exit codes map to tirion_failed with retryable=true only for exit code 75', async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, 'ws');
    fs.mkdirSync(workspace, { recursive: true });

    for (const [code, expectedRetryable] of [[1, false], [2, false], [3, false], [75, true]]) {
      const res = await runTirionFix({
        issue: makeIssue(`EXIT-${code}`),
        workspaceDir: workspace,
        spawnImpl: () => {
          const child = createFakeChild();
          setImmediate(() => {
            child.stderr.emit('data', Buffer.from(`exit ${code}`));
            child.emit('close', code, null);
          });
          return child;
        }
      });
      assert.equal(res.status, WORKER_STATES.TIRION_FAILED);
      assert.equal(res.exitCode, code);
      assert.equal(res.retryable, expectedRetryable);
    }
  });
});

test('timeout triggers termination and Windows taskkill process-tree cleanup', async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, 'ws');
    fs.mkdirSync(workspace, { recursive: true });

    const spawnCalls = [];
    let mainChild;

    const result = await runTirionFix({
      issue: makeIssue('TIMEOUT-1'),
      workspaceDir: workspace,
      platform: 'win32',
      timeoutSeconds: 1,
      watchdogTimeoutMs: 30,
      spawnImpl: (cmd, args) => {
        spawnCalls.push({ cmd, args });
        if (cmd === 'taskkill') {
          const killer = createFakeChild({ pid: 9999 });
          setImmediate(() => mainChild.emit('close', 143, 'SIGTERM'));
          return killer;
        }
        mainChild = createFakeChild({ pid: 7777 });
        return mainChild;
      }
    });

    assert.equal(result.status, WORKER_STATES.TIRION_FAILED);
    assert.equal(result.timedOut, true);
    assert.equal(result.retryable, false);
    assert.deepEqual(mainChild.killedSignals, ['SIGTERM']);
    const killCall = spawnCalls.find((c) => c.cmd === 'taskkill');
    assert.deepEqual(killCall.args, ['/PID', '7777', '/T', '/F']);
  });
});

test('stdout and stderr buffers truncate cleanly at maxOutputBytes', async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, 'ws');
    fs.mkdirSync(workspace, { recursive: true });

    const res = await runTirionFix({
      issue: makeIssue('BUF-1'),
      workspaceDir: workspace,
      maxOutputBytes: 16,
      spawnImpl: () => {
        const child = createFakeChild();
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'));
          child.stderr.emit('data', Buffer.from('abcdefghijklmnopqrstuvwxyz0123456789'));
          child.emit('close', 0, null);
        });
        return child;
      }
    });

    assert.equal(res.stdoutTruncated, true);
    assert.equal(res.stderrTruncated, true);
    assert.equal(Buffer.byteLength(res.stdout, 'utf8'), 16);
    assert.equal(Buffer.byteLength(res.stderr, 'utf8'), 16);
    assert.equal(res.stdoutTotalBytes, 36);
    assert.equal(res.stderrTotalBytes, 36);
  });
});

test('restart safety prevents duplicate or automatic reruns across all non-runnable states', async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, 'ws');
    fs.mkdirSync(workspace, { recursive: true });

    const blockedStates = [
      WORKER_STATES.IN_PROGRESS,
      WORKER_STATES.TIRION_SUCCEEDED,
      WORKER_STATES.TIRION_FAILED,
      WORKER_STATES.TESTS_PASSED,
      WORKER_STATES.TESTS_FAILED,
      WORKER_STATES.SONAR_VERIFIED,
      WORKER_STATES.AWAITING_HUMAN_REVIEW
    ];

    for (const status of blockedStates) {
      const taskStateFile = path.join(dir, `${status}.json`);
      saveTasks({ completed: [], active: { 'DUP-1': { status } } }, taskStateFile);
      let spawned = false;
      await assert.rejects(
        () =>
          runTirionFix({
            issue: makeIssue('DUP-1'),
            workspaceDir: workspace,
            taskStateFile,
            spawnImpl: () => {
              spawned = true;
              return createFakeChild();
            }
          }),
        (err) => err instanceof TirionWorkerError && err.code === 'TASK_ALREADY_ATTEMPTED' && err.state === status
      );
      assert.equal(spawned, false);
    }

    const doneFile = path.join(dir, 'completed.json');
    const doneState = loadTasks(doneFile);
    markTaskCompleted('DONE-1', doneState);
    saveTasks(doneState, doneFile);
    await assert.rejects(
      () =>
        runTirionFix({
          issue: makeIssue('DONE-1'),
          workspaceDir: workspace,
          taskStateFile: doneFile,
          spawnImpl: () => {
            throw new Error('must not spawn for completed task');
          }
        }),
      (err) => err instanceof TirionWorkerError && err.code === 'TASK_ALREADY_COMPLETED'
    );
  });
});

test('single-flight execution guard rejects concurrent Tirion runs', async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, 'ws');
    fs.mkdirSync(workspace, { recursive: true });

    let firstChild;
    const firstPromise = runTirionFix({
      issue: makeIssue('CONC-1'),
      workspaceDir: workspace,
      spawnImpl: () => {
        firstChild = createFakeChild();
        return firstChild;
      }
    });

    await assert.rejects(
      () =>
        runTirionFix({
          issue: makeIssue('CONC-2'),
          workspaceDir: workspace,
          spawnImpl: () => {
            throw new Error('must not spawn concurrently');
          }
        }),
      (err) => err instanceof TirionWorkerError && err.code === 'CONCURRENT_RUN'
    );

    firstChild.emit('close', 0, null);
    const firstResult = await firstPromise;
    assert.equal(firstResult.status, WORKER_STATES.TIRION_SUCCEEDED);
  });
});
