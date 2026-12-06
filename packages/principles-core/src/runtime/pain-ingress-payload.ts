/**
 * Pain Ingress shared invariants + persisted payload contract — PRI-642.
 *
 * This module is THE single source for:
 *  - the report field parsers (origin / correlation / evidence / score)
 *    shared by write-time evaluation and persisted-payload re-entry;
 *  - the origin/correlation invariant (`validateOriginCorrelationInvariant`)
 *    — the valid-combination rules of SPEC §8.2 that must never diverge
 *    between write time and re-entry;
 *  - the sentinel session constant (frozen decision #4);
 *  - the versioned `painIngress.v1` persisted namespace (SPEC §9) written
 *    by PainSignalBridge.buildDiagnosticJson beside the legacy top-level
 *    fields, and re-validated by executePendingDiagnosis / retry paths.
 *
 * INVARIANT EQUIVALENCE (review blocker 2): re-entry validation is NOT
 * weaker than write-time validation. parsePainIngressV1Payload shares the
 * field parsers and the invariant with evaluatePainIngress
 * (pain-ingress.ts), so every state illegal at write time — sentinel
 * session ids, empty "available" evidence, impossible origin/correlation
 * combinations — is also rejected on re-entry.
 *
 * Legacy compatibility (SPEC §9): payloads WITHOUT a painIngress.v1 block
 * keep the tolerant legacy normalization branch in pain-signal-bridge.ts;
 * this strictness applies only to payloads CLAIMING the v1 namespace.
 *
 * Pure module — no I/O. @principles/host-runtime and other adapters depend
 * on core; core depends on no adapter.
 */

import type { PainProvenance } from './admission-gate.js';
import { normalizePainProvenance } from './admission-gate.js';

export const PAIN_INGRESS_PAYLOAD_VERSION = 'v1';

// ── Report-level shared types (SPEC §8.1) ──────────────────────────────────

export type PainIngressOriginV1 =
  | {
      kind: 'owner_manual';
      channel:
        | 'openclaw_command'
        | 'cli_explicit_session'
        | 'external_cli_unbound'
        // SPEC v0.3 §5: governed-host explicit statements keep their own
        // channel identity instead of being flattened into a generic one.
        | 'codex_explicit_prefix'
        | 'codex_explicit_agent'
        | 'workbuddy_explicit_prefix'
        // SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6: the agent observed the
        // behaviour, the Owner authorized this submission in the host
        // conversation. Neither a CLI statement nor a fake host session.
        | 'mcp_agent_assisted';
    }
  | {
      // Owner explicitly requested the Codex agent to register a pain, but
      // the submitted wording was not verified verbatim against the Owner's
      // transcript. It is agent-reported/Owner-authorized, not Owner-authored
      // and not an automatic hook.
      kind: 'agent_assisted';
      channel: 'codex_explicit_agent';
    }
  | { kind: 'automatic_hook'; source: string };

export type PainIngressCorrelationV1 =
  | { status: 'bound'; hostKind: 'openclaw'; sessionId: string; traceId?: string }
  | {
      status: 'bound';
      hostKind: 'codex';
      rootSessionId: string;
      rolloutIdentity: string;
      logicalObservationKey: string;
      hostTurnId: string;
      traceId?: string;
    }
  /**
   * SPEC v0.3 §5: WorkBuddy is a governed host with its own native identity
   * (session + generation), never an OpenClaw or Codex shape.
   */
  | {
      status: 'bound';
      hostKind: 'workbuddy';
      sessionId: string;
      generationId?: string;
      logicalObservationKey?: string;
      traceId?: string;
    }
  | { status: 'unbound'; reason: 'external_cli' | 'missing_host_session' };

export type PainIngressEvidenceClassV1 =
  | { status: 'available'; entryCount: number }
  | {
      status: 'unavailable';
      reason:
        | 'trajectory_unavailable'
        | 'session_not_found'
        | 'empty_trajectory'
        | 'evidence_read_failed'
        | 'evidence_invalid'
        /** Unbound Owner reports never consult a trajectory — no evidence is sought. */
        | 'not_applicable_unbound'
        /** PRI-1283 R3: evidence purged because its source's consent was revoked. */
        | 'source_revoked';
    };

