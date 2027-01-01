import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  GOVERNANCE_RETENTION_MAX_TURNS,
  ingestGovernanceObservations,
  listGovernanceConversationTextsForHostTurn,
  listGovernanceObservations,
  promoteGovernanceEvidence,
  quarantineGovernanceObservation,
  readGovernanceCheckpoint,
  listGovernanceCheckpoints,
  listGovernanceUncheckpointedSessions,
  type GovernanceObservationInput,
} from '../src/governance-observation-store.js';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gov-store-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), '');
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

const NOW = new Date('2026-08-29T12:00:00.000Z');

// Transcript observations default to a monotonic source order (byte-offset
// model) in seed-call sequence; tests that need a specific order pass an
// explicit recordByteStart. Live-source observations get none unless one is
// forced — mirroring the real hook, where only the transcript replay
// positions a row.
let sourceCursor = 0;

function observation(overrides: Partial<GovernanceObservationInput> & { logicalObservationKey: string; kind: GovernanceObservationInput['kind']; hostTurnId: string }): GovernanceObservationInput {
  const source = overrides.source ?? 'transcript';
  const autoOrder = source === 'transcript' && overrides.recordByteStart === undefined ? (sourceCursor += 100) : undefined;
  return {
    hostKind: 'codex',
    rolloutIdentity: 'rollout-uuid-1',
    rootSessionId: 'root-session-1',
    hostTurnId: overrides.hostTurnId,
    kind: overrides.kind,
    logicalObservationKey: overrides.logicalObservationKey,
    source,
    completeness: 'complete',
    observedAt: NOW.toISOString(),
    ...(autoOrder !== undefined ? { recordByteStart: autoOrder, recordOrdinal: autoOrder / 100 } : {}),
    ...overrides,
  };
}

function ingest(input: Parameters<typeof ingestGovernanceObservations>[0]) {
  return ingestGovernanceObservations({ ...input, workspaceDir: input.workspaceDir ?? workspaceDir, now: input.now ?? NOW });
}

beforeEach(() => {
  sourceCursor = 0;
});

describe('governance observation store — schema and idempotency', () => {
  it('creates the governance tables in an existing trajectory.db and reports versioned state', () => {
    const result = ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'hello world' })] });
    expect(result.ok).toBe(true);
    expect(result.inserted).toBe(1);
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations).toHaveLength(1);
  });

  it('degrades explicitly when the workspace has no trajectory.db', () => {
    fs.rmSync(path.join(workspaceDir, '.state', 'trajectory.db'));
    const result = ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user' })] });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('trajectory_db_not_found');
  });

  it('reports journal_mode_switch_deferred instead of failing when the WAL switch loses a concurrent race (rc-9)', () => {
    const result = ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'hello' })],
      /**
       * Open the real SQLite file but make `journal_mode = WAL` fail, which is
       * how the losing opener of two concurrent hooks behaves (SQLITE_BUSY is
       * not covered by busy_timeout).
       */
      databaseFactory: (databasePath: string) => {
        const opened = new Database(databasePath);
        const originalPragma = opened.pragma.bind(opened);
        // SQLITE_BUSY on `journal_mode = WAL` is not covered by busy_timeout:
        // this simulates the losing opener of two concurrent hooks.
        (opened as unknown as { pragma: (source: string, options?: unknown) => unknown }).pragma = (source: string, options?: unknown) => {
          if (source.replace(/\s+/g, ' ').trim().toLowerCase() === 'journal_mode = wal') {
            throw new Error('SQLITE_BUSY: database is locked');
          }
          return (originalPragma as unknown as (s: string, o?: unknown) => unknown)(source, options);
        };
        return opened;
      },
    });

    // The rollback-journal fallback is observable (never silent) and leaves
    // correctness untouched: the row is durably written and readable.
    expect(result).toMatchObject({ ok: true, inserted: 1 });
    expect(result.warnings).toContain('journal_mode_switch_deferred');
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations).toHaveLength(1);
  });

  it('exact replay is idempotent through both the logical and the physical key', () => {
    const obs = [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'hello', transcriptRecordKey: 'codex|rollout-uuid-1|8' })];
    expect(ingest({ observations: obs })).toMatchObject({ ok: true, inserted: 1 });
    const replay = ingest({ observations: obs });
    expect(replay).toMatchObject({ ok: true, inserted: 0, enriched: 0, duplicates: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations).toHaveLength(1);
  });

  it('a different logical key reusing one physical record key is a duplicate, not a second row', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', transcriptRecordKey: 'codex|rollout-uuid-1|8' })] })).toMatchObject({ ok: true });
    const second = ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user-alt', transcriptRecordKey: 'codex|rollout-uuid-1|8' })] });
    expect(second).toMatchObject({ ok: true, inserted: 0, duplicates: 1 });
  });
});

describe('governance observation store — admission degradations', () => {
  it('prefixes assessment degradations and after-commit projection failures as warnings', () => {
    const result = ingestGovernanceObservations({
      workspaceDir,
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'hello' })],
      now: NOW,
    }, ({ afterCommit, onDegradation }) => {
      onDegradation('CUE_DETECTION_NOT_RECORDED');
      afterCommit(() => { throw new Error('projection failed'); });
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('admission_degradation:CUE_DETECTION_NOT_RECORDED');
    expect(result.warnings).toContain('admission_degradation:correction_cue_projection_failed');
  });
});

