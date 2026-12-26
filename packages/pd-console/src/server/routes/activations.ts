import type { IncomingMessage, ServerResponse } from 'node:http';
import { ActivationsConsoleModel } from '../models/ActivationsConsoleModel.js';
import { ApprovalsConsoleModel } from '../models/ApprovalsConsoleModel.js';
import { policyEnforcementNextAction, policyEnforcementRefusalOf, type PolicyEnforcementOperation } from '../models/policy-enforcement-options.js';
import { sendSuccess, sendError, sendNotFound, errorMessage } from '../utils/response.js';
import type { OwnerPromotionActor } from '@principles/core/runtime';
import { validateApprovedRuleRevisionRequest } from '../../shared/approved-rule-revision-contract.js';
import type { ApprovedRuleRevisionRequest } from '../../shared/approved-rule-revision-contract.js';

const MAX_BODY_SIZE = 1024 * 1024; // 1 MB

const models = new Map<string, ActivationsConsoleModel>();
const approvalsModels = new Map<string, ApprovalsConsoleModel>();

function getModel(workspaceDir: string): ActivationsConsoleModel {
  let model = models.get(workspaceDir);
  if (!model) {
    model = new ActivationsConsoleModel(workspaceDir);
    models.set(workspaceDir, model);
  }
  return model;
}

function getApprovalsModel(workspaceDir: string): ApprovalsConsoleModel {
  let model = approvalsModels.get(workspaceDir);
  if (!model) {
    model = new ApprovalsConsoleModel(workspaceDir);
    approvalsModels.set(workspaceDir, model);
  }
  return model;
}

// ── Request body validation (ERR-001/005/009/013) ───────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateDisableRequest(body: unknown): { ok: true; confirmed: boolean } | { ok: false; reason: string } {
  if (!isRecord(body)) {
    return { ok: false, reason: 'Request body must be a JSON object' };
  }
  if (!Object.hasOwn(body, 'confirmed')) {
    return { ok: false, reason: 'Missing required field: confirmed' };
  }
  if (typeof body.confirmed !== 'boolean') {
    return { ok: false, reason: 'Field "confirmed" must be a boolean' };
  }
  if (!body.confirmed) {
    return { ok: false, reason: 'Disable operation requires confirmed=true' };
  }
  return { ok: true, confirmed: true };
}

export interface ActivationsRouteAuthority {
  ownerActor: OwnerPromotionActor | null;
  breakGlassActor: OwnerPromotionActor;
}

function mutationBody(body: unknown): { idempotencyKey: string; reasonCode: string; note?: string; confirmed?: boolean; hostKind?: string; artifactId?: string; artifactDigest?: string; controlVersion?: number; expectedVersion?: number; enforcement?: unknown } {
  if (!isRecord(body)) throw new Error('Request body must be a JSON object');
  for (const field of ['idempotencyKey', 'reasonCode'] as const) {
    if (!Object.hasOwn(body, field) || typeof body[field] !== 'string' || body[field].trim().length === 0) throw new Error(`Missing or invalid required field: ${field}`);
  }
  const { idempotencyKey, reasonCode } = body;
  if (typeof idempotencyKey !== 'string' || typeof reasonCode !== 'string') throw new Error('Required mutation fields are invalid');
  if (reasonCode === 'repair_incompatible_live' && Object.keys(body).some(key =>
    !['idempotencyKey', 'reasonCode', 'note', 'confirmed', 'hostKind', 'artifactId', 'artifactDigest', 'controlVersion', 'enforcement'].includes(key))) {
    throw new Error('Unexpected live repair field');
  }
  const result: ReturnType<typeof mutationBody> = { idempotencyKey, reasonCode };
  if (Object.hasOwn(body, 'note')) { if (typeof body.note !== 'string') throw new Error('Field "note" must be a string'); result.note = body.note; }
  if (Object.hasOwn(body, 'confirmed')) { if (typeof body.confirmed !== 'boolean') throw new Error('Field "confirmed" must be boolean'); result.confirmed = body.confirmed; }
  for (const field of ['artifactId', 'artifactDigest', 'hostKind'] as const) { if (Object.hasOwn(body, field)) { if (typeof body[field] !== 'string') throw new Error(`Field "${field}" must be a string`); result[field] = body[field]; } }
  for (const field of ['controlVersion', 'expectedVersion'] as const) { if (Object.hasOwn(body, field)) { if (typeof body[field] !== 'number' || !Number.isInteger(body[field])) throw new Error(`Field "${field}" must be an integer`); result[field] = body[field]; } }
  if (Object.hasOwn(body, 'enforcement')) result.enforcement = body.enforcement;
  return result;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let totalSize = 0;
  for await (const chunk of req) { const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk; totalSize += buf.length; if (totalSize > MAX_BODY_SIZE) throw new Error('payload_too_large'); chunks.push(buf); }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
}

