import type { HostEvent, HostEventContext, HostEventKind } from '@principles/core/host';
import { CODEX_INGESTION_MIN_VERSION } from '../ingestion/codex-version.js';

// Two contract baselines coexist deliberately (G1 probe report §9): the
// four pre-ingestion events pin their payload contract to codex-cli 0.147.0,
// while the Stop / ingestion-side fields follow the ingestion baseline
// (CODEX_INGESTION_MIN_VERSION = 0.148.0). Each message names the baseline
// that defines it — never mix them.
const FOUR_EVENT_CONTRACT_VERSION = '0.147.0';

export const CODEX_EVENT_PRE_TOOL_USE = 'PreToolUse';
export const CODEX_EVENT_POST_TOOL_USE = 'PostToolUse';
export const CODEX_EVENT_USER_PROMPT_SUBMIT = 'UserPromptSubmit';
export const CODEX_EVENT_SESSION_START = 'SessionStart';
export const CODEX_EVENT_STOP = 'Stop';
export const CODEX_EVENT_SESSION_END = 'SessionEnd';

const EVENT_KINDS = new Map<string, HostEventKind>([
  [CODEX_EVENT_PRE_TOOL_USE, 'before_tool_call'],
  [CODEX_EVENT_POST_TOOL_USE, 'after_tool_call'],
  [CODEX_EVENT_USER_PROMPT_SUBMIT, 'before_prompt_build'],
  [CODEX_EVENT_SESSION_START, 'session_start'],
  [CODEX_EVENT_STOP, 'turn_complete'],
]);

export class CodexDecoderError extends Error {
  constructor(readonly reason: string, readonly nextAction: string) {
    super(`Codex input decode failed: ${reason}`);
    this.name = 'CodexDecoderError';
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
    throw new CodexDecoderError(`missing or malformed required field "${key}"`, `Use the exact codex-cli ${FOUR_EVENT_CONTRACT_VERSION} ${key} field.`);
  }
  return candidate;
}

function requiredNullableString(value: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(value, key)) throw new CodexDecoderError(`missing required field "${key}"`, `Use the exact codex-cli ${FOUR_EVENT_CONTRACT_VERSION} ${key} field.`);
  const candidate = own(value, key);
  if (candidate !== null && typeof candidate !== 'string') {
    throw new CodexDecoderError(`malformed required field "${key}"`, `${key} must be a string or null.`);
  }
  return candidate;
}

function requiredUnknown(value: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(value, key)) throw new CodexDecoderError(`missing required field "${key}"`, `Use the exact codex-cli ${FOUR_EVENT_CONTRACT_VERSION} ${key} field.`);
  return own(value, key);
}

function validateCommon(raw: Record<string, unknown>, needsTurn: boolean): { base: { workspaceDir: string; sessionId: string; turnId?: string }; modelId: string } {
  const sessionId = requiredString(raw, 'session_id');
  requiredNullableString(raw, 'transcript_path');
  const workspaceDir = requiredString(raw, 'cwd');
  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: keep the VALIDATED model identity
  // (was: checked then discarded). It is an identity string only — never a
  // capacity; the budget resolver turns it into a budget via the installed
  // catalog, falling back to the fixed budget on unknown/ambiguous ids. It
  // must not block the hook or leak into tool allow/deny decisions.
  const modelId = requiredString(raw, 'model');
  requiredString(raw, 'permission_mode');
  const turnId = needsTurn ? requiredString(raw, 'turn_id') : undefined;
  return { base: { workspaceDir, sessionId, ...(turnId ? { turnId } : {}) }, modelId };
}

