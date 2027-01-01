/**
 * Unified Evidence Disposition & Candidate Reuse Operation Routes
 * (SPEC-PD-EVIDENCE-RECOVERY-001 FR-07 / FR-08 / Round 2 #8):
 *
 *   GET  /api/governance/evidence-disposition
 *   GET  /api/governance/evidence-disposition/reuse-queue
 *   POST /api/governance/evidence-disposition/reuse-queue/:candidateId/decide
 *
 * All read views derive from the single shared `projectWorkspaceEvidenceDisposition`
 * authority. Mutations reuse the existing core three-phase Owner decision
 * lifecycle (`buildOwnerDecisionIntent` → `recordOwnerDecision` →
 * `CandidateIntakeService.intake` → `completeOwnerDecision`) with server-side
 * Owner identity resolution.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as path from 'node:path';
import {
  appliedOwnerDecision,
  buildOwnerDecisionIntent,
  buildReuseProposal,
  buildReuseShortlist,
  CandidateIntakeError,
  CandidateIntakeService,
  createRuntimeStateHandle,
  extractIntakeRecommendation,
  pendingOwnerDecision,
  PrincipleTreeLedgerAdapter,
} from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { projectWorkspaceEvidenceDisposition } from '@principles/host-runtime';
import {
  sendSuccess,
  sendError,
  sendMethodNotAllowed,
  sendBadRequest,
  errorMessage,
} from '../utils/response.js';
import { readBody } from '../utils/request.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

export interface EvidenceDispositionRouteContext {
  readonly workspaceDir: string;
  readonly subPath?: string;
  readonly ownerIdentity?: { readonly ownerId: string; readonly credentialId: string } | null;
}

export interface CandidateReuseMatchView {
  readonly principleId: string;
  readonly text: string;
  readonly status: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface CandidateReuseQueueItem {
  readonly candidateId: string;
  readonly title: string;
  readonly description: string;
  readonly createdAt: string;
  readonly deferredAt: string | null;
  readonly recommendedAction: 'reuse' | 'create' | 'unavailable';
  readonly recommendationRationale: string;
  readonly matches: readonly CandidateReuseMatchView[];
  readonly impacts: {
    readonly reuse: string;
    readonly create: string;
    readonly defer: string;
  };
}

const MAX_REUSE_QUEUE_ITEMS = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDeferredAt(admissionJson: string | null): string | null {
  if (!admissionJson) return null;
  try {
    const parsed: unknown = JSON.parse(admissionJson);
    if (!isRecord(parsed)) return null;
    const { processing } = parsed;
    if (!isRecord(processing)) return null;
    return typeof processing.deferredAt === 'string' && processing.deferredAt.length > 0
      ? processing.deferredAt
      : null;
  } catch {
    return null;
  }
}

async function handleReuseQueueList(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
): Promise<void> {
  const urlObj = new URL(req.url ?? '/', 'http://localhost');
  const rawOffset = Number(urlObj.searchParams.get('offset') ?? '0');
  const rawLimit = Number(urlObj.searchParams.get('limit') ?? String(MAX_REUSE_QUEUE_ITEMS));
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : MAX_REUSE_QUEUE_ITEMS;

  const report = projectWorkspaceEvidenceDisposition({
    workspaceDir,
    includeRecoveryPreview: false,
    busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
  });
  const deferred = urlObj.searchParams.get('deferred') === '1';
  const target = urlObj.searchParams.get('target');
  const activeTotal = report.items.filter(item => item.reasonCode === 'reuse_pending_owner').length;
  const deferredTotal = report.items.filter(item => item.reasonCode === 'reuse_deferred').length;
  const allReuseSubjects = report.items
    .filter(item => item.reasonCode === (deferred ? 'reuse_deferred' : 'reuse_pending_owner'))
    .map((item) => item.subject.startsWith('candidate/') ? item.subject.slice('candidate/'.length) : '')
    .filter((id) => id.length > 0);
  // Keep the same ordering across subsequent pages of a notification link.
  const index = target ? allReuseSubjects.indexOf(target) : -1;
  if (index > 0 && target) {
    allReuseSubjects.splice(index, 1);
    allReuseSubjects.unshift(target);
  }
  const total = allReuseSubjects.length;
  const reuseSubjects = allReuseSubjects.slice(offset, offset + limit);
  const hasMore = offset + reuseSubjects.length < total;

  if (reuseSubjects.length === 0) {
    sendSuccess(res, {
      checkedAt: report.checkedAt,
      items: [],
      total, activeTotal, deferredTotal,
      offset,
      limit,
      hasMore,
      unavailable: report.unavailable,
      summary: report.summary,
    });
    return;
  }

  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const stateDir = path.join(workspaceDir, '.state');
    const ledger = loadLedger(stateDir);
    const db = handle.stateManager.connection.getDb();
    const items: CandidateReuseQueueItem[] = [];

    for (const candidateId of reuseSubjects) {
      const candidate = await handle.stateManager.getCandidate(candidateId);
      if (!candidate || candidate.status !== 'pending') continue;
      const rawRow = db
        .prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?')
        .get(candidateId) as { admission_json: string | null } | undefined;
      const deferredAt = readDeferredAt(rawRow?.admission_json ?? null);

      const matches: CandidateReuseMatchView[] = [];
      let recommendedAction: 'reuse' | 'create' | 'unavailable' = 'create';
      let recommendationRationale = '暂无高匹配已有原则，建议新建为独立原则以便后续独立评估与生效。';

      try {
        const artifact = await handle.stateManager.getArtifact(candidate.artifactId);
        const extracted = artifact ? extractIntakeRecommendation(candidate, artifact) : null;
        const recText = extracted?.ok && extracted.recommendation.text
          ? extracted.recommendation.text
          : candidate.description || candidate.title;
        const recTrigger = extracted?.ok ? (extracted.recommendation.triggerPattern ?? '') : '';
        const recAction = extracted?.ok ? (extracted.recommendation.action ?? '') : '';
        const shortlist = buildReuseShortlist(
          { text: recText, triggerPattern: recTrigger, action: recAction },
          stateDir,
          { recommendationKind: candidate.rawRecommendationKind },
        );
        const proposal = buildReuseProposal(candidateId, shortlist);
        for (const entry of proposal.candidates) {
          const principle = ledger.tree.principles[entry.principleId];
          matches.push({
            principleId: entry.principleId,
            text: principle?.text ?? entry.principleId,
            status: principle?.status ?? 'active',
            score: entry.score,
            reasons: [...entry.reasons],
          });
        }
        const [top] = matches;
        if (top) {
          recommendedAction = 'reuse';
          recommendationRationale = top.reasons.length > 0
            ? `与已有原则高度相关（匹配度 ${Math.round(top.score * 100)}%）：${top.reasons.slice(0, 2).join('；')}。建议直接复用以避免重复原则。`
            : `系统检测到与已有原则存在重合（匹配度 ${Math.round(top.score * 100)}%），建议复用以持续强化同一原则。`;
        }
      } catch {
        matches.length = 0;
        recommendedAction = 'unavailable';
        recommendationRationale = '暂时无法比较已有原则，已保留这条建议，稍后会自动重试。';
      }

      items.push({
        candidateId,
        title: candidate.title,
        description: candidate.description,
        createdAt: candidate.createdAt,
        deferredAt,
        recommendedAction,
        recommendationRationale,
        matches,
        impacts: {
          reuse: '将本次经验合并到所选已有原则，不新增条目，累积已有原则的行为证据。',
          create: '创建为一条独立的新原则，进入后续审阅与生效流程，不影响现有原则。',
          defer: '暂时搁置本次决定，保留候选记录不创建也不合并，可稍后随时回来处理。',
        },
      });
    }

    sendSuccess(res, {
      checkedAt: report.checkedAt,
      items,
      total, activeTotal, deferredTotal,
      offset,
      limit,
      hasMore,
      unavailable: report.unavailable,
      summary: report.summary,
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function handleReuseQueueDecide(
  req: IncomingMessage,
  res: ServerResponse,
  target: { ctx: EvidenceDispositionRouteContext; candidateId: string },
): Promise<void> {
  const { ctx, candidateId } = target;
  if (req.method !== 'POST') {
    sendMethodNotAllowed(res);
    return;
  }
  const rawBody = await readBody(req);
  let parsed: unknown;
  try {
    parsed = rawBody.trim().length > 0 ? JSON.parse(rawBody) : {};
  } catch {
    sendBadRequest(res, 'Request body must be valid JSON.');
    return;
  }
  if (!isRecord(parsed)) {
    sendBadRequest(res, 'Request body must be a JSON object.');
    return;
  }
  const { action } = parsed;
  if (action !== 'reuse' && action !== 'create' && action !== 'defer') {
    sendBadRequest(res, 'action must be one of: reuse, create, defer.');
    return;
  }
  const selectedPrincipleId = typeof parsed.selectedPrincipleId === 'string' && parsed.selectedPrincipleId.trim().length > 0
    ? parsed.selectedPrincipleId.trim()
    : undefined;
  const reason = typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
    ? parsed.reason.trim().slice(0, 400)
    : action === 'reuse'
      ? 'Owner chose to reuse existing principle via Console.'
      : action === 'create'
        ? 'Owner chose to create new principle via Console.'
        : 'Owner deferred decision via Console.';

  if (action === 'reuse' && !selectedPrincipleId) {
    sendBadRequest(res, 'selectedPrincipleId is required when action is reuse.');
    return;
  }

  const handle = await createRuntimeStateHandle({ workspaceDir: ctx.workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    const candidate = await handle.stateManager.getCandidate(candidateId);
    if (!candidate) {
      sendError(res, 404, 'candidate_not_found', 'Candidate not found.');
      return;
    }

    if (action === 'defer') {
      if (candidate.status !== 'pending') {
        sendError(res, 409, 'candidate_not_pending', 'Only pending candidates can be deferred.');
        return;
      }
      const db = handle.stateManager.connection.getDb();
      const row = db
        .prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?')
        .get(candidateId) as { admission_json: string | null } | undefined;
      if (!row?.admission_json) {
        sendError(res, 409, 'admission_missing', 'Candidate has no admission document to defer.');
        return;
      }
      let doc: unknown;
      try { doc = JSON.parse(row.admission_json); } catch {
        sendError(res, 409, 'admission_corrupt', 'Candidate admission document is unreadable.');
        return;
      }
      if (!isRecord(doc) || !isRecord(doc.processing)) {
        sendError(res, 409, 'admission_corrupt', 'Candidate admission processing state is missing.');
        return;
      }
      if (doc.processing.state !== 'awaiting_owner' || doc.processing.blockedReason !== 'reuse_pending_owner') {
        sendError(res, 409, 'candidate_not_awaiting_reuse', '该建议已不需要复用决定。');
        return;
      }
      const nowIso = new Date().toISOString();
      const nextDoc = {
        ...doc,
        processing: {
          ...doc.processing,
          deferredAt: nowIso,
          deferredReason: reason,
        },
      };
      const updated = db
        .prepare("UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ? AND status = 'pending' AND admission_json = ?")
        .run(JSON.stringify(nextDoc), candidateId, row.admission_json);
      if (updated.changes !== 1) {
        sendError(res, 409, 'concurrent_modification', 'Candidate state changed concurrently; refresh and retry.');
        return;
      }
      sendSuccess(res, {
        status: 'deferred',
        candidateId,
        deferredAt: nowIso,
        nextAction: '已暂缓处理，原候选记录保持不变。',
      });
      return;
    }

    const { ownerIdentity } = ctx;
    if (!ownerIdentity) {
      sendError(res, 409, 'owner_identity_missing', 'Owner identity must be configured before confirming reuse or create decisions.', {
        nextAction: 'Open Console Settings to register your local Owner identity, then retry.',
      });
      return;
    }

    const stateDir = path.join(ctx.workspaceDir, '.state');
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
    const runDecisionSection = async (): Promise<void> => {
      const admissionDoc = await handle.stateManager.getAdmissionDocument(candidateId);
      if (!admissionDoc.ok) {
        sendError(res, 409, 'admission_corrupt', `Candidate admission document is unreadable: ${admissionDoc.reason}`);
        return;
      }

      // #32: Idempotent retry for already-applied matching Owner decision
      // (e.g., lost HTTP response after commit). Conflicting decisions still return 409.
      const applied = appliedOwnerDecision(admissionDoc.document);
      if (applied !== null) {
        const sameAction = applied.decision === action
          && (action !== 'reuse' || applied.selectedPrincipleId === selectedPrincipleId);
        if (sameAction) {
          sendSuccess(res, {
            status: action === 'reuse' ? 'reused' : 'created',
            idempotent: true,
            candidateId,
            decisionId: applied.decisionId,
            ...(applied.resultingPrincipleId ? { principleId: applied.resultingPrincipleId } : {}),
            nextAction: action === 'reuse'
              ? '已合并到所选原则，后续将持续累积该原则的行为证据。'
              : '已创建为新原则，系统将继续推进后续审阅与生效流程。',
          });
          return;
        }
        sendError(res, 409, 'owner_decision_conflict', `A different Owner decision (${applied.decision}) was already applied for this candidate.`);
        return;
      }

      // #16: Protect an already-executed pending Owner decision before superseding.
      const pending = pendingOwnerDecision(admissionDoc.document);
      if (pending !== null && (pending.decision !== action || pending.selectedPrincipleId !== selectedPrincipleId)) {
        const alreadyExecuted = pending.decision === 'reuse'
          ? ledgerAdapter.findReuseResolutionForCandidate(candidateId) !== null
          : ledgerAdapter.existsForCandidate(candidateId) !== null;
        if (alreadyExecuted) {
          sendError(
            res,
            409,
            'pending_decision_already_executed',
            `A pending ${pending.decision} decision (${pending.decisionId}) already wrote to the ledger; retry the same ${pending.decision} action to finalize it.`,
          );
          return;
        }
      }

      const intent = buildOwnerDecisionIntent({
        candidateId,
        decision: action,
        ...(action === 'reuse' ? { selectedPrincipleId } : {}),
        ownerId: ownerIdentity.ownerId,
        identitySource: 'console_owner_session',
        reason,
      });
      const recorded = await handle.stateManager.recordOwnerDecision(candidateId, intent);
      if (recorded.status === 'refused') {
        sendError(res, 409, 'owner_decision_refused', `Owner decision could not be recorded: ${recorded.reason}`);
        return;
      }

      // Caller already holds ledgerAdapter.withCandidateCoordination(candidateId, ...);
      // pass a re-entrant view for this candidateId so service.intake() does not
      // deadlock attempting to re-acquire the same non-reentrant file lock.
      const reentrantLedgerAdapter: PrincipleTreeLedgerAdapter = new Proxy(ledgerAdapter, {
        get(adapterTarget, prop) {
          if (prop === 'withCandidateCoordination') {
            return async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
              if (id === candidateId) return fn();
              return adapterTarget.withCandidateCoordination(id, fn);
            };
          }
          const value: unknown = Reflect.get(adapterTarget, prop, adapterTarget);
          return typeof value === 'function' ? Function.prototype.bind.call(value, adapterTarget) : value;
        },
      });
      const service = new CandidateIntakeService({
        stateManager: handle.stateManager,
        ledgerAdapter: reentrantLedgerAdapter,
        reuseStateDir: stateDir,
      });
      // #17: Resolve verified Pain ID along the parent diagnosis chain; never
      // treat a diag_router/child task's inputRef (parent task ID) as a Pain ID.
      let painIdHint: string | undefined;
      const readSourcePainId = (diagJson: string | null | undefined): string | undefined => {
        if (typeof diagJson !== 'string' || diagJson.trim().length === 0) return undefined;
        try {
          const diag: unknown = JSON.parse(diagJson);
          if (isRecord(diag) && typeof diag.sourcePainId === 'string' && diag.sourcePainId.trim().length > 0) {
            return diag.sourcePainId.trim();
          }
        } catch {
          return undefined;
        }
        return undefined;
      };
      const sourceTask = await handle.stateManager.getTask(candidate.taskId);
      if (sourceTask) {
        if (sourceTask.taskKind === 'diag_router' || sourceTask.taskKind === 'diag_distiller' || sourceTask.taskKind === 'diag_rootcause') {
          painIdHint = readSourcePainId(sourceTask.diagnosticJson);
          if (!painIdHint && typeof sourceTask.inputRef === 'string' && sourceTask.inputRef.trim().length > 0) {
            const parentTask = await handle.stateManager.getTask(sourceTask.inputRef.trim());
            if (parentTask && parentTask.taskKind === 'diagnostician') {
              painIdHint = readSourcePainId(parentTask.diagnosticJson)
                ?? (typeof parentTask.inputRef === 'string' && parentTask.inputRef.trim().length > 0 ? parentTask.inputRef.trim() : undefined);
            }
          }
        } else if (sourceTask.taskKind === 'diagnostician') {
          painIdHint = readSourcePainId(sourceTask.diagnosticJson)
            ?? (typeof sourceTask.inputRef === 'string' && sourceTask.inputRef.trim().length > 0 ? sourceTask.inputRef.trim() : undefined);
        } else {
          painIdHint = readSourcePainId(sourceTask.diagnosticJson);
        }
      }
      let intakeResult;
      try {
        intakeResult = await service.intake(candidateId, {
          ownerDecision: { decisionId: recorded.decision.decisionId },
          ...(painIdHint ? { painIdHint } : {}),
        });
      } catch (err: unknown) {
        if (err instanceof CandidateIntakeError) {
          sendError(res, 409, 'candidate_intake_refused', err.message);
          return;
        }
        throw err;
      }

      const resultingPrincipleId =
        intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_selected'
          ? (intakeResult.selectedPrincipleId ?? selectedPrincipleId)
          : intakeResult.outcome === 'ledger_entry'
            ? intakeResult.entry.id
            : undefined;

      if (!resultingPrincipleId) {
        sendError(res, 409, 'candidate_intake_incomplete', `Candidate intake returned ${intakeResult.outcome}; decision remains pending for retry.`);
        return;
      }

      const completed = await handle.stateManager.completeOwnerDecision(
        candidateId,
        recorded.decision.decisionId,
        {
          resultingPrincipleId,
          queueCreateTail: action === 'create',
        },
      );
      if (completed.status === 'refused') {
        sendError(res, 409, 'owner_decision_completion_refused', completed.reason);
        return;
      }
      if (action === 'reuse' || action === 'create') {
        handle.stateManager.connection
          .getDb()
          .prepare("UPDATE principle_candidates SET status = 'consumed', consumed_at = COALESCE(consumed_at, ?) WHERE candidate_id = ? AND status = 'pending'")
          .run(new Date().toISOString(), candidateId);
      }

      sendSuccess(res, {
        status: action === 'reuse' ? 'reused' : 'created',
        candidateId,
        decisionId: recorded.decision.decisionId,
        principleId: resultingPrincipleId,
        nextAction: action === 'reuse'
          ? '已合并到所选原则，后续将持续累积该原则的行为证据。'
          : '已创建为新原则，系统将继续推进后续审阅与生效流程。',
      });
    };

    if (typeof ledgerAdapter.withCandidateCoordination === 'function') {
      await ledgerAdapter.withCandidateCoordination(candidateId, runDecisionSection);
    } else {
      await runDecisionSection();
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function handleEvidenceDispositionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: EvidenceDispositionRouteContext,
): Promise<void> {
  try {
    const subPath = ctx.subPath ?? '';
    if (subPath === '/reuse-queue') {
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res);
        return;
      }
      await handleReuseQueueList(req, res, ctx.workspaceDir);
      return;
    }
    const decideMatch = /^\/reuse-queue\/([^/]+)\/decide$/.exec(subPath);
    if (decideMatch) {
      let candidateId: string;
      try {
        candidateId = decodeURIComponent(decideMatch[1] ?? '');
      } catch {
        sendBadRequest(res, 'Invalid candidate ID encoding.');
        return;
      }
      if (!candidateId) {
        sendBadRequest(res, 'Candidate ID is required.');
        return;
      }
      await handleReuseQueueDecide(req, res, { ctx, candidateId });
      return;
    }
    if (subPath !== '') {
      sendError(res, 404, 'not_found', 'Evidence disposition route not found.');
      return;
    }
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    const urlStr = req.url ?? '/';
    const qIdx = urlStr.indexOf('?');
    const params = qIdx >= 0 ? new URLSearchParams(urlStr.slice(qIdx + 1)) : new URLSearchParams();
    const includeRecoveryPreview = params.get('includeRecoveryPreview') === 'true';
    const surface = params.get('surface');
    const report = projectWorkspaceEvidenceDisposition({
      workspaceDir: ctx.workspaceDir,
      includeRecoveryPreview,
      busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
    });
    if (surface === 'companion') {
      sendSuccess(res, {
        checkedAt: report.checkedAt,
        summary: report.summary,
        attention: report.companionAttention,
        unavailable: report.unavailable,
      });
      return;
    }
    sendSuccess(res, report);
  } catch (err) {
    sendError(res, 500, 'evidence_disposition_error', errorMessage(err), {
      nextAction: 'Inspect .pd/state.db readability and retry.',
    });
  }
}
