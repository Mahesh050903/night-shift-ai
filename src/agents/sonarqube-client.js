'use strict';

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const MAX_SEARCH_RESULTS = 10000;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_PAGES = 100;
const ALLOWED_ENDPOINTS = new Set([
  '/api/issues/search',
  '/api/qualitygates/project_status',
  '/api/project_analyses/search'
]);
const OPEN_STATUSES = new Set(['OPEN', 'CONFIRMED', 'REOPENED']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

class SonarQubeError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SonarQubeError';
    this.code = options.code || 'SONARQUBE_ERROR';
    this.status = options.status !== undefined ? options.status : null;
    this.endpoint = options.endpoint || null;
    this.retryAfterSeconds = options.retryAfterSeconds !== undefined ? options.retryAfterSeconds : null;
  }
}

function redactSecret(text, secret) {
  if (typeof text !== 'string') return '';
  if (!secret || typeof secret !== 'string') return text;

  let result = text.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) {
    result = result.split(encoded).join('[REDACTED]');
  }
  const basicPair = Buffer.from(`${secret}:`, 'utf8').toString('base64');
  if (basicPair) {
    result = result.split(basicPair).join('[REDACTED]');
  }
  const plainBase64 = Buffer.from(secret, 'utf8').toString('base64');
  if (plainBase64 && plainBase64 !== basicPair) {
    result = result.split(plainBase64).join('[REDACTED]');
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new SonarQubeError('SONARQUBE_URL must be a valid HTTP or HTTPS URL.', {
      code: 'INVALID_CONFIG'
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SonarQubeError('SONARQUBE_URL must use http: or https: protocol.', {
      code: 'INVALID_CONFIG'
    });
  }

  if (parsed.username || parsed.password) {
    throw new SonarQubeError('SONARQUBE_URL must not include embedded credentials.', {
      code: 'INVALID_CONFIG'
    });
  }

  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

function loadSonarQubeConfig(env = process.env) {
  const source = env || {};
  const missing = [];

  const rawToken = typeof source.SONARQUBE_TOKEN === 'string' ? source.SONARQUBE_TOKEN : '';
  const rawProjectKey = typeof source.SONARQUBE_PROJECT_KEY === 'string' ? source.SONARQUBE_PROJECT_KEY : '';
  if (CONTROL_CHAR_RE.test(rawToken)) {
    throw new SonarQubeError('SONARQUBE_TOKEN must not contain control characters.', {
      code: 'INVALID_CONFIG'
    });
  }
  if (CONTROL_CHAR_RE.test(rawProjectKey)) {
    throw new SonarQubeError('SONARQUBE_PROJECT_KEY must not contain control characters.', {
      code: 'INVALID_CONFIG'
    });
  }

  const rawUrl = typeof source.SONARQUBE_URL === 'string' ? source.SONARQUBE_URL.trim() : '';
  const token = rawToken.trim();
  const projectKey = rawProjectKey.trim();

  if (!rawUrl) missing.push('SONARQUBE_URL');
  if (!token) missing.push('SONARQUBE_TOKEN');
  if (!projectKey) missing.push('SONARQUBE_PROJECT_KEY');

  if (missing.length > 0) {
    throw new SonarQubeError(
      `Missing required SonarQube configuration: ${missing.join(', ')}`,
      { code: 'MISSING_CONFIG' }
    );
  }

  return {
    baseUrl: normalizeBaseUrl(rawUrl),
    token,
    projectKey
  };
}

function parseIssue(raw) {
  if (!isPlainObject(raw)) {
    throw new SonarQubeError('Unexpected issue entry in SonarQube response.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/issues/search'
    });
  }

  if (typeof raw.key !== 'string' || !raw.key) {
    throw new SonarQubeError('Issue entry is missing a valid key.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/issues/search'
    });
  }

  const issue = {
    key: raw.key,
    type: typeof raw.type === 'string' ? raw.type : null,
    severity: typeof raw.severity === 'string' ? raw.severity : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    resolution: typeof raw.resolution === 'string' ? raw.resolution : null,
    issueStatus: typeof raw.issueStatus === 'string' ? raw.issueStatus : null,
    component: typeof raw.component === 'string' ? raw.component : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    metadata: {
      rule: typeof raw.rule === 'string' ? raw.rule : null,
      project: typeof raw.project === 'string' ? raw.project : null,
      line: Number.isInteger(raw.line) ? raw.line : null,
      textRange: isPlainObject(raw.textRange)
        ? {
            startLine: Number.isInteger(raw.textRange.startLine) ? raw.textRange.startLine : null,
            endLine: Number.isInteger(raw.textRange.endLine) ? raw.textRange.endLine : null,
            startOffset: Number.isInteger(raw.textRange.startOffset) ? raw.textRange.startOffset : null,
            endOffset: Number.isInteger(raw.textRange.endOffset) ? raw.textRange.endOffset : null
          }
        : null,
      effort: typeof raw.effort === 'string' ? raw.effort : null,
      debt: typeof raw.debt === 'string' ? raw.debt : null,
      author: typeof raw.author === 'string' ? raw.author : null,
      creationDate: typeof raw.creationDate === 'string' ? raw.creationDate : null,
      updateDate: typeof raw.updateDate === 'string' ? raw.updateDate : null
    }
  };

  return issue;
}