describe('live + transcript convergence (SPEC §10 source precedence)', () => {
  it.each(['fix the login bug\n','\nfix the login bug\n'])('converges native message framing %j', visibleText => {
    const key={kind:'user_turn',hostTurnId:'t1',logicalObservationKey:'codex|rollout-uuid-1|t1|user'} as const;
    ingest({observations:[observation({...key,visibleText:'fix the login bug',source:'live_hook'})]});
    const replay = observation({...key,visibleText,transcriptRecordKey:'codex|rollout-uuid-1|8'});
    expect(ingest({observations:[replay]})).toMatchObject({ok:true,enriched:1});
    expect(ingest({observations:[replay]})).toMatchObject({ok:true});
    // Same turn, other words (not framing), written minutes later: an ADDITIONAL
    // message of the turn is stored beside it; the converged row is left as committed.
    expect(ingest({observations:[{...replay,visibleText:'fix the  login bug\n',transcriptRecordKey:'codex|rollout-uuid-1|9',recordOrdinal:9,observedAt:'2026-08-29T12:03:00.000Z',nativeUserMessageTime:'2026-08-29T12:03:00.000Z'}]})).toMatchObject({ok:true,inserted:1});
    const rows=listGovernanceObservations({workspaceDir});
    expect(rows.ok&&rows.observations.map(row=>[row.logicalKey,row.visibleText])).toEqual([
      [key.logicalObservationKey,'fix the login bug'],
      [`${key.logicalObservationKey}|9`,expect.stringContaining('login bug')],
    ]);
  });

  it('a live user observation is enriched, not duplicated, by the transcript replay', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'fix the login bug', source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 1 });
    const replay = ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'fix the login bug', transcriptRecordKey: 'codex|rollout-uuid-1|8' })] });
    expect(replay).toMatchObject({ ok: true, inserted: 0, enriched: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations).toHaveLength(1);
    if (listed.ok) {
      expect(listed.observations[0]?.transcriptRecordKey).toBe('codex|rollout-uuid-1|8');
      expect(listed.observations[0]?.source).toBe('transcript');
    }
  });

  it.each([
    ['matching native timestamp', {}, true],
    ['no native timestamp (decoder clock fallback)', { nativeUserMessageTime: undefined }, false],
    ['invalid native timestamp', { nativeUserMessageTime: '2026-02-30T10:00:00.000Z', observedAt: '2026-02-30T10:00:00.000Z' }, false],
    ['different host', { hostKind: 'workbuddy' }, false],
    ['different rollout', { rolloutIdentity: 'other-rollout' }, false],
    ['different session', { rootSessionId: 'other-session' }, false],
    ['different turn', { hostTurnId: 'other-turn' }, false],
  ] as const)('enriches live user time only with verified native identity: %s', (_case, overrides, expected) => {
    const originalTime = '2026-08-29T11:00:00.000Z';
    const base = {
      kind: 'user_turn' as const, hostTurnId: 't1',
      logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'same text',
    };
    expect(ingest({ observations: [observation({ ...base, source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 1 });
    const transcript = observation({
      ...base, observedAt: originalTime, nativeUserMessageTime: originalTime,
      transcriptRecordKey: 'codex|rollout-uuid-1|8', ...overrides,
    });
    expect(ingest({ observations: [transcript] })).toMatchObject({ ok: true });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations[0]?.observedAt).toBe(expected ? originalTime : NOW.toISOString());
    expect(ingest({ observations: [transcript] })).toMatchObject({ ok: true, inserted: 0, enriched: 0 });
  });

  it('the reverse ordering (transcript first, live later) is also one logical observation', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'same text', transcriptRecordKey: 'codex|rollout-uuid-1|8' })] })).toMatchObject({ ok: true });
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'same text', source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 0 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations).toHaveLength(1);
  });

  it('a live tool observation converges with the transcript by tool_use_id (facts never conflict)', () => {
    expect(ingest({ observations: [observation({ kind: 'tool_call', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|exec-abc', toolUseId: 'exec-abc', toolFacts: { toolName: 'Bash', params: { command: 'npm test' }, result: { exitCode: 1 } }, source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 1 });
    const replay = ingest({ observations: [observation({ kind: 'tool_call', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|exec-abc', toolUseId: 'exec-abc', transcriptToolCallId: 'call_xyz', transcriptRecordKey: 'codex|rollout-uuid-1|13', toolFacts: { exitCode: 1, stdout: 'failed' } })] });
    expect(replay).toMatchObject({ ok: true, inserted: 0, enriched: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    if (listed.ok) {
      expect(listed.observations).toHaveLength(1);
      expect(listed.observations[0]?.transcriptToolCallId).toBe('call_xyz');
      expect(listed.observations[0]?.transcriptRecordKey).toBe('codex|rollout-uuid-1|13');
    }
  });

  it('a user content mismatch for one logical key is a lineage conflict: first content kept, partial, checkpoint stopped', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'original words', source: 'live_hook' })] })).toMatchObject({ ok: true });
    const conflict = ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-1|t2|user', visibleText: 'fine' })],
      checkpoint: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', byteOffset: 500, lastOrdinal: 9, cliVersion: '0.150.1', rootSessionId: 'root-session-1', incompleteTail: false },
    });
    expect(conflict.ok).toBe(true);
    const conflicted = ingest({
      observations: [
        observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'DIFFERENT words', transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 120, recordOrdinal: 8 }),
        observation({ kind: 'user_turn', hostTurnId: 't3', logicalObservationKey: 'codex|rollout-uuid-1|t3|user', visibleText: 'after conflict' }),
      ],
      checkpoint: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', byteOffset: 900, lastOrdinal: 12, cliVersion: '0.150.1', rootSessionId: 'root-session-1', incompleteTail: false },
    });
    expect(conflicted.ok).toBe(false);
    expect(conflicted.reason).toBe('logical_key_content_conflict');
    expect(conflicted.checkpointCommitted).toBe(false);
    // PRI-1377: the result names the exact row to quarantine and where the
    // transcript is held — no database diffing by hand.
    expect(conflicted.conflict).toEqual({ logicalKey: 'codex|rollout-uuid-1|t1|user', existingRecordId: 1, ordinal: 8, recordByteStart: 120 });
    expect(conflicted.nextAction).toContain('transcript record 8 of rollout rollout-uuid-1');
    expect(conflicted.nextAction).toContain('--rollout rollout-uuid-1 --record 1');
    const listed = listGovernanceObservations({ workspaceDir });
    if (listed.ok) {
      const conflictedRow = listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t1|user');
      expect(conflictedRow?.completeness).toBe('partial');
      expect(conflictedRow?.visibleText).toBe('original words');
      expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t3|user')).toBeUndefined();
    }
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint.byteOffset : null).toBe(500);
  });

  // ── PRI-1377: several user messages inside ONE Codex turn ─────────────────
  // Codex Desktop keeps the turn id for every message the user sends while the
  // turn is still running, so `…|<turn>|user` cannot be the only user row of a
  // turn. Treating the second message as a lineage conflict held the checkpoint
  // forever and replayed the same window every worker cycle.
  const turnKey = { kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user' } as const;
  const checkpointAt = (byteOffset: number, lastOrdinal: number) => ({ hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', byteOffset, lastOrdinal, rootSessionId: 'root-session-1', incompleteTail: false });

  it('Codex: a follow-up sent while the turn is still running becomes an additional message of the turn — never a conflict', () => {
    const first = { ...turnKey, visibleText: 'start the migration', transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:00:00.000Z', nativeUserMessageTime: '2026-08-29T11:00:00.000Z' };
    expect(ingest({ observations: [observation(first)], checkpoint: checkpointAt(900, 8) })).toMatchObject({ ok: true, inserted: 1 });

    // The user sends a second message before the turn ends; the rollout
    // carries it on both transcript channels.
    const followUp = { ...turnKey, visibleText: 'and also update the docs', observedAt: '2026-08-29T11:03:00.000Z', nativeUserMessageTime: '2026-08-29T11:03:00.000Z' };
    const records = [
      observation({ ...followUp, transcriptRecordKey: 'codex|rollout-uuid-1|21', recordByteStart: 2000, recordOrdinal: 21 }),
      observation({ ...followUp, transcriptRecordKey: 'codex|rollout-uuid-1|22', recordByteStart: 2100, recordOrdinal: 22 }),
    ];
    const grown = ingest({ observations: records, checkpoint: checkpointAt(3000, 30) });
    expect(grown).toMatchObject({ ok: true, inserted: 1, duplicates: 1, checkpointCommitted: true });
    expect(grown.warnings).toEqual(['user_turn_additional_message:21']);

    // A replay of the same window (concurrent writer, or a checkpoint not yet
    // seen) adds nothing and reports nothing new.
    const replay = ingest({ observations: [observation(first), ...records], checkpoint: checkpointAt(3000, 30) });
    expect(replay).toMatchObject({ ok: true, inserted: 0, enriched: 0, duplicates: 3 });
    expect(replay.warnings).toEqual([]);

    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.visibleText, row.completeness])).toEqual([
      ['codex|rollout-uuid-1|t1|user', 'start the migration', 'complete'],
      ['codex|rollout-uuid-1|t1|user|21', 'and also update the docs', 'complete'],
    ]);
    const evidence = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 't1' });
    expect(evidence.ok && evidence.rows.map((row) => row.visibleText)).toEqual(['start the migration', 'and also update the docs']);
  });

  it("Codex: when only the turn's LATER message reached the live hook, the earlier transcript message is stored separately and the live row still converges", () => {
    // The hook missed the first message and saw the second one at 11:03.
    expect(ingest({ observations: [observation({ ...turnKey, visibleText: 'and also update the docs', source: 'live_hook', observedAt: '2026-08-29T11:03:00.400Z' })] })).toMatchObject({ ok: true, inserted: 1 });
    const earlier = observation({ ...turnKey, visibleText: 'start the migration', transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:00:00.000Z', nativeUserMessageTime: '2026-08-29T11:00:00.000Z' });
    expect(ingest({ observations: [earlier] })).toMatchObject({ ok: true, inserted: 1 });
    // The live row's own record arrives: same words, native framing.
    const own = observation({ ...turnKey, visibleText: 'and also update the docs\n', transcriptRecordKey: 'codex|rollout-uuid-1|22', recordByteStart: 2100, recordOrdinal: 22, observedAt: '2026-08-29T11:03:00.565Z', nativeUserMessageTime: '2026-08-29T11:03:00.565Z' });
    expect(ingest({ observations: [own] })).toMatchObject({ ok: true, enriched: 1 });

    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.visibleText, row.sourceOrder, row.completeness])).toEqual([
      ['codex|rollout-uuid-1|t1|user', 'and also update the docs', 2100, 'complete'],
      ['codex|rollout-uuid-1|t1|user|8', 'start the migration', 800, 'complete'],
    ]);
  });

  it('Codex: a live row seen within moments of a transcript record that says something else is ONE message with two bodies — still a lineage conflict', () => {
    expect(ingest({ observations: [observation({ ...turnKey, visibleText: 'the words the live hook saw', source: 'live_hook', observedAt: '2026-08-29T11:03:00.400Z' })] })).toMatchObject({ ok: true, inserted: 1 });
    const conflicted = ingest({ observations: [observation({ ...turnKey, visibleText: 'DIFFERENT words from the transcript', transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:03:00.565Z', nativeUserMessageTime: '2026-08-29T11:03:00.565Z' })] });
    expect(conflicted).toMatchObject({ ok: false, reason: 'logical_key_content_conflict' });
    expect(conflicted.conflict).toMatchObject({ existingRecordId: 1, ordinal: 8, recordByteStart: 800 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.completeness])).toEqual([['codex|rollout-uuid-1|t1|user', 'partial']]);
  });

  it('a quarantined row stays quarantined: a replay never completes it again nor re-stamps its source', () => {
    expect(ingest({ observations: [observation({ ...turnKey, visibleText: 'the words the live hook saw', source: 'live_hook', observedAt: '2026-08-29T11:03:00.400Z' })] })).toMatchObject({ ok: true, inserted: 1 });
    expect(ingest({ observations: [observation({ ...turnKey, visibleText: 'DIFFERENT words', transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:03:00.565Z', nativeUserMessageTime: '2026-08-29T11:03:00.565Z' })] })).toMatchObject({ ok: false });
    expect(quarantineGovernanceObservation({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', recordId: 1, reason: 'permanently invalid test row', operator: 'test', confirm: true })).toMatchObject({ ok: true, dryRun: false });
    // The audit decision is terminal: the message's own record arriving later
    // cannot make the row look complete or turn it into a transcript row.
    expect(ingest({ observations: [observation({ ...turnKey, visibleText: 'the words the live hook saw', transcriptRecordKey: 'codex|rollout-uuid-1|9', recordByteStart: 900, recordOrdinal: 9 })] })).toMatchObject({ ok: true, inserted: 0 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.retentionClass, row.completeness, row.source, row.visibleText])).toEqual([['quarantined', 'partial', 'live_hook', null]]);
  });

  it('Codex: the SAME transcript record replayed with other words is a changed record — a lineage conflict, not a second message', () => {
    const record = { ...turnKey, transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:00:00.000Z', nativeUserMessageTime: '2026-08-29T11:00:00.000Z' };
    expect(ingest({ observations: [observation({ ...record, visibleText: 'first committed content' })] })).toMatchObject({ ok: true, inserted: 1 });
    expect(ingest({ observations: [observation({ ...record, visibleText: 'divergent content for the same logical key' })] })).toMatchObject({ ok: false, reason: 'logical_key_content_conflict' });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.completeness])).toEqual([['codex|rollout-uuid-1|t1|user', 'partial']]);
  });

  it('Codex: two transcript records written within moments of each other but with different words describe ONE message — a lineage conflict', () => {
    const first = { ...turnKey, transcriptRecordKey: 'codex|rollout-uuid-1|8', recordByteStart: 800, recordOrdinal: 8, observedAt: '2026-08-29T11:00:00.393Z', nativeUserMessageTime: '2026-08-29T11:00:00.393Z' };
    expect(ingest({ observations: [observation({ ...first, visibleText: 'the message' })] })).toMatchObject({ ok: true, inserted: 1 });
    const otherChannel = observation({ ...first, visibleText: 'the message, differently', transcriptRecordKey: 'codex|rollout-uuid-1|9', recordByteStart: 900, recordOrdinal: 9, observedAt: '2026-08-29T11:00:00.432Z', nativeUserMessageTime: '2026-08-29T11:00:00.432Z' });
    expect(ingest({ observations: [otherChannel] })).toMatchObject({ ok: false, reason: 'logical_key_content_conflict' });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.completeness])).toEqual([['codex|rollout-uuid-1|t1|user', 'partial']]);
  });

  it('other hosts keep the lineage-conflict verdict when two transcript records claim one user-turn key', () => {
    const key = { kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'wb|session-1|t1|user', hostKind: 'workbuddy' as const };
    expect(ingest({ observations: [observation({ ...key, visibleText: 'first', transcriptRecordKey: 'wb|session-1|8', recordByteStart: 800, recordOrdinal: 8 })] })).toMatchObject({ ok: true, inserted: 1 });
    expect(ingest({ observations: [observation({ ...key, visibleText: 'second', transcriptRecordKey: 'wb|session-1|9', recordByteStart: 900, recordOrdinal: 9 })] })).toMatchObject({ ok: false, reason: 'logical_key_content_conflict' });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok && listed.observations.map((row) => [row.logicalKey, row.completeness])).toEqual([['wb|session-1|t1|user', 'partial']]);
  });
});

describe('bounded retention (SPEC §11)', () => {
  it('counts WorkBuddy conversations by user boundaries, not reasoning message ids', () => {
    const message = (i: number, user: boolean) => observation({
      hostKind:'workbuddy', rolloutIdentity:'wb', rootSessionId:'wb', hostTurnId:'r'+i,
      kind:user?'user_turn':'reasoning', logicalObservationKey:'wb|wb|r'+i,
      visibleText:user?'owner correction':undefined,
    });
    const first = message(0,true);
    expect(ingest({observations:[first,...Array.from({length:80},(_,i)=>message(i+1,false))]}).ok).toBe(true);
    const read = () => {
      const result = listGovernanceObservations({workspaceDir});
      if (!result.ok) throw new Error('read failed');
      return result.observations.find(row=>row.logicalKey===first.logicalObservationKey);
    };
    expect(read()?.retentionClass).toBe('operational');
    expect(ingest({observations:Array.from({length:32},(_,i)=>message(i+81,true))}).ok).toBe(true);
    expect(read()?.retentionClass).toBe('expired');
  });

  it('keeps only the latest 32 conversational turns per rollout — a multi-observation turn consumes one slot', () => {
    const observations: GovernanceObservationInput[] = [];
    for (let index = 0; index < 40; index += 1) {
      observations.push(observation({ kind: 'user_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|user`, visibleText: `user ${index}` }));
      observations.push(observation({ kind: 'assistant_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|msg-${index}`, assistantItemId: `msg-${index}`, visibleText: `assistant ${index}` }));
    }
    expect(ingest({ observations })).toMatchObject({ ok: true, inserted: 80 });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const live = listed.observations.filter((row) => row.retentionClass === 'operational');
    const turns = new Set(live.map((row) => row.hostTurnId));
    expect(turns.size).toBe(GOVERNANCE_RETENTION_MAX_TURNS);
    expect([...turns].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))).toEqual(
      Array.from({ length: GOVERNANCE_RETENTION_MAX_TURNS }, (_, i) => `t${i + 8}`),
    );
    // Expired rows keep identity but never the message text.
    const expired = listed.observations.filter((row) => row.retentionClass === 'expired');
    expect(expired.length).toBeGreaterThan(0);
    for (const row of expired) {
      expect(row.visibleText).toBeNull();
      expect(row.hostTurnId).toMatch(/^t\d+$/);
    }
  });

  it('unpromoted content older than 7 days expires even within the 32-turn window', () => {
    const old = new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'old words', observedAt: old })] })).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations[0]?.retentionClass).toBe('expired');
    expect(listed.observations[0]?.visibleText).toBeNull();
  });

  it('promoted evidence survives operational pruning', () => {
    const observations: GovernanceObservationInput[] = [];
    for (let index = 0; index < 40; index += 1) {
      observations.push(observation({ kind: 'user_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|user`, visibleText: `user ${index}`, observedAt: new Date(NOW.getTime() - (40 - index) * 60_000).toISOString() }));
    }
    expect(ingest({ observations })).toMatchObject({ ok: true });
    // The latest turn is inside the retained 32-turn window; promoting it
    // must shield it from later pruning.
    const promotion = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t39|user', painRef: 'pain-e2e-ref-1', now: NOW });
    expect(promotion.ok).toBe(true);
    // A later pruning pass (any subsequent ingest) must not expire it.
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't40', logicalObservationKey: 'codex|rollout-uuid-1|t40|user', visibleText: 'newest' })] })).toMatchObject({ ok: true });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const trigger = listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t39|user');
    expect(trigger?.retentionClass).toBe('promoted');
    expect(trigger?.visibleText).toBe('user 39');
    expect(trigger?.promotionRef).toBe('pain-e2e-ref-1');
    // Promoting an already-expired observation keeps it a tombstone: expired
    // bodies are gone by design (SPEC §11) and never resurrected.
    const expiredPromotion = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t0|user', painRef: 'pain-e2e-ref-2', now: NOW });
    expect(expiredPromotion.ok).toBe(true);
    const expiredRow = listGovernanceObservations({ workspaceDir });
    if (expiredRow.ok) {
      const t0 = expiredRow.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t0|user');
      expect(t0?.retentionClass).toBe('promoted');
      expect(t0?.visibleText).toBeNull();
    }
  });
});

