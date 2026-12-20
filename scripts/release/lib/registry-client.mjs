/**
 * Registry HTTP client for release governance (SPEC v1.2 §18 / Step K).
 *
 * Talks to the npm registry HTTP API directly instead of shelling out to the
 * npm CLI: the CLI's exit codes cannot distinguish "version absent" from
 * "registry unreachable" reliably, and spawning npm on Windows (npm.cmd)
 * requires shell workarounds. HTTP status codes map cleanly onto the SPEC's
 * contract:
 *
 *   2xx            → present (manifest returned)
 *   404            → ABSENT
 *   5xx / network  → REGISTRY_ERROR (retryable, NEVER interpreted as absent)
 *
 * No auth: every check here targets PUBLIC registry metadata. Publishing
 * still goes through `npm publish` with NODE_AUTH_TOKEN.
 */

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

// Strict npm package name grammar (scoped or unscoped). Callers pass names
// read from manifest FILES — validating at this trust boundary guarantees a
// poisoned manifest value can never steer the request path or host (SSRF /
// taint containment for CodeQL js/file-access-to-http).
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

function assertValidNpmName(npmName) {
  if (typeof npmName !== 'string' || !NPM_NAME_RE.test(npmName) || npmName.length > 214) {
    throw new RegistryError(`invalid npm package name: ${JSON.stringify(npmName)}`);
  }
}

/**
 * Path-segment encoding for registry URLs: scoped names keep their one
 * separator slash and the scope's leading '@' — percent-encoding '@'
 * produces /%40scope/... which the registry 404s (every @principles/*
 * query silently read as "absent" before this was understood, 2026-09-21).
 * All other characters are percent-encoded. Combined with the name grammar
 * above this is the SSRF containment for names that originate from
 * manifest files.
 */
function registryPath(npmName, ...suffix) {
  const encodeSegment = (segment) =>
    segment
      .split('')
      .map((ch) => (ch === '@' || /[\w.~_-]/.test(ch) ? ch : encodeURIComponent(ch)))
      .join('');
  return [npmName.split('/').map(encodeSegment).join('/'), ...suffix].join('/');
}

export class RegistryError extends Error {
  constructor(message, { status, cause } = {}) {
    super(message);
    this.name = 'RegistryError';
    this.status = status;
    this.cause = cause;
  }
}

function registryBase() {
  const override = process.env.PD_RELEASE_REGISTRY;
  if (override) return override.replace(/\/+$/, '');
  const npmRegistry = process.env.NPM_CONFIG_REGISTRY;
  if (npmRegistry && npmRegistry !== DEFAULT_REGISTRY) return npmRegistry.replace(/\/+$/, '');
  return DEFAULT_REGISTRY;
}

async function fetchJson(url, { timeoutMs, fetchImpl, fresh } = {}) {
  // Env override exists so release-contract tests can prove the TIMEOUT refusal
  // (the release gate must fail closed) without waiting 45s for the production
  // bound; it never changes the default posture.
  const effectiveTimeout =
    timeoutMs ?? (Number(process.env.PD_RELEASE_TIMEOUT_MS) > 0 ? Number(process.env.PD_RELEASE_TIMEOUT_MS) : 15000);
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw new RegistryError('no fetch implementation available');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  // Plain application/json = the FULL packument. The abbreviated install-v1
  // "corgi" doc strips gitHead, which the identity check (SPEC §18.2) depends
  // on. `Cache-Control: no-cache` is a COMPLEMENT to the `?write=true`
  // mechanism below: request headers alone cannot prove a registry CDN was
  // bypassed, so they are never the only freshness argument.
  const headers = { accept: 'application/json' };
  if (fresh) {
    headers['cache-control'] = 'no-cache';
    headers.pragma = 'no-cache';
  }
  let res;
  try {
    res = await doFetch(url, {
      signal: controller.signal,
      headers,
    });
  } catch (err) {
    throw new RegistryError(`network failure fetching ${url}: ${err?.message ?? err}`, { cause: err });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new RegistryError(`HTTP ${res.status} fetching ${url}`, { status: res.status });
  }
  try {
    return await res.json();
  } catch (err) {
    throw new RegistryError(`malformed JSON from ${url}: ${err?.message ?? err}`, { status: 200, cause: err });
  }
}

/**
 * Bounded retry for REGISTRY_ERROR-class failures only. 404 is a definitive
 * answer and must not be retried (SPEC §18.3). The delay is overridable for
 * tests via PD_RELEASE_RETRY_DELAY_MS.
 */