export type PainEvidenceUnavailableReason =
  | 'trajectory_unavailable'
  | 'session_not_found'
  | 'empty_trajectory'
  | 'evidence_read_failed'
  | 'evidence_invalid'
  /** Unbound Owner reports never consult a trajectory — no evidence is sought. */
  | 'not_applicable_unbound'
  /** PRI-1283 R3: evidence purged because its source's consent was revoked. */
  | 'source_revoked';

export interface IngressEvidenceEntry {
  kind: 'behavior_trace' | 'system_event';
  sourceRef: string;
  note: string;
}

export type PainEvidenceBundle =
  | { status: 'available'; entries: readonly [IngressEvidenceEntry, ...IngressEvidenceEntry[]] }
  | { status: 'unavailable'; reason: PainEvidenceUnavailableReason };

export type PainOrigin = PainIngressOriginV1;
export type PainCorrelation = PainIngressCorrelationV1;

/**
 * SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §5.6: the principle a
 * `principle_deviation` report says the behaviour deviated from. Both halves
 * are required — an id alone cannot be checked against the active ledger, and
 * a stale version is a fact the Owner must see rather than a silently updated
 * reference.
 */
export interface PainDeviationAnchor {
  principleId: string;
  principleVersion: string;
}

export interface PainIngressReport {
  identity:
    | { kind: 'manual_pain_id'; painId: string }
    | { kind: 'host_observation'; observationId: string };
  painType: 'tool_failure' | 'subagent_error' | 'user_frustration' | 'principle_deviation' | 'unclassified';
  source: string;
  reason: string;
  score?: number;
  origin: PainOrigin;
  correlation: PainCorrelation;
  evidence: PainEvidenceBundle;
  /** Present iff painType === 'principle_deviation' (enforced in the parser). */
  deviationAnchor?: PainDeviationAnchor;
}

// ── Shared invariants and parsers (ONE implementation for write time AND
//    re-entry) ───────────────────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwnString(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && typeof obj[key] === 'string' && (obj[key]).length > 0;
}

/**
 * Sentinel session ids are never real correlations (frozen decision #4).
 * Import this constant instead of re-declaring the set in another module.
 */
export const SENTINEL_SESSION_IDS: ReadonlySet<string> = new Set(['cli', 'unknown']);

export function isSentinelSessionId(value: string): boolean {
  return SENTINEL_SESSION_IDS.has(value);
}

export function parseOrigin(value: unknown): PainOrigin | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'owner_manual') {
    const {channel} = value;
    if (channel === 'openclaw_command' || channel === 'cli_explicit_session' || channel === 'external_cli_unbound'
      || channel === 'codex_explicit_prefix' || channel === 'codex_explicit_agent' || channel === 'workbuddy_explicit_prefix'
      || channel === 'mcp_agent_assisted') {
      return { kind: 'owner_manual', channel };
    }
    return null;
  }
  if (value.kind === 'agent_assisted' && value.channel === 'codex_explicit_agent') {
    return { kind: 'agent_assisted', channel: 'codex_explicit_agent' };
  }
  if (value.kind === 'automatic_hook' && typeof value.source === 'string' && value.source.length > 0) {
    return { kind: 'automatic_hook', source: value.source };
  }
  return null;
}

/**
 * THE correlation parser — used by report validation (write time) and the
 * persisted-payload validator (re-entry) so sentinel rejection and lineage
 * completeness cannot drift between the two.
 */
