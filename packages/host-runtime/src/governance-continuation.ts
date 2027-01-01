/**
 * Governance Diagnostician Continuation — one admitted Pain → exactly one
 * pending Diagnostician task, bounded evidence promotion, and idempotent
 * crash-gap reconciliation across trajectory.db and .pd/state.db.
 *
 * Extracted from governance-signal-admission.ts (PRI-1359).
 */
import path from 'node:path';
import {
  PainToPrincipleService,
  PrincipleTreeLedgerAdapter,
  RuntimeStateManager,
  createDiagnosticianTaskId,
  isOwnerManualCorrectionEvidence,
  MAX_EVIDENCE_VALUE_CHARS,
  evaluatePainIngress,
  parsePainIngressV1Payload,
  deriveProvenanceFromIngressFacts,
  type IngressEvidenceEntry,
  type PainProvenance,
} from '@principles/core/runtime';
import { promoteGovernanceEvidence, type ObservationDatabaseFactory } from './governance-observation-store.js';
import type Database from 'better-sqlite3';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import { isAutomaticPainSubmissionAuthorized } from './auto-pain-authorization.js';
import { createHostIntentDocReader } from './intent-doc-reader.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import {
  isRecord,
  own,
  rowField,
  openAdmissionStore,
  type Degradation,
} from './governance-admission-storage.js';
import {
  buildCorrectionIngressReport,
  buildOwnerCorrectionIngressReport,
  buildAgentAssistedCorrectionIngressReport,
  correctionIngressEvidence,
  type CorrectionIngressFacts,
  type GovernanceTaskSubmissionPayload,
} from './governance-ingress-facts.js';

// ─── Diagnostician continuation (one pain → exactly one pending task) ───────

export function isGovernanceTaskPayload(value: unknown): value is GovernanceTaskSubmissionPayload {
  if (!isRecord(value)) return false;
  const painType = own(value, 'painType');
  if (painType !== 'user_frustration' && painType !== 'tool_failure' && painType !== 'principle_deviation') return false;
  for (const key of ['source', 'reason', 'sessionId'] as const) {
    const candidate = own(value, key);
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
  }
  if (typeof own(value, 'score') !== 'number') return false;
  // The admitting host is part of the frozen payload contract; the Diagnostician
  // attribution must be one of the governed hosts (never free text).
  const hostKind = own(value, 'hostKind');
  if (hostKind !== 'openclaw' && hostKind !== 'codex' && hostKind !== 'workbuddy') return false;
  // CR-02 (merged from main): a validated explicit Owner statement is a
  // first-class input basis — the evidence array may legitimately be empty for
  // such submissions (the statement itself satisfies the empty-input-evidence
  // admission condition).
  const correctionEvidence = own(value, 'correctionEvidence');
  const correctionChannel = isRecord(correctionEvidence) ? own(correctionEvidence, 'channel') : undefined;
  const correctionText = isRecord(correctionEvidence) ? own(correctionEvidence, 'text') : undefined;
  const hasOwnerStatement = isRecord(correctionEvidence)
    && own(correctionEvidence, 'classification') === 'owner_statement'
    && typeof correctionText === 'string' && correctionText.length > 0
    && (
      // Direct Owner channels: the channel itself is the credible record.
      (correctionChannel === 'codex_explicit_prefix' && hostKind === 'codex')
      || (correctionChannel === 'workbuddy_explicit_prefix' && hostKind === 'workbuddy')
      // Agent-assisted: owner_manual ONLY with a bound Owner confirmation
      // record — kind + fingerprint re-verified against the persisted text
      // (PRI-1283 round 3; a bare payload claim is never sufficient).
      || (correctionChannel === 'codex_explicit_agent' && hostKind === 'codex'
        && isOwnerManualCorrectionEvidence(correctionEvidence))
    );
  // Agent-derived covers BOTH the current shape (no classification) and the
  // legacy pre-round-3 shape (`classification:'owner_statement'` written
  // without a bound confirmation). Those rows are Agent-derived under the
  // ruling — still valid payloads for task recovery — while a row that
  // CARRIES an ownerConfirmation the shared judgment cannot verify is a
  // forged-claim shape and stays rejected.
  const isAgentDerivedStatement = isRecord(correctionEvidence)
    && correctionChannel === 'codex_explicit_agent' && hostKind === 'codex'
    && typeof correctionText === 'string' && correctionText.length > 0
    && own(correctionEvidence, 'ownerConfirmation') === undefined
    && !isOwnerManualCorrectionEvidence(correctionEvidence);
  // SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #3: verified OpenClaw Pain Inbox
  // confirmation carries the exact user_turn + referenced assistant_turn anchor
  // (never guessed). Allow it through the task payload validator.
  const isOpenClawAnchoredCorrection = isRecord(correctionEvidence)
    && hostKind === 'openclaw'
    && typeof correctionText === 'string' && correctionText.length > 0
    && (own(correctionEvidence, 'turnIndex') === undefined || Number.isSafeInteger(own(correctionEvidence, 'turnIndex')))
    && (own(correctionEvidence, 'referencesAssistantTurnId') === undefined || Number.isSafeInteger(own(correctionEvidence, 'referencesAssistantTurnId')));
  if (correctionEvidence !== undefined && !hasOwnerStatement && !isAgentDerivedStatement && !isOpenClawAnchoredCorrection) return false;
  const evidence = own(value, 'evidence');
  // An explicit submission — owner-confirmed OR agent-derived (CR-02) — is a
  // first-class input basis, so the evidence array may legitimately be empty
  // (e.g. conversation-ingestion off → no persisted observation to bind).
  if (!Array.isArray(evidence) || (evidence.length === 0 && !hasOwnerStatement && !isAgentDerivedStatement) || evidence.length > 8) return false;
  for (const entry of evidence) {
    if (!isRecord(entry)) return false;
    const sourceRef = own(entry, 'sourceRef');
    const note = own(entry, 'note');
    if (typeof sourceRef !== 'string' || sourceRef.length === 0 || sourceRef.length > 300) return false;
    // The note is produced by sanitizeString, whose own contract bounds the
    // output to MAX_EVIDENCE_VALUE_CHARS plus the truncation marker — so the
    // validator must accept that real output bound, not the pre-sanitizer
    // input bound. (Review round 3 P1-1: sanitize FIRST, then let the
    // sanitizer truncate; a stricter check here would reject valid payloads.)
    const MAX_SANITIZED_NOTE_CHARS = MAX_EVIDENCE_VALUE_CHARS + '___TRUNCATED___'.length;
    if (typeof note !== 'string' || note.length > MAX_SANITIZED_NOTE_CHARS) return false;
  }
  const painIngress = own(value, 'painIngress');
  if (painIngress !== undefined && !parsePainIngressV1Payload(painIngress).ok) return false;
  return true;
}