describe('promotion substrate (SPEC §11/§18)', () => {
  const seedTurns = (count: number, options: { lastAssistant?: boolean } = {}) => {
    const observations: GovernanceObservationInput[] = [];
    for (let index = 0; index < count; index += 1) {
      observations.push(observation({ kind: 'user_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|user`, visibleText: `user ${index}` }));
      const includeAssistant = index < count - 1 || options.lastAssistant !== false;
      if (includeAssistant) {
        observations.push(observation({ kind: 'assistant_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|msg-${index}`, assistantItemId: `msg-${index}`, phase: 'final_answer', visibleText: `answer ${index}` }));
      }
    }
    return ingest({ observations });
  };

  it('promotes at most 12 preceding turns + trigger + existing next assistant turn', () => {
    expect(seedTurns(16)).toMatchObject({ ok: true });
    // Trigger on the turn-5 user observation: 5 preceding turns exist, and
    // turn 5's own completed assistant answer is the "next assistant turn".
    const result = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t5|user', painRef: 'pain-ref-1', now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.tailState).toBe('completed');
      // 5 preceding turns × 2 rows + trigger + turn-5 assistant = 12
      expect(result.promoted).toBe(12);
    }
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    // All 5 preceding turns (t0..t4) are inside the 12-turn window.
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t0|user')?.retentionClass).toBe('promoted');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t4|msg-4')?.retentionClass).toBe('promoted');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t5|msg-5')?.retentionClass).toBe('promoted');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t6|msg-6')?.retentionClass).toBe('operational');
  });

  it('caps the preceding window at 12 turns even when more exist', () => {
    expect(seedTurns(30)).toMatchObject({ ok: true });
    const result = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t29|user', painRef: 'pain-ref-window', now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.promoted).toBe(12 * 2 + 2);
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t29|user')?.retentionClass).toBe('promoted');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t17|user')?.retentionClass).toBe('promoted');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t16|user')?.retentionClass).toBe('operational');
  });

  it('records a durable pending tail when the next assistant turn does not exist yet', () => {
    // Turn 2's assistant answer was never written (turn cut off mid-flight).
    expect(seedTurns(3, { lastAssistant: false })).toMatchObject({ ok: true });
    const result = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t2|user', painRef: 'pain-ref-2', now: NOW });
    expect(result.ok && result.tailState).toBe('pending');
  });

  it('crash/restart completes the pending tail exactly once when the next assistant turn arrives', () => {
    expect(seedTurns(3, { lastAssistant: false })).toMatchObject({ ok: true });
    expect(promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t2|user', painRef: 'pain-ref-3', now: NOW }).ok && true).toBe(true);
    // Restart: a fresh store instance ingests the completed assistant turn
    // for the trigger's own turn (it did not exist at promotion time).
    const afterRestart = ingest({
      rollout: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', rootSessionId: 'root-session-1' },
      observations: [observation({ kind: 'assistant_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-1|t2|msg-2', assistantItemId: 'msg-2', phase: 'final_answer', visibleText: 'the awaited answer' })],
    });
    expect(afterRestart.ok).toBe(true);
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const tail = listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t2|msg-2');
    expect(tail?.retentionClass).toBe('promoted');
    expect(tail?.promotionRef).toBe('pain-ref-3');
    // Replaying the same delivery is exactly-once: the promoted set for this
    // pain reference never grows beyond trigger + window + tail.
    const replay = ingest({
      observations: [observation({ kind: 'assistant_turn', hostTurnId: 't3', logicalObservationKey: 'codex|rollout-uuid-1|t3|msg-3', assistantItemId: 'msg-3', phase: 'final_answer', visibleText: 'a later turn' })],
    });
    expect(replay.ok).toBe(true);
    const listedAgain = listGovernanceObservations({ workspaceDir });
    if (!listedAgain.ok) throw new Error('list failed');
    const promotedForPain = listedAgain.observations.filter((row) => row.promotionRef === 'pain-ref-3');
    expect(promotedForPain.map((row) => row.logicalKey).sort()).toEqual([
      'codex|rollout-uuid-1|t0|msg-0',
      'codex|rollout-uuid-1|t0|user',
      'codex|rollout-uuid-1|t1|msg-1',
      'codex|rollout-uuid-1|t1|user',
      'codex|rollout-uuid-1|t2|msg-2',
      'codex|rollout-uuid-1|t2|user',
    ]);
    expect(listedAgain.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t3|msg-3')?.retentionClass).toBe('operational');
  });

  it('a pending tail older than the stale horizon becomes an explicit diagnosable state', () => {
    expect(seedTurns(3, { lastAssistant: false })).toMatchObject({ ok: true });
    expect(promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t2|user', painRef: 'pain-ref-4', now: NOW }).ok && true).toBe(true);
    const muchLater = new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000);
    // Any later ingest ages the still-unresolved tail into the stale state.
    const laterIngest = ingest({ observations: [], now: muchLater });
    expect(laterIngest.ok).toBe(true);
    const staleCheck = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', triggerLogicalKey: 'codex|rollout-uuid-1|t2|user', painRef: 'pain-ref-4', now: muchLater });
    expect(staleCheck.ok).toBe(false);
    if (!staleCheck.ok) expect(staleCheck.reason).toBe('promotion_tail_stale');
  });
});

describe('compaction and rollback markers (G1 §6)', () => {
  it('a compaction marker tombstones prior unpromoted observations without keeping text', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'before compaction', observedAt: '2026-08-29T11:00:00.000Z' })] })).toMatchObject({ ok: true });
    const result = ingest({
      rollout: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', rootSessionId: 'root-session-1' },
      observations: [observation({ kind: 'user_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-1|t2|user', visibleText: 'after compaction', observedAt: '2026-08-29T11:02:00.000Z' })],
      compactionTimestamp: '2026-08-29T11:01:00.000Z',
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('compaction_marker_applied');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t1|user')?.retentionClass).toBe('rolled_back');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t1|user')?.visibleText).toBeNull();
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t2|user')?.retentionClass).toBe('operational');
  });

  it('a rollback marker tombstones the last N logical turns', () => {
    const observations: GovernanceObservationInput[] = [];
    for (let index = 0; index < 4; index += 1) {
      observations.push(observation({ kind: 'user_turn', hostTurnId: `t${index}`, logicalObservationKey: `codex|rollout-uuid-1|t${index}|user`, visibleText: `user ${index}` }));
    }
    expect(ingest({ observations })).toMatchObject({ ok: true });
    const result = ingest({
      rollout: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', rootSessionId: 'root-session-1' },
      observations: [],
      rollbackTurns: [2],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('rollback_marker_applied:2');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t0|user')?.retentionClass).toBe('operational');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t1|user')?.retentionClass).toBe('operational');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t2|user')?.retentionClass).toBe('rolled_back');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t3|user')?.retentionClass).toBe('rolled_back');
  });
});

