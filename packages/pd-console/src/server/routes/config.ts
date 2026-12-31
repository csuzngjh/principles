/**
 * Config API Routes — PRI-309
 *
 * Console backend APIs for the Control Center:
 * - GET  /api/config/summary          — redacted config summary
 * - GET  /api/config/catalog           — available runtime/model catalog
 * - PATCH /api/config/agents/:name/binding — update agent runtime binding
 * - GET  /api/config/readiness/:name   — readiness test for agent
 *
 * Security:
 * - Never returns raw provider objects, tokens, API keys, or env values
 * - Validates before write, rejects malformed existing config
 * - Rejects payloads with secret-like fields
 *
 * ERR entries:
 * - ERR-001/ERR-005: No `as` bypasses on untrusted input
 * - ERR-002: Graceful degradation includes reason
 * - ERR-009/ERR-010: Required fields fail loud
 * - ERR-013: Object.hasOwn() for untrusted keys
 * - ERR-014/ERR-016/ERR-017: Safe serialization for previews
 * - ERR-045: ANY-segment redaction for sensitive keys
 */

import { readWorkspaceIdentity } from '../workspace-identity.js';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import {
  defaultOwnerIdentityHomeDir,
  pdProviderCatalog,
  resolveOwnerIdentity,
  pdProviderCredentials,
  probeProviderConnection,
} from '@principles/core/runtime';
import {
  CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST,
  deriveConversationIngestionConsentState,
  getConversationIngestionDisclosureText,
  loadFeatureFlagFromConfig,
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  runSourceRevocationSweep,
  type ConversationConsentHostKind,
} from '@principles/host-runtime';
import { sendSuccess, sendError, sendNotFound, sendMethodNotAllowed, sendBadRequest, sendJson } from '../utils/response.js';
import {
  getConfigSummary,
  getConfigCatalog,
  updateAgentBinding,
  updateDefaultRuntime,
  updateFallbackRuntimeProfiles,
  checkReadiness,
  getPrinciplesOutputLanguage,
  updatePrinciplesOutputLanguage,
  updateFeatureFlag,
  updateManagedNativePainMetadataSetting,
  updateAdaptiveActivationSettings,
  isAdaptiveActivationHost,
  type AdaptiveActivationHost,
  createRuntimeProfile,
  updateRuntimeProfile,
  deleteRuntimeProfile,
  getSessionSelectionAlwaysOnPins,
  setPrincipleAlwaysOnPin,
  validateAlwaysOnPinPayload,
} from '../config/pd-config-store.js';
import { AdaptiveActivationConsoleModel } from '../models/AdaptiveActivationConsoleModel.js';

// ── Constants ────────────────────────────────────────────────────────────────

const MAX_BODY_SIZE = 1024 * 64; // 64 KB — generous for config binding updates

/**
 * PRI-1127: resolve the ONE host this request is scoped to.
 *
 * Review fix: for a PATCH the BODY is the write authority. `updateAdaptive
 * ActivationSettings` defaults to codex when the body has no `host`, so falling
 * back to a query-string host here would make the re-read show a DIFFERENT host
 * than the switch that was just written. GET has no body and uses the query.
 * Unknown values fall back to `codex` for reads; writes are rejected up front
 * by the settings writer itself.
 */
function adaptiveHostFor(req: IncomingMessage, body?: unknown): AdaptiveActivationHost {
  if (body !== undefined) {
    let fromBody: unknown;
    if (typeof body === 'object' && body !== null && !Array.isArray(body) && Object.hasOwn(body, 'host')) {
      fromBody = (body as Record<string, unknown>).host;
    }
    return isAdaptiveActivationHost(fromBody) ? fromBody : 'codex';
  }
  let fromQuery: string | null = null;
  try {
    fromQuery = new URL(req.url ?? '/', 'http://localhost').searchParams.get('host');
  } catch { /* malformed URL: keep the default host */ }
  return isAdaptiveActivationHost(fromQuery) ? fromQuery : 'codex';
}

