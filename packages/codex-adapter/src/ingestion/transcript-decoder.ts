/**
 * Codex rollout transcript incremental decoder (Codex Governance Closure
 * Slice A; SPEC rev 2 §9, G1 probe report §6).
 *
 * Decodes a bounded byte window from the durable checkpoint offset and
 * projects ONLY governance-relevant visible facts (SPEC §12 privacy
 * boundary): genuine visible user messages (`content_item_kinds[0] ===
 * "user.text"` — host-injected context arrives as user-role records with
 * other kinds), visible assistant commentary/final messages, and tool
 * execution facts anchored on the `event_msg item_completed
 * CommandExecution` record whose `item.id` IS the hook `tool_use_id` id
 * space (the G1-verified bridge; the model-level `call_id` is a different
 * space). Hidden reasoning BODIES (encrypted_content) are never read — only the
 * optional plaintext `summary` is projected as a `reasoning` observation
 * (PRI-1179). System/developer prompts, world_state, host-injected context,
 * and unknown record bodies are identified by shape and dropped before
 * persistence — never projected, logged, or emitted.
 *
 * Failure classes are distinct (SPEC §14): an incomplete final line (no
 * trailing newline at EOF) is a transient append/flush boundary — the
 * checkpoint does not advance past it and the next ingestion retries; a
 * complete line that fails JSON parsing or envelope validation is a stable
 * malformed record — decoding stops at it without advancing, with a
 * structured reason. Unknown-but-well-formed record types are skipped with
 * a bounded warning and DO advance.
 *
 * PRI-1171 P1: the host-neutral skeleton (TranscriptPort with post-open
 * identity revalidation, batch bounds, stop taxonomy, and the
 * newline-window/incomplete-tail plan) moved to
 * host-runtime/conversation-ingestion/source.ts; this module keeps ONLY the
 * Codex-specific record projection and re-exports the moved names for one
 * version cycle. Behavior is byte-identical (locked by the existing
 * ingestion fixtures).
 */
import {
  CONVERSATION_INGESTION_MAX_BATCH_RECORDS,
  planJsonlWindow,
  type GovernanceObservationInput,
  type GovernanceRollbackMarker,
  type TranscriptDecodeStop,
} from '@principles/host-runtime';

// Compat re-exports (one version cycle): the seam owns the skeleton now.
export {
  CONVERSATION_INGESTION_MAX_BATCH_BYTES as CODEX_INGESTION_MAX_BATCH_BYTES,
  CONVERSATION_INGESTION_MAX_BATCH_RECORDS as CODEX_INGESTION_MAX_BATCH_RECORDS,
  TranscriptReplacedError,
  createNodeTranscriptPort,
} from '@principles/host-runtime';
export type {
  TranscriptReadResult,
  TranscriptExpectedIdentity,
  TranscriptReadRequest,
  TranscriptPort,
  TranscriptDecodeStop,
} from '@principles/host-runtime';