describe('overlapping transcript reads', () => {
  it('does not reapply a rollback already covered by the durable checkpoint', () => {
    const rollout = { hostKind: 'codex' as const, rolloutIdentity: 'rollout-uuid-1', rootSessionId: 'root-session-1' };
    const obs = ['keep', 'undo', 'next'].map((turn, index) => observation({
      kind: 'user_turn', hostTurnId: turn, logicalObservationKey: 'local-' + turn,
      recordByteStart: 100 * index, visibleText: turn,
    }));
    const rollbackMarkers = [{ recordByteStart: 150, numTurns: 1 }];
    const checkpoint = { ...rollout, byteOffset: 180, lastOrdinal: 3, incompleteTail: false };
    expect(ingest({ rollout, observations: obs.slice(0, 2), checkpoint, rollbackMarkers }).ok).toBe(true);
    // The slower reader started from zero and includes both the old marker and a new turn.
    const overlap = ingest({ rollout, observations: obs, rollbackMarkers, checkpoint: { ...checkpoint, byteOffset: 250, lastOrdinal: 4 } });
    expect(overlap.ok).toBe(true);
    expect(overlap.warnings).not.toContain('rollback_marker_applied:1');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(Object.fromEntries(listed.observations.map(row => [row.hostTurnId, row.visibleText]))).toEqual({
      keep: 'keep', undo: null, next: 'next',
    });
  });
});

