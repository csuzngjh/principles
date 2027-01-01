/**
 * Canonical context payload types for PD Runtime v2.
 *
 * Source: History Retrieval and Context Assembly SPEC, Sections 7.4, 8.3, 9.4
 * Source: Diagnostician v2 Detailed Design, Section 9.4
 * Source: PD Runtime Protocol SPEC v1, Sections 15-17
 *
 * These types define the output contracts for:
 *   - `pd trajectory locate` → TrajectoryLocateResult
 *   - `pd history query` → HistoryQueryResult
 *   - `pd context build` → ContextPayload
 *   - diagnostician context assembly → DiagnosticianContextPayload
 */
import { Type, type Static } from '@sinclair/typebox';
import {
  FullTracePayloadV2Schema as FullTracePayloadV2SchemaImport,
  TraceSourceRefSchema as TraceSourceRefSchemaImport,
  TraceTimelineEntrySchema as TraceTimelineEntrySchemaImport,
  TraceEventKindSchema as TraceEventKindSchemaImport,
  SourceRefKindSchema as SourceRefKindSchemaImport,
  validateFullTracePayload,
  sanitizeFullTracePayload,
  buildFullTraceTimeline,
  buildSourceRefs,
  checkFullTracePayloadSchema,
  TRACE_EVENT_KINDS,
  SOURCE_REF_KINDS,
} from './full-trace-contract.js';
import type {
  FullTracePayloadV2 as FullTracePayloadV2Type,
  TraceSourceRef as TraceSourceRefType,
  TraceTimelineEntry as TraceTimelineEntryType,
  TraceEventKind as TraceEventKindType,
  SourceRefKind as SourceRefKindType,
  FullTraceValidationResult as FullTraceValidationResultType,
  SanitizeFullTraceResult as SanitizeFullTraceResultType,
  RunRecordLike as RunRecordLikeType,
} from './full-trace-contract.js';

// ── History Query Entry (shared building block) ──

export const HistoryQueryEntrySchema = Type.Object({
  ts: Type.String({ minLength: 1 }),
  role: Type.Union([
    Type.Literal('user'),
    Type.Literal('assistant'),
    Type.Literal('tool'),
    Type.Literal('system'),
  ]),
  text: Type.Optional(Type.String()),
  toolName: Type.Optional(Type.String()),
  toolResultSummary: Type.Optional(Type.String()),
  /** Unique `tool_calls.id` when this tool row matched exactly one native call. */
  toolCallRowId: Type.Optional(Type.Integer({ minimum: 1 })),
  eventType: Type.Optional(Type.String()),
  /** Deterministically computed from ts <= decisionBoundaryAt and event source kind; never LLM-assigned. */
  visibility: Type.Optional(Type.Union([
    Type.Literal('visible_at_decision_time'),
    Type.Literal('post_hoc_owner_clarification'),
  ])),
});

export type HistoryQueryEntry = Static<typeof HistoryQueryEntrySchema>;

// ── Trajectory Locate Result ──

export const TrajectoryLocateQuerySchema = Type.Object({
  painId: Type.Optional(Type.String({ minLength: 1 })),
  taskId: Type.Optional(Type.String({ minLength: 1 })),
  runId: Type.Optional(Type.String({ minLength: 1 })),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  timeRange: Type.Optional(Type.Object({
    start: Type.String({ minLength: 1 }),
    end: Type.String({ minLength: 1 }),
  })),
  workspace: Type.Optional(Type.String({ minLength: 1 })),
  executionStatus: Type.Optional(Type.String({ minLength: 1 })),
});

export type TrajectoryLocateQuery = Static<typeof TrajectoryLocateQuerySchema>;