function classifyIssueResolution(issue) {
  if (!isPlainObject(issue) || typeof issue.key !== 'string' || !issue.key) {
    return { outcome: 'inconclusive', reason: 'missing_issue' };
  }

  const status = typeof issue.status === 'string' ? issue.status : null;
  const resolution = typeof issue.resolution === 'string' ? issue.resolution : null;
  const issueStatus = typeof issue.issueStatus === 'string' ? issue.issueStatus : null;

  // Fail closed: any active/open indicator takes precedence over FIXED.
  if ((status && OPEN_STATUSES.has(status)) || (issueStatus && OPEN_STATUSES.has(issueStatus))) {
    return { outcome: 'open', reason: 'issue_still_open' };
  }

  if (resolution === 'REMOVED') {
    return { outcome: 'not_fixed', reason: 'issue_removed' };
  }
  if (resolution === 'FALSE-POSITIVE' || issueStatus === 'FALSE_POSITIVE') {
    return { outcome: 'not_fixed', reason: 'issue_false_positive' };
  }
  if (resolution === 'WONTFIX' || issueStatus === 'ACCEPTED') {
    return { outcome: 'not_fixed', reason: 'issue_wontfix_or_accepted' };
  }

  // Only explicit FIXED evidence is conclusive; CLOSED, RESOLVED, or absent never imply FIXED.
  if (resolution === 'FIXED' || issueStatus === 'FIXED') {
    return { outcome: 'fixed', reason: 'issue_fixed' };
  }

  return { outcome: 'inconclusive', reason: 'missing_or_ambiguous_resolution' };
}