describe('checkpoint durability', () => {
  it('lists all codex checkpoints oldest-updated-first for worker catch-up (PRI-624)', () => {
    expect(ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user' })],
      checkpoint: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', byteOffset: 100, lastOrdinal: 1, cliVersion: '0.150.1', rootSessionId: 'root-session-1', incompleteTail: false },
    })).toMatchObject({ ok: true });
    expect(ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-2|t2|user', rolloutIdentity: 'rollout-uuid-2', rootSessionId: 'root-session-2' })],
      checkpoint: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-2', byteOffset: 200, lastOrdinal: 2, cliVersion: '0.150.1', rootSessionId: 'root-session-2', incompleteTail: true },
    })).toMatchObject({ ok: true });

    const listed = listGovernanceCheckpoints({ workspaceDir, hostKind: 'codex' });
    if (!listed.ok) throw new Error(listed.reason ?? 'list failed');
    expect(listed.checkpoints.length).toBe(2);
    expect(listed.checkpoints.map((c) => c.rolloutIdentity).sort()).toEqual(['rollout-uuid-1', 'rollout-uuid-2']);
    expect(listed.checkpoints.find((c) => c.rolloutIdentity === 'rollout-uuid-2')?.incompleteTail).toBe(true);
    // a fresh workspace has no checkpoints — not an error
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gov-store-empty-'));
    try {
      fs.mkdirSync(path.join(emptyDir, '.state'), { recursive: true });
      fs.writeFileSync(path.join(emptyDir, '.state', 'trajectory.db'), '');
      const empty = listGovernanceCheckpoints({ workspaceDir: emptyDir, hostKind: 'codex' });
      expect(empty.ok ? empty.checkpoints : empty).toEqual([]);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('commits the checkpoint only in the transaction with its observations and records degradations', () => {
    const result = ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user' })],
      checkpoint: { hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', byteOffset: 4242, lastOrdinal: 17, cliVersion: '0.150.1', rootSessionId: 'root-session-1', incompleteTail: false },
      degradations: [{ reason: 'transcript_record_malformed', ordinal: 18 }],
    });
    expect(result.checkpointCommitted).toBe(true);
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint : null).toMatchObject({
      byteOffset: 4242,
      lastOrdinal: 17,
      cliVersion: '0.150.1',
      incompleteTail: false,
      lastDegradationReason: 'transcript_record_malformed',
      lastDegradationOrdinal: 18,
    });
  });

  it('sanitizes persisted evidence with the shared sanitizer contract', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'my token is sk-abcdefghijklmnopqrstuvwxyz123456 keep it' })] })).toMatchObject({ ok: true });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations[0]?.visibleText).toContain('___REDACTED___');
    expect(listed.observations[0]?.visibleText).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
  });

  it('oversized tool facts stay bounded AND remain valid JSON (PR #1455 review P2)', () => {
    // The sanitizer bounds each string and each object's key count, so the
    // realistic way to exceed the column bound is DEPTH: 50-key objects
    // nested inside a 50-key object. The stored column must stay parseable.
    const wideFacts: Record<string, Record<string, string>> = {};
    for (let group = 0; group < 50; group += 1) {
      const section: Record<string, string> = {};
      for (let index = 0; index < 50; index += 1) {
        section[`field_${index}`] = `value-${index}-${'y'.repeat(180)}`;
      }
      wideFacts[`group_${group}`] = section;
    }
    expect(ingest({ observations: [observation({
      kind: 'tool_call',
      hostTurnId: 't1',
      logicalObservationKey: 'codex|rollout-uuid-1|exec-big',
      toolUseId: 'exec-big',
      toolFacts: { toolName: 'Bash', exitCode: 0, outputs: wideFacts },
    })] })).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const stored = listed.observations[0]?.sanitizedToolFactsJson;
    expect(stored).not.toBeNull();
    expect(stored.length).toBeLessThanOrEqual(8000);
    let parsed: unknown;
    expect(() => { parsed = JSON.parse(stored); }).not.toThrow();
    expect((parsed as { truncated?: boolean }).truncated).toBe(true);
    expect(typeof (parsed as { preview?: string }).preview).toBe('string');
  });
});

