/**
 * The wait bridge of the WorkBuddy catch-up (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §5.1.1) shares ONE bounded cycle with the ordinary checkpointed
 * rollouts. PR #3350 review convergence, every case reproduced before the fix:
 *
 * - unready waits must not starve the ordinary queue (they used to fill the
 *   whole budget every cycle until their 24h deadline);
 * - the list limit must apply to waits that can actually be worked (waits whose
 *   session already had a checkpoint used to consume it before being filtered);
 * - a located-but-REFUSED transcript of a wait is a real read rejection and is
 *   reported, not returned as a clean `ok`.
 *
 * Real workspace, real transcripts, real checkpoints. Only the wait-list read
 * (a different store) and, in one case, the path validator are replaced.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkbuddyNativeTriggerKey, listGovernanceObservations, recordConversationIngestionConsent } from '@principles/host-runtime';
import { cleanupTempDirs, makeGovernance, makeHome } from '../helpers/workbench.js';
import { ingestWorkbuddyConversation } from '../../src/ingestion/ingestion.js';
import { catchUpWorkbuddyIngestion } from '../../src/ingestion/catch-up.js';

const waitList = vi.hoisted(() => ({ keys: [] as string[] }));
const refusal = vi.hoisted(() => ({ session: '' }));
// The real read is `ORDER BY native_trigger_key LIMIT ?`: the replacement keeps
// the fixed key order AND honours the caller's limit.
vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  listAwaitingEvidenceNativeTriggers: (input: { limit?: number }) => ({ ok: true, nativeTriggerKeys: waitList.keys.slice(0, input.limit ?? 8) }),
}));

// One session's transcript is "located but refused" (as a path resolving
// outside the projects root would be); every other path takes the real check.
vi.mock('../../src/ingestion/transcript-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/ingestion/transcript-path.js')>();
  return {
    ...actual,
    validateWorkbuddyTranscriptPath: (transcriptPath: string, projectsRoot: string) => (
      refusal.session !== '' && transcriptPath.split(/[\\/]/).pop()?.startsWith(refusal.session)
        ? { ok: false, reason: 'transcript_path_outside_projects_root', nextAction: 'the transcript is not inside the WorkBuddy projects root.' }
        : actual.validateWorkbuddyTranscriptPath(transcriptPath, projectsRoot)
    ),
  };
});

afterAll(cleanupTempDirs);

function sessionId(n: number): string {
  return `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

const REFUSED_SESSION = 'e0000000-0000-4000-8000-0000000000ee';

interface Fixture { home: string; workspaceDir: string; projectDir: string }

function makeFixture(): Fixture {
  const home = makeHome();
  const workspaceDir = makeGovernance(home, { workbuddyFlag: true });
  const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('features' in parsed)) throw new Error('governance config has no features mapping');
  (parsed as { features: Record<string, unknown> }).features['workbuddy_conversation_ingestion'] = { category: 'quiet', enabled: true };
  fs.writeFileSync(configPath, JSON.stringify(parsed));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), '');
  const recorded = recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
    decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: explicit Owner directive',
  });
  if (!recorded.ok) throw new Error(`consent fixture write failed: ${recorded.reason}`);
  const projectDir = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
  fs.mkdirSync(projectDir, { recursive: true });
  return { home, workspaceDir, projectDir };
}

const transcriptOf = (fixture: Fixture, id: string): string => path.join(fixture.projectDir, `${id}.jsonl`);

function writeTranscript(fixture: Fixture, id: string, text: string): void {
  const now = Date.now();
  fs.writeFileSync(transcriptOf(fixture, id), [
    JSON.stringify({ id: `${id}:1`, timestamp: now, type: 'message', role: 'user', sessionId: id, content: [{ type: 'input_text', text: `<user_query>${text}</user_query>` }] }),
    JSON.stringify({ id: `${id}:2`, timestamp: now + 1, type: 'message', role: 'assistant', sessionId: id, content: [{ type: 'output_text', text: '已收到' }] }),
  ].join('\n') + '\n');
}

/** One real ingestion of the session: leaves the durable checkpoint the catch-up queue is built from. */
function checkpoint(fixture: Fixture, id: string, text: string): void {
  writeTranscript(fixture, id, text);
  const first = ingestWorkbuddyConversation({
    workspaceDir: fixture.workspaceDir,
    rawPayload: { hook_event_name: 'Stop', session_id: id, transcript_path: transcriptOf(fixture, id), stop_hook_active: false, generation_id: `gen-${id.slice(-4)}` },
    sessionId: id,
    ingestionEnabled: true,
    home: fixture.home,
  });
  expect(first.status).toBe('ingested');
}

