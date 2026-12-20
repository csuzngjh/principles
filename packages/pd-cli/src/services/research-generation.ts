import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getPiAiFetchForApi } from '@principles/core/runtime';
import { createRequestBudget } from '@principles/core/runtime/request-budget';
import { createResearchSendGateFetch } from '@principles/core/runtime/research-send-gate';

function refuse(reason: string): never {
  throw new Error('RESEARCH_GENERATION_REFUSED: ' + reason + ' [nextAction: stop and reconcile the approved batch]');
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function parse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return refuse('invalid JSON'); }
}

// This context restricts the transport of an already admitted child. It is
// never a source of credentials or a substitute for batch qualification.
export function researchGenerationFetch({workspace, provider, modelId, key, baseUrl}: {
  workspace: string; provider?: string; modelId?: string; key?: string; baseUrl?: string;
}) {
  const raw = process.env.PD_LAB_GENERATION;
  if (raw === undefined) return undefined;
  const ctx = parse(raw);
  if (!object(ctx) || !object(ctx.proof) || ctx.workspace !== workspace || !text(ctx.stepId)) refuse('child identity');
  const { proof, stepId } = ctx;
  const { model, budget, d2Ref, window, endpoint, decisionRefs, revocationRegistry, batchId } = proof;
  if (proof.version !== 'pd-lab-core10-execution-proof.v1' || !text(batchId) ||
      !object(model) || !text(provider) || !text(modelId) || model.provider !== provider || model.modelId !== modelId ||
      !text(model.version) || !text(key) || !Array.isArray(proof.modelEnvNames) || !proof.modelEnvNames.includes(key) ||
      !object(budget) || !text(budget.ledgerPath) || !isAbsolute(budget.ledgerPath) || !positive(budget.requestCap) ||
      !object(d2Ref) || !text(d2Ref.file) || !isAbsolute(d2Ref.file) || !text(d2Ref.sha256) ||
      !object(window) || !text(window.effectiveAt) || !text(window.expiresAt) ||
      !text(revocationRegistry) || !isAbsolute(revocationRegistry) ||
      !Array.isArray(decisionRefs) || !decisionRefs.every(text) ||
      !text(endpoint) || !baseUrl?.startsWith('https://') || endpoint !== baseUrl.replace(/\/$/, '') + '/chat/completions') {
    refuse('unbound model, credential, ledger or endpoint');
  }
  const {file} = d2Ref;
  const digest = d2Ref.sha256;
  function decisionBytes() {
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return refuse('decision file unreadable');
    }
    if (createHash('sha256').update(bytes).digest('hex') !== digest) refuse('decision drift');
    return bytes;
  }
  const doc = parse(decisionBytes().toString('utf8'));
  if (!object(doc) || doc.kind !== 'owner-decision' || doc.scope !== 'd2' || doc.approved !== true ||
      doc.withdrawn !== false || doc.role !== 'generation' || !text(doc.purpose) || doc.batchId !== batchId ||
      !text(doc.decisionId) || !decisionRefs.includes(doc.decisionId) || doc.endpoint !== endpoint ||
      !object(doc.parameters) || !isDeepStrictEqual(doc.parameters.model,model) ||
      doc.ledgerPath !== budget.ledgerPath || doc.parameters.callBudget !== budget.requestCap ||
      !positive(doc.maxRequestMicros) || !positive(doc.costCapMicros) ||
      !object(doc.roleCaps) || !positive(doc.roleCaps.generation) ||
      !text(doc.decidedAt) || !text(doc.expiresAt) ||
      !(Date.parse(doc.decidedAt) <= Date.parse(window.effectiveAt) && Date.parse(window.expiresAt) <= Date.parse(doc.expiresAt))) {
    refuse('generation decision mismatch');
  }
  // Attach only. A missing ledger must never create a fresh allowance.
  const ledger = createRequestBudget({ledgerPath:budget.ledgerPath,owner:batchId});
  const initial = ledger.snapshot();
  if (!text(doc.ledgerCreatedAt) || initial.createdAt !== doc.ledgerCreatedAt || initial.requestCap !== budget.requestCap ||
      !isDeepStrictEqual(initial.roleCaps,doc.roleCaps) || initial.costCapMicros !== doc.costCapMicros ||
      !initial.steps?.some(step => step.stepId === stepId)) refuse('ledger identity');
  const bound = createRequestBudget({ledgerPath:budget.ledgerPath,owner:batchId,roleCaps:initial.roleCaps});
  if (bound.snapshot().createdAt !== initial.createdAt) refuse('ledger replaced');
  const gated = createResearchSendGateFetch({
    budget:bound, parentStepId:stepId, revocationRegistryPath:revocationRegistry,
    binding:{role:'generation',batchId,purpose:doc.purpose,model:{provider,modelId,version:model.version},
      decisionRefs, endpoint, window:{effectiveAt:window.effectiveAt,expiresAt:window.expiresAt},costMicrosMax:doc.maxRequestMicros},
    innerFetch:getPiAiFetchForApi('openai-completions'),
  });
  const send: typeof gated = async (url, init) => {
    decisionBytes();
    const body = typeof init?.body === 'string' ? parse(init.body) : null;
    if (!object(body) || body.model !== modelId) refuse('wire model mismatch');
    if (bound.snapshot().claims.some(c => c.attemptId && c.outcome?.status === 'unknown')) refuse('unreconciled attempt');
    return gated(url,init);
  };
  return send;
}