describe('transcript source order (PR #1455 review P1 regression)', () => {
  const R = 'rollout-uuid-1';
  const key = (turn: string, suffix: string) => `codex|${R}|${turn}|${suffix}`;

  it('live-first then history catch-up: retention follows transcript source order, not insertion id', () => {
    // Step 1 — the CURRENT turn (t50) is observed live BEFORE any transcript
    // data exists: it gets the LOWEST insertion id and no source order.
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'user'), visibleText: 'live current turn', source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 1 });

    // Step 2 — catch-up ingests OLDER history (t20..t49, byte orders 20k..49k)
    // and the current turn's replay, all INSERTED AFTER the live row.
    const history: GovernanceObservationInput[] = [];
    for (let turn = 20; turn <= 49; turn += 1) {
      history.push(observation({ kind: 'user_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'user'), visibleText: `history ${turn}`, recordByteStart: turn * 1000, recordOrdinal: turn }));
      history.push(observation({ kind: 'assistant_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'msg'), assistantItemId: `msg-${turn}`, phase: 'final_answer', visibleText: `answer ${turn}`, recordByteStart: turn * 1000 + 500, recordOrdinal: turn }));
    }
    history.push(observation({ kind: 'user_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'user'), visibleText: 'live current turn', recordByteStart: 50_000, recordOrdinal: 50 }));
    history.push(observation({ kind: 'assistant_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'msg'), assistantItemId: 'msg-50', phase: 'final_answer', visibleText: 'answer 50', recordByteStart: 50_500, recordOrdinal: 50 }));
    expect(ingest({ observations: history })).toMatchObject({ ok: true });

    // Step 3 — three NEWER turns arrive; the 32-turn bound must expire the
    // oldest turns BY SOURCE ORDER (t20, t21), never the live row (id=1).
    const newer: GovernanceObservationInput[] = [];
    for (const turn of [51, 52, 53]) {
      newer.push(observation({ kind: 'user_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'user'), visibleText: `newer ${turn}`, recordByteStart: turn * 1000, recordOrdinal: turn }));
      newer.push(observation({ kind: 'assistant_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'msg'), assistantItemId: `msg-${turn}`, phase: 'final_answer', visibleText: `answer ${turn}`, recordByteStart: turn * 1000 + 500, recordOrdinal: turn }));
    }
    expect(ingest({ observations: newer })).toMatchObject({ ok: true });

    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const t50user = listed.observations.find((row) => row.logicalKey === key('t50', 'user'));
    expect(t50user?.retentionClass).toBe('operational');
    expect(t50user?.visibleText).toBe('live current turn');
    expect(t50user?.sourceOrder).toBe(50_000);
    expect(t50user?.id).toBe(1); // the by-id trap: lowest insertion id, newest transcript position
    expect(listed.observations.find((row) => row.logicalKey === key('t20', 'user'))?.retentionClass).toBe('expired');
    expect(listed.observations.find((row) => row.logicalKey === key('t49', 'user'))?.retentionClass).toBe('operational');
  });

  it('rollback tombstones the newest turns BY SOURCE ORDER (live row id=1 is newest, not oldest)', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'user'), visibleText: 'live current', source: 'live_hook' })] })).toMatchObject({ ok: true });
    const catchUp: GovernanceObservationInput[] = [];
    for (const turn of [48, 49]) {
      catchUp.push(observation({ kind: 'user_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'user'), visibleText: `history ${turn}`, recordByteStart: turn * 1000, recordOrdinal: turn }));
      catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'msg'), assistantItemId: `msg-${turn}`, phase: 'final_answer', visibleText: `answer ${turn}`, recordByteStart: turn * 1000 + 500, recordOrdinal: turn }));
    }
    catchUp.push(observation({ kind: 'user_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'user'), visibleText: 'live current', recordByteStart: 50_000, recordOrdinal: 50 }));
    catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: 't50', logicalObservationKey: key('t50', 'msg'), assistantItemId: 'msg-50', phase: 'final_answer', visibleText: 'answer 50', recordByteStart: 50_500, recordOrdinal: 50 }));
    expect(ingest({ observations: catchUp })).toMatchObject({ ok: true });

    const result = ingest({
      rollout: { hostKind: 'codex', rolloutIdentity: R, rootSessionId: 'root-session-1' },
      observations: [],
      rollbackTurns: [2],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain('rollback_marker_applied:2');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    // Last 2 turns by SOURCE order = t50, t49 — the by-id ordering would have
    // hit t49 and t48 (the live row has the lowest id).
    expect(listed.observations.find((row) => row.logicalKey === key('t50', 'user'))?.retentionClass).toBe('rolled_back');
    expect(listed.observations.find((row) => row.logicalKey === key('t49', 'user'))?.retentionClass).toBe('rolled_back');
    expect(listed.observations.find((row) => row.logicalKey === key('t48', 'user'))?.retentionClass).toBe('operational');
  });

  it('promotion window and next-assistant resolution follow transcript source order', () => {
    // Live trigger first (id=1, no source order yet).
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'user'), visibleText: 'live trigger', source: 'live_hook' })] })).toMatchObject({ ok: true });
    // Catch-up: t1..t8 (orders 100..800), the trigger's replay (900), the
    // trigger's own assistant (950), and a LATER turn t10 (1000/1100).
    const catchUp: GovernanceObservationInput[] = [];
    for (let turn = 1; turn <= 8; turn += 1) {
      catchUp.push(observation({ kind: 'user_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'user'), visibleText: `history ${turn}`, recordByteStart: turn * 100, recordOrdinal: turn }));
      catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'msg'), assistantItemId: `msg-${turn}`, phase: 'final_answer', visibleText: `answer ${turn}`, recordByteStart: turn * 100 + 50, recordOrdinal: turn }));
    }
    catchUp.push(observation({ kind: 'user_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'user'), visibleText: 'live trigger', recordByteStart: 900, recordOrdinal: 9 }));
    catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'msg'), assistantItemId: 'msg-9', phase: 'final_answer', visibleText: 'answer 9', recordByteStart: 950, recordOrdinal: 9 }));
    catchUp.push(observation({ kind: 'user_turn', hostTurnId: 't10', logicalObservationKey: key('t10', 'user'), visibleText: 'later turn', recordByteStart: 1000, recordOrdinal: 10 }));
    catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: 't10', logicalObservationKey: key('t10', 'msg'), assistantItemId: 'msg-10', phase: 'final_answer', visibleText: 'answer 10', recordByteStart: 1100, recordOrdinal: 10 }));
    expect(ingest({ observations: catchUp })).toMatchObject({ ok: true });

    const result = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: R, triggerLogicalKey: key('t9', 'user'), painRef: 'pain-order-1', now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('promotion failed');
    // By-id ordering would place the live row (id=1) FIRST: an empty preceding
    // window. Source ordering promotes all 8 preceding turns (16 rows).
    expect(result.tailState).toBe('completed');
    expect(result.promoted).toBe(16 + 1 + 1);
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    // The next assistant is t9's OWN answer (source 950), never t10's (1100).
    expect(listed.observations.find((row) => row.logicalKey === key('t9', 'msg'))?.promotionRef).toBe('pain-order-1');
    expect(listed.observations.find((row) => row.logicalKey === key('t10', 'user'))?.retentionClass).toBe('operational');
    expect(listed.observations.find((row) => row.logicalKey === key('t10', 'msg'))?.retentionClass).toBe('operational');
  });

  it('a live trigger promoted BEFORE its transcript replay leaves a pending tail that completes with the correct next assistant', () => {
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'user'), visibleText: 'live trigger', source: 'live_hook' })] })).toMatchObject({ ok: true });
    // Promotion before replay: trigger has no source order — pending tail.
    const first = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: R, triggerLogicalKey: key('t9', 'user'), painRef: 'pain-order-2', now: NOW });
    expect(first.ok && first.tailState).toBe('pending');
    // Catch-up enriches the trigger (900) and delivers assistants; the tail
    // must resolve to t9's own answer (950), not a later turn's.
    const catchUp: GovernanceObservationInput[] = [];
    for (let turn = 1; turn <= 8; turn += 1) {
      catchUp.push(observation({ kind: 'user_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'user'), visibleText: `history ${turn}`, recordByteStart: turn * 100, recordOrdinal: turn }));
      catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: `t${turn}`, logicalObservationKey: key(`t${turn}`, 'msg'), assistantItemId: `msg-${turn}`, phase: 'final_answer', visibleText: `answer ${turn}`, recordByteStart: turn * 100 + 50, recordOrdinal: turn }));
    }
    catchUp.push(observation({ kind: 'user_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'user'), visibleText: 'live trigger', recordByteStart: 900, recordOrdinal: 9 }));
    catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: 't9', logicalObservationKey: key('t9', 'msg'), assistantItemId: 'msg-9', phase: 'final_answer', visibleText: 'answer 9', recordByteStart: 950, recordOrdinal: 9 }));
    catchUp.push(observation({ kind: 'assistant_turn', hostTurnId: 't10', logicalObservationKey: key('t10', 'msg'), assistantItemId: 'msg-10', phase: 'final_answer', visibleText: 'answer 10', recordByteStart: 1100, recordOrdinal: 10 }));
    expect(ingest({ observations: catchUp })).toMatchObject({ ok: true });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.find((row) => row.logicalKey === key('t9', 'msg'))?.promotionRef).toBe('pain-order-2');
    expect(listed.observations.find((row) => row.logicalKey === key('t10', 'msg'))?.retentionClass).toBe('operational');
    // Replay the same delivery: exactly-once (no additional promotions).
    const replay = promoteGovernanceEvidence({ workspaceDir, hostKind: 'codex', rolloutIdentity: R, triggerLogicalKey: key('t9', 'user'), painRef: 'pain-order-2', now: NOW });
    expect(replay.ok && replay.tailState).toBe('completed');
    const listedAgain = listGovernanceObservations({ workspaceDir });
    if (!listedAgain.ok) throw new Error('list failed');
    expect(listedAgain.observations.filter((row) => row.promotionRef === 'pain-order-2').length).toBe(2); // trigger + its own answer
  });
});