async function withRetries(fn, { attempts = 3, delayMs, onRetry } = {}) {
  const effectiveDelay =
    delayMs ?? (Number(process.env.PD_RELEASE_RETRY_DELAY_MS) > 0 ? Number(process.env.PD_RELEASE_RETRY_DELAY_MS) : 2000);
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (!(err instanceof RegistryError)) throw err;
      lastErr = err;
      if (err.status === 404) throw err; // definitive
      if (attempt < attempts) {
        onRetry?.(attempt, err);
        await new Promise((r) => setTimeout(r, effectiveDelay * attempt));
      }
    }
  }
  throw lastErr;
}

/**
 * Append npm's documented freshness escape hatch to a packument URL.
 *
 * `?write=true` is the mechanism npm's own client uses before a write
 * (`npm-registry-fetch`): its documented meaning is "I intend to write to this
 * thing, and need to know the latest current value", i.e. the registry serves
 * CURRENT metadata instead of a cached packument. Request headers alone can be
 * ignored by a CDN, so they are only a complement. Existing query parameters
 * are preserved (`searchParams.set` never drops them), and the scoped-name
 * path is untouched because only the query string is rewritten.
 */
function withFreshQuery(url) {
  const parsed = new URL(url);
  parsed.searchParams.set('write', 'true');
  return parsed.toString();
}

/**
 * Fetch the full packument (all versions, dist-tags) for a package.
 * Throws RegistryError on 5xx/network/malformed after bounded retries.
 * Returns null when the package itself is not on the registry (404).
 *
 * `fresh: true` forces the registry to revalidate: publication cohort checks
 * MUST NOT read a cached packument, because a stale `dist-tags.latest` is
 * indistinguishable from "the channel did not move". Ordinary callers keep the
 * default (false) so unrelated registry reads are not changed.
 */
export async function fetchPackument(npmName, opts = {}) {
  assertValidNpmName(npmName);
  const baseUrl = `${registryBase()}/${registryPath(npmName)}`;
  const url = opts.fresh ? withFreshQuery(baseUrl) : baseUrl;
  try {
    return await withRetries(
      (attempt) => fetchJson(url, opts),
      { attempts: opts.attempts ?? 3, delayMs: opts.delayMs ?? 2000, onRetry: opts.onRetry },
    );
  } catch (err) {
    if (err instanceof RegistryError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Fetch the manifest of one EXACT version. Throws RegistryError on
 * 5xx/network/malformed after bounded retries. Returns null on 404 (the
 * exact version does not exist).
 *
 * `fresh: true` appends `?write=true` (plus no-cache headers in `fetchJson`)
 * just like `fetchPackument`: post-publish verification MUST NOT read a
 * CDN-cached 404 for a version that just landed. Ordinary callers keep the
 * default (false).
 */
export async function fetchExactManifest(npmName, version, opts = {}) {
  assertValidNpmName(npmName);
  if (typeof version !== 'string' || !/^[\w.+-]+$/.test(version)) {
    throw new RegistryError(`invalid version for registry query: ${JSON.stringify(version)}`);
  }
  const baseUrl = `${registryBase()}/${registryPath(npmName, version)}`;
  const url = opts.fresh ? withFreshQuery(baseUrl) : baseUrl;
  try {
    return await withRetries(
      (attempt) => fetchJson(url, opts),
      { attempts: opts.attempts ?? 3, delayMs: opts.delayMs ?? 2000, onRetry: opts.onRetry },
    );
  } catch (err) {
    if (err instanceof RegistryError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Identity comparison between a registry manifest and the release cohort's
 * expectation (SPEC §18.2): gitHead first (recorded when published from a
 * git checkout); dist.integrity is available for tarball-level comparison
 * by callers that can pack locally.
 */
export function classifyPresence(manifest, { expectGitHead } = {}) {
  if (!manifest) return 'ABSENT';
  const regHead = typeof manifest.gitHead === 'string' ? manifest.gitHead : null;
  if (!expectGitHead) {
    // No expectation supplied: presence is a fact, identity unverifiable.
    return regHead ? 'PRESENT_UNVERIFIED' : 'PRESENT_UNVERIFIED';
  }
  if (regHead === expectGitHead) return 'PRESENT_MATCH';
  if (!regHead) return 'PRESENT_UNVERIFIED';
  return 'PRESENT_CONFLICT';
}
