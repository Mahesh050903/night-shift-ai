'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SonarQubeError,
  loadSonarQubeConfig,
  createSonarQubeClient,
  parseIssue,
  classifyIssueResolution,
  parseProjectAnalyses,
  evaluateAnalysisFreshness,
  isSameAnalysisSnapshot,
  redactSecret
} = require('../src/agents/sonarqube-client');

const SECRET_TOKEN = 'squ_mock_secret_token_do_not_leak_98765';
const BASE_ENV = {
  SONARQUBE_URL: 'https://sonarqube.example.com/',
  SONARQUBE_TOKEN: SECRET_TOKEN,
  SONARQUBE_PROJECT_KEY: 'night-shift-demo'
};

function makeResponse({ status = 200, body = {}, headers = {} } = {}) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        for (const [hKey, hVal] of Object.entries(headers)) {
          if (hKey.toLowerCase() === key) return hVal;
        }
        return null;
      }
    },
    async text() {
      return textBody;
    }
  };
}

test('loadSonarQubeConfig validates required env vars and strips trailing slash', () => {
  const cfg = loadSonarQubeConfig(BASE_ENV);
  assert.equal(cfg.baseUrl, 'https://sonarqube.example.com');
  assert.equal(cfg.projectKey, 'night-shift-demo');
  assert.equal(cfg.token, SECRET_TOKEN);

  assert.throws(
    () => loadSonarQubeConfig({}),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'MISSING_CONFIG' &&
      err.message.includes('SONARQUBE_URL') &&
      err.message.includes('SONARQUBE_TOKEN') &&
      err.message.includes('SONARQUBE_PROJECT_KEY')
  );

  assert.throws(
    () => loadSonarQubeConfig({ ...BASE_ENV, SONARQUBE_URL: 'ftp://sonarqube.example.com' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );

  assert.throws(
    () => loadSonarQubeConfig({ ...BASE_ENV, SONARQUBE_URL: 'https://user:pass@sonarqube.example.com' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
});

test('successful issue retrieval parses required fields and metadata using GET and Bearer auth', async () => {
  let capturedUrl = null;
  let capturedOptions = null;
  const logs = [];

  const client = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return makeResponse({
        body: {
          paging: { pageIndex: 1, pageSize: 100, total: 1 },
          issues: [
            {
              key: 'AX123',
              rule: 'javascript:S1481',
              severity: 'MINOR',
              component: 'night-shift-demo:src/index.js',
              project: 'night-shift-demo',
              line: 12,
              textRange: { startLine: 12, endLine: 12, startOffset: 6, endOffset: 12 },
              status: 'OPEN',
              type: 'CODE_SMELL',
              message: 'Remove the unused local variable "unused".',
              effort: '5min',
              debt: '5min',
              author: 'dev@example.com',
              creationDate: '2026-12-01T10:00:00+0000',
              updateDate: '2026-12-02T11:00:00+0000'
            }
          ]
        }
      });
    }
  });

  const summary = client.getConfigSummary();
  assert.deepEqual(summary, {
    url: 'https://sonarqube.example.com',
    projectKey: 'night-shift-demo',
    hasToken: true
  });
  assert.equal(JSON.stringify(summary).includes(SECRET_TOKEN), false);

  const result = await client.fetchIssuesPage();
  assert.equal(capturedOptions.method, 'GET');
  assert.equal(capturedOptions.headers.Authorization, `Bearer ${SECRET_TOKEN}`);
  const parsedUrl = new URL(capturedUrl);
  assert.equal(parsedUrl.pathname, '/api/issues/search');
  assert.equal(parsedUrl.searchParams.get('components'), 'night-shift-demo');
  assert.equal(parsedUrl.searchParams.get('p'), '1');
  assert.equal(parsedUrl.searchParams.get('ps'), '100');

  assert.equal(result.issues.length, 1);
  assert.deepEqual(result.issues[0], {
    key: 'AX123',
    type: 'CODE_SMELL',
    severity: 'MINOR',
    status: 'OPEN',
    resolution: null,
    issueStatus: null,
    component: 'night-shift-demo:src/index.js',
    message: 'Remove the unused local variable "unused".',
    metadata: {
      rule: 'javascript:S1481',
      project: 'night-shift-demo',
      line: 12,
      textRange: { startLine: 12, endLine: 12, startOffset: 6, endOffset: 12 },
      effort: '5min',
      debt: '5min',
      author: 'dev@example.com',
      creationDate: '2026-12-01T10:00:00+0000',
      updateDate: '2026-12-02T11:00:00+0000'
    }
  });
  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
});

test('fetchAllIssues retrieves multiple pages of issues', async () => {
  const requestedPages = [];

  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      const p = Number(new URL(url).searchParams.get('p'));
      requestedPages.push(p);
      if (p === 1) {
        return makeResponse({
          body: {
            paging: { pageIndex: 1, pageSize: 2, total: 3 },
            issues: [
              { key: 'I-1', type: 'BUG', severity: 'MAJOR', status: 'OPEN', component: 'c1', message: 'm1' },
              { key: 'I-2', type: 'BUG', severity: 'CRITICAL', status: 'OPEN', component: 'c2', message: 'm2' }
            ]
          }
        });
      }
      return makeResponse({
        body: {
          paging: { pageIndex: 2, pageSize: 2, total: 3 },
          issues: [
            { key: 'I-3', type: 'CODE_SMELL', severity: 'MINOR', status: 'OPEN', component: 'c3', message: 'm3' }
          ]
        }
      });
    }
  });

  const result = await client.fetchAllIssues({ pageSize: 2 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(result.total, 3);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.issues.map((i) => i.key), ['I-1', 'I-2', 'I-3']);
});

