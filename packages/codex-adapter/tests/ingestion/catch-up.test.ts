import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { SqliteConnection } from '@principles/core/runtime';
import os from 'node:os';
import path from 'node:path';
import { ingestCodexConversation, catchUpCodexIngestion, setCodexTranscriptPortForTest } from '../../src/index.js';
import { admissionDegradationsFromWarnings, summarizeCodexCatchUpFailures } from '../../src/ingestion/catch-up.js';
import { ingestGovernanceObservations, listGovernanceCheckpoints, listGovernanceTurnTexts, readGovernanceCheckpoint } from '@principles/host-runtime';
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

/**
 * PRI-1378: the from-zero ingestion of a live root without a checkpoint is by
 * design — but the result must flag it (an ok result alone never revealed a
 * re-read had happened), the replayed evidence rows must carry the records'
 * event times instead of the replay clock, and the NEXT pass must resume from
 * the committed checkpoint with zero work (drive-the-same-input-twice).
 */
it('PRI-1378: a from-zero live-root ingestion is flagged initial, stamps native event times, and never repeats', async () => {
  const env = {CODEX_HOME:codexHome};
  const replayAt = new Date('2026-09-01T00:00:00.000Z');
  const raw = {...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE'};
  expect(ingestCodexConversation(raw,'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  // Stop never ran (the version-guard era): no checkpoint exists for this rollout.
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toBeNull();

  const first = await catchUpCodexIngestion({workspaceDir,env,now:replayAt});
  expect(first.status,JSON.stringify(first)).not.toBe('skipped');
  if (first.status === 'skipped') throw new Error(first.reason);
  const [work] = first.rollouts;
  expect(work).toMatchObject({rolloutIdentity:ROLLOUT_UUID,initial:true,outcome:{status:'ok'}});
  expect(work?.outcome.warnings).toContain('transcript_initial_ingest');
  const { readCodexCatchUpWarningWindow } = await import('@principles/host-runtime');
  const healthWindow = (now: Date) => {
    const listed = listGovernanceCheckpoints({workspaceDir,hostKind:'codex',readonly:true});
    if(!listed.ok) throw Error(listed.reason);
    return readCodexCatchUpWarningWindow(workspaceDir,listed.checkpoints,now);
  };
  expect(healthWindow(replayAt)).toMatchObject({initialIngests:1,groups:[],advancedGroups:0});

  // Positive proof the from-zero pass ran to completion: the checkpoint now
  // sits at the end of the transcript (not merely "no error reported").
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toMatchObject({byteOffset:fs.statSync(transcriptPath).size});

  // The replayed evidence row carries the fixture record's event time
  // (2026-08-28), never the 2026-09-01 replay clock.
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(path.join(workspaceDir,'.state','trajectory.db'),{readonly:true});
  try {
    const rows = db.prepare('SELECT created_at FROM tool_calls WHERE session_id = ?').all(ROLLOUT_UUID) as Array<{created_at:string}>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.created_at.startsWith('2026-08-28')).toBe(true);
  } finally { db.close(); }

  // The next pass resumes from the committed checkpoint: not initial, no
  // replay warning, zero inserts, no new diagnostics.
  const diagnosticsBefore = countCoverageDiagnostics();
  const second = await catchUpCodexIngestion({workspaceDir,env,now:new Date(+replayAt + 120_000)});
  expect(second.status,JSON.stringify(second)).not.toBe('skipped');
  if (second.status === 'skipped') throw new Error(second.reason);
  const [again] = second.rollouts;
  expect(again?.initial).toBeUndefined();
  expect(again?.outcome.warnings ?? []).not.toContain('transcript_initial_ingest');
  expect(again?.outcome).toMatchObject({status:'ok',inserted:0});
  expect(healthWindow(new Date(+replayAt + 120_000))).toMatchObject({initialIngests:1,groups:[],advancedGroups:0});
  expect(countCoverageDiagnostics()).toBe(diagnosticsBefore);
});

it.each(['', '{"incomplete":'])('does not count an initially uncheckpointed empty/incomplete transcript as ingested (%j)', async body => {
  const env = {CODEX_HOME:codexHome};
  const raw = {...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE'};
  expect(ingestCodexConversation(raw,'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  fs.writeFileSync(transcriptPath, body);
  const result = await catchUpCodexIngestion({workspaceDir,env});
  if (result.status === 'skipped') throw Error(result.reason);
  expect(result.rollouts[0]).toMatchObject({rolloutIdentity:ROLLOUT_UUID,initial:true});
  expect(result.rollouts[0]?.outcome.warnings).not.toContain('transcript_initial_ingest');
  const watermark = readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID});
  expect(watermark && 'byteOffset' in watermark ? watermark.byteOffset : 0).toBe(0);
  const { readCodexCatchUpWarningWindow } = await import('@principles/host-runtime');
  expect(readCodexCatchUpWarningWindow(workspaceDir,[],new Date()).initialIngests).toBeUndefined();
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

  it('PRI-1377: tells a rollout Codex archived (zstd) apart from a missing one — and the live transcript wins over its archive', () => {
    const archivedPath = `${transcriptPath}.zst`;
    fs.renameSync(transcriptPath, archivedPath);
    expect(locateCodexTranscriptByRolloutIdentity(codexHome, ROLLOUT_UUID)).toMatchObject({ ok: false, reason: 'catch_up_transcript_archived', archivedPath });
    // A resumed thread writes `.jsonl` again: catch-up must continue from the checkpoint.
    fs.copyFileSync(archivedPath, transcriptPath);
    expect(locateCodexTranscriptByRolloutIdentity(codexHome, ROLLOUT_UUID)).toMatchObject({ ok: true, transcriptPath });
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

it('S4-B: capacity one at fixed two-minute cadence serves 201 tied live roots and the checkpoint after restart', async () => {
  const env = { CODEX_HOME: codexHome };
  const now = new Date('2026-09-01T00:00:00.000Z');
  expect(ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env })).toMatchObject({status:'ok'});
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).not.toBeNull();
  const ids = Array.from({length:201}, (_,i) => '11111111-2222-3333-4444-' + String(i).padStart(12,'0'));
  const seeded = ingestGovernanceObservations({ workspaceDir, now, observations: ids.map(id => ({
    hostKind:'codex', rolloutIdentity:id, rootSessionId:id, hostTurnId:'turn', kind:'user_turn',
    logicalObservationKey:`codex|${id}|turn|user`, source:'live_hook', completeness:'complete',
    observedAt:now.toISOString(),visibleText:'Synthetic fixture',
  }))});
  expect(seeded.ok).toBe(true);
  const seen = new Set<string>();
  let checkpointed = 0;
  for(let round=0;round<402;round++){
    const when = new Date(+now + round * 120_000);
    const result = round === 201
      ? JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
        "import { catchUpCodexIngestion } from './dist/ingestion/catch-up.js'; const [workspaceDir,home,when] = process.argv.slice(1); const r = await catchUpCodexIngestion({workspaceDir,env:{CODEX_HOME:home},maxRollouts:1,now:new Date(when)}); console.log(JSON.stringify(r));",
        workspaceDir, codexHome, when.toISOString()], {cwd: new URL('../../', import.meta.url), encoding:'utf8', timeout:30_000}).trim()) as Awaited<ReturnType<typeof catchUpCodexIngestion>>
      : await catchUpCodexIngestion({workspaceDir,env,maxRollouts:1,now:when});
    expect(result.status).not.toBe('skipped');
    if(result.status==='skipped') throw new Error(result.reason);
    const [work] = result.rollouts;
    expect(work).toBeDefined();
    if(work!.rolloutIdentity===ROLLOUT_UUID) checkpointed++;
    else {seen.add(work!.rolloutIdentity); expect(work!.outcome).toMatchObject({status:'degraded',reason:'catch_up_transcript_missing'});}
    if(round%2===1) expect(checkpointed).toBe((round+1)/2);
  }
  expect(seen).toEqual(new Set(ids));
},120_000);

it('S4-E: cursor write failure reports degradation without claiming a missing transcript was ingested', async () => {
  const env = { CODEX_HOME: codexHome };
  expect(ingestCodexConversation({ ...stopPayload(), hook_event_name: 'UserPromptSubmit', prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE' },
    'before_prompt_build', { workspaceDir, env })).toMatchObject({status:'ok'});
  const target = transcriptPath + '.away'; fs.renameSync(transcriptPath, target);
  const state = new SqliteConnection({workspaceDir,bootstrapIfMissing:false});
  try {
    state.getDb().exec("CREATE TRIGGER test_scan_write BEFORE INSERT ON reconciliation_cursor BEGIN SELECT RAISE(ABORT,'fixture'); END");
    const first = await catchUpCodexIngestion({workspaceDir,env,maxRollouts:1});
    expect(first).toMatchObject({status:'degraded',scanDegradation:{reason:'catch_up_scan_cursor_write_failed'},
      rollouts:[{rolloutIdentity:ROLLOUT_UUID,outcome:{status:'degraded',reason:'catch_up_transcript_missing'}}]});
    expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toBeNull();
    state.getDb().exec('DROP TRIGGER test_scan_write');
    fs.renameSync(target,transcriptPath);
    const resumed = await catchUpCodexIngestion({workspaceDir,env,maxRollouts:1});
    expect(resumed, JSON.stringify(resumed)).toMatchObject({status:'ok'});
    expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toMatchObject({byteOffset:fs.statSync(transcriptPath).size});
  } finally {state.close();}
});

it('S4-A: lag and unexamined rows never supply a failure reason, in either order', () => {
  const second='11111111-2222-3333-4444-555555555555';
  const good = {rolloutIdentity:'lag',outcome:{status:'ok' as const,inserted:0,enriched:0,duplicates:0,warnings:[],lagBytes:20,admissionCandidates:[],rolloutIdentity:'lag'},admissionDegradations:[]};
  const bad = (id:string, reason:string) => ({rolloutIdentity:id,outcome:{status:'degraded' as const,reason,nextAction:'private payload',warnings:[]},admissionDegradations:[]});
  const failures = [bad(ROLLOUT_UUID,'catch_up_transcript_missing'),bad(second,'logical_key_content_conflict:sensitive')];
  for (const rows of [[good,...failures],[...failures,good]]) {
    const summary = summarizeCodexCatchUpFailures({status:'degraded',rollouts:rows,remainingLagRollouts:['lag',ROLLOUT_UUID,second],unexaminedRollouts:['not-read']});
    expect(summary.map(s => s.reason)).toEqual([`${ROLLOUT_UUID}:catch_up_transcript_missing`,`${second}:logical_key_content_conflict`]);
    expect(JSON.stringify(summary)).not.toMatch(/sensitive|private payload|not-read/);
  }
});

/**
 * PRI-1377: the store tells "another message of the turn" from "one message,
 * two bodies" by time — a live hook sees a prompt within moments of the
 * rollout writing it. The fixture is months old, so shift every record so the
 * turn's user message was written one second ago, exactly as a live run looks.
 */
function withFreshTimestamps(transcript: string): string {
  const delta = Date.now() - 1_000 - Date.parse('2026-08-28T14:03:35.393Z');
  return `${transcript.split('\n').filter(Boolean).map((line) => {
    const record = JSON.parse(line) as { timestamp: string };
    return JSON.stringify({ ...record, timestamp: new Date(Date.parse(record.timestamp) + delta).toISOString() });
  }).join('\n')}\n`;
}

it('S4-E: a different statement for the same known live key is not an authorized repair', async () => {
  const env = {CODEX_HOME:codexHome};
  fs.writeFileSync(transcriptPath, withFreshTimestamps(fs.readFileSync(transcriptPath,'utf8')));
  expect(ingestCodexConversation({...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'A genuinely different statement'},
    'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  const result = await catchUpCodexIngestion({workspaceDir,env});
  expect(result,JSON.stringify(result)).toMatchObject({status:'degraded',rollouts:[{outcome:{reason:expect.stringContaining('conflict')}}]});
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toBeNull();
  // PRI-1377: the conflict names the row to quarantine instead of leaving the
  // Operator to diff the database.
  if (result.status==='skipped') throw Error(result.reason);
  const [failure] = summarizeCodexCatchUpFailures(result);
  expect(failure?.nextAction).toContain(`--rollout ${ROLLOUT_UUID} --record 1 --reason`);
});

/** A second user message the host records under the SAME turn id (Codex Desktop follow-up while the turn runs). */
function appendFollowUpUserMessage(turnId: string, ordinal: number, text: string, timestamp: string): void {
  const records = [
    { timestamp, ordinal, type: 'response_item', payload: { type: 'message', id: `msg_synthetic_${ordinal}`, role: 'user',
      content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['user.text'] } } },
    { timestamp, ordinal: ordinal + 1, type: 'event_msg', payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: turnId,
      item: { type: 'UserMessage', id: `user_synthetic_${ordinal}`, content: [{ type: 'text', text }] } } },
  ];
  fs.appendFileSync(transcriptPath, records.map(record => `${JSON.stringify(record)}\n`).join(''));
}

function countCoverageDiagnostics(): number {
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(path.join(workspaceDir,'.state','trajectory.db'),{readonly:true});
  try { return (db.prepare('SELECT count(*) AS n FROM observation_coverage_diagnostics').get() as { n: number }).n; }
  finally { db.close(); }
}

it('PRI-1377: a follow-up the user sends while the turn is still running converges like any other record — no conflict, no replay', async () => {
  const env = {CODEX_HOME:codexHome};
  const original='Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE';
  fs.writeFileSync(transcriptPath, withFreshTimestamps(fs.readFileSync(transcriptPath,'utf8')));
  // The hook was not executed for the turn's first message and saw only the
  // follow-up, typed three minutes later while the agent was still working.
  const followUpAt = Date.now() + 180_000;
  expect(ingestCodexConversation({...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'also update the docs'},
    'before_prompt_build',{workspaceDir,env,now:new Date(followUpAt)})).toMatchObject({status:'ok'});
  appendFollowUpUserMessage(TURN_1,40,'also update the docs',new Date(followUpAt + 500).toISOString());

  const first = await catchUpCodexIngestion({workspaceDir,env,now:new Date(followUpAt + 60_000)});
  expect(first,JSON.stringify(first)).toMatchObject({status:'ok',remainingLagRollouts:[]});
  expect(first.archivedRollouts).toBeUndefined();
  expect(summarizeCodexCatchUpFailures(first)).toEqual([]);
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toMatchObject({byteOffset:fs.statSync(transcriptPath).size});
  const texts = listGovernanceTurnTexts({workspaceDir,kind:'user_turn',sessionId:ROLLOUT_UUID,hostKind:'codex'});
  // Both messages of the turn are there, in capture order (the fixture's later turn is irrelevant here).
  expect(texts.ok && texts.turns.map(turn=>turn.visibleText).filter(text=>text===original||text==='also update the docs')).toEqual([original,'also update the docs']);

  // The next cycle replays nothing: zero inserts and no new coverage diagnostics.
  const diagnosticsBefore = countCoverageDiagnostics();
  const second = await catchUpCodexIngestion({workspaceDir,env,now:new Date(followUpAt + 62_000)});
  expect(second,JSON.stringify(second)).toMatchObject({status:'ok',rollouts:[{outcome:{status:'ok',inserted:0}}]});
  expect(countCoverageDiagnostics()).toBe(diagnosticsBefore);
});

it('PRI-1377: a rollout Codex archived is a closed transcript, not a permanent degradation', async () => {
  const env = {CODEX_HOME:codexHome};
  expect(ingestCodexConversation({...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE'},
    'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  expect((await catchUpCodexIngestion({workspaceDir,env})).status).toBe('ok');
  fs.renameSync(transcriptPath, `${transcriptPath}.zst`);
  const result = await catchUpCodexIngestion({workspaceDir,env});
  expect(result,JSON.stringify(result)).toMatchObject({status:'ok',remainingLagRollouts:[],archivedRollouts:[ROLLOUT_UUID],
    rollouts:[{rolloutIdentity:ROLLOUT_UUID,outcome:{status:'ok',warnings:['transcript_archived'],lagBytes:0}}]});
  expect(summarizeCodexCatchUpFailures(result)).toEqual([]);
  // Archived checkpoint rotates updated_at without setting a degradation reason.
  const archivedCp = readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID});
  expect(archivedCp && 'lastDegradationReason' in archivedCp ? archivedCp.lastDegradationReason : 'missing').toBeNull();
});

it('S4-A: unreadable authorized input cannot report a clean empty workspace', async () => {
  fs.writeFileSync(path.join(workspaceDir,'.state','trajectory.db'), 'SYNTHETIC_INVALID_DATABASE');
  const result=await catchUpCodexIngestion({workspaceDir,env:{CODEX_HOME:codexHome}});
  expect(result).toMatchObject({status:'degraded',rollouts:[],scanDegradation:{reason:expect.any(String)}});
  expect(summarizeCodexCatchUpFailures(result)).toHaveLength(1);
  expect(JSON.stringify(summarizeCodexCatchUpFailures(result))).not.toContain('SYNTHETIC_INVALID_DATABASE');
});

it('S4-B: one grouped alert for 100 real attempts; only durable advancement retires it', async () => {
  const { readCodexCatchUpWarningWindow } = await import('@principles/host-runtime');
  const now = new Date('2026-12-31T00:00:00Z'), env = { CODEX_HOME: codexHome };
  expect(ingestCodexConversation({...stopPayload(),hook_event_name:'UserPromptSubmit',prompt:'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE' },
    'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
  const away = transcriptPath+'.away'; fs.renameSync(transcriptPath,away);
  const current = () => {
    const checkpoints=listGovernanceCheckpoints({workspaceDir,hostKind:'codex',readonly:true});
    if(!checkpoints.ok) throw Error(checkpoints.reason);
    return readCodexCatchUpWarningWindow(workspaceDir,checkpoints.checkpoints,new Date(+now+1000));
  };
  for(let i=0;i<100;i++){
    const r=await catchUpCodexIngestion({workspaceDir,env,now:new Date(+now+i)});
    expect(r.status).toBe('degraded');
  }
  expect(current().groups).toEqual([expect.objectContaining({session:ROLLOUT_UUID,checkpoint:null,count:100,reason:'catch_up_transcript_missing',firstAt:now.toISOString(),lastAt:new Date(+now+99).toISOString()})]);
  fs.renameSync(away,transcriptPath);
  expect(current().groups).toHaveLength(1);
  expect((await catchUpCodexIngestion({workspaceDir,env,now:new Date(+now+101)})).status).toBe('ok');
  expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:ROLLOUT_UUID})).toMatchObject({byteOffset:fs.statSync(transcriptPath).size});
  expect(current().groups).toEqual([]);
},60_000);

it('S4-B: a capped window discloses limits, isolates workspaces and never echoes unverified text', async () => {
  const { recordCodexCatchUpWarning, readCodexCatchUpWarningWindow }=await import('@principles/host-runtime');
  const date=new Date('2026-12-31T07:00:00Z');
  const logs=path.join(workspaceDir,'.state','logs');
  fs.mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'events_2026-12-31.jsonl');
  fs.writeFileSync(file,'non-diagnostic-history'.repeat(20000)+'\n');
  const ids=Array.from({length:10},(_,i)=>'aaaa0000-0000-4000-8000-'+String(i).padStart(12,'0'));
  for (const session of ids) recordCodexCatchUpWarning(workspaceDir,{session,checkpoint:125,causes:['catch_up_transcript_missing','catch_up_transcript_missing','PRIVATE_TEXT: payload']},date);
  const q=readCodexCatchUpWarningWindow(workspaceDir,ids.slice(0,2).map(id=>({rolloutIdentity:id,byteOffset:126})),date);
  expect(q.partial).toBe(true); expect(q.groups).toHaveLength(8); expect(q.advancedGroups).toBe(4);
  expect(q.groups.every(g=>g.count===1)).toBe(true);
  expect(JSON.stringify(q)).not.toMatch(/private|payload/i);
  expect(readCodexCatchUpWarningWindow(codexHome,[],date)).toEqual({groups:[],partial:false,advancedGroups:0});
  fs.renameSync(file,file+'.preserved'); fs.mkdirSync(file);
  expect(readCodexCatchUpWarningWindow(workspaceDir,[],date)).toEqual({groups:[],partial:true,advancedGroups:0});
});

it.each([false,true])('S4-A: actual mixed cycle (reverse=%s) reports only failures and preserves the conflict boundary',async reverse=>{
  const env={CODEX_HOME:codexHome}, source=withFreshTimestamps(fs.readFileSync(transcriptPath,'utf8'));
  const ids=['0001','0002','0003','0004'].map(i=>'bbbb0000-0000-4000-8000-00000000'+i);
  if (reverse) ids.reverse();
  const [lag,missing,conflict,healthy]=ids as [string,string,string,string];
  const original='Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE';
  for (const id of ids) {
    const f=transcriptPath.replace(ROLLOUT_UUID,id);
    fs.writeFileSync(f,source.replaceAll(ROLLOUT_UUID,id));
    expect(ingestCodexConversation({...stopPayload({session_id:id,transcript_path:f}),hook_event_name:'UserPromptSubmit',prompt:id===conflict?'different verified live record':original},'before_prompt_build',{workspaceDir,env})).toMatchObject({status:'ok'});
    if(id===missing) fs.renameSync(f,f+'.missing');
    if(id===lag){
      const padding='x'.repeat(16000);
      const lines=Array.from({length:120},(_,i)=>JSON.stringify({timestamp:'2026-08-28T14:10:00.000Z',ordinal:40+i,type:'turn_context',payload:{turn_id:TURN_1,syntheticPadding:padding}}));
      fs.appendFileSync(f,lines.join('\n')+'\n');
    }
  }
  const result=await catchUpCodexIngestion({workspaceDir,env,maxRollouts:4});
  if(result.status==='skipped') throw Error(result.reason);
  const byId=new Map(result.rollouts.map(row=>[row.rolloutIdentity,row.outcome]));
  expect(byId.get(lag),JSON.stringify(result.rollouts.map(r=>[r.rolloutIdentity,r.outcome.status,r.outcome.status==='degraded'?r.outcome.reason:r.outcome.status==='ok'?r.outcome.lagBytes:'skipped']))).toMatchObject({status:'ok',lagBytes:expect.any(Number)});
  expect((byId.get(lag) as {lagBytes:number}).lagBytes).toBeGreaterThan(0);
  expect(byId.get(healthy)).toMatchObject({status:'ok',lagBytes:0});
  expect(summarizeCodexCatchUpFailures(result).map(x=>x.reason).sort()).toEqual([`${missing}:catch_up_transcript_missing`,`${conflict}:logical_key_content_conflict`].sort());
  const checkpoint=(id:string)=>readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:id,readonly:true});
  expect(checkpoint(conflict)).toBeNull();
  expect(checkpoint(healthy)).toMatchObject({byteOffset:fs.statSync(transcriptPath.replace(ROLLOUT_UUID,healthy)).size});
  const {default:Database}=await import('better-sqlite3');
  const readPain=()=>{ const db=new Database(path.join(workspaceDir,'.state','trajectory.db'),{readonly:true});
    try{return db.prepare('SELECT count(*) AS n FROM pain_events').get();}finally{db.close();} };
  const before=readPain();
  await catchUpCodexIngestion({workspaceDir,env,maxRollouts:4});
  expect(readPain()).toEqual(before);
  expect(checkpoint(conflict)).toBeNull();
});

