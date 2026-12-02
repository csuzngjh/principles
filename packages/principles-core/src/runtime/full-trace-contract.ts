/**
 * FullTrace quality contract and schema hardening (PRI-190).
 *
 * Defines the structured payload contract for source execution traces
 * consumed by `context-payload.ts` (schema re-export and validation).
 * No runtime trace-refinement consumer exists since PRI-770 removed the
 * TraceRefiner chain; remaining references are type/schema-level.
 *
 * Key invariants:
 *   - sourceTaskId / sourcePainId / sourceRunIds provide traceability
 *   - timeline is a structured array, not a string blob
 *   - sourceRefs explicitly record task/run/artifact/event references
 *   - ambiguityNotes preserves PRI-189 missing/mismatch/ambiguous diagnostics
 *   - sanitizationNotes records every redaction action
 *   - capturedAt is an ISO timestamp
 *   - All unknown input is runtime-validated (no `as` casts on untrusted JSON)
 *
 * This module is pure logic — zero I/O, no filesystem/path/process imports, no plugin deps.
 */
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { parseIsoTimestampMs } from './internalization/temporal-evidence-visibility.js';

// ── Trace Event Kind ──

export const TRACE_EVENT_KINDS = [
  'tool_call',
  'tool_result',
  'assistant_message',
  'user_message',
  'system_event',
  'unknown',
] as const;

export type TraceEventKind = (typeof TRACE_EVENT_KINDS)[number];

export const TraceEventKindSchema = Type.Union(
  TRACE_EVENT_KINDS.map((k) => Type.Literal(k)),
);

// ── Source Ref Kind ──

export const SOURCE_REF_KINDS = [
  'task',
  'run',
  'artifact',
  'event',
] as const;

export type SourceRefKind = (typeof SOURCE_REF_KINDS)[number];

export const SourceRefKindSchema = Type.Union(
  SOURCE_REF_KINDS.map((k) => Type.Literal(k)),
);

// ── Trace Source Ref ──

export const TraceSourceRefSchema = Type.Object({
  kind: SourceRefKindSchema,
  id: Type.String({ minLength: 1 }),
});

export type TraceSourceRef = Static<typeof TraceSourceRefSchema>;

// ── Trace Timeline Entry ──

export const TraceTimelineEntrySchema = Type.Object({
  at: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  kind: TraceEventKindSchema,
  summary: Type.String({ minLength: 1 }),
  rawPreview: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export type TraceTimelineEntry = Static<typeof TraceTimelineEntrySchema>;

// ── FullTrace Payload (PRI-190 enhanced) ──

export const FullTracePayloadV2Schema = Type.Object({
  sourceTaskId: Type.String({ minLength: 1 }),
  sourcePainId: Type.String({ minLength: 1 }),
  sourceRunIds: Type.Array(Type.String({ minLength: 1 })),
  capturedAt: Type.String({ minLength: 1 }),
  sourceRefs: Type.Array(TraceSourceRefSchema),
  timeline: Type.Array(TraceTimelineEntrySchema),
  ambiguityNotes: Type.Array(Type.String()),
  sanitizationNotes: Type.Array(Type.String()),
});

export type FullTracePayloadV2 = Static<typeof FullTracePayloadV2Schema>;

// ── Runtime Validation ──

export interface FullTraceValidationResult {
  valid: boolean;
  errors: string[];
}

const TRACE_EVENT_KIND_SET = new Set<string>(TRACE_EVENT_KINDS);
const SOURCE_REF_KIND_SET = new Set<string>(SOURCE_REF_KINDS);

function isValidIsoTimestamp(value: string): boolean {
  const d = new Date(value);
  return !isNaN(d.getTime());
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((v) => typeof v === 'string')
  );
}

function isValidSourceRef(ref: unknown): ref is TraceSourceRef {
  if (typeof ref !== 'object' || ref === null) return false;
  const r = ref as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !SOURCE_REF_KIND_SET.has(r.kind)) return false;
  if (typeof r.id !== 'string' || r.id.length === 0) return false;
  return true;
}

