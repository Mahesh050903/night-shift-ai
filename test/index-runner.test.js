'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  RESERVED_TARGETS,
  RunnerConfigError,
  parseEnvContent,
  loadEnvFile,
  parseArgs,
  resolveOmegaProviderName,
  resolveGoogleConfig,
  createGoogleLiveProvider,
  resolveOllamaConfig,
  createOllamaLiveProvider,
  resolveOmegaConfig,
  acquireRunLock,
  checkReservedTargets,
  runPreflight,
  runLiveShift
} = require('../index');

const MOCK_SONAR_SECRET = 'squ_runner_test_secret_never_leak_0001';
const MOCK_OMEGA_SECRET = 'sk-ant-runner-test-secret-never-leak-0002';

function makeTempDir(prefix = 'nightshift-index-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeFakeSpawnSync(overrides = {}) {
  return (cmd, args) => {
    const key = `${cmd} ${args.join(' ')}`;
    if (overrides[key]) return overrides[key];
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
      return { status: 0, stdout: '/repo', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { status: 0, stdout: 'main', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { status: 0, stdout: 'e4590427d7e0f00db6bddcdae2c267a9a559d141', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'remote') {
      return { status: 0, stdout: 'https://github.com/Mahesh050903/night-shift-ai.git', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'status') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === '--version') {
      return { status: 0, stdout: 'tirion 0.5.0.983+a793bae22837', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected command' };
  };
}

function writeFakeReservedFiles(workspaceDir) {
  const targets = [];
  for (const [idx, rel] of ['src/agents/sonar-scout.js', 'src/agents/sonarqube-client.js'].entries()) {
    const full = path.join(workspaceDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const body = `// fixture ${idx}\n`;
    fs.writeFileSync(full, body, 'utf8');
    const hash = crypto.createHash('sha256').update(body).digest('hex').toUpperCase();
    targets.push({
      issueKey: idx === 0 ? 'ISSUE-A' : 'ISSUE-B',
      rule: 'javascript:S8786',
      relativePath: rel,
      line: idx === 0 ? 20 : 75,
      expectedSha256: hash
    });
  }
  return targets;
}

test('parseEnvContent and loadEnvFile parse safely without overriding existing env', () => {
  const tmp = makeTempDir();
  try {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      '# comment\nSONARQUBE_URL="https://sonarcloud.io"\nSONARQUBE_BRANCH=main\nexport SONARQUBE_API_MODE=\'modern\'\n',
      'utf8'
    );
    const parsed = parseEnvContent(fs.readFileSync(envFile, 'utf8'));
    assert.equal(parsed.SONARQUBE_URL, 'https://sonarcloud.io');
    assert.equal(parsed.SONARQUBE_BRANCH, 'main');
    assert.equal(parsed.SONARQUBE_API_MODE, 'modern');

    const env = { SONARQUBE_BRANCH: 'custom' };
    const result = loadEnvFile(envFile, env);
    assert.equal(result.loaded, true);
    assert.equal(env.SONARQUBE_BRANCH, 'custom');
    assert.equal(env.SONARQUBE_URL, 'https://sonarcloud.io');

    assert.throws(() => parseEnvContent('BAD LINE WITHOUT EQUALS'), RunnerConfigError);
    assert.throws(() => parseEnvContent('KEY=val\x00bad'), RunnerConfigError);
  } finally {
    removeDir(tmp);
  }
});

test('parseArgs defaults to read-only preflight and validates flags strictly', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.mode, 'preflight');
  assert.equal(defaults.maxIssues, 1);

  const live = parseArgs(['--live', '--max-issues', '2', '--api-mode', 'modern', '--branch', 'main', '--json']);
  assert.equal(live.mode, 'live');
  assert.equal(live.maxIssues, 2);
  assert.equal(live.apiMode, 'modern');
  assert.equal(live.branch, 'main');
  assert.equal(live.json, true);

  assert.throws(() => parseArgs(['--mode', 'invalid']), RunnerConfigError);
  assert.throws(() => parseArgs(['--api-mode', 'auto']), RunnerConfigError);
  assert.throws(() => parseArgs(['--max-issues', '0']), RunnerConfigError);
  assert.throws(() => parseArgs(['--unknown-flag']), RunnerConfigError);
});

test('resolveOmegaConfig validates credentials, model, authMode, and URL without leaking secrets', () => {
  assert.throws(() => resolveOmegaConfig({}), /Missing Omega live model credentials/);
  assert.throws(() => resolveOmegaConfig({ ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET }), /Missing ANTHROPIC_MODEL/);
  assert.throws(
    () => resolveOmegaConfig({
      ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET,
      ANTHROPIC_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_BASE_URL: 'https://user:pass@example.com'
    }),
    /embedded credentials/
  );
  const cfg = resolveOmegaConfig({
    ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET,
    ANTHROPIC_MODEL: 'claude-haiku-5-5',
    ANTHROPIC_BASE_URL: 'https://example.com'
  });
  assert.equal(cfg.authMode, 'oauth');
  assert.equal(cfg.baseUrlOrigin, 'https://example.com');
  assert.equal(JSON.stringify(cfg).includes(MOCK_OMEGA_SECRET), false);
});

test('acquireRunLock blocks concurrent duplicate runs and cleans up on release', () => {
  const tmp = makeTempDir();
  try {
    const release = acquireRunLock(tmp);
    assert.throws(() => acquireRunLock(tmp), (err) => err instanceof RunnerConfigError && err.code === 'DUPLICATE_RUN');
    release();
    const release2 = acquireRunLock(tmp);
    release2();
  } finally {
    removeDir(tmp);
  }
});

test('runPreflight fails closed on missing credentials and never leaks secrets', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);

    const res = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      env: { ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET, ANTHROPIC_MODEL: 'claude-haiku-5-5' },
      tirionPath: 'tirion',
      reservedTargets: targets,
      spawnSyncImpl: makeFakeSpawnSync()
    });

    assert.equal(res.readOnly, true);
    assert.equal(res.ok, false);
    assert.equal(res.checks.find((c) => c.name === 'env_config').status, 'FAIL');
    assert.equal(res.checks.find((c) => c.name === 'sonarqube_auth').status, 'FAIL');
    assert.equal(res.checks.find((c) => c.name === 'reserved_files').status, 'PASS');
    assert.equal(JSON.stringify(res).includes(MOCK_OMEGA_SECRET), false);
    assert.equal(fs.existsSync(path.join(runsDir, 'task-state.json')), false);
  } finally {
    removeDir(tmp);
  }
});

