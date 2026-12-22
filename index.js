'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createOllamaChatProvider,
  GEMINI_EMBEDDING_DEFAULT_BASE_URL
} = require('@future-agi/omega-core');
const { loadSonarQubeConfig } = require('./src/agents/sonarqube-client');
const { createCompatibleSonarQubeClient } = require('./src/agents/sonarqube-cloud-adapter');
const { redactText, validateWorkspace } = require('./src/agents/tirion-worker');
const { runCoordinatorShift } = require('./src/workflow/night-shift-coordinator');
const {
  DEFAULT_DURATION_MS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_RETRIES,
  runSixHourShift
} = require('./src/workflow/six-hour-runner');
const { writeMorningReport } = require('./src/reports/morning-report');
const { logJSONL } = require('./src/utils/jsonl-logger');
const { loadTasks } = require('./src/workflow/task-state');

const DEFAULT_WORKSPACE_DIR = __dirname;
const DEFAULT_RUNS_DIR = path.join(__dirname, 'runs');
const DEFAULT_TIRION_EXE = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'tirion', 'tirion.exe')
  : 'tirion';
const DEFAULT_LOCK_FILE = '.nightshift-runner.lock';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_API_MODES = new Set(['legacy', 'modern']);
const VALID_CLI_MODES = new Set(['preflight', 'live', 'shift']);
const VALID_AUTH_MODES = new Set(['oauth', 'apiKey']);
const VALID_OMEGA_PROVIDERS = new Set(['anthropic', 'google', 'ollama']);
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_GEMINI_BASE_URL = GEMINI_EMBEDDING_DEFAULT_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai';
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

const RESERVED_TARGETS = Object.freeze([
  Object.freeze({
    issueKey: 'AaKXmYuJWTaYTaJU8F4t',
    rule: 'javascript:S8786',
    relativePath: 'src/agents/sonar-scout.js',
    line: 20,
    expectedSha256: 'F88369086A14823258F3C54870EEE0C6D209802D50D25A903262684AA2DAA931'
  }),
  Object.freeze({
    issueKey: 'AaKXmYvoWTaYTaJU8F4u',
    rule: 'javascript:S8786',
    relativePath: 'src/agents/sonarqube-client.js',
    line: 75,
    expectedSha256: '30E3DFD0A1A6EC5E6D957ACEE6239296CA2475B805515753FDF9E91E365E9740'
  })
]);

class RunnerConfigError extends Error {
  constructor(message, code = 'RUNNER_CONFIG_ERROR') {
    super(message);
    this.name = 'RunnerConfigError';
    this.code = code;
  }
}

function collectKnownSecrets(env = process.env) {
  const secrets = [];
  if (!env || typeof env !== 'object') return secrets;
  for (const [key, value] of Object.entries(env)) {
    if (/(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|AUTHORIZATION|COOKIE)/i.test(key)) {
      if (typeof value === 'string' && value.length >= 4) {
        secrets.push(value);
      }
    }
  }
  return secrets;
}

function safeMessage(err, env = process.env) {
  const raw = err && typeof err.message === 'string' ? err.message : String(err);
  return redactText(raw, collectKnownSecrets(env));
}

function parseEnvContent(content) {
  if (typeof content !== 'string') {
    throw new TypeError('.env content must be a string.');
  }
  const parsed = {};
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) {
      throw new RunnerConfigError(`Malformed .env entry at line ${i + 1}: missing '='.`, 'INVALID_ENV_FILE');
    }

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new RunnerConfigError(`Malformed .env key "${key}" at line ${i + 1}.`, 'INVALID_ENV_FILE');
    }

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (CONTROL_CHAR_RE.test(value)) {
      throw new RunnerConfigError(`.env key "${key}" contains control characters.`, 'INVALID_ENV_FILE');
    }

    parsed[key] = value;
  }

  return parsed;
}

function loadEnvFile(envFilePath, targetEnv = process.env) {
  if (!fs.existsSync(envFilePath)) {
    return { loaded: false, path: envFilePath, keys: [] };
  }
  const content = fs.readFileSync(envFilePath, 'utf8');
  const parsed = parseEnvContent(content);
  const loadedKeys = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined || targetEnv[key] === '') {
      targetEnv[key] = value;
      loadedKeys.push(key);
    }
  }

  return { loaded: true, path: envFilePath, keys: loadedKeys };
}