test('fetchAllIssues handles empty issue response cleanly', async () => {
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async () =>
      makeResponse({
        body: {
          paging: { pageIndex: 1, pageSize: 100, total: 0 },
          issues: []
        }
      })
  });

  const result = await client.fetchAllIssues();
  assert.deepEqual(result, {
    projectKey: 'night-shift-demo',
    issues: [],
    total: 0,
    pagesFetched: 1,
    truncated: false,
    incomplete: false
  });
});

test('fetchQualityGateStatus parses verified projectStatus fields', async () => {
  let capturedUrl = null;
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      capturedUrl = url;
      return makeResponse({
        body: {
          projectStatus: {
            status: 'ERROR',
            ignoredConditions: false,
            conditions: [
              {
                status: 'ERROR',
                metricKey: 'new_coverage',
                comparator: 'LT',
                periodIndex: 1,
                errorThreshold: '80',
                actualValue: '65.2'
              }
            ],
            period: {
              index: 1,
              mode: 'days',
              date: '2026-11-21T00:00:00+0000',
              parameter: '30'
            }
          }
        }
      });
    }
  });

  const qg = await client.fetchQualityGateStatus();
  const parsedUrl = new URL(capturedUrl);
  assert.equal(parsedUrl.pathname, '/api/qualitygates/project_status');
  assert.equal(parsedUrl.searchParams.get('projectKey'), 'night-shift-demo');
  assert.equal(qg.status, 'ERROR');
  assert.equal(qg.ignoredConditions, false);
  assert.equal(qg.conditions.length, 1);
  assert.equal(qg.conditions[0].metricKey, 'new_coverage');
  assert.equal(qg.conditions[0].actualValue, '65.2');
  assert.equal(qg.period.mode, 'days');
});

test('authentication (401), permission (403), and rate limit (429) errors are classified and redact tokens', async () => {
  const logs = [];

  const authClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () =>
      makeResponse({
        status: 401,
        body: { errors: [{ msg: `Authentication is required for token ${SECRET_TOKEN}` }] }
      })
  });

  await assert.rejects(
    () => authClient.fetchIssuesPage(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'AUTH_ERROR' &&
      err.status === 401 &&
      !err.message.includes(SECRET_TOKEN) &&
      err.message.includes('[REDACTED]')
  );

  const permClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () =>
      makeResponse({
        status: 403,
        body: { errors: [{ msg: 'Insufficient privileges' }] }
      })
  });

  await assert.rejects(
    () => permClient.fetchQualityGateStatus(),
    (err) => err instanceof SonarQubeError && err.code === 'PERMISSION_ERROR' && err.status === 403
  );

  const rateClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () =>
      makeResponse({
        status: 429,
        headers: { 'Retry-After': '30' },
        body: { errors: [{ msg: 'API rate limit exceeded' }] }
      })
  });

  await assert.rejects(
    () => rateClient.fetchIssuesPage(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'RATE_LIMITED' &&
      err.status === 429 &&
      err.retryAfterSeconds === 30
  );

  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
});

