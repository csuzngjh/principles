/**
 * Shared fixture of the WorkBuddy catch-up wait-bridge suites (SPEC
 * §5.1.1): a real governance workspace whose waits come from the PRODUCTION
 * admission path (`admitTrustedWorkbuddyLiveCorrection`), with real
 * transcripts, real checkpoints and the worker's real state.db. No store is
 * substituted — the suites differ only in what they observe.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { admitTrustedWorkbuddyLiveCorrection, listGovernanceObservations, recordConversationIngestionConsent } from '@principles/host-runtime';
import { makeGovernance, makeHome, makeStateDb } from '../helpers/workbench.js';
import { ingestWorkbuddyConversation } from '../../src/ingestion/ingestion.js';
import { catchUpWorkbuddyIngestion } from '../../src/ingestion/catch-up.js';

/** Frozen for every cycle of a suite: an EVEN 5-minute tick, so a time-derived parity always favoured the wait queue before the fix. */
export const NOW = new Date('2026-12-28T10:02:00.000Z');
/** The on-disk scope of the waiting scan's position in the worker state.db (`reconciliation_cursor`). A durable contract, pinned literally. */
export const WAITING_SCAN_SCOPE = 'workbuddy-catch-up-waiting-scan';

export function sessionId(n: number): string {
  return `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

export interface Fixture {
  readonly home: string;
  readonly workspaceDir: string;
  readonly projectDir: string;
}

export function makeFixture(options: { stateDb?: boolean } = {}): Fixture {
  const home = makeHome();
  const workspaceDir = makeGovernance(home, { workbuddyFlag: true });
  const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { features: Record<string, unknown> };
  parsed.features['workbuddy_conversation_ingestion'] = { category: 'quiet', enabled: true };
  parsed.features['workbuddy_live_keyword_pain'] = { category: 'quiet', enabled: true };
  fs.writeFileSync(configPath, JSON.stringify(parsed));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
  if (options.stateDb !== false) makeStateDb(workspaceDir);
  const recorded = recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
    decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: explicit Owner directive',
  });
  if (!recorded.ok) throw new Error(`consent fixture write failed: ${recorded.reason}`);
  const projectDir = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
  fs.mkdirSync(projectDir, { recursive: true });
  return { home, workspaceDir, projectDir };
}

export const transcriptOf = (fixture: Fixture, id: string): string => path.join(fixture.projectDir, `${id}.jsonl`);

export function writeTranscript(fixture: Fixture, id: string, text: string): void {
  const now = Date.now();
  fs.writeFileSync(transcriptOf(fixture, id), [
    JSON.stringify({ id: `${id}:1`, timestamp: now, type: 'message', role: 'user', sessionId: id, content: [{ type: 'input_text', text: `<user_query>${text}</user_query>` }] }),
    JSON.stringify({ id: `${id}:2`, timestamp: now + 1, type: 'message', role: 'assistant', sessionId: id, content: [{ type: 'output_text', text: '已收到' }] }),
  ].join('\n') + '\n');
}

export function appendTurn(fixture: Fixture, id: string, text: string): void {
  fs.appendFileSync(transcriptOf(fixture, id), `${JSON.stringify({
    id: `${id}:late`, timestamp: Date.now() + 2, type: 'message', role: 'user', sessionId: id, content: [{ type: 'input_text', text: `<user_query>${text}</user_query>` }],
  })}\n`);
}

/** One real ingestion: leaves the durable checkpoint the ordinary catch-up queue is built from. */
export function checkpoint(fixture: Fixture, id: string, text: string): void {
  writeTranscript(fixture, id, text);
  const first = ingestWorkbuddyConversation({
    workspaceDir: fixture.workspaceDir,
    rawPayload: { hook_event_name: 'Stop', session_id: id, transcript_path: transcriptOf(fixture, id), stop_hook_active: false, generation_id: `gen-${id.slice(-4)}` },
    sessionId: id,
    ingestionEnabled: true,
    home: fixture.home,
  });
  if (first.status !== 'ingested') throw new Error(`checkpoint ingestion failed: ${first.status}`);
}

/** A real live correction with no transcript evidence yet: the production path leaves an `awaiting_evidence` wait. */
export function wait(fixture: Fixture, id: string, generationId: string): void {
  const admitted = admitTrustedWorkbuddyLiveCorrection({
    workspaceDir: fixture.workspaceDir,
    rawEvent: { hook_event_name: 'UserPromptSubmit', is_internal_continuation: false, session_id: id, generation_id: generationId, prompt: '这是错的，停下' },
  });
  if (!admitted.ok) throw new Error(`admission degraded: ${admitted.reason} / ${admitted.nextAction}`);
  if (admitted.outcomes?.[0]?.disposition !== 'awaiting_evidence') throw new Error(`expected a wait, got ${String(admitted.outcomes?.[0]?.disposition)}`);
}

/** A waiting session whose transcript the host HAS flushed: workable, observable as `turn:<n>`. */
export function workable(fixture: Fixture, n: number): string {
  const id = sessionId(n);
  wait(fixture, id, 'g01');
  writeTranscript(fixture, id, `turn:${n}`);
  return id;
}

/** Waiting sessions (numbered `from`..`to`) whose transcript has not been flushed: not workable. */
export function unworkable(fixture: Fixture, from: number, to: number): void {
  for (let n = from; n <= to; n += 1) wait(fixture, sessionId(n), 'g01');
}

/** One production catch-up cycle at the frozen clock. */
export function cycle(fixture: Fixture, maxRollouts?: number, entry: typeof catchUpWorkbuddyIngestion = catchUpWorkbuddyIngestion): ReturnType<typeof catchUpWorkbuddyIngestion> {
  return entry({
    workspaceDir: fixture.workspaceDir,
    ingestionEnabled: true,
    home: fixture.home,
    now: NOW,
    ...(maxRollouts !== undefined ? { maxRollouts } : {}),
  });
}

export function observedTexts(fixture: Fixture): string[] {
  const observed = listGovernanceObservations({ workspaceDir: fixture.workspaceDir, hostKind: 'workbuddy' });
  if (!observed.ok) throw new Error(`observations unreadable: ${observed.reason}`);
  return observed.observations.filter((row) => row.kind === 'user_turn').map((row) => row.visibleText ?? '');
}

export function stateDbPath(fixture: Fixture): string {
  return resolveStateDbPath(fixture.workspaceDir);
}

export function scanCursorRow(fixture: Fixture): { last_task_id: string } | undefined {
  const db = new Database(stateDbPath(fixture), { readonly: true });
  try {
    return db.prepare('SELECT last_task_id FROM reconciliation_cursor WHERE scope = ?').get(WAITING_SCAN_SCOPE) as { last_task_id: string } | undefined;
  } finally {
    db.close();
  }
}
