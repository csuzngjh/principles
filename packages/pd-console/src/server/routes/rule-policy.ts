/**
 * RulePolicy Console routes.
 * GET /api/rule-policy/overview
 * GET /api/rule-policy/activity
 * POST /api/rule-policy/labels/decision
 * POST /api/rule-policy/labels/missed
 * POST /api/rule-policy/challenger/:activationId/approve|reject
 * POST /api/rule-policy/rollback
 * POST /api/rule-policy/strictness
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readPrincipleEffectiveness } from '@principles/core/runtime';
import type { OwnerPromotionActor } from '@principles/core/runtime';
import { RulePolicyConsoleModel } from '../models/RulePolicyConsoleModel.js';
import { sendBadRequest, sendError, sendMethodNotAllowed, sendNotFound, sendSuccess } from '../utils/response.js';

const MAX_BODY_SIZE = 1024 * 32;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length;
      if (totalSize > MAX_BODY_SIZE) { reject(new Error('Request body exceeds maximum allowed size')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function logStructured(level: "warn" | "error", reason: string, nextAction: string): void {
  const line = `[rule-policy] ${JSON.stringify({ reason, nextAction })}`;
  if (level === "warn") console.warn(line); else console.error(line);
}

async function bodyObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const text = await readBody(req);
    const parsed: unknown = text.trim() === '' ? {} : JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    logStructured('warn', 'request_body_invalid', 'Send a JSON object body no larger than 32 KiB.');
    return null;
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function sendMutation(res: ServerResponse, result: Awaited<ReturnType<RulePolicyConsoleModel['approveChallenger']>>): void {
  if (!result.ok) { sendError(res, result.statusCode, result.reason, result.nextAction, { nextAction: result.nextAction, ...(result.details ?? {}) }); return; }
  sendSuccess(res, result);
}

export async function handleRulePolicyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { workspaceDir: string; subPath: string; ownerActor: OwnerPromotionActor | null },
): Promise<void> {
  const method = req.method ?? 'GET';
  const model = new RulePolicyConsoleModel(ctx.workspaceDir, ctx.ownerActor);
  const {subPath} = ctx;

  if (subPath === '/events') {
    if (method !== 'GET') { sendMethodNotAllowed(res); return; }
    const query = new URLSearchParams((req.url ?? '').split('?').slice(1).join('?'));
    const id = query.get('activationId');
    const page = query.get('page') ?? '1';
    if (!id || !/^[a-zA-Z0-9:._-]{1,256}$/.test(id) || !/^[1-9][0-9]{0,4}$/.test(page) || Number(page) > 10000
      || !['0','1'].includes(query.get('unknown') ?? '0')
      || [...query.keys()].some(k => !['activationId','unknown','page'].includes(k) || query.getAll(k).length !== 1)) {
      sendBadRequest(res, 'Choose a single activation, page and verdict filter.'); return;
    }
    try {
      const result = model.getActivationEvents(id, query.get('unknown') === '1', Number(page));
      if (!result) { sendNotFound(res); return; }
      sendSuccess(res, result);
    } catch {
      sendError(res, 500, 'events_unreadable', 'Cannot read this activation.', { nextAction: 'Refresh and check workspace coverage.' });
    }
    return;
  }

  if (subPath === '/follow-up') {
    if (method !== 'GET') { sendMethodNotAllowed(res); return; }
    const query = new URLSearchParams((req.url ?? '').split('?').slice(1).join('?'));
    const id = query.get('principleId');
    const page = query.get('page') ?? '1';
    if (!id || !/^[a-zA-Z0-9:._-]{1,160}$/.test(id) || !/^[1-9][0-9]{0,4}$/.test(page)
      || [...query.keys()].some(k => !['principleId','page'].includes(k) || query.getAll(k).length !== 1)) {
      sendBadRequest(res, 'Provide one principleId and an optional positive page number.');
      return;
    }
    try {
      const report = await readPrincipleEffectiveness(ctx.workspaceDir, id);
      if (report.status === 'principle_not_found') { sendNotFound(res); return; }
      const { items, ...summary } = report.followUp;
      const offset = (Number(page) - 1) * 20;
      sendSuccess(res, { principleId: id, ...summary, items: items.slice(offset, offset + 20), total: items.length });
    } catch {
      const nextAction = 'Check the selected workspace and its read permissions.';
      sendError(res, 500, 'follow_up_unreadable', nextAction, { nextAction });
    }
    return;
  }

  if (subPath === '/overview' || subPath === '' || subPath === '/') {
    if (method !== 'GET') { sendMethodNotAllowed(res); return; }
    try { sendSuccess(res, model.getOverview()); }
    catch {
      const nextAction = 'Refresh the page; if this persists, inspect state.db integrity.';
      logStructured('error', 'rule_policy_overview_failed', nextAction);
      sendError(res, 500, 'rule_policy_overview_failed', nextAction, { nextAction });
    }
    return;
  }

  if (subPath === '/labels/decision') {
    if (method !== 'POST') { sendMethodNotAllowed(res); return; }
    const body = await bodyObject(req);
    if (body === null) { sendBadRequest(res, 'Body must be a JSON object'); return; }
    const decisionId = nonEmpty(body.decisionId);
    const label = nonEmpty(body.label);
    const note = typeof body.note === 'string' ? body.note : undefined;
    if (decisionId === null || label === null) { sendBadRequest(res, 'decisionId and label are required'); return; }
    if (res.writableEnded || res.destroyed) return;
    sendMutation(res, model.labelDecision({ decisionId, label, ...(note === undefined ? {} : { note }) }));
    return;
  }

  if (subPath === '/labels/missed') {
    if (method !== 'POST') { sendMethodNotAllowed(res); return; }
    const body = await bodyObject(req);
    if (body === null) { sendBadRequest(res, 'Body must be a JSON object'); return; }
    const sessionId = nonEmpty(body.sessionId);
    const artifactId = nonEmpty(body.artifactId);
    const toolCallId = typeof body.toolCallId === 'number' && Number.isSafeInteger(body.toolCallId) ? body.toolCallId : null;
    const note = typeof body.note === 'string' ? body.note : undefined;
    if (sessionId === null || artifactId === null || toolCallId === null) { sendBadRequest(res, 'sessionId, toolCallId and artifactId are required'); return; }
    if (res.writableEnded || res.destroyed) return;
    sendMutation(res, model.labelMissed({ sessionId, artifactId, toolCallId, ...(note === undefined ? {} : { note }) }));
    return;
  }

  const challengerMatch = /^\/challenger\/([^/]+)\/(approve|reject)$/.exec(subPath);
  if (challengerMatch) {
    if (method !== 'POST') { sendMethodNotAllowed(res); return; }
    const body = await bodyObject(req);
    if (body === null) { sendBadRequest(res, 'Body must be a JSON object'); return; }
    const activationId = decodeURIComponent(challengerMatch[1] ?? '');
    if (res.writableEnded || res.destroyed) return;
    if (challengerMatch[2] === 'approve') {
      const note = nonEmpty(body.note);
      if (note === null || note.length > 500) { sendBadRequest(res, 'note must be 1-500 chars'); return; }
      sendMutation(res, await model.approveChallenger({
        activationId, note, enforcement: body.enforcement,
        ...(typeof body.reasonCode === 'string' ? { reasonCode: body.reasonCode } : {}),
      }));
      return;
    }
    const reason = nonEmpty(body.reason);
    if (reason === null || reason.length > 500) { sendBadRequest(res, 'reason must be 1-500 chars'); return; }
    sendMutation(res, await model.rejectChallenger({
      activationId, reason,
      ...(typeof body.reasonCode === 'string' ? { reasonCode: body.reasonCode } : {}),
    }));
    return;
  }

  if (subPath === '/rollback') {
    if (method !== 'POST') { sendMethodNotAllowed(res); return; }
    const body = await bodyObject(req);
    if (body === null) { sendBadRequest(res, 'Body must be a JSON object'); return; }
    const targetArtifactId = nonEmpty(body.targetArtifactId);
    const currentArtifactId = nonEmpty(body.currentArtifactId);
    const note = nonEmpty(body.note);
    if (targetArtifactId === null || currentArtifactId === null || note === null || note.length > 500) {
      sendBadRequest(res, 'targetArtifactId, currentArtifactId and note (1-500 chars) are required'); return;
    }
    if (res.writableEnded || res.destroyed) return;
    sendMutation(res, await model.rollback({
      targetArtifactId, currentArtifactId, note, enforcement: body.enforcement,
      ...(typeof body.reasonCode === 'string' ? { reasonCode: body.reasonCode } : {}),
    }));
    return;
  }

  if (subPath === '/strictness') {
    if (method !== 'POST') { sendMethodNotAllowed(res); return; }
    const body = await bodyObject(req);
    if (body === null) { sendBadRequest(res, 'Body must be a JSON object'); return; }
    if (res.writableEnded || res.destroyed) return;
    sendMutation(res, model.updateStrictness(body.strictness));
    return;
  }

  if (subPath === '/activity' || subPath === '/attention') {
    if (method !== 'GET') { sendMethodNotAllowed(res); return; }
    try { sendSuccess(res, subPath === '/attention' ? model.getAttention() : model.getActivitySummary()); }
    catch {
      const nextAction = 'Refresh the page; if this persists, inspect state.db integrity.';
      logStructured('error', 'rule_activity_summary_failed', nextAction);
      sendError(res, 500, 'rule_activity_summary_failed', nextAction, { nextAction });
    }
    return;
  }

  sendNotFound(res, `Route /api/rule-policy${subPath} not found`);
}