function parseCorrelation(value: unknown): { value: PainCorrelation; error?: undefined } | { value?: undefined; error: string } {
  if (!isRecord(value)) return { error: 'correlation_invalid' };
  if (value.status === 'unbound') {
    if (value.reason === 'external_cli' || value.reason === 'missing_host_session') {
      return { value: { status: 'unbound', reason: value.reason } };
    }
    return { error: 'correlation_invalid' };
  }
  if (value.status !== 'bound') return { error: 'correlation_invalid' };
  if (value.hostKind === 'openclaw') {
    if (!hasOwnString(value, 'sessionId')) return { error: 'correlation_invalid' };
    if (isSentinelSessionId(value.sessionId as string)) return { error: 'session_sentinel_invalid' };
    const correlation: PainCorrelation = { status: 'bound', hostKind: 'openclaw', sessionId: value.sessionId as string };
    if (typeof value.traceId === 'string') correlation.traceId = value.traceId;
    return { value: correlation };
  }
  if (value.hostKind === 'codex') {
    if (!hasOwnString(value, 'rootSessionId')) return { error: 'codex_lineage_incomplete' };
    if (!hasOwnString(value, 'rolloutIdentity')) return { error: 'codex_lineage_incomplete' };
    if (!hasOwnString(value, 'logicalObservationKey')) return { error: 'codex_lineage_incomplete' };
    if (!hasOwnString(value, 'hostTurnId')) return { error: 'codex_lineage_incomplete' };
    const correlation: PainCorrelation = {
      status: 'bound',
      hostKind: 'codex',
      rootSessionId: value.rootSessionId as string,
      rolloutIdentity: value.rolloutIdentity as string,
      logicalObservationKey: value.logicalObservationKey as string,
      hostTurnId: value.hostTurnId as string,
    };
    if (typeof value.traceId === 'string') correlation.traceId = value.traceId;
    return { value: correlation };
  }
  if (value.hostKind === 'workbuddy') {
    if (!hasOwnString(value, 'sessionId')) return { error: 'workbuddy_lineage_incomplete' };
    if (isSentinelSessionId(value.sessionId as string)) return { error: 'session_sentinel_invalid' };
    const correlation: PainCorrelation = { status: 'bound', hostKind: 'workbuddy', sessionId: value.sessionId as string };
    if (typeof value.generationId === 'string') correlation.generationId = value.generationId;
    if (typeof value.logicalObservationKey === 'string') correlation.logicalObservationKey = value.logicalObservationKey;
    if (typeof value.traceId === 'string') correlation.traceId = value.traceId;
    return { value: correlation };
  }
  return { error: 'correlation_invalid' };
}

const EVIDENCE_UNAVAILABLE_REASONS = [
  'trajectory_unavailable',
  'session_not_found',
  'empty_trajectory',
  'evidence_read_failed',
  'evidence_invalid',
  'not_applicable_unbound',
  // PRI-1283 R3: the evidence existed but its source's consent was revoked —
  // the persisted excerpts were purged by the revocation sweep.
  'source_revoked',
] as const;

type EvidenceUnavailableReason = (typeof EVIDENCE_UNAVAILABLE_REASONS)[number];

function isEvidenceUnavailableReason(value: unknown): value is EvidenceUnavailableReason {
  return (EVIDENCE_UNAVAILABLE_REASONS as readonly unknown[]).includes(value);
}

function parseEvidence(value: unknown): { value: PainEvidenceBundle; error?: undefined } | { value?: undefined; error: string } {
  if (!isRecord(value)) return { error: 'evidence_invalid' };
  if (value.status === 'available') {
    if (!Array.isArray(value.entries) || value.entries.length === 0) return { error: 'evidence_invalid' };
    const entries: IngressEvidenceEntry[] = [];
    for (const entry of value.entries) {
      if (!isRecord(entry)) return { error: 'evidence_invalid' };
      if (entry.kind !== 'behavior_trace' && entry.kind !== 'system_event') return { error: 'evidence_invalid' };
      if (typeof entry.sourceRef !== 'string' || entry.sourceRef.length === 0) return { error: 'evidence_invalid' };
      if (typeof entry.note !== 'string') return { error: 'evidence_invalid' };
      entries.push({ kind: entry.kind, sourceRef: entry.sourceRef, note: entry.note });
    }
    return { value: { status: 'available', entries: entries as [IngressEvidenceEntry, ...IngressEvidenceEntry[]] } };
  }
  const reasons = EVIDENCE_UNAVAILABLE_REASONS;
  if (value.status === 'unavailable' && (reasons as readonly unknown[]).includes(value.reason)) {
    return { value: { status: 'unavailable', reason: value.reason as EvidenceUnavailableReason } };
  }
  return { error: 'evidence_invalid' };
}