function isValidTimelineEntry(entry: unknown): { valid: boolean; error?: string } {
  if (typeof entry !== 'object' || entry === null) {
    return { valid: false, error: 'timeline entry must be an object' };
  }
  const e = entry as Record<string, unknown>;

  if (e.at !== null && typeof e.at !== 'string') {
    return { valid: false, error: 'timeline entry.at must be string or null' };
  }
  if (typeof e.at === 'string' && e.at.length === 0) {
    return { valid: false, error: 'timeline entry.at must be non-empty string when present' };
  }

  if (typeof e.kind !== 'string' || !TRACE_EVENT_KIND_SET.has(e.kind)) {
    return {
      valid: false,
      error: `timeline entry.kind must be one of ${TRACE_EVENT_KINDS.join('|')}, got: ${String(e.kind)}`,
    };
  }

  if (typeof e.summary !== 'string' || e.summary.length === 0) {
    return { valid: false, error: 'timeline entry.summary must be a non-empty string' };
  }

  if (e.rawPreview !== undefined && typeof e.rawPreview !== 'string') {
    return { valid: false, error: 'timeline entry.rawPreview must be string if present' };
  }

  if (e.metadata !== undefined && (typeof e.metadata !== 'object' || e.metadata === null || Array.isArray(e.metadata))) {
    return { valid: false, error: 'timeline entry.metadata must be a record if present' };
  }

  return { valid: true };
}

export function validateFullTracePayload(input: unknown): FullTraceValidationResult {
  const errors: string[] = [];

  if (typeof input !== 'object' || input === null) {
    return { valid: false, errors: ['FullTracePayload must be an object'] };
  }

  const p = input as Record<string, unknown>;

  if (typeof p.sourceTaskId !== 'string' || p.sourceTaskId.length === 0) {
    errors.push('sourceTaskId must be a non-empty string');
  }

  if (typeof p.sourcePainId !== 'string' || p.sourcePainId.length === 0) {
    errors.push('sourcePainId must be a non-empty string');
  }

  if (!isStringArray(p.sourceRunIds)) {
    errors.push('sourceRunIds must be an array of non-empty strings');
  } else if (p.sourceRunIds.some((id) => id.length === 0)) {
    errors.push('sourceRunIds must not contain empty strings');
  }

  if (typeof p.capturedAt !== 'string' || p.capturedAt.length === 0) {
    errors.push('capturedAt must be a non-empty ISO timestamp string');
  } else if (!isValidIsoTimestamp(p.capturedAt)) {
    errors.push('capturedAt must be a valid ISO 8601 timestamp');
  }

  if (!Array.isArray(p.sourceRefs)) {
    errors.push('sourceRefs must be an array');
  } else if (p.sourceRefs.length === 0) {
    errors.push('sourceRefs must not be empty — at least one task ref is required');
  } else {
    for (let i = 0; i < p.sourceRefs.length; i++) {
      if (!isValidSourceRef(p.sourceRefs[i])) {
        errors.push(`sourceRefs[${i}] is invalid: must have { kind: SourceRefKind, id: non-empty string }`);
      }
    }
    const hasTaskRef = p.sourceRefs.some(
      (ref) => typeof ref === 'object' && ref !== null && (ref as Record<string, unknown>).kind === 'task',
    );
    if (!hasTaskRef) {
      errors.push('sourceRefs must contain at least one { kind: "task", id } entry');
    }
  }

  if (typeof p.sourceTaskId === 'string' && p.sourceTaskId.length > 0 && Array.isArray(p.sourceRefs)) {
    const taskRef = p.sourceRefs.find(
      (ref) => typeof ref === 'object' && ref !== null && (ref as Record<string, unknown>).kind === 'task',
    );
    if (taskRef && typeof (taskRef as Record<string, unknown>).id === 'string' && (taskRef as Record<string, unknown>).id !== p.sourceTaskId) {
      errors.push('sourceRefs task ref id must match sourceTaskId');
    }
  }

  if (Array.isArray(p.sourceRunIds) && Array.isArray(p.sourceRefs)) {
    const runRefIds = p.sourceRefs
      .filter((ref) => typeof ref === 'object' && ref !== null && (ref as Record<string, unknown>).kind === 'run')
      .map((ref) => (ref as Record<string, unknown>).id);
    for (const runId of p.sourceRunIds) {
      if (!runRefIds.includes(runId)) {
        errors.push(`sourceRefs is missing { kind: "run", id: "${runId}" } for sourceRunIds entry`);
      }
    }
  }

  if (!Array.isArray(p.timeline)) {
    errors.push('timeline must be an array');
  } else {
    for (let i = 0; i < p.timeline.length; i++) {
      const result = isValidTimelineEntry(p.timeline[i]);
      if (!result.valid) {
        errors.push(`timeline[${i}]: ${result.error}`);
      }
    }
  }

  if (!isStringArray(p.ambiguityNotes)) {
    errors.push('ambiguityNotes must be an array of strings');
  }

  if (!isStringArray(p.sanitizationNotes)) {
    errors.push('sanitizationNotes must be an array of strings');
  }

  return { valid: errors.length === 0, errors };
}

