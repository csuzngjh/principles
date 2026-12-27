/**
 * Model-boundary source-authorization assertion — PRI-1283 R2.
 *
 * The LAST check between context assembly and the model call (SPEC
 * PD-FEEDBACK-RESILIENCE-001 TECH §2.2 ruling 5: "装配与模型调用之间撤回 →
 * 撤回的输入不得进入模型上下文"). Shared by the split diagnostician stage
 * runners so every model invocation passes the identical judgment.
 *
 * Semantics (fail-closed):
 *   1. any evidence sourceRef governed by a now-unauthorized host → block;
 *   2. a governed diagnosis-target host (codex/workbuddy) whose consent is no
 *      longer granted, combined with a NON-EMPTY conversation window → block.
 *      Rationale: the window may carry that host's governance-observation
 *      rows (the promoted window IS the codex diagnosis window); once
 *      assembled, rows can no longer be re-attributed per entry, so the
 *      conservative refusal is the only honest outcome.
 *
 * A blocked invocation throws PDRuntimeError('input_invalid', …) with a
 * structured reason — the run fails visibly; it never quietly proceeds with
 * revoked material, and never silently re-filters an already-assembled payload
 * (that would hide the race instead of honoring the revocation).
 */

import type { DiagnosticianContextPayload } from '../context-payload.js';
import { PDRuntimeError } from '../error-categories.js';
import {
  findUnauthorizedSourceRef,
  type SourceMaterialAuthorizationPort,
  type SourceMaterialHostKind,
} from '../source-material-authorization.js';

/**
 * Host attributions whose conversation material is governed by the consent
 * ledger. PRI-1319: openclaw joins codex/workbuddy — once the diagnosis
 * window can carry the plugin's own user_turns/assistant_turns text (audit
 * B-2 fix), a revoked openclaw consent must block the model input the same
 * way, for the same re-attribution reason.
 */
const GOVERNED_TARGET_HOSTS: readonly SourceMaterialHostKind[] = ['codex', 'workbuddy', 'openclaw'];

export function assertPayloadSourceAuthorization(
  payload: DiagnosticianContextPayload,
  port: SourceMaterialAuthorizationPort,
  taskId: string,
): void {
  // 1. Evidence refs — always precisely attributable via sourceRef.
  const evidenceRefs = (payload.diagnosisTarget?.evidence ?? []).map((entry) => entry.sourceRef);
  const unauthorizedRef = findUnauthorizedSourceRef(evidenceRefs, port);
  if (unauthorizedRef !== null) {
    throw new PDRuntimeError(
      'input_invalid',
      `source_authorization_revoked: evidence sourceRef '${unauthorizedRef.sourceRef}' (host=${unauthorizedRef.hostKind ?? 'unknown'}, reason=${unauthorizedRef.reason}) is no longer authorized; the model input for task ${taskId} is blocked (PRI-1283 R2). Revoke sweep / re-diagnosis applies after cleanup.`,
    );
  }

  // 2. Conversation window of a governed host whose consent was withdrawn.
  // Empty-text diagnostician run stubs (`text: undefined` from
  // SqliteHistoryQuery.mapRunToEntries on the parent diagnosis task's own run)
  // on an unbound task (`sessionIdHint` absent) carry zero host conversation
  // material and must not trigger a false-positive block. Any window carrying
  // readable text, or any bound-session window, still fails closed.
  const hostKind = payload.diagnosisTarget?.hostKind;
  if (payload.decisionChainEvidence !== undefined
    && (hostKind === undefined || !GOVERNED_TARGET_HOSTS.some(host => host === hostKind))) {
    throw new PDRuntimeError('input_invalid', 'source_authorization_revoked: decision evidence has no verified source host');
  }
  const window = payload.conversationWindow ?? [];
  const windowHasReadableText = window.some(
    (entry) => typeof entry.text === 'string' && entry.text.trim().length > 0,
  );
  const hasBoundSession = typeof payload.diagnosisTarget?.sessionIdHint === 'string'
    && payload.diagnosisTarget.sessionIdHint.trim().length > 0;
  if (
    typeof hostKind === 'string'
    && (GOVERNED_TARGET_HOSTS as readonly string[]).includes(hostKind)
    && (payload.decisionChainEvidence !== undefined || payload.diagnosisTarget?.requiresTargetAuthorization === true || windowHasReadableText || (window.length > 0 && hasBoundSession))
  ) {
    const decision = port.isHostSourceMaterialAuthorized(hostKind);
    if (!decision.authorized) {
      throw new PDRuntimeError(
        'input_invalid',
        `source_authorization_revoked: conversation window for task ${taskId} may contain ${hostKind} governance material whose consent is no longer granted (reason=${decision.reason}); the model input is blocked (PRI-1283 R2).`,
      );
    }
  }
}

