/**
 * Pain submit capability — the single Core entry point behind the
 * `pd_submit_pain` MCP tool (SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §5).
 *
 * Responsibilities, in order:
 *  1. validate the submission anchor against the live principle ledger;
 *  2. build the ONE legal MCP ingress report (`owner_manual` +
 *     `mcp_agent_assisted`, unbound, no host evidence) and run the SHARED
 *     `evaluatePainIngress()` gate — no second admission path;
 *  3. persist through `PainToPrincipleService.recordPain()` in async mode;
 *  4. return a receipt that never claims more than it can prove.
 *
 * Identity is NOT generated here: the MCP handler generates `painId` before
 * calling (so a timed-out write can still be reconciled) and `taskId` is
 * deterministically derived from it. Missing identity is an illegal call and
 * fails closed (§3.2, §5.7).
 */

import { PainToPrincipleService, type PainToPrincipleServiceOptions } from './pain-to-principle-service.js';
import { PrincipleTreeLedgerAdapter } from './adapter/principle-tree-ledger-adapter.js';
import { RuntimeStateManager } from './store/runtime-state-manager.js';
import { readLedgerFileState } from '../principle-tree-ledger.js';
import {
  createDiagnosticianTaskId,
  type PainDetectedData,
  type PainEvidenceEntry,
} from './pain-signal-bridge.js';
import { evaluatePainIngress } from './pain-ingress.js';
import {
  parsePainIngressReport,
  type PainIngressReport,
  type PainDeviationAnchor,
} from './pain-ingress-payload.js';
import { deriveProvenanceFromIngressFacts, normalizeRequestedTargetTurnId } from './pain-ingress-payload.js';
// PRI-1274: leaf import — the disposition schema version lives beside its
// types, with no cycle back into this module.
import { PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION, targetEvidenceWaitRequired } from './pain-admission-disposition.js';
import type { GovernanceHostKind } from './pain-signal-bridge.js';
import type { SourceMaterialDenialReason } from './source-material-authorization.js';
import type { PainAnchor, PainAnchorType } from './context-payload.js';

export const SUBMIT_PAIN_CAPABILITY_ID = 'pd_submit_pain' as const;
export const SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION = 'pd.pain-submit-receipt.v1' as const;

export type PainSubmitAnchorType = PainAnchorType;

export type PainSubmitPainType =
  | 'principle_deviation'
  | 'tool_failure'
  | 'subagent_error'
  | 'user_frustration';

/** What the MCP handler passes after schema validation. Never contains
 * `score`, `severity`, `approved`, `sessionId` or paths (§5.3/§5.5). */
export interface PainSubmitInput {
  readonly reason: string;
  readonly anchorType: PainSubmitAnchorType;
  readonly anchorRef: string;
  readonly painType: PainSubmitPainType;
  /**
   * PRI-1274 r2b: the caller's EXPLICIT target turn, if named. Model-visible
   * input — shape-validated only, NEVER trusted for binding. On the verified
   * path the assembly resolves it into the trusted verification; on an
   * UNBOUND submission it is persisted as the `requestedTargetTurnId` hint
   * so the receipt recovery can honor the explicit earlier turn instead of
   * defaulting to the submission turn.
   */
  readonly targetTurnId?: string;
}

