import { ApprovalStorageUnavailable } from '../models/approval-storage-unavailable.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApprovalStatus, InternalizationChannel } from '@principles/core/runtime';
import { isApprovalReviewGuard, MVP_CHANNELS } from '@principles/core/runtime';
import type { DispatchInput } from '@principles/core/runtime';
import { ApprovalsConsoleModel, type ApproveWithActivationResult, type ReopenApprovalResult } from '../models/ApprovalsConsoleModel.js';
import { approvalBrief, recordBrief } from '../models/approval-brief.js';
import { sendSuccess, sendError, sendNotFound, sendBadRequest, errorMessage } from '../utils/response.js';
import { parseQuery, readBody } from '../utils/request.js';

const models = new Map<string, ApprovalsConsoleModel>();

const MVP_PROVEN_CHANNELS: ReadonlySet<string> = new Set<string>(MVP_CHANNELS);

const MVP_CHANNEL_LIST = MVP_CHANNELS.join(', ');

function getModel(workspaceDir: string): ApprovalsConsoleModel {
  let model = models.get(workspaceDir);
  if (!model) {
    model = new ApprovalsConsoleModel(workspaceDir);
    models.set(workspaceDir, model);
  }
  return model;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function parseJsonBody(body: string, res: ServerResponse): Record<string, unknown> | null {
  const raw = tryParseJson(body);
  if (raw === undefined) {
    sendBadRequest(res, 'Invalid JSON body');
    return null;
  }
  if (!isRecord(raw)) {
    sendBadRequest(res, 'Request body must be a JSON object');
    return null;
  }
  return raw;
}

/* eslint-disable @typescript-eslint/max-params */
export async function handleApprovalsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
  subPath: string,
  /** Registered Owner identity (resolveOwnerIdentity), or null when none is registered. */
  ownerIdentity: { ownerId: string; credentialId: string } | null = null,
  readBrief?: Parameters<typeof approvalBrief>[2],
): Promise<void> {
  const model = getModel(workspaceDir);
  // The Console session on this machine is the Owner credential (ADR-0022): the
  // registered identity is recorded on the shadow digest-binding decision.
  const shadowOwnerDecision: DispatchInput['shadowOwnerDecision'] = ownerIdentity === null ? undefined
    : { ownerId: ownerIdentity.ownerId, credentialId: ownerIdentity.credentialId, authenticationMethod: 'local_owner_session' };

  // GET /api/approvals - list all approvals (MVP proven channels only)
  if (req.method === 'GET' && (subPath === '' || subPath === '/')) {
    try {
      const query = parseQuery(req.url ?? '');
      const pageRaw = parseInt(query.page ?? '1', 10);
      const pageSizeRaw = parseInt(query.pageSize ?? '0', 10);
      const page = Number.isNaN(pageRaw) ? 1 : Math.max(1, pageRaw);
      const pageSize = Number.isNaN(pageSizeRaw) ? 0 : Math.min(Math.max(0, pageSizeRaw), 100);
      const ALLOWED_STATUSES = new Set<string>(['pending', 'approved', 'rejected', 'cancelled']);
      const { status } = query;
      if (status !== undefined && !ALLOWED_STATUSES.has(status)) {
        sendBadRequest(res, 'Invalid status value');
        return;
      }
      const { channel } = query;
      if (channel !== undefined && !MVP_PROVEN_CHANNELS.has(channel)) {
        sendBadRequest(res, `Unsupported channel: ${channel}. MVP proven channels are: ${MVP_CHANNEL_LIST}`);
        return;
      }
      const result = await model.listApprovals({
        status: status as ApprovalStatus | undefined,
        channel: channel as InternalizationChannel | undefined,
        page,
        pageSize: pageSize > 0 ? pageSize : undefined,
      });
      sendSuccess(res, result);
    } catch (err: unknown) {
      if (err instanceof ApprovalStorageUnavailable) sendError(res, 503, 'approval_list_unavailable', err.message);
      else sendError(res, 500, 'approvals_error', errorMessage(err));
    }
    return;
  }

  const briefId = /^[/]([^/]+)[/]brief$/.exec(subPath)?.[1];
  if (req.method === 'GET' && briefId) {
    try {
      res.setHeader('Cache-Control','no-store');
      sendSuccess(res, await approvalBrief(workspaceDir,decodeURIComponent(briefId),readBrief));
    } catch {
      sendError(res, 503, 'brief_unavailable', 'Review the original material. Check source consent and the selected approval version.');
    }
    return;
  }

  // GET /api/approvals/:id - detail
  const detailMatch = /^[/]([^/]+)$/.exec(subPath);
  if (req.method === 'GET' && detailMatch) {
    const [, rawId] = detailMatch;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Approval ID is missing');
      return;
    }
    let approvalId: string;
    try {
      approvalId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Approval ID contains invalid URI encoding');
      return;
    }
    try {
      const detail = await model.getApprovalDetail(approvalId);
      if (!detail) {
        sendNotFound(res, 'Approval ' + approvalId + ' not found');
        return;
      }
      sendSuccess(res, detail);
    } catch (err: unknown) {
      if (err instanceof ApprovalStorageUnavailable) {
        sendError(res, 503, 'approval_detail_unavailable', err.message);
      } else {
        sendError(res, 500, 'approval_detail_error', 'Could not read the approval. Please try again.');
      }
    }
    return;
  }

  // POST /api/approvals/:id/approve
  const approveMatch = /^[/]([^/]+)[/]approve$/.exec(subPath);
  if (req.method === 'POST' && approveMatch) {
    const [, rawId] = approveMatch;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Approval ID is missing');
      return;
    }
    let approvalId: string;
    try {
      approvalId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Approval ID contains invalid URI encoding');
      return;
    }
    try {
      const body = await readBody(req);
      const parsed = parseJsonBody(body, res);
      if (!parsed) return;
      const expectedReview = Object.hasOwn(parsed, 'expectedReview') ? parsed.expectedReview : undefined;
      if (Object.hasOwn(parsed, 'expectedReview') && (!isApprovalReviewGuard(expectedReview) || expectedReview.approvalId !== approvalId || expectedReview.artifactState !== 'present')) {
        sendBadRequest(res, 'expectedReview must identify this approval and its exact reviewed artifact/version');
        return;
      }
      if (Object.hasOwn(parsed, 'note') && typeof parsed.note !== 'string') {
        sendBadRequest(res, 'note must be a string');
        return;
      }
      // PD_PROMPT_CAPACITY_V1 R-A1/R-B2: optional request-level target host
      // for the prompt-capacity precheck — the request-scoped selection entry
      // when the workspace's applicable hosts would take different routes.
      let targetHost: 'openclaw' | 'codex' | 'workbuddy' | undefined;
      if (Object.hasOwn(parsed, 'host')) {
        if (parsed.host !== 'openclaw' && parsed.host !== 'codex' && parsed.host !== 'workbuddy') {
          sendBadRequest(res, 'host must be one of: openclaw, codex, workbuddy');
          return;
        }
        targetHost = parsed.host;
      }

      const note = typeof parsed.note === 'string' ? parsed.note : undefined;
      if (Object.hasOwn(parsed, 'intentReviewed') && typeof parsed.intentReviewed !== 'boolean') {
        sendBadRequest(res, 'intentReviewed must be a boolean');
        return;
      }
      if (Object.hasOwn(parsed, 'retryActivation') && typeof parsed.retryActivation !== 'boolean') {
        sendBadRequest(res, 'retryActivation must be a boolean');
        return;
      }
      if (Object.hasOwn(parsed, 'reviewedArtifactId') && typeof parsed.reviewedArtifactId !== 'string') {
        sendBadRequest(res, 'reviewedArtifactId must be a string');
        return;
      }
      const result: ApproveWithActivationResult = await model.approve(approvalId, 'operator', {
        ...(note !== undefined ? { note } : {}),
        ...(targetHost !== undefined ? { targetHost } : {}),
        intentReviewed: parsed.intentReviewed === true,
        ...(typeof parsed.reviewedArtifactId === 'string' ? { reviewedArtifactId: parsed.reviewedArtifactId } : {}),
        retryActivation: parsed.retryActivation === true,
        expectedReview: isApprovalReviewGuard(expectedReview) ? expectedReview : undefined,
        ...(shadowOwnerDecision !== undefined ? { shadowOwnerDecision } : {}),
      });
      if (!result.ok) {
        if (result.error === 'owner_identity_required') {
          sendError(res, 403, 'owner_identity_required', result.reason, { reason: 'owner_identity_required', nextAction: result.nextAction });
        } else if (result.error === 'stale_review') {
          sendError(res, 409, 'stale_review', result.reason, { reason: 'stale_review', nextAction: result.nextAction });
        } else if (result.error === 'not_found') {
          sendNotFound(res, 'Approval ' + approvalId + ' not found');
        } else if (result.error === 'unsupported_channel') {
          sendError(res, 403, 'unsupported_channel', `Cannot approve unsupported channel. Only MVP proven channels (${MVP_CHANNEL_LIST}) can be approved.`);
        } else if (result.error === 'prompt_replacement_refused' || result.error === 'rule_replacement_refused') {
          sendError(res, 409, result.error, result.reason, { nextAction: result.nextAction });
        } else if (result.error === 'activation_failed') {
          sendError(
            res,
            500,
            'activation_failed',
            `Approval was ${result.approvalRolledBack ? 'rolled back to pending' : 'approved but activation failed'}. Reason: ${result.reason}`,
            { reason: 'activation_failed', approvalRolledBack: result.approvalRolledBack, nextAction: result.nextAction ?? 'Inspect or regenerate the rule artifact, verify it is validated, then retry approval.' },
          );
        } else if (result.error === 'precheck_stale') {
          // P1 review: the submit-time precheck passed, then the material or
          // its ledger identity changed before the write. Nothing was written,
          // and this is NOT a permanent refusal — 409 tells the client to
          // reload and re-judge rather than reject the history.
          sendError(
            res,
            409,
            'precheck_stale',
            `precheck_stale: the approval precheck no longer describes the current material; nothing was written. ${result.reason}`,
            { reason: 'precheck_stale', nextAction: result.nextAction },
          );
        } else if (result.error === 'strategic_conflict_unconfirmed') {
          // SIA v1.2 Phase 3: the server-side gate refused BEFORE any write while
          // a confirmed strategic conflict is unresolved for this exact contract.
          // 422: the request is well-formed but the governance state forbids the
          // write; the approval stays pending and can be retried after resolution.
          sendError(
            res,
            422,
            'strategic_conflict_unconfirmed',
            `Approval refused before any write; the approval remains pending. ${result.reason}`,
            { reason: 'strategic_conflict_unconfirmed', nextAction: result.nextAction },
          );
        } else if (result.error === 'prompt_capacity_refused') {
          // R-B2: refused BEFORE any governance write — the approval stays
          // pending. 422: the request is well-formed but the artifact cannot
          // be delivered under the current route facts.
          sendError(
            res,
            422,
            'prompt_capacity_refused',
            `Approval refused before any write; the approval remains pending. ${result.reason}`,
            { nextAction: result.nextAction, capacity: result.capacity },
          );
        } else {
          sendError(res, 409, 'conflict', 'Approval already decided: ' + (result.status ?? 'unknown'));
        }
        return;
      }
      sendSuccess(res, { ...result.record, activation: result.activation, warning: result.warning, ...recordBrief(workspaceDir, parsed.briefReceipt, result.record) });
    } catch (err: unknown) {
      const message = errorMessage(err);
      if (message === 'Request body too large') {
        sendError(res, 413, 'payload_too_large', message);
      } else if (message.includes('current PI artifact snapshot is missing or malformed')) {
        // The approval store checks the artifact snapshot before writing the
        // Owner decision so it can bind the approval digest atomically. Keep
        // this expected pre-write refusal actionable instead of exposing it
        // as an opaque server error.
        sendError(
          res,
          500,
          'approve_error',
          `Approval could not be completed. Reason: ${message}`,
          { nextAction: 'Inspect the referenced PI artifact and current approval status; restore or edit the artifact if needed, then retry.' },
        );
      } else {
        sendError(res, 500, 'approve_error', message);
      }
    }
    return;
  }

  // POST /api/approvals/:id/reject
  const rejectMatch = /^[/]([^/]+)[/]reject$/.exec(subPath);
  if (req.method === 'POST' && rejectMatch) {
    const [, rawId] = rejectMatch;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Approval ID is missing');
      return;
    }
    let approvalId: string;
    try {
      approvalId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Approval ID contains invalid URI encoding');
      return;
    }
    try {
      const body = await readBody(req);
      const parsed = parseJsonBody(body, res);
      if (!parsed) return;
      const expectedReview = Object.hasOwn(parsed, 'expectedReview') ? parsed.expectedReview : undefined;
      if (Object.hasOwn(parsed, 'expectedReview') && (!isApprovalReviewGuard(expectedReview) || expectedReview.approvalId !== approvalId)) {
        sendBadRequest(res, 'expectedReview must identify this approval and its exact reviewed artifact/version');
        return;
      }
      if (!Object.hasOwn(parsed, 'reason') || typeof parsed.reason !== 'string') {
        sendBadRequest(res, 'reason is required and must be a string');
        return;
      }
      if (parsed.reason === '') {
        sendBadRequest(res, 'reason must not be empty');
        return;
      }

      const result = await model.reject(approvalId, 'operator', parsed.reason, isApprovalReviewGuard(expectedReview) ? expectedReview : undefined);
      if (!result.ok) {
        if (result.error === 'stale_review') {
          sendError(res, 409, 'stale_review', result.reason, { reason: 'stale_review', nextAction: result.nextAction });
        } else if (result.error === 'not_found') {
          sendNotFound(res, 'Approval ' + approvalId + ' not found');
        } else if (result.error === 'unsupported_channel') {
          sendError(res, 403, 'unsupported_channel', `Cannot reject unsupported channel. Only MVP proven channels (${MVP_CHANNEL_LIST}) can be operated on.`);
        } else {
          sendError(res, 409, 'conflict', 'Approval already decided: ' + (result.status ?? 'unknown'));
        }
        return;
      }
      sendSuccess(res, { ...result.record, ...recordBrief(workspaceDir, parsed.briefReceipt, result.record) });
    } catch (err: unknown) {
      const message = errorMessage(err);
      if (message === 'Request body too large') {
        sendError(res, 413, 'payload_too_large', message);
      } else {
        sendError(res, 500, 'reject_error', message);
      }
    }
    return;
  }

  // POST /api/approvals/:id/reopen — reset a terminal approval back to
  // pending so the Owner can decide again (EP002-R4 follow-up: the clean
  // re-activation path for a deliberately deactivated intervention — reopen,
  // then a fresh Console approve re-dispatches through the verified chain).
  const reopenSegments = subPath.split('/').filter((segment) => segment.length > 0);
  if (req.method === 'POST' && reopenSegments.length === 2 && reopenSegments[1] === 'reopen') {
    const [rawId] = reopenSegments;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Approval ID is missing');
      return;
    }
    let approvalId: string;
    try {
      approvalId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Approval ID contains invalid URI encoding');
      return;
    }
    try {
      const result: ReopenApprovalResult = await model.reopenApproval(approvalId);
      if (!result.ok) {
        if (result.error === 'not_found') {
          sendNotFound(res, 'Approval ' + approvalId + ' not found');
        } else if (result.error === 'unsupported_channel') {
          sendError(res, 403, 'unsupported_channel', 'Cannot reopen: only MVP proven channels (' + MVP_CHANNEL_LIST + ') are operable.');
        } else {
          sendError(res, 409, 'not_reopenable', 'Approval cannot be reopened from status: ' + (result.status ?? 'unknown'));
        }
        return;
      }
      sendSuccess(res, { ...result.record, alreadyPending: result.alreadyPending });
    } catch (err: unknown) {
      sendError(res, 500, 'reopen_error', errorMessage(err));
    }
    return;
  }

  // POST /api/approvals/:id/edit — edit a pending approval's artifact (P1 #2 fix)
  const editMatch = /^[/]([^/]+)[/]edit$/.exec(subPath);
  if (req.method === 'POST' && editMatch) {
    const [, rawId] = editMatch;
    if (!rawId) {
      sendError(res, 400, 'invalid_id', 'Approval ID is missing');
      return;
    }
    let approvalId: string;
    try {
      approvalId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_id', 'Approval ID contains invalid URI encoding');
      return;
    }
    try {
      const body = await readBody(req);
      const parsed = parseJsonBody(body, res);
      if (!parsed) return;
      const expectedReview = Object.hasOwn(parsed, 'expectedReview') ? parsed.expectedReview : undefined;
      if (Object.hasOwn(parsed, 'expectedReview') && (!isApprovalReviewGuard(expectedReview) || expectedReview.approvalId !== approvalId || expectedReview.artifactState !== 'present')) {
        sendBadRequest(res, 'expectedReview must identify this approval and its exact reviewed artifact/version');
        return;
      }
      if (!Object.hasOwn(parsed, 'newArtifactId') || typeof parsed.newArtifactId !== 'string') {
        sendBadRequest(res, 'newArtifactId is required and must be a string');
        return;
      }
      if (!Object.hasOwn(parsed, 'editReason') || typeof parsed.editReason !== 'string') {
        sendBadRequest(res, 'editReason is required and must be a string');
        return;
      }
      if (parsed.editReason === '') {
        sendBadRequest(res, 'editReason must not be empty');
        return;
      }

      const result = await model.editApproval({ expectedReview: isApprovalReviewGuard(expectedReview) ? expectedReview : undefined, approvalId, editedBy: 'operator', newArtifactId: parsed.newArtifactId, editReason: parsed.editReason });
      if (!result.ok) {
        if (result.error === 'stale_review') {
          sendError(res, 409, 'stale_review', result.reason, { reason: 'stale_review', nextAction: result.nextAction });
        } else if (result.error === 'not_found') {
          sendNotFound(res, 'Approval ' + approvalId + ' not found');
        } else if (result.error === 'already_decided') {
          sendError(res, 409, 'conflict', 'Approval already decided: ' + (result.status ?? 'unknown'));
        } else if (result.error === 'artifact_not_found') {
          sendBadRequest(res, result.reason ?? 'Artifact not found');
        } else if (result.error === 'artifact_not_validated') {
          sendBadRequest(res, result.reason ?? 'Artifact not validated');
        } else if (result.error === 'artifact_lineage_mismatch') {
          sendBadRequest(res, result.reason ?? 'Artifact lineage mismatch');
        } else {
          sendError(res, 500, 'edit_error', 'Unexpected error');
        }
        return;
      }
      sendSuccess(res, result.record);
    } catch (err: unknown) {
      const message = errorMessage(err);
      if (message === 'Request body too large') {
        sendError(res, 413, 'payload_too_large', message);
      } else {
        sendError(res, 500, 'edit_error', message);
      }
    }
    return;
  }

  sendNotFound(res, 'Route /api/approvals' + subPath + ' not found');
}

export function disposeApprovalsModels(): void {
  for (const model of models.values()) {
    model.dispose();
  }
  models.clear();
}