/** rc-3/rc-9: a present-but-invalid score is rejected, not silently dropped. */
function parseScore(value: unknown): { score: number | undefined; scoreInvalid?: undefined } | { score: undefined; scoreInvalid: true } {
  if (value === undefined) return { score: undefined };
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    return { score: undefined, scoreInvalid: true };
  }
  return { score: value };
}

/**
 * rc-3: both anchor halves must be present, non-empty strings. Shape only —
 * whether the anchor still resolves to an active/probation principle is a
 * ledger fact checked by the submit capability, not here.
 */
function parseDeviationAnchor(
  value: unknown,
): { value: PainDeviationAnchor; error?: undefined } | { value?: undefined; error: string } {
  if (!isRecord(value)) return { error: 'anchor_invalid' };
  if (!hasOwnString(value, 'principleId')) return { error: 'anchor_invalid' };
  if (!hasOwnString(value, 'principleVersion')) return { error: 'anchor_invalid' };
  return { value: { principleId: value.principleId as string, principleVersion: value.principleVersion as string } };
}

export type PainIngressParseResult =
  | { ok: true; report: PainIngressReport }
  | { ok: false; reasonCode: string; message: string };

/**
 * Validate an untrusted report (parsed JSON / host payload) into a typed
 * PainIngressReport. Fails loud with a structured reasonCode (rc-3); uses
 * the SAME field parsers and invariant as the persisted-payload validator
 * (rc-1/rc-2/rc-3/rc-4).
 */
export function parsePainIngressReport(input: unknown): PainIngressParseResult {
  if (!isRecord(input)) {
    return { ok: false, reasonCode: 'report_invalid', message: 'ingress report must be an object' };
  }
  if (!isRecord(input.identity)) return { ok: false, reasonCode: 'identity_invalid', message: 'identity must be an object' };
  if (input.identity.kind === 'manual_pain_id') {
    if (!hasOwnString(input.identity, 'painId')) return { ok: false, reasonCode: 'identity_invalid', message: 'manual_pain_id requires painId' };
  } else if (input.identity.kind === 'host_observation') {
    if (!hasOwnString(input.identity, 'observationId')) return { ok: false, reasonCode: 'identity_invalid', message: 'host_observation requires observationId' };
  } else {
    return { ok: false, reasonCode: 'identity_invalid', message: 'identity.kind must be manual_pain_id or host_observation' };
  }

  const painTypes = ['tool_failure', 'subagent_error', 'user_frustration', 'principle_deviation', 'unclassified'] as const;
  if (!(painTypes as readonly unknown[]).includes(input.painType)) {
    return { ok: false, reasonCode: 'pain_type_invalid', message: 'painType must be tool_failure | subagent_error | user_frustration | principle_deviation | unclassified' };
  }
  if (!hasOwnString(input, 'source')) return { ok: false, reasonCode: 'source_invalid', message: 'source is required' };
  if (!hasOwnString(input, 'reason')) return { ok: false, reasonCode: 'reason_invalid', message: 'reason is required' };

  const origin = parseOrigin(input.origin);
  if (origin === null) return { ok: false, reasonCode: 'origin_invalid', message: 'origin must be owner_manual{channel}, agent_assisted{channel}, or automatic_hook{source}' };

  const correlation = parseCorrelation(input.correlation);
  if (correlation.error !== undefined) {
    return { ok: false, reasonCode: correlation.error, message: `correlation rejected: ${correlation.error}` };
  }

  const evidence = parseEvidence(input.evidence);
  if (evidence.error !== undefined) {
    return { ok: false, reasonCode: evidence.error, message: `evidence rejected: ${evidence.error}` };
  }

  // rc-3/rc-9: a present-but-invalid score is rejected, not silently dropped.
  const { score, scoreInvalid } = parseScore(input.score);
  if (scoreInvalid) {
    return { ok: false, reasonCode: 'score_invalid', message: 'score must be a number between 0 and 100' };
  }

  // SPEC v0.8 §5.6: the anchor is mandatory for a principle deviation and
  // forbidden for every other pain type — a deviation with no checkable
  // reference is not a reportable deviation.
  let deviationAnchor: PainDeviationAnchor | undefined;
  if (input.deviationAnchor !== undefined) {
    if (input.painType !== 'principle_deviation') {
      return { ok: false, reasonCode: 'anchor_invalid', message: 'deviationAnchor is only allowed when painType is principle_deviation' };
    }
    const anchor = parseDeviationAnchor(input.deviationAnchor);
    if (anchor.error !== undefined) {
      return { ok: false, reasonCode: 'anchor_invalid', message: 'deviationAnchor requires non-empty principleId and principleVersion' };
    }
    deviationAnchor = anchor.value;
  } else if (input.painType === 'principle_deviation') {
    return { ok: false, reasonCode: 'anchor_invalid', message: 'principle_deviation requires deviationAnchor{principleId, principleVersion}' };
  }

  return {
    ok: true,
    report: {
      identity: input.identity as PainIngressReport['identity'],
      painType: input.painType as PainIngressReport['painType'],
      source: input.source as string,
      reason: input.reason as string,
      score,
      origin,
      correlation: correlation.value,
      evidence: evidence.value,
      ...(deviationAnchor ? { deviationAnchor } : {}),
    },
  };
}