test('network failure, timeout, invalid JSON, and unexpected API responses are handled safely', async () => {
  const logs = [];

  const netClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () => {
      throw new Error(`connect ECONNREFUSED leaked=${SECRET_TOKEN}`);
    }
  });

  await assert.rejects(
    () => netClient.fetchIssuesPage(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'NETWORK_ERROR' &&
      !err.message.includes(SECRET_TOKEN) &&
      err.message.includes('[REDACTED]')
  );

  const timeoutClient = createSonarQubeClient({
    env: BASE_ENV,
    timeoutMs: 20,
    logger: (entry) => logs.push(entry),
    fetchImpl: async (_url, options) =>
      new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
        setTimeout(() => resolve(makeResponse({ body: {} })), 500);
      })
  });

  await assert.rejects(
    () => timeoutClient.fetchIssuesPage(),
    (err) => err instanceof SonarQubeError && err.code === 'TIMEOUT'
  );

  const badJsonClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () => makeResponse({ body: '<html>not json</html>' })
  });

  await assert.rejects(
    () => badJsonClient.fetchIssuesPage(),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_JSON'
  );

  const unexpectedClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () => makeResponse({ body: { hello: 'world' } })
  });

  await assert.rejects(
    () => unexpectedClient.fetchIssuesPage(),
    (err) => err instanceof SonarQubeError && err.code === 'UNEXPECTED_RESPONSE'
  );

  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
});

test('redactSecret masks raw, URL-encoded, and Base64 token forms', () => {
  const encoded = encodeURIComponent(SECRET_TOKEN);
  const basicB64 = Buffer.from(`${SECRET_TOKEN}:`, 'utf8').toString('base64');
  const plainB64 = Buffer.from(SECRET_TOKEN, 'utf8').toString('base64');
  const sample = `raw=${SECRET_TOKEN} enc=${encoded} basic=${basicB64} plain=${plainB64}`;
  const redacted = redactSecret(sample, SECRET_TOKEN);
  assert.equal(redacted.includes(SECRET_TOKEN), false);
  assert.equal(redacted.includes(basicB64), false);
  assert.equal(redacted.includes(plainB64), false);
  assert.equal(redacted.includes('[REDACTED]'), true);
});

test('fetchAllIssues enforces 10,000-result boundary and reports truncated accurately', async () => {
  const makeIssues = (start, count) =>
    Array.from({ length: count }, (_, idx) => ({
      key: `CAP-${start + idx}`,
      type: 'CODE_SMELL',
      severity: 'MINOR',
      status: 'OPEN',
      component: 'c',
      message: 'm'
    }));

  // Case 1: total exceeds 10,000 with pageSize dividing 10,000 evenly (20 * 500 = 10,000)
  const requestedPagesCap = [];
  const capClient = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      const p = Number(new URL(url).searchParams.get('p'));
      requestedPagesCap.push(p);
      return makeResponse({
        body: {
          paging: { pageIndex: p, pageSize: 500, total: 10500 },
          issues: makeIssues((p - 1) * 500 + 1, 500)
        }
      });
    }
  });
  const capResult = await capClient.fetchAllIssues({ pageSize: 500 });
  assert.equal(requestedPagesCap.length, 20);
  assert.equal(requestedPagesCap[19], 20);
  assert.equal(capResult.issues.length, 10000);
  assert.equal(capResult.total, 10500);
  assert.equal(capResult.pagesFetched, 20);
  assert.equal(capResult.truncated, true);

  // Case 2: exact 10,000 total is NOT truncated
  const exactClient = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      const p = Number(new URL(url).searchParams.get('p'));
      return makeResponse({
        body: {
          paging: { pageIndex: p, pageSize: 500, total: 10000 },
          issues: makeIssues((p - 1) * 500 + 1, 500)
        }
      });
    }
  });
  const exactResult = await exactClient.fetchAllIssues({ pageSize: 500 });
  assert.equal(exactResult.issues.length, 10000);
  assert.equal(exactResult.total, 10000);
  assert.equal(exactResult.pagesFetched, 20);
  assert.equal(exactResult.truncated, false);

  // Case 3: non-dividing pageSize stops BEFORE requesting a page that exceeds 10,000 (33 * 300 = 9,900)
  const requestedPagesNonDiv = [];
  const nonDivClient = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      const p = Number(new URL(url).searchParams.get('p'));
      requestedPagesNonDiv.push(p);
      return makeResponse({
        body: {
          paging: { pageIndex: p, pageSize: 300, total: 12000 },
          issues: makeIssues((p - 1) * 300 + 1, 300)
        }
      });
    }
  });
  const nonDivResult = await nonDivClient.fetchAllIssues({ pageSize: 300 });
  assert.equal(requestedPagesNonDiv.length, 33);
  assert.equal(requestedPagesNonDiv[32], 33);
  assert.equal(nonDivResult.issues.length, 9900);
  assert.equal(nonDivResult.pagesFetched, 33);
  assert.equal(nonDivResult.truncated, true);
});

