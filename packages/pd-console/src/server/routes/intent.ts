import type { IncomingMessage, ServerResponse } from 'node:http';
import { IntentPageModel } from '../models/IntentPageModel.js';
import { sendSuccess, sendError, sendJson } from '../utils/response.js';
import { readBody } from '../utils/request.js';
import type { IntentLang } from '@principles/core/runtime';

/** Parse lang from query string; default 'zh-CN' if missing/invalid. */
function parseLang(req: IncomingMessage): IntentLang {
  const url = new URL(req.url ?? '', 'http://localhost');
  const lang = url.searchParams.get('lang');
  return lang === 'en' ? 'en' : 'zh-CN';
}

const MODEL_CACHE_TTL_MS = 30 * 1000;

interface CachedModel {
  model: IntentPageModel;
  cachedAt: number;
}

const models = new Map<string, CachedModel>();

function getModel(workspaceDir: string): IntentPageModel {
  const cached = models.get(workspaceDir);
  if (cached && Date.now() - cached.cachedAt < MODEL_CACHE_TTL_MS) {
    return cached.model;
  }
  const model = new IntentPageModel(workspaceDir);
  models.set(workspaceDir, { model, cachedAt: Date.now() });
  return model;
}

interface StructuredErrorPayload {
  statusCode: number;
  error: string;
  reason: string;
  nextAction?: string;
}

/** Send a structured error with reason + nextAction (Runtime Contract Rule #9). */
function sendStructuredError(res: ServerResponse, payload: StructuredErrorPayload): void {
  sendError(res, payload.statusCode, payload.error, payload.reason, {
    reason: payload.reason,
    nextAction: payload.nextAction,
  });
}

