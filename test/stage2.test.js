'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { saveCheckpoint, readCheckpoint } = require('../src/utils/checkpoint');
const {
  loadTasks,
  saveTasks,
  isTaskCompleted,
  markTaskCompleted
} = require('../src/workflow/task-state');
const { logJSONL } = require('../src/utils/jsonl-logger');

const REPO_TASKS_FILE = path.join(__dirname, '../runs/task-state.json');

function snapshotFileState(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, sha256: null };
  return {
    exists: true,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
  };
}

const INITIAL_REPO_TASKS_SNAPSHOT = snapshotFileState(REPO_TASKS_FILE);

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value;
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-stage2-'));
}

function withTempDir(fn) {
  const dir = createTempDir();
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('checkpoint.js does not leak global.toTimestamp on require', () => {
  const hadGlobal = Object.prototype.hasOwnProperty.call(global, 'toTimestamp');
  const previousValue = global.toTimestamp;
  const checkpointPath = require.resolve('../src/utils/checkpoint');
  const previousModule = require.cache[checkpointPath];

  try {
    delete global.toTimestamp;
    delete require.cache[checkpointPath];
    require(checkpointPath);
    assert.equal(Object.prototype.hasOwnProperty.call(global, 'toTimestamp'), false);
    assert.equal(global.toTimestamp, undefined);
  } finally {
    if (previousModule) {
      require.cache[checkpointPath] = previousModule;
    }
    if (hadGlobal) {
      global.toTimestamp = previousValue;
    } else {
      delete global.toTimestamp;
    }
  }
});

test('saveCheckpoint creates missing parent directories and round-trips with ISO _ts', () => {
  withTempDir((dir) => {
    const target = path.join(dir, 'nested', 'deep', 'state.json');
    saveCheckpoint(target, { step: 2, completed: ['task-1'] });

    const loaded = readCheckpoint(target);
    assert.deepEqual(loaded.completed, ['task-1']);
    assert.equal(loaded.step, 2);
    assert.equal(isValidIsoTimestamp(loaded._ts), true);

    const files = fs.readdirSync(path.dirname(target));
    assert.deepEqual(files, ['state.json']);
  });
});

test('saveCheckpoint atomically overwrites existing file and leaves no temp files', () => {
  withTempDir((dir) => {
    const target = path.join(dir, 'checkpoint.json');
    saveCheckpoint(target, { version: 1, completed: ['a'] });
    saveCheckpoint(target, { version: 2, completed: ['a', 'b'] });

    const loaded = readCheckpoint(target);
    assert.equal(loaded.version, 2);
    assert.deepEqual(loaded.completed, ['a', 'b']);

    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['checkpoint.json']);
  });
});

test('saveCheckpoint cleans up temp file and preserves original checkpoint when rename fails', () => {
  withTempDir((dir) => {
    const target = path.join(dir, 'checkpoint.json');
    saveCheckpoint(target, { version: 1, completed: ['keep-me'] });

    const originalRenameSync = fs.renameSync;
    fs.renameSync = () => {
      const err = new Error('simulated rename failure');
      err.code = 'EIO';
      throw err;
    };

    try {
      assert.throws(() => saveCheckpoint(target, { version: 2, completed: ['lost'] }), /simulated rename failure/);
    } finally {
      fs.renameSync = originalRenameSync;
    }

    const loaded = readCheckpoint(target);
    assert.equal(loaded.version, 1);
    assert.deepEqual(loaded.completed, ['keep-me']);

    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['checkpoint.json']);
  });
});

test('readCheckpoint handles missing, corrupt, non-object JSON, and orphaned .tmp files', () => {
  withTempDir((dir) => {
    assert.equal(readCheckpoint(path.join(dir, 'does-not-exist.json')), null);

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{"completed": ["t1"', 'utf8');
    assert.equal(readCheckpoint(corruptPath), null);

    const nonObjectPath = path.join(dir, 'array.json');
    fs.writeFileSync(nonObjectPath, '["not", "an", "object"]', 'utf8');
    assert.equal(readCheckpoint(nonObjectPath), null);

    const nullJsonPath = path.join(dir, 'null.json');
    fs.writeFileSync(nullJsonPath, 'null', 'utf8');
    assert.equal(readCheckpoint(nullJsonPath), null);

    const validPath = path.join(dir, 'valid.json');
    saveCheckpoint(validPath, { completed: ['ok'] });
    fs.writeFileSync(`${validPath}.123.tmp`, '{"partial":', 'utf8');
    const loaded = readCheckpoint(validPath);
    assert.deepEqual(loaded.completed, ['ok']);
  });
});

test('readCheckpoint rethrows unexpected filesystem errors instead of returning null', () => {
  withTempDir((dir) => {
    assert.throws(
      () => readCheckpoint(dir),
      (err) => err && err.code === 'EISDIR'
    );
  });
});

test('saveCheckpoint rejects invalid filePath and non-object stateObj', () => {
  withTempDir((dir) => {
    assert.throws(() => saveCheckpoint('', {}), TypeError);
    assert.throws(() => saveCheckpoint(path.join(dir, 'bad.json'), null), TypeError);
    assert.throws(() => saveCheckpoint(path.join(dir, 'bad.json'), ['a']), TypeError);
    assert.throws(() => saveCheckpoint(path.join(dir, 'bad.json'), 'text'), TypeError);
  });
});

test('loadTasks returns normalized array state when checkpoint is missing', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'task-state.json');
    const state = loadTasks(file);
    assert.equal(Array.isArray(state.completed), true);
    assert.deepEqual(state, { completed: [], active: {} });
  });
});