/**
 * Origin/correlation combinations the matrix (SPEC §8.2) declares invalid.
 * Shared by evaluatePainIngress (write time) and parsePainIngressV1Payload
 * (re-entry) so an illegal state can never become legal across a
 * persistence round trip. Returns a reasonCode string when invalid, null
 * when the combination is valid.
 */
export function validateOriginCorrelationInvariant(
  origin: PainOrigin,
  correlation: PainCorrelation,
): string | null {
  if (origin.kind === 'agent_assisted') {
    return correlation.status === 'bound' && correlation.hostKind === 'codex'
      ? null
      : 'origin_correlation_mismatch';
  }
  if (origin.kind !== 'owner_manual') return null;
  if (origin.channel === 'external_cli_unbound' && correlation.status === 'bound') {
    return 'origin_correlation_mismatch';
  }
  // MCP has no trustworthy host session identity (SPEC v0.8 §6.6.3).
  if (origin.channel === 'mcp_agent_assisted' && correlation.status === 'bound') {
    return 'origin_correlation_mismatch';
  }
  const requiresBoundCorrelation = origin.channel === 'cli_explicit_session'
    || origin.channel === 'codex_explicit_prefix'
    || origin.channel === 'codex_explicit_agent'
    || origin.channel === 'workbuddy_explicit_prefix';
  if (requiresBoundCorrelation && correlation.status === 'unbound') {
    return 'origin_correlation_mismatch';
  }
  return null;
}

/**
 * P1-1 trust boundary (SPEC §8.2): `origin.kind === 'automatic_hook'` is not
 * proof on its own — the `source` string arrives inside the untrusted payload
 * and could be forged by a caller that is not a host adapter. A hook claim is
 * only honored when the source vocabulary matches the bound host's own hook
 * names: `codex:<hook>` for Codex, `workbuddy:<hook>` for WorkBuddy and
 * `after_tool_call` (the OpenClaw funnel's event name) for OpenClaw. Anything
 * else is not refused outright — it is degraded to `observation_only`, so a
 * forged or mislabeled source can never mint a diagnostic task or an LLM run.
 * Unbound correlations already degrade; the check only changes a BOUND
 * report whose source does not belong to the bound host.
 */
