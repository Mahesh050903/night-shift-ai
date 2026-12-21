'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_RUNS_DIR = path.join(__dirname, '../../runs');

function ensureRunsDir(dir = DEFAULT_RUNS_DIR) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveLogFile(dir, filename) {
  if (typeof filename !== 'string' || filename.trim() === '') {
    throw new TypeError('filename must be a non-empty string');
  }
  const baseDir = path.resolve(dir);
  const resolved = path.resolve(baseDir, filename);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('filename must resolve inside the runs directory');
  }
  return resolved;
}

function logJSONL(filename, obj, runsDir = DEFAULT_RUNS_DIR) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('obj must be a plain object');
  }
  const dir = ensureRunsDir(runsDir);
  const file = resolveLogFile(dir, filename);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const logEntry = JSON.stringify({ ...obj, ts: new Date().toISOString() }) + '\n';
  fs.appendFileSync(file, logEntry, { encoding: 'utf8' });
}

module.exports = { logJSONL };
