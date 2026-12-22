'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { saveCheckpoint } = require('../src/utils/checkpoint');
const { saveTasks } = require('../src/workflow/task-state');
const { STATES } = require('../src/workflow/state-machine');
const {
  buildMorningReportData,
  renderMorningReportMarkdown,
  writeMorningReport
} = require('../src/reports/morning-report');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-ai-report-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Morning Report accurately distinguishes every status bucket, elapsed time, and corrupt log lines', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    saveCheckpoint(path.join(runsDir, 'scout-checkpoint.json'), {
      projectKey: 'demo-proj',
      qualityGate: { status: 'OK' },
      total: 5
    });

    saveTasks(
      {
        completed: ['I-COMP'],
        active: {
          'I-COMP': {
            status: STATES.COMPLETED,
            exitCode: 0,
            testResult: { passed: true },
            sonarResult: { issueOutcome: 'fixed', freshnessVerified: true, qualityGateStatus: 'OK' },
            humanApproval: { approved: true, approvedBy: 'alice' }
          },
          'I-REVIEW': {
            status: STATES.AWAITING_HUMAN_REVIEW,
            exitCode: 0,
            testResult: { passed: true },
            sonarResult: { issueOutcome: 'fixed', freshnessVerified: true, qualityGateStatus: 'OK' }
          },
          'I-FAIL': {
            status: STATES.TIRION_FAILED,
            error: 'exit code 1'
          },
          'I-INC': {
            status: STATES.SONAR_VERIFICATION_INCONCLUSIVE,
            sonarResult: { reason: 'analysis_superseded' }
          }
        }
      },
      path.join(runsDir, 'task-state.json')
    );

    fs.writeFileSync(
      path.join(runsDir, 'coordinator.jsonl'),
      [
        JSON.stringify({ ts: '2026-12-21T01:00:00.000Z', event: 'coordinator.started' }),
        JSON.stringify({ ts: '2026-12-21T03:00:00.000Z', event: 'coordinator.recovered' }),
        '{broken-line',
        JSON.stringify({ ts: '2026-12-21T07:05:10.000Z', event: 'coordinator.finished' })
      ].join('\n') + '\n',
      'utf8'
    );

    const { data, markdown, targetPath } = writeMorningReport({ runsDir, outputFileName: 'morning-report.md' });
    assert.equal(fs.existsSync(targetPath), true);
    assert.equal(data.projectKey, 'demo-proj');
    assert.equal(data.shiftStart, '2026-12-21T01:00:00.000Z');
    assert.equal(data.shiftFinish, '2026-12-21T07:05:10.000Z');
    assert.equal(data.elapsedFormatted, '6h 5m 10s');
    assert.equal(data.counts.issuesDiscovered, 5);
    assert.equal(data.counts.attempted, 4);
    assert.equal(data.counts.tirionSucceeded, 2);
    assert.equal(data.counts.tirionFailed, 1);
    assert.equal(data.counts.testsPassed, 2);
    assert.equal(data.counts.sonarVerified, 2);
    assert.equal(data.counts.awaitingHumanReview, 1);
    assert.equal(data.counts.humanApproved, 1);
    assert.equal(data.counts.completed, 1);
    assert.equal(data.counts.recoveryEvents, 1);
    assert.equal(data.counts.failedOrInconclusive, 2);
    assert.equal(data.counts.corruptLogLines, 1);

    assert.equal(markdown.includes('6h 5m 10s'), true);
    assert.equal(markdown.includes('I-REVIEW'), true);
    assert.equal(markdown.includes('analysis_superseded'), true);
  });
});

test('Morning Report handles empty runs directory honestly without fabricating timestamps and blocks traversal', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    const data = buildMorningReportData({ runsDir });
    assert.equal(data.shiftStart, null);
    assert.equal(data.shiftFinish, null);
    assert.equal(data.elapsedMs, null);
    assert.equal(data.elapsedFormatted, 'unknown');
    assert.equal(data.counts.completed, 0);

    const md = renderMorningReportMarkdown(data);
    assert.equal(md.includes('not recorded'), true);

    assert.throws(
      () => writeMorningReport({ runsDir, outputFileName: '../outside.md' }),
      /inside the runs directory/
    );
  });
});

