import type { IncomingMessage, ServerResponse } from 'node:http';
import { RuntimeStateManager, listEvidenceWaitingTasks, attachOwnerEvidence, resumeOwnerEvidenceTask, storeEmitter } from '@principles/core/runtime';
import { createWorkspaceBehaviorEvidencePort, listWorkspaceBehaviorExamples, readWorkspaceBehaviorExampleDetail } from '@principles/host-runtime';
import { readBody } from '../utils/request.js';
import { sendBadRequest, sendError, sendSuccess, sendMethodNotAllowed } from '../utils/response.js';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** The existing local Owner recovery route owns access. Neither the client nor a URL supplies a Pain ID. */
export async function handleEvidence(req: IncomingMessage, res: ServerResponse, { workspaceDir, taskId }: { workspaceDir: string; taskId: string }) {
  if (req.method !== 'GET' && req.method !== 'POST') return sendMethodNotAllowed(res);
  let body: unknown;
  if (req.method === 'POST') {
    try { body = JSON.parse(await readBody(req)); }
    catch { return sendBadRequest(res, 'Invalid evidence request'); }
    if (!record(body) || !Number.isSafeInteger(body.revision)
      || (body.action !== 'preview' && body.action !== 'attach' && body.action !== 'resume')
      || body.confirm !== (body.action !== 'preview')) return sendBadRequest(res, 'Explicit review action required');
  }
  const manager = new RuntimeStateManager({ workspaceDir, bootstrapIfMissing: false, readonly: req.method === 'GET' || (record(body) && body.action === 'preview') });
  try {
    await manager.initialize();
    const task = (await listEvidenceWaitingTasks(manager)).find(item => item.taskId === taskId);
    if (!task?.painId) return sendError(res, 409, 'evidence_lineage_unavailable');
    const { painId } = task;
    if (!record(body)) {
      const rawToolCallId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('toolCallId');
      if (rawToolCallId !== null) {
        if (!/^[1-9]\d{0,14}$/.test(rawToolCallId)) return sendBadRequest(res, 'Invalid toolCallId');
        const toolCallId = Number.parseInt(rawToolCallId, 10);
        if (!positiveId(toolCallId)) return sendBadRequest(res, 'Invalid toolCallId');
        const choices = listWorkspaceBehaviorExamples(workspaceDir, painId);
        if (!choices.some(item => item.id === toolCallId)) return sendError(res, 409, 'evidence_selection_changed');
        return sendSuccess(res, { detail: readWorkspaceBehaviorExampleDetail(workspaceDir, painId, toolCallId) });
      }
      return sendSuccess(res, { revision: task.evidenceRevision, examples: listWorkspaceBehaviorExamples(workspaceDir, painId) });
    }
    if (body.revision !== task.evidenceRevision) return sendError(res, 409, 'evidence_revision_changed');
    const common = {
      taskId, workspaceDir, assemble: createWorkspaceBehaviorEvidencePort(workspaceDir), eventEmitter: storeEmitter,
      owner: 'pd-console:evidence', decidedBy: 'local_owner_session', expectedRevision: task.evidenceRevision,
    };
    if (body.action === 'resume') {
      const result = await resumeOwnerEvidenceTask(manager, { ...common, mode: 'confirm' });
      if (result.status !== 'resumed') return sendError(res, 409, result.status === 'refused' ? result.reason : result.status);
      return sendSuccess(res, { status: result.status });
    }
    const { negative, positives, outcome, digest } = body;
    if (!positiveId(negative) || !Array.isArray(positives) || positives.length < 1 || positives.length > 3
      || !positives.every(positiveId) || new Set([negative, ...positives]).size !== positives.length + 1
      || typeof outcome !== 'string' || !outcome.trim() || outcome.length > 1000
      || (body.action === 'attach' && (typeof digest !== 'string' || !digest))) return sendBadRequest(res, 'Invalid evidence selection');
    const choices = listWorkspaceBehaviorExamples(workspaceDir, painId);
    if (![negative, ...positives].every(id => choices.some(item => item.id === id))) return sendError(res, 409, 'evidence_selection_changed');
    const result = await attachOwnerEvidence(manager, {
      ...common, mode: body.action === 'preview' ? 'dry_run' : 'confirm',
      ...(typeof digest === 'string' ? { expectedDigest: digest } : {}),
      selection: { sourcePainId: painId, sourceNegativeToolCallId: negative, positiveToolCallIds: positives, ownerDesiredOutcome: outcome.trim() },
    });
    if (result.status === 'dry_run') {
      return sendSuccess(res, {
        status: result.status,
        digest: result.wouldPersist.contentDigest,
        review: {
          negative: readWorkspaceBehaviorExampleDetail(workspaceDir, painId, negative),
          positives: positives.map(id => readWorkspaceBehaviorExampleDetail(workspaceDir, painId, id)),
        },
      });
    }
    if (result.status === 'attached') return sendSuccess(res, { status: result.status, revision: result.revision });
    return sendError(res, 409, result.status === 'refused' ? result.reason : result.status);
  } catch {
    return sendError(res, 409, 'evidence_source_unavailable', 'Check source access, consent and the task lineage before retrying.');
  } finally { await manager.close(); }
}