export interface PainSubmitCapabilityOptions {
  /** Startup-bound workspace. Never taken from model input (§5.1). */
  readonly workspaceDir: string;
  /** Startup-bound state directory (`<workspace>/.state`) that owns the
   * principle ledger. Passed in so this capability performs no path I/O. */
  readonly stateDir: string;
  /** Handler-generated identity (format `mcp_<epoch_ms>_<8-hex>`). */
  readonly painId: string;
  /** Deterministic `createDiagnosticianTaskId(painId)`; may be omitted and
   * re-derived, but a mismatching value fails closed. */
  readonly taskId?: string;
  /** Observability only — never used for admission or mode (§6.6.3). */
  readonly hostKind?: GovernanceHostKind;
  /**
   * PRI-1260: host-provided session identifiers (exactly what the HOST gave
   * the MCP client — a CLAIM, never trusted on its own). Verified through
   * {@link verifyHostSession} before any association is recorded.
   */
  readonly hostSessionClaim?: HostSessionClaim;
  /**
   * PRI-1260: the verification seam — production injects a check against the
   * workspace's own authorized trajectory store (same-host, same-workspace);
   * tests inject deterministic results. The capability itself stays I/O-free.
   */
  readonly verifyHostSession?: () => HostSessionVerification;
  /** Per-call observation point for the exact receipt-facing association
   * verdict resolved inside this capability. The MCP deadline wrapper uses
   * it to retain the original request's verdict on timeout receipts. */
  readonly observeSessionAssociation?: (association: HostSessionAssociation) => void;
  /** Workspace-effective config loaded at MCP startup (same authority the CLI
   * uses). Without it the async submission can only be created if the state
   * directory already carries a resolvable runtime config. */
  readonly effectiveConfig?: PainToPrincipleServiceOptions['effectiveConfig'];
  readonly getEnvVar?: (name: string) => string | undefined;
  /** Test/DI seam: overrides the service factory. Production leaves it unset. */
  readonly serviceFactory?: (deps: {
    workspaceDir: string;
    stateDir: string;
    ledgerAdapter: PrincipleTreeLedgerAdapter;
  }) => Pick<PainToPrincipleService, 'recordPain'>;
}

/** PRI-1260: the host-provided session claim (bounded identifier strings). */
export interface HostSessionClaim {
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly windowId?: string;
  readonly itemId?: string;
}

/**
 * PRI-1260: the verification verdict. `verified` carries the session id that
 * resolved in the workspace's own authorized trajectory store — the ONLY form
 * of host association PD binds. `unverified` carries a stable cause so the
 * receipt can report WHY the submission stayed unbound.
 */
export type HostSessionVerification =
  | { readonly status: 'verified'; readonly sessionId: string; readonly submissionTurnId?: string;
    readonly targetTurnId?: string; readonly inputEvidence?: PainEvidenceEntry[];
    readonly targetEvidenceBlockedReason?: SourceMaterialDenialReason }
  | { readonly status: 'unverified'; readonly detail: string };

/** PRI-1260: the association outcome surfaced on every submit receipt (inlined into the receipt surface). */
type HostSessionAssociation =
  | Omit<Extract<HostSessionVerification, { status: 'verified' }>, 'inputEvidence' | 'targetEvidenceBlockedReason'>
  | Extract<HostSessionVerification, { status: 'unverified' }>
  | { readonly status: 'absent' };

/** The receipt-facing projection of the verification verdict. This is the
 * ONE conversion shared by the normal receipt and the MCP timeout receipts:
 * enrichment-only verification fields (`inputEvidence`, consent detail for
 * target evidence) never enter the receipt's association surface. */
function hostSessionVerificationToAssociation(
  verification: HostSessionVerification | undefined,
): HostSessionAssociation {
  return verification?.status === 'verified'
    ? {
      status: 'verified',
      sessionId: verification.sessionId,
      ...(verification.submissionTurnId === undefined ? {} : { submissionTurnId: verification.submissionTurnId }),
      ...(verification.targetTurnId === undefined ? {} : { targetTurnId: verification.targetTurnId }),
    }
    : verification ?? { status: 'absent' };
}

export type PainSubmitStatus =
  | 'submitted'
  /** Write began but its outcome could not be confirmed (§5.7). */
  | 'submit_unconfirmed'
  | 'refused'
  | 'failed';

export interface PainSubmitError {
  readonly code: string;
  readonly message: string;
}

export interface PainSubmitReceipt {
  readonly schemaVersion: typeof SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION;
  readonly capability: typeof SUBMIT_PAIN_CAPABILITY_ID;
  readonly status: PainSubmitStatus;
  readonly painId: string | null;
  readonly taskId: string | null;
  readonly workspaceDir: string;
  /** v1 never returns `mode` — the MCP process cannot prove a consumer is
   * alive (§5.4.2). The field stays for a future honest signal. */
  readonly diagnosis: { readonly status: 'pending'; readonly mode?: 'auto' | 'manual' } | null;
  readonly anchor: { readonly type: PainSubmitAnchorType; readonly ref: string } | null;
  readonly provenance: string | null;
  readonly warnings: readonly string[];
  readonly error: PainSubmitError | null;
  readonly nextAction: string | null;
  /**
   * PRI-1260: the host-session association outcome. `verified` means the
   * claimed session resolved in this workspace's own authorized trajectory
   * store and the diagnosis task carries it as `sessionIdHint` (the authorized
   * reader feeds the original turns to Stage A). `unverified` keeps the legal
   * unbound contract with the SPECIFIC cause; `absent` means the host provided
   * no session claim.
   */
  readonly sessionAssociation?: HostSessionAssociation;
}

