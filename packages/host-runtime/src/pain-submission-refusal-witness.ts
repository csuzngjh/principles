/**
 * Durable witness for REFUSED pain submissions (PRI-1347 review item).
 *
 * A `pd_submit_pain` call the validation boundary rejects (malformed anchor,
 * schema mismatch, unrecoverable envelope, …) creates no task, no pain event,
 * nothing — before this witness the only trace was a stderr line the Owner
 * never reads. If the agent then fails to retry, the Owner's pain silently
 * never existed (the 2026-12-15 incident survived ONLY because the agent
 * retried on its own initiative).
 *
 * The record is metadata-only by design: timestamp, reason code and the
 * host-authoritative ids. No pain body, no message content — a refused
 * submission has not been admission-screened, so its content does not get
 * persisted into a new store as a side effect of being rejected.
 *
 * Append-only JSONL, bounded by line-count rotation (oldest dropped past the
 * cap — this is a witness surface, not an archive; the console reads the
 * tail). Writes are fail-open: a witness failure must never change the hook
 * outcome, but it is itself logged (rc-9).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const REFUSAL_FILE = 'pain-submission-refusals.jsonl';
/** Rotation: beyond MAX_LINES the file is rewritten keeping KEEP_LINES. */
const MAX_LINES = 500;
const KEEP_LINES = 400;

export interface PainSubmissionRefusalRecord {
  readonly refusedAt: string;
  readonly reasonCode: string;
  /** The structured refusal's own error code (e.g. anchor_invalid) when the
   * receipt parsed — the concrete cause the agent must fix on retry. */
  readonly refusalCode?: string;
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly runId?: string;
  /** The submission's own painId when the malformed receipt still carried a
   * well-formed one — lets the Owner/agent correlate a retry to the refusal. */
  readonly painId?: string;
}

function refusalPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', REFUSAL_FILE);
}

function rotateIfNeeded(filePath: string, onWriteError?: (message: string) => void): void {
  try {
    // Line-count is the only correct trigger — record sizes vary, so a size
    // heuristic can miss the cap entirely (proven red by the rotation test).
    // The read is cheap: the file is small and refusals are rare.
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.length > 0);
    if (lines.length <= MAX_LINES) return;
    const kept = lines.slice(-KEEP_LINES);
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${kept.join('\n')}\n`, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (error) {
    // Rotation failure is not critical — the append already landed and the
    // file stays append-only — but it must never be silent (rc-9): report
    // through the same channel as write failures. Never throw into the hook.
    onWriteError?.(
      `PAIN_REFUSAL_WITNESS_FAIL refusal witness rotation failed: ${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)}`,
    );
  }
}

/**
 * Append one refusal record. Never throws. A write failure is reported through
 * the host-supplied callback (rc-9: the witness failing must itself be
 * visible — the callback owns WHERE; host-runtime stays logger-free).
 */
export function recordPainSubmissionRefusal(
  workspaceDir: string,
  record: PainSubmissionRefusalRecord,
  onWriteError?: (message: string) => void,
): void {
  try {
    const filePath = refusalPath(workspaceDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    rotateIfNeeded(filePath, onWriteError);
  } catch (error) {
    onWriteError?.(
      `PAIN_REFUSAL_WITNESS_FAIL refusal witness write failed: ${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)}`,
    );
  }
}

export interface PainSubmissionRefusalRead {
  readonly status: 'ok' | 'unreadable';
  readonly total: number;
  readonly recent: readonly PainSubmissionRefusalRecord[];
}

function isNonEmptyShortString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 400;
}

/** Shape guard (rc-1): only the fields the witness itself writes, each
 * validated — a hand-edited or version-drifted line degrades to "skipped",
 * never to a corrupted record on the Owner surface. */
function isRefusalRecord(value: unknown): value is PainSubmissionRefusalRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!isNonEmptyShortString(v.refusedAt) || !isNonEmptyShortString(v.reasonCode)) return false;
  for (const key of ['sessionId', 'toolCallId', 'runId', 'painId', 'refusalCode'] as const) {
    if (v[key] !== undefined && !isNonEmptyShortString(v[key])) return false;
  }
  return true;
}

/** Read the tail of the witness file for the console surface. Never throws. */
export function readPainSubmissionRefusals(workspaceDir: string, tail = 20): PainSubmissionRefusalRead {
  try {
    const filePath = refusalPath(workspaceDir);
    if (!fs.existsSync(filePath)) return { status: 'ok', total: 0, recent: [] };
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.length > 0);
    const records: PainSubmissionRefusalRecord[] = [];
    for (const line of lines.slice(-tail)) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRefusalRecord(parsed)) {
          records.push(parsed);
        }
      } catch {
        // A torn line (crash mid-append) is skipped, not fatal — the rest of
        // the witness stays readable.
      }
    }
    return { status: 'ok', total: lines.length, recent: records.reverse() };
  } catch {
    return { status: 'unreadable', total: 0, recent: [] };
  }
}
