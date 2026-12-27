/**
 * WorkBuddy input decoder — stdin JSON → unified HostEvent.
 *
 * CONTRACT SOURCE (frozen): tests/fixtures/host-contract/hook-runtime-contract.json,
 * captured by Phase 0 real-host probes P01–P06 on WorkBuddy Desktop 5.8.1 /
 * engine 2.161.0 (2026-10-12). Every required-field set below mirrors that
 * contract's per-event `payloadFields.required` exactly; the 10 real payload
 * fixtures under tests/fixtures/host-contract/events/ are the decode tests'
 * primary inputs.
 *
 * Runtime Contract rules applied (AGENTS.md §9):
 * - rc-1/rc-2: the payload is `unknown`; every consumed field is guarded, never
 *   `as`-cast;
 * - rc-3: missing/malformed required fields fail loud via WorkBuddyDecoderError;
 * - rc-6: sessionId/turnId/toolCallId all come from the SAME raw payload — a
 *   missing id is left undefined, never fabricated from timestamps/hashes;
 * - rc-5: Object.hasOwn-based own-field reads.
 *
 * SPEC workbuddy-host-adapter §4.2 decisions frozen here:
 * - SessionStart has NO cwd (probe P00) — workspaceDir is left empty for the
 *   process entry to replace with the resolved governance workspace;
 * - generation_id → context.turnId (present on all observed events, stable
 *   within one turn); call_id (= tool_use_id) → context.toolCallId; both
 *   OPTIONAL per the frozen contract — undefined stays undefined;
 * - transcript_path is validated for TYPE only and never opened HERE; reading
 *   it is the `ingestion/` TranscriptSourceAdapter's job, reached ONLY through
 *   the shared pipeline's flag + consent gates (PRI-1171 P2 ticket ④ supplies
 *   the decoder, ticket ⑤ wires the hooks/worker, ticket ⑥ adds flag + consent).
 *   This codec must not open the transcript itself — the privacy boundary is
 *   the gated ingestion entry, not this type validation;
 * - permission_mode is type-validated and retained WITHOUT granting any extra
 *   authority — bypassPermissions never bypasses the governance gate;
 * - PostToolUseFailure (thrown tool errors) maps onto the SAME after_tool_call
 *   pain path as PostToolUse: a thrown tool error is a real tool failure.
 *   Registration history (OD-02, evidence-driven): v1 did NOT register it —
 *   P03 was then read as "ordinary failures already reach PostToolUse". The
 *   independent re-verification (2026-10-13, engine 2.161.0 sha256 1b1a01bc…,
 *   scripts/dev/workbuddy-probe/probe-post-tool-use-failure.mjs) FALSIFIED
 *   that reading: a Write to an existing-but-not-read file emits ONLY
 *   PostToolUseFailure (tool_error_code=2009, thrown `error`, NO
 *   tool_response) — PostToolUse never fires for that failure class. hooks.json
 *   therefore registers the event (matcher '*'), still without adding a core
 *   event kind: the payload normalizes to the shared failure envelope below.
 */
import path from 'node:path';
import type { HostEvent, HostEventContext, HostEventKind } from '@principles/core/host';

const HOST_CONTRACT_BASELINE = 'WorkBuddy Desktop 5.8.1 / engine 2.161.0 (Phase 0 probe contract, 2026-10-12)';

export const WORKBUDDY_EVENT_PRE_TOOL_USE = 'PreToolUse';
export const WORKBUDDY_EVENT_POST_TOOL_USE = 'PostToolUse';
export const WORKBUDDY_EVENT_POST_TOOL_USE_FAILURE = 'PostToolUseFailure';
export const WORKBUDDY_EVENT_USER_PROMPT_SUBMIT = 'UserPromptSubmit';
export const WORKBUDDY_EVENT_SESSION_START = 'SessionStart';
/** PRI-1171 P2 ticket ⑤: turn-complete trigger for conversation ingestion. */
export const WORKBUDDY_EVENT_STOP = 'Stop';

const EVENT_KINDS = new Map<string, HostEventKind>([
  [WORKBUDDY_EVENT_PRE_TOOL_USE, 'before_tool_call'],
  [WORKBUDDY_EVENT_POST_TOOL_USE, 'after_tool_call'],
  [WORKBUDDY_EVENT_POST_TOOL_USE_FAILURE, 'after_tool_call'],
  [WORKBUDDY_EVENT_USER_PROMPT_SUBMIT, 'before_prompt_build'],
  [WORKBUDDY_EVENT_SESSION_START, 'session_start'],
  [WORKBUDDY_EVENT_STOP, 'turn_complete'],
]);