function parseArgs(argv = []) {
  const options = {
    mode: 'preflight',
    workspaceDir: DEFAULT_WORKSPACE_DIR,
    runsDir: DEFAULT_RUNS_DIR,
    envFile: path.join(DEFAULT_WORKSPACE_DIR, '.env'),
    maxIssues: 1,
    branch: null,
    apiMode: null,
    tirionPath: null,
    tirionTimeoutSeconds: 300,
    testTimeoutMs: 120000,
    probeOmega: false,
    json: false,
    writeReport: true,
    allowReservedTargets: false,
    durationMs: DEFAULT_DURATION_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
    maxCycles: null,
    maxRetries: DEFAULT_MAX_RETRIES,
    isolatedTirion: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new RunnerConfigError(`Missing value for argument "${arg}".`, 'INVALID_ARGS');
      }
      i += 1;
      return argv[i];
    };

    if (arg === '--preflight') {
      options.mode = 'preflight';
    } else if (arg === '--live') {
      options.mode = 'live';
    } else if (arg === '--shift') {
      options.mode = 'shift';
    } else if (arg === '--mode') {
      const mode = nextValue();
      if (!VALID_CLI_MODES.has(mode)) {
        throw new RunnerConfigError(`Unsupported --mode "${mode}". Use "preflight", "live", or "shift".`, 'INVALID_ARGS');
      }
      options.mode = mode;
    } else if (arg === '--hours') {
      const h = Number(nextValue());
      if (!Number.isFinite(h) || h <= 0) {
        throw new RunnerConfigError('--hours must be a positive number.', 'INVALID_ARGS');
      }
      options.durationMs = Math.max(1, Math.round(h * 60 * 60 * 1000));
    } else if (arg === '--duration-ms') {
      const ms = Number(nextValue());
      if (!Number.isInteger(ms) || ms < 1) {
        throw new RunnerConfigError('--duration-ms must be a positive integer.', 'INVALID_ARGS');
      }
      options.durationMs = ms;
    } else if (arg === '--interval-ms') {
      const ms = Number(nextValue());
      if (!Number.isInteger(ms) || ms < 0) {
        throw new RunnerConfigError('--interval-ms must be a non-negative integer.', 'INVALID_ARGS');
      }
      options.intervalMs = ms;
    } else if (arg === '--heartbeat-ms') {
      const ms = Number(nextValue());
      if (!Number.isInteger(ms) || ms < 10) {
        throw new RunnerConfigError('--heartbeat-ms must be an integer >= 10.', 'INVALID_ARGS');
      }
      options.heartbeatMs = ms;
    } else if (arg === '--max-cycles') {
      const n = Number(nextValue());
      if (!Number.isInteger(n) || n < 1) {
        throw new RunnerConfigError('--max-cycles must be a positive integer.', 'INVALID_ARGS');
      }
      options.maxCycles = n;
    } else if (arg === '--max-retries') {
      const n = Number(nextValue());
      if (!Number.isInteger(n) || n < 0) {
        throw new RunnerConfigError('--max-retries must be a non-negative integer.', 'INVALID_ARGS');
      }
      options.maxRetries = n;
    } else if (arg === '--isolated-tirion') {
      options.isolatedTirion = true;
    } else if (arg === '--workspace') {
      options.workspaceDir = path.resolve(nextValue());
    } else if (arg === '--runs-dir') {
      options.runsDir = path.resolve(nextValue());
    } else if (arg === '--env-file') {
      options.envFile = path.resolve(nextValue());
    } else if (arg === '--max-issues') {
      const n = Number(nextValue());
      if (!Number.isInteger(n) || n < 1) {
        throw new RunnerConfigError('--max-issues must be a positive integer.', 'INVALID_ARGS');
      }
      options.maxIssues = n;
    } else if (arg === '--branch') {
      options.branch = nextValue().trim();
    } else if (arg === '--api-mode') {
      const apiMode = nextValue().trim();
      if (!VALID_API_MODES.has(apiMode)) {
        throw new RunnerConfigError(`--api-mode must be "legacy" or "modern", got "${apiMode}".`, 'INVALID_ARGS');
      }
      options.apiMode = apiMode;
    } else if (arg === '--tirion-path') {
      options.tirionPath = nextValue().trim();
    } else if (arg === '--tirion-timeout') {
      const s = Number(nextValue());
      if (!Number.isInteger(s) || s < 1) {
        throw new RunnerConfigError('--tirion-timeout must be a positive integer (seconds).', 'INVALID_ARGS');
      }
      options.tirionTimeoutSeconds = s;
    } else if (arg === '--test-timeout-ms') {
      const ms = Number(nextValue());
      if (!Number.isInteger(ms) || ms < 1000) {
        throw new RunnerConfigError('--test-timeout-ms must be an integer >= 1000.', 'INVALID_ARGS');
      }
      options.testTimeoutMs = ms;
    } else if (arg === '--probe-omega') {
      options.probeOmega = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--no-report') {
      options.writeReport = false;
    } else if (arg === '--allow-reserved-targets') {
      options.allowReservedTargets = true;
    } else {
      throw new RunnerConfigError(`Unknown argument "${arg}".`, 'INVALID_ARGS');
    }
  }

  return options;
}

function resolveOmegaProviderName(env = process.env) {
  const raw = typeof env.OMEGA_PROVIDER === 'string' ? env.OMEGA_PROVIDER.trim().toLowerCase() : '';
  if (!raw) return 'anthropic';
  if (!VALID_OMEGA_PROVIDERS.has(raw)) {
    throw new RunnerConfigError(
      `Unsupported OMEGA_PROVIDER "${raw}". Use "google", "anthropic", or "ollama".`,
      'INVALID_OMEGA_PROVIDER'
    );
  }
  return raw;
}