function appendTurn(fixture: Fixture, id: string, text: string): void {
  fs.appendFileSync(transcriptOf(fixture, id), `${JSON.stringify({
    id: `${id}:late`, timestamp: Date.now() + 2, type: 'message', role: 'user', sessionId: id, content: [{ type: 'input_text', text: `<user_query>${text}</user_query>` }],
  })}\n`);
}

function observedTexts(fixture: Fixture): string[] {
  const observed = listGovernanceObservations({ workspaceDir: fixture.workspaceDir, hostKind: 'workbuddy' });
  if (!observed.ok) throw new Error(`observations unreadable: ${observed.reason}`);
  return observed.observations.filter((row) => row.kind === 'user_turn').map((row) => row.visibleText ?? '');
}

const keyOf = (id: string, generation: string): string => buildWorkbuddyNativeTriggerKey(id, generation);

beforeEach(() => {
  waitList.keys = [];
  refusal.session = '';
});

describe('catch-up · the wait bridge shares the cycle with the ordinary queue', () => {
  it('F13 · eight unready waits leave room for the checkpointed rollout that HAS work', () => {
    const fixture = makeFixture();
    // A checkpointed session with new content on disk.
    checkpoint(fixture, sessionId(100), '第一轮对话');
    appendTurn(fixture, sessionId(100), '检查点会话的迟到一轮');
    // Eight waits whose transcripts the host has not flushed yet.
    for (let n = 1; n <= 8; n += 1) waitList.keys.push(keyOf(sessionId(n), 'gen-unflushed'));

    const caught = catchUpWorkbuddyIngestion({ workspaceDir: fixture.workspaceDir, ingestionEnabled: true, home: fixture.home });
    // Before the fix the eight waits took the whole budget: nothing was
    // ingested and the cycle still reported a clean `ok`, every cycle, for up
    // to 24 hours.
    expect(caught.status).toBe('ok');
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
    expect(observedTexts(fixture)).toContain('检查点会话的迟到一轮');
  });

  it('F12 · the list limit is spent on waits that can be worked, not on sessions the queue already covers', () => {
    const fixture = makeFixture();
    // Eight waiting sessions that already have a checkpoint (the queue below
    // walks them), listed FIRST by key order, then one wait with no checkpoint
    // whose transcript is on disk and readable.
    for (let n = 1; n <= 8; n += 1) {
      checkpoint(fixture, sessionId(n), `已建检查点的会话 ${n}`);
      waitList.keys.push(keyOf(sessionId(n), 'gen-waiting'));
    }
    const late = sessionId(20);
    writeTranscript(fixture, late, '没有检查点的等待会话，转录已可读');
    waitList.keys.push(keyOf(late, 'gen-late'));

    const caught = catchUpWorkbuddyIngestion({ workspaceDir: fixture.workspaceDir, ingestionEnabled: true, home: fixture.home });
    expect(caught.status).toBe('ok');
    // Before the fix the first eight keys (all checkpointed) consumed the
    // limit before the filter ran: this session was never a target, and
    // without a Stop wake-up its wait would simply run out of time.
    expect(observedTexts(fixture)).toContain('没有检查点的等待会话，转录已可读');
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
  });

  it('F14 · a located transcript that the path check REFUSES is reported for a wait, not returned as a clean ok', () => {
    const fixture = makeFixture();
    refusal.session = REFUSED_SESSION;
    writeTranscript(fixture, REFUSED_SESSION, '一份位于项目根之外、被拒绝读取的转录');
    waitList.keys.push(keyOf(REFUSED_SESSION, 'gen-refused'));

    const caught = catchUpWorkbuddyIngestion({ workspaceDir: fixture.workspaceDir, ingestionEnabled: true, home: fixture.home });
    // Before the fix the rejection was swallowed: `ok`, ingested 0, no warning.
    expect(caught.ingested).toBe(0);
    expect(caught.status).toBe('degraded');
    expect(caught.warnings.some((warning) => warning.startsWith(`transcript_path_outside_projects_root:${REFUSED_SESSION}`))).toBe(true);
    expect(observedTexts(fixture)).toEqual([]);
  });
});