export class WorkBuddyDecoderError extends Error {
  constructor(readonly reason: string, readonly nextAction: string) {
    super(`WorkBuddy input decode failed: ${reason}`);
    this.name = 'WorkBuddyDecoderError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const candidate = own(value, key);
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new WorkBuddyDecoderError(`missing or malformed required field "${key}"`, `Use the exact ${HOST_CONTRACT_BASELINE} ${key} field.`);
  }
  return candidate;
}

/** Required-presence field whose value may legitimately be null (transcript_path). */
function requiredNullableString(value: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(value, key)) throw new WorkBuddyDecoderError(`missing required field "${key}"`, `Use the exact ${HOST_CONTRACT_BASELINE} ${key} field.`);
  const candidate = own(value, key);
  if (candidate !== null && typeof candidate !== 'string') {
    throw new WorkBuddyDecoderError(`malformed required field "${key}"`, `${key} must be a string or null.`);
  }
  return candidate;
}

/**
 * Transcript-path presence for Stop — TWO documented spellings, no capture.
 *
 * The official WorkBuddy hooks reference (§"Stop & SubagentStop Input") shows
 * `transcript_path`; the capability-matrix Table A cited by
 * ingestion/transcript-path.ts names `agent_transcript_path`. Neither Stop
 * payload has been captured from a real host run (NOT_RUN), so requiring
 * either spelling ALONE would fail-closed on the other and drop the whole
 * turn (the ingestion orchestrator already accepts both hints). The union is
 * therefore the only contract this codec can honestly enforce: at least one
 * key must be PRESENT, and every present key must be string|null. Absence of
 * both still fails loud (rc-3).
 */
function requireStopTranscriptPath(value: Record<string, unknown>): void {
  const hasTranscriptPath = Object.hasOwn(value, 'transcript_path');
  const hasAgentTranscriptPath = Object.hasOwn(value, 'agent_transcript_path');
  if (!hasTranscriptPath && !hasAgentTranscriptPath) {
    throw new WorkBuddyDecoderError(
      'missing required field "transcript_path"',
      'A WorkBuddy Stop payload must carry transcript_path or agent_transcript_path (both spellings are documented; the union is accepted until a real Stop payload is captured).',
    );
  }
  if (hasTranscriptPath) requiredNullableString(value, 'transcript_path');
  if (hasAgentTranscriptPath) requiredNullableString(value, 'agent_transcript_path');
}

function requiredRecord(value: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!Object.hasOwn(value, key)) throw new WorkBuddyDecoderError(`missing required field "${key}"`, `Use the exact ${HOST_CONTRACT_BASELINE} ${key} field.`);
  const candidate = own(value, key);
  if (!isRecord(candidate)) {
    throw new WorkBuddyDecoderError(`malformed required field "${key}"`, `${key} must be a JSON object.`);
  }
  return candidate;
}

/** Optional field CONSUMED for lineage: absent → undefined; present-but-invalid → fail loud (rc-3/rc-6). */
function consumedOptionalString(value: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(value, key)) return undefined;
  const candidate = own(value, key);
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new WorkBuddyDecoderError(`malformed optional field "${key}"`, `${key} must be a non-empty string when present.`);
  }
  return candidate;
}

/** Optional field NOT consumed for logic: type-check only when present, value retained nowhere. */
function validateOptionalStringType(value: Record<string, unknown>, key: string): void {
  if (!Object.hasOwn(value, key)) return;
  const candidate = own(value, key);
  if (typeof candidate !== 'string') {
    throw new WorkBuddyDecoderError(`malformed optional field "${key}"`, `${key} must be a string when present.`);
  }
}

function requiredAbsoluteCwd(value: Record<string, unknown>): string {
  const cwd = requiredString(value, 'cwd');
  if (!path.isAbsolute(cwd)) {
    throw new WorkBuddyDecoderError('cwd is not an absolute path', 'WorkBuddy hook payloads carry the absolute project cwd.');
  }
  return cwd;
}