// ── Route handler ────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/max-params */
export async function handleActivationsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
  subPath: string,
  authority?: ActivationsRouteAuthority,
): Promise<void> {
  // GET /api/activations
  if (req.method === 'GET' && (subPath === '' || subPath === '/')) {
    // PD_PROMPT_CAPACITY_V1 R-A1: request-level target host for the
    // per-activation injection statuses (route-unconfirmed rows otherwise).
    const url = new URL(req.url ?? '/api/activations', 'http://localhost');
    let targetHost: 'openclaw' | 'codex' | 'workbuddy' | undefined;
    const rawHost = url.searchParams.get('host');
    if (rawHost !== null) {
      if (rawHost !== 'openclaw' && rawHost !== 'codex' && rawHost !== 'workbuddy') {
        sendError(res, 400, 'validation_error', 'host must be one of: openclaw, codex, workbuddy');
        return;
      }
      targetHost = rawHost;
    }
    const model = getModel(workspaceDir);
    try {
      // Actor comes only from the server. Null indicates a read-only Console;
      // undefined keeps the regular activation list free of Console controls.
      const consoleActor = url.searchParams.get('view') === 'reviewed-prompts'
        ? authority?.ownerActor ?? authority?.breakGlassActor ?? null : undefined;
      const result = await model.getActivations(targetHost, consoleActor);
      sendSuccess(res, result);
    } catch (err: unknown) {
      const message = errorMessage(err);
      sendError(res, 500, 'activations_error', message);
    }
    return;
  }

  const revisionMatch = /^\/([^/]+)\/(rule-revision-preview|revise-rule-once)$/.exec(subPath);
  if (revisionMatch && ((req.method === 'GET' && revisionMatch[2] === 'rule-revision-preview')
    || (req.method === 'POST' && revisionMatch[2] === 'revise-rule-once'))) {
    const actor = authority?.ownerActor;
    if (!actor) { sendError(res, 403, 'owner_authentication_required', 'This revision requires the configured Owner identity.', { nextAction: 'Configure PD_OWNER_ID and PD_OWNER_CREDENTIAL_ID, then retry from the local Console.' }); return; }
    const [, rawId] = revisionMatch;
    if (!rawId) { sendError(res, 400, 'invalid_id', 'Activation ID is missing'); return; }
    let activationId: string;
    try { activationId = decodeURIComponent(rawId); }
    catch { sendError(res, 400, 'invalid_id', 'Activation ID contains invalid URI encoding'); return; }
    let input: ApprovedRuleRevisionRequest | null | undefined;
    if (req.method === 'POST') {
      try { input = validateApprovedRuleRevisionRequest(await readJson(req)); }
      catch (err: unknown) { const message = errorMessage(err); sendError(res, message === 'payload_too_large' ? 413 : 400, 'validation_error', message); return; }
      if (!input) { sendError(res, 400, 'validation_error', 'Revision requires the reviewed artifact, digest, binding/control/task versions, requestId and 1–4000 characters of directed feedback.', { nextAction: 'Refresh the revision preview and describe the required correction.' }); return; }
    }
    try {
      const model = getModel(workspaceDir);
      sendSuccess(res, input ? await model.reviseApprovedRuleOnce(activationId, input, actor) : await model.previewApprovedRuleRevision(activationId));
    } catch (err: unknown) {
      const message = errorMessage(err);
      sendError(res, 500, 'rule_revision_unavailable', message, { nextAction: 'Refresh the revision preview; keep the current rule in shadow.' });
    }
    return;
  }

  const mutationMatch = /^\/([^/]+)\/(continue-observing|promote|reject-after-shadow|emergency-deactivate|recover-to-shadow)$/.exec(subPath);
  const pauseMatch = subPath === '/emergency-pause';
  const releaseMatch = /^\/emergency-pause\/([^/]+)\/release$/.exec(subPath);
  if (req.method === 'POST' && (mutationMatch || pauseMatch || releaseMatch)) {
    let body: ReturnType<typeof mutationBody>;
    try { body = mutationBody(await readJson(req)); }
    catch (err: unknown) { const message = errorMessage(err); sendError(res, message === 'payload_too_large' ? 413 : 400, 'validation_error', message, { nextAction: 'Refresh the review and submit a valid bounded request.' }); return; }
    const [, , matchedOperation] = mutationMatch ?? [];
    const operation = matchedOperation ?? (pauseMatch ? 'emergency-pause' : 'release');
    const governance = operation === 'continue-observing' || operation === 'promote' || operation === 'reject-after-shadow' || operation === 'recover-to-shadow' || operation === 'release';
    const actor = governance ? authority?.ownerActor : (authority?.ownerActor ?? authority?.breakGlassActor);
    if (!actor) { sendError(res, 403, 'owner_authentication_required', 'This governance decision requires the configured Owner identity.', { nextAction: 'Configure PD_OWNER_ID and PD_OWNER_CREDENTIAL_ID, then retry from the local Console.' }); return; }
    const input = { actor, idempotencyKey: body.idempotencyKey, reasonCode: body.reasonCode, ...(body.note === undefined ? {} : { note: body.note }), ...(body.enforcement === undefined ? {} : { enforcement: body.enforcement }) };
    const model = getModel(workspaceDir);
    try {
      if (pauseMatch) { sendSuccess(res, await model.pauseAllRuleCode(input)); return; }
      if (releaseMatch) { const [, rawPauseId] = releaseMatch; if (!rawPauseId || body.expectedVersion === undefined) throw new Error('Pause ID and expectedVersion are required'); sendSuccess(res, await model.releaseRuleCodePause(decodeURIComponent(rawPauseId), body.expectedVersion, input)); return; }
      const [, rawId] = mutationMatch ?? []; if (!rawId) throw new Error('Activation ID is required'); const activationId = decodeURIComponent(rawId);
      if (operation === 'continue-observing') sendSuccess(res, await model.continueObserving(activationId, input));
      else if (operation === 'reject-after-shadow' || operation === 'emergency-deactivate') sendSuccess(res, await model.deactivateRuleCode(activationId, operation === 'reject-after-shadow' ? 'reject_after_shadow' : 'emergency_deactivate', input));
      else if (operation === 'recover-to-shadow') { if (body.controlVersion === undefined) throw new Error('Recovery requires controlVersion'); sendSuccess(res, await model.recoverRuleCodeToShadow(activationId, body.controlVersion, { ...body, actor })); }
      else {
        if (!body.artifactId || !body.artifactDigest || body.controlVersion === undefined || body.confirmed !== true) throw new Error('Promotion requires artifactId, artifactDigest, controlVersion, and confirmed=true');
        // SPEC R4/P1: the authenticated promote POST is likewise a real
        // Console HTTP entry — the readiness evaluation it triggers carries
        // the route-served signal for owner_review_access.
        const result = await model.promoteRuleCode(activationId, { artifactId: body.artifactId, artifactDigest: body.artifactDigest, controlVersion: body.controlVersion, confirmed: body.confirmed }, { ...input, routeContext: { servedThroughAuthenticatedConsoleRoute: true } });
        if (!result.ok) { sendError(res, 409, result.reasonCode, result.summary, { failedChecks: result.failedChecks, nextAction: result.nextAction, ...(result.enforcement === undefined ? {} : { enforcement: result.enforcement }) }); return; }
        sendSuccess(res, result);
      }
    } catch (err: unknown) {
      const message = errorMessage(err);
      const refusal = policyEnforcementRefusalOf(err);
      if (refusal !== null) {
        // A well-formed level that cannot act on this rule (or would change the approved one):
        // the field, the reason and the levels offered instead travel with the 409, in the same
        // `enforcement` object a refused promotion returns.
        const enforcementOperation: PolicyEnforcementOperation = operation === 'continue-observing' ? 'continue_observing' : operation === 'recover-to-shadow' ? 'recover' : 'approve';
        sendError(res, 409, refusal.code, message, {
          enforcement: { field: 'enforcement.start', reason: refusal.detail.reason, allowedStarts: refusal.detail.allowedStarts },
          nextAction: policyEnforcementNextAction(enforcementOperation, refusal),
        });
      } else if (operation === 'recover-to-shadow' && message === 'machine_source_rule_evidence_not_current') {
        sendError(res, 409, message, 'Current source evidence could not be verified. The rule stays isolated.', { nextAction: 'Wait for PD to verify current evidence before resuming observation.' });
      } else if (message.startsWith('enforcement_unavailable')) {
        sendError(res, 409, 'enforcement_unavailable', message, { nextAction: 'This rule has no recorded enforcement to keep. Choose one of the levels offered in the review and retry; no decision was recorded.' });
      } else if (message.startsWith('idempotency_conflict')) {
        sendError(res, 409, 'idempotency_conflict', message, { nextAction: 'Retry the decision with a new idempotency key; no decision was recorded.' });
      } else if (message.endsWith('requires a valid policy enforcement')) {
        sendError(res, 400, 'validation_error', message, { nextAction: 'Choose a valid enforcement and retry; no decision was recorded.' });
      } else {
        sendError(res, message.includes('expected version') || message.includes('requires exactly one') ? 409 : 500, 'owner_decision_failed', message, { nextAction: 'Refresh the Owner review; no partial decision was applied.' });
      }
    }
    return;
  }

  const ownerReviewMatch = /^\/([^/]+)\/owner-review$/.exec(subPath);
  if (req.method === 'GET' && ownerReviewMatch) {
    const [, rawId] = ownerReviewMatch;
    if (!rawId) { sendError(res, 400, 'invalid_id', 'Activation ID is missing'); return; }
    let activationId: string;
    try { activationId = decodeURIComponent(rawId); }
    catch { sendError(res, 400, 'invalid_id', 'Activation ID contains invalid URI encoding'); return; }
    try {
      // SPEC R4/P1: this real authenticated GET is the owner_review_access
      // entry evidence — pass the route signal into the readiness assembly.
      sendSuccess(res, await getModel(workspaceDir).getOwnerReview(activationId, authority?.ownerActor !== null && authority?.ownerActor !== undefined, { ownerActor: authority?.ownerActor ?? undefined, routeContext: { servedThroughAuthenticatedConsoleRoute: true } }));
    } catch (err: unknown) {
      const message = errorMessage(err);
      if (message.includes('requires exactly one') || message.includes('not found')) sendNotFound(res, message);
      else sendError(res, 500, 'owner_review_error', message, { nextAction: 'Keep the rule in shadow and inspect workspace integrity.' });
    }
    return;
  }

  // POST /api/activations/:id/propose-revision
  // PD_PROMPT_CAPACITY_V1 R-B3: Owner-initiated "modify to injectable version"
  // on a live prompt activation — new validated artifact version + a NORMAL
  // pending approval (the atomic replacement happens on approve).
  const PROPOSE_REVISION_SUFFIX = '/propose-revision';
  if (req.method === 'POST' && subPath.endsWith(PROPOSE_REVISION_SUFFIX) && subPath.length > PROPOSE_REVISION_SUFFIX.length) {
    const rawId = subPath.slice(0, subPath.length - PROPOSE_REVISION_SUFFIX.length).replace(/^\//, '');
    if (rawId.length === 0) { sendError(res, 400, 'invalid_id', 'Activation ID is missing'); return; }
    let revisionActivationId: string;
    try { revisionActivationId = decodeURIComponent(rawId); }
    catch { sendError(res, 400, 'invalid_id', 'Activation ID contains invalid URI encoding'); return; }
    let body: unknown;
    try { body = await readJson(req); }
    catch (err: unknown) { const message = errorMessage(err); sendError(res, message === 'payload_too_large' ? 413 : 400, 'validation_error', message); return; }
    if (!isRecord(body) || !Object.hasOwn(body, 'statement') || typeof body.statement !== 'string' || body.statement.trim().length === 0) {
      sendError(res, 400, 'validation_error', 'statement is required and must be a non-empty string');
      return;
    }
    let targetHost: 'openclaw' | 'codex' | 'workbuddy' | undefined;
    if (Object.hasOwn(body, 'host')) {
      if (body.host !== 'openclaw' && body.host !== 'codex' && body.host !== 'workbuddy') {
        sendError(res, 400, 'validation_error', 'host must be one of: openclaw, codex, workbuddy');
        return;
      }
      targetHost = body.host;
    }
    const editedBy = Object.hasOwn(body, 'editedBy') && typeof body.editedBy === 'string' && body.editedBy.trim().length > 0
      ? body.editedBy
      : 'operator';
    try {
      const result = await getApprovalsModel(workspaceDir).proposePromptRevision({
        activationId: revisionActivationId,
        statement: body.statement,
        editedBy,
        ...(targetHost !== undefined ? { targetHost } : {}),
      });
      if (!result.ok) {
        if (result.error === 'not_found' || result.error === 'activation_not_live_prompt' || result.error === 'artifact_unavailable') {
          sendError(res, 404, result.error, `Cannot propose a revision for activation ${revisionActivationId}: ${result.error}`, { nextAction: 'Refresh the activations page and use a live prompt activation.' });
          return;
        }
        sendError(res, 422, result.error, result.reason ?? result.error, { nextAction: result.nextAction ?? 'Fix the revision content and resubmit.' });
        return;
      }
      sendSuccess(res, result);
    } catch (err: unknown) {
      // CodeQL information-exposure: the raw error may carry stack/internal
      // details — log it server-side, return a fixed client message.
      const message = errorMessage(err);
      console.error(`[activations] propose-revision failed: ${JSON.stringify({ activationId: revisionActivationId.slice(0, 256), message: message.slice(0, 1024) })}`);
      sendError(res, 500, 'propose_revision_error', 'Failed to propose a revision due to an internal error.', { nextAction: 'Check the console server logs and retry; the old activation remains in effect.' });
    }
    return;
  }

  // POST /api/activations/:id/disable
  const disableExec = /^\/([^/]+)\/disable$/.exec(subPath);
  if (req.method === 'POST' && disableExec) {
    const [, rawId] = disableExec;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Activation ID is missing');
      return;
    }
    let activationId: string;
    try {
      activationId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Activation ID contains invalid URI encoding');
      return;
    }
    const model = getModel(workspaceDir);

    // Read and validate request body
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let totalSize = 0;
      for await (const chunk of req) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        totalSize += buf.length;
        if (totalSize > MAX_BODY_SIZE) {
          sendError(res, 413, 'payload_too_large', 'Request body exceeds maximum allowed size');
          return;
        }
        chunks.push(buf);
      }
      const rawBody = Buffer.concat(chunks).toString('utf-8');
      body = JSON.parse(rawBody);
    } catch {
      if (res.writableEnded) return;
      sendError(res, 400, 'invalid_body', 'Request body must be valid JSON');
      return;
    }

    const validation = validateDisableRequest(body);
    if (!validation.ok) {
      sendError(res, 400, 'validation_error', validation.reason);
      return;
    }

    try {
      const result = await model.deactivateActivation(activationId);
      if (result.ok) {
        sendSuccess(res, { activationId, status: 'inactive' });
      } else {
        sendError(res, 409, 'deactivate_failed', result.reason, { nextAction: result.nextAction });
      }
    } catch (err: unknown) {
      const message = errorMessage(err);
      sendError(res, 500, 'deactivate_error', message, { nextAction: 'Check server logs. The activation state has not been changed.' });
    }
    return;
  }

  sendNotFound(res, `Route /api/activations${subPath} not found`);
}

export function disposeActivationsModels(): void {
  for (const model of models.values()) {
    model.dispose();
  }
  models.clear();
  for (const model of approvalsModels.values()) {
    model.dispose();
  }
  approvalsModels.clear();
}