function makeBaseSonarEnv(extra = {}) {
  return {
    SONARQUBE_URL: 'https://sonarcloud.io',
    SONARQUBE_TOKEN: MOCK_SONAR_SECRET,
    SONARQUBE_PROJECT_KEY: 'proj',
    SONARQUBE_API_MODE: 'modern',
    ...extra
  };
}

function makeFakeSonarFetch(extraHandler = null) {
  return async (url) => {
    if (extraHandler) {
      const handled = await extraHandler(url);
      if (handled !== undefined) return handled;
    }
    if (url.includes('/api/authentication/validate')) {
      return { ok: true, status: 200, async json() { return { valid: true }; } };
    }
    if (url.includes('/api/components/show')) {
      return { ok: true, status: 200, async json() { return { component: { key: 'proj', organization: 'org', visibility: 'public' } }; } };
    }
    if (url.includes('/api/issues/search')) {
      return { ok: true, status: 200, async json() { return { total: 2, issues: [{ key: 'ISSUE-A' }, { key: 'ISSUE-B' }] }; } };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
}

function makeFakeSonarClient(overrides = {}) {
  return {
    async fetchAllIssues() { return { total: 2, truncated: false, incomplete: false, issues: [{ key: 'ISSUE-A' }, { key: 'ISSUE-B' }] }; },
    async fetchQualityGateStatus() { return { status: 'OK' }; },
    ...overrides
  };
}

function makeFakeAnthropicFactory(generateImpl = async () => ({ content: 'OK' })) {
  return () => ({
    provider: { id: 'anthropic-live', generate: generateImpl },
    config: { id: 'anthropic-live', baseUrlOrigin: 'https://example.com', model: 'claude-haiku-5-5', authMode: 'oauth' }
  });
}

test('runPreflight passes with mocked auth SonarQube, Omega, Tirion, and unchanged reserved files', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);
    let capturedClientOpts = null;

    const fakeFetch = makeFakeSonarFetch((url) => {
      if (url.includes('/api/components/show')) {
        return { ok: true, status: 200, async json() { return { component: { key: 'Mahesh050903_night-shift-ai', organization: 'mahesh050903', visibility: 'public' } }; } };
      }
      if (url.includes('/api/issues/search')) {
        assert.equal(url.includes('componentKeys='), true);
        return { ok: true, status: 200, async json() { return { total: 2, issues: [{ key: 'ISSUE-A' }, { key: 'ISSUE-B' }] }; } };
      }
      return undefined;
    });

    const res = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      env: makeBaseSonarEnv({
        SONARQUBE_PROJECT_KEY: 'Mahesh050903_night-shift-ai',
        SONARQUBE_BRANCH: 'main',
        ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET,
        ANTHROPIC_MODEL: 'claude-haiku-5-5'
      }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: fakeFetch,
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: (opts) => {
        capturedClientOpts = opts;
        return makeFakeSonarClient();
      },
      createOmegaProviderImpl: makeFakeAnthropicFactory()
    });

    assert.equal(res.ok, true);
    assert.ok(capturedClientOpts && capturedClientOpts.env && capturedClientOpts.env.SONARQUBE_TOKEN === MOCK_SONAR_SECRET);
    assert.equal(res.checks.find((c) => c.name === 'sonarqube_auth').reservedOpen, true);
    assert.equal(res.checks.find((c) => c.name === 'quality_gate').status, 'PASS');
    assert.equal(res.checks.find((c) => c.name === 'sonarqube_client_compat').status, 'PASS');
    assert.equal(JSON.stringify(res).includes(MOCK_SONAR_SECRET), false);
    assert.equal(JSON.stringify(res).includes(MOCK_OMEGA_SECRET), false);
  } finally {
    removeDir(tmp);
  }
});