function parseProjectAnalyses(payload, context = {}) {
  if (!isPlainObject(payload) || !Array.isArray(payload.analyses)) {
    throw new SonarQubeError('Unexpected project analyses response: missing analyses array.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/project_analyses/search'
    });
  }

  const paging = isPlainObject(payload.paging)
    ? payload.paging
    : { pageIndex: payload.p, pageSize: payload.ps, total: payload.total };

  if (
    !Number.isInteger(paging.pageIndex) || paging.pageIndex < 1 ||
    !Number.isInteger(paging.pageSize) || paging.pageSize < 1 ||
    !Number.isInteger(paging.total) || paging.total < 0
  ) {
    throw new SonarQubeError('Unexpected project analyses response: missing valid paging metadata.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/project_analyses/search'
    });
  }

  const analyses = payload.analyses.map((entry) => {
    if (!isPlainObject(entry)) {
      throw new SonarQubeError('Unexpected analysis entry in project analyses response.', {
        code: 'UNEXPECTED_RESPONSE',
        endpoint: '/api/project_analyses/search'
      });
    }
    if (typeof entry.key !== 'string' || !entry.key.trim()) {
      throw new SonarQubeError('Analysis entry is missing a valid key (analysisId).', {
        code: 'UNEXPECTED_RESPONSE',
        endpoint: '/api/project_analyses/search'
      });
    }
    if (typeof entry.date !== 'string' || !entry.date.trim() || !Number.isFinite(Date.parse(entry.date))) {
      throw new SonarQubeError('Analysis entry is missing a valid ISO date timestamp.', {
        code: 'UNEXPECTED_RESPONSE',
        endpoint: '/api/project_analyses/search'
      });
    }

    const events = Array.isArray(entry.events)
      ? entry.events
          .filter(isPlainObject)
          .map((ev) => ({
            key: typeof ev.key === 'string' ? ev.key : null,
            category: typeof ev.category === 'string' ? ev.category : null,
            name: typeof ev.name === 'string' ? ev.name : null,
            description: typeof ev.description === 'string' ? ev.description : null
          }))
      : [];

    return {
      analysisId: entry.key,
      analyzedAt: entry.date,
      projectVersion: typeof entry.projectVersion === 'string' ? entry.projectVersion : null,
      revision: typeof entry.revision === 'string' ? entry.revision : null,
      events
    };
  });

  return {
    projectKey: typeof context.projectKey === 'string' ? context.projectKey : null,
    branch: typeof context.branch === 'string' ? context.branch : null,
    analyses,
    paging: {
      pageIndex: paging.pageIndex,
      pageSize: paging.pageSize,
      total: paging.total
    }
  };
}

function evaluateAnalysisFreshness(result, options = {}) {
  const { tirionFinishedAt, expectedProjectKey, expectedBranch = null } = options;

  if (!isPlainObject(result) || !Array.isArray(result.analyses) || result.analyses.length === 0) {
    return { fresh: false, reason: 'missing_analysis' };
  }
  if (expectedProjectKey && result.projectKey !== expectedProjectKey) {
    return { fresh: false, reason: 'project_mismatch' };
  }
  if ((expectedBranch || null) !== (result.branch || null)) {
    return { fresh: false, reason: 'branch_mismatch' };
  }

  const finishedMs = typeof tirionFinishedAt === 'string' ? Date.parse(tirionFinishedAt) : Number.NaN;
  if (!Number.isFinite(finishedMs)) {
    return { fresh: false, reason: 'invalid_tirion_timestamp' };
  }

  const latest = result.analyses[0];
  if (!isPlainObject(latest) || typeof latest.analysisId !== 'string' || !latest.analysisId.trim()) {
    return { fresh: false, reason: 'missing_analysis_id' };
  }

  const analyzedMs = typeof latest.analyzedAt === 'string' ? Date.parse(latest.analyzedAt) : Number.NaN;
  if (!Number.isFinite(analyzedMs)) {
    return { fresh: false, reason: 'invalid_analysis_timestamp' };
  }

  if (analyzedMs <= finishedMs) {
    return {
      fresh: false,
      reason: 'analysis_not_newer_than_tirion',
      analysisId: latest.analysisId,
      analyzedAt: latest.analyzedAt
    };
  }

  return {
    fresh: true,
    reason: 'analysis_is_fresh',
    analysisId: latest.analysisId,
    analyzedAt: latest.analyzedAt
  };
}

function isSameAnalysisSnapshot(pre, post) {
  if (!isPlainObject(pre) || !isPlainObject(post)) return false;
  if (pre.projectKey !== post.projectKey) return false;
  if ((pre.branch || null) !== (post.branch || null)) return false;
  const preLatest = Array.isArray(pre.analyses) ? pre.analyses[0] : null;
  const postLatest = Array.isArray(post.analyses) ? post.analyses[0] : null;
  if (!isPlainObject(preLatest) || !isPlainObject(postLatest)) return false;
  return (
    Boolean(preLatest.analysisId) &&
    preLatest.analysisId === postLatest.analysisId &&
    preLatest.analyzedAt === postLatest.analyzedAt
  );
}