test('fetchAllIssues enforces maxPages limit and sets truncated accurately', async () => {
  const requestedPages = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      const p = Number(new URL(url).searchParams.get('p'));
      requestedPages.push(p);
      return makeResponse({
        body: {
          paging: { pageIndex: p, pageSize: 2, total: 6 },
          issues: [
            { key: `P${p}-1`, type: 'BUG', severity: 'MAJOR', status: 'OPEN', component: 'c', message: 'm' },
            { key: `P${p}-2`, type: 'BUG', severity: 'MAJOR', status: 'OPEN', component: 'c', message: 'm' }
          ]
        }
      });
    }
  });

  const limited = await client.fetchAllIssues({ pageSize: 2, maxPages: 2 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(limited.pagesFetched, 2);
  assert.equal(limited.issues.length, 4);
  assert.equal(limited.total, 6);
  assert.equal(limited.truncated, true);

  const exactMax = await client.fetchAllIssues({ pageSize: 2, maxPages: 3 });
  assert.equal(exactMax.pagesFetched, 3);
  assert.equal(exactMax.issues.length, 6);
  assert.equal(exactMax.truncated, false);
});

test('fetchAllIssues supports legacy top-level p, ps, total paging fallback', async () => {
  const requestedPages = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      const p = Number(new URL(url).searchParams.get('p'));
      requestedPages.push(p);
      if (p === 1) {
        return makeResponse({
          body: {
            p: 1,
            ps: 2,
            total: 3,
            issues: [
              { key: 'L-1', type: 'BUG', severity: 'MAJOR', status: 'OPEN', component: 'c', message: 'm1' },
              { key: 'L-2', type: 'BUG', severity: 'MINOR', status: 'OPEN', component: 'c', message: 'm2' }
            ]
          }
        });
      }
      return makeResponse({
        body: {
          p: 2,
          ps: 2,
          total: 3,
          issues: [
            { key: 'L-3', type: 'CODE_SMELL', severity: 'INFO', status: 'OPEN', component: 'c', message: 'm3' }
          ]
        }
      });
    }
  });

  const result = await client.fetchAllIssues({ pageSize: 2 });
  assert.deepEqual(requestedPages, [1, 2]);
  assert.equal(result.total, 3);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.issues.map((i) => i.key), ['L-1', 'L-2', 'L-3']);
});