test('runPreflight reports Quality Gate NONE and client HTTP 400 mismatch honestly as FAIL', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);

    const res = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      env: makeBaseSonarEnv({ ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET, ANTHROPIC_MODEL: 'claude-haiku-5-5' }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: makeFakeSonarFetch(),
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient({
        async fetchAllIssues() { throw new Error('HTTP 400 missing componentKeys'); },
        async fetchQualityGateStatus() { return { status: 'NONE' }; }
      }),
      createOmegaProviderImpl: makeFakeAnthropicFactory()
    });

    assert.equal(res.ok, false);
    assert.equal(res.checks.find((c) => c.name === 'sonarqube_auth').status, 'PASS');
    assert.equal(res.checks.find((c) => c.name === 'quality_gate').status, 'FAIL');
    assert.equal(res.checks.find((c) => c.name === 'sonarqube_client_compat').status, 'FAIL');
  } finally {
    removeDir(tmp);
  }
});

test('runLiveShift blocks execution when reserved demonstration files are protected', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    const targets = writeFakeReservedFiles(tmp);
    await assert.rejects(
      () => runLiveShift({
        workspaceDir: tmp,
        runsDir,
        reservedTargets: targets,
        env: makeBaseSonarEnv({ ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET, ANTHROPIC_MODEL: 'claude-haiku-5-5' }),
        tirionPath: 'tirion',
        createOmegaProviderImpl: makeFakeAnthropicFactory(async () => {}),
        createSonarClientImpl: () => ({})
      }),
      (err) => err instanceof RunnerConfigError && err.code === 'RESERVED_TARGETS_PROTECTED'
    );
  } finally {
    removeDir(tmp);
  }
});

