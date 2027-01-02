/** Existing workspace event stream is observational only: a real checkpoint
 * advance retires a warning. A repeated attempt or a recovered file is not proof. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendEventLogLine } from '@principles/core/runtime';
import { readBoundedLogText } from './prompt-injection-budget-observation.js';

const TYPE = 'codex_catch_up_checkpoint';
const INITIAL_INGEST = 'transcript_initial_ingest';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CODES = new Set([
  'catch_up_sessions_root_missing', 'catch_up_transcript_missing', 'catch_up_transcript_ambiguous', 'catch_up_lookup_exhausted',
  'logical_key_content_conflict', 'transcript_record_malformed', 'transcript_record_too_large', 'transcript_unavailable',
  'unsupported_codex_version', 'codex_version_unverified', 'transcript_path_invalid', 'transcript_path_outside_codex_home',
  'admission_failed', 'transcript_read_failed', 'governance_write_failed', 'checkpoint_read_failed', 'checkpoint_write_failed', 'unclassified_degradation',
]);

export interface CatchUpWarningGroup {
  session: string; checkpoint: number | null; reason: string; firstAt: string; lastAt: string; count: number;
}
export interface CatchUpWarningWindow {
  groups: CatchUpWarningGroup[]; advancedGroups: number; partial: boolean;
  /** Distinct successfully processed, initially uncheckpointed rollouts within the bounded log window. */
  initialIngests?: number;
}

/** Do not redirect diagnostics across a symlink. No lookup of transcript sources. */
function logFile(workspaceDir: string, day: string): string {
  const root = fs.realpathSync(workspaceDir);
  for (const target of [path.join(root, '.state'), path.join(root, '.state', 'logs'), path.join(root, '.state', 'logs', `events_${day}.jsonl`)]) {
    try {
      if (fs.lstatSync(target).isSymbolicLink()) throw Error('workspace_log_link');
    } catch (error) {
      if ((error as {code?: string} | null)?.code !== 'ENOENT') throw error;
    }
  }
  return path.join(root, '.state', 'logs', `events_${day}.jsonl`);
}

export function recordCodexCatchUpWarning(workspaceDir: string, input: {session: string; checkpoint: number | null; causes: readonly string[]}, now = new Date()): void {
  const {session, checkpoint, causes} = input;
  if (!UUID.test(session)) return;
  const ts = now.toISOString();
  const file = logFile(workspaceDir, ts.slice(0,10));
  const codes = new Set(causes.map(reason => {
    const code = reason.split(/[: ]/,1)[0] ?? '';
    return CODES.has(code) ? code : 'unclassified_degradation';
  }));
  for (const reason of codes) {
    appendEventLogLine(path.dirname(path.dirname(file)), { ts, type: TYPE, category: 'degraded', sessionId: session, data: { checkpoint, reason } });
  }
}

/** Observational success, not a warning to retire on subsequent progress. */
export function recordCodexCatchUpInitialIngest(
  workspaceDir: string, input: { session: string; checkpoint: number }, now = new Date(),
): void {
  const { session, checkpoint } = input;
  if (!UUID.test(session) || !Number.isSafeInteger(checkpoint) || checkpoint <= 0) return;
  const ts = now.toISOString();
  const file = logFile(workspaceDir, ts.slice(0,10));
  appendEventLogLine(path.dirname(path.dirname(file)), {
    ts, type: TYPE, category: 'observed', sessionId: session, data: { checkpoint, reason: INITIAL_INGEST },
  });
}

export function readCodexCatchUpWarningWindow(workspaceDir: string, checkpoints: readonly {rolloutIdentity: string; byteOffset: number}[], now = new Date()): CatchUpWarningWindow {
  const offsets = new Map(checkpoints.map(row => [row.rolloutIdentity, row.byteOffset]));
  const seen = new Map<string, CatchUpWarningGroup>();
  const initialIngests = new Set<string>();
  let partial = false;
  for (const day of [new Date(+now-86_400_000), now].map(date => date.toISOString().slice(0,10))) {
    let bounded;
    try {
      const file = logFile(workspaceDir, day);
      if (!fs.statSync(file).isFile()) { partial = true; continue; }
      bounded = readBoundedLogText(file, 256*1024);
    } catch (error) {
      if ((error as {code?: string} | null)?.code !== 'ENOENT') partial = true;
      continue;
    }
    if (!bounded) { partial = true; continue; }
    partial ||= bounded.truncated;
    for (const line of bounded.text.split('\n')) {
      if (!line.includes(TYPE)) continue;
      try {
        const row = JSON.parse(line);
        if (row.type !== TYPE) continue;
        const {ts, sessionId:session} = row;
        const {reason,checkpoint} = row.data;
        if (typeof ts !== 'string' || ts.slice(0,10) !== day || new Date(ts).toISOString() !== ts || Date.parse(ts) > +now ||
            typeof session !== 'string' || !UUID.test(session) ||
            (checkpoint !== null && !(Number.isSafeInteger(checkpoint) && checkpoint >= 0))) { partial = true; continue; }
        if (reason === INITIAL_INGEST) {
          if (row.category !== 'observed' || checkpoint === null || checkpoint <= 0) { partial = true; continue; }
          initialIngests.add(session.toLowerCase());
          continue;
        }
        if (!CODES.has(reason)) { partial = true; continue; }
        const key = `${session}:${checkpoint}:${reason}`;
        const group = seen.get(key);
        if (group) {
          group.count++;
          if (ts < group.firstAt) group.firstAt = ts;
          if (ts > group.lastAt) group.lastAt = ts;
        } else { seen.set(key,{session,checkpoint,reason,count:1,firstAt:ts,lastAt:ts}); }
      } catch { partial = true; }
    }
  }
  const groups = [...seen.values()].filter(g => (offsets.get(g.session) ?? 0) <= (g.checkpoint ?? 0));
  groups.sort((a,b) => b.lastAt.localeCompare(a.lastAt));
  return { groups:groups.slice(0,8), advancedGroups:seen.size-groups.length, partial:partial || groups.length>8,
    ...(initialIngests.size > 0 ? { initialIngests: initialIngests.size } : {}) };
}