function resolveGoogleConfig(env = process.env) {
  const rawApiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY : '';
  if (CONTROL_CHAR_RE.test(rawApiKey)) {
    throw new RunnerConfigError('GEMINI_API_KEY must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  const apiKey = rawApiKey.trim();
  if (!apiKey) {
    throw new RunnerConfigError('Missing GEMINI_API_KEY for Google Gemini provider.', 'MISSING_GEMINI_API_KEY');
  }

  const rawModel = typeof env.GEMINI_MODEL === 'string' ? env.GEMINI_MODEL : '';
  if (CONTROL_CHAR_RE.test(rawModel)) {
    throw new RunnerConfigError('GEMINI_MODEL must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  const model = rawModel.trim() || DEFAULT_GEMINI_MODEL;

  const rawBaseUrl = typeof env.GEMINI_BASE_URL === 'string' && env.GEMINI_BASE_URL.trim()
    ? env.GEMINI_BASE_URL.trim()
    : DEFAULT_GEMINI_BASE_URL;
  if (CONTROL_CHAR_RE.test(rawBaseUrl)) {
    throw new RunnerConfigError('GEMINI_BASE_URL must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch (_) {
    throw new RunnerConfigError('GEMINI_BASE_URL must be a valid URL.', 'INVALID_OMEGA_CONFIG');
  }
  if (parsed.protocol !== 'https:') {
    throw new RunnerConfigError('GEMINI_BASE_URL must use https:.', 'INVALID_OMEGA_CONFIG');
  }
  if (parsed.username || parsed.password) {
    throw new RunnerConfigError('GEMINI_BASE_URL must not contain embedded credentials.', 'INVALID_OMEGA_CONFIG');
  }
  parsed.search = '';
  parsed.hash = '';
  let baseUrl = parsed.toString();
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);

  return {
    id: 'google-live',
    providerType: 'google',
    authMode: 'apiKey',
    tokenEnvVar: 'GEMINI_API_KEY',
    baseUrl,
    baseUrlOrigin: parsed.origin,
    model
  };
}

function createGoogleLiveProvider(env = process.env, options = {}) {
  const cfg = resolveGoogleConfig(env);
  const providerOpts = {
    id: cfg.id,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    apiKey: env.GEMINI_API_KEY.trim(),
    timeoutMs: options.timeoutMs || 30000
  };
  if (typeof options.fetchImpl === 'function') {
    providerOpts.fetch = options.fetchImpl;
  }
  const provider = new ChatCompletionsCompatibleProvider(providerOpts);
  return { provider, config: cfg };
}

function resolveOllamaConfig(env = process.env) {
  const rawModel = typeof env.OLLAMA_MODEL === 'string' ? env.OLLAMA_MODEL : '';
  if (CONTROL_CHAR_RE.test(rawModel)) {
    throw new RunnerConfigError('OLLAMA_MODEL must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  const model = rawModel.trim();
  if (!model) {
    throw new RunnerConfigError('Missing OLLAMA_MODEL for Ollama local provider.', 'MISSING_OLLAMA_MODEL');
  }

  const rawBaseUrl = typeof env.OLLAMA_BASE_URL === 'string' && env.OLLAMA_BASE_URL.trim()
    ? env.OLLAMA_BASE_URL.trim()
    : DEFAULT_OLLAMA_BASE_URL;
  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch (_) {
    throw new RunnerConfigError('OLLAMA_BASE_URL must be a valid URL.', 'INVALID_OMEGA_CONFIG');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RunnerConfigError('OLLAMA_BASE_URL must use http: or https:.', 'INVALID_OMEGA_CONFIG');
  }
  if (parsed.username || parsed.password) {
    throw new RunnerConfigError('OLLAMA_BASE_URL must not contain embedded credentials.', 'INVALID_OMEGA_CONFIG');
  }
  parsed.search = '';
  parsed.hash = '';
  let baseUrl = parsed.toString();
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);

  let numCtx = 4096;
  if (typeof env.OLLAMA_NUM_CTX === 'string' && env.OLLAMA_NUM_CTX.trim()) {
    const n = Number(env.OLLAMA_NUM_CTX.trim());
    if (!Number.isInteger(n) || n < 256 || n > 131072) {
      throw new RunnerConfigError('OLLAMA_NUM_CTX must be an integer between 256 and 131072.', 'INVALID_OMEGA_CONFIG');
    }
    numCtx = n;
  }

  const rawKeepAlive = typeof env.OLLAMA_KEEP_ALIVE === 'string' ? env.OLLAMA_KEEP_ALIVE : '';
  if (rawKeepAlive && CONTROL_CHAR_RE.test(rawKeepAlive)) {
    throw new RunnerConfigError('OLLAMA_KEEP_ALIVE must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  const keepAlive = rawKeepAlive.trim() ? rawKeepAlive.trim() : undefined;

  return {
    id: 'ollama-live',
    providerType: 'ollama',
    authMode: 'none',
    billing: 'free',
    baseUrl,
    baseUrlOrigin: parsed.origin,
    model,
    numCtx,
    keepAlive
  };
}

function createOllamaLiveProvider(env = process.env, options = {}) {
  const cfg = resolveOllamaConfig(env);
  const providerOpts = {
    id: cfg.id,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    numCtx: cfg.numCtx,
    billing: 'free',
    format: 'json',
    timeoutMs: options.timeoutMs || 120000
  };
  if (cfg.keepAlive !== undefined) {
    providerOpts.keepAlive = cfg.keepAlive;
  }
  if (typeof options.fetchImpl === 'function') {
    providerOpts.fetch = options.fetchImpl;
  }
  const provider = createOllamaChatProvider(providerOpts);
  return { provider, config: cfg };
}

function resolveOmegaConfig(env = process.env) {
  const hasAuthToken = typeof env.ANTHROPIC_AUTH_TOKEN === 'string' && env.ANTHROPIC_AUTH_TOKEN.trim().length > 0;
  const hasApiKey = typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim().length > 0;

  if (!hasAuthToken && !hasApiKey) {
    throw new RunnerConfigError(
      'Missing Omega live model credentials (set ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY).',
      'MISSING_OMEGA_CREDENTIALS'
    );
  }

  const rawModel = typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL : '';
  if (CONTROL_CHAR_RE.test(rawModel)) {
    throw new RunnerConfigError('ANTHROPIC_MODEL must not contain control characters.', 'INVALID_OMEGA_CONFIG');
  }
  const model = rawModel.trim();
  if (!model) {
    throw new RunnerConfigError('Missing ANTHROPIC_MODEL for Omega live provider.', 'MISSING_OMEGA_MODEL');
  }

  const requestedAuthMode = typeof env.OMEGA_ANTHROPIC_AUTH_MODE === 'string'
    ? env.OMEGA_ANTHROPIC_AUTH_MODE.trim()
    : '';
  const authMode = requestedAuthMode || (hasAuthToken ? 'oauth' : 'apiKey');
  if (!VALID_AUTH_MODES.has(authMode)) {
    throw new RunnerConfigError(
      `Unsupported OMEGA_ANTHROPIC_AUTH_MODE "${authMode}". Use "oauth" or "apiKey".`,
      'INVALID_OMEGA_CONFIG'
    );
  }

  const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL.trim()
    ? env.ANTHROPIC_BASE_URL.trim()
    : undefined;

  if (baseUrl) {
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch (_) {
      throw new RunnerConfigError('ANTHROPIC_BASE_URL must be a valid URL.', 'INVALID_OMEGA_CONFIG');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new RunnerConfigError('ANTHROPIC_BASE_URL must use https: or http:.', 'INVALID_OMEGA_CONFIG');
    }
    if (parsed.username || parsed.password) {
      throw new RunnerConfigError('ANTHROPIC_BASE_URL must not contain embedded credentials.', 'INVALID_OMEGA_CONFIG');
    }
  }

  const tokenEnvVar = authMode === 'oauth' && hasAuthToken
    ? 'ANTHROPIC_AUTH_TOKEN'
    : hasApiKey
      ? 'ANTHROPIC_API_KEY'
      : 'ANTHROPIC_AUTH_TOKEN';

  return {
    id: 'anthropic-live',
    providerType: 'anthropic',
    authMode,
    billing: 'paid',
    tokenEnvVar,
    baseUrl,
    baseUrlOrigin: baseUrl ? new URL(baseUrl).origin : 'https://api.anthropic.com',
    model
  };
}

function createOmegaLiveProvider(env = process.env, options = {}) {
  const selected = resolveOmegaProviderName(env);
  if (selected === 'google') {
    return createGoogleLiveProvider(env, options);
  }
  if (selected === 'ollama') {
    return createOllamaLiveProvider(env, options);
  }
  const cfg = resolveOmegaConfig(env);
  const provider = new AnthropicMessagesProvider({
    id: cfg.id,
    authMode: cfg.authMode,
    token: () => {
      const val = env[cfg.tokenEnvVar];
      return typeof val === 'string' ? val.trim() : '';
    },
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    timeoutMs: options.timeoutMs || 30000,
    totalTimeoutMs: options.totalTimeoutMs || 60000
  });
  return { provider, config: cfg };
}

function resolveSonarSettings(env = process.env, overrides = {}) {
  const config = loadSonarQubeConfig(env);
  const rawApiMode = overrides.apiMode || env.SONARQUBE_API_MODE || '';
  const apiMode = typeof rawApiMode === 'string' ? rawApiMode.trim() : '';
  if (!VALID_API_MODES.has(apiMode)) {
    throw new RunnerConfigError(
      `Missing or invalid SONARQUBE_API_MODE ("${apiMode}"). Explicit "legacy" or "modern" is required.`,
      'INVALID_SONAR_API_MODE'
    );
  }
  const branch = overrides.branch !== null && overrides.branch !== undefined
    ? overrides.branch
    : (typeof env.SONARQUBE_BRANCH === 'string' && env.SONARQUBE_BRANCH.trim() ? env.SONARQUBE_BRANCH.trim() : null);

  return {
    config,
    apiMode,
    branch,
    organization: typeof env.SONARQUBE_ORGANIZATION === 'string' && env.SONARQUBE_ORGANIZATION.trim()
      ? env.SONARQUBE_ORGANIZATION.trim()
      : null
  };
}

function resolveTirionPath(env = process.env, override = null) {
  if (override && typeof override === 'string' && override.trim()) {
    return override.trim();
  }
  if (typeof env.TIRION_CLI_PATH === 'string' && env.TIRION_CLI_PATH.trim()) {
    return env.TIRION_CLI_PATH.trim();
  }
  return DEFAULT_TIRION_EXE;
}

function acquireRunLock(runsDir, lockFileName = DEFAULT_LOCK_FILE) {
  fs.mkdirSync(runsDir, { recursive: true });
  const lockPath = path.join(runsDir, lockFileName);
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2);

  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
    if (err && err.code === 'EEXIST') {
      let detail = 'another process';
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (existing && existing.pid) detail = `PID ${existing.pid} (started ${existing.startedAt || 'unknown'})`;
      } catch (_) { /* ignore unreadable lock content */ }
      throw new RunnerConfigError(
        `Refusing concurrent execution: lock file "${lockPath}" is already held by ${detail}.`,
        'DUPLICATE_RUN'
      );
    }
    throw err;
  }

  return function releaseRunLock() {
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  };
}

function runReadOnlyCommand(command, args, cwd, timeoutMs = 15000, spawnSyncImpl = spawnSync) {
  const result = spawnSyncImpl(command, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    windowsHide: true
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout.trim() : '',
    stderr: typeof result.stderr === 'string' ? result.stderr.trim() : '',
    error: result.error ? result.error.message : null
  };
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function checkReservedTargets(workspaceDir, targets = RESERVED_TARGETS) {
  const results = [];
  for (const target of targets) {
    const fullPath = path.join(workspaceDir, target.relativePath);
    if (!fs.existsSync(fullPath)) {
      results.push({
        ...target,
        exists: false,
        actualSha256: null,
        unchanged: false
      });
      continue;
    }
    const actualSha256 = sha256File(fullPath);
    results.push({
      ...target,
      exists: true,
      actualSha256,
      unchanged: actualSha256 === target.expectedSha256
    });
  }
  return results;
}

async function runPreflight(options = {}) {
  const workspaceDir = options.workspaceDir || DEFAULT_WORKSPACE_DIR;
  const runsDir = options.runsDir || DEFAULT_RUNS_DIR;
  const env = options.env || process.env;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const fetchImpl = options.fetchImpl || global.fetch;
  const createOmegaProviderImpl = options.createOmegaProviderImpl || createOmegaLiveProvider;
  const createSonarClientImpl = options.createSonarClientImpl || createCompatibleSonarQubeClient;
  const tirionPath = resolveTirionPath(env, options.tirionPath);

  const checks = [];
  const record = (name, ok, detail, extra = {}) => {
    checks.push({ name, status: ok ? 'PASS' : 'FAIL', detail, ...extra });
  };

  // 1. Workspace identity
  try {
    const validated = validateWorkspace(workspaceDir, workspaceDir);
    record('workspace', true, validated.workspaceDir);
  } catch (err) {
    record('workspace', false, safeMessage(err, env));
  }

  // 2. Git identity & sync (read-only)
  const gitTop = runReadOnlyCommand('git', ['rev-parse', '--show-toplevel'], workspaceDir, 10000, spawnSyncImpl);
  const gitBranch = runReadOnlyCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspaceDir, 10000, spawnSyncImpl);
  const gitHead = runReadOnlyCommand('git', ['rev-parse', 'HEAD'], workspaceDir, 10000, spawnSyncImpl);
  const gitRemote = runReadOnlyCommand('git', ['remote', 'get-url', 'origin'], workspaceDir, 10000, spawnSyncImpl);
  const gitStatus = runReadOnlyCommand('git', ['status', '--porcelain'], workspaceDir, 10000, spawnSyncImpl);
  const gitOk = gitTop.ok && gitBranch.ok && gitHead.ok && gitRemote.ok && gitStatus.ok;
  record(
    'git',
    gitOk,
    gitOk
      ? `branch=${gitBranch.stdout}, head=${gitHead.stdout}, dirtyFiles=${gitStatus.stdout ? gitStatus.stdout.split(/\r?\n/).length : 0}`
      : 'Git repository inspection failed.',
    {
      branch: gitBranch.stdout || null,
      head: gitHead.stdout || null,
      remote: gitRemote.stdout || null,
      clean: gitStatus.ok ? gitStatus.stdout === '' : null
    }
  );

  // 3. Reserved target file integrity (read-only SHA-256)
  const reservedResults = checkReservedTargets(workspaceDir, options.reservedTargets || RESERVED_TARGETS);
  const allReservedUnchanged = reservedResults.every((r) => r.exists && r.unchanged);
  record(
    'reserved_files',
    allReservedUnchanged,
    allReservedUnchanged
      ? `${reservedResults.length}/${reservedResults.length} reserved files unchanged`
      : 'One or more reserved demonstration files changed or are missing.',
    { targets: reservedResults }
  );

  // 4. Environment variable presence (never values)
  let selectedProvider = 'anthropic';
  try {
    selectedProvider = resolveOmegaProviderName(env);
  } catch (_) {
    selectedProvider = 'invalid';
  }
  const envPresence = {
    OMEGA_PROVIDER: selectedProvider,
    SONARQUBE_URL: Boolean(env.SONARQUBE_URL && String(env.SONARQUBE_URL).trim()),
    SONARQUBE_TOKEN: Boolean(env.SONARQUBE_TOKEN && String(env.SONARQUBE_TOKEN).trim()),
    SONARQUBE_PROJECT_KEY: Boolean(env.SONARQUBE_PROJECT_KEY && String(env.SONARQUBE_PROJECT_KEY).trim()),
    SONARQUBE_ORGANIZATION: Boolean(env.SONARQUBE_ORGANIZATION && String(env.SONARQUBE_ORGANIZATION).trim()),
    SONARQUBE_BRANCH: Boolean(env.SONARQUBE_BRANCH && String(env.SONARQUBE_BRANCH).trim()),
    SONARQUBE_API_MODE: Boolean(env.SONARQUBE_API_MODE && String(env.SONARQUBE_API_MODE).trim()),
    GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim()),
    GEMINI_MODEL: Boolean(env.GEMINI_MODEL && String(env.GEMINI_MODEL).trim()),
    GEMINI_BASE_URL: Boolean(env.GEMINI_BASE_URL && String(env.GEMINI_BASE_URL).trim()),
    OLLAMA_BASE_URL: Boolean(env.OLLAMA_BASE_URL && String(env.OLLAMA_BASE_URL).trim()),
    OLLAMA_MODEL: Boolean(env.OLLAMA_MODEL && String(env.OLLAMA_MODEL).trim()),
    ANTHROPIC_AUTH_TOKEN: Boolean(env.ANTHROPIC_AUTH_TOKEN && String(env.ANTHROPIC_AUTH_TOKEN).trim()),
    ANTHROPIC_API_KEY: Boolean(env.ANTHROPIC_API_KEY && String(env.ANTHROPIC_API_KEY).trim()),
    ANTHROPIC_BASE_URL: Boolean(env.ANTHROPIC_BASE_URL && String(env.ANTHROPIC_BASE_URL).trim()),
    ANTHROPIC_MODEL: Boolean(env.ANTHROPIC_MODEL && String(env.ANTHROPIC_MODEL).trim())
  };
  const omegaEnvOk = selectedProvider === 'google'
    ? envPresence.GEMINI_API_KEY
    : selectedProvider === 'ollama'
      ? envPresence.OLLAMA_MODEL
      : selectedProvider === 'anthropic'
        ? (envPresence.ANTHROPIC_AUTH_TOKEN || envPresence.ANTHROPIC_API_KEY) && envPresence.ANTHROPIC_MODEL
        : false;
  const requiredEnvOk = envPresence.SONARQUBE_URL &&
    envPresence.SONARQUBE_TOKEN &&
    envPresence.SONARQUBE_PROJECT_KEY &&
    envPresence.SONARQUBE_API_MODE &&
    omegaEnvOk;
  record(
    'env_config',
    requiredEnvOk,
    requiredEnvOk ? 'All required live environment variables are present.' : 'One or more required live environment variables are missing.',
    { presence: envPresence }
  );

  // 5. Authenticated SonarQube API check (read-only) + client compatibility check
  let sonarSettings = null;
  try {
    sonarSettings = resolveSonarSettings(env, { apiMode: options.apiMode, branch: options.branch });
    const base = sonarSettings.config.baseUrl;
    const headers = { Authorization: `Bearer ${sonarSettings.config.token}`, Accept: 'application/json' };
    const authRes = await fetchImpl(`${base}/api/authentication/validate`, { method: 'GET', headers, redirect: 'error' });
    const authData = await authRes.json();
    if (!authRes.ok || !authData || authData.valid !== true) {
      throw new RunnerConfigError(`SonarQube authentication validation returned HTTP ${authRes.status} (valid=${authData && authData.valid}).`, 'SONAR_AUTH_FAILED');
    }

    const compUrl = `${base}/api/components/show?component=${encodeURIComponent(sonarSettings.config.projectKey)}`;
    const compRes = await fetchImpl(compUrl, { method: 'GET', headers, redirect: 'error' });
    const compData = await compRes.json();
    if (!compRes.ok || !compData || !compData.component) {
      throw new RunnerConfigError(`SonarQube project access failed with HTTP ${compRes.status}.`, 'SONAR_PROJECT_FAILED');
    }

    const issueParams = new URLSearchParams({
      componentKeys: sonarSettings.config.projectKey,
      ps: '100'
    });
    if (sonarSettings.apiMode === 'modern') {
      issueParams.set('issueStatuses', 'OPEN,CONFIRMED');
    } else {
      issueParams.set('statuses', 'OPEN,CONFIRMED,REOPENED');
    }
    const issuesRes = await fetchImpl(`${base}/api/issues/search?${issueParams.toString()}`, { method: 'GET', headers, redirect: 'error' });
    const issuesData = await issuesRes.json();
    if (!issuesRes.ok || !issuesData || !Array.isArray(issuesData.issues)) {
      throw new RunnerConfigError(`SonarQube /api/issues/search?componentKeys=... returned HTTP ${issuesRes.status}.`, 'SONAR_ISSUES_FAILED');
    }

    const sonarClient = createSonarClientImpl({ env, fetchImpl });
    const qg = await sonarClient.fetchQualityGateStatus(sonarSettings.branch ? { branch: sonarSettings.branch } : {});
    const openKeys = issuesData.issues.map((i) => i.key);
    const reservedOpen = (options.reservedTargets || RESERVED_TARGETS).every((t) => openKeys.includes(t.issueKey));

    record(
      'sonarqube_auth',
      true,
      `Authenticated read OK: project=${compData.component.key}, org=${compData.component.organization}, openIssues=${issuesData.total}, reservedOpen=${reservedOpen}`,
      {
        projectKey: compData.component.key,
        organization: compData.component.organization,
        visibility: compData.component.visibility,
        openIssues: issuesData.total,
        reservedOpen
      }
    );

    record(
      'quality_gate',
      qg.status === 'OK',
      qg.status === 'OK'
        ? 'Quality Gate status is OK.'
        : `Quality Gate status is ${qg.status} (NOT passing; exact "OK" is required).`,
      { qualityGateStatus: qg.status }
    );

    // Explicitly check SonarQube client compatibility via the active client/adapter.
    try {
      const clientIssuesQuery = sonarSettings.apiMode === 'modern'
        ? { issueStatuses: 'OPEN,CONFIRMED', maxPages: 1 }
        : { statuses: 'OPEN,CONFIRMED,REOPENED', maxPages: 1 };
      if (sonarSettings.branch) clientIssuesQuery.branch = sonarSettings.branch;
      await sonarClient.fetchAllIssues(clientIssuesQuery);
      record(
        'sonarqube_client_compat',
        true,
        sonarClient.isSonarCloudCompatEnabled
          ? 'fetchAllIssues() succeeded via sonarqube-cloud-adapter.js (protected sonarqube-client.js untouched).'
          : 'sonarqube-client.js fetchAllIssues() succeeded.'
      );
    } catch (compatErr) {
      record('sonarqube_client_compat', false, safeMessage(compatErr, env));
    }
  } catch (err) {
    record('sonarqube_auth', false, safeMessage(err, env));
  }

  // 6. Omega provider config (+ optional live probe)
  try {
    const { provider, config } = createOmegaProviderImpl(env);
    if (options.probeOmega) {
      if (config.providerType === 'ollama' && config.baseUrl) {
        const tagsRes = await fetchImpl(`${config.baseUrl}/api/tags`, { method: 'GET', redirect: 'error' });
        if (!tagsRes.ok) {
          throw new RunnerConfigError(`Ollama /api/tags returned HTTP ${tagsRes.status}.`, 'OLLAMA_UNREACHABLE');
        }
        const tagsData = await tagsRes.json();
        const modelNames = Array.isArray(tagsData && tagsData.models) ? tagsData.models.map((m) => m.name) : [];
        if (!modelNames.includes(config.model)) {
          throw new RunnerConfigError(
            `Ollama model "${config.model}" not found locally. Available: ${modelNames.join(', ') || 'none'}.`,
            'OLLAMA_MODEL_MISSING'
          );
        }
      }
      await provider.generate({
        agent: { id: 'preflight-probe', name: 'Preflight Probe', instructions: 'Reply with {"status":"ok"}', model: config.id },
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
        maxOutputTokens: 24
      });
      record(
        'omega_provider',
        true,
        `Live probe OK (provider=${config.providerType || 'anthropic'}, origin=${config.baseUrlOrigin}, model=${config.model}, authMode=${config.authMode})`,
        { providerType: config.providerType || 'anthropic', billing: config.billing || 'unknown', baseUrlOrigin: config.baseUrlOrigin, model: config.model }
      );
    } else {
      record(
        'omega_provider',
        true,
        `Configured (not live-probed; use --probe-omega): provider=${config.providerType || 'anthropic'}, origin=${config.baseUrlOrigin}, model=${config.model}, authMode=${config.authMode}`,
        { liveProbed: false, providerType: config.providerType || 'anthropic', billing: config.billing || 'unknown', baseUrlOrigin: config.baseUrlOrigin, model: config.model, authMode: config.authMode }
      );
    }
  } catch (err) {
    record('omega_provider', false, safeMessage(err, env));
  }

  // 7. Tirion CLI availability (read-only --version)
  const tirionExists = path.isAbsolute(tirionPath) ? fs.existsSync(tirionPath) : true;
  if (!tirionExists) {
    record('tirion_cli', false, `Tirion executable not found at "${tirionPath}".`);
  } else {
    const tirionVer = runReadOnlyCommand(tirionPath, ['--version'], workspaceDir, 10000, spawnSyncImpl);
    record('tirion_cli', tirionVer.ok, tirionVer.ok ? tirionVer.stdout : (tirionVer.error || tirionVer.stderr || 'tirion --version failed'));
  }

  // 8. Checkpoint & log directories (read-only existence check)
  const runsExists = fs.existsSync(runsDir) && fs.statSync(runsDir).isDirectory();
  const statePath = path.join(runsDir, 'task-state.json');
  const existingState = runsExists && fs.existsSync(statePath) ? loadTasks(statePath) : null;
  record(
    'runs_dir',
    runsExists,
    runsExists
      ? `runsDir=${runsDir}, taskStateExists=${Boolean(existingState)}, completed=${existingState ? existingState.completed.length : 0}`
      : `runs directory does not exist: ${runsDir}`
  );

  const ok = checks.every((c) => c.status === 'PASS');
  return {
    mode: 'preflight',
    readOnly: true,
    checkedAt: new Date().toISOString(),
    ok,
    checks
  };
}

async function runLiveShift(options = {}) {
  const workspaceDir = options.workspaceDir || DEFAULT_WORKSPACE_DIR;
  const runsDir = options.runsDir || DEFAULT_RUNS_DIR;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || global.fetch;
  const createOmegaProviderImpl = options.createOmegaProviderImpl || createOmegaLiveProvider;
  const createSonarClientImpl = options.createSonarClientImpl || createCompatibleSonarQubeClient;
  const coordinatorImpl = options.coordinatorImpl || runCoordinatorShift;
  const reportImpl = options.reportImpl || writeMorningReport;
  const logImpl = options.logImpl || logJSONL;
  const tirionPath = resolveTirionPath(env, options.tirionPath);

  // Fail closed on missing/invalid configuration before acquiring lock or invoking any agent.
  const sonarSettings = resolveSonarSettings(env, { apiMode: options.apiMode, branch: options.branch });
  const { provider, config: omegaConfig } = createOmegaProviderImpl(env);
  const sonarClient = createSonarClientImpl({ env, fetchImpl });

  if (path.isAbsolute(tirionPath) && !fs.existsSync(tirionPath)) {
    throw new RunnerConfigError(`Tirion executable not found at "${tirionPath}".`, 'TIRION_NOT_FOUND');
  }

  validateWorkspace(workspaceDir, workspaceDir);

  if (!options.allowReservedTargets) {
    const reservedPresent = checkReservedTargets(workspaceDir, options.reservedTargets || RESERVED_TARGETS)
      .some((r) => r.exists && r.unchanged);
    if (reservedPresent) {
      throw new RunnerConfigError(
        'Refusing live execution while reserved demonstration files are protected. Pass --allow-reserved-targets only with explicit authorization.',
        'RESERVED_TARGETS_PROTECTED'
      );
    }
  }

  const releaseLock = acquireRunLock(runsDir, options.lockFileName || DEFAULT_LOCK_FILE);
  try {
    logImpl('runner.started', {
      mode: 'live',
      workspaceDir,
      projectKey: sonarSettings.config.projectKey,
      branch: sonarSettings.branch,
      apiMode: sonarSettings.apiMode,
      omegaModel: omegaConfig.model,
      omegaOrigin: omegaConfig.baseUrlOrigin,
      maxIssues: options.maxIssues || 1
    }, runsDir);

    const shiftResult = await coordinatorImpl({
      sonarClient,
      sonarApiMode: sonarSettings.apiMode,
      branch: sonarSettings.branch,
      providers: [provider],
      model: omegaConfig.id,
      workspaceDir,
      allowedRootDir: workspaceDir,
      tirionPath,
      tirionTimeoutSeconds: options.tirionTimeoutSeconds || 300,
      testTimeoutMs: options.testTimeoutMs || 120000,
      runsDir,
      maxIssues: options.maxIssues || 1,
      parentEnv: env,
      executeTirion: true,
      executeVerification: true,
      spawnImpl: options.spawnImpl,
      tirionSpawnImpl: options.tirionSpawnImpl,
      testSpawnImpl: options.testSpawnImpl
    });

    let report = null;
    if (options.writeReport !== false) {
      report = reportImpl({ runsDir });
    }

    logImpl('runner.finished', {
      mode: 'live',
      runId: shiftResult.runId,
      outcomesCount: shiftResult.outcomes.length,
      skippedCount: shiftResult.skippedTasks.length,
      completedCount: shiftResult.completedCount,
      reportPath: report ? report.targetPath : null
    }, runsDir);

    return {
      mode: 'live',
      ok: true,
      shiftResult,
      reportPath: report ? report.targetPath : null
    };
  } catch (err) {
    try {
      logImpl('runner.failed', {
        mode: 'live',
        errorCode: err && err.code ? err.code : 'RUNNER_ERROR',
        message: safeMessage(err, env)
      }, runsDir);
    } catch (_) {
      // Preserve original error if logging itself fails.
    }
    throw err;
  } finally {
    releaseLock();
  }
}

async function runShiftMode(options = {}) {
  const workspaceDir = options.workspaceDir || DEFAULT_WORKSPACE_DIR;
  const runsDir = options.runsDir || DEFAULT_RUNS_DIR;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || global.fetch;
  const createOmegaProviderImpl = options.createOmegaProviderImpl || createOmegaLiveProvider;
  const createSonarClientImpl = options.createSonarClientImpl || createCompatibleSonarQubeClient;
  const shiftImpl = options.shiftImpl || runSixHourShift;
  const tirionPath = resolveTirionPath(env, options.tirionPath);

  if (options.allowReservedTargets) {
    throw new RunnerConfigError(
      'Refusing --allow-reserved-targets in --shift mode; reserved demonstration files must remain protected.',
      'RESERVED_TARGETS_PROTECTED'
    );
  }

  const sonarSettings = resolveSonarSettings(env, { apiMode: options.apiMode, branch: options.branch });
  const { provider, config: omegaConfig } = createOmegaProviderImpl(env);
  const sonarClient = createSonarClientImpl({ env, fetchImpl });

  if (options.isolatedTirion && path.isAbsolute(tirionPath) && !fs.existsSync(tirionPath)) {
    throw new RunnerConfigError(`Tirion executable not found at "${tirionPath}".`, 'TIRION_NOT_FOUND');
  }

  validateWorkspace(workspaceDir, workspaceDir);

  const shiftResult = await shiftImpl({
    sonarClient,
    providers: [provider],
    model: omegaConfig.id,
    branch: sonarSettings.branch,
    runsDir,
    durationMs: options.durationMs !== undefined ? options.durationMs : DEFAULT_DURATION_MS,
    intervalMs: options.intervalMs !== undefined ? options.intervalMs : DEFAULT_INTERVAL_MS,
    heartbeatMs: options.heartbeatMs !== undefined ? options.heartbeatMs : DEFAULT_HEARTBEAT_MS,
    maxCycles: options.maxCycles !== undefined ? options.maxCycles : null,
    maxRetries: options.maxRetries !== undefined ? options.maxRetries : DEFAULT_MAX_RETRIES,
    tirionPath,
    tirionTimeoutSeconds: options.tirionTimeoutSeconds || 90,
    parentEnv: env,
    allowIsolatedTirionProbe: Boolean(options.isolatedTirion),
    writeReport: options.writeReport !== false,
    spawnImpl: options.spawnImpl,
    runScoutFn: options.runScoutFn,
    isolatedProbeRunner: options.isolatedProbeRunner,
    signal: options.signal
  });

  return {
    mode: 'shift',
    ...shiftResult
  };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env || process.env;
  const options = parseArgs(argv);
  if (deps.loadEnv !== false) {
    loadEnvFile(options.envFile, env);
  }

  const result = options.mode === 'live'
    ? await runLiveShift({ ...options, env, ...deps })
    : options.mode === 'shift'
      ? await runShiftMode({ ...options, env, ...deps })
      : await runPreflight({ ...options, env, ...deps });

  if (options.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (options.mode === 'preflight') {
    process.stdout.write(`NightShift AI Read-Only Preflight (${result.ok ? 'PASS' : 'BLOCKED'})\n`);
    for (const check of result.checks) {
      process.stdout.write(`[${check.status}] ${check.name}: ${check.detail}\n`);
    }
  } else if (options.mode === 'shift') {
    process.stdout.write(
      `NightShift AI Shift Finished (runId=${result.runId}, status=${result.status}, reason=${result.stopReason || 'none'}, cycles=${result.snapshot.cyclesCompleted}, reachedTarget=${result.snapshot.reachedTargetDuration}, elapsedMs=${result.snapshot.cumulativeElapsedMs})\n`
    );
  } else {
    process.stdout.write(
      `NightShift AI Live Shift Complete (runId=${result.shiftResult.runId}, outcomes=${result.shiftResult.outcomes.length}, skipped=${result.shiftResult.skippedTasks.length}, report=${result.reportPath || 'none'})\n`
    );
  }

  process.exitCode = result.ok ? 0 : 1;
  return result;
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`NightShift AI Error: ${safeMessage(err, process.env)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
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
  createOmegaLiveProvider,
  resolveSonarSettings,
  acquireRunLock,
  checkReservedTargets,
  runPreflight,
  runLiveShift,
  runShiftMode,
  main
};