test('runPreflight flags modified reserved files', () => {
  const tmp = makeTempDir();
  try {
    const targets = writeFakeReservedFiles(tmp);
    fs.writeFileSync(path.join(tmp, targets[0].relativePath), '// tampered\n', 'utf8');
    const results = checkReservedTargets(tmp, targets);
    assert.equal(results[0].unchanged, false);
    assert.equal(results[1].unchanged, true);
  } finally {
    removeDir(tmp);
  }
});

test('runLiveShift fails closed on missing config and redacts secrets on error', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    await assert.rejects(
      () => runLiveShift({ workspaceDir: tmp, runsDir, env: {}, tirionPath: 'tirion' }),
      /Missing required SonarQube configuration/
    );

    const logs = [];
    await assert.rejects(
      () => runLiveShift({
        workspaceDir: tmp,
        runsDir,
        env: makeBaseSonarEnv({
          SONARQUBE_PROJECT_KEY: 'Mahesh050903_night-shift-ai',
          ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET,
          ANTHROPIC_MODEL: 'claude-haiku-5-5'
        }),
        tirionPath: 'tirion',
        createOmegaProviderImpl: makeFakeAnthropicFactory(async () => {}),
        createSonarClientImpl: () => ({}),
        coordinatorImpl: async () => {
          throw new Error(`Boom token=${MOCK_SONAR_SECRET} omega=${MOCK_OMEGA_SECRET}`);
        },
        logImpl: (event, payload) => logs.push({ event, payload })
      }),
      /Boom/
    );

    const failedEvent = logs.find((l) => l.event === 'runner.failed');
    assert.ok(failedEvent);
    assert.equal(JSON.stringify(failedEvent).includes(MOCK_SONAR_SECRET), false);
    assert.equal(JSON.stringify(failedEvent).includes(MOCK_OMEGA_SECRET), false);
    assert.equal(fs.existsSync(path.join(runsDir, '.nightshift-runner.lock')), false);
  } finally {
    removeDir(tmp);
  }
});

test('runLiveShift runs coordinator, writes morning report, and releases lock', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    let coordArgs = null;

    const res = await runLiveShift({
      workspaceDir: tmp,
      runsDir,
      apiMode: 'modern',
      branch: 'main',
      maxIssues: 1,
      env: makeBaseSonarEnv({
        SONARQUBE_PROJECT_KEY: 'Mahesh050903_night-shift-ai',
        ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET,
        ANTHROPIC_MODEL: 'claude-haiku-5-5'
      }),
      tirionPath: 'tirion',
      createOmegaProviderImpl: makeFakeAnthropicFactory(async () => {}),
      createSonarClientImpl: () => ({}),
      coordinatorImpl: async (args) => {
        coordArgs = args;
        return { runId: 'shift_test', outcomes: [], skippedTasks: [], completedCount: 0 };
      }
    });

    assert.equal(res.ok, true);
    assert.equal(coordArgs.sonarApiMode, 'modern');
    assert.equal(coordArgs.branch, 'main');
    assert.equal(coordArgs.executeTirion, true);
    assert.equal(coordArgs.executeVerification, true);
    assert.equal(fs.existsSync(res.reportPath), true);
    assert.equal(fs.existsSync(path.join(runsDir, '.nightshift-runner.lock')), false);
  } finally {
    removeDir(tmp);
  }
});

test('runPreflight probeOmega surfaces HTTP 402 quota failure as FAIL and redacts secrets', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);

    const res = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      probeOmega: true,
      env: makeBaseSonarEnv({ ANTHROPIC_AUTH_TOKEN: MOCK_OMEGA_SECRET, ANTHROPIC_MODEL: 'claude-haiku-5-5' }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: makeFakeSonarFetch(),
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient(),
      createOmegaProviderImpl: makeFakeAnthropicFactory(async () => {
        throw new Error(`402 billing_error: free tokens exhausted (token=${MOCK_OMEGA_SECRET})`);
      })
    });

    assert.equal(res.ok, false);
    const omegaCheck = res.checks.find((c) => c.name === 'omega_provider');
    assert.equal(omegaCheck.status, 'FAIL');
    assert.equal(omegaCheck.detail.includes('402'), true);
    assert.equal(JSON.stringify(res).includes(MOCK_OMEGA_SECRET), false);
    assert.equal(JSON.stringify(res).includes(MOCK_SONAR_SECRET), false);
  } finally {
    removeDir(tmp);
  }
});

