'use strict';

const fs = require('fs');
const path = require('path');
const { readCheckpoint } = require('../utils/checkpoint');
const { loadTasks } = require('../workflow/task-state');
const { STATES, reconcileLogEvents } = require('../workflow/state-machine');

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return '';
    throw err;
  }
}

function resolveInsideDir(baseDir, filename) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new TypeError('filename must be a non-empty string.');
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, filename);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('Report filename must resolve inside the runs directory.');
  }
  return resolved;
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function buildMorningReportData({
  runsDir,
  taskStateFile = path.join(runsDir, 'task-state.json'),
  checkpointFile = null,
  scoutCheckpointFile = path.join(runsDir, 'scout-checkpoint.json'),
  sixHourCheckpointFile = path.join(runsDir, 'six-hour-checkpoint.json'),
  logFiles = ['six-hour-shift.jsonl', 'coordinator.jsonl', 'night-shift.jsonl', 'tirion-worker.jsonl', 'verification.jsonl']
}) {
  const state = loadTasks(taskStateFile);
  let checkpoint = null;
  let checkpointSource = null;

  if (checkpointFile) {
    checkpoint = readCheckpoint(checkpointFile);
    checkpointSource = checkpoint ? path.basename(checkpointFile) : null;
  } else {
    checkpoint = readCheckpoint(scoutCheckpointFile);
    if (checkpoint) {
      checkpointSource = path.basename(scoutCheckpointFile);
    } else {
      checkpoint = readCheckpoint(sixHourCheckpointFile);
      if (checkpoint) {
        checkpointSource = path.basename(sixHourCheckpointFile);
      }
    }
  }

  const allEvents = [];
  let corruptLogLines = 0;

  for (const name of logFiles) {
    const logPath = resolveInsideDir(runsDir, name);
    const content = readTextIfExists(logPath);
    if (!content) continue;
    const reconciled = reconcileLogEvents(state, content);
    corruptLogLines += reconciled.corruptLines;
    for (const ev of reconciled.events) {
      allEvents.push(ev);
    }
  }

  const timestamps = allEvents
    .map((e) => (typeof e.ts === 'string' ? Date.parse(e.ts) : Number.NaN))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);

  const shiftStart = timestamps.length > 0 ? new Date(timestamps[0]).toISOString() : null;
  const shiftFinish = timestamps.length > 0 ? new Date(timestamps[timestamps.length - 1]).toISOString() : null;
  const elapsedMs = timestamps.length >= 2 ? timestamps[timestamps.length - 1] - timestamps[0] : null;

  const activeEntries = Object.entries(state.active || {});
  const attempted = activeEntries.map(([key, rec]) => ({ key, status: rec && rec.status ? rec.status : 'unknown' }));
  const tirionSucceeded = activeEntries
    .filter(([, rec]) => rec && (rec.status === STATES.TIRION_SUCCEEDED || rec.exitCode === 0))
    .map(([key]) => key);
  const tirionFailed = activeEntries
    .filter(([, rec]) => rec && rec.status === STATES.TIRION_FAILED)
    .map(([key]) => key);
  const testsPassed = activeEntries
    .filter(([, rec]) => rec && rec.testResult && rec.testResult.passed === true)
    .map(([key]) => key);
  const testsFailed = activeEntries
    .filter(([, rec]) => rec && rec.status === STATES.TESTS_FAILED)
    .map(([key]) => key);
  const sonarVerified = activeEntries
    .filter(([, rec]) => rec && rec.sonarResult && rec.sonarResult.issueOutcome === 'fixed' && rec.sonarResult.freshnessVerified === true && rec.sonarResult.qualityGateStatus === 'OK')
    .map(([key]) => key);
  const awaitingHumanReview = activeEntries
    .filter(([, rec]) => rec && rec.status === STATES.AWAITING_HUMAN_REVIEW)
    .map(([key]) => key);
  const humanApproved = activeEntries
    .filter(([, rec]) => rec && rec.humanApproval && rec.humanApproval.approved === true)
    .map(([key]) => key);
  const failedOrInconclusive = activeEntries
    .filter(([, rec]) =>
      rec &&
      [
        STATES.TIRION_FAILED,
        STATES.TESTS_FAILED,
        STATES.SONAR_VERIFICATION_FAILED,
        STATES.SONAR_VERIFICATION_INCONCLUSIVE,
        STATES.QUALITY_GATE_FAILED,
        STATES.IN_PROGRESS
      ].includes(rec.status)
    )
    .map(([key, rec]) => ({
      issueKey: key,
      status: rec.status,
      reason: (rec.sonarResult && rec.sonarResult.reason) || rec.error || null
    }));

  const recoveryEvents = allEvents.filter(
    (e) => typeof e.event === 'string' && e.event.includes('recover')
  );
  // Only fall back to six-hour shift events when not reading a Stage 4/7 scout-checkpoint.json
  // to avoid mixing metadata across separate runs.
  const canUseShiftScoutFallback = checkpointSource !== 'scout-checkpoint.json';
  const scoutCompletedEvents = canUseShiftScoutFallback
    ? allEvents.filter((e) => e && e.event === 'shift.scout_completed')
    : [];
  const checkpointRunId = checkpoint && typeof checkpoint.runId === 'string' ? checkpoint.runId : null;
  const matchingRunScoutEvents = checkpointRunId
    ? scoutCompletedEvents.filter((e) => e.runId === checkpointRunId)
    : scoutCompletedEvents;
  const latestScoutEvent = matchingRunScoutEvents.length > 0
    ? matchingRunScoutEvents[matchingRunScoutEvents.length - 1]
    : (checkpointRunId ? null : (scoutCompletedEvents[scoutCompletedEvents.length - 1] || null));

  const projectKey = checkpoint && typeof checkpoint.projectKey === 'string'
    ? checkpoint.projectKey
    : null;
  const qualityGateStatus = checkpoint && checkpoint.qualityGate && typeof checkpoint.qualityGate.status === 'string'
    ? checkpoint.qualityGate.status
    : checkpoint && typeof checkpoint.lastQualityGateStatus === 'string'
      ? checkpoint.lastQualityGateStatus
      : latestScoutEvent && typeof latestScoutEvent.qualityGateStatus === 'string'
        ? latestScoutEvent.qualityGateStatus
        : null;
  const issuesDiscovered = checkpoint && Number.isInteger(checkpoint.total)
    ? checkpoint.total
    : checkpoint && Number.isInteger(checkpoint.lastTotalIssues)
      ? checkpoint.lastTotalIssues
      : latestScoutEvent && Number.isInteger(latestScoutEvent.totalIssues)
        ? latestScoutEvent.totalIssues
        : 0;

  return {
    generatedAt: new Date().toISOString(),
    checkpointSource,
    projectKey,
    shiftStart,
    shiftFinish,
    elapsedMs,
    elapsedFormatted: elapsedMs !== null ? formatDurationMs(elapsedMs) : 'unknown',
    qualityGateStatus,
    counts: {
      issuesDiscovered,
      attempted: attempted.length,
      tirionSucceeded: tirionSucceeded.length,
      tirionFailed: tirionFailed.length,
      testsPassed: testsPassed.length,
      testsFailed: testsFailed.length,
      sonarVerified: sonarVerified.length,
      awaitingHumanReview: awaitingHumanReview.length,
      humanApproved: humanApproved.length,
      completed: Array.isArray(state.completed) ? state.completed.length : 0,
      recoveryEvents: recoveryEvents.length,
      failedOrInconclusive: failedOrInconclusive.length,
      corruptLogLines
    },
    lists: {
      attempted,
      tirionSucceeded,
      tirionFailed,
      testsPassed,
      testsFailed,
      sonarVerified,
      awaitingHumanReview,
      humanApproved,
      completed: Array.isArray(state.completed) ? [...state.completed] : [],
      failedOrInconclusive
    }
  };
}