describe('schema v4 (PRI-1171): host widening + MAX-monotonic checkpoint', () => {
  it('bumps a legacy v3 version row to the current version (5) on open, idempotently, without rewriting stored rows', () => {
    expect(ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: 'keep me' })],
    })).toMatchObject({ ok: true, inserted: 1 });
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const db = new Database(dbPath);
    try {
      expect(db.prepare('SELECT version FROM governance_observation_schema_version').get()).toMatchObject({ version: 5 });
      // Simulate a store last opened by a pre-v4 build, then reopen via the store API.
      db.prepare('UPDATE governance_observation_schema_version SET version = 3').run();
    } finally {
      db.close();
    }
    expect(ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-1|t2|user', visibleText: 'second' })],
    })).toMatchObject({ ok: true });
    const db2 = new Database(dbPath);
    try {
      expect(db2.prepare('SELECT version FROM governance_observation_schema_version').get()).toMatchObject({ version: 5 });
    } finally {
      db2.close();
    }
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations).toHaveLength(2);
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|t1|user')?.visibleText).toBe('keep me');
  });

  it('accepts workbuddy host observations with checkpoints keyed per host kind', () => {
    const wb: GovernanceObservationInput = {
      hostKind: 'workbuddy',
      rolloutIdentity: 'wb-session-1',
      rootSessionId: 'wb-session-1',
      hostTurnId: 'r1',
      kind: 'user_turn',
      logicalObservationKey: 'wb|wb-session-1|r1|user',
      transcriptRecordKey: 'wb|wb-session-1|42',
      recordByteStart: 42,
      recordOrdinal: 1,
      visibleText: 'wb prompt',
      source: 'transcript',
      completeness: 'complete',
      observedAt: NOW.toISOString(),
    };
    expect(ingest({
      observations: [wb],
      checkpoint: { hostKind: 'workbuddy', rolloutIdentity: 'wb-session-1', byteOffset: 42, lastOrdinal: 1, rootSessionId: 'wb-session-1', incompleteTail: false },
    })).toMatchObject({ ok: true, inserted: 1 });
    const cp = readGovernanceCheckpoint({ workspaceDir, hostKind: 'workbuddy', rolloutIdentity: 'wb-session-1' });
    expect(cp && 'byteOffset' in cp ? cp.byteOffset : null).toBe(42);
    // host_kind is part of the checkpoint key: no cross-host leakage.
    expect(readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'wb-session-1' })).toBeNull();
  });

  it('checkpoint upsert is MAX-monotonic: a late lower commit cannot drag the water mark back', () => {
    const cp = (byteOffset: number, lastOrdinal: number) => ({ hostKind: 'codex' as const, rolloutIdentity: 'rollout-uuid-1', byteOffset, lastOrdinal, rootSessionId: 'root-session-1', incompleteTail: false });
    expect(ingest({ observations: [], checkpoint: cp(1000, 10) })).toMatchObject({ ok: true, checkpointCommitted: true });
    // Concurrent stale writer (Stop × worker catch-up race): lower offset arrives last.
    expect(ingest({ observations: [], checkpoint: cp(500, 3) })).toMatchObject({ ok: true });
    const held = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(held && 'byteOffset' in held ? held.byteOffset : null).toBe(1000);
    expect(held && 'byteOffset' in held ? held.lastOrdinal : null).toBe(10);
    // A higher offset still advances.
    expect(ingest({ observations: [], checkpoint: cp(2000, 20) })).toMatchObject({ ok: true });
    const advanced = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(advanced && 'byteOffset' in advanced ? advanced.byteOffset : null).toBe(2000);
    expect(advanced && 'byteOffset' in advanced ? advanced.lastOrdinal : null).toBe(20);
  });

  it('a stale writer cannot refresh companion fields either (review: health-page flicker guard)', () => {
    const base = { hostKind: 'codex' as const, rolloutIdentity: 'rollout-uuid-1', rootSessionId: 'root-session-1' };
    expect(ingest({ observations: [], checkpoint: { ...base, byteOffset: 1000, lastOrdinal: 10, incompleteTail: false } })).toMatchObject({ ok: true });
    // Stale writer at 500 claims an incomplete tail + degradation — must NOT stick.
    expect(ingest({ observations: [], checkpoint: { ...base, byteOffset: 500, lastOrdinal: 3, incompleteTail: true }, degradations: [{ reason: 'stale_reason' }] })).toMatchObject({ ok: true });
    const held = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(held && 'byteOffset' in held ? held : null).toMatchObject({ byteOffset: 1000, incompleteTail: false, lastDegradationReason: null });
    // A NON-regressing writer (>= water mark) does update companion state.
    expect(ingest({ observations: [], checkpoint: { ...base, byteOffset: 1000, lastOrdinal: 11, incompleteTail: true }, degradations: [{ reason: 'fresh_reason' }] })).toMatchObject({ ok: true });
    const refreshed = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1' });
    expect(refreshed && 'byteOffset' in refreshed ? refreshed : null).toMatchObject({ byteOffset: 1000, incompleteTail: true, lastDegradationReason: 'fresh_reason' });
  });
});

describe('PRI-1179: consent-tiered visible_text bound', () => {
  const long = `${'lorem ipsum dolor sit amet '.repeat(20)}end`;

  it('keeps the generic 200-char content cap when no policy bound is supplied', () => {
    const result = ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: long })] });
    expect(result).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok ? listed.observations[0]?.visibleText : null).toBe(`${long.slice(0, 200)}___TRUNCATED___`);
  });

  it('applies the full-tier bound on insert and converges on replay', () => {
    const input = observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: 'codex|rollout-uuid-1|t1|user', visibleText: long });
    expect(ingest({ observations: [input], maxVisibleTextChars: 20_000 })).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir });
    expect(listed.ok ? listed.observations[0]?.visibleText : null).toBe(long);
    // The same bound must govern the replay comparison, otherwise the row
    // would look like a user-content conflict on the next transcript pass.
    expect(ingest({ observations: [input], maxVisibleTextChars: 20_000 })).toMatchObject({ ok: true });
  });

  it('insert, conflict comparison and fill all share one bound (P1 regression)', () => {
    // A live row committed WITHOUT a body, then filled from the transcript.
    const liveKey = 'codex|rollout-uuid-1|t1|user';
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: liveKey, source: 'live_hook' })] }))
      .toMatchObject({ ok: true, inserted: 1 });
    // Over-cap on purpose: the fill path must cut at the SAME full-tier bound
    // an insert would use, not keep the value unbounded.
    const overCap = `${'lorem ipsum dolor sit amet '.repeat(1_000)}end`;
    expect(overCap.length).toBeGreaterThan(20_000);
    const filled = ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 't1', logicalObservationKey: liveKey, visibleText: overCap })],
      maxVisibleTextChars: 20_000,
    });
    expect(filled).toMatchObject({ ok: true });
    const listed = listGovernanceObservations({ workspaceDir });
    const filledText = listed.ok ? listed.observations.find((row) => row.hostTurnId === 't1')?.visibleText : null;
    expect(filledText).toBe(`${overCap.slice(0, 20_000)}___TRUNCATED___`);

    // An insert under the same policy produces the identical stored value.
    ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 't2', logicalObservationKey: 'codex|rollout-uuid-1|t2|user', visibleText: overCap })], maxVisibleTextChars: 20_000 });
    const rows = listGovernanceObservations({ workspaceDir });
    const insertedRow = rows.ok ? rows.observations.find((row) => row.hostTurnId === 't2') : undefined;
    expect(insertedRow?.visibleText).toBe(filledText);
  });
});

describe('PRI-1171 P2: reasoning kind (first producer = WorkBuddy decoder)', () => {  it('round-trips a reasoning observation with text, attribution and facts', () => {
    const input = observation({
      hostKind: 'workbuddy',
      rolloutIdentity: 'wb-session-1',
      rootSessionId: 'wb-session-1',
      hostTurnId: 'msg-container-1',
      kind: 'reasoning',
      logicalObservationKey: 'wb|wb-session-1|reasoning-record-1',
      assistantItemId: 'assistant-record-1',
      visibleText: 'synthetic reasoning body',
      completeness: 'complete',
    });
    expect(ingest({ observations: [input] })).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: 'wb-session-1' });
    expect(listed.ok && listed.observations).toHaveLength(1);
    expect(listed.ok ? listed.observations[0] : null).toMatchObject({
      kind: 'reasoning',
      hostTurnId: 'msg-container-1',
      assistantItemId: 'assistant-record-1',
      completeness: 'complete',
    });
  });

  it('round-trips an unattributed reasoning observation (partial + phase)', () => {
    const input = observation({
      hostKind: 'workbuddy',
      rolloutIdentity: 'wb-session-2',
      rootSessionId: 'wb-session-2',
      hostTurnId: 'msg-container-2',
      kind: 'reasoning',
      logicalObservationKey: 'wb|wb-session-2|reasoning-record-2',
      phase: 'unattributed',
      visibleText: 'synthetic orphan reasoning',
      completeness: 'partial',
    });
    expect(ingest({ observations: [input] })).toMatchObject({ ok: true, inserted: 1 });
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: 'wb-session-2' });
    expect(listed.ok && listed.observations).toHaveLength(1);
    expect(listed.ok ? listed.observations[0] : null).toMatchObject({ kind: 'reasoning', phase: 'unattributed', completeness: 'partial' });
  });
});