async function parseJsonObjectBody(
  req: IncomingMessage,
  optional: boolean,
): Promise<{ ok: true; bodyObj: Record<string, unknown> } | { ok: false; error: StructuredErrorPayload }> {
  const rawBody = await readBody(req);
  if (rawBody.trim().length === 0) {
    if (optional) return { ok: true, bodyObj: {} };
    return {
      ok: false,
      error: {
        statusCode: 400,
        error: 'bad_request',
        reason: 'invalid_json',
        nextAction: 'Request body must be valid JSON.',
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      error: {
        statusCode: 400,
        error: 'bad_request',
        reason: 'invalid_json',
        nextAction: 'Request body must be valid JSON.',
      },
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: {
        statusCode: 400,
        error: 'bad_request',
        reason: 'invalid_body',
        nextAction: 'Request body must be a JSON object.',
      },
    };
  }
  return { ok: true, bodyObj: parsed as Record<string, unknown> };
}

function resolveBodyLang(bodyObj: Record<string, unknown>, fallback: IntentLang): IntentLang {
  if (Object.hasOwn(bodyObj, 'lang') && (bodyObj.lang === 'en' || bodyObj.lang === 'zh-CN')) {
    return bodyObj.lang;
  }
  return fallback;
}

export interface IntentRouteContext {
  workspaceDir: string;
  subPath: string;
}

export async function handleIntentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: IntentRouteContext,
): Promise<void> {
  const { workspaceDir, subPath } = ctx;
  const lang = parseLang(req);
  try {
    // ── GET /api/intent — read Intent summary ──────────────────────────
    if (req.method === 'GET' && subPath === '') {
      const model = getModel(workspaceDir);
      const summary = await model.getSummary(lang);
      sendSuccess(res, summary);
      return;
    }

    // ── GET /api/intent/content — read raw INTENT.md for editing ─────────
    if (req.method === 'GET' && subPath === '/content') {
      const model = getModel(workspaceDir);
      const result = await model.getRawContent(lang);

      if (!result.ok) {
        // Map model error reason → HTTP status (rc-9-no-silent-fallback).
        // not_found → 404; oversized → 413 (Payload Too Large, matches the
        // byte-budget contract with getSummary); read_error / unknown → 500.
        const statusCode =
          result.reason === 'not_found' ? 404 :
          result.reason === 'oversized' ? 413 :
          500;
        sendStructuredError(res, {
          statusCode,
          error: result.reason ?? 'intent_content_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
        return;
      }

      sendSuccess(res, { content: result.content, path: result.path });
      return;
    }

    // ── GET /api/intent/versions — list version history ────────────────
    if (req.method === 'GET' && subPath === '/versions') {
      const model = getModel(workspaceDir);
      const result = await model.getVersions(lang);
      if (!result.ok) {
        sendSuccess(res, { versions: [], reason: result.reason, nextAction: result.nextAction });
        return;
      }
      sendSuccess(res, { versions: result.versions });
      return;
    }

    // ── POST /api/intent/init — create INTENT.md template ──────────────
    if (req.method === 'POST' && subPath === '/init') {
      const body = await readBody(req);
      let parsedBody: unknown = {};
      if (body.trim().length > 0) {
        try {
          parsedBody = JSON.parse(body);
        } catch {
          sendStructuredError(res, {
            statusCode: 400,
            error: 'bad_request',
            reason: 'invalid_json',
            nextAction: 'Request body must be valid JSON.',
          });
          return;
        }
      }

      // Extract force flag (default false — don't overwrite existing file)
      let force = false;
      if (parsedBody !== null && typeof parsedBody === 'object' && Object.hasOwn(parsedBody, 'force')) {
        const forceVal = (parsedBody as Record<string, unknown>).force;
        if (typeof forceVal === 'boolean') {
          force = forceVal;
        }
      }

      const model = getModel(workspaceDir);
      const result = await model.createTemplate(force, lang);

      if (result.ok) {
        if (result.created) {
          sendJson(res, 201, { success: true, data: result });
        } else {
          // already_exists — return 200 with reason
          sendSuccess(res, result);
        }
      } else {
        sendStructuredError(res, {
          statusCode: 500,
          error: 'intent_init_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
      }
      return;
    }

    // ── PUT /api/intent/content — save INTENT.md content ───────────────
    if (req.method === 'PUT' && subPath === '/content') {
      const body = await readBody(req);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(body);
      } catch {
        sendStructuredError(res, {
          statusCode: 400,
          error: 'bad_request',
          reason: 'invalid_json',
          nextAction: 'Request body must be valid JSON.',
        });
        return;
      }

      // Runtime Contract Rule #1: treat as unknown, validate with Object.hasOwn
      if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
        sendStructuredError(res, {
          statusCode: 400,
          error: 'bad_request',
          reason: 'invalid_body',
          nextAction: 'Request body must be a JSON object with a "content" field.',
        });
        return;
      }

      const bodyObj = parsedBody as Record<string, unknown>;
      if (!Object.hasOwn(bodyObj, 'content')) {
        sendStructuredError(res, {
          statusCode: 400,
          error: 'bad_request',
          reason: 'missing_content',
          nextAction: 'Request body must include a "content" string field.',
        });
        return;
      }

      let expectedContentHash: string | undefined;
      if (Object.hasOwn(bodyObj, 'expectedContentHash')) {
        const { expectedContentHash: rawExpectedHash } = bodyObj;
        if (rawExpectedHash !== undefined) {
          if (typeof rawExpectedHash !== 'string' || rawExpectedHash.trim().length === 0) {
            sendStructuredError(res, {
              statusCode: 400,
              error: 'bad_request',
              reason: 'invalid_expected_content_hash',
              nextAction: 'expectedContentHash must be a non-empty string when provided.',
            });
            return;
          }
          expectedContentHash = rawExpectedHash;
        }
      }
      const confirmCooldownOverride =
        Object.hasOwn(bodyObj, 'confirmCooldownOverride') && bodyObj.confirmCooldownOverride === true;
      const model = getModel(workspaceDir);
      const result = await model.saveContent(bodyObj.content, lang, {
        ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
        confirmCooldownOverride,
      });

      if (result.ok) {
        sendSuccess(res, result);
      } else {
        // Map known reasons to HTTP status codes
        const statusCode =
          result.reason === 'content_hash_mismatch' || result.reason === 'slow_layer_cooldown_active' ? 409
          : result.reason === 'invalid_content' || result.reason === 'empty_content' || result.reason === 'oversized'
            ? 400
            : 500;
        sendError(res, statusCode, 'intent_save_error', result.reason ?? 'unknown', {
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
          ...(result.cooldown !== undefined ? { cooldown: result.cooldown } : {}),
        });
      }
      return;
    }

    // ── POST /api/intent/draft — LLM / deterministic fallback draft ───────
    if (req.method === 'POST' && subPath === '/draft') {
      const parsedBody = await parseJsonObjectBody(req, true);
      if (!parsedBody.ok) {
        sendStructuredError(res, parsedBody.error);
        return;
      }
      const { bodyObj } = parsedBody;
      let includeRecentPainDays = 30;
      if (Object.hasOwn(bodyObj, 'includeRecentPainDays') && typeof bodyObj.includeRecentPainDays === 'number' && Number.isFinite(bodyObj.includeRecentPainDays)) {
        includeRecentPainDays = Math.max(1, Math.min(30, Math.trunc(bodyObj.includeRecentPainDays)));
      }
      const model = getModel(workspaceDir);
      const result = await model.generateDraft(lang, includeRecentPainDays);
      if (!result.ok) {
        sendStructuredError(res, {
          statusCode: result.reason === 'draft_in_flight' ? 429 : 500,
          error: 'intent_draft_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
        return;
      }
      sendSuccess(res, {
        sections: result.sections,
        source: result.source,
        usedActivePrincipleCount: result.usedActivePrincipleCount,
        usedPainSummaryCount: result.usedPainSummaryCount,
        warnings: result.warnings ?? [],
      });
      return;
    }

    // ── GET /api/intent/proposals — list pending conversational proposals ─
    if (req.method === 'GET' && subPath === '/proposals') {
      const model = getModel(workspaceDir);
      const result = await model.getProposals(lang);
      sendSuccess(res, {
        proposals: result.proposals,
        slowLayerCooldown: result.slowLayerCooldown,
      });
      return;
    }

    // ── POST /api/intent/proposals/:id/dismiss ────────────────────────────
    const dismissMatch = /^\/proposals\/([^/]+)\/dismiss$/.exec(subPath);
    if (req.method === 'POST' && dismissMatch && dismissMatch[1]) {
      const proposalId = decodeURIComponent(dismissMatch[1]);
      const model = getModel(workspaceDir);
      const result = model.dismissProposal(proposalId);
      if (!result.ok) {
        const statusCode =
          result.reason === 'proposal_not_found' ? 404
          : result.reason === 'storage_error' ? 500
          : 409;
        sendStructuredError(res, {
          statusCode,
          error: 'intent_proposal_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
        return;
      }
      sendSuccess(res, result);
      return;
    }

    // ── POST /api/intent/proposals/:id/apply ──────────────────────────────
    const applyMatch = /^\/proposals\/([^/]+)\/apply$/.exec(subPath);
    if (req.method === 'POST' && applyMatch && applyMatch[1]) {
      const proposalId = decodeURIComponent(applyMatch[1]);
      const parsedBody = await parseJsonObjectBody(req, true);
      if (!parsedBody.ok) {
        sendStructuredError(res, parsedBody.error);
        return;
      }
      const { bodyObj } = parsedBody;
      const effectiveLang = resolveBodyLang(bodyObj, lang);
      const reason = Object.hasOwn(bodyObj, 'reason') && typeof bodyObj.reason === 'string' ? bodyObj.reason : undefined;
      const applyExpectedHash =
        Object.hasOwn(bodyObj, 'expectedContentHash') && typeof bodyObj.expectedContentHash === 'string' && bodyObj.expectedContentHash.trim().length > 0
          ? bodyObj.expectedContentHash
          : undefined;
      const confirmCooldownOverride =
        Object.hasOwn(bodyObj, 'confirmCooldownOverride') && bodyObj.confirmCooldownOverride === true;
      let mergeMode: 'append' | 'replace' | undefined;
      if (Object.hasOwn(bodyObj, 'mergeMode') && bodyObj.mergeMode !== undefined) {
        const { mergeMode: rawMergeMode } = bodyObj;
        if (rawMergeMode !== 'append' && rawMergeMode !== 'replace') {
          sendStructuredError(res, {
            statusCode: 400,
            error: 'bad_request',
            reason: 'invalid_merge_mode',
            nextAction: 'mergeMode must be "append" or "replace" when provided.',
          });
          return;
        }
        mergeMode = rawMergeMode;
      }

      const model = getModel(workspaceDir);
      const result = await model.applyProposal({
        proposalId,
        lang: effectiveLang,
        ...(reason !== undefined ? { reason } : {}),
        ...(applyExpectedHash !== undefined ? { expectedContentHash: applyExpectedHash } : {}),
        ...(mergeMode !== undefined ? { mergeMode } : {}),
        confirmCooldownOverride,
      });
      if (!result.ok) {
        const statusCode =
          result.reason === 'proposal_not_found' ? 404
          : result.reason === 'missing_reason' || result.reason === 'oversized' ? 400
          : result.reason === 'storage_error' ? 500
          : 409;
        sendError(res, statusCode, 'intent_proposal_error', result.reason ?? 'unknown', {
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
          ...(result.cooldown !== undefined ? { cooldown: result.cooldown } : {}),
        });
        return;
      }
      sendSuccess(res, result);
      return;
    }

    // ── POST /api/intent/versions/:versionId/rollback ─────────────────────
    const rollbackMatch = /^\/versions\/([^/]+)\/rollback$/.exec(subPath);
    if (req.method === 'POST' && rollbackMatch && rollbackMatch[1]) {
      const versionId = decodeURIComponent(rollbackMatch[1]);
      const parsedBody = await parseJsonObjectBody(req, true);
      if (!parsedBody.ok) {
        sendStructuredError(res, parsedBody.error);
        return;
      }
      const { bodyObj } = parsedBody;
      const effectiveLang = resolveBodyLang(bodyObj, lang);
      const rollbackExpectedHash =
        Object.hasOwn(bodyObj, 'expectedContentHash') && typeof bodyObj.expectedContentHash === 'string' && bodyObj.expectedContentHash.trim().length > 0
          ? bodyObj.expectedContentHash
          : undefined;
      const model = getModel(workspaceDir);
      const result = await model.rollbackVersion({
        versionId,
        lang: effectiveLang,
        ...(rollbackExpectedHash !== undefined ? { expectedContentHash: rollbackExpectedHash } : {}),
      });
      if (!result.ok) {
        const statusCode =
          result.reason === 'version_not_found' ? 404
          : result.reason === 'content_hash_mismatch' ? 409
          : 500;
        sendStructuredError(res, {
          statusCode,
          error: 'intent_rollback_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
        return;
      }
      sendSuccess(res, result);
      return;
    }

    // ── POST /api/intent/escalate-rulehost ────────────────────────────────
    if (req.method === 'POST' && subPath === '/escalate-rulehost') {
      const parsedBody = await parseJsonObjectBody(req, false);
      if (!parsedBody.ok) {
        sendStructuredError(res, parsedBody.error);
        return;
      }
      const { bodyObj } = parsedBody;
      const rawSectionKey = Object.hasOwn(bodyObj, 'sectionKey') ? bodyObj.sectionKey : undefined;
      if (rawSectionKey !== 'nonNegotiables' && rawSectionKey !== 'stopEscalation') {
        sendStructuredError(res, {
          statusCode: 400,
          error: 'bad_request',
          reason: 'invalid_section_key',
          nextAction: 'sectionKey must be "nonNegotiables" or "stopEscalation".',
        });
        return;
      }
      const rawExcerpt = Object.hasOwn(bodyObj, 'excerpt') ? bodyObj.excerpt : undefined;
      if (typeof rawExcerpt !== 'string' || rawExcerpt.trim().length === 0) {
        sendStructuredError(res, {
          statusCode: 400,
          error: 'bad_request',
          reason: 'empty_excerpt',
          nextAction: 'excerpt must be a non-empty string.',
        });
        return;
      }
      const effectiveLang = bodyObj.lang;
      const mode = bodyObj.mode, expectedContentHash = bodyObj.expectedContentHash;
      const ownerStatement = bodyObj.ownerStatement;
      if ((effectiveLang !== 'zh-CN' && effectiveLang !== 'en') || (mode !== 'manual' && mode !== 'audit') ||
          typeof expectedContentHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedContentHash) ||
          (ownerStatement !== undefined && (typeof ownerStatement !== 'string' || ownerStatement.length > 1500))) {
        sendStructuredError(res, { statusCode: 400, error: 'bad_request', reason: 'intent_submission_invalid',
          nextAction: 'Refresh the selected language and submit the current version and explicit assessment type.' });
        return;
      }
      let driftedVerdictIds: string[] | undefined;
      if (Object.hasOwn(bodyObj, 'driftedVerdictIds') && bodyObj.driftedVerdictIds !== undefined) {
        if (
          !Array.isArray(bodyObj.driftedVerdictIds)
          || !bodyObj.driftedVerdictIds.every((id) => typeof id === 'string' && id.trim().length > 0)
        ) {
          sendStructuredError(res, {
            statusCode: 400,
            error: 'bad_request',
            reason: 'invalid_drifted_verdict_ids',
            nextAction: 'driftedVerdictIds must be an array of non-empty strings when provided.',
          });
          return;
        }
        driftedVerdictIds = bodyObj.driftedVerdictIds as string[];
      }

      const model = getModel(workspaceDir);
      const result = await model.escalateToRulehost({
        sectionKey: rawSectionKey,
        lang: effectiveLang,
        excerpt: rawExcerpt, mode, expectedContentHash,
        ...(ownerStatement !== undefined ? { ownerStatement } : {}),
        ...(driftedVerdictIds !== undefined ? { driftedVerdictIds } : {}),
      });
      if (!result.ok) {
        const statusCode =
          result.reason === 'empty_excerpt' ? 400
          : ['state_db_error','state_db_not_found'].includes(result.reason??'') ? 503 : 409;
        sendStructuredError(res, {
          statusCode,
          error: 'intent_escalation_error',
          reason: result.reason ?? 'unknown',
          nextAction: result.nextAction,
        });
        return;
      }
      sendSuccess(res, result);
      return;
    }

    // ── Unknown sub-path ──────────────────────────────────────────────────
    sendError(res, 404, 'not_found', `Route /api/intent${subPath} not found`);
  } catch (err) {
    sendError(res, 500, 'intent_route_error', err instanceof Error ? err.message : 'Unknown error');
  }
}

export function disposeIntentModels(): void {
  // IntentPageModel holds no persistent resources; just clear the cache.
  models.clear();
}
