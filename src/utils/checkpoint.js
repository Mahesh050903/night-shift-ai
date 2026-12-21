'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const toTimestamp = () => new Date().toISOString();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeTempPath(filePath) {
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  return `${filePath}.${suffix}`;
}

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = makeTempPath(filePath);
  let fd;

  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeFileSync(fd, data, { encoding: 'utf8' });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        // Ignore close error while handling original failure.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      // Ignore cleanup error if temp file was never created or already moved.
    }
    throw err;
  }
}

function saveCheckpoint(filePath, stateObj) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('filePath must be a non-empty string');
  }
  if (!isPlainObject(stateObj)) {
    throw new TypeError('stateObj must be a plain object');
  }

  const data = JSON.stringify({ ...stateObj, _ts: toTimestamp() }, null, 2);
  atomicWrite(filePath, data);
}

function readCheckpoint(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('filePath must be a non-empty string');
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, { encoding: 'utf8' });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return null;
    }
    throw err;
  }

  return isPlainObject(parsed) ? parsed : null;
}

module.exports = {
  saveCheckpoint,
  readCheckpoint
};
