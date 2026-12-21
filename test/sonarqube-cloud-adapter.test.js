'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSonarCloudHost,
  createSonarCloudCompatFetch,
  createCompatibleSonarQubeClient
} = require('../src/agents/sonarqube-cloud-adapter');

const MOCK_SECRET = 'squ_adapter_mock_secret_never_leak_77777';

test('isSonarCloudHost matches sonarcloud.io strictly and rejects lookalikes', () => {
  assert.equal(isSonarCloudHost('https://sonarcloud.io'), true);
  assert.equal(isSonarCloudHost('https://SONARCLOUD.IO/'), true);
  assert.equal(isSonarCloudHost('http://sonarcloud.io'), false);
  assert.equal(isSonarCloudHost('https://sonarcloud.io.evil.example'), false);
  assert.equal(isSonarCloudHost('https://my-sonar.internal:9000'), false);
  assert.equal(isSonarCloudHost('not-a-url'), false);
});

test('createSonarCloudCompatFetch rewrites components to componentKeys on GET /api/issues/search only', async () => {
  const seen = [];
  const baseFetch = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() {
        return JSON.stringify({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [] });
      }
    };
  };

  const compatFetch = createSonarCloudCompatFetch({
    baseUrl: 'https://sonarcloud.io',
    fetchImpl: baseFetch
  });

  const signal = new AbortController().signal;
  const init = {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${MOCK_SECRET}` },
    signal
  };

  await compatFetch(
    'https://sonarcloud.io/api/issues/search?components=org_proj&p=1&ps=100&issueStatuses=OPEN%2CCONFIRMED',
    init
  );

  assert.equal(seen.length, 1);
  const rewritten = new URL(seen[0].url);
  assert.equal(rewritten.searchParams.has('components'), false);
  assert.equal(rewritten.searchParams.get('componentKeys'), 'org_proj');
  assert.equal(rewritten.searchParams.get('p'), '1');
  assert.equal(rewritten.searchParams.get('ps'), '100');
  assert.equal(rewritten.searchParams.get('issueStatuses'), 'OPEN,CONFIRMED');
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(seen[0].init.signal, signal);
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${MOCK_SECRET}`);

  // Non-issues endpoint, mismatched origin, POST, and already-present componentKeys stay untouched.
  const unchangedUrls = [
    ['https://sonarcloud.io/api/qualitygates/project_status?projectKey=org_proj', { method: 'GET' }],
    ['https://other.example/api/issues/search?components=org_proj', { method: 'GET' }],
    ['https://sonarcloud.io/api/issues/search?components=org_proj', { method: 'POST' }],
    ['https://sonarcloud.io/api/issues/search?components=a&componentKeys=b', { method: 'GET' }]
  ];
  for (const [u, opts] of unchangedUrls) {
    await compatFetch(u, opts);
    assert.equal(seen[seen.length - 1].url, u);
  }
});

test('createSonarCloudCompatFetch respects enabled: false for SonarQube Server', async () => {
  const seen = [];
  const compatFetch = createSonarCloudCompatFetch({
    baseUrl: 'https://sonarcloud.io',
    enabled: false,
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, status: 200 };
    }
  });
  const input = 'https://sonarcloud.io/api/issues/search?components=org_proj';
  await compatFetch(input, { method: 'GET' });
  assert.equal(seen[0], input);
});

test('createCompatibleSonarQubeClient runs fetchAllIssues with componentKeys and preserves error redaction', async () => {
  const captured = [];
  const client = createCompatibleSonarQubeClient({
    env: {
      SONARQUBE_URL: 'https://sonarcloud.io',
      SONARQUBE_TOKEN: MOCK_SECRET,
      SONARQUBE_PROJECT_KEY: 'Mahesh050903_night-shift-ai'
    },
    fetchImpl: async (url, init) => {
      captured.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async text() {
          return JSON.stringify({
            paging: { pageIndex: 1, pageSize: 100, total: 1 },
            issues: [
              {
                key: 'ISSUE-1',
                type: 'CODE_SMELL',
                severity: 'MAJOR',
                status: 'OPEN',
                issueStatus: 'OPEN',
                component: 'proj:src/file.js',
                message: 'Test issue'
              }
            ]
          });
        }
      };
    }
  });

  assert.equal(client.isSonarCloudCompatEnabled, true);
  const res = await client.fetchAllIssues({ issueStatuses: 'OPEN,CONFIRMED', maxPages: 1 });
  assert.equal(res.total, 1);
  assert.equal(res.issues[0].key, 'ISSUE-1');
  const sentUrl = new URL(captured[0].url);
  assert.equal(sentUrl.searchParams.has('components'), false);
  assert.equal(sentUrl.searchParams.get('componentKeys'), 'Mahesh050903_night-shift-ai');
  assert.equal(captured[0].init.method, 'GET');
  assert.equal(captured[0].init.redirect, 'error');

  // Verify HTTP 401 secret redaction stays intact through the adapter.
  const failingClient = createCompatibleSonarQubeClient({
    env: {
      SONARQUBE_URL: 'https://sonarcloud.io',
      SONARQUBE_TOKEN: MOCK_SECRET,
      SONARQUBE_PROJECT_KEY: 'Mahesh050903_night-shift-ai'
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      async text() {
        return JSON.stringify({ errors: [{ msg: `Bad token ${MOCK_SECRET}` }] });
      }
    })
  });

  await assert.rejects(
    () => failingClient.fetchAllIssues({ maxPages: 1 }),
    (err) => err.code === 'AUTH_ERROR' && !err.message.includes(MOCK_SECRET)
  );
});