export interface AnchorValidationResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly nextAction?: string;
  readonly warnings?: string[];
}

const ANCHOR_ID_PATTERN = /^(?<id>[^@\s]+)@(?<version>\d+)$/u;
const ANCHOR_INSTRUCTION_PATTERN = /^[^#\s]+#\S+$/u;

/**
 * §5.6.1 — the server can only prove existence, version and status. Scope
 * applicability and priority arbitration are NOT checkable here and must be
 * disclosed by the agent inside `reason`.
 */
export function validateSubmissionAnchor(input: {
  stateDir: string;
  anchorType: PainSubmitAnchorType;
  anchorRef: string;
}): AnchorValidationResult {
  const { stateDir, anchorType, anchorRef } = input;

  if (anchorType === 'agent_instruction') {
    if (!ANCHOR_INSTRUCTION_PATTERN.test(anchorRef)) {
      return {
        ok: false,
        code: 'anchor_invalid',
        message: 'agent_instruction anchorRef must look like <path>#<section>',
        nextAction: 'Provide the Instructions path and section, or use owner_expectation.',
      };
    }
    return { ok: true };
  }
  if (anchorType === 'owner_expectation') {
    // Non-empty is already guaranteed by the schema; nothing else is
    // machine-checkable about a conversation quote.
    if (anchorRef.trim().length === 0) {
      return {
        ok: false,
        code: 'anchor_invalid',
        message: 'owner_expectation anchorRef must name where the Owner said it in this conversation',
        nextAction: 'Quote the Owner statement with its location, or do not submit.',
      };
    }
    return { ok: true };
  }

  const match = ANCHOR_ID_PATTERN.exec(anchorRef);
  const principleId = match?.groups?.id;
  const principleVersion = match?.groups?.version;
  if (principleId === undefined || principleVersion === undefined) {
    return {
      ok: false,
      code: 'anchor_invalid',
      message: 'established_principle anchorRef must look like <principleId>@<version>',
      nextAction: 'Use <principleId>@<version> from the workspace ledger (`.state/principle_training_state.json`).',
    };
  }

  const { ledger, availability } = readLedgerFileState(stateDir);
  if (availability.status === 'unreadable') {
    return {
      ok: false,
      code: 'anchor_unverifiable',
      message: `The principle ledger could not be read (${availability.problem}); the anchor cannot be verified.`,
      nextAction: 'Repair the ledger (`.state/principle_training_state.json`) and retry; do not resubmit as a different anchor type.',
    };
  }
  if (availability.status === 'empty') {
    return {
      ok: false,
      code: 'anchor_not_found',
      message: `Principle ${principleId} was not found because the ledger is empty.`,
      nextAction: 'The workspace ledger is empty; use owner_expectation or agent_instruction instead.',
    };
  }

  const {principles} = ledger.tree;
  if (!Object.hasOwn(principles, principleId)) {
    return {
      ok: false,
      code: 'anchor_not_found',
      message: `Principle ${principleId} is not present in the workspace ledger.`,
      nextAction: 'Use an id from the workspace ledger (`.state/principle_training_state.json`), or use owner_expectation / agent_instruction.',
    };
  }
  const principle = principles[principleId];
  if (principle === undefined) {
    return {
      ok: false,
      code: 'anchor_not_found',
      message: `Principle ${principleId} is not present in the workspace ledger.`,
      nextAction: 'Use an id from the workspace ledger (`.state/principle_training_state.json`), or use owner_expectation / agent_instruction.',
    };
  }
  if (String(principle.version) !== principleVersion) {
    return {
      ok: false,
      code: 'anchor_not_found',
      message: `Principle ${principleId} exists at version ${String(principle.version)}, not ${principleVersion}.`,
      nextAction: 'Read the current version from the workspace ledger (`.state/principle_training_state.json` → `_tree.principles`) and update anchorRef.',
    };
  }
  if (principle.status !== 'active' && principle.status !== 'probation') {
    return {
      ok: false,
      code: 'anchor_not_currently_valid',
      message: `Principle ${principleId} is '${principle.status}' and cannot serve as the basis of a current deviation (only active/probation can).`,
      nextAction: 'Use owner_expectation or agent_instruction for this submission; a candidate/archived/deprecated principle is background only.',
    };
  }

  const warnings = principle.status === 'probation'
    ? [`anchor_probation: principle ${principleId} is on probation — the deviation is valid, but the principle is still being validated.`]
    : [];
  return { ok: true, warnings };
}

function isIngressReport(
  value: PainIngressReport | { error: string; message: string },
): value is PainIngressReport {
  return Object.hasOwn(value, 'painType');
}

/** Parser-level guidance must name the actionable classification/anchor choice;
 * otherwise an agent can only retry blindly after a valid owner/agent-anchor
 * submission was forced into the principle-deviation contract. */
function ingressFailureNextAction(error: string, message: string): string {
  if (error === 'anchor_invalid' && message.includes('principle_deviation requires deviationAnchor')) {
    return 'Do not resubmit unchanged. For an owner/agent anchor, confirm the evidence-based painType with the Owner and retry with user_frustration, tool_failure, or subagent_error; use established_principle with <principleId>@<version> only for a real principle deviation.';
  }
  return 'Fix the submission content and retry; nothing was written.';
}

/** The single legal MCP ingress report (§6.6.3). */
export function buildMcpIngressReport(input: {
  painId: string;
  input: PainSubmitInput;
  anchor: PainDeviationAnchor | undefined;
}): PainIngressReport | { error: string; message: string } {
  const parsed = parsePainIngressReport({
    identity: { kind: 'manual_pain_id', painId: input.painId },
    painType: input.input.painType,
    source: 'mcp_agent_assisted',
    reason: input.input.reason,
    origin: { kind: 'owner_manual', channel: 'mcp_agent_assisted' },
    correlation: { status: 'unbound', reason: 'missing_host_session' },
    evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
    ...(input.anchor ? { deviationAnchor: input.anchor } : {}),
  });
  if (!parsed.ok) {
    return { error: parsed.reasonCode, message: parsed.message };
  }
  return parsed.report;
}

interface RefusalInput {
  options: PainSubmitCapabilityOptions;
  code: string;
  message: string;
  nextAction: string;
}

/** Deterministic task id for a handler-generated pain id (§5.5 step 5). The
 * MCP handler calls this BEFORE the write so a timed-out submission can be
 * reconciled by id (§5.7). */
export function deriveSubmitTaskId(painId: string): string {
  return createDiagnosticianTaskId(painId);
}

/** Receipt for a call rejected before any write (schema/anchor/admission).
 * Identity is known because the handler generated it first. */
export function buildRefusedSubmitReceipt(input: {
  painId: string | null;
  taskId: string | null;
  workspaceDir: string;
  code: string;
  message: string;
  nextAction: string;
}): PainSubmitReceipt {
  return {
    schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
    capability: SUBMIT_PAIN_CAPABILITY_ID,
    status: 'refused',
    painId: input.painId,
    taskId: input.taskId,
    workspaceDir: input.workspaceDir,
    diagnosis: null,
    anchor: null,
    provenance: null,
    warnings: [],
    error: { code: input.code, message: input.message },
    nextAction: input.nextAction,
  };
}

function refused(input: RefusalInput): PainSubmitReceipt {
  return buildRefusedSubmitReceipt({
    painId: input.options.painId || null,
    taskId: input.options.taskId ?? null,
    workspaceDir: input.options.workspaceDir,
    code: input.code,
    message: input.message,
    nextAction: input.nextAction,
  });
}

/** Receipt for "the write began and its outcome is unknown" (§5.7). It never
 * claims the task exists and never claims it does not. */
export function buildUnconfirmedSubmitReceipt(input: {
  painId: string;
  taskId: string;
  workspaceDir: string;
  message: string;
  /** The verdict already resolved for THIS request before the write began;
   * retained so a timeout does not erase the recoverability/security cause. */
  sessionAssociation?: HostSessionAssociation;
}): PainSubmitReceipt {
  return {
    schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
    capability: SUBMIT_PAIN_CAPABILITY_ID,
    status: 'submit_unconfirmed',
    painId: input.painId,
    taskId: input.taskId,
    workspaceDir: input.workspaceDir,
    diagnosis: { status: 'pending' },
    anchor: null,
    provenance: null,
    warnings: [],
    error: { code: 'submit_unconfirmed', message: input.message },
    nextAction: `Run \`pd task show ${input.taskId}\` to reconcile; do not resubmit blindly.`,
    ...(input.sessionAssociation === undefined ? {} : { sessionAssociation: input.sessionAssociation }),
  };
}

export type SubmittedTaskRecheck = 'found' | 'not_found' | 'unreadable';

/** Minimal `submitted` receipt for a write that outlived the deadline but was
 * confirmed by the bounded read-back (§5.7). It reports the task row and,
 * when the caller supplies it, the association verdict already resolved for
 * the original request. */
export function buildReconciledSubmitReceipt(input: {
  painId: string;
  taskId: string;
  workspaceDir: string;
  /** Same original-request verdict retention as the unconfirmed receipt. */
  sessionAssociation?: HostSessionAssociation;
}): PainSubmitReceipt {
  return {
    schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
    capability: SUBMIT_PAIN_CAPABILITY_ID,
    status: 'submitted',
    painId: input.painId,
    taskId: input.taskId,
    workspaceDir: input.workspaceDir,
    diagnosis: { status: 'pending' },
    anchor: null,
    provenance: null,
    warnings: [
      'reconciled_after_timeout: the write outlived the deadline; the task row was confirmed by a bounded read-back (diagnosis not yet run).',
    ],
    error: null,
    nextAction: `Run \`pd task show ${input.taskId}\` to follow the diagnosis.`,
    ...(input.sessionAssociation === undefined ? {} : { sessionAssociation: input.sessionAssociation }),
  };
}

/**
 * §5.7 bounded read-back: does the task produced by THIS `painId` exist?
 *
 * Read-only, no bootstrap (a missing state.db must not be created by a
 * recheck). Only an exact `input_ref === painId` hit counts as "found": a task
 * under the same id but a different pain would be foreign state, and claiming
 * it would be a false success. `unreadable` is "outcome unknown", never
 * "not created" (rc-9).
 */
export async function recheckSubmittedTask(options: {
  workspaceDir: string;
  painId: string;
  taskId: string;
}): Promise<SubmittedTaskRecheck> {
  let manager: RuntimeStateManager | undefined;
  try {
    manager = new RuntimeStateManager({
      workspaceDir: options.workspaceDir,
      readonly: true,
      bootstrapIfMissing: false,
    });
    await manager.initialize();
    const task = await manager.getTask(options.taskId);
    if (task === null) return 'not_found';
    return task.inputRef === options.painId ? 'found' : 'not_found';
  } catch {
    return 'unreadable';
  } finally {
    if (manager !== undefined) {
      try {
        await manager.close();
      } catch {
        /* best-effort: a close failure cannot change the observed outcome */
      }
    }
  }
}


/**
 * Submit one pain. Never throws: every failure is a structured receipt so the
 * MCP handler can map it onto `isError` without guessing.
 */
export async function submitPainCapability(
  options: PainSubmitCapabilityOptions,
  input: PainSubmitInput,
): Promise<PainSubmitReceipt> {
  // §3.2 / §5.7: identity is the handler's, and missing identity is an
  // illegal call — fail closed before any write.
  if (typeof options.painId !== 'string' || options.painId.trim().length === 0) {
    return refused({
      options,
      code: 'invalid_call',
      message: 'painId is required: it must be generated by the MCP handler before the write.',
      nextAction: 'Call the tool again through the MCP server; do not call the capability directly.',
    });
  }
  const expectedTaskId = createDiagnosticianTaskId(options.painId);
  if (options.taskId !== undefined && options.taskId !== expectedTaskId) {
    return refused({
      options,
      code: 'invalid_call',
      message: `taskId '${options.taskId}' does not match the deterministic id for painId '${options.painId}' (${expectedTaskId}).`,
      nextAction: 'Call the tool again through the MCP server; identity must not be overridden.',
    });
  }

  const { stateDir } = options;

  // PRI-1260: verify the host-session claim BEFORE any write. The capability
  // stays I/O-free — the injected verifier owns the authorized trajectory
  // read. A VERIFIED session becomes the task's sessionIdHint (the authorized
  // reader then feeds the ORIGINAL turns to Stage A, PRI-1265); anything less
  // keeps the legal unbound contract with the specific cause surfaced on the
  // receipt.
  const verification = options.verifyHostSession?.();
  const sessionAssociation = hostSessionVerificationToAssociation(verification);
  options.observeSessionAssociation?.(sessionAssociation);

  // PRI-1274 / PRI-1283: one target-evidence rule shared with receipt
  // recovery. Missing-but-collectable text waits; consent-denied text becomes
  // blocked_by_source_material_consent and cannot enter the diagnostician queue. An explicit
  // Owner statement anchor remains independently admissible and never waits
  // for optional target-turn enrichment.
  const submittedTurnEvidenceCount = verification?.status === 'verified' && verification.inputEvidence !== undefined
    ? verification.inputEvidence.length
    : 0;
  const targetEvidenceRequired = targetEvidenceWaitRequired({
    hasVerifiedSession: sessionAssociation.status === 'verified',
    targetTurnId: sessionAssociation.status === 'verified' ? sessionAssociation.targetTurnId : undefined,
    submittedEvidenceCount: submittedTurnEvidenceCount,
    hasOwnerStatement: input.anchorType === 'owner_expectation',
  });
  const targetEvidenceBlockedReason = verification?.status === 'verified'
    ? verification.targetEvidenceBlockedReason
    : undefined;
  const blockedByTargetEvidenceConsent = targetEvidenceRequired && targetEvidenceBlockedReason !== undefined;
  const waitingForTargetEvidence = targetEvidenceRequired && !blockedByTargetEvidenceConsent;
  const admissionDisposition: PainDetectedData['admissionDisposition'] = blockedByTargetEvidenceConsent
    ? {
      schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
      state: 'blocked_by_source_material_consent',
      reasonCode: 'target_turn_source_material_' + targetEvidenceBlockedReason,
      attemptCount: 1,
      lastCheckedAt: new Date().toISOString(),
    }
    : waitingForTargetEvidence
      ? {
        schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
        state: 'waiting_for_target_evidence',
        reasonCode: 'target_turn_text_pending',
        attemptCount: 1,
        lastCheckedAt: new Date().toISOString(),
      }
      : undefined;
  // PRI-1274 r2b (devin finding 0001) + review round 2 (directives I2/J2):
  // an UNBOUND submission keeps its explicit target as a NORMALIZED,
  // explicitly-UNVERIFIED hint inside the versioned ingress block — the
  // shared normalizeRequestedTargetTurnId rule (trim/empty/length/control
  // chars; never case-munged) applies at PERSIST time so ` turn-10 ` cannot
  // be stored as a different identifier than `turn-10`. Two hard exclusions:
  //   - a CONSENT-BLOCKED submission (blocked_by_consent) persists NO host
  //     identity metadata at all — the model-named turn id is not Owner
  //     business input and must not survive into the task (J2);
  //   - the verified path never writes the hint (the trusted
  //     verifiedHostSession.targetTurnId is the authority there).
  const consentBlocked = sessionAssociation.status === 'unverified' && sessionAssociation.detail === 'blocked_by_consent';
  const requestedTargetTurnId = sessionAssociation.status !== 'verified' && !consentBlocked
    && input.targetTurnId !== undefined
    ? (() => {
      const normalized = normalizeRequestedTargetTurnId(input.targetTurnId);
      return normalized.ok ? normalized.value : undefined;
    })()
    : undefined;

  const anchorCheck = validateSubmissionAnchor({
    stateDir,
    anchorType: input.anchorType,
    anchorRef: input.anchorRef,
  });
  if (!anchorCheck.ok) {
    return refused({
      options,
      code: anchorCheck.code ?? 'anchor_invalid',
      message: anchorCheck.message ?? 'The anchor could not be validated.',
      nextAction: anchorCheck.nextAction ?? 'Use owner_expectation or agent_instruction, or fix the anchor reference.',
    });
  }

  // §6.2/§11: every anchor source lands in diagnostic_json as {type, ref};
  // deviationAnchor remains the verified principle shortcut for
  // `established_principle` only.
  const anchorMatch = ANCHOR_ID_PATTERN.exec(input.anchorRef);
  const anchorId = anchorMatch?.groups?.id;
  const anchorVersion = anchorMatch?.groups?.version;
  const deviationAnchor: PainDeviationAnchor | undefined = input.anchorType === 'established_principle'
    && anchorId !== undefined && anchorVersion !== undefined
    ? { principleId: anchorId, principleVersion: anchorVersion }
    : undefined;
  const structuredAnchor: PainAnchor = { type: input.anchorType, ref: input.anchorRef };

  const report = buildMcpIngressReport({
    painId: options.painId,
    input,
    anchor: deviationAnchor,
  });
  if (!isIngressReport(report)) {
    return refused({
      options,
      code: report.error,
      message: report.message,
      nextAction: ingressFailureNextAction(report.error, report.message),
    });
  }

  const decided = evaluatePainIngress(report);
  if (decided.action !== 'submit') {
    const code = decided.action === 'refuse' ? decided.reasonCode : `ingress_${decided.action}`;
    const message = decided.action === 'refuse' ? decided.warning : `Ingress decision was '${decided.action}', not 'submit'.`;
    const nextAction = decided.action === 'refuse' ? decided.nextAction : 'Retry with a complete, verifiable anchor.';
    return refused({ options, code, message, nextAction });
  }
  const decision = decided;

  const provenance = deriveProvenanceFromIngressFacts(
    decision.painIngress.origin,
    decision.painIngress.correlation,
  );

  const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
  const service = options.serviceFactory
    ? options.serviceFactory({ workspaceDir: options.workspaceDir, stateDir, ledgerAdapter })
    : new PainToPrincipleService({
      workspaceDir: options.workspaceDir,
      stateDir,
      ledgerAdapter,
      owner: 'pd-mcp-server',
      autoIntakeEnabled: false,
      asyncMode: true,
      ...(options.effectiveConfig ? { effectiveConfig: options.effectiveConfig } : {}),
      ...(options.getEnvVar ? { getEnvVar: options.getEnvVar } : {}),
    });

  try {
    const result = await service.recordPain({
      painId: options.painId,
      painType: report.painType,
      source: report.source,
      reason: report.reason,
      taskId: expectedTaskId,
      provenance,
      // PRI-1260: a VERIFIED association rides the versioned payload (the
      // frozen correlation stays unbound for mcp_agent_assisted) so re-entry
      // consistency accepts the sessionIdHint written below.
      painIngress: sessionAssociation.status === 'verified'
        ? { ...decision.painIngress, verifiedHostSession: {
          status: 'verified',
          sessionId: sessionAssociation.sessionId,
          ...(sessionAssociation.submissionTurnId === undefined ? {} : { submissionTurnId: sessionAssociation.submissionTurnId }),
          ...(sessionAssociation.targetTurnId === undefined ? {} : { targetTurnId: sessionAssociation.targetTurnId }),
        },
        // The verified turn texts land in the task's top-level `evidence`
        // below — evidenceClass must agree, or checkIngressTopLevelConsistency
        // rejects the task for carrying entries next to an unavailable class.
        ...(verification?.status === 'verified' && verification.inputEvidence !== undefined && verification.inputEvidence.length > 0
          ? { evidenceClass: { status: 'available' as const, entryCount: verification.inputEvidence.length } }
          : {}) }
        : {
          ...decision.painIngress,
          ...(requestedTargetTurnId !== undefined ? { requestedTargetTurnId } : {}),
        },
      // §6.7: keep observability ON so Console and Recall see this pain.
      recordObservability: true,
      ...(deviationAnchor ? { deviationAnchor } : {}),
      anchor: structuredAnchor,
      ...(options.hostKind ? { hostKind: options.hostKind } : {}),
      // PRI-1260: only a VERIFIED session reaches the task payload — the
      // verifier's authority (this workspace's own trajectory store), never
      // the raw claim.
      ...(sessionAssociation.status === 'verified' ? { sessionId: sessionAssociation.sessionId } : {}),
      // An empty inputEvidence array must not land as available/0:
      // parseEvidenceClass requires entryCount >= 1, so a persisted task
      // carrying it would be rejected on every later diagnostic read.
      ...(verification?.status === 'verified' && verification.inputEvidence !== undefined && verification.inputEvidence.length > 0
        ? { evidence: verification.inputEvidence }
        : {}),
      // PRI-1274 (B1 / P1-3): the waiting marker rides the SAME write that
      // creates the task — no second write, no post-creation patch.
      ...(admissionDisposition !== undefined ? { admissionDisposition } : {}),
    });
    if (result.status === 'failed') {
      // §5.7 / T06: a duplicate is an idempotency outcome the Owner can
      // distinguish from a real write failure — never collapse them.
      const duplicate = /UNIQUE constraint failed|already exists|duplicate/i.test(result.message ?? '');
      if (duplicate) {
        return {
          schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
          capability: SUBMIT_PAIN_CAPABILITY_ID,
          status: 'refused',
          painId: options.painId,
          taskId: expectedTaskId,
          workspaceDir: options.workspaceDir,
          diagnosis: { status: 'pending' },
          anchor: { type: input.anchorType, ref: input.anchorRef },
          provenance,
          warnings: [],
          error: {
            code: 'task_duplicate',
            message: `A diagnosis task already exists for painId '${options.painId}'; nothing was duplicated.`,
          },
          nextAction: `Run \`pd task show ${expectedTaskId}\` to follow the existing diagnosis.`,
        };
      }
      return {
        schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
        capability: SUBMIT_PAIN_CAPABILITY_ID,
        status: 'failed',
        painId: options.painId,
        taskId: result.taskId ?? expectedTaskId,
        workspaceDir: options.workspaceDir,
        diagnosis: null,
        anchor: { type: input.anchorType, ref: input.anchorRef },
        provenance,
        warnings: result.observabilityWarnings ?? [],
        error: {
          code: result.failureCategory ?? 'write_failed',
          message: result.message ?? 'The pain task could not be created.',
        },
        nextAction: result.nextAction ?? `Run \`pd task show ${expectedTaskId}\` to check whether a task exists.`,
      };
    }

    const warnings = [...(decision.warnings ?? []), ...(anchorCheck.warnings ?? [])];
    if (result.observabilityWarnings?.length) {
      warnings.push('pain_submit_observability_degraded');
    }
    if (sessionAssociation.status === 'unverified') {
      // The submission stays legal (unbound) — the warning names the SPECIFIC
      // cause so "registered without association" is never silent (rc-9).
      warnings.push(`host_session_unverified:${sessionAssociation.detail}`);
    }
    if (waitingForTargetEvidence) {
      // rc-9: the wait is disclosed on the receipt, never silent — the task
      // is admitted only after its exact target turn text becomes available.
      warnings.push(`target_evidence_pending:${sessionAssociation.status === 'verified' ? sessionAssociation.targetTurnId : ''}`);
    }
    if (blockedByTargetEvidenceConsent && targetEvidenceBlockedReason !== undefined) {
      warnings.push('target_evidence_blocked:' + targetEvidenceBlockedReason);
    }
    return {
      schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
      capability: SUBMIT_PAIN_CAPABILITY_ID,
      status: 'submitted',
      painId: options.painId,
      // §5.7: the identity the handler generated BEFORE the write is the
      // receipt identity; a different id from the service is a contract
      // violation, not something to silently reconcile.
      taskId: expectedTaskId,
      workspaceDir: options.workspaceDir,
      diagnosis: { status: 'pending' },
      anchor: { type: input.anchorType, ref: input.anchorRef },
      provenance,
      warnings,
      error: null,
      nextAction: blockedByTargetEvidenceConsent
        ? 'The named target turn is blocked by source-material authorization (' + targetEvidenceBlockedReason + '); this task will remain blocked and will not be diagnosed without that evidence. Re-submit with a newly authorized target turn. Re-granting consent does not restore text already cleared by revocation.'
        : result.nextAction ?? null,
      sessionAssociation,
    };
  } catch (err: unknown) {
    // §9: an exception is "outcome unknown", never "not created".
    return {
      schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
      capability: SUBMIT_PAIN_CAPABILITY_ID,
      status: 'submit_unconfirmed',
      painId: options.painId,
      taskId: expectedTaskId,
      workspaceDir: options.workspaceDir,
      diagnosis: { status: 'pending' },
      anchor: { type: input.anchorType, ref: input.anchorRef },
      provenance,
      warnings: [],
      error: {
        code: 'submit_unconfirmed',
        message: `The submission outcome is unknown: ${err instanceof Error ? err.message : String(err)}`,
      },
      nextAction: `Run \`pd task show ${expectedTaskId}\` to reconcile; do not resubmit blindly.`,
      sessionAssociation,
    };
  }
}