export function decodeCodexInput(raw: unknown): HostEvent {
  if (!isRecord(raw)) throw new CodexDecoderError('stdin payload is not a JSON object', 'Run this executable only as a Codex command hook.');
  const eventName = requiredString(raw, 'hook_event_name');
  const kind = EVENT_KINDS.get(eventName);
  if (!kind) throw new CodexDecoderError(`unknown hook_event_name "${eventName}"`, 'Configure only PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, or Stop.');
  const { base, modelId } = validateCommon(raw, kind !== 'session_start');
  // Model identity rides every event context under modelContext (budget
  // resolution happens on the prompt path; other paths carry it harmlessly).
  const common = { ...base, modelContext: { modelId } };
  let context: HostEventContext;
  let rawPayload: unknown = raw;
  if (kind === 'before_tool_call' || kind === 'after_tool_call') {
    const toolName = requiredString(raw, 'tool_name');
    const toolInput = requiredUnknown(raw, 'tool_input');
    // PRI-750: Codex `tool_use_id` is required and host-authoritative — keep it
    // on the shared context so the receipt chain can bind tools to turns.
    const toolCallId = requiredString(raw, 'tool_use_id');
    const toolOutput = kind === 'after_tool_call' ? requiredUnknown(raw, 'tool_response') : undefined;
    context = { ...common, toolName, toolCallId, toolInput, ...(kind === 'after_tool_call' ? { toolOutput } : {}) };
    rawPayload = { toolInput: { toolName, params: toolInput } };
  } else if (kind === 'before_prompt_build') {
    context = { ...common, promptContent: requiredString(raw, 'prompt') };
  } else if (kind === 'turn_complete') {
    // Stop is the G1-verified turn-complete event (probe report §2). Its
    // payload carries stop_hook_active (required boolean); PD consumes the
    // already-flushed transcript, never last_assistant_message directly.
    const stopHookActive = own(raw, 'stop_hook_active');
    if (typeof stopHookActive !== 'boolean') {
      throw new CodexDecoderError('missing or malformed required field "stop_hook_active"', `Use the exact codex-cli ${CODEX_INGESTION_MIN_VERSION} stop_hook_active field.`);
    }
    context = { ...common };
  } else {
    context = { ...common, source: requiredString(raw, 'source') };
  }
  const source = `codex:${eventName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
  return { kind, context, rawPayload, source };
}

// ── PRI-1274 (B1 / P1-1): MCP tool-name namespace on PostToolUse ─────────────
//
// Codex reports MCP tool calls under the server-namespaced form
// `mcp__<serverId>__<toolId>`. Evidence for the installed codex-cli 0.171.0:
// the binary's own format template `mcp__{}__{}`, its server-name charset
// check `^[a-zA-Z0-9_-]+$` with a reserved `mcp__` namespace, and its
// desktop-context string "MCP tools keep standard MCP identifiers such as
// `mcp__server__tool`". Runtime capture (Gate 2, 2026-10-31): the server
// configured as `pd-recall` (plugins/principles-disciple/.mcp.json) surfaced
// as `mcp__pd_recall__pd_recall_principle_pains` — non-identifier characters
// in the server id are sanitized to `_`, so BOTH spellings must be accepted.
//
// Parsing splits at the FIRST `__` after the `mcp__` prefix: a server id
// containing `__` would mis-parse, but such a name can never equal the
// accepted ids below, so foreign servers stay isolated regardless.

/** The MCP server ids whose `pd_submit_pain` the receipt fallback serves:
 * the configured id (`pd-recall`) and its identifier-sanitized spelling. */
export const PAIN_SUBMIT_MCP_SERVER_IDS: ReadonlySet<string> = new Set(['pd-recall', 'pd_recall']);

export interface ParsedMcpToolName {
  readonly serverId: string;
  readonly toolId: string;
}

/** Decompose a Codex MCP tool name into (serverId, toolId); null when the
 * name is not a namespaced MCP tool name. No substring semantics. */
export function parseCodexMcpToolName(toolName: string): ParsedMcpToolName | null {
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const separator = rest.indexOf('__');
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { serverId: rest.slice(0, separator), toolId: rest.slice(separator + 2) };
}

/**
 * Exact gate for the PostToolUse receipt fallback: the tool must be
 * `pd_submit_pain` served by the PD MCP server (`pd-recall`). Every other
 * tool — including an identically-named tool on a DIFFERENT MCP server —
 * fails (equality on both parsed segments, never a substring match).
 */
export function isPainSubmitPostToolUseToolName(toolName: string): boolean {
  const parsed = parseCodexMcpToolName(toolName);
  return parsed !== null && PAIN_SUBMIT_MCP_SERVER_IDS.has(parsed.serverId) && parsed.toolId === 'pd_submit_pain';
}

/**
 * Exact gate for `pd_register_decision`: the tool must be served by the PD MCP
 * server (`pd-recall` or its Codex-sanitized spelling `pd_recall`). Bare names
 * and foreign servers are rejected.
 */
export function isDecisionRegisterCodexToolName(toolName: string): boolean {
  const parsed = parseCodexMcpToolName(toolName);
  return parsed !== null && PAIN_SUBMIT_MCP_SERVER_IDS.has(parsed.serverId) && parsed.toolId === 'pd_register_decision';
}