function field(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

/**
 * SPEC §4.2 failure normalization: WorkBuddy marks tool failure through
 * explicit shapes — `{is_error:true,...}` (Read failures), Bash
 * `{exitCode>0, error}` — while SUCCESS may be a bare STRING (rendered Read
 * output).
 *
 * SPEC-RULECODE-HOST-PROMOTION-001 R2: on the PostToolUse channel the FROZEN
 * host contract (Phase 0 baseline; see the channel table at the top of this
 * file) is itself completion evidence — PostToolUseFailure is a SEPARATE
 * registration and "PostToolUse never fires for that failure class". A
 * response with NO failure marker on THIS channel is therefore a completed
 * success, not an unconfirmed shape: the durable tool_calls row must record
 * `success` so the WorkBuddy rule-context provider can assemble a real
 * history window (an `unknown` row is rejected by the shared history
 * validator, which would leave the provider permanently unavailable on this
 * host). String-ness ALONE still proves nothing on any other channel — the
 * classification rides on the channel contract, and every DETECTED failure
 * is still wrapped `{result, error}` so the shared classifier can never
 * miss it. Missing exitCode on a detected failure NEVER defaults to success.
 */
export function normalizeWorkbuddyToolResponse(toolResponse: unknown, eventForDiagnostics: string): unknown {
  if (typeof toolResponse === 'string') {
    // Wrap under a NON-`result` key: the shared classifier treats a record
    // envelope as a structured completion, but a string inside `result` would
    // still hit its text-only → unknown branch. `toolResponse` preserves the
    // rendered text verbatim while the envelope carries the channel-contract
    // completion.
    return eventForDiagnostics === 'PostToolUse'
      ? { toolResponse }
      : toolResponse;
  }
  if (Array.isArray(toolResponse)) {
    // PRI-1275: MCP tool completions arrive as the CallToolResult CONTENT
    // BLOCK ARRAY (`[{type:'text',text:…}, …]`) — probe-verified on the real
    // installed engine (CodeBuddy Code 2.165.0, 2026-11-24): the engine puts
    // `result.content` directly into the PostToolUse `tool_response`. The
    // channel contract still holds (PostToolUseFailure is the separate
    // failure registration), and the shared classifier already classifies an
    // array envelope as success (normalizeOutcome). rc-4: validating "is
    // array" is not enough — every content block must be a record; anything
    // else is a malformed completion and fails loud. The array passes through
    // UNCHANGED: the structured-receipt fallback reads the exact blocks.
    if (toolResponse.length === 0 || !toolResponse.every((block) => typeof block === 'object' && block !== null)) {
      throw new WorkBuddyDecoderError(`malformed required field "tool_response"`, `${eventForDiagnostics} MCP tool_response must be a non-empty array of content-block objects from ${HOST_CONTRACT_BASELINE}.`);
    }
    return toolResponse;
  }
  if (!isRecord(toolResponse)) {
    throw new WorkBuddyDecoderError(`malformed required field "tool_response"`, `${eventForDiagnostics} tool_response must be the rendered string, the engine result object, or the MCP content-block array from ${HOST_CONTRACT_BASELINE}.`);
  }
  const isError = field(toolResponse, 'is_error') === true;
  const exitCodeValue = field(toolResponse, 'exitCode');
  const exitCode = typeof exitCodeValue === 'number' ? exitCodeValue : undefined;
  const errorValue = field(toolResponse, 'error');
  const errorText = typeof errorValue === 'string' && errorValue.trim().length > 0 ? errorValue : undefined;
  const failed = isError || (exitCode !== undefined && exitCode > 0) || errorText !== undefined;
  if (!failed) {
    // An object envelope is already a structured completion for the shared
    // classifier (normalizeOutcome: record ⇒ success) — pass through.
    return toolResponse;
  }
  const toolErrorCode = field(toolResponse, 'tool_error_code');
  let explicitError: string;
  if (errorText !== undefined) {
    explicitError = errorText;
  } else {
    const codeSuffix = typeof toolErrorCode === 'string' && toolErrorCode.length > 0 ? ` tool_error_code=${toolErrorCode}` : '';
    explicitError = `workbuddy tool failure: is_error=true${codeSuffix}`;
  }
  return { result: toolResponse, error: explicitError };
}

/**
 * Decode one raw WorkBuddy stdin payload into the host-neutral HostEvent.
 *
 * Validates the event name against the frozen capability matrix, requires the
 * fields that event really carries (Stop: transcript path variants), and
 * throws {@link WorkBuddyDecoderError} with a reason + nextAction on any
 * contract violation. Absent optional identity is never fabricated (rc-6).
 */
export function decodeWorkbuddyInput(raw: unknown): HostEvent {
  if (!isRecord(raw)) throw new WorkBuddyDecoderError('stdin payload is not a JSON object', 'Run this executable only as a WorkBuddy command hook.');
  const eventName = requiredString(raw, 'hook_event_name');
  const kind = EVENT_KINDS.get(eventName);
  if (!kind) {
    throw new WorkBuddyDecoderError(`unknown hook_event_name "${eventName}"`, 'Configure only PreToolUse, PostToolUse, PostToolUseFailure, UserPromptSubmit, SessionStart, or Stop.');
  }
  const sessionId = requiredString(raw, 'session_id');
  if (eventName === WORKBUDDY_EVENT_STOP) requireStopTranscriptPath(raw);
  else requiredNullableString(raw, 'transcript_path');
  // ID mapping (frozen contract §ids): generation_id → turnId on every event
  // where the host provides it; call_id (= tool_use_id) → toolCallId. Neither
  // is ever fabricated when missing (rc-6).
  const turnId = consumedOptionalString(raw, 'generation_id');
  const base = { sessionId, ...(turnId !== undefined ? { turnId } : {}) };

  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §5.3: `model` is an OBSERVED
  // OPTIONAL field of the frozen host contract — the only model identity
  // this host exposes (no capacity field exists). Consumed SOFTLY (absent or
  // malformed → undefined, fixed-budget fallback) rather than
  // consumedOptionalString's fail-loud: SPEC §8.6 forbids metadata failure
  // from blocking the host conversation, and a bad model string degrades to
  // the legacy budget instead of erroring the hook. Dynamic support is
  // therefore name-only: the id is derived ONLY when every catalog entry for
  // that id agrees on one window (`pi_catalog_model_id`); a contradiction
  // falls back with `catalog_ambiguous_model_id` — never a guessed capacity.
  const rawModel = own(raw, 'model');
  const modelId = typeof rawModel === 'string' && rawModel.trim().length > 0 ? rawModel : undefined;
  const modelContext = modelId !== undefined ? { modelId } : undefined;
  const baseWithContext = modelContext !== undefined ? { ...base, modelContext } : base;

  let context: HostEventContext;
  let rawPayload: unknown = raw;
  if (kind === 'turn_complete') {
    // WorkBuddy Stop carries NO cwd and NO tool tuple (official hooks
    // reference §Stop). The ingestion orchestrator locates the transcript
    // from the payload's transcript_path / agent_transcript_path hints; a
    // fabricated cwd here would silently point at the wrong project.
    // rawPayload stays the ORIGINAL payload so those hints survive.
    const stopActive = own(raw, 'stop_hook_active');
    if (stopActive !== undefined && typeof stopActive !== 'boolean') {
      throw new WorkBuddyDecoderError('invalid field "stop_hook_active"', 'The WorkBuddy Stop hook must supply stop_hook_active as a boolean.');
    }
    validateOptionalStringType(raw, 'permission_mode');
    // agent_transcript_path is type-validated by requireStopTranscriptPath,
    // which (unlike validateOptionalStringType) also accepts an explicit null.
    context = { ...baseWithContext, workspaceDir: '' };
  } else if (kind === 'session_start') {
    // SessionStart has NO cwd (probe P00): source/permission_mode/client/version
    // are the frozen required set. workspaceDir stays empty here — the process
    // entry replaces it with the resolved governance workspace before dispatch.
    const source = requiredString(raw, 'source');
    requiredString(raw, 'permission_mode');
    requiredString(raw, 'client');
    requiredString(raw, 'version');
    context = { ...baseWithContext, workspaceDir: '', source };
  } else if (kind === 'before_prompt_build') {
    const cwd = requiredAbsoluteCwd(raw);
    validateOptionalStringType(raw, 'permission_mode');
    context = { ...baseWithContext, workspaceDir: cwd, promptContent: requiredString(raw, 'prompt') };
  } else {
    const cwd = requiredAbsoluteCwd(raw);
    validateOptionalStringType(raw, 'permission_mode');
    const toolName = requiredString(raw, 'tool_name');
    const toolInput = requiredRecord(raw, 'tool_input');
    const callId = consumedOptionalString(raw, 'call_id') ?? consumedOptionalString(raw, 'tool_use_id');
    if (kind === 'after_tool_call') {
      let toolOutput: unknown;
      if (eventName === WORKBUDDY_EVENT_POST_TOOL_USE) {
        if (!Object.hasOwn(raw, 'tool_response')) {
          throw new WorkBuddyDecoderError('missing required field "tool_response"', `Use the exact ${HOST_CONTRACT_BASELINE} tool_response field.`);
        }
        toolOutput = normalizeWorkbuddyToolResponse(own(raw, 'tool_response'), eventName);
      } else {
        // PostToolUseFailure: the engine result is the thrown `error` (+ codes).
        // Normalize to the same explicit failure envelope so the shared pain
        // path sees it identically to an is_error PostToolUse result.
        const thrownError = requiredString(raw, 'error');
        toolOutput = { result: raw, error: thrownError };
      }
      context = { ...baseWithContext, workspaceDir: cwd, toolName, ...(callId !== undefined ? { toolCallId: callId } : {}), toolInput, toolOutput };
    } else {
      context = { ...baseWithContext, workspaceDir: cwd, toolName, ...(callId !== undefined ? { toolCallId: callId } : {}), toolInput };
    }
    // The shared production gate reads its tool tuple from rawPayload.toolInput
    // (production-rulehost-gate readToolInput contract).
    rawPayload = { toolInput: { toolName, params: toolInput } };
  }
  const source = `workbuddy:${eventName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
  return { kind, context, rawPayload, source };
}

// ─── PRI-1275 (B2): the MCP namespace gate for the receipt fallback ─────────
// The real installed engine (CodeBuddy Code 2.165.0, probe 2026-11-24) names
// MCP tools `mcp__<server>__<tool>` — the same convention the Codex adapter
// froze in P1-1. Identical semantics here: exact parse of BOTH segments,
// never a substring match.

/** The MCP server ids whose `pd_submit_pain` the receipt fallback serves.
 * WorkBuddy keeps the hyphen — the real installed engine (probe 2026-11-24)
 * registers `mcp__pd-recall__pd_submit_pain` verbatim, with NO identifier
 * sanitization (unlike Codex, whose CLI sanitizes `-`→`_`). A literal
 * `pd_recall` server on this host is a DIFFERENT third-party server and must
 * never reach the recovery path (Devin review, receipt-forgery surface). */
export const PAIN_SUBMIT_MCP_SERVER_IDS: ReadonlySet<string> = new Set(['pd-recall']);

export interface ParsedWorkbuddyMcpToolName {
  readonly serverId: string;
  readonly toolId: string;
}

/** Decompose a WorkBuddy MCP tool name into (serverId, toolId); null when
 * the name is not a namespaced MCP tool name. No substring semantics. */
export function parseWorkbuddyMcpToolName(toolName: string): ParsedWorkbuddyMcpToolName | null {
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const separator = rest.indexOf('__');
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { serverId: rest.slice(0, separator), toolId: rest.slice(separator + 2) };
}

/**
 * Exact gate: the tool must be `pd_submit_pain` served by the PD MCP server
 * (`pd-recall`). Every other tool — including an identically-named tool on a
 * DIFFERENT MCP server — fails (equality on both parsed segments, never a
 * substring match).
 */
export function isPainSubmitWorkbuddyToolName(toolName: string): boolean {
  const parsed = parseWorkbuddyMcpToolName(toolName);
  return parsed !== null && PAIN_SUBMIT_MCP_SERVER_IDS.has(parsed.serverId) && parsed.toolId === 'pd_submit_pain';
}

/**
 * Exact gate for `pd_register_decision`: the tool must be served by the PD MCP
 * server (`pd-recall`, hyphen preserved). Explicitly rejects `pd_recall`, bare
 * names, and foreign servers.
 */
export function isDecisionRegisterWorkbuddyToolName(toolName: string): boolean {
  const parsed = parseWorkbuddyMcpToolName(toolName);
  return parsed !== null && parsed.serverId === 'pd-recall' && parsed.toolId === 'pd_register_decision';
}