/**
 * PRI-1283 round 5 (review): the correction evidence a recovery re-persists
 * must carry the SAME classification judgment the validator applied — never
 * the marker's stale label. A legacy pre-round-3 agent-relayed row may still
 * claim `classification:'owner_statement'` without a bound confirmation; the
 * shared ruling treats it as Agent-derived, and the current writer shape
 * carries no classification for agent-derived text. Persisting the stale
 * claim would let Recall re-serve a false `owner_statement` classification.
 */
function recoveryCorrectionEvidence(
  persisted: NonNullable<GovernanceTaskSubmissionPayload['correctionEvidence']>,
  sessionId: string,
): NonNullable<GovernanceTaskSubmissionPayload['correctionEvidence']> {
  const next = { ...persisted, sessionId };
  if (!isOwnerManualCorrectionEvidence(next)) {
    delete (next as { classification?: 'owner_statement' }).classification;
  }
  return next;
}

export interface EnsureGovernanceTaskInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  readonly canonicalPainId: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type EnsureGovernanceTaskResult =
  | {
    ok: true;
    taskId: string;
    created: boolean;
    duplicate: boolean;
    linkRepaired: boolean;
    /** Present when the Owner-manual ingress legitimately degraded (honest empty evidence). */
    ingressWarning?: string;
  }
  | Degradation;

/**
 * The turn id of a canonical WorkBuddy transcript observation, read from the
 * observation row itself. Falls back to the key when no row is found (the
 * caller's lineage check below then fails closed).
 */
function observedWorkbuddyTurnId(db: Database.Database, logicalObservationKey: string): string {
  const turnId = rowField(
    db.prepare("SELECT host_turn_id FROM governance_observations WHERE logical_key = ? AND host_kind = 'workbuddy'").get(logicalObservationKey),
    'host_turn_id',
  );
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : logicalObservationKey;
}

/**
 * Ensure exactly one pending Diagnostician task exists for an admitted
 * canonical pain (SPEC §13). Idempotent across hook retries, reconciliation,
 * and crash restarts: deterministic task id + task-store PK + marker link.
 * Never awaits an LLM — PainToPrincipleService async mode only enqueues.
 *
 * `linkRepaired` is true ONLY when this call actually wrote the marker task
 * link because the task already existed (Case B recovery). A marker that
 * already carried the link reports linkRepaired=false — no fake repair.
 */