function renderMorningReportMarkdown(data) {
  const lines = [
    '# NightShift AI — Morning Report',
    '',
    `- **Generated At:** ${data.generatedAt}`,
    `- **Checkpoint Source:** ${data.checkpointSource || 'none'}`,
    `- **Project Key:** ${data.projectKey || 'unknown'}`,
    `- **Shift Start:** ${data.shiftStart || 'not recorded'}`,
    `- **Shift Finish:** ${data.shiftFinish || 'not recorded'}`,
    `- **Total Elapsed Time:** ${data.elapsedFormatted}`,
    `- **Scout Quality Gate Status:** ${data.qualityGateStatus || 'unknown'}`,
    '',
    '## Summary Counts',
    '',
    '| Category | Count |',
    '| --- | ---: |',
    `| Issues discovered | ${data.counts.issuesDiscovered} |`,
    `| Attempted | ${data.counts.attempted} |`,
    `| Tirion succeeded | ${data.counts.tirionSucceeded} |`,
    `| Tirion failed | ${data.counts.tirionFailed} |`,
    `| Tests passed | ${data.counts.testsPassed} |`,
    `| Tests failed | ${data.counts.testsFailed} |`,
    `| Sonar verified (fresh + FIXED + QG OK) | ${data.counts.sonarVerified} |`,
    `| Awaiting human review | ${data.counts.awaitingHumanReview} |`,
    `| Human approved | ${data.counts.humanApproved} |`,
    `| Completed | ${data.counts.completed} |`,
    `| Recovery events | ${data.counts.recoveryEvents} |`,
    `| Failed or inconclusive | ${data.counts.failedOrInconclusive} |`,
    `| Corrupt log lines ignored | ${data.counts.corruptLogLines} |`,
    '',
    '## Items Awaiting Human Review',
    ''
  ];

  if (data.lists.awaitingHumanReview.length === 0) {
    lines.push('- None.');
  } else {
    for (const key of data.lists.awaitingHumanReview) {
      lines.push(`- \`${key}\``);
    }
  }

  lines.push('', '## Failed or Inconclusive Operations', '');
  if (data.lists.failedOrInconclusive.length === 0) {
    lines.push('- None.');
  } else {
    for (const item of data.lists.failedOrInconclusive) {
      lines.push(`- \`${item.issueKey}\` — **${item.status}**${item.reason ? ` (${item.reason})` : ''}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function writeMorningReport(options) {
  const { runsDir, outputFileName = 'morning-report.md' } = options;
  const data = buildMorningReportData(options);
  const markdown = renderMorningReportMarkdown(data);
  const targetPath = resolveInsideDir(runsDir, outputFileName);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, markdown, 'utf8');
  return { data, markdown, targetPath };
}

module.exports = {
  buildMorningReportData,
  renderMorningReportMarkdown,
  writeMorningReport
};