test('resolveOmegaProviderName and resolveOllamaConfig validate free local Ollama settings safely', () => {
  assert.equal(resolveOmegaProviderName({}), 'anthropic');
  assert.equal(resolveOmegaProviderName({ OMEGA_PROVIDER: 'ollama' }), 'ollama');
  assert.equal(resolveOmegaProviderName({ OMEGA_PROVIDER: 'Ollama' }), 'ollama');
  assert.throws(() => resolveOmegaProviderName({ OMEGA_PROVIDER: 'unknown' }), RunnerConfigError);

  assert.throws(() => resolveOllamaConfig({}), /Missing OLLAMA_MODEL/);
  assert.throws(() => resolveOllamaConfig({ OMEGA_PROVIDER: 'ollama', OLLAMA_MODEL: 'qwen2.5:1.5b\n' }), RunnerConfigError);
  assert.throws(
    () => resolveOllamaConfig({ OLLAMA_MODEL: 'qwen2.5:1.5b', OLLAMA_BASE_URL: 'http://user:pass@127.0.0.1:11434' }),
    /embedded credentials/
  );
  assert.throws(
    () => resolveOllamaConfig({ OLLAMA_MODEL: 'qwen2.5:1.5b', OLLAMA_NUM_CTX: '100' }),
    /OLLAMA_NUM_CTX/
  );

  const { provider, config } = createOllamaLiveProvider({
    OMEGA_PROVIDER: 'ollama',
    OLLAMA_MODEL: 'qwen2.5:1.5b',
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434/'
  });
  assert.equal(config.providerType, 'ollama');
  assert.equal(config.billing, 'free');
  assert.equal(config.authMode, 'none');
  assert.equal(config.baseUrl, 'http://127.0.0.1:11434');
  assert.equal(provider.id, 'ollama-live');
  assert.equal(provider.billing, 'free');
});

test('runPreflight supports OMEGA_PROVIDER=ollama and probes /api/tags without calling Anthropic', async () => {
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);
    const fakeFetch = makeFakeSonarFetch((url) => {
      if (url === 'http://127.0.0.1:11434/api/tags') {
        return { ok: true, status: 200, async json() { return { models: [{ name: 'qwen2.5:1.5b' }] }; } };
      }
      return undefined;
    });
    const makeOllamaFactory = (model, generateFn) => () => ({
      provider: { id: 'ollama-live', billing: 'free', generate: generateFn },
      config: { id: 'ollama-live', providerType: 'ollama', billing: 'free', baseUrl: 'http://127.0.0.1:11434', baseUrlOrigin: 'http://127.0.0.1:11434', model, authMode: 'none' }
    });

    const res = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      probeOmega: true,
      env: makeBaseSonarEnv({ OMEGA_PROVIDER: 'ollama', OLLAMA_MODEL: 'qwen2.5:1.5b', OLLAMA_BASE_URL: 'http://127.0.0.1:11434' }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: fakeFetch,
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient(),
      createOmegaProviderImpl: makeOllamaFactory('qwen2.5:1.5b', async () => ({ content: '{"status":"ok"}' }))
    });

    assert.equal(res.ok, true);
    assert.equal(res.checks.find((c) => c.name === 'env_config').status, 'PASS');
    assert.equal(res.checks.find((c) => c.name === 'omega_provider').status, 'PASS');
    assert.equal(res.checks.find((c) => c.name === 'omega_provider').billing, 'free');

    const missingModelRes = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      probeOmega: true,
      env: makeBaseSonarEnv({ OMEGA_PROVIDER: 'ollama', OLLAMA_MODEL: 'missing:model', OLLAMA_BASE_URL: 'http://127.0.0.1:11434' }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: fakeFetch,
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient(),
      createOmegaProviderImpl: makeOllamaFactory('missing:model', async () => { throw new Error('should not be called'); })
    });
    assert.equal(missingModelRes.checks.find((c) => c.name === 'omega_provider').status, 'FAIL');
    assert.equal(missingModelRes.checks.find((c) => c.name === 'omega_provider').detail.includes('not found locally'), true);
  } finally {
    removeDir(tmp);
  }
});