export async function ensureGovernanceDiagnosticianTask(input: EnsureGovernanceTaskInput): Promise<EnsureGovernanceTaskResult> {
  const workspaceDir = path.resolve(input.workspaceDir);
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;

  try {
    const marker = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ? AND canonical_pain_id = ?').get(input.logicalObservationKey, input.canonicalPainId);
    const existingTaskId = rowField(marker, 'diagnostician_task_id');
    if (!isRecord(marker)) {
      return { ok: false, reason: 'admission_marker_not_found', nextAction: 'admit the signal before ensuring its Diagnostician continuation' };
    }
    const payloadRaw = rowField(marker, 'task_payload_json');
    // Legacy linked marker: an old admitted row may carry no payload at all.
    // The task already exists, there is no ingress fact to rebuild, and
    // demanding a payload here would starve reconciliation forever. A PRESENT
    // but inconsistent payload still fails closed below.
    if (typeof existingTaskId === 'string' && existingTaskId.length > 0
      && (payloadRaw === null || payloadRaw === undefined)) {
      return { ok: true, taskId: existingTaskId, created: false, duplicate: true, linkRepaired: false };
    }
    let payloadParsed: unknown;
    try {
      payloadParsed = typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) : null;
    } catch {
      payloadParsed = null;
    }
    if (!isGovernanceTaskPayload(payloadParsed)) {
      return { ok: false, reason: 'admission_task_payload_invalid', nextAction: 're-admit the signal or run reconciliation after repairing the workspace state' };
    }

    const hasExistingTaskLink = typeof existingTaskId === 'string' && existingTaskId.length > 0;
    const markerHostKind = payloadParsed.hostKind;
    const { correctionEvidence } = payloadParsed;
    const ownerManual = isOwnerManualCorrectionEvidence(correctionEvidence);
    const agentAssistedExplicit = isRecord(correctionEvidence)
      && correctionEvidence.channel === 'codex_explicit_agent'
      && !ownerManual;
    const sourceAuthorization = markerHostKind === 'codex' || markerHostKind === 'workbuddy'
      ? readSourceMaterialAuthorization({ workspaceDir, hostKind: markerHostKind })
      : undefined;
    // Every blocked authorization state (including a missing ledger) forbids
    // historical observation reads. A missing ledger is not a revocation, so
    // it is handled by the ingress evidence gate below rather than the sweep
    // remediation branch.
    const sourceMaterialReadable = sourceAuthorization === undefined
      || sourceAuthorization.status !== 'blocked';

    // A linked task remains idempotently reportable after revocation, but the
    // marker must not trigger a historical observation read on that path.
    if (hasExistingTaskLink && !sourceMaterialReadable) {
      return { ok: true, taskId: existingTaskId, created: false, duplicate: true, linkRepaired: false };
    }

    // After revocation, repair a crash-after-create task link without reading
    // the historical observation. An agent-assisted explicit statement is
    // still Agent-derived: even a missing ledger cannot authorize re-persisting
    // it into a NEW task. A direct Owner channel remains independently allowed.
    if (!ownerManual && sourceAuthorization?.status === 'blocked'
      && (sourceAuthorization.reason !== 'consent_missing' || agentAssistedExplicit)) {
      const taskId = createDiagnosticianTaskId(input.canonicalPainId);
      const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
      try {
        await stateManager.initialize();
        const existing = await stateManager.getTask(taskId);
        if (existing !== null) {
          db.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = ?, updated_at = ? WHERE logical_observation_key = ?')
            .run(taskId, new Date().toISOString(), input.logicalObservationKey);
          return { ok: true, taskId, created: false, duplicate: true, linkRepaired: true };
        }
      } finally {
        await stateManager.close().catch(() => undefined);
      }
      return {
        ok: false,
        reason: sourceAuthorization.reason === 'consent_missing'
          ? 'pain_ingress_agent_assisted_consent_required'
          : 'source_authorization_revoked',
        nextAction: sourceAuthorization.reason === 'consent_missing'
          ? 'The Codex agent-assisted wording is Agent-derived; record a Codex conversation-ingestion consent grant before creating a diagnostic task, or use the direct Owner explicit prefix for Owner-authored words.'
          : sourceAuthorization.reason === 'consent_unreadable'
            ? 'repair the consent ledger first (<workspace>/.state/conversation-ingestion-consent.json is unreadable); the sweep refuses to run until the authority is readable'
            : sourceAuthorization.reason === 'consent_revoked'
              ? `purge persisted copies first: pd consent sweep-revoked --workspace "${workspaceDir}" --apply (host: ${markerHostKind})`
              : `resolve the pending or failed conversation-ingestion consent decision for ${markerHostKind} in "${workspaceDir}" before retrying; a revocation sweep is only appropriate after the ledger records a revocation`,
      };
    }

    // SPEC v0.3.1 §1.2: provenance is DERIVED from the marker's ingress facts,
    // never hardcoded. The marker is host-context-bound by construction, and
    // its payload carries the evidence entries that make this a `submit`.
    const rolloutIdentity = rowField(marker, 'rollout_identity');
    const markerKey = input.logicalObservationKey;
    // WB-1 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.3): an automatic
    // WorkBuddy correction is keyed on the canonical transcript observation
    // (`wb|<session>|<record.id>`), so the turn id is the AUTHORITY stored on
    // that row — never a segment guessed from the key string. The explicit
    // Owner channel keeps its live-tuple key (`[...]|user`) and the previous
    // derivation (no observation row exists for it; evidence stays empty).
    const hostTurnId = payloadParsed.hostKind === 'codex'
      ? (markerKey.split('|')[2] ?? markerKey)
      : markerKey.startsWith('wb|')
        ? observedWorkbuddyTurnId(db, markerKey)
        : (markerKey.lastIndexOf('|') > 0 ? markerKey.slice(0, markerKey.lastIndexOf('|')) : markerKey);
    // P1 review round 3: never trust the payload's evidence list — re-derive it
    // from trajectory.db with the full lineage tuple. A marker that references a
    // non-existent observation (or a WorkBuddy automatic correction) evaluates
    // to observation_only and fails closed below.
    // A tool_failure or principle_deviation pain carries its own validated
    // ingress evidence; neither is a user-correction claim about behavior.
    // Only user-frustration corrections are gated on re-derived observation
    // evidence.
    const isCorrectionPayload = payloadParsed.painType === 'user_frustration';
    const ingressEvidence: IngressEvidenceEntry[] = isCorrectionPayload && (markerHostKind === 'codex' || markerHostKind === 'workbuddy')
      ? (sourceMaterialReadable
        ? correctionIngressEvidence({
          db,
          hostKind: markerHostKind,
          logicalObservationKey: markerKey,
          rolloutIdentity: typeof rolloutIdentity === 'string' ? rolloutIdentity : '',
          rootSessionId: payloadParsed.sessionId,
          hostTurnId,
          text: payloadParsed.reason,
          workspaceDir,
        })
        : [])
      : payloadParsed.evidence.map((entry) => ({
        kind: 'behavior_trace' as const,
        sourceRef: entry.sourceRef,
        note: entry.note,
      }));
    let provenance: PainProvenance;
    let ingressWarning: string | undefined;
    if (isCorrectionPayload && (markerHostKind === 'codex' || markerHostKind === 'workbuddy')) {
      // SPEC v0.3 §5 / v0.3.1 §1.2: rebuild the report from the marker's REAL
      // source. An explicit Owner statement is owner_manual (manual_pain_id,
      // correctionEvidence channel); everything else is the automatic hook.
      const ownerChannel = payloadParsed.correctionEvidence?.channel;
      const ingressFacts: CorrectionIngressFacts = {
        hostKind: markerHostKind,
        logicalObservationKey: markerKey,
        rolloutIdentity: typeof rolloutIdentity === 'string' ? rolloutIdentity : '',
        rootSessionId: payloadParsed.sessionId,
        hostTurnId,
        painId: input.canonicalPainId,
        reason: payloadParsed.reason,
        evidence: ingressEvidence,
      };
      const ingressDecision = ownerManual && ownerChannel !== undefined
        ? evaluatePainIngress(buildOwnerCorrectionIngressReport({
          ...ingressFacts,
          channel: ownerChannel,
        }))
        : agentAssistedExplicit && markerHostKind === 'codex'
          ? evaluatePainIngress(buildAgentAssistedCorrectionIngressReport({
            logicalObservationKey: ingressFacts.logicalObservationKey,
            rolloutIdentity: ingressFacts.rolloutIdentity,
            rootSessionId: ingressFacts.rootSessionId,
            hostTurnId: ingressFacts.hostTurnId,
            painId: ingressFacts.painId,
            reason: ingressFacts.reason,
            evidence: ingressFacts.evidence,
          }))
          : evaluatePainIngress(buildCorrectionIngressReport(ingressFacts));
      if (ingressDecision.action === 'refuse' || ingressDecision.action === 'observation_only') {
        // Fail closed: an inconsistent/evidence-less admitted marker must not
        // silently become a task (and must never be relabelled automatic_hook).
        return {
          ok: false,
          reason: `pain_ingress_${ingressDecision.reasonCode}`,
          nextAction: ingressDecision.action === 'refuse' ? ingressDecision.nextAction : ingressDecision.note,
        };
      }
      const { legacy: { provenance: decidedProvenance } } = ingressDecision;
      provenance = decidedProvenance;
      if (ingressDecision.action === 'degrade') ingressWarning = ingressDecision.warning;
    } else if (payloadParsed.painIngress !== undefined) {
      // The Inbox has already evaluated this non-correction (or OpenClaw)
      // submission. Use the same validated facts that the worker checks on
      // re-entry, rather than overwriting an automatic origin with a legacy
      // host-bound default. The automatic submission gate below still runs.
      const ingress = parsePainIngressV1Payload(payloadParsed.painIngress);
      if (!ingress.ok) {
        return { ok: false, reason: ingress.reasonCode, nextAction: 'Repair the persisted Pain ingress facts before retrying the diagnosis.' };
      }
      const { origin, correlation } = ingress.payload;
      const resolved = deriveProvenanceFromIngressFacts(origin, correlation);
      if (correlation.status !== 'bound' || correlation.hostKind !== markerHostKind
        || (correlation.hostKind === 'codex' ? correlation.rootSessionId : correlation.sessionId) !== payloadParsed.sessionId
        || (resolved !== 'automatic_hook' && resolved !== 'host_context_bound')) {
        return {
          ok: false,
          reason: 'pain_ingress_marker_attribution_mismatch',
          nextAction: 'Repair the persisted Pain marker so its validated host and source agree with the submission.',
        };
      }
      provenance = resolved;
    } else {
      // An older marker has no canonical envelope. Preserve its historical
      // provenance without manufacturing an origin or a new envelope.
      provenance = 'host_context_bound';
    }

    // Preserve the existing fail-closed validation for linked tasks while
    // consent is readable. The revoked path above returns without transcript
    // access because the already-linked task is durable.
    if (typeof existingTaskId === 'string' && existingTaskId.length > 0) {
      return {
        ok: true,
        taskId: existingTaskId,
        created: false,
        duplicate: true,
        linkRepaired: false,
        ...(ingressWarning !== undefined ? { ingressWarning } : {}),
      };
    }

    // B-class authorization (Pain Ingress SPEC §9.6): a governance marker
    // whose ingress facts classify as automatic_hook still requires the
    // Workspace's own automatic_pain_submission opt-in. An already-linked
    // task is untouched (recovery branch above); a NEW diagnosis task is
    // never created for an unauthorized automatic signal.
    if (provenance === 'automatic_hook' && !isAutomaticPainSubmissionAuthorized(workspaceDir)) {
      return {
        ok: false,
        reason: 'auto_pain_unauthorized',
        nextAction: 'Enable features.automatic_pain_submission in this workspace .pd/config.yaml to admit automatic Pain submissions.',
      };
    }

    const taskId = createDiagnosticianTaskId(input.canonicalPainId);

    // Cross-store crash recovery (SPEC §13): a task may already exist from a
    // crashed prior attempt (crash-after-create, before the link write).
    // PRI-624: the state manager MUST be closed on every exit — the Slice C
    // worker calls this seam every cycle, and a leaked handle would pin the
    // workspace state.db for the life of the worker process.
    const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
    try {
      await stateManager.initialize();
      let existing = await stateManager.getTask(taskId);
      if (existing === null) {
        // PRI-1283 round 4 (SEC finding): after the host's ingestion consent
        // left granted, recovering this marker must not re-persist governed
        // conversation material into a NEW diagnostic task — the copy would
        // outlive the pending sweep. An owner-manual statement is exempt (an
        // explicit submission is not conversation ingestion). The check runs
        // only on the create path: a task already persisted before the
        // crash still gets its link repaired above/below.
        if ((markerHostKind === 'codex' || markerHostKind === 'workbuddy')
          && !ownerManual) {
          // A MISSING ledger is not a revocation (the sweep treats it the
          // same); refuse only on a recorded non-granted decision or an
          // unreadable one.
          const authz = readSourceMaterialAuthorization({ workspaceDir, hostKind: markerHostKind });
          if (authz.status === 'blocked'
            && authz.reason !== 'consent_missing') {
            return {
              ok: false,
              reason: 'source_authorization_revoked',
              // An unreadable ledger cannot be swept (the sweep refuses to
              // purge against an unreadable authority) — point at the ledger
              // repair FIRST instead of a command that cannot run.
              nextAction: authz.reason === 'consent_unreadable'
                ? `repair the consent ledger first (<workspace>/.state/conversation-ingestion-consent.json is unreadable); the sweep refuses to run until the authority is readable`
                : authz.reason === 'consent_revoked'
                  ? `purge persisted copies first: pd consent sweep-revoked --workspace "${workspaceDir}" --apply (host: ${markerHostKind})`
                  : `resolve the pending or failed conversation-ingestion consent decision for ${markerHostKind} in "${workspaceDir}" before retrying; a revocation sweep is only appropriate after the ledger records a revocation`,
            };
          }
        }
        const stateDir = path.join(workspaceDir, '.state');
        const config = loadPdConfigForPlugin(workspaceDir);
        if (!config.ok) {
          return { ok: false, reason: `pd_config_invalid:${config.errors[0]?.reason ?? 'unknown'}`, nextAction: config.errors[0]?.nextAction ?? 'Repair .pd/config.yaml and run reconciliation.' };
        }
        const service = new PainToPrincipleService({
          workspaceDir,
          stateDir,
          ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir }),
          owner: 'codex-governance',
          asyncMode: true,
          effectiveConfig: config.effective,
          getEnvVar: (name: string) => process.env[name],
          // PRI-1233 / SPEC §9.2: governance-admitted pains capture the Stage A
          // intent snapshot through the neutral host reader bound to the
          // ADMITTED workspace and ITS freshly loaded effectiveConfig. The
          // marker, canonical pain id, task id and idempotency semantics above
          // are untouched; a reader failure degrades inside Stage A only.
          intentDocReader: createHostIntentDocReader({ workspaceDir, effectiveConfig: config.effective }),
          // SPEC §9.6: lazy probe — revocation between this admission check
          // and the async persist still refuses the submission.
          isAutoPainSubmissionAuthorized: () => isAutomaticPainSubmissionAuthorized(workspaceDir),
        });
        const result = await service.recordPain({
          painId: input.canonicalPainId,
          painType: payloadParsed.painType,
          source: payloadParsed.source,
          reason: payloadParsed.reason,
          score: payloadParsed.score,
          sessionId: payloadParsed.sessionId,
          provenance,
          // The admitting host comes from the marker's own payload — the ONE
          // durable attribution fact (existing codex markers keep 'codex',
          // workbuddy markers attribute 'workbuddy').
          hostKind: payloadParsed.hostKind,
          evidence: [...ingressEvidence],
          ...(payloadParsed.painIngress !== undefined ? { painIngress: payloadParsed.painIngress } : {}),
          // CR-02: replay the explicit Owner statement verbatim (classified,
          // channel-disclosed) so re-created tasks keep the same input basis.
          ...(payloadParsed.correctionEvidence !== undefined
            ? {
              correctionEvidence: recoveryCorrectionEvidence(
                payloadParsed.correctionEvidence,
                payloadParsed.sessionId,
              ),
            }
            : {}),
          recordObservability: true,
        });
        if (result.status === 'failed') {
          // Concurrent-ensure race (hook redelivery × worker reconcile): both
          // callers passed the getTask probe before either committed, and the
          // DETERMINISTIC task id makes the loser's insert hit the store PK.
          // The task existing now is the idempotency contract winning, not a
          // failure — converge on it (Case-B repair semantics) instead of
          // reporting a task_submit_failed that contradicts the durable state.
          existing = await stateManager.getTask(taskId);
          if (existing === null) {
            return { ok: false, reason: `task_submit_failed:${(result.message ?? result.failureCategory ?? 'unknown').slice(0, 160)}`, nextAction: 'inspect the diagnostician runtime profile; reconciliation retries task creation without losing the admitted pain' };
          }
        }
        if (result.status === 'skipped') {
          return {
            ok: false,
            reason: `task_submit_skipped:${(result.message ?? 'unknown').slice(0, 160)}`,
            nextAction: result.nextAction ?? 'Verify automatic Pain submission authorization and retry reconciliation.',
          };
        }
      }
      db.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = ?, updated_at = ? WHERE logical_observation_key = ?')
        .run(taskId, new Date().toISOString(), input.logicalObservationKey);
      return {
        ok: true,
        taskId,
        created: existing === null,
        duplicate: existing !== null,
        // The link was just written because the task already existed → a real
        // Case B repair (not a no-op on an already-linked marker).
        linkRepaired: existing !== null,
        ...(ingressWarning !== undefined ? { ingressWarning } : {}),
      };
    } finally {
      await stateManager.close().catch(() => undefined);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_task_ensure_failed:${detail}`, nextAction: 'inspect the workspace state database; reconciliation retries task creation' };
  } finally {
    close();
  }
}

// ─── Evidence promotion for an admitted pain ────────────────────────────────

export type PromoteAdmittedEvidenceResult =
  | { ok: true; promoted: number; tailState: 'completed' | 'pending' }
  | Degradation;

/**
 * Promote the bounded evidence window (≤12 preceding turns + trigger + next
 * completed assistant turn) for an admitted pain, using Slice A's promotion
 * substrate with the canonical pain id as the caller-provided pain reference.
 */
export function promoteAdmittedGovernanceEvidence(input: {
  workspaceDir: string;
  hostKind?: 'codex' | 'workbuddy';
  rolloutIdentity: string;
  triggerLogicalKey: string;
  canonicalPainId: string;
  databaseFactory?: ObservationDatabaseFactory;
}): PromoteAdmittedEvidenceResult {
  const result = promoteGovernanceEvidence({
    workspaceDir: input.workspaceDir,
    hostKind: input.hostKind ?? 'codex',
    rolloutIdentity: input.rolloutIdentity,
    triggerLogicalKey: input.triggerLogicalKey,
    painRef: input.canonicalPainId,
    ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
  });
  if (!result.ok) return { ok: false, reason: result.reason, nextAction: result.nextAction };
  return { ok: true, promoted: result.promoted, tailState: result.tailState };
}

// ─── Single ensure path: task + evidence promotion ──────────────────────────

export interface EnsureGovernanceContinuationInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  readonly canonicalPainId: string;
  /** Current Owner consent for Codex conversation evidence. Required to prevent reconciliation from promoting old observations after opt-out. */
  readonly codexConversationIngestionEnabled: boolean;
  /** Current Owner consent for WorkBuddy conversation evidence. */
  readonly workbuddyConversationIngestionEnabled?: boolean;
  /**
   * Legacy alias from before the host-scoped rename. It means the SAME thing as
   * the field above — Codex conversation-evidence consent only, never consent
   * for WorkBuddy evidence. Kept so an older caller paired with this runtime
   * still promotes, and callers pass both names so an older runtime still sees
   * consent (P2 review). When the new field is present it wins: an explicit
   * `false` must never be overridden by a stale `true` here.
   */
  readonly conversationIngestionEnabled?: boolean;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type EnsureGovernanceContinuationResult =
  | { ok: true; taskId: string; taskCreated: boolean; linkRepaired: boolean; promoted: number; tailState: 'completed' | 'pending' | 'skipped' }
  | { ok: false; reason: string; nextAction: string; taskId?: string; taskCreated?: boolean; linkRepaired?: boolean };

/**
 * Given an admitted canonical pain (identified by its marker), ensure the
 * Diagnostician task and, only with current conversation-ingestion consent,
 * the evidence promotion exist idempotently.
 * Single ensure path for both fresh admits and crash recovery (already_admitted
 * redelivery). The marker row carries rollout_identity; callers must also
 * provide the current conversation-ingestion consent.
 */
export async function ensureGovernanceContinuation(input: EnsureGovernanceContinuationInput): Promise<EnsureGovernanceContinuationResult> {
  const workspaceDir = path.resolve(input.workspaceDir);
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const marker = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ? AND canonical_pain_id = ?').get(input.logicalObservationKey, input.canonicalPainId);
    if (!isRecord(marker)) {
      return { ok: false, reason: 'admission_marker_not_found', nextAction: 'admit the signal before ensuring its continuation' };
    }
    const rolloutIdentity = rowField(marker, 'rollout_identity');
    if (typeof rolloutIdentity !== 'string' || rolloutIdentity.length === 0) {
      return { ok: false, reason: 'marker_missing_rollout_identity', nextAction: 're-admit the signal' };
    }
    // Promote before making a runnable task visible, so a worker racing this
    // continuation cannot begin diagnosis before the eligible evidence window
    // has been promoted. A promotion failure is retained as a degradation,
    // but never prevents the task from being durably ensured.
    // PRI-1283 R2: the caller-supplied flag is necessary but NOT sufficient —
    // the consent LEDGER is re-read here so a revocation recorded against a
    // still-enabled flag cannot keep promoting old observations (the flag is
    // runtime authority for ingestion; the ledger is the governance record).
    const markerHostRaw = rowField(marker, 'host_kind');
    const markerHost: 'codex' | 'workbuddy' = markerHostRaw === 'workbuddy' ? 'workbuddy' : 'codex';
    const hostFlagConsent = markerHost === 'workbuddy'
      ? input.workbuddyConversationIngestionEnabled === true
      : typeof input.codexConversationIngestionEnabled === 'boolean'
        ? input.codexConversationIngestionEnabled
        : input.conversationIngestionEnabled === true;
    const hostLedgerConsent = readSourceMaterialAuthorization({ workspaceDir, hostKind: markerHost });
    const hostConsent = hostFlagConsent && hostLedgerConsent.status === 'authorized';
    const promoted = hostConsent
      ? promoteAdmittedGovernanceEvidence({
        workspaceDir,
        hostKind: markerHost,
        rolloutIdentity,
        triggerLogicalKey: input.logicalObservationKey,
        canonicalPainId: input.canonicalPainId,
      })
      : undefined;
    const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: input.logicalObservationKey, canonicalPainId: input.canonicalPainId });
    if (!ensured.ok) {
      return { ok: false, reason: ensured.reason, nextAction: ensured.nextAction };
    }
    if (promoted !== undefined && !promoted.ok) {
      return { ok: false, reason: promoted.reason, nextAction: promoted.nextAction, taskId: ensured.taskId, taskCreated: ensured.created, linkRepaired: ensured.linkRepaired };
    }
    return { ok: true, taskId: ensured.taskId, taskCreated: ensured.created, linkRepaired: ensured.linkRepaired, promoted: promoted?.promoted ?? 0, tailState: promoted?.tailState ?? 'skipped' };
  } finally {
    close();
  }
}

// ─── Reconciliation (SPEC §13 crash-gap pass; Slice C worker calls this) ────

export interface ReconcileGovernanceContinuationInput {
  readonly workspaceDir: string;
  /** Current Owner consent for CODEX conversation evidence; false means reconcile may ensure tasks/links but must not read or promote Codex session evidence. A WorkBuddy worker must pass false — its own flag is not consent for Codex evidence. */
  readonly codexConversationIngestionEnabled: boolean;
  /**
   * Legacy alias (pre-rename) for the Codex-only consent above; never consent
   * for WorkBuddy evidence. Kept for cross-version compatibility (P2 review);
   * the new field wins when present, so an explicit `false` cannot be
   * overridden by a stale `true`.
   */
  readonly conversationIngestionEnabled?: boolean;
  /** Independent WorkBuddy conversation-ingestion consent flag (never borrows Codex consent). */
  readonly workbuddyConversationIngestionEnabled?: boolean;
  /** Bounded work per pass (default 50 admitted pains). */
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface ReconcileGovernanceContinuationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly tasksEnsured: number;
  readonly linksRepaired: number;
  readonly pendingTails: number;
  readonly completedTails: number;
  readonly staleTails: number;
  readonly degradations: readonly string[];
}

/**
 * Narrow idempotent reconciliation between the trajectory admission markers
 * and the Runtime task store (separate SQLite databases — no cross-store
 * transaction exists, SPEC §13). Current conversation-ingestion consent is
 * mandatory because it controls whether Codex observations may be read and
 * promoted; task/link recovery remains available when consent is off. Recovers:
 *  - Case A: pain admitted, crash before task creation → create the task now;
 *  - Case B: task exists, crash before the link write → repair the link;
 *  - Case C: pain+task, crash before promotion → promote evidence now only
 *    while conversation-ingestion consent is enabled;
 *  - Case D: promotion started → pending tail → retry completion once; stale
 *    tails are reported (never silently dropped).
 * Not a background worker — the Service-Host-spawned workspace workers and
 * the CLI call this.
 */
export async function reconcileGovernanceContinuation(input: ReconcileGovernanceContinuationInput): Promise<ReconcileGovernanceContinuationResult> {
  const workspaceDir = path.resolve(input.workspaceDir);
  // Accept the pre-rename field too: an older caller paired with this runtime
  // must not silently lose Codex evidence promotion (P2 review).
  // PRI-1283 R2: the flag input is ANDed with a LIVE consent-ledger read —
  // reconciliation must stop promoting observations the moment the ledger
  // records a revocation, even if the runtime flag lags behind.
  const codexFlagConsent = typeof input.codexConversationIngestionEnabled === 'boolean'
    ? input.codexConversationIngestionEnabled
    : input.conversationIngestionEnabled === true;
  const codexLedgerConsent = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'codex' });
  const codexConsent = codexFlagConsent && codexLedgerConsent.status === 'authorized';
  const workbuddyFlagConsent = input.workbuddyConversationIngestionEnabled === true;
  const workbuddyLedgerConsent = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'workbuddy' });
  const workbuddyConsent = workbuddyFlagConsent && workbuddyLedgerConsent.status === 'authorized';
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) {
    return { ok: false, reason: opened.reason, nextAction: opened.nextAction, tasksEnsured: 0, linksRepaired: 0, pendingTails: 0, completedTails: 0, staleTails: 0, degradations: [opened.reason] };
  }
  const { db, close } = opened;
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const degradations: string[] = [];
  let tasksEnsured = 0;
  let linksRepaired = 0;
  let pendingTails = 0;
  let completedTails = 0;

  try {
    // Scan ONLY admitted markers that need recovery (bounded). A healthy marker
    // — task linked AND promotion started (observation promoted) — does NOT
    // match this predicate, so it leaves the working set and the pass advances
    // past it. Without this, LIMIT always starts at the oldest admitted marker
    // and markers beyond the batch starve forever (review round 3 P1-2).
    //
    // Recovery needed:
    //   Case A/B: task link missing (crash before task, or before the link write)
    //   Case C:   promotion never started (no observation carries this painRef),
    //             but only while current conversation-ingestion consent is on.
    //
    // Case C/D (promotion recovery) is scoped to the hosts whose evidence
    // substrate it exists for: the promotion rows come from transcript
    // ingestion (governance_rollouts/observations), which only Codex feeds.
    // A WorkBuddy marker is COMPLETE with task+link — its hook is the only
    // evidence producer and the MVP excludes transcript reads, so demanding a
    // promotion row would degrade reconciliation with rollout_not_found
    // forever (review R2/P1).
    //
    // A pending tail (promotion started, waiting for the next assistant turn)
    // is NOT a recovery need — it's a forward-looking state resolved by future
    // evidence. The live already_admitted redelivery path (ensureContinuation
    // → promote) handles tail completion when new data arrives; reconcile does
    // not retry pending tails, so pending-tail markers do not block later
    // markers. Stale tails are NOT auto-recoverable (substrate refuses to
    // re-arm them): they are counted separately below and reported.
    const promotionHosts: string[] = [];
    if (codexConsent) promotionHosts.push("'codex'");
    if (workbuddyConsent) promotionHosts.push("'workbuddy'");
    const promotionRecoveryClause = promotionHosts.length > 0
      ? `OR (a.host_kind IN (${promotionHosts.join(', ')})
              AND NOT EXISTS (SELECT 1 FROM governance_observations o
                  WHERE o.promotion_ref = a.canonical_pain_id))`
      : '';
    const markers = db.prepare(`SELECT a.logical_observation_key, a.canonical_pain_id, a.host_kind
      FROM governance_signal_admissions a
      WHERE a.decision = 'admitted'
        AND (
          a.diagnostician_task_id IS NULL
          ${promotionRecoveryClause}
        )
      ORDER BY a.id LIMIT ?`).all(limit);
    for (const row of markers) {
      const key = rowField(row, 'logical_observation_key');
      const painId = rowField(row, 'canonical_pain_id');
      if (typeof key !== 'string' || typeof painId !== 'string') continue;
      // WorkBuddy (and any future no-transcript host) markers continue through
      // the task-ensure seam ONLY: there is no promotion substrate to recover,
      // and routing them through ensureGovernanceContinuation would report a
      // permanent rollout_not_found degradation despite a healthy task link.
      const markerHost = rowField(row, 'host_kind');
      const canPromoteHost = markerHost === 'codex' || (markerHost === 'workbuddy' && workbuddyConsent);
      if (!canPromoteHost) {
        const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: key, canonicalPainId: painId });
        if (ensured.ok) {
          if (ensured.created) tasksEnsured += 1;
          if (ensured.linkRepaired) linksRepaired += 1;
        } else {
          degradations.push(`${key}:${ensured.reason}`);
        }
        continue;
      }
      const cont = await ensureGovernanceContinuation({ workspaceDir, logicalObservationKey: key, canonicalPainId: painId, codexConversationIngestionEnabled: codexConsent, workbuddyConversationIngestionEnabled: workbuddyConsent });
      if (cont.ok) {
        // Only count REAL actions: a task actually created, a link actually
        // repaired (task existed but the marker link was missing). Healthy
        // no-op markers are excluded by the predicate above, so a healthy
        // pass reports 0/0 (review round 2 P2).
        if (cont.taskCreated) tasksEnsured += 1;
        if (cont.linkRepaired) linksRepaired += 1;
        if (cont.tailState === 'pending') pendingTails += 1;
        else if (cont.tailState === 'completed') completedTails += 1;
      } else {
        if (cont.taskCreated) tasksEnsured += 1;
        if (cont.linkRepaired) linksRepaired += 1;
        degradations.push(`${key}:${cont.reason}`);
      }
    }
    // Also report stale tails scoped to governance admissions.
    const stale = codexConsent
      ? db.prepare(`SELECT COUNT(*) AS n FROM governance_pending_promotion_tails t
          WHERE t.state = 'stale'
            AND EXISTS (SELECT 1 FROM governance_signal_admissions a WHERE a.canonical_pain_id = t.pain_ref)`).get()
      : { n: 0 };
    const staleTails = typeof rowField(stale, 'n') === 'number' ? (rowField(stale, 'n') as number) : 0;
    return {
      ok: degradations.length === 0,
      ...(degradations.length > 0 ? { reason: 'reconciliation_degradations', nextAction: 'inspect the per-item degradations; admitted pains and evidence remain durable' } : {}),
      tasksEnsured, linksRepaired, pendingTails, completedTails, staleTails,
      degradations: degradations.slice(0, 10),
    };
  } finally {
    close();
  }
}