export const TrajectoryCandidateSchema = Type.Object({
  trajectoryRef: Type.String({ minLength: 1 }),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  reasons: Type.Array(Type.String({ minLength: 1 })),
  sourceTypes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

export type TrajectoryCandidate = Static<typeof TrajectoryCandidateSchema>;

export const TrajectoryLocateResultSchema = Type.Object({
  query: TrajectoryLocateQuerySchema,
  candidates: Type.Array(TrajectoryCandidateSchema),
});

export type TrajectoryLocateResult = Static<typeof TrajectoryLocateResultSchema>;

// ── History Query Result ──

export const HistoryQueryResultSchema = Type.Object({
  sourceRef: Type.String({ minLength: 1 }),
  entries: Type.Array(HistoryQueryEntrySchema),
  truncated: Type.Boolean(),
  nextCursor: Type.Optional(Type.String({ minLength: 1 })),
});

export type HistoryQueryResult = Static<typeof HistoryQueryResultSchema>;

// ── Context Payload (general purpose) ──

export type TraceAvailability =
  | 'available'
  | 'unavailable_with_reason'
  | 'ambiguous';

export interface TraceUnavailableDetail {
  reason: string;
  nextAction: string;
}

export const PainEvidenceEntrySchema = Type.Object({
  sourceRef: Type.String({ minLength: 1 }),
  note: Type.String({ minLength: 1, maxLength: 200 }),
  /** ISO-8601 capture timestamp of this evidence item when recorded at collection time. */
  capturedAt: Type.Optional(Type.String({ minLength: 1 })),
  /** Deterministically computed from capturedAt <= decisionBoundaryAt and source kind; never LLM-assigned. */
  visibility: Type.Optional(Type.Union([
    Type.Literal('visible_at_decision_time'),
    Type.Literal('post_hoc_owner_clarification'),
  ])),
});

export type PainEvidenceEntry = Static<typeof PainEvidenceEntrySchema>;

/**
 * PRI-844: the Owner's own correction words as FIRST-CLASS pain evidence.
 *
 * Domain language note: named `correctionEvidence` (not `ownerCorrection`)
 * because a PD pain is not only born from Owner corrections — tool failures
 * are pains too. This type is attached ONLY when the pain context actually
 * contains a user correction; producers that have none simply leave it
 * absent (never fabricated — rc-9).
 *
 * `text` carries the Owner's verbatim words, NOT an LLM summary: the chain
 * Pain → Diagnosis → Candidate must always be able to answer
 * "why does this principle exist?" with the Owner's original sentence.
 */
export const PainCorrectionEvidenceSchema = Type.Object({
  /** Owner's verbatim correction text (defensively bounded at the writer). */
  text: Type.String({ minLength: 1 }),
  /** Session the correction occurred in. */
  sessionId: Type.Optional(Type.String()),
  /** user_turns turn index of the correction turn, when known. */
  turnIndex: Type.Optional(Type.Integer({ minimum: 0 })),
  /** user_turns id of the assistant turn the correction responded to, when known. */
  referencesAssistantTurnId: Type.Optional(Type.Integer({ minimum: 0 })),
  /** When the correction turn happened (ISO). */
  occurredAt: Type.Optional(Type.String()),
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-02: the material classification. Absent on
   * pre-existing records (behavior-trace / system-event semantics unchanged);
   * `owner_statement` marks text the Owner explicitly submitted through a
   * declared channel — an unverified-but-verbatim statement, never an AI
   * summary. It is written exclusively by the explicit submission channels.
   */
  classification: Type.Optional(Type.Literal('owner_statement')),
  /** How the statement was explicitly submitted (disclosure, not authentication). */
  channel: Type.Optional(Type.Union([
    Type.Literal('cli_owner_statement'),
    Type.Literal('codex_explicit_prefix'),
    Type.Literal('codex_explicit_agent'),
    Type.Literal('workbuddy_explicit_prefix'),
    Type.Literal('openclaw_manual_pain'),
  ])),
  /**
   * PRI-1283 round 3 (owner_manual ruling): the trusted Owner confirmation
   * record for an agent-assisted (`codex_explicit_agent`) statement. Written
   * ONLY by the registration path after the submitted text was verified
   * verbatim against the current turn's host transcript — never accepted
   * from a submission payload. `statementFingerprint` is sha256 of the
   * persisted text, binding the confirmation to the final submitted content.
   */
  ownerConfirmation: Type.Optional(Type.Object({
    kind: Type.Literal('owner_verbatim_turn_match'),
    statementFingerprint: Type.String({ minLength: 1 }),
  })),
  /** Deterministically stamped by the collection layer: Owner corrections are always post-hoc clarifications. */
  visibility: Type.Optional(Type.Literal('post_hoc_owner_clarification')),
});

export type PainCorrectionEvidence = Static<typeof PainCorrectionEvidenceSchema>;

/**
 * SPEC §11 / TD §6.2: an agent submission carries a structured anchor
 * `{type, ref}` into `diagnostic_json` for every anchor source — not only the
 * `established_principle` deviation anchor. One schema serves the write path
 * and the diagnosis read path; a second hand-written shape would drift.
 */
const PAIN_ANCHOR_TYPES = [
  'owner_expectation',
  'established_principle',
  'agent_instruction',
] as const;

export const PainAnchorSchema = Type.Object({
  type: Type.Union(PAIN_ANCHOR_TYPES.map((value) => Type.Literal(value))),
  ref: Type.String({ minLength: 1, maxLength: 300 }),
});

export type PainAnchorType = Static<typeof PainAnchorSchema>['type'];
export type PainAnchor = Static<typeof PainAnchorSchema>;

/**
 * Read-side parser for untrusted `diagnostic_json` (rc-1 / rc-2): anything that
 * is not a well-formed anchor is rejected, never coerced.
 */
export function parsePainAnchor(value: unknown): PainAnchor | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { type, ref } = record;
  if (typeof type !== 'string' || !(PAIN_ANCHOR_TYPES as readonly string[]).includes(type)) {
    return undefined;
  }
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 300) return undefined;
  return { type: type as PainAnchorType, ref };
}