export function isTrustedAutomaticHookSource(
  source: string,
  correlation: PainIngressCorrelationV1,
): boolean {
  if (correlation.status !== 'bound') return false;
  if (correlation.hostKind === 'codex') return source.startsWith('codex:');
  if (correlation.hostKind === 'workbuddy') return source.startsWith('workbuddy:');
  // OpenClaw hook sources are an open detector vocabulary (tool names,
  // 'gate_blocked', 'after_tool_call', ...) emitted only by the plugin's own
  // adapter — there is no fixed whitelist. What is impossible is another
  // host's namespace: a Codex/WorkBuddy-prefixed source on an OpenClaw
  // binding is foreign and untrusted.
  return source.length > 0 && !source.startsWith('codex:') && !source.startsWith('workbuddy:');
}

// ── Persisted painIngress.v1 namespace (SPEC §9) ───────────────────────────

/**
 * The persisted v1 block. Evidence ENTRIES are intentionally not duplicated
 * here — they remain in the legacy top-level `evidence` field; this block
 * records their validated classification only (SPEC §9: one versioned
 * namespace for the rev-2 facts, legacy fields stay authoritative for
 * their own consumers).
 */
export interface PainIngressV1Payload {
  version: typeof PAIN_INGRESS_PAYLOAD_VERSION;
  origin: PainIngressOriginV1;
  correlation: PainIngressCorrelationV1;
  evidenceClass: PainIngressEvidenceClassV1;
  /**
   * PRI-1260: a session association VERIFIED at submit time against the
   * workspace's own authorized trajectory store. This is NOT a correlation
   * binding (the frozen origin/correlation invariant for
   * `mcp_agent_assisted` stays unbound) — it records that the claimed host
   * session resolved in this workspace, and licenses the top-level
   * `sessionIdHint` the authorized trajectory reader consumes. Absent on all
   * historical rows and on submissions with no verified claim.
   */
  verifiedHostSession?: { status: 'verified'; sessionId: string; submissionTurnId?: string; targetTurnId?: string };
  /**
   * PRI-1274 r2b (devin finding 0001): the caller's EXPLICIT target turn,
   * shape-validated but NOT host-verified, persisted when the submission
   * could not bind a session (no trusted `_meta`). The PostToolUse receipt
   * recovery re-reads it after binding the host-authoritative session and
   * honors it as the target — an explicit earlier turn is never replaced by
   * the submission turn. Absent when the caller omitted a target; NEVER
   * written on the verified path (verifiedHostSession.targetTurnId is the
   * authority there).
   */
  requestedTargetTurnId?: string;
}

export type PainIngressV1ParseResult =
  | { ok: true; payload: PainIngressV1Payload }
  | { ok: false; reasonCode: string };

/**
 * Persisted mirror of the write-time evidence bundle classification
 * (PainEvidenceBundle). `available` requires entryCount >= 1 — the same
 * invariant the write-time bundle enforces (a non-empty entries tuple), so
 * an "available with zero entries" state can never pass here.
 */
function parseEvidenceClass(value: unknown): PainIngressEvidenceClassV1 | null {
  if (!isRecord(value)) return null;
  if (value.status === 'available') {
    if (Object.hasOwn(value, 'entryCount') && typeof value.entryCount === 'number' && Number.isInteger(value.entryCount) && value.entryCount >= 1) {
      return { status: 'available', entryCount: value.entryCount };
    }
    return null;
  }
  if (value.status === 'unavailable' && isEvidenceUnavailableReason(value.reason)) {
    return { status: 'unavailable', reason: value.reason };
  }
  return null;
}

/**
 * Runtime validation of an untrusted persisted painIngress block
 * (rc-1/rc-2/rc-3). Shares parseOrigin/parseCorrelation and the
 * origin/correlation invariant with the write-time evaluator, so sentinel
 * sessions, incomplete Codex lineage and impossible combinations are
 * rejected identically at write time and on re-entry.
 */