test('Morning Report reads six-hour-checkpoint.json format and falls back to scout_completed event for legacy checkpoints', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    // New six-hour checkpoint format (with projectKey + lastTotalIssues + lastQualityGateStatus)
    saveCheckpoint(path.join(runsDir, 'six-hour-checkpoint.json'), {
      schemaVersion: 1,
      status: 'completed_target_duration',
      projectKey: 'Mahesh050903_night-shift-ai',
      lastTotalIssues: 2,
      lastQualityGateStatus: 'OK'
    });
    fs.writeFileSync(
      path.join(runsDir, 'six-hour-shift.jsonl'),
      [
        JSON.stringify({ ts: '2026-12-22T05:54:34.005Z', event: 'shift.started' }),
        JSON.stringify({ ts: '2026-12-22T12:16:49.420Z', event: 'shift.finished' })
      ].join('\n') + '\n',
      'utf8'
    );

    const data = buildMorningReportData({ runsDir });
    assert.equal(data.checkpointSource, 'six-hour-checkpoint.json');
    assert.equal(data.projectKey, 'Mahesh050903_night-shift-ai');
    assert.equal(data.qualityGateStatus, 'OK');
    assert.equal(data.counts.issuesDiscovered, 2);
    assert.equal(data.elapsedFormatted, '6h 22m 15s');

    const md = renderMorningReportMarkdown(data);
    assert.equal(md.includes('six-hour-checkpoint.json'), true);
    assert.equal(md.includes('Mahesh050903_night-shift-ai'), true);
    assert.equal(md.includes('OK'), true);

    // Legacy six-hour checkpoint (without projectKey/lastTotalIssues): derives totalIssues honestly from shift.scout_completed
    saveCheckpoint(path.join(runsDir, 'six-hour-checkpoint.json'), {
      schemaVersion: 1,
      status: 'completed_target_duration',
      lastQualityGateStatus: 'OK'
    });
    fs.writeFileSync(
      path.join(runsDir, 'six-hour-shift.jsonl'),
      [
        JSON.stringify({ ts: '2026-12-22T05:54:34.005Z', event: 'shift.started' }),
        JSON.stringify({ ts: '2026-12-22T05:54:47.378Z', event: 'shift.scout_completed', totalIssues: 2, qualityGateStatus: 'OK' }),
        JSON.stringify({ ts: '2026-12-22T12:16:49.420Z', event: 'shift.finished' })
      ].join('\n') + '\n',
      'utf8'
    );

    const legacy = buildMorningReportData({ runsDir });
    assert.equal(legacy.checkpointSource, 'six-hour-checkpoint.json');
    assert.equal(legacy.projectKey, null);
    assert.equal(legacy.qualityGateStatus, 'OK');
    assert.equal(legacy.counts.issuesDiscovered, 2);
  });
});

test('Morning Report prefers explicit checkpointFile over default scout-checkpoint.json and preserves backward compatibility', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    saveCheckpoint(path.join(runsDir, 'scout-checkpoint.json'), {
      projectKey: 'scout-proj',
      qualityGate: { status: 'ERROR' },
      total: 9
    });
    const customCp = path.join(runsDir, 'custom-shift-checkpoint.json');
    saveCheckpoint(customCp, {
      projectKey: 'shift-proj',
      lastQualityGateStatus: 'OK',
      lastTotalIssues: 2
    });

    const defaultRes = buildMorningReportData({ runsDir });
    assert.equal(defaultRes.checkpointSource, 'scout-checkpoint.json');
    assert.equal(defaultRes.projectKey, 'scout-proj');
    assert.equal(defaultRes.qualityGateStatus, 'ERROR');
    assert.equal(defaultRes.counts.issuesDiscovered, 9);

    const explicitRes = buildMorningReportData({ runsDir, checkpointFile: customCp });
    assert.equal(explicitRes.checkpointSource, 'custom-shift-checkpoint.json');
    assert.equal(explicitRes.projectKey, 'shift-proj');
    assert.equal(explicitRes.qualityGateStatus, 'OK');
    assert.equal(explicitRes.counts.issuesDiscovered, 2);
  });
});

test('Morning Report does not mix six-hour-shift.jsonl metadata into scout-checkpoint.json or mismatched runId', () => {
  withTempDir((dir) => {
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });

    saveCheckpoint(path.join(runsDir, 'scout-checkpoint.json'), {
      projectKey: 'scout-only-proj'
    });
    fs.writeFileSync(
      path.join(runsDir, 'six-hour-shift.jsonl'),
      JSON.stringify({
        ts: '2026-12-22T05:54:47.378Z',
        runId: 'other_run_id',
        event: 'shift.scout_completed',
        totalIssues: 99,
        qualityGateStatus: 'ERROR'
      }) + '\n',
      'utf8'
    );

    const scoutRes = buildMorningReportData({ runsDir });
    assert.equal(scoutRes.checkpointSource, 'scout-checkpoint.json');
    assert.equal(scoutRes.qualityGateStatus, null);
    assert.equal(scoutRes.counts.issuesDiscovered, 0);

    const sixHourCp = path.join(runsDir, 'six-hour-checkpoint.json');
    saveCheckpoint(sixHourCp, {
      runId: 'different_run_id',
      status: 'completed_target_duration'
    });
    const mismatchedRes = buildMorningReportData({ runsDir, checkpointFile: sixHourCp });
    assert.equal(mismatchedRes.qualityGateStatus, null);
    assert.equal(mismatchedRes.counts.issuesDiscovered, 0);
  });
});