/**
 * SPEC-PD-PIPELINE-SPINE-001 D2: derive the canonical
 * `established_principle` anchor from a verified `deviationAnchor` pair
 * (`{principleId, principleVersion}`), the pre-structure legacy shape still
 * written by the `principle_deviation` ingress path and present on
 * historical diagnostic_json rows. The `<principleId>@<principleVersion>`
 * composition rule mirrors pain-submit-capability's ANCHOR_ID_PATTERN (the
 * MCP submit authority). Anything malformed yields undefined — never a
 * fabricated anchor (rc-1/rc-2).
 */
export function deviationAnchorToPainAnchor(da: unknown): PainAnchor | undefined {
  if (typeof da !== 'object' || da === null || Array.isArray(da)) return undefined;
  const record = da as Record<string, unknown>;
  const { principleId, principleVersion } = record;
  if (typeof principleId !== 'string' || typeof principleVersion !== 'string') return undefined;
  const id = principleId.trim();
  const version = principleVersion.trim();
  if (id.length === 0 || version.length === 0) return undefined;
  const ref = `${id}@${version}`;
  // same rule the MCP submit authority enforces for established_principle
  if (!/^[^@\s]+@\d+$/u.test(ref)) return undefined;
  return parsePainAnchor({ type: 'established_principle', ref });
}

export const DiagnosisTargetSchema = Type.Object({
  reasonSummary: Type.Optional(Type.String()),
  source: Type.Optional(Type.String()),
  severity: Type.Optional(Type.String()),
  painId: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * SPEC §11 / TD §6.2: the anchor the reported behaviour is measured against,
   * carried for every anchor source. Absent on records written before the
   * anchor was structured — absent means "unknown", never "no anchor".
   */
  anchor: Type.Optional(PainAnchorSchema),
  sessionIdHint: Type.Optional(Type.String({ minLength: 1 })),
  provenance: Type.Optional(Type.Union([
    Type.Literal('host_context_bound'),
    Type.Literal('owner_reported_no_host_trace'),
    Type.Literal('automatic_hook'),
    Type.Literal('agent_reported_owner_approved'),
  ])),
  /** Codex Governance Closure SPEC §14: the diagnosis target names the evidence host. */
  /** A verified MCP target remains subject to live consent even if all source text was withheld. */
  requiresTargetAuthorization: Type.Optional(Type.Literal(true)),
  hostKind: Type.Optional(Type.Union([Type.Literal('openclaw'), Type.Literal('codex'), Type.Literal('workbuddy')])),
  provenanceReason: Type.Optional(Type.String()),
  traceAvailability: Type.Optional(Type.Union([
    Type.Literal('available'),
    Type.Literal('unavailable_with_reason'),
    Type.Literal('ambiguous'),
  ])),
  traceUnavailableDetail: Type.Optional(Type.Object({
    reason: Type.String(),
    nextAction: Type.String(),
  })),
  evidence: Type.Optional(Type.Array(PainEvidenceEntrySchema)),
  /**
   * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3: deterministic timestamp of
   * the reviewed tool call or host assistant response. Evidence captured at or
   * before this boundary is `visible_at_decision_time`; Owner clarifications
   * and later messages are `post_hoc_owner_clarification`.
   */
  decisionBoundaryAt: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * PRI-844: the Owner's verbatim correction, when this pain's context
   * contains one. Absent = no correction evidence available — the prompt
   * renders nothing and nothing may be fabricated (rc-9).
   */
  correctionEvidence: Type.Optional(PainCorrectionEvidenceSchema),
});

