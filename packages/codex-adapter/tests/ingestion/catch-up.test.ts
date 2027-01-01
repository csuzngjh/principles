import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ingestCodexConversation, catchUpCodexIngestion, setCodexTranscriptPortForTest } from '../../src/index.js';
import { admissionDegradationsFromWarnings } from '../../src/ingestion/catch-up.js';
import { listGovernanceCheckpoints, listGovernanceTurnTexts, readGovernanceCheckpoint } from '@principles/host-runtime';
import { locateCodexTranscriptByRolloutIdentity } from '../../src/ingestion/transcript-locate.js';
import { writeCodexConsent, writeGrantedCodexConsent } from '../helpers/consent.js';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';

/**
 * PRI-624 Slice C catch-up: bounded non-destructive recovery of transcript
 * lag from durable checkpoints, resolved by EXACT rollout uuid — with the
 * consent-not-granted zero-transcript-I/O invariant extended over the lookup path.
 */

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';

let workspaceDir: string;
let codexHome: string;
let transcriptPath: string;

function writeConfig(): void {
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), [
    'version: 1',
    'features:',
    '  host.codex:',
    '    category: core',
    '    enabled: true',
    'runtimeProfiles:',
    '  openclaw.default:',
    '    type: openclaw',
    '    source: default',
    'internalAgents:',
    '  defaultRuntime: openclaw.default',
    '  agents:',
    '    dreamer:',
    '      enabled: true',
    '',
  ].join('\n'));
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-catchup-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  initializeCodexRuntimeBaseline(workspaceDir);
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-home-'));
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
  writeConfig();
  // PRI-1262: catch-up reuses the formal consent judgment — happy-path tests
  // need a granted ledger record.
  writeGrantedCodexConsent(workspaceDir);
});

afterEach(() => {
  setCodexTranscriptPortForTest(null);
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
});

function stopPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'Stop',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    stop_hook_active: false,
    last_assistant_message: 'FIXTURE-A-DONE',
    ...overrides,
  };
}

function appendGrowthRecord(): void {
  const appended = JSON.stringify({ timestamp: '2026-08-28T14:10:00.000Z', ordinal: 40, type: 'event_msg', payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: '01a048af-9999-0000-0000-000000000001', item: { type: 'AgentMessage', id: 'msg_synthetic_final_1', content: [{ type: 'Text', text: 'grown later' }] } } });
  fs.appendFileSync(transcriptPath, `${appended}\n`);
}