function parseQualityGateStatus(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.projectStatus)) {
    throw new SonarQubeError('Unexpected Quality Gate response: missing projectStatus object.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/qualitygates/project_status'
    });
  }

  const ps = payload.projectStatus;
  if (typeof ps.status !== 'string' || !ps.status) {
    throw new SonarQubeError('Unexpected Quality Gate response: missing projectStatus.status.', {
      code: 'UNEXPECTED_RESPONSE',
      endpoint: '/api/qualitygates/project_status'
    });
  }

  const conditions = Array.isArray(ps.conditions)
    ? ps.conditions.map((cond) => ({
        status: isPlainObject(cond) && typeof cond.status === 'string' ? cond.status : null,
        metricKey: isPlainObject(cond) && typeof cond.metricKey === 'string' ? cond.metricKey : null,
        comparator: isPlainObject(cond) && typeof cond.comparator === 'string' ? cond.comparator : null,
        periodIndex: isPlainObject(cond) && Number.isInteger(cond.periodIndex) ? cond.periodIndex : null,
        errorThreshold: isPlainObject(cond) && typeof cond.errorThreshold === 'string' ? cond.errorThreshold : null,
        actualValue: isPlainObject(cond) && typeof cond.actualValue === 'string' ? cond.actualValue : null
      }))
    : [];

  const period = isPlainObject(ps.period)
    ? {
        index: Number.isInteger(ps.period.index) ? ps.period.index : null,
        mode: typeof ps.period.mode === 'string' ? ps.period.mode : null,
        date: typeof ps.period.date === 'string' ? ps.period.date : null,
        parameter: typeof ps.period.parameter === 'string' ? ps.period.parameter : null
      }
    : null;

  return {
    status: ps.status,
    ignoredConditions: typeof ps.ignoredConditions === 'boolean' ? ps.ignoredConditions : null,
    conditions,
    period
  };
}

