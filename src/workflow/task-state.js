'use strict';

const path = require('path');
const { saveCheckpoint, readCheckpoint } = require('../utils/checkpoint');

const TASKS_FILE = path.join(__dirname, '../../runs/task-state.json');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCompleted(completed) {
  if (Array.isArray(completed)) {
    return Array.from(new Set(completed));
  }
  if (completed instanceof Set) {
    return Array.from(completed);
  }
  return [];
}

function normalizeState(raw) {
  if (!isPlainObject(raw)) {
    return { completed: [], active: {} };
  }
  return {
    ...raw,
    completed: normalizeCompleted(raw.completed),
    active: isPlainObject(raw.active) ? { ...raw.active } : {}
  };
}

function loadTasks(filePath = TASKS_FILE) {
  const loaded = readCheckpoint(filePath);
  return normalizeState(loaded);
}

function saveTasks(state, filePath = TASKS_FILE) {
  const normalized = normalizeState(state);
  saveCheckpoint(filePath, normalized);
  return normalized;
}

function isTaskCompleted(taskId, state) {
  if (!isPlainObject(state)) return false;
  if (Array.isArray(state.completed)) {
    return state.completed.includes(taskId);
  }
  if (state.completed instanceof Set) {
    return state.completed.has(taskId);
  }
  return false;
}

function markTaskCompleted(taskId, state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be a plain object');
  }
  state.completed = normalizeCompleted(state.completed);
  if (state.completed.includes(taskId)) {
    return false;
  }
  state.completed.push(taskId);
  return true;
}

module.exports = {
  loadTasks,
  saveTasks,
  isTaskCompleted,
  markTaskCompleted
};