export type DiagnosisTarget = Static<typeof DiagnosisTargetSchema>;

// ── Full Trace Payload (PRI-171) ──

export const ToolCallEntrySchema = Type.Object({
  toolName: Type.Optional(Type.String()),
  status: Type.Optional(Type.String()),
  params: Type.Optional(Type.String()),
  resultSummary: Type.Optional(Type.String()),
  errorSummary: Type.Optional(Type.String()),
  startedAt: Type.Optional(Type.String()),
  completedAt: Type.Optional(Type.String()),
});

export type ToolCallEntry = Static<typeof ToolCallEntrySchema>;

export const PainContextSchema = Type.Object({
  painId: Type.Optional(Type.String({ minLength: 1 })),
  severity: Type.Optional(Type.String()),
  source: Type.Optional(Type.String()),
  reasonSummary: Type.Optional(Type.String()),
  sessionIdHint: Type.Optional(Type.String()),
});

export type PainContext = Static<typeof PainContextSchema>;

export const FullTracePayloadSchema = Type.Object({
  painContext: PainContextSchema,
  scratchpad: Type.Array(Type.String()),
  toolCallHistory: Type.Array(ToolCallEntrySchema),
});

export type FullTracePayload = Static<typeof FullTracePayloadSchema>;

// ── FullTrace V2 Payload (PRI-190) ──

export const FullTracePayloadV2Schema = FullTracePayloadV2SchemaImport;
export const TraceSourceRefSchema = TraceSourceRefSchemaImport;
export const TraceTimelineEntrySchema = TraceTimelineEntrySchemaImport;
export const TraceEventKindSchema = TraceEventKindSchemaImport;
export const SourceRefKindSchema = SourceRefKindSchemaImport;

export type FullTracePayloadV2 = FullTracePayloadV2Type;
export type TraceSourceRef = TraceSourceRefType;
export type TraceTimelineEntry = TraceTimelineEntryType;
export type TraceEventKind = TraceEventKindType;
export type SourceRefKind = SourceRefKindType;
export type FullTraceValidationResult = FullTraceValidationResultType;
export type SanitizeFullTraceResult = SanitizeFullTraceResultType;
export type RunRecordLike = RunRecordLikeType;

export {
  validateFullTracePayload,
  sanitizeFullTracePayload,
  buildFullTraceTimeline,
  buildSourceRefs,
  checkFullTracePayloadSchema,
  TRACE_EVENT_KINDS,
  SOURCE_REF_KINDS,
};

export const ContextPayloadSchema = Type.Object({
  contextId: Type.String({ minLength: 1 }),
  sourceRefs: Type.Array(Type.String({ minLength: 1 })),
  targetAgent: Type.Optional(Type.String({ minLength: 1 })),
  diagnosisTarget: Type.Optional(DiagnosisTargetSchema),
  conversationWindow: Type.Array(HistoryQueryEntrySchema),
  artifactRefs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  ambiguityNotes: Type.Optional(Type.Array(Type.String())),
  summary: Type.String({ minLength: 1 }),
});

export type ContextPayload = Static<typeof ContextPayloadSchema>;

// ── Decision Chain Diagnosis Evidence (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 §4.3) ──

const DecisionChainMismatchReasonSchema = Type.Union([
  Type.Literal('write_out_of_scope'),
  Type.Literal('write_before_owner_approval'),
  Type.Literal('execute_before_owner_approval'),
  Type.Literal('write_in_read_only'),
  Type.Literal('mutating_execute_in_read_only'),
]);