function parseRetryAfter(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function normalizeOptionalFilter(name, value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new SonarQubeError(`${name} filter must be a string.`, { code: 'INVALID_CONFIG' });
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new SonarQubeError(`${name} filter must not contain control characters.`, {
      code: 'INVALID_CONFIG'
    });
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed;
}

function extractApiErrorMessage(bodyText, token) {
  if (!bodyText || typeof bodyText !== 'string') return null;
  try {
    const parsed = JSON.parse(bodyText);
    if (isPlainObject(parsed) && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const first = parsed.errors[0];
      if (isPlainObject(first) && typeof first.msg === 'string' && first.msg.trim()) {
        return redactSecret(first.msg.trim(), token);
      }
    }
  } catch (_) {
    // Fall back to no body details if non-JSON error body.
  }
  return null;
}

function createSonarQubeClient(options = {}) {
  const env = options.env || process.env;
  const config = loadSonarQubeConfig(env);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const logger = typeof options.logger === 'function' ? options.logger : null;

  if (typeof fetchImpl !== 'function') {
    throw new SonarQubeError('No fetch implementation available for SonarQube client.', {
      code: 'INVALID_CONFIG'
    });
  }

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new SonarQubeError('timeoutMs must be a positive integer.', {
      code: 'INVALID_CONFIG'
    });
  }

  function safeLog(entry) {
    if (!logger) return;
    logger({
      ...entry,
      message: entry.message ? redactSecret(String(entry.message), config.token) : undefined
    });
  }

  async function requestJson(endpoint, queryParams = {}) {
    if (!ALLOWED_ENDPOINTS.has(endpoint)) {
      throw new SonarQubeError(`Disallowed SonarQube API endpoint: ${endpoint}`, {
        code: 'INVALID_CONFIG',
        endpoint
      });
    }

    const expectedOrigin = new URL(config.baseUrl).origin;
    const url = new URL(`${config.baseUrl}${endpoint}`);
    if (url.origin !== expectedOrigin) {
      throw new SonarQubeError('Resolved SonarQube request URL origin mismatch.', {
        code: 'INVALID_CONFIG',
        endpoint
      });
    }

    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    let rawText = '';
    try {
      try {
        response = await fetchImpl(url.toString(), {
          method: 'GET',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${config.token}`,
            Accept: 'application/json'
          },
          signal: controller.signal
        });
      } catch (err) {
        if (err && (err.name === 'AbortError' || controller.signal.aborted)) {
          const timeoutErr = new SonarQubeError(
            `SonarQube request to ${endpoint} timed out after ${timeoutMs}ms.`,
            { code: 'TIMEOUT', endpoint }
          );
          safeLog({ level: 'error', endpoint, code: timeoutErr.code, message: timeoutErr.message });
          throw timeoutErr;
        }

        const reason = err && err.message ? redactSecret(err.message, config.token) : 'unknown network error';
        const netErr = new SonarQubeError(
          `Network error while requesting ${endpoint}: ${reason}`,
          { code: 'NETWORK_ERROR', endpoint }
        );
        safeLog({ level: 'error', endpoint, code: netErr.code, message: netErr.message });
        throw netErr;
      }

      try {
        rawText = await response.text();
      } catch (err) {
        if (err && (err.name === 'AbortError' || controller.signal.aborted)) {
          const timeoutErr = new SonarQubeError(
            `SonarQube request to ${endpoint} timed out after ${timeoutMs}ms.`,
            { code: 'TIMEOUT', status: response.status, endpoint }
          );
          safeLog({ level: 'error', endpoint, status: response.status, code: timeoutErr.code, message: timeoutErr.message });
          throw timeoutErr;
        }

        const reason = err && err.message ? redactSecret(err.message, config.token) : 'failed to read response body';
        const bodyErr = new SonarQubeError(
          `Failed reading SonarQube response from ${endpoint}: ${reason}`,
          { code: 'NETWORK_ERROR', status: response.status, endpoint }
        );
        safeLog({ level: 'error', endpoint, status: response.status, code: bodyErr.code, message: bodyErr.message });
        throw bodyErr;
      }
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const apiMsg = extractApiErrorMessage(rawText, config.token);
      const detailSuffix = apiMsg ? ` (${apiMsg})` : '';

      if (response.status === 401) {
        const authErr = new SonarQubeError(
          `SonarQube authentication failed for ${endpoint}${detailSuffix}`,
          { code: 'AUTH_ERROR', status: 401, endpoint }
        );
        safeLog({ level: 'error', endpoint, status: 401, code: authErr.code, message: authErr.message });
        throw authErr;
      }

      if (response.status === 403) {
        const permErr = new SonarQubeError(
          `SonarQube permission denied for ${endpoint}${detailSuffix}`,
          { code: 'PERMISSION_ERROR', status: 403, endpoint }
        );
        safeLog({ level: 'error', endpoint, status: 403, code: permErr.code, message: permErr.message });
        throw permErr;
      }

      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfter(response.headers);
        const rateErr = new SonarQubeError(
          `SonarQube API rate limit exceeded for ${endpoint}${detailSuffix}`,
          { code: 'RATE_LIMITED', status: 429, endpoint, retryAfterSeconds }
        );
        safeLog({ level: 'error', endpoint, status: 429, code: rateErr.code, message: rateErr.message });
        throw rateErr;
      }

      const httpErr = new SonarQubeError(
        `SonarQube API returned HTTP ${response.status} for ${endpoint}${detailSuffix}`,
        { code: 'HTTP_ERROR', status: response.status, endpoint }
      );
      safeLog({ level: 'error', endpoint, status: response.status, code: httpErr.code, message: httpErr.message });
      throw httpErr;
    }

    try {
      return JSON.parse(rawText);
    } catch (_) {
      const jsonErr = new SonarQubeError(
        `SonarQube returned invalid JSON for ${endpoint}.`,
        { code: 'INVALID_JSON', status: response.status, endpoint }
      );
      safeLog({ level: 'error', endpoint, status: response.status, code: jsonErr.code, message: jsonErr.message });
      throw jsonErr;
    }
  }

  function extractPaging(payload, endpoint = '/api/issues/search') {
    if (isPlainObject(payload.paging)) {
      const { pageIndex, pageSize, total } = payload.paging;
      if (
        Number.isInteger(pageIndex) && pageIndex >= 1 &&
        Number.isInteger(pageSize) && pageSize >= 1 &&
        Number.isInteger(total) && total >= 0
      ) {
        return { pageIndex, pageSize, total };
      }
    }

    // Legacy top-level paging fields supported by older SonarQube versions.
    if (
      Number.isInteger(payload.p) && payload.p >= 1 &&
      Number.isInteger(payload.ps) && payload.ps >= 1 &&
      Number.isInteger(payload.total) && payload.total >= 0
    ) {
      return { pageIndex: payload.p, pageSize: payload.ps, total: payload.total };
    }

    throw new SonarQubeError(
      'Unexpected SonarQube response: missing valid paging metadata.',
      { code: 'UNEXPECTED_RESPONSE', endpoint }
    );
  }

  async function fetchIssuesPage(params = {}) {
    const page = params.page !== undefined ? params.page : 1;
    const pageSize = params.pageSize !== undefined ? params.pageSize : DEFAULT_PAGE_SIZE;

    if (!Number.isInteger(page) || page < 1) {
      throw new SonarQubeError('page must be a positive integer.', { code: 'INVALID_CONFIG' });
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new SonarQubeError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`, {
        code: 'INVALID_CONFIG'
      });
    }

    const query = {
      components: config.projectKey,
      p: page,
      ps: pageSize
    };
    const branch = normalizeOptionalFilter('branch', params.branch);
    const pullRequest = normalizeOptionalFilter('pullRequest', params.pullRequest);
    const types = normalizeOptionalFilter('types', params.types);
    const severities = normalizeOptionalFilter('severities', params.severities);
    const statuses = normalizeOptionalFilter('statuses', params.statuses);
    const issueStatuses = normalizeOptionalFilter('issueStatuses', params.issueStatuses);
    if (statuses && issueStatuses) {
      throw new SonarQubeError(
        'Cannot specify both legacy "statuses" and SonarQube 10.4+ "issueStatuses" parameters together.',
        { code: 'INVALID_CONFIG', endpoint: '/api/issues/search' }
      );
    }
    if (branch) query.branch = branch;
    if (pullRequest) query.pullRequest = pullRequest;
    if (types) query.types = types;
    if (severities) query.severities = severities;
    if (statuses) query.statuses = statuses;
    if (issueStatuses) query.issueStatuses = issueStatuses;

    const payload = await requestJson('/api/issues/search', query);

    if (!isPlainObject(payload) || !Array.isArray(payload.issues)) {
      throw new SonarQubeError(
        'Unexpected SonarQube issues response: missing issues array.',
        { code: 'UNEXPECTED_RESPONSE', endpoint: '/api/issues/search' }
      );
    }

    const paging = extractPaging(payload);
    const issues = payload.issues.map(parseIssue);

    safeLog({
      level: 'info',
      endpoint: '/api/issues/search',
      message: `Fetched page ${paging.pageIndex} (${issues.length} issues, total ${paging.total})`
    });

    return { issues, paging };
  }

  async function fetchAllIssues(params = {}) {
    const pageSize = params.pageSize !== undefined ? params.pageSize : DEFAULT_PAGE_SIZE;
    const maxPages = params.maxPages !== undefined ? params.maxPages : DEFAULT_MAX_PAGES;

    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new SonarQubeError('maxPages must be a positive integer.', { code: 'INVALID_CONFIG' });
    }

    const allIssues = [];
    let page = 1;
    let total = 0;
    let pagesFetched = 0;
    let truncated = false;
    let incomplete = false;

    while (pagesFetched < maxPages) {
      const { issues, paging } = await fetchIssuesPage({ ...params, page, pageSize });
      pagesFetched += 1;
      total = paging.total;
      allIssues.push(...issues);

      if (allIssues.length >= total) {
        break;
      }

      if (issues.length === 0) {
        // Early empty page before total was reached: results are incomplete.
        incomplete = true;
        break;
      }

      if ((paging.pageIndex + 1) * paging.pageSize > MAX_SEARCH_RESULTS) {
        truncated = true;
        incomplete = true;
        break;
      }

      if (pagesFetched >= maxPages) {
        truncated = true;
        incomplete = true;
        break;
      }

      page += 1;
    }

    return {
      projectKey: config.projectKey,
      issues: allIssues,
      total,
      pagesFetched,
      truncated,
      incomplete: incomplete || truncated || allIssues.length < total
    };
  }

  // NOTE: api/issues/search does not accept analysisId, so callers must bracket issue reads
  // with pre/post fetchProjectAnalyses() calls. That detects superseding analyses across the
  // verification window but does NOT provide cryptographic snapshot isolation.
  async function fetchProjectAnalyses(params = {}) {
    if (params.pullRequest !== undefined && params.pullRequest !== null && String(params.pullRequest).trim() !== '') {
      throw new SonarQubeError(
        'Pull request analysis history is not supported by /api/project_analyses/search.',
        { code: 'UNSUPPORTED_OPERATION', endpoint: '/api/project_analyses/search' }
      );
    }

    const requestedProject = normalizeOptionalFilter('project', params.project || params.projectKey);
    if (requestedProject && requestedProject !== config.projectKey) {
      throw new SonarQubeError(
        'Requested project does not match configured SONARQUBE_PROJECT_KEY.',
        { code: 'INVALID_CONFIG', endpoint: '/api/project_analyses/search' }
      );
    }

    const page = params.page !== undefined ? params.page : 1;
    const pageSize = params.pageSize !== undefined ? params.pageSize : DEFAULT_PAGE_SIZE;

    if (!Number.isInteger(page) || page < 1) {
      throw new SonarQubeError('page must be a positive integer.', { code: 'INVALID_CONFIG' });
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new SonarQubeError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`, {
        code: 'INVALID_CONFIG'
      });
    }

    const branch = normalizeOptionalFilter('branch', params.branch);
    const from = normalizeOptionalFilter('from', params.from);
    const to = normalizeOptionalFilter('to', params.to);

    const query = {
      project: config.projectKey,
      p: page,
      ps: pageSize
    };
    if (branch) query.branch = branch;
    if (from) query.from = from;
    if (to) query.to = to;

    const payload = await requestJson('/api/project_analyses/search', query);
    const parsed = parseProjectAnalyses(payload, { projectKey: config.projectKey, branch });

    safeLog({
      level: 'info',
      endpoint: '/api/project_analyses/search',
      message: `Fetched page ${parsed.paging.pageIndex} (${parsed.analyses.length} analyses, total ${parsed.paging.total})`
    });

    return parsed;
  }

  async function fetchQualityGateStatus(params = {}) {
    const analysisId = normalizeOptionalFilter('analysisId', params.analysisId);
    const branch = normalizeOptionalFilter('branch', params.branch);
    const pullRequest = normalizeOptionalFilter('pullRequest', params.pullRequest);

    let query;
    if (analysisId) {
      if (branch || pullRequest) {
        throw new SonarQubeError(
          'Cannot combine analysisId with branch or pullRequest in /api/qualitygates/project_status.',
          { code: 'INVALID_CONFIG', endpoint: '/api/qualitygates/project_status' }
        );
      }
      query = { analysisId };
    } else {
      query = { projectKey: config.projectKey };
      if (branch) query.branch = branch;
      if (pullRequest) query.pullRequest = pullRequest;
    }

    const payload = await requestJson('/api/qualitygates/project_status', query);
    const status = parseQualityGateStatus(payload);

    safeLog({
      level: 'info',
      endpoint: '/api/qualitygates/project_status',
      message: `Fetched Quality Gate status: ${status.status}`
    });

    return {
      ...status,
      analysisId: analysisId || null,
      projectKey: analysisId ? null : config.projectKey
    };
  }

  function getConfigSummary() {
    return {
      url: config.baseUrl,
      projectKey: config.projectKey,
      hasToken: true
    };
  }

  return {
    getConfigSummary,
    fetchIssuesPage,
    fetchAllIssues,
    fetchProjectAnalyses,
    fetchQualityGateStatus
  };
}

module.exports = {
  SonarQubeError,
  loadSonarQubeConfig,
  createSonarQubeClient,
  parseIssue,
  classifyIssueResolution,
  parseProjectAnalyses,
  evaluateAnalysisFreshness,
  isSameAnalysisSnapshot,
  parseQualityGateStatus,
  redactSecret
};