/**
 * PRI-1283 R2 — model-boundary check for the downstream split stages
 * (distiller / router). Their model input embeds the root-cause ARTIFACT,
 * whose evidence[] entries quote source material; a revocation landing after
 * Stage A completed must block Stages B/C the same way (the notes are
 * excerpts of the revoked source, and the refs attribute them precisely).
 */
export function assertArtifactEvidenceAuthorized(input: {
  readonly stage: string;
  readonly taskId: string;
  readonly evidenceSourceRefs: readonly string[];
  readonly port: SourceMaterialAuthorizationPort;
}): void {
  const unauthorized = findUnauthorizedSourceRef(input.evidenceSourceRefs, input.port);
  if (unauthorized !== null) {
    throw new PDRuntimeError(
      'input_invalid',
      `source_authorization_revoked: root-cause artifact evidence sourceRef '${unauthorized.sourceRef}' (host=${unauthorized.hostKind ?? 'unknown'}, reason=${unauthorized.reason}) is no longer authorized; the ${input.stage} model input for task ${input.taskId} is blocked (PRI-1283 R2).`,
    );
  }
}

function appendUniqueRef(target: string[], seen: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed === '' || seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push(trimmed);
}

/**
 * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3 (Exp-2): extract all
 * evidence sourceRefs embedded in untrusted upstream diagnosis / dreamer /
 * formation payloads so Dreamer, Philosopher, and Scribe invoke the exact same
 * `assertArtifactEvidenceAuthorized` gate before calling any LLM (rc-1/rc-2).
 */
export function collectArtifactEvidenceSourceRefs(input: {
  readonly diagnosisContent?: unknown;
  readonly dreamerContent?: unknown;
  readonly extraRefs?: readonly string[];
}): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();

  if (input.diagnosisContent !== null && typeof input.diagnosisContent === 'object' && !Array.isArray(input.diagnosisContent)) {
    if (Object.hasOwn(input.diagnosisContent, 'evidence')) {
      const evidence: unknown = Reflect.get(input.diagnosisContent, 'evidence');
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && Object.hasOwn(entry, 'sourceRef')) {
            appendUniqueRef(refs, seen, Reflect.get(entry, 'sourceRef'));
          }
        }
      }
    }
    if (Object.hasOwn(input.diagnosisContent, 'trustedContextReceipt')) {
      const receipt: unknown = Reflect.get(input.diagnosisContent, 'trustedContextReceipt');
      if (receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt) && Object.hasOwn(receipt, 'evidenceRefs')) {
        const receiptRefs: unknown = Reflect.get(receipt, 'evidenceRefs');
        if (Array.isArray(receiptRefs)) {
          for (const ref of receiptRefs) appendUniqueRef(refs, seen, ref);
        }
      }
    }
  }

  if (input.dreamerContent !== null && typeof input.dreamerContent === 'object' && !Array.isArray(input.dreamerContent)) {
    if (Object.hasOwn(input.dreamerContent, 'contextRefs')) {
      const contextRefs: unknown = Reflect.get(input.dreamerContent, 'contextRefs');
      if (Array.isArray(contextRefs)) {
        for (const ref of contextRefs) appendUniqueRef(refs, seen, ref);
      }
    }
  }

  for (const ref of input.extraRefs ?? []) {
    appendUniqueRef(refs, seen, ref);
  }

  return refs;
}