describe('listGovernanceUncheckpointedSessions (PRI-1171 ticket ⑦ live_only data plane)', () => {
  function seedSession(hostKind: 'codex' | 'workbuddy', identity: string, observedAt: string, withCheckpoint: boolean): void {
    const result = ingest({
      rollout: { hostKind, rolloutIdentity: identity, rootSessionId: identity },
      observations: [observation({
        hostKind,
        rolloutIdentity: identity,
        rootSessionId: identity,
        hostTurnId: `turn-${identity}`,
        kind: 'user_turn',
        logicalObservationKey: `${hostKind}|${identity}|live`,
        observedAt,
      })],
      ...(withCheckpoint ? { checkpoint: { hostKind, rolloutIdentity: identity, byteOffset: 100, lastOrdinal: 1, rootSessionId: identity, incompleteTail: false } } : {}),
    });
    if (!result.ok) throw new Error(`seed failed: ${result.reason}`);
  }

  it('lists sessions with observations but no checkpoint, newest-first, with counts', () => {
    seedSession('codex', 'live-1', '2026-11-11T20:00:00.000Z', false);
    seedSession('codex', 'live-2', '2026-11-11T22:00:00.000Z', false);
    seedSession('codex', 'checkpointed-1', '2026-11-11T23:00:00.000Z', true);
    seedSession('workbuddy', 'wb-live-1', '2026-11-11T21:00:00.000Z', false);
    const codex = listGovernanceUncheckpointedSessions({ workspaceDir, hostKind: 'codex' });
    expect(codex.ok && codex.sessions).toHaveLength(2);
    if (!codex.ok) return;
    expect(codex.sessions.map((s) => s.rolloutIdentity)).toEqual(['live-2', 'live-1']); // newest first
    expect(codex.sessions[0]).toMatchObject({ lastObservedAt: '2026-11-11T22:00:00.000Z', observationCount: 1 });
    expect(codex.truncated).toBe(false);
    // Host-kind isolation: the workbuddy live session never leaks into codex.
    const wb = listGovernanceUncheckpointedSessions({ workspaceDir, hostKind: 'workbuddy' });
    expect(wb.ok && wb.sessions).toHaveLength(1);
    expect(wb.ok ? wb.sessions[0]?.rolloutIdentity : null).toBe('wb-live-1');
  });

  it('bounds the result with limit and reports truncation', () => {
    for (let i = 0; i < 4; i += 1) {
      seedSession('codex', `live-${i}`, `2026-11-11T2${i}:00:00.000Z`, false);
    }
    const limited = listGovernanceUncheckpointedSessions({ workspaceDir, hostKind: 'codex', limit: 2 });
    expect(limited.ok && limited.sessions).toHaveLength(2);
    expect(limited.ok ? limited.truncated : null).toBe(true);
    // Newest first under the limit.
    expect(limited.ok ? limited.sessions[0]?.rolloutIdentity : null).toBe('live-3');
  });

  it('returns ok with zero sessions on an empty store', () => {
    const empty = listGovernanceUncheckpointedSessions({ workspaceDir, hostKind: 'codex' });
    expect(empty).toMatchObject({ ok: true, sessions: [], truncated: false });
  });
});

describe('PRI-1273 (devin BUG_0002) — listGovernanceConversationTextsForHostTurn', () => {
  it('a long turn whose final answer sits behind 70 tool/reasoning rows still surfaces it (LAST conversational rows, not an early window)', () => {
    const rows: GovernanceObservationInput[] = [
      observation({ hostTurnId: 'turn-long', kind: 'user_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-long|user', visibleText: 'user instruction for the long turn' }),
    ];
    for (let i = 0; i < 70; i += 1) {
      rows.push(observation({
        hostTurnId: 'turn-long', kind: i % 2 === 0 ? 'tool_call' : 'reasoning',
        logicalObservationKey: `codex|rollout-uuid-1|turn-long|noise-${i}`,
        visibleText: undefined, toolFacts: { i },
      }));
    }
    rows.push(observation({ hostTurnId: 'turn-long', kind: 'assistant_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-long|final', visibleText: 'THE FINAL ANSWER after the tool storm' }));
    const seeded = ingest({ observations: rows });
    expect(seeded.ok).toBe(true);

    const result = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-long' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The generic list would return the FIRST 64 rows by id — the user text
    // plus tool noise, cutting the final answer. The focused query filters
    // kind + readability in SQL and keeps the turn's LAST conversational
    // rows, in capture order.
    expect(result.rows.map((row) => row.kind)).toEqual(['user_turn', 'assistant_turn']);
    expect(result.rows[1]?.visibleText).toBe('THE FINAL ANSWER after the tool storm');

    // The generic early-window behavior this replaces (regression context):
    const generic = listGovernanceObservations({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-long', limit: 64 });
    if (generic.ok) {
      const genericTexts = generic.observations.filter((row) => typeof row.visibleText === 'string' && row.visibleText.trim() !== '');
      expect(genericTexts.some((row) => row.visibleText === 'THE FINAL ANSWER after the tool storm')).toBe(false);
    }
  });

  it('expired rows, empty text, other sessions/turns and other hosts never qualify', () => {
    const seeded = ingest({
      observations: [
        observation({ hostTurnId: 'turn-x', kind: 'user_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-x|user', visibleText: 'x body' }),
        observation({ hostTurnId: 'turn-x', kind: 'user_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-x|empty', visibleText: '   ' }),
        observation({ hostTurnId: 'turn-other', kind: 'user_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-other|user', visibleText: 'other turn' }),
        observation({ hostKind: 'workbuddy' as never, hostTurnId: 'turn-x', kind: 'user_turn', logicalObservationKey: 'workbuddy|rollout-uuid-1|turn-x|user', visibleText: 'same key other host' }),
        // Stale observedAt expires at ingest (retention age bound).
        observation({ hostTurnId: 'turn-x', kind: 'assistant_turn', logicalObservationKey: 'codex|rollout-uuid-1|turn-x|stale', visibleText: 'stale', observedAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString() }),
      ],
    });
    expect(seeded.ok).toBe(true);
    const result = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-x' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows.map((row) => row.logicalKey)).toEqual(['codex|rollout-uuid-1|turn-x|user']);
  });

  it('respects the limit with the turn\'s LAST rows and reverses to capture order', () => {
    const rows: GovernanceObservationInput[] = [];
    for (let i = 0; i < 5; i += 1) {
      rows.push(observation({ hostTurnId: 'turn-five', kind: 'assistant_turn', logicalObservationKey: `codex|rollout-uuid-1|turn-five|a${i}`, visibleText: `assistant snippet ${i}` }));
    }
    expect(ingest({ observations: rows }).ok).toBe(true);
    const result = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-five', limit: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows.map((row) => row.visibleText)).toEqual(['assistant snippet 2', 'assistant snippet 3', 'assistant snippet 4']);
  });

  it('a live/transcript body conflict flags the row partial — and a partial row never enters the target-turn evidence read', () => {
    // The live hook wrote the complete user_turn for the turn…
    expect(ingest({ observations: [observation({ kind: 'user_turn', hostTurnId: 'turn-conflict', logicalObservationKey: 'codex|rollout-uuid-1|turn-conflict|user', visibleText: 'the words the live hook saw', source: 'live_hook' })] })).toMatchObject({ ok: true, inserted: 1 });
    // …then the catch-up transcript replays the SAME logical record with a
    // conflicting body: the store keeps the first committed content, marks
    // the row partial and aborts the batch at the conflict.
    const conflicted = ingest({
      observations: [observation({ kind: 'user_turn', hostTurnId: 'turn-conflict', logicalObservationKey: 'codex|rollout-uuid-1|turn-conflict|user', visibleText: 'DIFFERENT words from the transcript', transcriptRecordKey: 'codex|rollout-uuid-1|8' })],
    });
    expect(conflicted.ok).toBe(false);
    expect(conflicted.reason).toBe('logical_key_content_conflict');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.find((row) => row.logicalKey === 'codex|rollout-uuid-1|turn-conflict|user')?.completeness).toBe('partial');

    // The conflicted row is not formally complete — the turn contributes NO
    // evidence row at all until a complete record exists (the Diagnostician
    // never consumes a body two sources disagree on).
    const partialOnly = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-conflict' });
    expect(partialOnly).toEqual({ ok: true, rows: [] });

    // A normal complete record of the same turn still qualifies.
    expect(ingest({ observations: [observation({ kind: 'assistant_turn', hostTurnId: 'turn-conflict', logicalObservationKey: 'codex|rollout-uuid-1|turn-conflict|assistant', visibleText: 'the complete assistant answer' })] })).toMatchObject({ ok: true });
    const after = listGovernanceConversationTextsForHostTurn({ workspaceDir, hostKind: 'codex', rolloutIdentity: 'rollout-uuid-1', hostTurnId: 'turn-conflict' });
    expect(after.ok && after.rows.map((row) => row.logicalKey)).toEqual(['codex|rollout-uuid-1|turn-conflict|assistant']);
  });
});