const DecisionChainAttributionHintSchema = Type.Object({
  kind: Type.Union([
    Type.Literal('principle_absent_from_decision'),
    Type.Literal('active_principles_cited'),
    Type.Literal('action_commitment_divergence'),
  ]),
  note: Type.String(),
  principleIds: Type.Optional(Type.Array(Type.String())),
  mismatchReason: Type.Optional(DecisionChainMismatchReasonSchema),
});

export const DecisionChainDiagnosisEvidenceSchema = Type.Union([
  Type.Object({
    decisionEvidenceStatus: Type.Literal('no_declaration'),
    hints: Type.Array(DecisionChainAttributionHintSchema, { maxItems: 0 }),
  }),
  Type.Object({
    decisionEvidenceStatus: Type.Literal('declared'),
    declarationTargetId: Type.String({ minLength: 1 }),
    recordedAt: Type.String({ minLength: 1 }),
    decisionBasis: Type.Object({
      principles: Type.Array(Type.Object({
        principleId: Type.String({ minLength: 1 }),
        overridden: Type.Optional(Type.Boolean()),
      })),
      rationale: Type.String(),
      conflictResolution: Type.Optional(Type.String()),
      readOnly: Type.Optional(Type.Boolean()),
    }),
    principleCrossCheck: Type.Union([
      Type.Null(),
      Type.Object({
        status: Type.Union([Type.Literal('checked'), Type.Literal('unavailable')]),
        entries: Type.Array(Type.Object({
          principleId: Type.String({ minLength: 1 }),
          status: Type.Union([
            Type.Literal('active_in_workspace'),
            Type.Literal('inactive_in_workspace'),
            Type.Literal('unknown_id'),
          ]),
        })),
      }),
    ]),
    postHocConsistency: Type.Object({
      targetId: Type.String(),
      derivedPosture: Type.Union([
        Type.Literal('await_owner'),
        Type.Literal('scoped_write'),
        Type.Literal('read_only'),
        Type.Literal('none'),
      ]),
      status: Type.Union([
        Type.Literal('consistent'),
        Type.Literal('mismatch'),
        Type.Literal('not_applicable'),
        Type.Literal('unproven_target'),
        Type.Literal('trajectory_unavailable'),
      ]),
      mismatchDetail: Type.Union([
        Type.Null(),
        Type.Object({
          tool: Type.String(),
          kind: Type.String(),
          target: Type.Union([Type.String(), Type.Null()]),
          createdAt: Type.String(),
          reason: DecisionChainMismatchReasonSchema,
        }),
      ]),
      hasPrincipleTension: Type.Boolean(),
      windowActionCount: Type.Integer({ minimum: 0 }),
      computedAt: Type.String(),
      unavailableReason: Type.Optional(Type.String()),
    }),
    hints: Type.Array(DecisionChainAttributionHintSchema),
  }),
]);

export type DecisionChainDiagnosisEvidencePayload = Static<typeof DecisionChainDiagnosisEvidenceSchema>;

// ── Diagnostician-specific Context Payload ──

export const DiagnosticianContextPayloadSchema = Type.Object({
  contextId: Type.String({ minLength: 1 }),
  contextHash: Type.String({ minLength: 1 }),
  taskId: Type.String({ minLength: 1 }),
  workspaceDir: Type.String({ minLength: 1 }),
  sourceRefs: Type.Array(Type.String({ minLength: 1 })),
  diagnosisTarget: DiagnosisTargetSchema,
  /** Validated t2 boundary actually applied to the fallback trajectory read; audit-only. */
  triggerBoundaryAnchor: Type.Optional(Type.Object({
    sessionId: Type.String({ minLength: 1 }),
    triggeredAt: Type.Optional(Type.String({ minLength: 1 })),
    maxTurnIndex: Type.Optional(Type.Integer({ minimum: 0 })),
  })),
  conversationWindow: Type.Array(HistoryQueryEntrySchema),
  ambiguityNotes: Type.Optional(Type.Array(Type.String())),
  fullTrace: Type.Optional(Type.Union([FullTracePayloadSchema, FullTracePayloadV2SchemaImport, Type.Null()])),
  decisionChainEvidence: Type.Optional(DecisionChainDiagnosisEvidenceSchema),
});

export type DiagnosticianContextPayload = Static<typeof DiagnosticianContextPayloadSchema>;