export function parsePainIngressV1Payload(value: unknown): PainIngressV1ParseResult {
  if (!isRecord(value)) return { ok: false, reasonCode: 'ingress_payload_invalid' };
  if (value.version !== PAIN_INGRESS_PAYLOAD_VERSION) return { ok: false, reasonCode: 'ingress_payload_version_unsupported' };
  const origin = parseOrigin(value.origin);
  if (origin === null) return { ok: false, reasonCode: 'ingress_origin_invalid' };
  const correlation = parseCorrelation(value.correlation);
  if (correlation.error !== undefined) return { ok: false, reasonCode: correlation.error };
  const evidenceClass = parseEvidenceClass(value.evidenceClass);
  if (evidenceClass === null) return { ok: false, reasonCode: 'ingress_evidence_class_invalid' };
  const invariantViolation = validateOriginCorrelationInvariant(origin, correlation.value);
  if (invariantViolation !== null) return { ok: false, reasonCode: invariantViolation };
  // PRI-1260: optional verified association — absent on historical rows; a
  // PRESENT but malformed one fails closed like every other field (rc-3).
  // PRI-1274 (B1): submissionTurnId and targetTurnId are validated
  // INDEPENDENTLY — a trusted session may carry only the submission turn
  // (target evidence is a separate, later concern) or only a target clue.
  // Historical rows always carry both or neither, so this widening accepts
  // strictly more of what the writer produces and nothing else.
  let verifiedHostSession: PainIngressV1Payload['verifiedHostSession'];
  if (value.verifiedHostSession !== undefined) {
    const candidate = value.verifiedHostSession;
    if (!isRecord(candidate) || candidate.status !== 'verified' || typeof candidate.sessionId !== 'string'
      || candidate.sessionId.trim().length === 0 || isSentinelSessionId(candidate.sessionId)) {
      return { ok: false, reasonCode: 'ingress_verified_session_invalid' };
    }
    const { submissionTurnId, targetTurnId } = candidate;
    const submissionTurnValid = submissionTurnId === undefined
      || (typeof submissionTurnId === 'string' && submissionTurnId.trim().length > 0 && submissionTurnId.length <= 200);
    const targetTurnValid = targetTurnId === undefined
      || (typeof targetTurnId === 'string' && targetTurnId.trim().length > 0 && targetTurnId.length <= 200);
    if (!submissionTurnValid || !targetTurnValid) {
      return { ok: false, reasonCode: 'ingress_verified_session_invalid' };
    }
    verifiedHostSession = {
      status: 'verified', sessionId: candidate.sessionId,
      ...(submissionTurnId === undefined ? {} : { submissionTurnId }),
      ...(targetTurnId === undefined ? {} : { targetTurnId }),
    };
  }
  // PRI-1274 r2b: the unverified explicit-target hint — same shape rule as
  // the verified turn ids; a PRESENT but malformed one fails closed (rc-3),
  // it is never silently dropped.
  let requestedTargetTurnId: string | undefined;
  if (value.requestedTargetTurnId !== undefined) {
    const hint = value.requestedTargetTurnId;
    if (typeof hint !== 'string' || hint.trim().length === 0 || hint.length > 200) {
      return { ok: false, reasonCode: 'ingress_requested_target_turn_invalid' };
    }
    requestedTargetTurnId = hint;
  }
  return { ok: true, payload: {
    version: PAIN_INGRESS_PAYLOAD_VERSION, origin, correlation: correlation.value, evidenceClass,
    ...(verifiedHostSession !== undefined ? { verifiedHostSession } : {}),
    ...(requestedTargetTurnId !== undefined ? { requestedTargetTurnId } : {}),
  } };
}

/**
 * Derive the legacy provenance from validated rev-2 facts (SPEC §8.3).
 * Adapters do not supply provenance independently; this is the one
 * derivation shared by writers and re-entry validation.
 */
export function deriveProvenanceFromIngressFacts(
  origin: PainIngressOriginV1,
  correlation: PainIngressCorrelationV1,
): PainProvenance {
  if (origin.kind === 'automatic_hook') return 'automatic_hook';
  if (origin.kind === 'agent_assisted') return 'agent_reported_owner_approved';
  // Agent observed the behaviour, Owner authorized the submission
  // (SPEC v0.8 §6.6.3). This is NOT "Owner reported": the Owner did not
  // observe the behaviour and must never be shown as its author.
  if (origin.channel === 'mcp_agent_assisted') return 'agent_reported_owner_approved';
  if (correlation.status === 'bound') return 'host_context_bound';
  return 'owner_reported_no_host_trace';
}