export interface DecodedDelta {
  readonly observations: readonly GovernanceObservationInput[];
  readonly rolloutMeta: {
    rootSessionId: string | null;
    cliVersion: string | null;
    parentRolloutIdentity: string | null;
    agentIdentity: string | null;
    agentDepth: number | null;
  };
  readonly compactionTimestamp: string | null;
  readonly rollbackTurns: readonly number[];
  readonly rollbackMarkers: readonly GovernanceRollbackMarker[];
  readonly stop: TranscriptDecodeStop;
  /** Checkpoint byte offset to commit: start of the first unconsumed byte. */
  readonly nextByteOffset: number;
  /** Highest ordinal consumed (for the checkpoint's last_ordinal). */
  readonly lastOrdinal: number;
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function metadataTurnId(payload: Record<string, unknown>): string | null {
  const passthrough = own(payload, 'internal_chat_message_metadata_passthrough');
  if (!isRecord(passthrough)) return null;
  const turnId = own(passthrough, 'turn_id');
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
}

function contentItemKinds(payload: Record<string, unknown>): readonly string[] {
  const passthrough = own(payload, 'internal_chat_message_metadata_passthrough');
  if (!isRecord(passthrough)) return [];
  const kinds = own(passthrough, 'content_item_kinds');
  if (!Array.isArray(kinds)) return [];
  return kinds.every(kind => typeof kind === 'string') ? kinds : [];
}

function joinContentText(payload: Record<string, unknown>, kinds: readonly string[]): string | null {
  const content = own(payload, 'content');
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  // Keep the host's position mapping intact. Image wrappers are transport
  // markup, absent from both UserPromptSubmit and item_completed.
  if (content.length !== kinds.length) return null;
  for (const [index,item] of content.entries()) {
    if (kinds[index] !== 'user.text') continue;
    if (!isRecord(item) || own(item,'type') !== 'input_text') return null;
    const text = own(item,'text');
    if (typeof text !== 'string') return null;
    parts.push(text);
  }
  return parts.length > 0 ? parts.join('') : null;
}

interface DecodeContext {
  readonly rolloutIdentity: string;
  readonly fallbackRootSessionId: string | null;
  readonly nowIso: string;
  observations: GovernanceObservationInput[];
  meta: { rootSessionId: string | null; cliVersion: string | null; parentRolloutIdentity: string | null; agentIdentity: string | null; agentDepth: number | null };
  // Model-call enrichment is optional; native completion identity is authoritative.
  modelCallsByTurn: Map<string, Map<string, string | null>>;
  /**
   * PRI-1179: latest turn identity observed in the window. `response_item`
   * reasoning records carry no turn metadata of their own, so their turn comes
   * from the enclosing turn's event records (transcript order). Null until the
   * window sees one — reasoning is then skipped, never attributed blindly.
   */
  currentTurnId: string | null;
  compactionTimestamp: string | null;
  rollbackMarkers: GovernanceRollbackMarker[];
  warnings: string[];
}

function warnBounded(context: DecodeContext, warning: string): void {
  if (context.warnings.length < 16) context.warnings.push(warning);
}

function applySessionMeta(context: DecodeContext, payload: Record<string, unknown>): void {
  const sessionId = own(payload, 'session_id');
  if (typeof sessionId === 'string' && sessionId.length > 0 && context.meta.rootSessionId === null) {
    // Root-session lineage only. For subagent rollouts this value is the
    // PARENT thread id (G1 §4 collision trap) — rollout identity comes from
    // the file uuid, never from session_meta.session_id.
    context.meta.rootSessionId = sessionId;
  }
  const cliVersion = own(payload, 'cli_version');
  if (typeof cliVersion === 'string' && cliVersion.length > 0 && context.meta.cliVersion === null) {
    context.meta.cliVersion = cliVersion;
  }
  const source = own(payload, 'source');
  const spawn = isRecord(source) ? own(source, 'subagent') : undefined;
  const threadSpawn = isRecord(spawn) ? own(spawn, 'thread_spawn') : undefined;
  if (isRecord(threadSpawn)) {
    const parentThreadId = own(threadSpawn, 'parent_thread_id');
    if (typeof parentThreadId === 'string' && parentThreadId.length > 0) context.meta.parentRolloutIdentity = parentThreadId;
    const nickname = own(threadSpawn, 'agent_nickname');
    const agentPath = own(threadSpawn, 'agent_path');
    const identity = typeof nickname === 'string' && nickname.length > 0 ? nickname : typeof agentPath === 'string' && agentPath.length > 0 ? agentPath : null;
    if (identity !== null) context.meta.agentIdentity = identity;
    const depth = own(threadSpawn, 'depth');
    if (typeof depth === 'number' && Number.isInteger(depth) && depth >= 0) context.meta.agentDepth = depth;
  } else {
    const forkedFrom = own(payload, 'forked_from_id');
    if (typeof forkedFrom === 'string' && forkedFrom.length > 0 && context.meta.parentRolloutIdentity === null) {
      context.meta.parentRolloutIdentity = forkedFrom;
    }
  }
}

// Desktop answers to structured questions reuse the active turn id.
// They do not replace the original prompt or constitute a new user turn.
function isQuestionReply(text: string | null): boolean {
  const body = text?.trim();
  const start = '<send_user_message_question_reply>';
  const end = '</send_user_message_question_reply>';
  if (!body?.startsWith(start) || !body.endsWith(end)) return false;
  try {
    const replies: unknown = JSON.parse(body.slice(start.length, -end.length));
    return Array.isArray(replies) && replies.length > 0 && replies.every((entry:unknown) =>
      isRecord(entry) && typeof own(entry,'questionItemId') === 'string'
      && typeof own(entry,'question') === 'string' && typeof own(entry,'answer') === 'string');
  } catch { return false; }
}

function joinItemText(item: Record<string, unknown>): string | null {
  const content = own(item, 'content');
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    // UserMessage items use "text", AgentMessage items use "Text".
    const type = own(entry, 'type');
    if ((type === 'text' || type === 'Text') && typeof own(entry, 'text') === 'string') {
      parts.push(own(entry, 'text') as string);
    }
  }
  return parts.length > 0 ? parts.join('') : null;
}