// ── Request Body Reader ──────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length;
      if (totalSize > MAX_BODY_SIZE) {
        reject(new Error('Request body exceeds maximum allowed size'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeParseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Type guard: is `value` a plain Record<string, unknown>? (ERR-001) */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runtime-profile CRUD errors carry an operator next action — never drop it (rc-9). */
function sendProfileCrudError(
  res: ServerResponse,
  result: { statusCode: number; error: string; message: string; nextAction?: string },
): void {
  sendError(
    res,
    result.statusCode,
    result.error,
    result.message,
    result.nextAction ? { nextAction: result.nextAction } : undefined,
  );
}

// ── Route Handler ────────────────────────────────────────────────────────────

function collectReferencedApiKeyEnvs(workspaceDir: string): Set<string> {
  const envs = new Set<string>();
  for (const profile of getConfigCatalog(workspaceDir).profiles) {
    if (typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv !== '') {
      envs.add(profile.apiKeyEnv);
    }
  }
  return envs;
}

export interface PainPerceptionHostView {
  readonly host: ConversationConsentHostKind;
  readonly hostEnabled: boolean;
  readonly ingestionFlagEnabled: boolean;
  readonly consentDecision: string;
  readonly consentState: string;
  readonly consentDisclosureVersion: string | null;
  readonly consentDecidedAt: string | null;
  readonly currentDisclosureVersion: string;
  readonly currentDisclosureText: string;
  readonly liveKeywordEnabled?: boolean;
}

export interface PainPerceptionView {
  readonly workspaceName: string;
  readonly workspaceDir: string;
  readonly llmConfigured: boolean;
  readonly flags: {
    readonly automatic_pain_submission: boolean;
    readonly workbuddy_live_keyword_pain: boolean;
    readonly workbuddy_conversation_ingestion: boolean;
  };
  readonly hosts: {
    readonly openclaw: PainPerceptionHostView;
    readonly codex: PainPerceptionHostView;
    readonly workbuddy: PainPerceptionHostView;
  };
}

export function buildPainPerceptionView(dir: string): PainPerceptionView {
  const flagEnabled = (id: string): boolean => loadFeatureFlagFromConfig(dir, id).enabled;
  const { summary } = getConfigSummary(dir);
  const catalog = getConfigCatalog(dir);
  const llmConfigured = catalog.profiles.length > 0 && Boolean(summary.defaultRuntime);

  const buildHostStatus = (
    hostKind: ConversationConsentHostKind,
    hostFlagId: string,
    ingestionFlagId: string | null,
  ): PainPerceptionHostView => {
    const consentRead = readConversationIngestionConsent(dir, hostKind);
    const ingestionEnabled = ingestionFlagId !== null ? flagEnabled(ingestionFlagId) : true;
    const record = consentRead.ok ? consentRead.record : null;
    const consentDecision = consentRead.ok
      ? (record?.decision ?? 'not_present')
      : 'unreadable';
    const consentState = consentRead.ok
      ? deriveConversationIngestionConsentState(record, ingestionEnabled)
      : 'unreadable';
    return {
      host: hostKind,
      hostEnabled: flagEnabled(hostFlagId),
      ingestionFlagEnabled: ingestionEnabled,
      consentDecision,
      consentState,
      consentDisclosureVersion: record?.disclosureVersion ?? null,
      consentDecidedAt: record?.decidedAt ?? null,
      currentDisclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind],
      currentDisclosureText: getConversationIngestionDisclosureText(hostKind),
      ...(hostKind === 'workbuddy'
        ? { liveKeywordEnabled: flagEnabled('workbuddy_live_keyword_pain') }
        : {}),
    };
  };

  return {
    workspaceName: path.basename(path.resolve(dir)),
    workspaceDir: path.resolve(dir),
    llmConfigured,
    flags: {
      automatic_pain_submission: flagEnabled('automatic_pain_submission'),
      workbuddy_live_keyword_pain: flagEnabled('workbuddy_live_keyword_pain'),
      workbuddy_conversation_ingestion: flagEnabled('workbuddy_conversation_ingestion'),
    },
    hosts: {
      openclaw: buildHostStatus('openclaw', 'host.openclaw', null),
      codex: buildHostStatus('codex', 'host.codex', null),
      workbuddy: buildHostStatus('workbuddy', 'host.workbuddy', 'workbuddy_conversation_ingestion'),
    },
  };
}

// Reject granting managed authority from an HTTP request that only claims a
// localhost Host header. The existing local Owner model still owns identity.
function loopbackSocketAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (address === '::1') return true;
  const ip = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return isIPv4(ip) && ip.startsWith('127.');
}

export async function handleConfigRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { workspaceDir: string; subPath: string },
): Promise<void> {
  const { workspaceDir, subPath } = ctx;
  const method = req.method ?? 'GET';

  // GET /summary
  if (subPath === '/summary') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    const { summary, errors } = getConfigSummary(workspaceDir);
    // Workspace identity rides the summary because the shell already fetches
    // it once at startup — the sidebar can then answer "which room am I in"
    // without a second round-trip (incident 2026-12-15).
    sendSuccess(res, { ...summary, workspace: readWorkspaceIdentity(workspaceDir), ...(errors ? { errors } : {}) });
    return;
  }

  // GET/PATCH /adaptive-activation — append-only Adaptive Activation entry.
  // Workspace- AND host-scoped (PRI-1127): the model reads THIS workspace's
  // config, candidates and THIS host's injection events; the writer touches the
  // same config path and ONLY the selected host's existing switch. Saving never
  // sends a scoring request (zero network in this handler).
  if (subPath === '/adaptive-activation') {
    if (method === 'GET') {
      const model = new AdaptiveActivationConsoleModel(workspaceDir, adaptiveHostFor(req));
      sendSuccess(res, await model.getView());
      return;
    }
    if (method === 'PATCH') {
      let bodyText: string;
      try {
        bodyText = await readBody(req);
      } catch {
        sendBadRequest(res, 'Request body exceeds maximum allowed size');
        return;
      }
      const body = safeParseBody(bodyText);
      if (body === null) {
        sendBadRequest(res, 'Invalid JSON body');
        return;
      }
      const result = updateAdaptiveActivationSettings(workspaceDir, body);
      if (!result.ok) {
        sendError(
          res,
          result.statusCode,
          result.error,
          result.message,
          result.nextAction ? { nextAction: result.nextAction } : undefined,
        );
        return;
      }
      // Re-read the full view FOR THE SAME HOST so the UI shows the CONFIRMED
      // persisted state and that host's own last record in one response.
      const model = new AdaptiveActivationConsoleModel(workspaceDir, adaptiveHostFor(req, body));
      sendSuccess(res, await model.getView());
      return;
    }
    sendMethodNotAllowed(res);
    return;
  }

  // GET /catalog
  if (subPath === '/catalog') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    const catalog = getConfigCatalog(workspaceDir);
    sendSuccess(res, catalog);
    return;
  }

  // PATCH /default-runtime
  if (subPath === '/default-runtime') {
    if (method !== 'PATCH') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const payload = safeParseBody(bodyText);
    if (payload === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const result = updateDefaultRuntime(workspaceDir, payload);
    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }
    sendSuccess(res, { defaultRuntime: result.defaultRuntime });
    return;
  }

  // PATCH /fallback-runtime-profiles
  if (subPath === '/fallback-runtime-profiles') {
    if (method !== 'PATCH') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const payload = safeParseBody(bodyText);
    if (payload === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    const result = updateFallbackRuntimeProfiles(workspaceDir, payload);
    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }
    sendSuccess(res, { fallbackRuntimeProfiles: result.fallbackRuntimeProfiles });
    return;
  }

  // PATCH /agents/:agentName/binding
  const agentBindingMatch = /^\/agents\/([^/]+)\/binding$/.exec(subPath);
  if (agentBindingMatch) {
    if (method !== 'PATCH') {
      sendMethodNotAllowed(res);
      return;
    }
    let agentName: string;
    try {
      agentName = decodeURIComponent(agentBindingMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid agent name encoding');
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const payload = safeParseBody(bodyText);

    if (payload === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }

    const result = updateAgentBinding(workspaceDir, agentName, payload);
    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }

    sendSuccess(res, {
      agent: result.agent,
      runtimeProfile: result.runtimeProfile,
      enabled: result.enabled,
    });
    return;
  }

  // GET /readiness/:agentName
  const readinessMatch = /^\/readiness\/([^/]+)$/.exec(subPath);
  if (readinessMatch) {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    let agentName: string;
    try {
      agentName = decodeURIComponent(readinessMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid agent name encoding');
      return;
    }
    const result = checkReadiness(workspaceDir, agentName);

    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }

    sendSuccess(res, {
      agent: result.agent,
      readiness: result.readiness,
      profileId: result.profileId,
      profileLabel: result.profileLabel,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.nextAction ? { nextAction: result.nextAction } : {}),
    });
    return;
  }

  // PATCH /features/:featureName — spec 2026-06-27 §13.4
  // Toggles a registered feature flag's `enabled` field in .pd/config.yaml.
  const featureFlagMatch = /^\/features\/([^/]+)$/.exec(subPath);
  if (featureFlagMatch) {
    if (method !== 'PATCH') {
      sendMethodNotAllowed(res);
      return;
    }
    let featureName: string;
    try {
      featureName = decodeURIComponent(featureFlagMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid feature name encoding');
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    if (body === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    // Validate body shape: { enabled: boolean } (ERR-001: no `as` bypass)
    if (!isObject(body)) {
      sendBadRequest(res, 'Body must be a JSON object with an enabled field');
      return;
    }
    if (!Object.hasOwn(body, 'enabled')) {
      sendBadRequest(res, 'Missing required field: enabled');
      return;
    }
    if (typeof body.enabled !== 'boolean') {
      sendBadRequest(res, 'enabled must be a boolean');
      return;
    }
    // This handler is reached through the existing local Console API guard.
    // Only this setting uses a configured Owner actor to write its durable
    // native-delivery epoch; a requester cannot provide an actor in the body.
    const localOwner = featureName === 'host_identity_minimal_metadata'
      && loopbackSocketAddress(req.socket?.localAddress) && loopbackSocketAddress(req.socket?.remoteAddress)
      ? resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir()) : null;
    const result = localOwner?.ownerId && localOwner.credentialId
      ? await updateManagedNativePainMetadataSetting(workspaceDir, body.enabled, {
        ownerId: localOwner.ownerId, credentialId: localOwner.credentialId,
      })
      : updateFeatureFlag(workspaceDir, featureName, body.enabled);
    if (!result.ok) {
      // CodeRabbit #3368: the config layer's refusal carries a recovery
      // nextAction (e.g. "enable host.workbuddy first") — forward it into the
      // HTTP body, or the card can only show the refusal, never the way out.
      sendError(res, result.statusCode, result.error, result.message,
        result.nextAction !== undefined ? { nextAction: result.nextAction } : undefined);
      return;
    }
    sendSuccess(res, { feature: result.feature, enabled: result.enabled });
    return;
  }

  // GET/PATCH /principles/output-language — PRI-332 P1-1
  if (subPath === '/principles/output-language') {
    if (method === 'GET') {
      const result = getPrinciplesOutputLanguage(workspaceDir);
      if (!result.ok) {
        sendError(res, result.statusCode, result.error, result.message);
        return;
      }
      sendSuccess(res, { outputLanguage: result.outputLanguage, source: result.source });
      return;
    }
    if (method === 'PATCH') {
      let bodyText: string;
      try {
        bodyText = await readBody(req);
      } catch {
        sendBadRequest(res, 'Request body is too large or unreadable');
        return;
      }
      const body = safeParseBody(bodyText);
      const result = updatePrinciplesOutputLanguage(workspaceDir, body);
      if (!result.ok) {
        sendError(res, result.statusCode, result.error, result.message);
        return;
      }
      // Re-read to confirm actual persisted state — fail loud if re-read fails (ERR-002)
      const confirmResult = getPrinciplesOutputLanguage(workspaceDir);
      if (!confirmResult.ok) {
        sendError(res, confirmResult.statusCode, 'confirm_read_failed', `Write succeeded but re-read failed: ${confirmResult.message}`);
        return;
      }
      sendSuccess(res, { outputLanguage: confirmResult.outputLanguage, source: confirmResult.source });
      return;
    }
    sendMethodNotAllowed(res);
    return;
  }

  // POST /profiles — create a new runtime profile
  if (subPath === '/profiles') {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    if (body === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    // Validate body shape: { id: string, profile: object } (ERR-001: no `as` bypass)
    if (!isObject(body)) {
      sendBadRequest(res, 'Body must be a JSON object with id and profile fields');
      return;
    }
    if (!Object.hasOwn(body, 'id')) {
      sendBadRequest(res, 'Missing required field: id');
      return;
    }
    if (typeof body.id !== 'string' || body.id.length === 0) {
      sendBadRequest(res, 'id must be a non-empty string');
      return;
    }
    if (!Object.hasOwn(body, 'profile')) {
      sendBadRequest(res, 'Missing required field: profile');
      return;
    }
    const result = createRuntimeProfile(workspaceDir, body.id, body.profile);
    if (!result.ok) {
      sendProfileCrudError(res, result);
      return;
    }
    // 201 Created for new resource
    sendJson(res, 201, { success: true, data: { profileId: result.profileId, profile: result.profile } });
    return;
  }

  // PATCH/DELETE /profiles/:profileId — update or delete a runtime profile
  const profileMatch = /^\/profiles\/([^/]+)$/.exec(subPath);
  if (profileMatch) {
    let profileId: string;
    try {
      profileId = decodeURIComponent(profileMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid profile ID encoding');
      return;
    }

    if (method === 'PATCH') {
      let bodyText: string;
      try {
        bodyText = await readBody(req);
      } catch {
        sendBadRequest(res, 'Request body exceeds maximum allowed size');
        return;
      }
      const body = safeParseBody(bodyText);
      if (body === null) {
        sendBadRequest(res, 'Invalid JSON body');
        return;
      }
      const result = updateRuntimeProfile(workspaceDir, profileId, body);
      if (!result.ok) {
        sendProfileCrudError(res, result);
        return;
      }
      sendSuccess(res, { profileId: result.profileId, profile: result.profile });
      return;
    }

    if (method === 'DELETE') {
      const result = deleteRuntimeProfile(workspaceDir, profileId);
      if (!result.ok) {
        sendProfileCrudError(res, result);
        return;
      }
      sendSuccess(res, { profileId: result.profileId, profile: result.profile });
      return;
    }

    sendMethodNotAllowed(res);
    return;
  }

  // GET /provider-catalog — PRI-1213 read-only projection of the pi-ai catalog.
  // The console never edits provider endpoints or model lists; it selects.
  if (subPath === '/provider-catalog') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    sendSuccess(res, { providers: pdProviderCatalog.list() });
    return;
  }

  // GET/PUT/DELETE /credentials/:envName — local credentials file (env wins).
  const credentialMatch = /^\/credentials\/([^/]+)$/.exec(subPath);
  if (credentialMatch) {
    let envName: string;
    try {
      envName = decodeURIComponent(credentialMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid credential name encoding');
      return;
    }
    if (!pdProviderCredentials.isValidEnvName(envName)) {
      sendBadRequest(res, 'Credential name must be a valid environment variable name');
      return;
    }
    // Only env names a configured profile actually references may be read or
    // written. Otherwise this endpoint would disclose the last4 of any host
    // environment variable to the browser.
    if (!collectReferencedApiKeyEnvs(workspaceDir).has(envName)) {
      if (method === 'GET') {
        sendSuccess(res, {
          envName,
          configured: false,
          source: 'none',
          error: 'credential_env_not_referenced',
        });
      } else {
        sendBadRequest(res, 'Credential env is not referenced by any runtime profile');
      }
      return;
    }

    if (method === 'GET') {
      sendSuccess(res, { envName, ...pdProviderCredentials.status(envName) });
      return;
    }

    if (method === 'PUT') {
      let bodyText: string;
      try {
        bodyText = await readBody(req);
      } catch {
        sendBadRequest(res, 'Request body exceeds maximum allowed size');
        return;
      }
      const body = safeParseBody(bodyText);
      if (body === null) {
        sendBadRequest(res, 'Invalid JSON body');
        return;
      }
      if (!isObject(body) || !Object.hasOwn(body, 'apiKey') || typeof body.apiKey !== 'string') {
        sendBadRequest(res, 'Body must be a JSON object with a string apiKey field');
        return;
      }
      const saved = pdProviderCredentials.save(envName, body.apiKey);
      if (!saved.ok) {
        // `saved.error` never contains the key; it is a reason + path.
        sendError(res, 500, 'credentials_write_failed', saved.error);
        return;
      }
      const status = pdProviderCredentials.status(envName);
      sendSuccess(res, {
        envName,
        ...status,
        filePermissions: saved.permissions,
        // Env wins over the file: surface it so the UI never implies the pasted
        // key is in effect when an environment variable shadows it.
        envOverridesFile: status.source === 'env',
      });
      return;
    }

    if (method === 'DELETE') {
      const deleted = pdProviderCredentials.remove(envName);
      if (!deleted.ok) {
        sendError(res, 500, 'credentials_delete_failed', deleted.error);
        return;
      }
      sendSuccess(res, { envName, ...pdProviderCredentials.status(envName), removed: deleted.removed });
      return;
    }

    sendMethodNotAllowed(res);
    return;
  }

  // POST /connection-test — optional live check; the only console route that
  // makes outbound provider requests. Budget is bounded by the probe itself.
  if (subPath === '/connection-test') {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    if (body === null) {
      sendBadRequest(res, 'Invalid JSON body');
      return;
    }
    if (!isObject(body)) {
      sendBadRequest(res, 'Body must be a JSON object');
      return;
    }
    const { provider, model, apiKeyEnv } = body;
    if (typeof provider !== 'string' || provider.trim() === '' || provider.length > 200) {
      sendBadRequest(res, 'provider must be a non-empty string');
      return;
    }
    if (typeof model !== 'string' || model.trim() === '' || model.length > 200) {
      sendBadRequest(res, 'model must be a non-empty string');
      return;
    }
    if (typeof apiKeyEnv !== 'string' || !pdProviderCredentials.isValidEnvName(apiKeyEnv)) {
      sendBadRequest(res, 'apiKeyEnv must be a valid environment variable name');
      return;
    }
    let baseUrl: string | undefined;
    const { baseUrl: candidateBaseUrl } = body;
    if (
      Object.hasOwn(body, 'baseUrl') &&
      candidateBaseUrl !== undefined &&
      candidateBaseUrl !== ''
    ) {
      if (typeof candidateBaseUrl !== 'string' || candidateBaseUrl.length > 2000) {
        sendBadRequest(res, 'baseUrl must be a string');
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(candidateBaseUrl);
      } catch {
        sendBadRequest(res, 'baseUrl must be a valid URL');
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        sendBadRequest(res, 'baseUrl must use http or https');
        return;
      }
      baseUrl = candidateBaseUrl;
    }
    const result = await probeProviderConnection({
      provider: provider.trim(),
      model: model.trim(),
      apiKeyEnv,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    });
    sendSuccess(res, result);
    return;
  }

  // ── Pain Perception Controls (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1-1) ────
  const ALLOWED_PAIN_PERCEPTION_FLAGS = new Set<string>([
    'automatic_pain_submission',
    'workbuddy_live_keyword_pain',
    'workbuddy_conversation_ingestion',
  ]);

  function isConsentHostKind(value: unknown): value is ConversationConsentHostKind {
    return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
  }

  // buildPainPerceptionView hoisted to module scope for reuse by R3 flow-status route.

  // GET / PATCH /pain-perception — read health/status or pause/resume flags only
  // (never mutates consent ledger or destroys data).
  if (subPath === '/pain-perception') {
    if (method === 'GET') {
      sendSuccess(res, buildPainPerceptionView(workspaceDir));
      return;
    }
    if (method === 'PATCH') {
      let bodyText: string;
      try {
        bodyText = await readBody(req);
      } catch {
        sendBadRequest(res, 'Request body exceeds maximum allowed size');
        return;
      }
      const body = safeParseBody(bodyText);
      if (body === null || !isObject(body)) {
        sendBadRequest(res, 'Body must be a JSON object');
        return;
      }
      const updates: { flagId: string; enabled: boolean }[] = [];
      if (Object.hasOwn(body, 'flags') && isObject(body.flags)) {
        for (const [key, value] of Object.entries(body.flags)) {
          if (!ALLOWED_PAIN_PERCEPTION_FLAGS.has(key)) {
            sendBadRequest(res, `Unsupported pain perception flag: ${key}`);
            return;
          }
          if (typeof value !== 'boolean') {
            sendBadRequest(res, `Flag ${key} must be a boolean`);
            return;
          }
          updates.push({ flagId: key, enabled: value });
        }
      } else if (Object.hasOwn(body, 'flagId') && Object.hasOwn(body, 'enabled')) {
        if (typeof body.flagId !== 'string' || !ALLOWED_PAIN_PERCEPTION_FLAGS.has(body.flagId)) {
          sendBadRequest(res, 'flagId must be an allowed pain perception feature flag');
          return;
        }
        if (typeof body.enabled !== 'boolean') {
          sendBadRequest(res, 'enabled must be a boolean');
          return;
        }
        updates.push({ flagId: body.flagId, enabled: body.enabled });
      } else {
        sendBadRequest(res, 'Body must provide { flags: { ... } } or { flagId, enabled }');
        return;
      }
      if (updates.length === 0) {
        sendBadRequest(res, 'At least one pain perception flag update is required');
        return;
      }
      for (const update of updates) {
        const result = updateFeatureFlag(workspaceDir, update.flagId, update.enabled);
        if (!result.ok) {
          sendError(res, result.statusCode, result.error, result.message);
          return;
        }
      }
      sendSuccess(res, buildPainPerceptionView(workspaceDir));
      return;
    }
    sendMethodNotAllowed(res);
    return;
  }

  // POST /pain-perception/grant-consent — explicit Owner confirmation after disclosure (W1)
  if (subPath === '/pain-perception/grant-consent') {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    if (body === null || !isObject(body)) {
      sendBadRequest(res, 'Body must be a JSON object');
      return;
    }
    if (!isConsentHostKind(body.host)) {
      sendBadRequest(res, 'host must be one of codex, workbuddy, openclaw');
      return;
    }
    if (body.acknowledgedDisclosure !== true) {
      sendBadRequest(res, 'acknowledgedDisclosure must be true (explicit Owner confirmation required)');
      return;
    }
    const disclosureVersion = CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[body.host];
    const written = recordConversationIngestionConsent(workspaceDir, body.host, {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion,
    });
    if (!written.ok) {
      sendError(res, 500, 'consent_write_failed', written.reason, { nextAction: written.nextAction });
      return;
    }
    sendSuccess(res, {
      host: body.host,
      consent: written.record,
      perception: buildPainPerceptionView(workspaceDir),
    });
    return;
  }

  // POST /pain-perception/revoke-consent — record revoked decision + trigger Source Revocation Sweep
  if (subPath === '/pain-perception/revoke-consent') {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    if (body === null || !isObject(body)) {
      sendBadRequest(res, 'Body must be a JSON object');
      return;
    }
    if (!isConsentHostKind(body.host)) {
      sendBadRequest(res, 'host must be one of codex, workbuddy, openclaw');
      return;
    }
    const disclosureVersion = CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[body.host];
    const written = recordConversationIngestionConsent(workspaceDir, body.host, {
      decision: 'revoked',
      decidedVia: 'pd_console',
      disclosureVersion,
    });
    if (!written.ok) {
      sendError(res, 500, 'consent_write_failed', written.reason, { nextAction: written.nextAction });
      return;
    }
    const sweep = await runSourceRevocationSweep({ workspaceDir, apply: true });
    sendSuccess(res, {
      host: body.host,
      consent: written.record,
      sweep,
      perception: buildPainPerceptionView(workspaceDir),
    });
    return;
  }

  // GET /session-selection/always-on — SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3
  if (subPath === '/session-selection/always-on') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    const result = getSessionSelectionAlwaysOnPins(workspaceDir);
    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }
    sendSuccess(res, {
      alwaysOnPrincipleIds: result.alwaysOnPrincipleIds,
      softLimit: result.softLimit,
    });
    return;
  }

  // PUT /session-selection/always-on/:principleId — SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3
  const alwaysOnMatch = /^\/session-selection\/always-on\/([^/]+)$/.exec(subPath);
  if (alwaysOnMatch) {
    if (method !== 'PUT') {
      sendMethodNotAllowed(res);
      return;
    }
    let principleId: string;
    try {
      principleId = decodeURIComponent(alwaysOnMatch[1] ?? '');
    } catch {
      sendBadRequest(res, 'Invalid principle ID encoding');
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = safeParseBody(bodyText);
    const bodyCheck = validateAlwaysOnPinPayload(body);
    if (!bodyCheck.ok) {
      sendError(res, 400, bodyCheck.error, bodyCheck.message);
      return;
    }
    const result = await setPrincipleAlwaysOnPin(workspaceDir, principleId, bodyCheck.pinned);
    if (!result.ok) {
      sendError(res, result.statusCode, result.error, result.message);
      return;
    }
    sendSuccess(res, {
      principleId: result.principleId,
      pinned: result.pinned,
      alwaysOnPrincipleIds: result.alwaysOnPrincipleIds,
      softLimit: result.softLimit,
      softLimitExceeded: result.softLimitExceeded,
    });
    return;
  }

  // 404 fallback
  sendNotFound(res, `Route /api/config${subPath} not found`);
}