// ── PII Sanitizer ──

const SECRET_KEY_PATTERNS = [
  'apikey', 'api_key', 'api-key',
  'token',
  'authorization',
  'password',
  'secret',
  'bearer',
  'access_token', 'refresh_token', 'auth_token', 'secret_key',
];

/**
 * Replaces the trailing run of non-whitespace characters with `replacement`.
 *
 * Equivalent to `text.replace(/\S+$/, replacement)`, but linear: a greedy `\S+`
 * followed by `$` is retried from every start position, which is quadratic on
 * adversarial input that contains no trailing whitespace.
 */
function redactTrailingValue(text: string, replacement: string): string {
  let end = text.length;
  while (end > 0 && !/\s/.test(text.charAt(end - 1))) end -= 1;
  if (end === text.length) return text;
  return text.slice(0, end) + replacement;
}

function sanitizeString(input: string): { result: string; redacted: boolean } {
  let redacted = false;
  const result = input
    .replace(/\bapi[_-]?key\s*[:=]\s*\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\bapi[_-]?key["']?\s*:\s*["'][^"']*["']/gi, (m) => { redacted = true; const i = m.indexOf(':'); return m.slice(0, i + 1) + '"[REDACTED]"'; })
    .replace(/\btoken\s*[:=]\s*\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\btoken["']?\s*:\s*["'][^"']*["']/gi, (m) => { redacted = true; const i = m.indexOf(':'); return m.slice(0, i + 1) + '"[REDACTED]"'; })
    .replace(/\bbearer\s+\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\bauthorization\s*[:=]\s*\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\bauthorization["']?\s*:\s*["'][^"']*["']/gi, (m) => { redacted = true; const i = m.indexOf(':'); return m.slice(0, i + 1) + '"[REDACTED]"'; })
    .replace(/\bpassword\s*[:=]\s*\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\bpassword["']?\s*:\s*["'][^"']*["']/gi, (m) => { redacted = true; const i = m.indexOf(':'); return m.slice(0, i + 1) + '"[REDACTED]"'; })
    .replace(/\bsecret\s*[:=]\s*\S+/gi, (m) => { redacted = true; return redactTrailingValue(m, '[REDACTED]'); })
    .replace(/\bsecret["']?\s*:\s*["'][^"']*["']/gi, (m) => { redacted = true; const i = m.indexOf(':'); return m.slice(0, i + 1) + '"[REDACTED]"'; });
  return { result, redacted };
}

function sanitizeObject(obj: unknown): { result: unknown; redactedKeys: string[] } {
  if (typeof obj === 'string') {
    const { result, redacted } = sanitizeString(obj);
    return { result, redactedKeys: redacted ? ['string_value'] : [] };
  }
  if (Array.isArray(obj)) {
    const allRedacted: string[] = [];
    const results = obj.map((item, i) => {
      const { result, redactedKeys } = sanitizeObject(item);
      allRedacted.push(...redactedKeys.map((k) => `[${i}].${k}`));
      return result;
    });
    return { result: results, redactedKeys: allRedacted };
  }
  if (typeof obj === 'object' && obj !== null) {
    const result: Record<string, unknown> = {};
    const allRedacted: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      const keyLower = key.toLowerCase();
      if (SECRET_KEY_PATTERNS.some(
        (p) => keyLower === p || keyLower.endsWith('_' + p) || keyLower.startsWith(p + '_') || keyLower.endsWith('-' + p) || keyLower.startsWith(p + '-'),
      )) {
        result[key] = '[REDACTED]';
        allRedacted.push(key);
      } else {
        const { result: sanitized, redactedKeys } = sanitizeObject(value);
        result[key] = sanitized;
        allRedacted.push(...redactedKeys.map((k) => `${key}.${k}`));
      }
    }
    return { result, redactedKeys: allRedacted };
  }
  return { result: obj, redactedKeys: [] };
}

export interface SanitizeFullTraceResult {
  payload: FullTracePayloadV2;
  sanitizationNotes: string[];
}

export function sanitizeFullTracePayload(input: FullTracePayloadV2): SanitizeFullTraceResult {
  const notes: string[] = [];

  const sanitizedTimeline = input.timeline.map((entry, i) => {
    const { result: sanitizedSummary, redacted: summaryRedacted } = sanitizeString(entry.summary);
    if (summaryRedacted) notes.push(`timeline[${i}].summary: secret pattern redacted`);

    let sanitizedRawPreview = entry.rawPreview;
    if (typeof entry.rawPreview === 'string') {
      const { result, redacted } = sanitizeString(entry.rawPreview);
      sanitizedRawPreview = result;
      if (redacted) notes.push(`timeline[${i}].rawPreview: secret pattern redacted`);
    }

    let sanitizedMetadata = entry.metadata;
    if (entry.metadata) {
      const { result, redactedKeys } = sanitizeObject(entry.metadata);
      sanitizedMetadata = result as Record<string, unknown>;
      for (const key of redactedKeys) {
        notes.push(`timeline[${i}].metadata.${key}: secret key redacted`);
      }
    }

    return {
      ...entry,
      summary: sanitizedSummary,
      rawPreview: sanitizedRawPreview,
      metadata: sanitizedMetadata,
    };
  });

  return {
    payload: {
      ...input,
      timeline: sanitizedTimeline,
      sanitizationNotes: [...input.sanitizationNotes, ...notes],
    },
    sanitizationNotes: notes,
  };
}

// ── Timeline Builder ──

export interface RunRecordLike {
  runId: string;
  inputPayload?: string;
  outputPayload?: string;
  startedAt: string;
  endedAt?: string;
  executionStatus: string;
}

function tryParseJson(input: string | undefined): Record<string, unknown> | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function extractStringField(obj: Record<string, unknown>, field: string): string | undefined {
  if (!Object.hasOwn(obj, field)) return undefined;
  const value = obj[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract an explicit event-level ISO-8601 timestamp from a payload object
 * (PR #2872 round-3: never substitute `run.startedAt` / `run.endedAt` for a
 * tool call, user message or assistant message that carries no provable event
 * time of its own — an inherited run start time can place a decision boundary
 * earlier than the actual request).
 */
function extractExplicitIsoTimestamp(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (obj === null) return null;
  for (const key of keys) {
    if (!Object.hasOwn(obj, key)) continue;
    const value = obj[key];
    if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) continue;
    if (parseIsoTimestampMs(value) !== null) return value;
  }
  return null;
}

function extractTurnIdField(obj: Record<string, unknown> | null): string | undefined {
  if (obj === null) return undefined;
  return extractStringField(obj, 'hostTurnId') ?? extractStringField(obj, 'turnId');
}

function extractSingleTurnObject(parsed: Record<string, unknown> | null, key: 'userTurns' | 'turns'): Record<string, unknown> | null {
  if (parsed === null || !Object.hasOwn(parsed, key)) return null;
  const raw = parsed[key];
  if (!Array.isArray(raw) || raw.length !== 1) return null;
  const first: unknown = raw[0];
  return isPlainRecord(first) ? first : null;
}

const TOOL_CALL_EVENT_TIME_KEYS: readonly string[] = ['requestedAt', 'startedAt', 'occurredAt', 'at', 'timestamp'];
const TOOL_RESULT_EVENT_TIME_KEYS: readonly string[] = ['completedAt', 'endedAt', 'resultAt'];
const MESSAGE_EVENT_TIME_KEYS: readonly string[] = ['occurredAt', 'at', 'timestamp', 'createdAt'];

function extractUserTurnText(parsed: Record<string, unknown>): string | undefined {
  if (Array.isArray(parsed.userTurns)) {
    const texts: string[] = [];
    for (const turn of parsed.userTurns) {
      if (turn && typeof turn === 'object' && typeof (turn as Record<string, unknown>).text === 'string') {
        texts.push((turn as Record<string, unknown>).text as string);
      }
    }
    return texts.length > 0 ? texts.join('\n') : undefined;
  }
  return undefined;
}

function extractAssistantTurnText(parsed: Record<string, unknown>): string | undefined {
  if (Array.isArray(parsed.turns)) {
    const texts: string[] = [];
    for (const turn of parsed.turns) {
      if (turn && typeof turn === 'object' && typeof (turn as Record<string, unknown>).text === 'string') {
        texts.push((turn as Record<string, unknown>).text as string);
      }
    }
    return texts.length > 0 ? texts.join('\n') : undefined;
  }
  return undefined;
}

export function buildFullTraceTimeline(runs: readonly RunRecordLike[]): TraceTimelineEntry[] {
  const timeline: TraceTimelineEntry[] = [];

  for (const run of runs) {
    const inputParsed = tryParseJson(run.inputPayload);
    const outputParsed = tryParseJson(run.outputPayload);
    const inputTurnId = extractTurnIdField(inputParsed);
    const outputTurnId = extractTurnIdField(outputParsed);
    const runTurnId = inputTurnId ?? outputTurnId;

    let inputProducedEntry = false;
    let outputProducedEntry = false;

    const userText = inputParsed
      ? extractStringField(inputParsed, 'text') ?? extractUserTurnText(inputParsed)
      : undefined;

    if (userText) {
      const singleUserTurn = extractSingleTurnObject(inputParsed, 'userTurns');
      const userAt = extractExplicitIsoTimestamp(inputParsed, MESSAGE_EVENT_TIME_KEYS)
        ?? extractExplicitIsoTimestamp(singleUserTurn, MESSAGE_EVENT_TIME_KEYS);
      const userTurnId = extractTurnIdField(singleUserTurn) ?? inputTurnId ?? outputTurnId;
      timeline.push({
        at: userAt,
        kind: 'user_message',
        summary: userText.length > 200 ? userText.slice(0, 200) + '...[truncated]' : userText,
        rawPreview: userText.length > 500 ? userText.slice(0, 500) + '...[truncated]' : undefined,
        ...(userTurnId ? { metadata: { hostTurnId: userTurnId } } : {}),
      });
      inputProducedEntry = true;
    }

    const toolCallsFromInput = inputParsed !== null && Object.hasOwn(inputParsed, 'toolCalls') ? inputParsed.toolCalls : undefined;
    const toolCalls = toolCallsFromInput ?? (outputParsed !== null && Object.hasOwn(outputParsed, 'toolCalls') ? outputParsed.toolCalls : undefined);
    const toolCallsFallbackTurnId = toolCallsFromInput !== undefined ? (inputTurnId ?? outputTurnId) : (outputTurnId ?? inputTurnId);
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (!isPlainRecord(tc)) continue;
        const toolName = extractStringField(tc, 'toolName') ?? extractStringField(tc, 'name') ?? 'unknown';
        const status = extractStringField(tc, 'status');
        const toolCallAt = extractExplicitIsoTimestamp(tc, TOOL_CALL_EVENT_TIME_KEYS);
        const tcTurnId = extractTurnIdField(tc) ?? toolCallsFallbackTurnId;
        const tcError = Object.hasOwn(tc, 'error') ? tc.error : undefined;
        const tcResult = Object.hasOwn(tc, 'result') ? tc.result : undefined;
        const tcParams = Object.hasOwn(tc, 'params') ? tc.params : undefined;
        timeline.push({
          at: toolCallAt,
          kind: 'tool_call',
          summary: `${toolName}${status ? ` (${status})` : ''}`,
          rawPreview: tcParams ? JSON.stringify(tcParams).slice(0, 500) : undefined,
          metadata: {
            toolName,
            ...(status ? { status } : {}),
            ...(tcError ? { error: typeof tcError === 'string' ? tcError : JSON.stringify(tcError) } : {}),
            ...(tcTurnId ? { hostTurnId: tcTurnId } : {}),
          },
        });
        inputProducedEntry = true;

        if (tcResult || tcError) {
          const toolResultAt = extractExplicitIsoTimestamp(tc, TOOL_RESULT_EVENT_TIME_KEYS)
            ?? (run.endedAt !== undefined && parseIsoTimestampMs(run.endedAt) !== null ? run.endedAt.trim() : null);
          timeline.push({
            at: toolResultAt,
            kind: 'tool_result',
            summary: tcError
              ? `Error from ${toolName}`
              : `Result from ${toolName}`,
            rawPreview: tcResult
              ? (typeof tcResult === 'string' ? tcResult : JSON.stringify(tcResult)).slice(0, 500)
              : undefined,
            metadata: {
              toolName,
              ...(tcError ? { error: typeof tcError === 'string' ? tcError : JSON.stringify(tcError) } : {}),
              ...(tcTurnId ? { hostTurnId: tcTurnId } : {}),
            },
          });
          outputProducedEntry = true;
        }
      }
    } else if (inputParsed) {
      const toolName = extractStringField(inputParsed, 'toolName') ?? extractStringField(inputParsed, 'name');
      if (toolName) {
        const toolCallAt = extractExplicitIsoTimestamp(inputParsed, TOOL_CALL_EVENT_TIME_KEYS);
        timeline.push({
          at: toolCallAt,
          kind: 'tool_call',
          summary: `${toolName} (${run.executionStatus})`,
          rawPreview: inputParsed.params ? JSON.stringify(inputParsed.params).slice(0, 500) : undefined,
          metadata: {
            toolName,
            status: run.executionStatus,
            ...(runTurnId ? { hostTurnId: runTurnId } : {}),
          },
        });
        inputProducedEntry = true;
      }
    }

    const assistantText = outputParsed
      ? extractStringField(outputParsed, 'text') ?? extractAssistantTurnText(outputParsed)
      : undefined;

    if (assistantText) {
      const singleAssistantTurn = extractSingleTurnObject(outputParsed, 'turns');
      const assistantAt = extractExplicitIsoTimestamp(outputParsed, MESSAGE_EVENT_TIME_KEYS)
        ?? extractExplicitIsoTimestamp(singleAssistantTurn, MESSAGE_EVENT_TIME_KEYS);
      const assistantTurnId = extractTurnIdField(singleAssistantTurn) ?? outputTurnId ?? inputTurnId;
      timeline.push({
        at: assistantAt,
        kind: 'assistant_message',
        summary: assistantText.length > 200 ? assistantText.slice(0, 200) + '...[truncated]' : assistantText,
        rawPreview: assistantText.length > 500 ? assistantText.slice(0, 500) + '...[truncated]' : undefined,
        ...(assistantTurnId ? { metadata: { hostTurnId: assistantTurnId } } : {}),
      });
      outputProducedEntry = true;
    }

    if (run.inputPayload && !inputParsed && run.inputPayload.trim().length > 0) {
      const text = run.inputPayload.trim();
      timeline.push({
        at: run.startedAt ?? null,
        kind: 'unknown',
        summary: text.length > 200 ? text.slice(0, 200) + '...[truncated]' : text,
        rawPreview: text.length > 500 ? text.slice(0, 500) + '...[truncated]' : undefined,
      });
      inputProducedEntry = true;
    }

    if (run.outputPayload && !outputParsed && run.outputPayload.trim().length > 0) {
      const text = run.outputPayload.trim();
      timeline.push({
        at: run.endedAt ?? run.startedAt ?? null,
        kind: 'unknown',
        summary: text.length > 200 ? text.slice(0, 200) + '...[truncated]' : text,
        rawPreview: text.length > 500 ? text.slice(0, 500) + '...[truncated]' : undefined,
      });
      outputProducedEntry = true;
    }

    if (inputParsed && !inputProducedEntry) {
      const preview = JSON.stringify(inputParsed).slice(0, 500);
      timeline.push({
        at: run.startedAt ?? null,
        kind: 'unknown',
        summary: preview.length > 200 ? preview.slice(0, 200) + '...[truncated]' : preview,
        rawPreview: preview,
        metadata: { parseStatus: 'unrecognized_json_shape' },
      });
    }

    if (outputParsed && !outputProducedEntry) {
      const preview = JSON.stringify(outputParsed).slice(0, 500);
      timeline.push({
        at: run.endedAt ?? run.startedAt ?? null,
        kind: 'unknown',
        summary: preview.length > 200 ? preview.slice(0, 200) + '...[truncated]' : preview,
        rawPreview: preview,
        metadata: { parseStatus: 'unrecognized_json_shape' },
      });
    }
  }

  return timeline;
}

// ── Source Refs Builder ──

export function buildSourceRefs(
  sourceTaskId: string,
  sourceRunIds: string[],
): TraceSourceRef[] {
  const refs: TraceSourceRef[] = [
    { kind: 'task', id: sourceTaskId },
  ];
  for (const runId of sourceRunIds) {
    refs.push({ kind: 'run', id: runId });
  }
  return refs;
}

// ── Schema Validation Helper ──

export function checkFullTracePayloadSchema(input: unknown): boolean {
  return Value.Check(FullTracePayloadV2Schema, input);
}
