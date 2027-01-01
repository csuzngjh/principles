/**
 * SQLite implementation of ContextAssembler.
 *
 * Composes TaskStore + HistoryQuery + RunStore to assemble
 * DiagnosticianContextPayload from PD-owned retrieval results.
 *
 * Generates UUIDv4 contextId and SHA-256 contextHash for payload identity.
 * Produces template-generated ambiguityNotes for data quality issues.
 * Validates output with TypeBox Value.Check() before returning.
 */
import { resolvePersistedBehaviorTarget } from '../../behavior-target-provenance.js';
import { isGovernanceSourceRef } from '../../source-material-authorization.js';
import { randomUUID, createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import type { TaskStore } from '../task/task-store.js';
import type { RunStore } from '../run/run-store.js';
import type { HistoryQuery } from '../history/history-query.js';
import type { ContextAssembler } from './context-assembler.js';
import type { SourceTraceLocator } from '../trajectory/source-trace-locator.js';
import type { TrajectoryTurnReader } from './trajectory-turn-reader.js';
import {
  type DiagnosticianContextPayload,
  type DiagnosisTarget,
  type FullTracePayloadV2,
  type PainEvidenceEntry,
  type PainCorrectionEvidence,
  type TraceTimelineEntry,
  DecisionChainDiagnosisEvidenceSchema,
  DiagnosticianContextPayloadSchema,
  validateFullTracePayload,
  sanitizeFullTracePayload,
  buildFullTraceTimeline,
  buildSourceRefs,
} from '../../context-payload.js';
import { deviationAnchorToPainAnchor, parsePainAnchor, type HistoryQueryEntry } from '../../context-payload.js';
import type { TaskRecord, DiagnosticianTaskRecord } from '../../task-status.js';
import type { RunRecord } from '../../runtime-protocol.js';
import { PDRuntimeError } from '../../error-categories.js';
import { MAX_EVIDENCE_ENTRIES, MAX_EVIDENCE_NOTE_CHARS } from '../../pain-signal-bridge.js';
import { sanitizeString } from '../../evidence-sanitizer.js';
import { DEFAULT_PROMPT_BUILDER_LIMITS } from '../../diagnostician-prompt-builder.js';
import { readPromotedEvidenceWindow } from './promoted-evidence-reader.js';
import {
  denyAllSourceMaterialAuthorization,
  filterEvidenceByAuthorization,
  isOwnerManualCorrectionEvidence,
  type SourceMaterialAuthorizationPort,
  type SourceMaterialHostKind,
} from '../../source-material-authorization.js';
import {
  classifyEvidenceVisibility,
  isPersistedBoundaryCorroborated,
  parseIsoTimestampMs,
  resolveHostDecisionBoundary,
  type HostTimelineEvent,
  type HostTimelineEventKind,
} from '../../internalization/formation-context.js';

// A serialized prompt-context label, not a StoreEventEmitter telemetry event.
const SEALED_MCP_TARGET_EXCERPT_CONTEXT_TYPE = 'sealed_mcp_target_excerpt' as const;

const PAIN_PROVENANCE_VALUES = ['host_context_bound', 'owner_reported_no_host_trace', 'automatic_hook'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTriggerBoundaryAnchor(
  dt: DiagnosticianTaskRecord,
  task: TaskRecord,
): { sessionId?: string; triggeredAt?: string; maxTurnIndex?: number } | undefined {
  let diag: Record<string, unknown> | undefined;
  if (isRecord(task.diagnosticJson)) {
    diag = task.diagnosticJson;
  } else if (typeof task.diagnosticJson === 'string' && task.diagnosticJson.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(task.diagnosticJson);
      if (isRecord(parsed)) diag = parsed;
    } catch {
      diag = undefined;
    }
  }
  const record: unknown = dt;
  const candidate = (isRecord(record) && isRecord(record.triggerBoundaryAnchor))
    ? record.triggerBoundaryAnchor
    : (diag && isRecord(diag.trigger_boundary_anchor))
      ? diag.trigger_boundary_anchor
      : (diag && isRecord(diag.triggerBoundaryAnchor))
        ? diag.triggerBoundaryAnchor
        : undefined;
  if (candidate === undefined) return undefined;
  const sessionId = typeof candidate.sessionId === 'string' && candidate.sessionId.trim().length > 0
    ? candidate.sessionId
    : undefined;
  const triggeredAt = typeof candidate.triggeredAt === 'string' && parseIsoTimestampMs(candidate.triggeredAt) !== null
    ? candidate.triggeredAt
    : undefined;
  const maxTurnIndex = typeof candidate.maxTurnIndex === 'number' && Number.isSafeInteger(candidate.maxTurnIndex) && candidate.maxTurnIndex >= 0
    ? candidate.maxTurnIndex
    : undefined;
  if (triggeredAt === undefined && maxTurnIndex === undefined) return undefined;
  return { ...(sessionId !== undefined ? { sessionId } : {}), ...(triggeredAt !== undefined ? { triggeredAt } : {}), ...(maxTurnIndex !== undefined ? { maxTurnIndex } : {}) };
}

function isPainProvenance(value: unknown): value is (typeof PAIN_PROVENANCE_VALUES)[number] {
  return typeof value === 'string' && (PAIN_PROVENANCE_VALUES as readonly string[]).includes(value);
}

/**
 * PRI-1283 R2 (review round 2, directive B): correction evidence channel →
 * the host whose consent governs the statement. Owner-authored statements
 * (owner_manual — a direct Owner channel, or an agent-assisted channel with
 * a bound Owner confirmation record) are Owner acts, not conversation
 * ingestion — they are NOT governed by the conversation-ingestion ledger and
 * survive a revocation (classification via the shared core helper so sweep /
 * recall / assembler / console / admission apply ONE judgment). A
 * `codex_explicit_agent` record WITHOUT a bound confirmation is
 * Agent-derived and stays governed (it maps back to the codex host below).
 * Channel-less legacy records of a codex/workbuddy task remain governed
 * (their correction text came from that host's consent-gated ingestion);
 * OpenClaw / CLI corrections return null.
 */
function correctionEvidenceHost(
  correction: NonNullable<DiagnosticianTaskRecord['correctionEvidence']>,
  taskHostKind: string | undefined,
): SourceMaterialHostKind | null {
  const channel = typeof (correction as { channel?: unknown }).channel === 'string'
    ? (correction as { channel: string }).channel
    : '';
  if (isOwnerManualCorrectionEvidence(correction)) return null;
  if (channel.startsWith('codex')) return 'codex';
  if (channel.startsWith('workbuddy')) return 'workbuddy';
  if (taskHostKind === 'codex') return 'codex';
  if (taskHostKind === 'workbuddy') return 'workbuddy';
  return null;
}

/**
 * PRI-1283 R2: the governance-observation host kinds whose consent is
 * currently granted — passed to the promoted-window read so unauthorized
 * rows are excluded inside the query. An empty array excludes every host's
 * rows; `undefined` (pre-R2 behavior) is never produced here because the
 * assembler always resolves the port (deny-all when unwired).
 */
function authorizedGovernanceHostKinds(port: SourceMaterialAuthorizationPort): readonly SourceMaterialHostKind[] {
  const hosts: SourceMaterialHostKind[] = [];
  for (const host of ['codex', 'workbuddy', 'openclaw'] as const) {
    if (port.isHostSourceMaterialAuthorized(host).authorized) hosts.push(host);
  }
  return hosts;
}

/**
 * Read-side provenance normalization (SPEC §12): persisted diagnosticJson may
 * carry the legacy `openclaw_context_bound` spelling; normalize to the current
 * value without rewriting history.
 */
function normalizedProvenance(dt: DiagnosticianTaskRecord): (typeof PAIN_PROVENANCE_VALUES)[number] | undefined {
  if (isPainProvenance(dt.provenance)) return dt.provenance;
  if (dt.provenance === 'openclaw_context_bound') return 'host_context_bound';
  return undefined;
}

/**
 * SPEC v0.3 §5: the diagnostician context must keep the admitting host —
 * losing `workbuddy` here silently degrades attribution to "unknown host".
 */
function resolveDiagnosticianHostKind(value: string | undefined): 'openclaw' | 'codex' | 'workbuddy' | undefined {
  return value === 'openclaw' || value === 'codex' || value === 'workbuddy' ? value : undefined;
}

export interface DecisionChainEvidenceReader {
  readForDecisionPoint(input: {
    hostKind?: string;
    hostSessionId: string;
    decisionPointAt: string;
  }): unknown | undefined;
}

// ── SqliteContextAssembler ──

export class SqliteContextAssembler implements ContextAssembler {
  // eslint-disable-next-line @typescript-eslint/max-params
  constructor(
    private readonly taskStore: TaskStore,
    private readonly historyQuery: HistoryQuery,
    private readonly runStore: RunStore,
    options?: {
      sourceTraceLocator?: SourceTraceLocator;
      trajectoryTurnReader?: TrajectoryTurnReader;
      /**
       * PRI-1283 R2: latest-consent gate for governance-sourced material.
       * Consulted per assemble() call. ABSENT = fail-closed for
       * governance-sourced evidence/conversation material (deny-all default):
       * consuming consent-gated excerpts without an authorization check is the
       * exact R2 gap this option exists to close.
       */
      sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
      /**
       * SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 §4.3: optional read-only port
       * returning time-isolated mode-declaration / decision-chain evidence at
       * the decision boundary. Never mutates `conversationWindow`.
       */
      decisionChainEvidenceReader?: DecisionChainEvidenceReader;
    },
  ) {
    this.sourceTraceLocator = options?.sourceTraceLocator;
    this.trajectoryTurnReader = options?.trajectoryTurnReader;
    this.sourceMaterialAuthorization = options?.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
    this.decisionChainEvidenceReader = options?.decisionChainEvidenceReader;
  }

  private readonly sourceTraceLocator?: SourceTraceLocator;
  private readonly trajectoryTurnReader?: TrajectoryTurnReader;
  private readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  private readonly decisionChainEvidenceReader?: DecisionChainEvidenceReader;

  async assemble(taskId: string): Promise<DiagnosticianContextPayload> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('storage_unavailable', `Task not found: ${taskId}`);
    }

    if (task.taskKind !== 'diagnostician') {
      throw new PDRuntimeError(
        'input_invalid',
        `Task ${taskId} is not a diagnostician task (kind: ${task.taskKind})`,
      );
    }

    const ambiguityNotes: string[] = [];

    const original = SqliteContextAssembler.reconstructDiagnosticianRecord(task, ambiguityNotes);
    const target = resolvePersistedBehaviorTarget(task, this.taskStore.workspaceDir);
    const mcp = target.status !== 'not_mcp';

    const runs = await this.runStore.listRunsByTask(taskId);
    const runIds = runs.map((r) => r.runId);

    const firstRunStartedAt = runs[0]?.startedAt;
    const earliestStart = firstRunStartedAt !== undefined
      ? runs.reduce((earliest, r) => r.startedAt < earliest ? r.startedAt : earliest, firstRunStartedAt)
      : task.createdAt;

    // A prior diagnosis run or whole-session trace must not replace an exact behavior turn.
    const historyResult = mcp ? { entries: [], truncated: false } : await this.historyQuery.query(taskId, undefined, {
      timeWindowStart: earliestStart,
    });

    const contextId = randomUUID();
    let conversationEntries = historyResult.entries;

    const unresolvedMcpTarget = mcp && (target.status !== 'verified'
      || !this.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(target.hostKind).authorized);
    const dt = unresolvedMcpTarget ? {
      ...original, targetTurnId: undefined, decisionBoundaryAt: undefined, evidence: [],
      correctionEvidence: isOwnerManualCorrectionEvidence(original.correctionEvidence) ? original.correctionEvidence : undefined,
    } : original;
    const diagnosisTarget: DiagnosisTarget = {
      reasonSummary: dt.reasonSummary || undefined,
      source: dt.source || undefined,
      severity: dt.severity || undefined,
      painId: dt.sourcePainId || undefined,
      anchor: dt.anchor,
      sessionIdHint: dt.sessionIdHint || undefined,
      provenance: normalizedProvenance(dt) || undefined,
      hostKind: dt.hostKind,
      ...(target.status === 'verified' ? { requiresTargetAuthorization: true as const } : {}),
      provenanceReason: dt.provenanceReason || undefined,
      evidence: dt.evidence,
      correctionEvidence: dt.correctionEvidence,
    };

    // PRI-1283 R2: enforce the LATEST source-material authorization on the
    // persisted evidence excerpts and the correction evidence. Governance-
    // sourced entries whose host consent is no longer granted are withheld
    // here — BEFORE they can reach any downstream prompt or model input. The
    // ambiguity note records counts and reasons only, never excerpt text.
    {
      const auth = this.sourceMaterialAuthorization;
      const evidenceInput = Array.isArray(diagnosisTarget.evidence) ? diagnosisTarget.evidence : [];
      const filtered = filterEvidenceByAuthorization(evidenceInput, auth);
      if (filtered.removed.length > 0) {
        diagnosisTarget.evidence = Array.from(filtered.kept);
        ambiguityNotes.push(
          `source-material authorization: ${filtered.removed.length} evidence entr${filtered.removed.length === 1 ? 'y is' : 'ies are'} withheld (host consent not granted; reasons: ${filtered.denialReasons.join(', ')}) — the entries are not valid diagnosis input (PRI-1283 R2)`,
        );
      }
      const correction = diagnosisTarget.correctionEvidence;
      if (correction !== undefined) {
        const governingHost = correctionEvidenceHost(correction, diagnosisTarget.hostKind);
        if (governingHost !== null) {
          const decision = auth.isHostSourceMaterialAuthorized(governingHost);
          if (!decision.authorized) {
            diagnosisTarget.correctionEvidence = undefined;
            ambiguityNotes.push(
              `source-material authorization: correction evidence withheld (host=${governingHost}, reason=${decision.reason}) — the conversation-sourced statement is not valid diagnosis input (PRI-1283 R2)`,
            );
          }
        }
      }
    }

    const convAmbiguityNotes = mcp ? [] : SqliteContextAssembler.buildAmbiguityNotes(
      taskId,
      historyResult.entries,
      historyResult.truncated,
    );

    // Promoted governance evidence is the authoritative window when it exists:
    // it was written for THIS pain (promotion_ref = canonical pain id) and is
    // the only conversation evidence available on hosts whose run history and
    // user_turns/assistant_turns tables are empty (Codex). Absent it, every
    // existing fallback below behaves exactly as before.
    // PRI-1283 R2: rows of a host whose consent is no longer granted are
    // excluded at the query boundary — revoked conversation material must not
    // enter the window at all, not be filtered after reading.
    const promotedWindow = !mcp && typeof dt.sourcePainId === 'string' && dt.sourcePainId.length > 0 && dt.workspaceDir !== '<unknown>'
      ? readPromotedEvidenceWindow({
        workspaceDir: dt.workspaceDir,
        painId: dt.sourcePainId,
        maxEntries: DEFAULT_PROMPT_BUILDER_LIMITS.maxConversationEntries,
        authorizedHostKinds: authorizedGovernanceHostKinds(this.sourceMaterialAuthorization),
      })
      : null;

    let usedPromotedWindow = false;
    if (promotedWindow !== null) {
      if (promotedWindow.status === 'unavailable') {
        // rc-9: a failed read is reported, never mistaken for "no evidence".
        ambiguityNotes.push(
          `promoted evidence window unavailable for painId=${dt.sourcePainId}: ${promotedWindow.reason}; conversation window unchanged`,
        );
      } else if (promotedWindow.entries.length > 0) {
        if (conversationEntries.length > 0) {
          ambiguityNotes.push(
            `promoted evidence window replaced the run-history window for painId=${dt.sourcePainId} (promoted observations take precedence)`,
          );
        }
        conversationEntries = promotedWindow.entries;
        usedPromotedWindow = true;
        if (promotedWindow.truncated) {
          ambiguityNotes.push(
            `promoted evidence window truncated to ${DEFAULT_PROMPT_BUILDER_LIMITS.maxConversationEntries} entries (most recent kept) for painId=${dt.sourcePainId}`,
          );
        }
        if (promotedWindow.omittedCount > 0) {
          ambiguityNotes.push(
            `promoted evidence window: ${promotedWindow.omittedCount} of ${promotedWindow.observationCount} observations carried no readable text and were omitted (painId=${dt.sourcePainId})`,
          );
        }
      } else {
        // rc-9: an empty promoted window is a fallback, so it stays observable
        // even when the run-history window has entries to fall back to.
        ambiguityNotes.push(
          promotedWindow.observationCount > 0
            ? `promoted evidence window empty for painId=${dt.sourcePainId}: ${promotedWindow.observationCount} promoted observations carried no readable text`
            : `promoted evidence window: no promoted observations for painId=${dt.sourcePainId}; conversation window unchanged`,
        );
      }
    }
    if (!usedPromotedWindow && convAmbiguityNotes) {
      ambiguityNotes.push(...convAmbiguityNotes);
    }

    // PRI-350 / PRI-1265: fallback to the authorized trajectory reader when the
    // run-history window carries NO USABLE TEXT — an empty window and a window
    // of empty-text entries are equally blind, and the run-history projection
    // (e.g. a diagnostic task's own empty system/assistant stubs) must not
    // starve the diagnosis of the session's original turns.
    const historyHasUsableText = conversationEntries.some((entry) => typeof entry.text === 'string' && entry.text.trim().length > 0);
    let usedTrajectoryFallback = false;
    let conversationUserTurnIndices: readonly (number | undefined)[] | undefined;
    let appliedTriggerBoundaryAnchor: DiagnosticianContextPayload['triggerBoundaryAnchor'];
    let sealedSourceRefs: readonly string[] = [];
    // A trusted MCP session is not authority to substitute other turns for
    // a missing action, even when an independent statement admits diagnosis.
    if (unresolvedMcpTarget) ambiguityNotes.push('MCP action identity unavailable; session-wide substitution skipped');
    if (target.status === 'verified' && !unresolvedMcpTarget) {
      const { authorized } = this.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(target.hostKind);
      const excerpts = new Map(target.sealedExcerpts.map((entry) => [
        entry.sourceRef, authorized ? sanitizeString(entry.note, dt.workspaceDir, DEFAULT_PROMPT_BUILDER_LIMITS.maxEntryTextChars) : '',
      ]));
      // The two prompt faces must project the same admitted snapshot. Keep
      // independent evidence as-is; sanitize the target once, then apply its
      // existing per-face size bounds. A later lookup is never a substitute.
      diagnosisTarget.evidence = diagnosisTarget.evidence?.flatMap((entry) => {
        const text = excerpts.get(entry.sourceRef);
        return text === undefined ? [entry] : text.length === 0
          ? [] : [{ ...entry, note: text.slice(0, MAX_EVIDENCE_NOTE_CHARS) }];
      });
      const projected = target.sealedExcerpts.filter((entry) => excerpts.get(entry.sourceRef))
        .slice(-DEFAULT_PROMPT_BUILDER_LIMITS.maxConversationEntries);
      conversationEntries = projected.map((entry) => {
        const kind = target.hostKind === 'workbuddy' ? undefined : entry.sourceRef.split('|')[3];
        const role = kind === 'user' || kind === 'user_turn' ? 'user'
          : kind === 'assistant' || kind === 'assistant_turn' ? 'assistant' : 'system';
        return {
          // Capture/registration time is not original action time and cannot
          // anchor a boundary; an unknown speaker isn't named as user.
          ts: entry.capturedAt ?? task.createdAt, role, eventType: SEALED_MCP_TARGET_EXCERPT_CONTEXT_TYPE,
          text: excerpts.get(entry.sourceRef),
        };
      });
      sealedSourceRefs = projected.map((entry) => entry.sourceRef);
      if (conversationEntries.length === 0) {
        ambiguityNotes.push(`MCP target turn ${target.targetTurnId} has no readable text in the authorized sealed snapshot; session-wide substitution skipped`);
      }
    }
    // OpenClaw automatic corrections name a plugin-table row, not a host
    // turn id. A later diagnostic retry must not substitute its own history.
    const correction = !mcp && !usedPromotedWindow && !dt.targetTurnId
      && dt.hostKind === 'openclaw'
      && (dt.source === 'user_correction' || dt.source === 'mid_confidence_correction')
      && diagnosisTarget.correctionEvidence?.referencesAssistantTurnId !== undefined
      ? diagnosisTarget.correctionEvidence : undefined;
    if (correction) {
      conversationEntries = [];
      if (!this.trajectoryTurnReader || !dt.sessionIdHint || dt.workspaceDir === '<unknown>') {
        ambiguityNotes.push('correction_target_unavailable: restore authorized OpenClaw trajectory access before diagnosis');
      }
    }
    if (!mcp && !usedPromotedWindow && (!historyHasUsableText || correction) && dt.sessionIdHint && dt.workspaceDir !== '<unknown>' && this.trajectoryTurnReader) {
      // PRI-1274 (B1 / P1-3): a NAMED target turn narrows the read to that
      // exact (session, turn) — never the whole session (the other turns
      // must not substitute the target), and never a guessed "latest" turn.
      const trajectoryResult = this.readTrajectoryTurns(dt.sessionIdHint, ambiguityNotes, {
        targetTurnId: dt.targetTurnId,
        hostKind: dt.hostKind,
        correction,
        triggerBoundaryAnchor: readTriggerBoundaryAnchor(dt, task),
      });
      ({ appliedTriggerBoundaryAnchor } = trajectoryResult);
      if (trajectoryResult.entries.length > 0) {
        if (conversationEntries.length > 0) {
          ambiguityNotes.push(
            `run-history window had ${conversationEntries.length} entries with no usable text; replaced by the authorized trajectory turns for sessionId=${dt.sessionIdHint}`,
          );
        }
        conversationEntries = trajectoryResult.entries;
        conversationUserTurnIndices = trajectoryResult.userTurnIndices;
        usedTrajectoryFallback = true;
        if (trajectoryResult.governedHostSourceRef !== undefined) {
          const existingEvidence = Array.isArray(diagnosisTarget.evidence) ? diagnosisTarget.evidence : [];
          if (!existingEvidence.some((e) => e.sourceRef === trajectoryResult.governedHostSourceRef)) {
            diagnosisTarget.evidence = [
              ...existingEvidence,
              { sourceRef: trajectoryResult.governedHostSourceRef, note: 'verified_openclaw_correction_anchor' },
            ];
          }
        }
        // Remove the "No conversation history" note since we now have entries
        const noHistIdx = ambiguityNotes.findIndex((n) => n.includes('No conversation history'));
        if (noHistIdx !== -1) {
          ambiguityNotes.splice(noHistIdx, 1);
        }
      }
    }

    // PRI-255: For CLI-only pain, add explicit degradation note about missing trace
    // and SKIP source trace lookup entirely — no-host-trace pain must not attempt
    // to bind a conversation trace it cannot legitimately claim.
    let fullTrace: FullTracePayloadV2 | null = null;
    let boundaryTimeline: readonly { readonly entry: TraceTimelineEntry; readonly runId: string }[] = [];
    if (dt.provenance === 'owner_reported_no_host_trace') {
      ambiguityNotes.push(
        'owner_reported_no_host_trace: no authenticated host session provenance available for CLI-submitted pain; fullTrace unavailable',
      );
      diagnosisTarget.traceAvailability = 'unavailable_with_reason';
      diagnosisTarget.traceUnavailableDetail = {
        reason: 'CLI-submitted pain has no authenticated host session provenance; conversation trace cannot be bound to an OpenClaw session',
        nextAction: 'Report pain from within an OpenClaw session to enable context-bound trace, or rely on owner reason alone for diagnosis',
      };
    } else if (!mcp && dt.sourcePainId) {
      // Build fullTrace from source pain trajectory (PRI-171 / PRI-189).
      // Source trace comes from the original execution that caused the pain signal,
      // NOT from the diagnostician task's own runs.
      const fullTraceResult = await this.buildFullTraceFromSource(dt, ambiguityNotes);
      if (fullTraceResult !== null) {
        ({ fullTrace, boundaryTimeline } = fullTraceResult);
      }
    }

    // PRI-255: Set traceAvailability based on fullTrace result
    if (diagnosisTarget.traceAvailability === undefined) {
      if (fullTrace !== null) {
        diagnosisTarget.traceAvailability = 'available';
      } else if (dt.provenance === 'openclaw_context_bound' || dt.provenance === 'host_context_bound') {
        diagnosisTarget.traceAvailability = 'unavailable_with_reason';
        if (!diagnosisTarget.traceUnavailableDetail) {
          diagnosisTarget.traceUnavailableDetail = {
            reason: 'Context-bound pain but source trace could not be resolved',
            nextAction: 'Check sessionIdHint matches an active host session with recorded trajectory',
          };
        }
      } else if (dt.provenance === 'automatic_hook' || dt.provenance === 'owner_reported_no_host_trace') {
        diagnosisTarget.traceAvailability = 'unavailable_with_reason';
        if (!diagnosisTarget.traceUnavailableDetail) {
          diagnosisTarget.traceUnavailableDetail = {
            reason: dt.provenance === 'automatic_hook'
              ? 'Automatic hook pain but source trace could not be resolved'
              : 'Owner-reported pain without host session trace',
            nextAction: 'Provide pain from an OpenClaw session to enable context-bound trace',
          };
        }
      }
    }

    // SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3 (Exp-2) / P1-1 + P2-1:
    // Deterministically establish `decisionBoundaryAt` from TRUSTED host
    // behavior evidence only, then tag evidence / conversation entries by
    // `capturedAt <= decisionBoundaryAt` + event source kind. Never LLM-set.
    //
    // Two timelines are kept apart at the DATA-SOURCE level (not by filtering
    // empty text):
    //   A. the reviewed host trajectory — the fullTrace bound to the source
    //      pain, the authorized promoted evidence window, the authorized
    //      trajectory reader bound to the target session/turn;
    //   B. the diagnostician's OWN execution trajectory — the run-history rows
    //      of THIS task (`historyQuery.query(taskId)` reads `runs` by the
    //      diagnostician task id; each RunRecord becomes a system + assistant
    //      entry). B never participates in A's boundary.
    //
    // PR #2872 review F9: only the fullTrace carries PROVABLE original event
    // times. The promoted window and the trajectory reader project the row's
    // OBSERVATION time (`observed_at` — hook delivery, or the decoder clock
    // when the host record carries none) into `ts`, which cannot prove when
    // the event happened. Observation time is never event time, so those two
    // origins neither anchor the boundary nor receive time-derived visibility
    // labels; their entries stay in the window as CONTEXT, unclassified. The
    // single exception is the Owner's verified correction turn, tagged by
    // identity (an Owner act, whatever the clock says) below.
    // Timeline-A provenance marker: the window CONTENT is delivered for
    // diagnosis, but (review F9) its observation times neither anchor the
    // boundary nor receive time-derived labels — see the tagging block below.
    const conversationOrigin: 'promoted_window' | 'trajectory_reader' | undefined = usedPromotedWindow
      ? 'promoted_window'
      : usedTrajectoryFallback
        ? 'trajectory_reader'
        : undefined;
    const fullTraceWithRun = boundaryTimeline.flatMap(({ entry, runId }): { readonly event: HostTimelineEvent; readonly runId: string; readonly ms: number }[] => {
      if (typeof entry.at !== 'string' || entry.at.length === 0) return [];
      const ms = parseIsoTimestampMs(entry.at);
      if (ms === null) return [];
      const kind: HostTimelineEventKind | undefined =
        entry.kind === 'tool_call' ? 'tool_call'
          : entry.kind === 'tool_result' ? 'tool_result'
            : entry.kind === 'assistant_message' ? 'assistant_turn'
              : entry.kind === 'user_message' ? 'user_turn'
                : entry.kind === 'system_event' ? 'system'
                  : undefined;
      return kind === undefined ? [] : [{ event: { kind, at: entry.at.trim(), origin: 'fulltrace' }, runId, ms }];
    });
    const fullTraceEvents: HostTimelineEvent[] = fullTraceWithRun.map((item) => item.event);
    // Pain evidence (diagnosisTarget.evidence) carries a CAPTURE time ("when
    // this evidence was observed"), not the time of the reviewed action: it
    // informs visibility classification below but never anchors the boundary.
    const hostEvents = fullTraceEvents;

    // P2-2: whether the correction statement is an Owner act is the ONE
    // judgment `isOwnerManualCorrectionEvidence` makes (PRI-1283 round 3) —
    // the same verdict that governs consent exemption. Only an Owner act is a
    // post-hoc Owner clarification; agent-derived text stays plain context.
    const ownerCorrection = diagnosisTarget.correctionEvidence !== undefined
      && isOwnerManualCorrectionEvidence(diagnosisTarget.correctionEvidence)
      ? diagnosisTarget.correctionEvidence
      : undefined;

    // PR #2872 round-3: bind a conversationWindow turn as the Owner correction
    // ONLY via a verified turn identifier (`turnIndex` from trajectory_reader)
    // WITH verifiable, matching session identity on BOTH sides, AND ONLY when
    // that identifier matches EXACTLY ONE user entry. Observation timestamps
    // (`entry.ts`) and text-only matching are never used to tag window turns.
    // The standalone verified `diagnosisTarget.correctionEvidence` always keeps
    // its post-hoc label.
    const uniqueOwnerCorrectionTurnIndex: number | undefined = (() => {
      if (ownerCorrection === undefined || conversationOrigin !== 'trajectory_reader') return undefined;
      if (ownerCorrection.turnIndex === undefined || conversationUserTurnIndices === undefined) return undefined;
      if (
        ownerCorrection.sessionId === undefined
        || dt.sessionIdHint === undefined
        || ownerCorrection.sessionId !== dt.sessionIdHint
      ) {
        return undefined;
      }
      const matchingIndices: number[] = [];
      for (let i = 0; i < conversationEntries.length; i += 1) {
        if (conversationEntries[i]?.role === 'user' && conversationUserTurnIndices[i] === ownerCorrection.turnIndex) {
          matchingIndices.push(i);
        }
      }
      return matchingIndices.length === 1 ? matchingIndices[0] : undefined;
    })();

    // PR #2872 round-3: ONLY a verified Owner correction bounds the reviewed
    // decision from above, and ONLY via its own trusted `occurredAt` — never
    // from an unverified `diagnosisTarget.correctionEvidence` and never by
    // falling back to a window row's observation timestamp (`ts`). When a
    // verified Owner correction exists WITHOUT a valid `occurredAt`, we cannot
    // prove any candidate anchor preceded the correction, so
    // `decisionBoundaryAt` stays unknown.
    const upperBoundMs = ownerCorrection?.occurredAt !== undefined
      ? parseIsoTimestampMs(ownerCorrection.occurredAt)
      : null;
    const hasVerifiedOwnerCorrectionWithoutTrustedTime = ownerCorrection !== undefined && upperBoundMs === null;

    // PR #2872 round-3 follow-up: `dt.createdAt` is diagnostician task creation
    // time, NOT a verifiable Pain occurrence time. Without a verified
    // `targetTurnId`, a later unrelated run/call that happened AFTER the Pain
    // but BEFORE `dt.createdAt` would still pass the `<= createdAt` ceiling.
    // A source task containing a single unambiguous anchor of the winning kind
    // (1 run, 1 timestamp) remains anchored; when multiple candidate runs or
    // distinct-timestamp anchors survive without `targetTurnId`, we cannot
    // prove the later one preceded the Pain, so `decisionBoundaryAt` stays
    // unknown rather than shifting past the target action.
    const ambiguousWithoutTargetTurn: boolean = (() => {
      if (dt.targetTurnId !== undefined || hasVerifiedOwnerCorrectionWithoutTrustedTime) return false;
      const boundedAnchors = fullTraceWithRun.filter(
        (item) => (item.event.kind === 'tool_call' || item.event.kind === 'assistant_turn')
          && (upperBoundMs === null || item.ms < upperBoundMs),
      );
      const winningAnchors = boundedAnchors.some((item) => item.event.kind === 'tool_call')
        ? boundedAnchors.filter((item) => item.event.kind === 'tool_call')
        : boundedAnchors;
      if (winningAnchors.length <= 1) return false;
      const distinctRuns = new Set(winningAnchors.map((item) => item.runId));
      const distinctTimes = new Set(winningAnchors.map((item) => item.ms));
      return distinctRuns.size > 1 || distinctTimes.size > 1;
    })();

    const resolvedBoundary = hasVerifiedOwnerCorrectionWithoutTrustedTime || ambiguousWithoutTargetTurn
      ? undefined
      : resolveHostDecisionBoundary({
        events: hostEvents,
        ...(upperBoundMs !== null ? { upperBoundExclusiveMs: upperBoundMs } : {}),
      });
    // A persisted boundary is not trusted because it exists: it must be
    // corroborated by a trusted host event of THIS assembly (P1-1 §4) — and it
    // must be strictly EARLIER than the verified Owner correction (PR #2872
    // review F11): a post-correction boundary would classify post-correction
    // material as decision-time visible, the exact failure this remediation
    // exists to prevent.
    const persistedBoundary = dt.decisionBoundaryAt;
    const persistedBoundaryMs = persistedBoundary !== undefined ? parseIsoTimestampMs(persistedBoundary) : null;
    const persistedBoundaryBeforeCorrection = persistedBoundaryMs !== null
      && !hasVerifiedOwnerCorrectionWithoutTrustedTime
      && (upperBoundMs === null || persistedBoundaryMs < upperBoundMs);
    const decisionBoundaryAt = resolvedBoundary !== undefined
      ? resolvedBoundary.decisionBoundaryAt
      : !ambiguousWithoutTargetTurn
        && persistedBoundary !== undefined
        && persistedBoundaryBeforeCorrection
        && isPersistedBoundaryCorroborated(persistedBoundary, hostEvents)
        ? persistedBoundary.trim()
        : undefined;
    const hasCandidateHostAnchor = hostEvents.some(
      (event) => event.kind === 'tool_call' || event.kind === 'assistant_turn',
    );
    if (hasVerifiedOwnerCorrectionWithoutTrustedTime && (hasCandidateHostAnchor || persistedBoundary !== undefined)) {
      ambiguityNotes.push(
        'verified Owner correction lacks a trusted occurredAt; host events cannot be proven earlier than the correction, so decisionBoundaryAt stays unknown',
      );
    } else if (ambiguousWithoutTargetTurn) {
      ambiguityNotes.push(
        'source trace contains multiple candidate decision anchors before task createdAt without targetTurnId (createdAt is task creation time, not a verifiable Pain timestamp); decisionBoundaryAt stays unknown',
      );
    } else if (persistedBoundary !== undefined && decisionBoundaryAt === undefined) {
      ambiguityNotes.push(
        persistedBoundaryBeforeCorrection
          ? `persisted decisionBoundaryAt is not corroborated by any trusted host event of this assembly; ignored (the original decision time is unknown)`
          : `persisted decisionBoundaryAt is not earlier than the Owner correction; ignored (a post-correction boundary can never be the decision time)`,
      );
    }
    if (decisionBoundaryAt !== undefined) {
      diagnosisTarget.decisionBoundaryAt = decisionBoundaryAt;
    } else {
      // Unknown stays unknown: never the diagnostician run time, the task
      // creation time or the completion time.
      delete diagnosisTarget.decisionBoundaryAt;
    }
    if (ownerCorrection !== undefined) {
      diagnosisTarget.correctionEvidence = {
        ...ownerCorrection,
        visibility: 'post_hoc_owner_clarification',
      };
    }
    if (Array.isArray(diagnosisTarget.evidence)) {
      diagnosisTarget.evidence = diagnosisTarget.evidence.map((entry) => {
        const visibility = classifyEvidenceVisibility({
          sourceRef: entry.sourceRef,
          sourceKind: 'evidence',
          capturedAt: entry.capturedAt,
          decisionBoundaryAt,
        });
        return visibility !== undefined ? { ...entry, visibility } : entry;
      });
    }
    // Only entries carrying a PROVABLE event time receive time-derived
    // visibility (PR #2872 review F9). The promoted window and the trajectory
    // reader project the row's OBSERVATION time into `ts`, so their entries —
    // like the diagnostician's own run-history entries (P1-1 §5) — stay
    // UNCLASSIFIED. The single identity-based exception is a user turn bound
    // uniquely by verified `turnIndex` to the verified Owner correction.
    if (uniqueOwnerCorrectionTurnIndex !== undefined) {
      conversationEntries = conversationEntries.map((entry, index) => (
        index === uniqueOwnerCorrectionTurnIndex
          ? { ...entry, visibility: 'post_hoc_owner_clarification' }
          : entry
      ));
    }

    // SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 §4.3: attach optional read-only
    // time-isolated decision-chain evidence when the host port is wired.
    // Never mutates conversationWindow; requires a validated decisionBoundaryAt
    // and never falls back to task createdAt so post-decision records cannot leak.
    let decisionChainEvidence: DiagnosticianContextPayload['decisionChainEvidence'];
    if (
      !unresolvedMcpTarget
      && this.decisionChainEvidenceReader !== undefined
      && typeof dt.sessionIdHint === 'string'
      && dt.sessionIdHint.length > 0
      && dt.workspaceDir !== '<unknown>'
    ) {
      if (decisionBoundaryAt === undefined || parseIsoTimestampMs(decisionBoundaryAt) === null) {
        ambiguityNotes.push(
          decisionBoundaryAt === undefined
            ? 'decision_chain_evidence_omitted: decisionBoundaryAt is unavailable; refusing to use task createdAt as decision time'
            : 'decision_chain_evidence_omitted: decisionBoundaryAt is not a valid ISO timestamp; refusing to use task createdAt as decision time',
        );
      } else {
        try {
          const rawEvidence = this.decisionChainEvidenceReader.readForDecisionPoint({
            ...(diagnosisTarget.hostKind !== undefined ? { hostKind: diagnosisTarget.hostKind } : {}),
            hostSessionId: dt.sessionIdHint,
            decisionPointAt: decisionBoundaryAt,
          });
          if (rawEvidence !== undefined) {
            if (Value.Check(DecisionChainDiagnosisEvidenceSchema, rawEvidence)) {
              decisionChainEvidence = rawEvidence;
            } else {
              ambiguityNotes.push(
                'decision_chain_evidence_invalid: reader returned payload that did not match DecisionChainDiagnosisEvidenceSchema; omitted',
              );
            }
          }
        } catch {
          ambiguityNotes.push(
            'decision_chain_evidence_unavailable: authorization, scope or source unavailable',
          );
        }
      }
    }

    // Compute contextHash after trajectory fallback and visibility tagging so it
    // reflects the final serialized conversationWindow (CR-11).
    const serialized = JSON.stringify(conversationEntries);
    const contextHash = createHash('sha256').update(serialized).digest('hex');

    // PRI-1283 R2: sourceRefs mirror the (already filtered) diagnosisTarget
    // evidence — a revoked source's ref must not survive as a payload ref.
    const evidenceSourceRefs = (diagnosisTarget.evidence ?? []).map(e => e.sourceRef);

    const payload: DiagnosticianContextPayload = {
      contextId,
      contextHash,
      taskId,
      workspaceDir: dt.workspaceDir,
      sourceRefs: [taskId, ...runIds, ...(sealedSourceRefs.length === 0 ? evidenceSourceRefs : new Set([...evidenceSourceRefs, ...sealedSourceRefs]))],
      diagnosisTarget,
      ...(appliedTriggerBoundaryAnchor !== undefined ? { triggerBoundaryAnchor: appliedTriggerBoundaryAnchor } : {}),
      conversationWindow: conversationEntries,
      ambiguityNotes: ambiguityNotes.length > 0 ? ambiguityNotes : undefined,
      fullTrace,
      ...(decisionChainEvidence !== undefined ? { decisionChainEvidence } : {}),
    };

    if (!Value.Check(DiagnosticianContextPayloadSchema, payload)) {
      throw new PDRuntimeError(
        'storage_unavailable',
        'Context payload schema validation failed',
      );
    }

    return payload;
  }


  private async buildFullTraceFromSource(
    dt: DiagnosticianTaskRecord,
    ambiguityNotes: string[],
  ): Promise<{ fullTrace: FullTracePayloadV2; boundaryTimeline: readonly { readonly entry: TraceTimelineEntry; readonly runId: string }[] } | null> {
    const located = await this.locateSourceRuns(dt, ambiguityNotes);
    if (located === null) return null;
    const fullTrace = SqliteContextAssembler.buildFullTraceV2({ dt, sourceTaskId: located.sourceTaskId, runs: located.runs, ambiguityNotes });
    if (fullTrace === null) return null;
    const boundaryTimeline = SqliteContextAssembler.selectBoundaryTimeline({
      dt,
      runs: located.runs,
      ambiguityNotes,
    });
    return { fullTrace, boundaryTimeline };
  }

  /**
   * PR #2872 round-3: scope source-task events eligible for decision-boundary
   * resolution to the target turn (when named) and to runs/events occurring no
   * later than the Pain task creation timestamp (`dt.createdAt`). Later runs on
   * the same source task must never push `decisionBoundaryAt` past the target
   * action.
   */
  private static selectBoundaryTimeline(opts: {
    dt: DiagnosticianTaskRecord;
    runs: readonly RunRecord[];
    ambiguityNotes: string[];
  }): readonly { readonly entry: TraceTimelineEntry; readonly runId: string }[] {
    const { dt, runs, ambiguityNotes } = opts;
    const painCutoffMs = parseIsoTimestampMs(dt.createdAt);
    if (painCutoffMs === null && dt.targetTurnId === undefined) {
      if (runs.length > 0) {
        ambiguityNotes.push(
          'pain task carries an unreadable createdAt and no targetTurnId; source runs cannot be proven prior to the pain, so decisionBoundaryAt stays unknown',
        );
      }
      return [];
    }

    let excludedPostPainRuns = 0;
    const eligibleRuns = painCutoffMs === null
      ? runs
      : runs.filter((run) => {
        const startedMs = parseIsoTimestampMs(run.startedAt);
        if (startedMs === null || startedMs > painCutoffMs) {
          excludedPostPainRuns += 1;
          return false;
        }
        return true;
      });
    if (excludedPostPainRuns > 0) {
      ambiguityNotes.push(
        `source trace boundary selection excluded ${excludedPostPainRuns} run(s) whose start time is unreadable or later than the pain task (createdAt=${dt.createdAt})`,
      );
    }

    let timeline: { readonly entry: TraceTimelineEntry; readonly runId: string }[] = eligibleRuns.flatMap((r) =>
      buildFullTraceTimeline([{
        runId: r.runId,
        inputPayload: r.inputPayload,
        outputPayload: r.outputPayload,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        executionStatus: r.executionStatus,
      }])
        .filter((entry) => entry.kind !== 'unknown')
        .map((entry) => ({ entry, runId: r.runId })),
    );

    if (dt.targetTurnId !== undefined) {
      const beforeTurnFilter = timeline.length;
      timeline = timeline.filter(({ entry }) => {
        const meta = entry.metadata;
        if (!isRecord(meta) || !Object.hasOwn(meta, 'hostTurnId')) return false;
        return meta.hostTurnId === dt.targetTurnId;
      });
      if (beforeTurnFilter > 0 && timeline.length === 0) {
        ambiguityNotes.push(
          `source trace boundary selection found no host events bound to targetTurnId=${dt.targetTurnId}; decisionBoundaryAt stays unknown`,
        );
      }
    }

    if (painCutoffMs !== null) {
      let excludedPostPainEvents = 0;
      timeline = timeline.filter(({ entry }) => {
        if (typeof entry.at !== 'string') return false;
        const entryMs = parseIsoTimestampMs(entry.at);
        if (entryMs === null) return false;
        if (entryMs > painCutoffMs) {
          excludedPostPainEvents += 1;
          return false;
        }
        return true;
      });
      if (excludedPostPainEvents > 0) {
        ambiguityNotes.push(
          `source trace boundary selection excluded ${excludedPostPainEvents} event(s) timestamped after the pain task was recorded (createdAt=${dt.createdAt})`,
        );
      }
    }

    return timeline;
  }

  private async locateSourceRuns(
    dt: DiagnosticianTaskRecord,
    ambiguityNotes: string[],
  ): Promise<{ sourceTaskId: string; runs: readonly RunRecord[] } | null> {
    if (!this.sourceTraceLocator) {
      ambiguityNotes.push(
        'SourceTraceLocator not available; cannot resolve source trace for sourcePainId=' + (dt.sourcePainId ?? 'unknown'),
      );
      return null;
    }

    const result = await this.sourceTraceLocator.locate({
      sourcePainId: dt.sourcePainId,
      sessionIdHint: dt.sessionIdHint,
      workspaceDir: dt.workspaceDir,
      excludeTaskIds: [dt.taskId],
    });

    if (result.ambiguityNotes.length > 0) {
      ambiguityNotes.push(...result.ambiguityNotes);
    }

    if (result.decision !== 'found' || !result.candidate) {
      if (result.ambiguityNotes.length === 0) {
        ambiguityNotes.push(
          'Source trace not found for sourcePainId=' + (dt.sourcePainId ?? 'unknown') +
          ': decision=' + result.decision,
        );
      }
      return null;
    }

    const runs = await this.runStore.listRunsByTask(result.candidate.taskId);
    return { sourceTaskId: result.candidate.taskId, runs };
  }

  private static buildFullTraceV2(opts: {
    dt: DiagnosticianTaskRecord;
    sourceTaskId: string;
    runs: readonly RunRecord[];
    ambiguityNotes: string[];
  }): FullTracePayloadV2 | null {
    const { dt, sourceTaskId, runs, ambiguityNotes } = opts;
    if (!dt.sourcePainId || !dt.taskId) return null;

    const { sourcePainId } = dt;
    const sourceRunIds = runs.map((r) => r.runId);
    const capturedAt = new Date().toISOString();

    const sourceRefs = buildSourceRefs(sourceTaskId, sourceRunIds);

    const timeline = buildFullTraceTimeline(runs.map((r) => ({
      runId: r.runId,
      inputPayload: r.inputPayload,
      outputPayload: r.outputPayload,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      executionStatus: r.executionStatus,
    })));

    const rawPayload: FullTracePayloadV2 = {
      sourceTaskId,
      sourcePainId,
      sourceRunIds,
      capturedAt,
      sourceRefs,
      timeline,
      ambiguityNotes: [...ambiguityNotes],
      sanitizationNotes: [],
    };

    const validation = validateFullTracePayload(rawPayload);
    if (!validation.valid) {
      ambiguityNotes.push(
        'fullTrace V2 validation failed for painId=' + sourcePainId + ': ' + validation.errors.join('; '),
      );
      return null;
    }

    const { payload: sanitized } = sanitizeFullTracePayload(rawPayload);

    return sanitized;
  }

  private static buildAmbiguityNotes(
    taskId: string,
    entries: readonly { text?: string }[],
    truncated: boolean,
  ): string[] | undefined {
    const notes: string[] = [];

    if (entries.length === 0) {
      notes.push(`No conversation history available for diagnostician task ${taskId}`);
    }

    if (truncated) {
      notes.push('Conversation window truncated; some history may be missing');
    }

    const emptyTextCount = entries.filter((e) => e.text === undefined).length;
    if (emptyTextCount > 0) {
      notes.push(`${emptyTextCount} entries have empty text content`);
    }

    return notes.length > 0 ? notes : undefined;
  }

  /**
   * PRI-350: Read turns from TrajectoryDB and convert to HistoryQueryEntry[].
   * Returns empty array if no turns found, with ambiguityNote added (ERR-002).
   *
   * PRI-1274 (B1 / P1-3): when `targetTurnId` is known, the read is EXACT —
   * only that (session, host turn id) may enter the window. The session's
   * other turns never substitute a named target, and an unreadable target
   * stays unreadable (observable note) instead of being replaced.
   */
  private readTrajectoryTurns(
    sessionId: string,
    ambiguityNotes: string[],
    target?: {
      readonly correction?: PainCorrectionEvidence;
      readonly targetTurnId?: string;
      readonly hostKind?: 'openclaw' | 'codex' | 'workbuddy';
      readonly triggerBoundaryAnchor?: {
        readonly sessionId?: string;
        readonly triggeredAt?: string;
        readonly maxTurnIndex?: number;
      };
    },
  ): {
    entries: HistoryQueryEntry[];
    userTurnIndices: (number | undefined)[];
    appliedTriggerBoundaryAnchor?: DiagnosticianContextPayload['triggerBoundaryAnchor'];
    governedHostSourceRef?: string;
  } {
    const { targetTurnId } = target ?? {};
    const reader = this.trajectoryTurnReader;
    // Caller guarantees reader is defined; guard for type safety
    if (!reader) return { entries: [], userTurnIndices: [] };

    if (targetTurnId !== undefined) {
      if (reader.listTurnTextsForHostTurnId === undefined) {
        ambiguityNotes.push(
          `Target turn ${targetTurnId} named for sessionId=${sessionId} but the trajectory reader cannot read by host turn id; session-wide substitution skipped`,
        );
        return { entries: [], userTurnIndices: [] };
      }
      const exact = reader.listTurnTextsForHostTurnId(sessionId, targetTurnId, target?.hostKind);
      const tagged: { entry: HistoryQueryEntry; userTurnIndex?: number }[] = [];
      for (const turn of exact.userTurns) {
        tagged.push({
          entry: { ts: turn.createdAt, role: 'user', text: turn.rawExcerpt },
          userTurnIndex: turn.turnIndex,
        });
      }
      for (const turn of exact.assistantTurns) {
        tagged.push({
          entry: { ts: turn.createdAt, role: 'assistant', text: sanitizeString(turn.sanitizedText) },
        });
      }
      tagged.sort((a, b) => a.entry.ts.localeCompare(b.entry.ts));
      if (tagged.length === 0) {
        ambiguityNotes.push(
          `Target turn ${targetTurnId} for sessionId=${sessionId} has no readable text in the authorized trajectory store; session-wide substitution skipped`,
        );
      }
      return {
        entries: tagged.map((item) => item.entry),
        userTurnIndices: tagged.map((item) => item.userTurnIndex),
      };
    }

    // PRI-1319: scope the session-level read to the pain's own host when the
    // pain named one — a reader that serves several stores must never return
    // another host's turns for the same session id. Legacy readers that
    // ignore the parameter behave exactly as before.
    const correction = target?.correction;
    if (correction && correction.referencesAssistantTurnId !== undefined) {
      const replyId = correction.referencesAssistantTurnId;
      const index = correction.turnIndex;
      const missing = () => {
        ambiguityNotes.push('correction_target_unavailable: verify original OpenClaw session, correction and reply before diagnosis');
        return { entries: [], userTurnIndices: [] };
      };
      if (correction.sessionId !== sessionId || index === undefined || !Number.isSafeInteger(index)
        || !Number.isSafeInteger(replyId) || replyId <= 0) return missing();
      const rows = reader.readOpenClawCorrection?.(sessionId, index, replyId);
      const users = rows ? rows.userTurns : reader.listUserTurnsForSession(sessionId, 'openclaw');
      const replies = rows ? rows.assistantTurns : reader.listAssistantTurns(sessionId, 'openclaw');
      const matching = users.filter(row => row.turnIndex === index);
      const anchors = replies.filter(row => row.id === replyId && row.sessionId === sessionId);
      const [user] = matching;
      const [reply] = anchors;
      if (matching.length !== 1 || anchors.length !== 1 || !user || !reply || !reply.sanitizedText.trim()
        || (user.referencesAssistantTurnId !== undefined && user.referencesAssistantTurnId !== null && user.referencesAssistantTurnId !== replyId)) return missing();
      const boundary = parseIsoTimestampMs(reply.createdAt);
      const correctedAt = parseIsoTimestampMs(user.createdAt);
      if (boundary === null || correctedAt === null || boundary >= correctedAt) return missing();
      // Keep the correction separately in diagnosisTarget. Exclude even
      // intervening replies between the named decision and the correction.
      const earlier: HistoryQueryEntry[] = [];
      for (const row of users) {
        const time = parseIsoTimestampMs(row.createdAt);
        if (row.turnIndex < index && time !== null && time < boundary)
          earlier.push({ role: 'user', ts: row.createdAt, text: sanitizeString(row.rawExcerpt) });
      }
      for (const row of replies) {
        const time = parseIsoTimestampMs(row.createdAt);
        if (row.sessionId === sessionId && row.id < replyId && time !== null && time < boundary)
          earlier.push({ role: 'assistant', ts: row.createdAt, text: sanitizeString(row.sanitizedText) });
      }
      earlier.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts));
      // SPEC-PD-EVIDENCE-RECOVERY-001 FR-01.2 / FR-01.4 / FR-01.5:
      // Insert verified native tool calls belonging strictly to the cited
      // assistant turn immediately BEFORE the final assistant reply so
      // DiagRootCauseRunner's `conversationWindow.at(-1)` invariant stays intact.
      const toolEntries: HistoryQueryEntry[] = [];
      if (rows?.turnToolCalls && rows.turnToolCalls.length > 0) {
        for (const call of rows.turnToolCalls) {
          if (!call.uniqueIdentity) {
            ambiguityNotes.push(`turn_tool_call_excluded:${call.id}:${call.excludedReason ?? 'not_unique'}`);
            continue;
          }
          const summaryParts = [call.toolName];
          if (call.outcome) summaryParts.push(`outcome=${call.outcome}`);
          if (call.errorMessage) summaryParts.push(`error=${sanitizeString(call.errorMessage)}`);
          if (call.paramsSummary) summaryParts.push(`params=${sanitizeString(call.paramsSummary)}`);
          toolEntries.push({
            role: 'tool',
            ts: call.createdAt,
            text: summaryParts.join(' '),
            toolCallRowId: call.id,
          });
        }
      }
      if (rows?.toolCallsTruncated) {
        ambiguityNotes.push(`turn_tool_calls_truncated:showing=${rows.totalTurnToolCalls ?? toolEntries.length}`);
      }
      if (rows?.toolCallsReadError) {
        ambiguityNotes.push(`openclaw_turn_tool_calls_read_failed:${sanitizeString(rows.toolCallsReadError)}`);
      }
      if (rows?.sourceProvenanceReason === 'source_provenance_unavailable') {
        ambiguityNotes.push('source_provenance_unavailable:openclaw_source_consent_not_authorized');
      }
      const maxEntries = DEFAULT_PROMPT_BUILDER_LIMITS.maxConversationEntries;
      const budgetForEarlier = Math.max(0, maxEntries - 1 - toolEntries.length);
      const entries = budgetForEarlier > 0 ? earlier.slice(-budgetForEarlier) : [];
      // If tool calls alone exceed the remaining window, keep tail and warn so
      // downstream never infers uniqueness from a truncated subset.
      const toolBudget = Math.max(0, maxEntries - 1);
      if (toolEntries.length > toolBudget) {
        // SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #6: cropping a multi-tool turn
        // for window budget must NEVER leave a single surviving entry carrying
        // `toolCallRowId` as if it were the unique call of the original turn.
        ambiguityNotes.push(`turn_tool_calls_truncated_for_budget:kept=${toolBudget};total=${toolEntries.length};uniqueness_unproven`);
        entries.push(
          ...toolEntries.slice(-toolBudget).map(({ toolCallRowId: _omitted, ...entryWithoutId }) => entryWithoutId),
        );
      } else {
        entries.push(...toolEntries);
      }
      entries.push({ role: 'assistant', ts: reply.createdAt, text: sanitizeString(reply.sanitizedText) });
      const governedHostSourceRef = rows?.governedHostSourceRef !== undefined
        && isGovernanceSourceRef(rows.governedHostSourceRef)
        ? rows.governedHostSourceRef
        : undefined;
      return {
        entries,
        userTurnIndices: [],
        ...(governedHostSourceRef !== undefined ? { governedHostSourceRef } : {}),
      };
    }
    const anchor = target?.triggerBoundaryAnchor;
    const anchorMatchesSession = anchor !== undefined
      && (anchor.sessionId === undefined || anchor.sessionId === sessionId);
    const anchorMs = anchorMatchesSession && typeof anchor?.triggeredAt === 'string'
      ? parseIsoTimestampMs(anchor.triggeredAt)
      : null;
    const anchorMaxTurn = anchorMatchesSession && typeof anchor?.maxTurnIndex === 'number' && Number.isSafeInteger(anchor.maxTurnIndex)
      ? anchor.maxTurnIndex
      : null;
    const enforceBoundary = anchorMs !== null || anchorMaxTurn !== null;

    const rawUserTurns = reader.listUserTurnsForSession(sessionId, target?.hostKind);
    const rawAssistantTurns = reader.listAssistantTurns(sessionId, target?.hostKind);
    let excludedAfterAnchor = 0;

    const userTurns = enforceBoundary
      ? rawUserTurns.filter((turn) => {
          if (anchorMaxTurn !== null && turn.turnIndex > anchorMaxTurn) {
            excludedAfterAnchor += 1;
            return false;
          }
          if (anchorMs !== null) {
            const tsMs = parseIsoTimestampMs(turn.createdAt);
            if (tsMs !== null && tsMs > anchorMs) {
              excludedAfterAnchor += 1;
              return false;
            }
          }
          return true;
        })
      : rawUserTurns;

    const assistantTurns = enforceBoundary
      ? rawAssistantTurns.filter((turn) => {
          if (anchorMs !== null) {
            const tsMs = parseIsoTimestampMs(turn.createdAt);
            if (tsMs !== null && tsMs > anchorMs) {
              excludedAfterAnchor += 1;
              return false;
            }
          }
          return true;
        })
      : rawAssistantTurns;

    if (excludedAfterAnchor > 0) {
      ambiguityNotes.push(
        `trigger_boundary_excluded:${excludedAfterAnchor} turns after t2 boundary excluded for sessionId=${sessionId}`,
      );
    }

    const tagged: { entry: HistoryQueryEntry; userTurnIndex?: number }[] = [];

    for (const turn of userTurns) {
      tagged.push({
        entry: {
          ts: turn.createdAt,
          role: 'user',
          text: turn.rawExcerpt,
        },
        userTurnIndex: turn.turnIndex,
      });
    }

    for (const turn of assistantTurns) {
      tagged.push({
        entry: {
          ts: turn.createdAt,
          role: 'assistant',
          text: sanitizeString(turn.sanitizedText),
        },
      });
    }

    // Sort by timestamp ascending
    tagged.sort((a, b) => a.entry.ts.localeCompare(b.entry.ts));

    // ERR-002: No silent degradation — if trajectory also has no turns, add note
    if (tagged.length === 0) {
      ambiguityNotes.push(
        `Trajectory fallback attempted for sessionId=${sessionId} but no turns found in trajectory database`,
      );
    }

    return {
      entries: tagged.map((item) => item.entry),
      userTurnIndices: tagged.map((item) => item.userTurnIndex),
      ...(enforceBoundary ? { appliedTriggerBoundaryAnchor: {
        sessionId,
        ...(anchorMs !== null && anchor?.triggeredAt !== undefined ? { triggeredAt: anchor.triggeredAt } : {}),
        ...(anchorMaxTurn !== null ? { maxTurnIndex: anchorMaxTurn } : {}),
      } } : {}),
    };
  }

  private static extractStringField(obj: Record<string, unknown>, key: string): string | undefined {
    if (!Object.hasOwn(obj, key) || typeof obj[key] !== 'string') return undefined;
    return obj[key];
  }

  private static extractEvidence(parsed: Record<string, unknown>): PainEvidenceEntry[] | undefined {
    if (!Object.hasOwn(parsed, 'evidence') || !Array.isArray(parsed.evidence)) return undefined;
    return (parsed.evidence as unknown[])
      .filter((e: unknown): e is PainEvidenceEntry =>
        typeof e === 'object' && e !== null &&
        typeof (e as Record<string, unknown>).sourceRef === 'string' &&
        typeof (e as Record<string, unknown>).note === 'string'
      )
      .map((e) => {
        const rawCapturedAt: unknown = Object.hasOwn(e, 'capturedAt') ? Reflect.get(e, 'capturedAt') : undefined;
        const capturedAt = parseIsoTimestampMs(rawCapturedAt) !== null ? String(rawCapturedAt).trim() : undefined;
        return {
          sourceRef: e.sourceRef,
          note: e.note.slice(0, MAX_EVIDENCE_NOTE_CHARS),
          ...(capturedAt !== undefined ? { capturedAt } : {}),
        };
      })
      .slice(0, MAX_EVIDENCE_ENTRIES);
  }

  /**
   * PRI-844: extract the Owner's verbatim correction from persisted
   * diagnosticJson. Pass-through — the 2000-char defensive bound was already
   * applied by the writer (buildDiagnosticJson); no second truncation here so
   * there is exactly one storage bound. Undefined for legacy rows that
   * predate the field (Case D) — callers treat absence as "no correction
   * evidence available", never as license to fabricate one.
   */
  private static extractCorrectionEvidence(parsed: Record<string, unknown>): PainCorrectionEvidence | undefined {
    if (!Object.hasOwn(parsed, 'correctionEvidence')) return undefined;
    const raw = parsed.correctionEvidence;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.text !== 'string' || obj.text.length === 0) return undefined;
    const num = (v: unknown): number | undefined =>
      // PRI-844 review fix (P2): the schema declares Type.Integer — accept
      // only integers here so a fractional persisted identifier is omitted
      // (graceful degradation) instead of failing the whole payload
      // validation and aborting the diagnosis.
      typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.length > 0 ? v : undefined;
    return {
      text: obj.text,
      sessionId: str(obj.sessionId),
      turnIndex: num(obj.turnIndex),
      referencesAssistantTurnId: num(obj.referencesAssistantTurnId),
      occurredAt: str(obj.occurredAt),
      // PRI-1283 review round 2 (directive B): the classification/channel are
      // PROVENANCE the writer persists (PainCorrectionEvidenceSchema) — the
      // explicit Owner-submission channels decide whether a correction is an
      // Owner act that survives a consent revocation. Dropping them here made
      // every correction fall back to task-host attribution (mis-withheld).
      ...(obj.classification === 'owner_statement' ? { classification: 'owner_statement' as const } : {}),
      ...(typeof obj.channel === 'string' && obj.channel.length > 0 ? { channel: obj.channel as PainCorrectionEvidence['channel'] } : {}),
      // PRI-1283 round 3: carry the bound Owner confirmation record through so
      // the shared owner_manual judgment can verify agent-assisted statements.
      ...(typeof obj.ownerConfirmation === 'object' && obj.ownerConfirmation !== null && !Array.isArray(obj.ownerConfirmation)
        ? { ownerConfirmation: obj.ownerConfirmation as PainCorrectionEvidence['ownerConfirmation'] }
        : {}),
    };
  }

  /**
   * Reconstruct a DiagnosticianTaskRecord from a base TaskRecord by decoding
   * the diagnostic_json column (if present).
   */
  private static reconstructDiagnosticianRecord(
    task: TaskRecord,
    ambiguityNotes: string[],
  ): DiagnosticianTaskRecord {
    const base = task as TaskRecord & { workspaceDir?: string };
    let extra: Partial<DiagnosticianTaskRecord> = {};

    if (base.diagnosticJson) {
      try {
        const parsed: unknown = JSON.parse(base.diagnosticJson);
        if (isRecord(parsed)) {
          // SPEC §11 / TD §6.2: the anchor is only usable when it is a
          // well-formed {type, ref}; anything else is UNKNOWN, never coerced.
          // SPEC-PD-PIPELINE-SPINE-001 D2 (read side): when the canonical
          // `anchor` key is absent, a historical `deviationAnchor` pair is
          // recovered through the SAME validation rule — a present-but-
          // malformed legacy pair surfaces in ambiguityNotes instead of
          // silently degrading to "unknown" (rc-9).
          const hasCanonicalAnchor = Object.hasOwn(parsed, 'anchor');
          const rawAnchor = hasCanonicalAnchor ? parsed.anchor : undefined;
          let anchor = parsePainAnchor(rawAnchor);
          if (rawAnchor !== undefined && rawAnchor !== null && anchor === undefined) {
            ambiguityNotes.push(
              `diagnosticJson for task ${task.taskId} carries an unreadable anchor; the anchor is treated as unknown`,
            );
          }
          if (!hasCanonicalAnchor && Object.hasOwn(parsed, 'deviationAnchor')) {
            const recovered = deviationAnchorToPainAnchor(parsed.deviationAnchor);
            if (recovered !== undefined) {
              anchor = recovered;
            } else {
              ambiguityNotes.push(
                `diagnosticJson for task ${task.taskId} carries a deviationAnchor that is not a valid <principleId>@<principleVersion> pair; the anchor is treated as unknown`,
              );
            }
          }
          extra = {
            sourcePainId: SqliteContextAssembler.extractStringField(parsed, 'sourcePainId'),
            reasonSummary: SqliteContextAssembler.extractStringField(parsed, 'reasonSummary'),
            source: SqliteContextAssembler.extractStringField(parsed, 'source'),
            severity: SqliteContextAssembler.extractStringField(parsed, 'severity'),
            sessionIdHint: SqliteContextAssembler.extractStringField(parsed, 'sessionIdHint'),
            agentIdHint: SqliteContextAssembler.extractStringField(parsed, 'agentIdHint'),
            workspaceDir: SqliteContextAssembler.extractStringField(parsed, 'workspaceDir'),
            // PRI-1274 (B1 / P1-3): the verified submission/target turn ids —
            // read-only pointers into painIngress.verifiedHostSession; a
            // malformed block degrades to absence (session-level policy),
            // never to a guessed turn.
            ...SqliteContextAssembler.extractVerifiedTurnIds(parsed),
            anchor,
            provenance: Object.hasOwn(parsed, 'provenance') && (isPainProvenance(parsed.provenance) || parsed.provenance === 'openclaw_context_bound')
              ? (isPainProvenance(parsed.provenance) ? parsed.provenance : 'host_context_bound')
              : undefined,
            hostKind: resolveDiagnosticianHostKind(SqliteContextAssembler.extractStringField(parsed, 'hostKind')),
            provenanceReason: SqliteContextAssembler.extractStringField(parsed, 'provenanceReason'),
            evidence: SqliteContextAssembler.extractEvidence(parsed),
            decisionBoundaryAt: (() => {
              const raw = SqliteContextAssembler.extractStringField(parsed, 'decisionBoundaryAt');
              if (raw === undefined) return undefined;
              if (parseIsoTimestampMs(raw) !== null) return raw.trim();
              ambiguityNotes.push(
                `diagnosticJson for task ${task.taskId} carries an unreadable decisionBoundaryAt; ignored`,
              );
              return undefined;
            })(),
            correctionEvidence: SqliteContextAssembler.extractCorrectionEvidence(parsed),
          };
        } else {
          ambiguityNotes.push(
            `diagnosticJson for task ${task.taskId} parsed to non-object (${Array.isArray(parsed) ? 'array' : typeof parsed}); evidence fields unavailable`,
          );
        }
      } catch (parseErr) {
        ambiguityNotes.push(
          `diagnosticJson for task ${task.taskId} is malformed JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}; evidence fields unavailable`,
        );
      }
    }

    return {
      ...base,
      taskKind: 'diagnostician',
      workspaceDir: base.workspaceDir ?? (extra).workspaceDir ?? '<unknown>',
      reasonSummary: extra.reasonSummary ?? (base as DiagnosticianTaskRecord).reasonSummary ?? '',
      source: extra.source ?? (base as DiagnosticianTaskRecord).source,
      severity: extra.severity ?? (base as DiagnosticianTaskRecord).severity,
      sourcePainId: extra.sourcePainId ?? (base as DiagnosticianTaskRecord).sourcePainId,
      anchor: extra.anchor,
      sessionIdHint: extra.sessionIdHint ?? (base as DiagnosticianTaskRecord).sessionIdHint,
      agentIdHint: extra.agentIdHint ?? (base as DiagnosticianTaskRecord).agentIdHint,
      provenance: extra.provenance,
      hostKind: extra.hostKind,
      provenanceReason: extra.provenanceReason,
      evidence: extra.evidence,
      decisionBoundaryAt: extra.decisionBoundaryAt,
      correctionEvidence: extra.correctionEvidence,
      submissionTurnId: extra.submissionTurnId,
      targetTurnId: extra.targetTurnId,
    };
  }

  /**
   * PRI-1274 (B1 / P1-3): read the verified submission/target turn ids from
   * `painIngress.verifiedHostSession`. Strictly guarded — a malformed block
   * yields neither id (the diagnosis then stays on session-level policy
   * rather than reading a guessed turn).
   */
  private static extractVerifiedTurnIds(parsed: Record<string, unknown>): { submissionTurnId?: string; targetTurnId?: string } {
    const {painIngress} = parsed;
    if (!isRecord(painIngress)) return {};
    const verified = painIngress.verifiedHostSession;
    if (!isRecord(verified) || verified.status !== 'verified') return {};
    const submissionTurnId = typeof verified.submissionTurnId === 'string' && verified.submissionTurnId.length > 0
      ? verified.submissionTurnId
      : undefined;
    const targetTurnId = typeof verified.targetTurnId === 'string' && verified.targetTurnId.length > 0
      ? verified.targetTurnId
      : undefined;
    return {
      ...(submissionTurnId === undefined ? {} : { submissionTurnId }),
      ...(targetTurnId === undefined ? {} : { targetTurnId }),
    };
  }
}
