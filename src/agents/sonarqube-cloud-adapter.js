'use strict';

const { createSonarQubeClient, loadSonarQubeConfig } = require('./sonarqube-client');

const ISSUES_SEARCH_PATH = '/api/issues/search';

function isSonarCloudHost(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'sonarcloud.io';
  } catch (_) {
    return false;
  }
}

/**
 * Wraps a fetch implementation so that SonarQube Cloud's /api/issues/search
 * receives `componentKeys` instead of `components` (which SonarQube Cloud
 * rejects with HTTP 400). Does not modify src/agents/sonarqube-client.js.
 *
 * Security invariants preserved:
 * - Only rewrites GET requests to the exact configured origin + /api/issues/search.
 * - Never alters Authorization headers, redirect policy, or abort signals.
 * - Never rewrites if `componentKeys` is already set.
 */
function createSonarCloudCompatFetch({ baseUrl, fetchImpl = globalThis.fetch, enabled } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl must be a function.');
  }
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new TypeError('baseUrl must be a non-empty string.');
  }

  const parsedBase = new URL(baseUrl);
  const expectedOrigin = parsedBase.origin;
  const shouldRewrite = enabled !== undefined ? Boolean(enabled) : isSonarCloudHost(baseUrl);

  return async function sonarCloudCompatFetch(input, init = {}) {
    if (!shouldRewrite) {
      return fetchImpl(input, init);
    }

    const method = (init && typeof init.method === 'string' ? init.method : 'GET').toUpperCase();
    if (method !== 'GET' || typeof input !== 'string') {
      return fetchImpl(input, init);
    }

    let url;
    try {
      url = new URL(input);
    } catch (_) {
      return fetchImpl(input, init);
    }

    if (url.origin !== expectedOrigin || url.pathname !== ISSUES_SEARCH_PATH) {
      return fetchImpl(input, init);
    }

    if (url.searchParams.has('components') && !url.searchParams.has('componentKeys')) {
      const projectKey = url.searchParams.get('components');
      url.searchParams.delete('components');
      if (projectKey !== null && projectKey !== '') {
        url.searchParams.set('componentKeys', projectKey);
      }
      return fetchImpl(url.toString(), init);
    }

    return fetchImpl(input, init);
  };
}

/**
 * Creates a read-only SonarQube client using the untouched Stage 3 client,
 * wrapped with the SonarCloud `components` -> `componentKeys` compatibility
 * adapter when targeting sonarcloud.io (or when explicitly enabled).
 */
function createCompatibleSonarQubeClient(options = {}) {
  const env = options.env || process.env;
  const config = loadSonarQubeConfig(env);
  const baseFetch = options.fetchImpl || globalThis.fetch;
  const compatFetch = createSonarCloudCompatFetch({
    baseUrl: config.baseUrl,
    fetchImpl: baseFetch,
    enabled: options.sonarCloudCompat
  });

  const client = createSonarQubeClient({
    ...options,
    env,
    fetchImpl: compatFetch
  });

  return {
    ...client,
    isSonarCloudCompatEnabled: options.sonarCloudCompat !== undefined
      ? Boolean(options.sonarCloudCompat)
      : isSonarCloudHost(config.baseUrl)
  };
}

module.exports = {
  isSonarCloudHost,
  createSonarCloudCompatFetch,
  createCompatibleSonarQubeClient
};