test('resolveGoogleConfig and createGoogleLiveProvider validate GEMINI_API_KEY, HTTPS URL, control chars, and hide secret', () => {
  const MOCK_GEMINI_KEY = 'AIza_mock_gemini_secret_never_leak_99999';
  assert.equal(resolveOmegaProviderName({ OMEGA_PROVIDER: 'google' }), 'google');
  assert.equal(resolveOmegaProviderName({ OMEGA_PROVIDER: 'Google' }), 'google');

  assert.throws(() => resolveGoogleConfig({}), (err) => err instanceof RunnerConfigError && err.code === 'MISSING_GEMINI_API_KEY');
  assert.throws(() => resolveGoogleConfig({ GEMINI_API_KEY: `${MOCK_GEMINI_KEY}\n` }), RunnerConfigError);
  assert.throws(() => resolveGoogleConfig({ GEMINI_API_KEY: MOCK_GEMINI_KEY, GEMINI_MODEL: 'gemini-2.5-flash\r' }), RunnerConfigError);
  assert.throws(
    () => resolveGoogleConfig({ GEMINI_API_KEY: MOCK_GEMINI_KEY, GEMINI_BASE_URL: 'http://generativelanguage.googleapis.com/v1beta/openai' }),
    /https:/
  );
  assert.throws(
    () => resolveGoogleConfig({ GEMINI_API_KEY: MOCK_GEMINI_KEY, GEMINI_BASE_URL: 'https://user:pass@example.com/v1' }),
    /embedded credentials/
  );
  assert.throws(
    () => resolveGoogleConfig({ GEMINI_API_KEY: MOCK_GEMINI_KEY, GEMINI_BASE_URL: 'not-a-url' }),
    /valid URL/
  );

  const { provider, config } = createGoogleLiveProvider({
    OMEGA_PROVIDER: 'google',
    GEMINI_API_KEY: MOCK_GEMINI_KEY,
    GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/'
  });
  assert.equal(config.providerType, 'google');
  assert.equal(config.model, 'gemini-3.5-flash-lite');
  assert.equal(config.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(provider.id, 'google-live');
  assert.equal(JSON.stringify(config).includes(MOCK_GEMINI_KEY), false);
  assert.equal(JSON.stringify(provider).includes(MOCK_GEMINI_KEY), false);
});

test('runPreflight supports OMEGA_PROVIDER=google, rejects missing GEMINI_API_KEY, and redacts secrets on error', async () => {
  const MOCK_GEMINI_KEY = 'AIza_mock_gemini_secret_never_leak_88888';
  const tmp = makeTempDir();
  try {
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const targets = writeFakeReservedFiles(tmp);

    const missingKeyRes = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      env: makeBaseSonarEnv({ OMEGA_PROVIDER: 'google' }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: makeFakeSonarFetch(),
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient()
    });
    assert.equal(missingKeyRes.ok, false);
    assert.equal(missingKeyRes.checks.find((c) => c.name === 'env_config').status, 'FAIL');
    assert.equal(missingKeyRes.checks.find((c) => c.name === 'omega_provider').status, 'FAIL');

    const failProbeRes = await runPreflight({
      workspaceDir: tmp,
      runsDir,
      probeOmega: true,
      env: makeBaseSonarEnv({ OMEGA_PROVIDER: 'google', GEMINI_API_KEY: MOCK_GEMINI_KEY }),
      tirionPath: 'tirion',
      reservedTargets: targets,
      fetchImpl: makeFakeSonarFetch(),
      spawnSyncImpl: makeFakeSpawnSync(),
      createSonarClientImpl: () => makeFakeSonarClient(),
      createOmegaProviderImpl: () => ({
        provider: { id: 'google-live', async generate() { throw new Error(`403 invalid key ${MOCK_GEMINI_KEY}`); } },
        config: { id: 'google-live', providerType: 'google', baseUrlOrigin: 'https://generativelanguage.googleapis.com', model: 'gemini-3.5-flash-lite', authMode: 'apiKey' }
      })
    });
    assert.equal(failProbeRes.checks.find((c) => c.name === 'omega_provider').status, 'FAIL');
    assert.equal(JSON.stringify(failProbeRes).includes(MOCK_GEMINI_KEY), false);
    assert.equal(JSON.stringify(failProbeRes).includes(MOCK_SONAR_SECRET), false);
  } finally {
    removeDir(tmp);
  }
});