it('S4-B: a failing warning log cannot pin a completed scan to the same missing root', async () => {
  const now = new Date('2026-12-31T07:00:00Z');
  const ids = ['0001', '0002'].map(i => 'bbbb0000-0000-4000-8000-00000000' + i);
  const seeded = ingestGovernanceObservations({workspaceDir, now, observations: ids.map(id => ({
    hostKind:'codex', rolloutIdentity:id, rootSessionId:id, hostTurnId:'turn', kind:'user_turn',
    logicalObservationKey:`codex|${id}|turn|user`, source:'live_hook', completeness:'complete',
    observedAt:now.toISOString(), visibleText:'Synthetic catch-up fixture',
  }))});
  expect(seeded.ok).toBe(true);
  // An existing directory at the event-file path makes append fail on Windows and Unix.
  const log = path.join(workspaceDir,'.state','logs','events_2026-12-31.jsonl');
  fs.mkdirSync(log,{recursive:true});
  for (const [i,id] of ids.entries()) {
    const pass = await catchUpCodexIngestion({workspaceDir, env:{CODEX_HOME:codexHome},maxRollouts:1,now:new Date(+now+i*120000)});
    expect(pass).toMatchObject({status:'degraded',scanDegradation:{reason:'catch_up_warning_log_unavailable'},
      rollouts:[{rolloutIdentity:id,outcome:{status:'degraded',reason:'catch_up_transcript_missing'}}]});
    expect(readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:id})).toBeNull();
  }
});