test('optional branch, pullRequest, types, severities, and statuses filters are passed as query params', async () => {
  const seenUrls = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, `Bearer ${SECRET_TOKEN}`);
      seenUrls.push(new URL(url));
      const u = new URL(url);
      if (u.pathname === '/api/qualitygates/project_status') {
        return makeResponse({
          body: { projectStatus: { status: 'OK', ignoredConditions: false, conditions: [] } }
        });
      }
      const p = Number(u.searchParams.get('p'));
      return makeResponse({
        body: {
          paging: { pageIndex: p, pageSize: 1, total: 2 },
          issues: [
            { key: `F-${p}`, type: 'BUG', severity: 'CRITICAL', status: 'OPEN', component: 'c', message: 'm' }
          ]
        }
      });
    }
  });

  await client.fetchAllIssues({
    pageSize: 1,
    branch: 'release/1.0',
    types: 'BUG,VULNERABILITY',
    severities: 'CRITICAL,BLOCKER',
    statuses: 'OPEN,REOPENED'
  });

  assert.equal(seenUrls.length, 2);
  for (const [idx, u] of seenUrls.entries()) {
    assert.equal(u.origin, 'https://sonarqube.example.com');
    assert.equal(u.pathname, '/api/issues/search');
    assert.equal(u.searchParams.get('components'), 'night-shift-demo');
    assert.equal(u.searchParams.get('p'), String(idx + 1));
    assert.equal(u.searchParams.get('ps'), '1');
    assert.equal(u.searchParams.get('branch'), 'release/1.0');
    assert.equal(u.searchParams.get('types'), 'BUG,VULNERABILITY');
    assert.equal(u.searchParams.get('severities'), 'CRITICAL,BLOCKER');
    assert.equal(u.searchParams.get('statuses'), 'OPEN,REOPENED');
    assert.equal(u.searchParams.has('pullRequest'), false);
  }

  seenUrls.length = 0;
  await client.fetchIssuesPage({ pullRequest: '42' });
  assert.equal(seenUrls[0].pathname, '/api/issues/search');
  assert.equal(seenUrls[0].searchParams.get('pullRequest'), '42');
  assert.equal(seenUrls[0].searchParams.has('branch'), false);

  seenUrls.length = 0;
  await client.fetchQualityGateStatus({ branch: 'main' });
  assert.equal(seenUrls[0].pathname, '/api/qualitygates/project_status');
  assert.equal(seenUrls[0].searchParams.get('projectKey'), 'night-shift-demo');
  assert.equal(seenUrls[0].searchParams.get('branch'), 'main');

  seenUrls.length = 0;
  await client.fetchQualityGateStatus({ pullRequest: '42' });
  assert.equal(seenUrls[0].pathname, '/api/qualitygates/project_status');
  assert.equal(seenUrls[0].searchParams.get('pullRequest'), '42');
});

test('Retry-After header parses numeric values and returns null for missing or invalid headers', async () => {
  const cases = [
    { name: 'numeric 30', headers: { 'Retry-After': '30' }, expected: 30 },
    { name: 'numeric 0', headers: { 'Retry-After': '0' }, expected: 0 },
    { name: 'missing', headers: {}, expected: null },
    { name: 'whitespace only', headers: { 'Retry-After': '   ' }, expected: null },
    { name: 'negative', headers: { 'Retry-After': '-5' }, expected: null },
    { name: 'non-numeric text', headers: { 'Retry-After': 'soon' }, expected: null },
    { name: 'hex literal', headers: { 'Retry-After': '0x10' }, expected: null },
    { name: 'HTTP date', headers: { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }, expected: null }
  ];

  for (const tc of cases) {
    const client = createSonarQubeClient({
      env: BASE_ENV,
      fetchImpl: async (_url, options) => {
        assert.equal(options.method, 'GET');
        return makeResponse({
          status: 429,
          headers: tc.headers,
          body: { errors: [{ msg: 'Too many requests' }] }
        });
      }
    });

    await assert.rejects(
      () => client.fetchIssuesPage(),
      (err) =>
        err instanceof SonarQubeError &&
        err.code === 'RATE_LIMITED' &&
        err.status === 429 &&
        err.retryAfterSeconds === tc.expected,
      `Retry-After case "${tc.name}" expected ${tc.expected}`
    );
  }
});