it('recovers a live root prompt when Stop never created the first checkpoint', async () => {
  const env = {CODEX_HOME:codexHome};
  const raw = {...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE'};
  expect(ingestCodexConversation(raw,'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toBeNull();
  const result=await catchUpCodexIngestion({workspaceDir,env});
  expect(result,JSON.stringify(result)).toMatchObject({status:'ok',rollouts:[{rolloutIdentity:ROLLOUT_UUID}]});
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toMatchObject({byteOffset:fs.statSync(transcriptPath).size});
});

describe('locateCodexTranscriptByRolloutIdentity', () => {
  it('resolves the exact rollout uuid under a dated sessions tree', () => {
    const result = locateCodexTranscriptByRolloutIdentity(codexHome, ROLLOUT_UUID);
    expect(result.ok).toBe(true);
  });

  it('refuses non-uuid identities and missing/ambiguous matches — never guesses', () => {
    expect(locateCodexTranscriptByRolloutIdentity(codexHome, 'not-a-uuid')).toMatchObject({ ok: false, reason: 'catch_up_rollout_identity_invalid' });
    expect(locateCodexTranscriptByRolloutIdentity(codexHome, '11111111-2222-3333-4444-555555555555')).toMatchObject({ ok: false, reason: 'catch_up_transcript_missing' });
    expect(locateCodexTranscriptByRolloutIdentity(path.join(codexHome, 'nope'), ROLLOUT_UUID)).toMatchObject({ ok: false, reason: 'catch_up_sessions_root_missing' });

    const otherDay = path.join(codexHome, 'sessions', '2026', '08', '29');
    fs.mkdirSync(otherDay, { recursive: true });
    fs.copyFileSync(transcriptPath, path.join(otherDay, `rollout-2026-08-29T10-00-00-${ROLLOUT_UUID}.jsonl`));
    expect(locateCodexTranscriptByRolloutIdentity(codexHome, ROLLOUT_UUID)).toMatchObject({ ok: false, reason: 'catch_up_transcript_ambiguous' });
  });
});

describe('catchUpCodexIngestion', () => {
  it('surfaces admission degradations that ride the ingestion warnings', () => {
    expect(admissionDegradationsFromWarnings([
      'transcript_incomplete_tail',
      'admission_degradation:CUE_DETECTION_NOT_RECORDED',
      'admission_degradation:',
      'admission_degradation:correction_cue_projection_failed',
    ])).toEqual([
      { reason: 'CUE_DETECTION_NOT_RECORDED', nextAction: expect.any(String) },
      { reason: 'correction_cue_projection_failed', nextAction: expect.any(String) },
    ]);
  });

  it('performs ZERO transcript I/O when consent is revoked — even with a checkpoint present and the sessions root removed', async () => {
    // Seed a checkpoint through the hook path first (consent granted).
    const seeded = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(seeded.status).toBe('ok');
    appendGrowthRecord();
    writeCodexConsent(workspaceDir, 'revoked');
    // Remove the sessions root entirely — any lookup attempt would have to fail loudly,
    // so a clean skip proves the gate preceded the walk, not just the read.
    fs.rmSync(path.join(codexHome, 'sessions'), { recursive: true, force: true });
    const readCalls: string[] = [];
    setCodexTranscriptPortForTest({ read: (args: { canonicalPath: string }) => { readCalls.push(args.canonicalPath); throw new Error('must not read'); } });
    const result = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result).toMatchObject({ status: 'skipped', reason: 'consent_not_granted:revoked' });
    expect(readCalls).toEqual([]);
  });

  it('resumes lag from the checkpoint after transcript growth, advancing the checkpoint exactly like the hook path', async () => {
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    appendGrowthRecord();
    const before = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(before && 'byteOffset' in before ? before.byteOffset : null).toBeLessThan(fs.statSync(transcriptPath).size);

    const result = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (result.status === 'skipped') throw new Error(`unexpected skip: ${result.reason}`);
    expect(result.status).toBe('ok');
    expect(result.rollouts).toHaveLength(1);
    const entry = result.rollouts[0];
    expect(entry?.outcome.status).toBe('ok');
    const after = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(after && 'byteOffset' in after ? after.byteOffset : null).toBe(fs.statSync(transcriptPath).size);
    expect(result.remainingLagRollouts).toEqual([]);
  });

  it('is idempotent: a second pass with no growth reports ok with zero inserts', async () => {
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const result = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (result.status === 'skipped') throw new Error(`unexpected skip: ${result.reason}`);
    const entry = result.rollouts[0];
    if (!entry || entry.outcome.status !== 'ok') throw new Error('expected ok rollout outcome');
    expect(entry.outcome.inserted).toBe(0);
    expect(entry.outcome.lagBytes).toBe(0);
  });

  it('degrades per-rollout when the transcript is gone, without losing committed observations', async () => {    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    fs.rmSync(transcriptPath);
    const result = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (result.status === 'skipped') throw new Error(`unexpected skip: ${result.reason}`);
    expect(result.status).toBe('degraded');
    expect(result.rollouts[0]?.outcome).toMatchObject({ status: 'degraded', reason: 'catch_up_transcript_missing' });
    expect(result.remainingLagRollouts).toEqual([ROLLOUT_UUID]);
  });

  function seedPair() {
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const secondUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const secondSessions = path.join(codexHome, 'sessions', '2026', '08', '30');
    fs.mkdirSync(secondSessions, { recursive: true });
    const secondPath = path.join(secondSessions, `rollout-2026-08-30T09-00-00-${secondUuid}.jsonl`);
    fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), secondPath);
    const secondIngest = ingestCodexConversation(
      { ...stopPayload(), session_id: secondUuid, transcript_path: secondPath },
      'turn_complete',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(secondIngest.status).toBe('ok');
    const listed = listGovernanceCheckpoints({ workspaceDir, hostKind: 'codex' });
    expect(listed.ok && listed.checkpoints.length).toBe(2);

    return secondUuid;
  }

  it('rotates 201 live roots and an existing checkpoint at a fixed two-minute cadence', async () => {
    const env = {CODEX_HOME:codexHome};
    expect(ingestCodexConversation(stopPayload(),'turn_complete',{workspaceDir,env}).status).toBe('ok');
    const pending = new Set<string>();
    for (let n=0; n<201; n++) {
      const id = 'bbbbbbbb-aaaa-cccc-dddd-' + String(n).padStart(12,'0');
      const livePath = transcriptPath.replace(ROOT_SESSION,id);
      fs.copyFileSync(transcriptPath, livePath);
      const raw = stopPayload({session_id:id,turn_id:id,transcript_path:livePath,
        hook_event_name:'UserPromptSubmit',prompt:'unfinished '+n});
      expect(ingestCodexConversation(raw,'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
      fs.renameSync(livePath,livePath+'.away');
      pending.add(id);
    }
    const start = Date.now();
    for (let n=0; n<402; n++) {
      const result = await catchUpCodexIngestion({workspaceDir,env,maxRollouts:1,now:new Date(start+n*120000)});
      if (result.status === 'skipped') throw new Error(result.reason);
      expect(result.rollouts).toHaveLength(1);
      const id = result.rollouts[0]!.rolloutIdentity;
      if (n%2) expect(id).toBe(ROOT_SESSION);
      else expect(pending.delete(id), JSON.stringify({n,id,size:pending.size,unexamined:result.unexaminedRollouts.length,issue:result.status})).toBe(true);
    }
    expect(pending.size).toBe(0);
  },120000);

  it.each(['missing', 'truncated'])('rotates a %s transcript without advancing its cursor', async failure => {
    const secondUuid = seedPair();
    const checkpoint = () => readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    const before = checkpoint();
    if (!before || !('byteOffset' in before)) throw new Error('missing seeded checkpoint');
    const original = fs.readFileSync(transcriptPath);
    if (failure === 'missing') fs.renameSync(transcriptPath, transcriptPath + '.away');
    else fs.writeFileSync(transcriptPath, original.subarray(0, 10));
    const pass = (step: number) => catchUpCodexIngestion({
      workspaceDir, env: { CODEX_HOME: codexHome }, maxRollouts: 1, now: new Date(Date.now() + step * 1000),
    });
    expect(await pass(1)).toMatchObject({ status: 'degraded', remainingLagRollouts: [ROLLOUT_UUID] });
    expect(await pass(2)).toMatchObject({ status: 'ok', rollouts: [{ rolloutIdentity: secondUuid }] });
    expect(checkpoint()).toMatchObject({
      byteOffset: before.byteOffset, lastOrdinal: before.lastOrdinal, lastDegradationReason: expect.any(String),
    });
    fs.writeFileSync(transcriptPath, original);
    expect(await pass(3)).toMatchObject({ status: 'ok', rollouts: [{ rolloutIdentity: ROLLOUT_UUID, outcome: { inserted: 0 } }] });
  });

  it('does not reschedule a missing rollout after consent is revoked', async () => {
    seedPair();
    const list = () => listGovernanceCheckpoints({ workspaceDir, hostKind: 'codex' });
    const before = list();
    fs.renameSync(transcriptPath, transcriptPath + '.away');
    writeCodexConsent(workspaceDir, 'revoked');
    await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome }, maxRollouts: 1 });
    expect(list()).toEqual(before);
  });

  it('bounds rollouts per invocation and repeated passes converge the remainder', async () => {
    seedPair();
    const first = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome }, maxRollouts: 1 });
    if (first.status === 'skipped') throw new Error(`unexpected skip: ${first.reason}`);
    expect(first.rollouts).toHaveLength(1);
    expect(first.remainingLagRollouts).toEqual([]);
    expect(first.unexaminedRollouts).toHaveLength(1);
    // Processing a rollout refreshes its updated_at, so the bounded slice
    // ROTATES: the next bounded pass examines the other rollout (no starvation).
    const second = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome }, maxRollouts: 1 });
    if (second.status === 'skipped') throw new Error(`unexpected skip: ${second.reason}`);
    expect(second.rollouts[0]?.rolloutIdentity).not.toBe(first.rollouts[0]?.rolloutIdentity);
    expect(second.remainingLagRollouts).toEqual([]);
    expect(second.unexaminedRollouts).toEqual([first.rollouts[0]?.rolloutIdentity]);
    // A full-width pass then converges with nothing remaining and nothing unexamined.
    const full = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (full.status === 'skipped') throw new Error(`unexpected skip: ${full.reason}`);
    expect(full.remainingLagRollouts).toEqual([]);
    expect(full.unexaminedRollouts).toEqual([]);
  });

  it('skips loudly on malformed workspace config', async () => {
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), 'version: 1\nfeatures: [broken\n');
    const result = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('skipped');
    if (result.status === 'skipped') expect(result.reason).toContain('pd_config_invalid');
  });

  // ── PRI-1261: an oversized COMPLETE record must not stall the checkpoint ──

  it('PRI-1261: oversized complete record is SKIPPED with a tracked disposition; subsequent turns, incomplete tail and restart replay all converge', async () => {
    // The audit's reproduction shape: normal fixture lines → one oversized
    // complete line (~1.5 MB > the 1 MiB window) → collectible turns → an
    // incomplete tail WITHOUT a trailing newline.
    const fixtureLines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line.trim().length > 0);
    const normalBefore = fixtureLines.slice(0, 4).join('\n') + '\n';
    const oversizeLine = JSON.stringify({
      timestamp: '2026-08-28T14:09:00.000Z', ordinal: 39, type: 'event_msg',
      payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: '01a048af-8888-0000-0000-000000000001', item: { type: 'AgentMessage', id: 'msg_oversized_1', content: [{ type: 'Text', text: `AUDIT-OVERSIZE-${'x'.repeat(1_500_000)}` }] } },
    }) + '\n';
    const after = fixtureLines.slice(4, 6).join('\n') + '\n';
    const incompleteTail = '{"timestamp":"2026-08-28T14:11:00.000Z","ordinal":50,"type":"event_msg","payload":{"type":"item_co';
    const oversizeStart = Buffer.byteLength(normalBefore, 'utf8');
    const oversizeEnd = oversizeStart + Buffer.byteLength(oversizeLine, 'utf8');
    const beforeTail = oversizeEnd + Buffer.byteLength(after, 'utf8');
    fs.writeFileSync(transcriptPath, normalBefore + oversizeLine + after + incompleteTail);

    const cp = (): number | null => {
      const read = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
      return read !== null && 'byteOffset' in read ? read.byteOffset : null;
    };

    // Cycle 1 (hook path): consumes the normal lines; the window ends inside
    // the oversized record — byte_bound, NOT an oversized stop.
    const first = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(first.status).toBe('ok');
    expect(cp()).toBe(oversizeStart);

    // Cycle 2 (formal catch-up entry): the window is entirely inside the
    // oversized COMPLETE record. PRI-1261: scan-ahead finds its newline, the
    // record is skipped with a tracked disposition and the checkpoint ADVANCES
    // (the pre-fix behavior returned the same offset forever).
    const skipPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (skipPass.status === 'skipped') throw new Error(`unexpected skip: ${skipPass.reason}`);
    const skipOutcome = skipPass.rollouts[0]?.outcome;
    expect(skipOutcome?.status).toBe('degraded');
    if (skipOutcome?.status !== 'degraded') return;
    expect(skipOutcome.reason).toBe('transcript_record_too_large');
    expect(skipOutcome.warnings.join(' ')).toContain(`transcript_record_skipped_oversized:${oversizeEnd - oversizeStart}b@${oversizeStart}->${oversizeEnd}`);
    expect(cp()).toBe(oversizeEnd);

    // Cycle 3: the turns AFTER the oversized record are collectible; the
    // trailing partial record holds as an incomplete tail.
    const afterPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (afterPass.status === 'skipped') throw new Error(`unexpected skip: ${afterPass.reason}`);
    const afterOutcome = afterPass.rollouts[0]?.outcome;
    expect(afterOutcome?.status).toBe('ok');
    if (afterOutcome?.status !== 'ok') return;
    expect(afterOutcome.inserted).toBeGreaterThan(0);
    expect(cp()).toBe(beforeTail);

    // Cycle 4 (restart replay): the tail completes and is consumed exactly
    // once; a final pass is a pure no-op.
    fs.appendFileSync(transcriptPath, 'mpleted","thread_id":"' + ROOT_SESSION + '","turn_id":"01a048af-9999-0000-0000-000000000002","item":{"type":"AgentMessage","id":"msg_tail_complete","content":[{"type":"Text","text":"tail completed"}]}}}\n');
    const tailPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (tailPass.status === 'skipped') throw new Error(`unexpected skip: ${tailPass.reason}`);
    expect(tailPass.rollouts[0]?.outcome).toMatchObject({ status: 'ok' });
    expect(cp()).toBe(fs.statSync(transcriptPath).size);
    const replay = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (replay.status === 'skipped') throw new Error(`unexpected skip: ${replay.reason}`);
    expect(replay.rollouts[0]?.outcome).toMatchObject({ status: 'ok', inserted: 0 });
  });

  it('PRI-1261 review: an oversized COMPACTED control record is skipped AND its compaction is applied (pre-marker history tombstoned)', async () => {
    // A `replacement_history` payload can push the compaction marker past the
    // retention window. The pre-fix skip path crossed the marker silently —
    // the rollout's pre-compaction turns were never tombstoned. The first six
    // fixture lines include the REAL user turn (line 5/6); their timestamps
    // are modernized so the rows are operational (an aged row would be
    // expired-at-write and unable to demonstrate the tombstone).
    //
    // Time-bomb fix (2026-11-25, PRI-1293 PR CI): the modernization target was
    // HARDCODED to 2026-11-18 — the governance operational window is ≤7 days
    // (governance-observation-store header), so the fixture detonated exactly
    // 7 days later and rows became expired-at-write on EVERY run (empty
    // `turns()`), blocking unrelated PRs. Derive the fixture day from "now"
    // (yesterday) instead of hardcoding a calendar date.
    const fixtureDay = (): string => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - 1);
      return d.toISOString().slice(0, 10); // YYYY-MM-DD, inside the ≤7d window
    };
    const fixtureDate = fixtureDay();
    const compactedTimestamp = `${fixtureDate}T15:30:00.000Z`;
    const postMarkerTimestamp = `${fixtureDate}T15:35:00.000Z`;
    const fixtureLines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line.trim().length > 0)
      .slice(0, 6)
      .map((line) => line.replaceAll('2026-08-28', fixtureDate));
    const normalBefore = fixtureLines.join('\n') + '\n';
    const oversizeCompacted = JSON.stringify({
      timestamp: compactedTimestamp, ordinal: 39, type: 'compacted',
      payload: { replacement_history: [{ text: `HUGE-REPLACEMENT-${'x'.repeat(1_500_000)}` }] },
    }) + '\n';
    const postMarkerTurn = JSON.stringify({
      timestamp: postMarkerTimestamp, ordinal: 40, type: 'event_msg',
      payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: '01a048af-7777-0000-0000-000000000003', item: { type: 'UserMessage', id: 'msg_post_marker', content: [{ type: 'Text', text: 'POST-COMPACTION-TEXT' }] } },
    }) + '\n';
    const oversizeStart = Buffer.byteLength(normalBefore, 'utf8');
    const oversizeEnd = oversizeStart + Buffer.byteLength(oversizeCompacted, 'utf8');
    fs.writeFileSync(transcriptPath, normalBefore + oversizeCompacted + postMarkerTurn);

    const cp = (): number | null => {
      const read = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
      return read !== null && 'byteOffset' in read ? read.byteOffset : null;
    };
    const turns = (): readonly string[] => {
      const result = listGovernanceTurnTexts({ workspaceDir, kind: 'user_turn', sessionId: ROLLOUT_UUID, hostKind: 'codex' });
      return result.ok ? result.turns.map((t) => t.visibleText) : [];
    };

    // Cycle 1: consume the normal pre-marker lines.
    const first = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(first.status).toBe('ok');
    expect(cp()).toBe(oversizeStart);
    expect(turns().join(' ')).toContain('echo fixture-tool-a');

    // Cycle 2: the oversized compacted marker is skipped AND applied —
    // pre-marker turns are tombstoned, the warning names the applied marker.
    const skipPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (skipPass.status === 'skipped') throw new Error(`unexpected skip: ${skipPass.reason}`);
    const skipOutcome = skipPass.rollouts[0]?.outcome;
    expect(skipOutcome?.status).toBe('degraded');
    if (skipOutcome?.status !== 'degraded') return;
    expect(skipOutcome.reason).toBe('transcript_record_too_large');
    expect(skipOutcome.warnings.join(' ')).toContain(`transcript_record_skipped_oversized:${oversizeEnd - oversizeStart}b@${oversizeStart}->${oversizeEnd}`);
    expect(skipOutcome.warnings.join(' ')).toContain(`transcript_record_skipped_oversized_compaction_applied:${compactedTimestamp}`);
    expect(cp()).toBe(oversizeEnd);
    expect(turns()).toEqual([]); // pre-marker turns tombstoned by the applied compaction

    // Cycle 3: post-marker turns are collectible and readable.
    const afterPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (afterPass.status === 'skipped') throw new Error(`unexpected skip: ${afterPass.reason}`);
    expect(afterPass.rollouts[0]?.outcome).toMatchObject({ status: 'ok' });
    expect(turns()).toEqual(['POST-COMPACTION-TEXT']);
  });

  it('PRI-1261 review: an oversized compacted record with an UNPARSEABLE timestamp holds the checkpoint (never crossed)', async () => {
    const fixtureLines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line.trim().length > 0);
    const normalBefore = fixtureLines.slice(0, 4).join('\n') + '\n';
    const badMarker = JSON.stringify({
      timestamp: 'not-a-date', ordinal: 39, type: 'compacted',
      payload: { replacement_history: [{ text: `HUGE-${'x'.repeat(1_500_000)}` }] },
    }) + '\n';
    const oversizeStart = Buffer.byteLength(normalBefore, 'utf8');
    fs.writeFileSync(transcriptPath, normalBefore + badMarker + '\n');

    const cp = (): number | null => {
      const read = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
      return read !== null && 'byteOffset' in read ? read.byteOffset : null;
    };
    const first = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(first.status).toBe('ok');
    expect(cp()).toBe(oversizeStart);

    const heldPass = await catchUpCodexIngestion({ workspaceDir, env: { CODEX_HOME: codexHome } });
    if (heldPass.status === 'skipped') throw new Error(`unexpected skip: ${heldPass.reason}`);
    const outcome = heldPass.rollouts[0]?.outcome;
    expect(outcome?.status).toBe('degraded');
    if (outcome?.status !== 'degraded') return;
    expect(outcome.reason).toBe('transcript_record_too_large');
    // No skip warning: an uninterpretable control record is NEVER crossed.
    expect(outcome.warnings.join(' ')).not.toContain('transcript_record_skipped_oversized');
    expect(cp()).toBe(oversizeStart);
  });
});