test('task completion survives save, reload, and restart and prevents duplicate entries', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'task-state.json');
    const initial = loadTasks(file);

    assert.equal(isTaskCompleted('SONAR-1', initial), false);
    assert.equal(markTaskCompleted('SONAR-1', initial), true);
    assert.equal(markTaskCompleted('SONAR-1', initial), false);
    assert.equal(markTaskCompleted('SONAR-2', initial), true);
    assert.deepEqual(initial.completed, ['SONAR-1', 'SONAR-2']);

    saveTasks(initial, file);

    // Simulate process restart by clearing task-state from require cache.
    const taskStatePath = require.resolve('../src/workflow/task-state');
    delete require.cache[taskStatePath];
    const restarted = require(taskStatePath);

    const reloaded = restarted.loadTasks(file);
    assert.equal(Array.isArray(reloaded.completed), true);
    assert.deepEqual(reloaded.completed, ['SONAR-1', 'SONAR-2']);
    assert.equal(restarted.isTaskCompleted('SONAR-1', reloaded), true);
    assert.equal(restarted.isTaskCompleted('SONAR-2', reloaded), true);
    assert.equal(restarted.isTaskCompleted('SONAR-3', reloaded), false);
    assert.equal(restarted.markTaskCompleted('SONAR-1', reloaded), false);
    assert.deepEqual(reloaded.completed, ['SONAR-1', 'SONAR-2']);
  });
});

test('legacy Set and corrupted completed object are handled safely without data loss or throws', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'task-state.json');
    const legacyState = { completed: new Set(['S-1', 'S-2']), active: { 'S-3': 'running' } };

    assert.equal(isTaskCompleted('S-1', legacyState), true);
    assert.equal(isTaskCompleted('S-3', legacyState), false);

    const saved = saveTasks(legacyState, file);
    assert.equal(Array.isArray(saved.completed), true);
    assert.deepEqual(saved.completed, ['S-1', 'S-2']);

    const rawDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(rawDisk.completed, ['S-1', 'S-2']);

    const reloaded = loadTasks(file);
    assert.deepEqual(reloaded.completed, ['S-1', 'S-2']);
    assert.deepEqual(reloaded.active, { 'S-3': 'running' });
    assert.equal(isTaskCompleted('S-2', reloaded), true);

    // Corrupted shape previously produced by JSON.stringify(new Set(...))
    const brokenState = { completed: {}, active: {} };
    assert.equal(isTaskCompleted('S-1', brokenState), false);
    assert.equal(markTaskCompleted('S-4', brokenState), true);
    assert.deepEqual(brokenState.completed, ['S-4']);

    // Mutating a Set state via markTaskCompleted converts it cleanly to an Array
    const setState = { completed: new Set(['S-10']), active: {} };
    assert.equal(markTaskCompleted('S-10', setState), false);
    assert.equal(markTaskCompleted('S-11', setState), true);
    assert.deepEqual(setState.completed, ['S-10', 'S-11']);
  });
});

test('logJSONL writes and appends valid JSONL entries with ISO timestamps and blocks traversal', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    logJSONL('events.jsonl', { event: 'start', taskId: 'S-1' }, runsDir);
    logJSONL('events.jsonl', { event: 'done', taskId: 'S-1', ts: 'invalid-override' }, runsDir);

    const content = fs.readFileSync(path.join(runsDir, 'events.jsonl'), 'utf8');
    const lines = content.trimEnd().split('\n');
    assert.equal(lines.length, 2);

    const first = JSON.parse(lines[0]);
    const second = JSON.parse(lines[1]);

    assert.equal(first.event, 'start');
    assert.equal(first.taskId, 'S-1');
    assert.equal(isValidIsoTimestamp(first.ts), true);

    assert.equal(second.event, 'done');
    assert.equal(second.taskId, 'S-1');
    assert.equal(isValidIsoTimestamp(second.ts), true);

    assert.throws(() => logJSONL('../outside.jsonl', { event: 'bad' }, runsDir), /inside the runs directory/);
    assert.throws(() => logJSONL('events.jsonl', null, runsDir), TypeError);
  });
});

test('tests do not create or modify workspace runs/task-state.json', () => {
  assert.deepEqual(snapshotFileState(REPO_TASKS_FILE), INITIAL_REPO_TASKS_SNAPSHOT);
});