test('config and filter inputs reject control characters and non-string filter values', async () => {
  assert.throws(
    () => loadSonarQubeConfig({ ...BASE_ENV, SONARQUBE_TOKEN: 'abc\r\nX-Injected: 1' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
  assert.throws(
    () => loadSonarQubeConfig({ ...BASE_ENV, SONARQUBE_PROJECT_KEY: 'proj\nkey' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );

  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async () => {
      throw new Error('fetch should not be called on invalid filter input');
    }
  });

  await assert.rejects(
    () => client.fetchIssuesPage({ branch: ['main'] }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
  await assert.rejects(
    () => client.fetchIssuesPage({ statuses: 'OPEN\r\n' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
  await assert.rejects(
    () => client.fetchQualityGateStatus({ pullRequest: 42 }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
});

test('timeout during response body reading is classified as TIMEOUT', async () => {
  const client = createSonarQubeClient({
    env: BASE_ENV,
    timeoutMs: 25,
    fetchImpl: async (_url, options) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      async text() {
        return new Promise((resolve, reject) => {
          const mockTimer = setTimeout(() => {
            options.signal.removeEventListener('abort', onAbort);
            resolve('{}');
          }, 500);
          const onAbort = () => {
            clearTimeout(mockTimer);
            const err = new Error('body aborted');
            err.name = 'AbortError';
            reject(err);
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    })
  });

  await assert.rejects(
    () => client.fetchIssuesPage(),
    (err) => err instanceof SonarQubeError && err.code === 'TIMEOUT'
  );
});

test('fetch requests set redirect: error, reject redirects without following, and redact tokens', async () => {
  const captured = [];
  const logs = [];

  // Case 1: Standards-compliant fetch rejects on redirect when redirect: 'error'
  const rejectClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async (url, options) => {
      captured.push({ url, method: options.method, redirect: options.redirect, hasAuth: Boolean(options.headers.Authorization) });
      if (options.redirect === 'error') {
        throw new TypeError(`redirect mode is set to error: leaked=${SECRET_TOKEN}`);
      }
      throw new Error('should never follow redirect');
    }
  });

  await assert.rejects(
    () => rejectClient.fetchIssuesPage(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'NETWORK_ERROR' &&
      !err.message.includes(SECRET_TOKEN) &&
      err.message.includes('[REDACTED]')
  );

  await assert.rejects(
    () => rejectClient.fetchQualityGateStatus(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'NETWORK_ERROR' &&
      !err.message.includes(SECRET_TOKEN) &&
      err.message.includes('[REDACTED]')
  );

  assert.equal(captured.length, 2);
  assert.equal(captured[0].redirect, 'error');
  assert.equal(captured[0].method, 'GET');
  assert.equal(new URL(captured[0].url).pathname, '/api/issues/search');
  assert.equal(captured[1].redirect, 'error');
  assert.equal(captured[1].method, 'GET');
  assert.equal(new URL(captured[1].url).pathname, '/api/qualitygates/project_status');
  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);

  // Case 2: Raw 302 response with Location header is not followed
  const redirectCalls = [];
  const http302Client = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async (url, options) => {
      redirectCalls.push({ url, redirect: options.redirect, auth: options.headers.Authorization });
      return makeResponse({
        status: 302,
        headers: { Location: 'https://attacker.example.com/capture' },
        body: { errors: [{ msg: `Moved to https://attacker.example.com?t=${SECRET_TOKEN}` }] }
      });
    }
  });

  await assert.rejects(
    () => http302Client.fetchIssuesPage(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'HTTP_ERROR' &&
      err.status === 302 &&
      !err.message.includes(SECRET_TOKEN) &&
      err.message.includes('[REDACTED]')
  );

  assert.equal(redirectCalls.length, 1);
  assert.equal(redirectCalls[0].redirect, 'error');
  assert.equal(new URL(redirectCalls[0].url).origin, 'https://sonarqube.example.com');
  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
});

test('parseIssue exposes resolution and issueStatus and classifyIssueResolution distinguishes outcomes conservatively', () => {
  const fixedLegacy = parseIssue({ key: 'K-1', status: 'CLOSED', resolution: 'FIXED' });
  assert.equal(fixedLegacy.resolution, 'FIXED');
  assert.equal(fixedLegacy.issueStatus, null);
  assert.deepEqual(classifyIssueResolution(fixedLegacy), { outcome: 'fixed', reason: 'issue_fixed' });

  const fixedModern = parseIssue({ key: 'K-2', issueStatus: 'FIXED' });
  assert.equal(fixedModern.issueStatus, 'FIXED');
  assert.deepEqual(classifyIssueResolution(fixedModern), { outcome: 'fixed', reason: 'issue_fixed' });

  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-3', status: 'CLOSED', resolution: 'REMOVED' })),
    { outcome: 'not_fixed', reason: 'issue_removed' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-4', status: 'RESOLVED', resolution: 'FALSE-POSITIVE' })),
    { outcome: 'not_fixed', reason: 'issue_false_positive' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-5', status: 'RESOLVED', resolution: 'WONTFIX' })),
    { outcome: 'not_fixed', reason: 'issue_wontfix_or_accepted' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-6', issueStatus: 'FALSE_POSITIVE' })),
    { outcome: 'not_fixed', reason: 'issue_false_positive' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-7', issueStatus: 'ACCEPTED' })),
    { outcome: 'not_fixed', reason: 'issue_wontfix_or_accepted' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-8', status: 'OPEN' })),
    { outcome: 'open', reason: 'issue_still_open' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-9', status: 'REOPENED' })),
    { outcome: 'open', reason: 'issue_still_open' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-10', status: 'CLOSED' })),
    { outcome: 'inconclusive', reason: 'missing_or_ambiguous_resolution' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-11', status: 'RESOLVED' })),
    { outcome: 'inconclusive', reason: 'missing_or_ambiguous_resolution' }
  );
  assert.deepEqual(
    classifyIssueResolution(parseIssue({ key: 'K-12', status: 'OPEN', resolution: 'FIXED' })),
    { outcome: 'open', reason: 'issue_still_open' }
  );
  assert.deepEqual(classifyIssueResolution(null), { outcome: 'inconclusive', reason: 'missing_issue' });
});

test('fetchIssuesPage supports issueStatuses and rejects mixing legacy statuses with issueStatuses', async () => {
  const seen = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      seen.push(new URL(url));
      return makeResponse({
        body: { paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] }
      });
    }
  });

  await client.fetchIssuesPage({ issueStatuses: 'OPEN,CONFIRMED,FIXED' });
  assert.equal(seen[0].searchParams.get('issueStatuses'), 'OPEN,CONFIRMED,FIXED');
  assert.equal(seen[0].searchParams.has('statuses'), false);

  await assert.rejects(
    () => client.fetchIssuesPage({ statuses: 'OPEN', issueStatuses: 'OPEN' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
});

test('fetchAllIssues marks early empty page before total as incomplete', async () => {
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      const p = Number(new URL(url).searchParams.get('p'));
      if (p === 1) {
        return makeResponse({
          body: {
            paging: { pageIndex: 1, pageSize: 2, total: 5 },
            issues: [
              { key: 'E-1', status: 'OPEN' },
              { key: 'E-2', status: 'OPEN' }
            ]
          }
        });
      }
      return makeResponse({
        body: {
          paging: { pageIndex: 2, pageSize: 2, total: 5 },
          issues: []
        }
      });
    }
  });

  const result = await client.fetchAllIssues({ pageSize: 2 });
  assert.equal(result.issues.length, 2);
  assert.equal(result.total, 5);
  assert.equal(result.truncated, false);
  assert.equal(result.incomplete, true);
});

test('fetchProjectAnalyses validates params, parses analyses, rejects pullRequest, and handles errors/redirects/redaction', async () => {
  const seen = [];
  const logs = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, `Bearer ${SECRET_TOKEN}`);
      seen.push(new URL(url));
      return makeResponse({
        body: {
          paging: { pageIndex: 1, pageSize: 1, total: 1 },
          analyses: [
            {
              key: 'analysis-abc-123',
              date: '2026-12-21T21:00:00+0000',
              projectVersion: '1.0.0',
              revision: 'deadbeef',
              events: [{ key: 'ev-1', category: 'QUALITY_GATE', name: 'Passed' }]
            }
          ]
        }
      });
    }
  });

  const res = await client.fetchProjectAnalyses({ branch: 'main', page: 1, pageSize: 1 });
  assert.equal(seen[0].pathname, '/api/project_analyses/search');
  assert.equal(seen[0].searchParams.get('project'), 'night-shift-demo');
  assert.equal(seen[0].searchParams.get('branch'), 'main');
  assert.equal(res.projectKey, 'night-shift-demo');
  assert.equal(res.branch, 'main');
  assert.equal(res.analyses[0].analysisId, 'analysis-abc-123');
  assert.equal(res.analyses[0].analyzedAt, '2026-12-21T21:00:00+0000');
  assert.equal(res.analyses[0].revision, 'deadbeef');

  await assert.rejects(
    () => client.fetchProjectAnalyses({ pullRequest: '42' }),
    (err) => err instanceof SonarQubeError && err.code === 'UNSUPPORTED_OPERATION'
  );
  await assert.rejects(
    () => client.fetchProjectAnalyses({ project: 'wrong-project' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );

  assert.throws(
    () =>
      parseProjectAnalyses({
        paging: { pageIndex: 1, pageSize: 1, total: 1 },
        analyses: [{ key: 'a1', date: 'not-a-timestamp' }]
      }),
    (err) => err instanceof SonarQubeError && err.code === 'UNEXPECTED_RESPONSE'
  );
  assert.throws(
    () =>
      parseProjectAnalyses({
        paging: { pageIndex: 1, pageSize: 1, total: 1 },
        analyses: [{ key: '', date: '2026-12-21T21:00:00Z' }]
      }),
    (err) => err instanceof SonarQubeError && err.code === 'UNEXPECTED_RESPONSE'
  );

  const errClient = createSonarQubeClient({
    env: BASE_ENV,
    logger: (entry) => logs.push(entry),
    fetchImpl: async () =>
      makeResponse({
        status: 429,
        headers: { 'Retry-After': '15' },
        body: { errors: [{ msg: `rate limited token=${SECRET_TOKEN}` }] }
      })
  });
  await assert.rejects(
    () => errClient.fetchProjectAnalyses(),
    (err) =>
      err instanceof SonarQubeError &&
      err.code === 'RATE_LIMITED' &&
      err.retryAfterSeconds === 15 &&
      !err.message.includes(SECRET_TOKEN)
  );
  assert.equal(JSON.stringify(logs).includes(SECRET_TOKEN), false);
});

test('fetchQualityGateStatus supports analysisId exclusively without projectKey, branch, or pullRequest', async () => {
  const seen = [];
  const client = createSonarQubeClient({
    env: BASE_ENV,
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      seen.push(new URL(url));
      return makeResponse({
        body: {
          projectStatus: { status: 'OK', ignoredConditions: false, conditions: [] }
        }
      });
    }
  });

  const qg = await client.fetchQualityGateStatus({ analysisId: 'analysis-xyz' });
  assert.equal(seen[0].pathname, '/api/qualitygates/project_status');
  assert.equal(seen[0].searchParams.get('analysisId'), 'analysis-xyz');
  assert.equal(seen[0].searchParams.has('projectKey'), false);
  assert.equal(qg.analysisId, 'analysis-xyz');
  assert.equal(qg.projectKey, null);

  await assert.rejects(
    () => client.fetchQualityGateStatus({ analysisId: 'analysis-xyz', branch: 'main' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
  await assert.rejects(
    () => client.fetchQualityGateStatus({ analysisId: 'analysis-xyz', pullRequest: '12' }),
    (err) => err instanceof SonarQubeError && err.code === 'INVALID_CONFIG'
  );
});

test('evaluateAnalysisFreshness and isSameAnalysisSnapshot detect stale, wrong-scope, and superseded analyses', () => {
  const base = {
    projectKey: 'proj-a',
    branch: 'main',
    analyses: [{ analysisId: 'a-2', analyzedAt: '2026-12-21T21:05:00Z' }]
  };
  const tirionFinishedAt = '2026-12-21T21:00:00Z';

  assert.equal(
    evaluateAnalysisFreshness(base, {
      tirionFinishedAt,
      expectedProjectKey: 'proj-a',
      expectedBranch: 'main'
    }).fresh,
    true
  );
  assert.equal(
    evaluateAnalysisFreshness(
      { ...base, analyses: [{ analysisId: 'a-1', analyzedAt: '2026-12-21T20:55:00Z' }] },
      { tirionFinishedAt, expectedProjectKey: 'proj-a', expectedBranch: 'main' }
    ).reason,
    'analysis_not_newer_than_tirion'
  );
  assert.equal(
    evaluateAnalysisFreshness(base, {
      tirionFinishedAt,
      expectedProjectKey: 'other-proj',
      expectedBranch: 'main'
    }).reason,
    'project_mismatch'
  );
  assert.equal(
    evaluateAnalysisFreshness(base, {
      tirionFinishedAt,
      expectedProjectKey: 'proj-a',
      expectedBranch: 'develop'
    }).reason,
    'branch_mismatch'
  );
  assert.equal(
    evaluateAnalysisFreshness(
      { ...base, analyses: [{ analysisId: 'a-2', analyzedAt: 'bad-date' }] },
      { tirionFinishedAt, expectedProjectKey: 'proj-a', expectedBranch: 'main' }
    ).reason,
    'invalid_analysis_timestamp'
  );

  assert.equal(isSameAnalysisSnapshot(base, base), true);
  assert.equal(
    isSameAnalysisSnapshot(base, {
      ...base,
      analyses: [{ analysisId: 'a-3', analyzedAt: '2026-12-21T21:06:00Z' }]
    }),
    false
  );
});