test('runSonarScout executes multi-step tool calling end-to-end through ChatCompletionsCompatibleProvider (Gemini shape)', async () => {
  const { runSonarScout } = require('../src/agents/sonar-scout');
  const MOCK_GEMINI_KEY = 'AIza_mock_gemini_secret_never_leak_77777';
  const requests = [];
  let turn = 0;

  const mockGeminiFetch = async (url, init) => {
    turn += 1;
    const body = JSON.parse(init.body);
    requests.push({ url, method: init.method, body });
    const makeSse = (chunks) => new Response(
      chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
    if (turn === 1) {
      return makeSse([
        {
          id: 'chatcmpl-1',
          model: 'gemini-2.5-flash',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                { index: 0, id: 'tc1', type: 'function', function: { name: 'sonar_fetch_issues', arguments: '{}' } },
                { index: 1, id: 'tc2', type: 'function', function: { name: 'sonar_fetch_quality_gate', arguments: '{}' } }
              ]
            },
            finish_reason: null
          }]
        },
        {
          id: 'chatcmpl-1',
          model: 'gemini-2.5-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }
      ]);
    }
    const answerJson = JSON.stringify({
      projectKey: 'proj',
      qualityGate: { status: 'OK' },
      total: 1,
      truncated: false,
      prioritizedIssues: [{ key: 'GEM-1', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'src/x.js', message: 'Bug' }]
    });
    return makeSse([
      {
        id: 'chatcmpl-2',
        model: 'gemini-2.5-flash',
        choices: [{ index: 0, delta: { role: 'assistant', content: answerJson }, finish_reason: null }]
      },
      {
        id: 'chatcmpl-2',
        model: 'gemini-2.5-flash',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 }
      }
    ]);
  };

  const { provider, config } = createGoogleLiveProvider(
    { OMEGA_PROVIDER: 'google', GEMINI_API_KEY: MOCK_GEMINI_KEY },
    { fetchImpl: mockGeminiFetch }
  );
  const fakeSonar = {
    async fetchAllIssues() {
      return { projectKey: 'proj', total: 1, truncated: false, incomplete: false, issues: [{ key: 'GEM-1', severity: 'CRITICAL', type: 'BUG', status: 'OPEN', component: 'src/x.js', message: 'Bug' }] };
    },
    async fetchQualityGateStatus() { return { status: 'OK', conditions: [] }; }
  };

  const { runOutput, scoutReport } = await runSonarScout({
    sonarClient: fakeSonar,
    providers: [provider],
    model: config.id,
    sessionId: 'gemini-tool-test'
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(runOutput.toolResults.length, 2);
  assert.equal(scoutReport.prioritizedIssues[0].key, 'GEM-1');
  assert.equal(JSON.stringify(scoutReport).includes(MOCK_GEMINI_KEY), false);
});

test('actual workspace reserved files match baseline hashes', () => {
  const workspaceDir = path.resolve(__dirname, '..');
  const results = checkReservedTargets(workspaceDir, RESERVED_TARGETS);
  assert.equal(results.length, 2);
  assert.equal(results.every((r) => r.exists && r.unchanged), true);
});