/**
 * PRI-1179: the storable face of a Codex reasoning record. The rollout stores
 * the reasoning body encrypted (`encrypted_content`, never read) and an
 * optional `summary: [{ type: 'summary_text', text }]`. Only that summary text
 * is evidence; no summary means nothing is stored (not a degradation).
 */
function joinReasoningSummary(payload: Record<string, unknown>): string | null {
  const summary = own(payload, 'summary');
  if (!Array.isArray(summary)) return null;
  const parts: string[] = [];
  for (const entry of summary) {
    if (!isRecord(entry)) continue;
    if (own(entry, 'type') !== 'summary_text') continue;
    const text = own(entry, 'text');
    if (typeof text === 'string' && text.trim().length > 0) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

function observationBase(context: DecodeContext, turnId: string): Pick<GovernanceObservationInput, 'hostKind' | 'rolloutIdentity' | 'rootSessionId' | 'hostTurnId'> {
  return {
    hostKind: 'codex',
    rolloutIdentity: context.rolloutIdentity,
    rootSessionId: context.meta.rootSessionId ?? context.fallbackRootSessionId ?? turnId,
    hostTurnId: turnId,
  };
}

interface ProjectedRecord {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly ordinal: number;
  readonly recordByteStart: number;
  readonly timestamp: string | null;
}

function projectRecord(context: DecodeContext, record: ProjectedRecord): void {
  const { type, payload, ordinal, recordByteStart, timestamp } = record;
  const observedAt = timestamp ?? context.nowIso;

  if (type === 'session_meta') {
    applySessionMeta(context, payload);
    return;
  }
  if (type === 'compacted') {
    // Marker: replacement_history becomes the logical history going forward;
    // replaced records must not be re-imported as new turns (G1 §6). The
    // store tombstones prior unpromoted observations at ingest time.
    context.compactionTimestamp = observedAt;
    return;
  }
  if (type === 'world_state' || type === 'inter_agent_communication_metadata') {
    // Environment/host snapshots — identified and dropped (privacy boundary).
    return;
  }
  if (type === 'turn_context') {
    // Per-turn host configuration (sandbox/permissions/model) — known type,
    // no governance projection, no warning.
    return;
  }
  if (type === 'token_usage_record') {
    // 0.180.0-alpha.5+ (desktop probe 2026-12-28): per-response token accounting
    // (model, usage totals). Known, carries no conversation evidence. Without
    // this branch it fills the bounded warning budget on every real batch.
    return;
  }

  if (type === 'response_item') {
    const payloadType = own(payload, 'type');
    if (payloadType === 'reasoning') {
      // PRI-1179: the rollout carries the hidden reasoning ONLY as
      // `encrypted_content` plus an OPTIONAL plaintext `summary` array. The
      // encrypted blob is never read; the summary is the one storable face.
      const summaryText = joinReasoningSummary(payload);
      if (summaryText === null) return; // no summary → nothing to store
      const itemId = own(payload, 'id');
      const turnId = metadataTurnId(payload) ?? context.currentTurnId;
      if (turnId === null || typeof itemId !== 'string' || itemId.length === 0) {
        warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
        return;
      }
      context.observations.push({
        ...observationBase(context, turnId),
        kind: 'reasoning',
        logicalObservationKey: `codex|${context.rolloutIdentity}|${turnId}|reasoning:${itemId}`,
        transcriptRecordKey: `codex|${context.rolloutIdentity}|${ordinal}`,
        recordOrdinal: ordinal,
        recordByteStart,
        visibleText: summaryText,
        source: 'transcript',
        completeness: 'complete',
        observedAt,
      });
      return;
    }
    if (payloadType === 'custom_tool_call' || payloadType === 'function_call') {
      const turnId = metadataTurnId(payload);
      const callId = own(payload, 'call_id');
      const name = own(payload, 'name');
      if (turnId !== null && typeof callId === 'string' && callId.length > 0
        && typeof name === 'string' && name.length > 0) {
        const calls = context.modelCallsByTurn.get(turnId) ?? new Map<string, string | null>();
        const previous = calls.get(callId);
        // Repeated identical evidence is fine; conflicting name evidence is
        // ambiguous, so never use either name to enrich the native completion.
        calls.set(callId, previous === undefined || previous === name ? name : null);
        context.modelCallsByTurn.set(turnId, calls);
      }
      return;
    }
    if (payloadType === 'message' && own(payload, 'role') === 'user') {
      // 0.150.1 marks genuine visible user input with content_item_kinds[0]
      // === "user.text"; host-injected context carries other kinds. 0.148.0
      // does not emit content_item_kinds at all, so this channel is used ONLY
      // when the discriminator exists — the authoritative cross-version user
      // channel is the item_completed UserMessage record below.
      const kinds = contentItemKinds(payload);
      if (kinds.length === 0 || kinds[0] !== 'user.text') return;
      const turnId = metadataTurnId(payload);
      if (turnId === null) {
        warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
        return;
      }
      const text = joinContentText(payload, kinds);
      if (isQuestionReply(text)) { warnBounded(context, 'desktop_question_reply_skipped'); return; }
      context.observations.push({
        ...observationBase(context, turnId),
        kind: 'user_turn',
        logicalObservationKey: `codex|${context.rolloutIdentity}|${turnId}|user`,
        transcriptRecordKey: `codex|${context.rolloutIdentity}|${ordinal}`,
        recordOrdinal: ordinal,
        recordByteStart,
        visibleText: text ?? undefined,
        source: 'transcript',
        completeness: text !== null ? 'complete' : 'partial',
        observedAt,
        ...(timestamp !== null ? { nativeUserMessageTime: timestamp } : {}),
      });
      return;
    }
    // Assistant/developer response_item messages are not projected here: the
    // item_completed AgentMessage channel is the cross-version visible
    // assistant source (0.148.0 lacks content_item_kinds discriminators).
    return;
  }

  if (type === 'event_msg') {
    const payloadType = own(payload, 'type');
    // PRI-1179: turn identity for records that cannot carry their own (the
    // reasoning response_item). Transcript order makes the latest event-level
    // turn the enclosing one.
    const eventTurnId = own(payload, 'turn_id');
    if (typeof eventTurnId === 'string' && eventTurnId.length > 0) context.currentTurnId = eventTurnId;
    if (payloadType === 'item_completed') {
      const item = own(payload, 'item');
      if (!isRecord(item)) return;
      const itemType = own(item, 'type');
      const turnId = own(payload, 'turn_id');
      if (itemType === 'UserMessage') {
        // Only genuine visible user turns produce UserMessage completions —
        // host-injected context never does (both supported versions).
        if (typeof turnId !== 'string' || turnId.length === 0) {
          warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
          return;
        }
        const text = joinItemText(item);
        if (isQuestionReply(text)) { warnBounded(context, 'desktop_question_reply_skipped'); return; }
        context.observations.push({
          ...observationBase(context, turnId),
          kind: 'user_turn',
          logicalObservationKey: `codex|${context.rolloutIdentity}|${turnId}|user`,
          transcriptRecordKey: `codex|${context.rolloutIdentity}|${ordinal}`,
        recordOrdinal: ordinal,
          recordByteStart,
          visibleText: text ?? undefined,
          source: 'transcript',
          completeness: text !== null ? 'complete' : 'partial',
          observedAt,
          ...(timestamp !== null ? { nativeUserMessageTime: timestamp } : {}),
        });
        return;
      }
      if (itemType === 'AgentMessage') {
        if (typeof turnId !== 'string' || turnId.length === 0) {
          warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
          return;
        }
        const itemId = own(item, 'id');
        if (typeof itemId !== 'string' || itemId.length === 0) {
          warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
          return;
        }
        const text = joinItemText(item);
        // AgentMessage phase sits on the item (fixture-verified; keep the
        // payload sibling as a tolerated alternative).
        const phase = own(item, 'phase') ?? own(payload, 'phase');
        context.observations.push({
          ...observationBase(context, turnId),
          kind: 'assistant_turn',
          logicalObservationKey: `codex|${context.rolloutIdentity}|${turnId}|${itemId}`,
          transcriptRecordKey: `codex|${context.rolloutIdentity}|${ordinal}`,
        recordOrdinal: ordinal,
          recordByteStart,
          assistantItemId: itemId,
          phase: typeof phase === 'string' ? phase : undefined,
          visibleText: text ?? undefined,
          source: 'transcript',
          completeness: text !== null ? 'complete' : 'partial',
          observedAt,
        });
        return;
      }
      if (itemType === 'CommandExecution') {
        const toolUseId = own(item, 'id');
        if (typeof toolUseId !== 'string' || toolUseId.length === 0 || typeof turnId !== 'string' || turnId.length === 0) {
          warnBounded(context, `observation_skipped_missing_identity:${ordinal}`);
          return;
        }
        // Only the exact recorded native call id can justify model-call
        // enrichment. Older code-mode wrappers can have a different parent id,
        // and unrelated tools or parallel completions can interleave in a turn.
        // Do not borrow a model call merely because it appeared first.
        const pairedName = context.modelCallsByTurn.get(turnId)?.get(toolUseId) ?? null;
        const exitCode = own(item, 'exit_code');
        const command = own(item, 'command');
        const stdout = own(item, 'stdout');
        const stderr = own(item, 'stderr');
        const combined = own(item, 'aggregated_output');
        context.observations.push({
          ...observationBase(context, turnId),
          kind: 'tool_call',
          logicalObservationKey: `codex|${context.rolloutIdentity}|${toolUseId}`,
          transcriptRecordKey: `codex|${context.rolloutIdentity}|${ordinal}`,
        recordOrdinal: ordinal,
          recordByteStart,
          toolUseId,
          transcriptToolCallId: pairedName !== null ? toolUseId : undefined,
          toolFacts: {
            toolName: 'Bash', // Native CommandExecution is shell evidence, not a model-tool verdict.
            exitCode: typeof exitCode === 'number' ? exitCode : null,
            command: Array.isArray(command) ? command.filter((part): part is string => typeof part === 'string').slice(0, 8) : null,
            stdout: typeof stdout === 'string' ? stdout : null,
            stderr: typeof stderr === 'string' ? stderr : null,
            // A merged native stream has no truthful stdout/stderr attribution.
            // Keep it once, only when neither explicit stream was supplied.
            ...(typeof stdout !== 'string' && typeof stderr !== 'string' && typeof combined === 'string'
              ? { output: combined } : {}),
          },
          source: 'transcript',
          completeness: 'complete',
          observedAt,
          // PRI-1378: carry the record's own clock (only when it has one) so
          // the verified-outcome writer can stamp the recorded event time
          // instead of the replay/write time on a from-zero ingestion.
          ...(timestamp !== null ? { nativeRecordTime: timestamp } : {}),
        });
        return;
      }
      return;
    }
    if (payloadType === 'thread_rolled_back') {
      // Documented rule (G1 runtime contract, thread_rollout_truncation.rs):
      // rollback appends a marker carrying num_turns; physical records remain
      // while effective logical history is truncated.
      const numTurns = own(payload, 'num_turns');
      if (typeof numTurns === 'number' && Number.isInteger(numTurns) && numTurns > 0) {
        context.rollbackMarkers.push({ numTurns, recordByteStart });
      }
      return;
    }
    // task_started / turn_context / token_count / task_complete /
    // thread_settings_applied: known turn bookkeeping — no projection.
    return;
  }

  warnBounded(context, `unknown_record_type_skipped:${type}`);
}

export interface DecodeTranscriptWindowInput {
  readonly bytes: Buffer;
  readonly fileOffset: number;
  /** True when bytes.length did not reach EOF — the window was cut by the bounded read. */
  readonly byteBoundReached: boolean;
  readonly rolloutIdentity: string;
  readonly fallbackRootSessionId: string | null;
  readonly nowIso: string;
}

interface DecodedLine {
  readonly record: Record<string, unknown> | null; // null = the line did not parse
  readonly type: string | null;
  readonly ordinal: number | null;
  readonly timestamp: string | null;
  readonly payload: Record<string, unknown> | null;
}

function decodeLine(lineBytes: Buffer): DecodedLine {
  const text = lineBytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { record: null, type: null, ordinal: null, timestamp: null, payload: null };
  }
  if (!isRecord(parsed)) return { record: null, type: null, ordinal: null, timestamp: null, payload: null };
  const type = own(parsed, 'type');
  const ordinal = own(parsed, 'ordinal');
  const timestamp = own(parsed, 'timestamp');
  const payload = own(parsed, 'payload');
  const validEnvelope = typeof type === 'string' && type.length > 0
    && typeof ordinal === 'number' && Number.isInteger(ordinal)
    && (payload === undefined || isRecord(payload));
  if (!validEnvelope) {
    return { record: parsed, type: null, ordinal: typeof ordinal === 'number' && Number.isInteger(ordinal) ? ordinal : null, timestamp: null, payload: null };
  }
  return {
    record: parsed,
    type,
    ordinal,
    timestamp: typeof timestamp === 'string' ? timestamp : null,
    payload: payload === undefined ? {} : payload,
  };
}

function finish(context: DecodeContext, nextByteOffset: number, lastOrdinal: number): Omit<DecodedDelta, 'stop'> {
  return {
    observations: context.observations,
    rolloutMeta: context.meta,
    compactionTimestamp: context.compactionTimestamp,
    rollbackTurns: context.rollbackMarkers.map(marker => marker.numTurns),
    rollbackMarkers: context.rollbackMarkers,
    nextByteOffset,
    lastOrdinal,
    warnings: context.warnings,
  };
}

export function decodeTranscriptWindow(input: DecodeTranscriptWindowInput): DecodedDelta {
  const context: DecodeContext = {
    rolloutIdentity: input.rolloutIdentity,
    fallbackRootSessionId: input.fallbackRootSessionId,
    nowIso: input.nowIso,
    observations: [],
    meta: { rootSessionId: null, cliVersion: null, parentRolloutIdentity: null, agentIdentity: null, agentDepth: null },
    modelCallsByTurn: new Map(),
    currentTurnId: null,
    compactionTimestamp: null,
    rollbackMarkers: [],
    warnings: [],
  };

  const { bytes } = input;
  if (bytes.length === 0) {
    return { ...finish(context, input.fileOffset, -1), stop: { kind: 'eof' } };
  }

  // PRI-1171: the newline-window split (complete lines + unterminated tail)
  // comes from the seam's planJsonlWindow — the same byte-exact
  // incomplete-tail semantics every host inherits.
  const plan = planJsonlWindow(bytes, input.fileOffset);

  let lastOrdinal = -1;
  let recordsConsumed = 0;

  for (const { bytes: lineBytes, recordByteStart } of plan.lines) {
    if (lineBytes.length === 0 || lineBytes.toString('utf8').trim().length === 0) continue;
    if (recordsConsumed >= CONVERSATION_INGESTION_MAX_BATCH_RECORDS) {
      return { ...finish(context, recordByteStart, lastOrdinal), stop: { kind: 'byte_bound' } };
    }
    const line = decodeLine(lineBytes);
    if (line.record === null || line.type === null) {
      // A newline-terminated line that does not parse (or fails the record
      // envelope) is a stable malformed record: stop here without advancing
      // past it (SPEC §14.2).
      return { ...finish(context, recordByteStart, lastOrdinal), stop: { kind: 'malformed', ordinal: line.ordinal } };
    }
    recordsConsumed += 1;
    lastOrdinal = line.ordinal as number;
    projectRecord(context, { type: line.type, payload: line.payload ?? {}, ordinal: line.ordinal as number, recordByteStart, timestamp: line.timestamp });
  }

  if (plan.tail !== null) {
    const tailStart = plan.tail.startOffset; // byte offset where the unterminated tail begins
    if (input.byteBoundReached) {
      // The window ended mid-line because of the byte bound — the line is not
      // known-incomplete; leave it wholly unread and report bounded lag.
      if (plan.lines.length === 0) {
        return { ...finish(context, input.fileOffset, lastOrdinal), stop: { kind: 'oversized_record' } };
      }
      return { ...finish(context, tailStart, lastOrdinal), stop: { kind: 'byte_bound' } };
    }
    const line = decodeLine(plan.tail.bytes);
    if (line.record !== null && line.type !== null) {
      // A parseable final line without a trailing newline is a complete
      // record; consume it and advance the checkpoint to EOF.
      lastOrdinal = line.ordinal as number;
      projectRecord(context, { type: line.type, payload: line.payload ?? {}, ordinal: line.ordinal as number, recordByteStart: tailStart, timestamp: line.timestamp });
      return { ...finish(context, tailStart + plan.tail.bytes.length, lastOrdinal), stop: { kind: 'eof' } };
    }
    // Incomplete final line: transient append/flush boundary — do not
    // advance past the previous record; the next ingestion retries (SPEC §14.1).
    return { ...finish(context, tailStart, lastOrdinal), stop: { kind: 'incomplete_tail' } };
  }

  return { ...finish(context, plan.completeEndOffset, lastOrdinal), stop: input.byteBoundReached ? { kind: 'byte_bound' } : { kind: 'eof' } };
}