/**
 * Re-entry consistency check between the nested v1 block and the legacy
 * top-level fields produced by the same builder (SPEC §9, §12.2.4).
 * Returns null when consistent; a reasonCode string otherwise.
 *
 * Coverage (review blocker 2 closure): every dimension of the
 * nested/top-level contract is asserted — provenance, host session id,
 * evidence count, evidence availability class, and host binding
 * state. A v1 block with unavailable evidence cannot coexist with
 * legacy top-level entries; an unbound v1 block cannot coexist with
 * a legacy sessionIdHint.
 */
export function checkIngressTopLevelConsistency(input: {
  payload: PainIngressV1Payload;
  topLevelProvenance: unknown;
  topLevelSessionIdHint: unknown;
  topLevelEvidenceCount: number;
}): string | null {
  const { payload, topLevelProvenance, topLevelSessionIdHint, topLevelEvidenceCount } = input;

  const expectedProvenance = deriveProvenanceFromIngressFacts(payload.origin, payload.correlation);
  const actualProvenance = typeof topLevelProvenance === 'string' ? normalizePainProvenance(topLevelProvenance) : undefined;
  if (actualProvenance !== expectedProvenance) {
    return 'ingress_payload_mismatch:provenance';
  }

  // Unbound v1 must not coexist with a non-empty top-level session hint
  // (the host would have inferred a real binding at write time) — EXCEPT when
  // the write time recorded a PRI-1260 VERIFIED host-session association: the
  // hint then names exactly that verified session, and the reader feeding the
  // diagnosis from it is the association's whole purpose.
  if (payload.correlation.status === 'unbound') {
    const hintPresent = topLevelSessionIdHint !== null && topLevelSessionIdHint !== undefined && topLevelSessionIdHint !== '';
    if (payload.verifiedHostSession !== undefined) {
      if (topLevelSessionIdHint !== payload.verifiedHostSession.sessionId) {
        return 'ingress_payload_mismatch:verified_session_hint';
      }
    } else if (hintPresent) {
      return 'ingress_payload_mismatch:unbound_session_hint';
    }
  }

  // Bound v1 (OpenClaw) → the host and the v1 must agree on the session id.
  if (payload.correlation.status === 'bound' && payload.correlation.hostKind === 'openclaw') {
    if (topLevelSessionIdHint !== payload.correlation.sessionId) {
      return 'ingress_payload_mismatch:session';
    }
  }

  // evidenceClass ↔ top-level evidence count: an unavailable v1 cannot
  // coexist with legacy entries; an available v1 must match the count.
  if (payload.evidenceClass.status === 'unavailable') {
    if (topLevelEvidenceCount !== 0) {
      return 'ingress_payload_mismatch:unavailable_evidence_count';
    }
  } else {
    if (payload.evidenceClass.entryCount !== topLevelEvidenceCount) {
      return 'ingress_payload_mismatch:evidence_count';
    }
  }

  return null;
}

// ── Requested target-turn id normalization (PRI-1274 review round 2, I) ─────

export type NormalizedTargetTurnId =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: 'empty' | 'too_long' | 'control_chars' };

/**
 * The ONE normalization rule for a requested target-turn identifier (directive
 * I1), shared by the submit capability (persist-time, I2) and the receipt
 * recovery (historical read, I3): outer whitespace is trimmed (a whitespace-
 * only value is "no target"), the length bound matches the host-id contract
 * (200), and control characters (C0/C1) are refused. Case and inner bytes are
 * NEVER altered — a turn id is an opaque host identifier, not text to munge.
 */
export function normalizeRequestedTargetTurnId(value: unknown): NormalizedTargetTurnId {
  if (typeof value !== 'string') return { ok: false, reason: 'empty' };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > 200) return { ok: false, reason: 'too_long' };
  // eslint-disable-next-line no-control-regex -- C0 (U+0000–U+001F) and C1 (U+007F–U+009F) are exactly what is rejected here.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return { ok: false, reason: 'control_chars' };
  return { ok: true, value: trimmed };
}
