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
