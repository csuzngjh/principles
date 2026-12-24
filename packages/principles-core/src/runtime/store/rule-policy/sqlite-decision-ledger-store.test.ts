import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../sqlite-connection.js';
import { SqliteModeDeclarationStore } from '../mode-declaration/sqlite-mode-declaration-store.js';
import {
  DECISION_FACTS_MAX_BYTES,
  DECISION_TRACE_MAX_BYTES,
  DecisionLedgerStoreError,
  SqliteDecisionLedgerStore,
  type AddLabelInput,
  type RecordDecisionInput,
  type TurnEndPushbackReservationInput,
} from './sqlite-decision-ledger-store.js';

const NOW = new Date('2026-12-05T10:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET = 'sk-abcdefghijklmnopqrstuvwx';
const EMPTY_TRACE = { conditions: [], unknownFacts: [], notes: [] };

describe('SqliteDecisionLedgerStore', () => {
  let workspaceDir = '';
  let projectDir = '';
  let connection: SqliteConnection;
  let store: SqliteDecisionLedgerStore;
  let nextToolCall = 1;

  beforeEach(() => {
    nextToolCall = 1;
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-decision-ledger-'));
    projectDir = path.join(workspaceDir, 'project');
    connection = new SqliteConnection(workspaceDir);
    connection.getDb();
    store = new SqliteDecisionLedgerStore(connection);
  });

  afterEach(() => {
    connection?.close();
    if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  function decisionInput(overrides: Partial<RecordDecisionInput> = {}): RecordDecisionInput {
    return {
      ruleId: 'policy_rule1',
      ruleLineageId: 'artifact-first',
      artifactId: 'artifact-1',
      activationId: 'activation-1',
      mode: 'live',
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: 'session-1',
      toolCallId: `call-${nextToolCall++}`,
      exprResult: 'true',
      conclusion: 'remind',
      missing: { acts: ['investigate'], customChecks: ['check-a'] },
      trace: EMPTY_TRACE,
      facts: { 'action.tool': 'Write', 'session.hasWrites': true },
      advisoryDelivered: true,
      ...overrides,
    };
  }

  function ownerLabel(overrides: Partial<AddLabelInput> = {}): AddLabelInput {
    return {
      ruleLineageId: 'artifact-first',
      targetKind: 'session',
      targetId: 'session-1',
      label: 'missed',
      actorKind: 'owner',
      ownerId: 'owner-1',
      ...overrides,
    };
  }

  function selectOne(sql: string): Record<string, unknown> {
    const row: unknown = connection.getDb().prepare(sql).get();
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error(`no row for: ${sql}`);
    return Object.fromEntries(Object.entries(row));
  }

  function countRows(table: string): number {
    const { n } = selectOne(`SELECT COUNT(*) AS n FROM ${table}`);
    return typeof n === 'number' ? n : -1;
  }

  function storeError(run: () => unknown): DecisionLedgerStoreError {
    try {
      run();
    } catch (error) {
      if (error instanceof DecisionLedgerStoreError) return error;
      throw error;
    }
    throw new Error('Expected a DecisionLedgerStoreError.');
  }

  function allowTamper(): void {
    connection.getDb().exec('DROP TRIGGER policy_decisions_no_update; DROP TRIGGER policy_labels_no_update;');
  }

  describe('decisions', () => {
    it('round-trips a decision and keeps the row validated on read', () => {
      const written = store.recordDecision(decisionInput(), NOW);
      expect(written).toMatchObject({
        ruleId: 'policy_rule1', ruleLineageId: 'artifact-first', artifactId: 'artifact-1', activationId: 'activation-1',
        mode: 'live', hostKind: 'codex', hostSessionId: 'session-1', decidedAt: NOW.toISOString(),
        exprResult: 'true', conclusion: 'remind', advisoryDelivered: true,
        missing: { acts: ['investigate'], customChecks: ['check-a'] },
        facts: { 'action.tool': 'Write', 'session.hasWrites': true },
        trace: { conditions: [], unknownFacts: [], notes: [], truncated: false },
      });
      expect(written.decisionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(store.getDecision(written.decisionId)).toEqual(written);
      expect(store.getDecision('no-such-id')).toBeNull();
    });

    it('records an unknown verdict with unknown expression result', () => {
      const record = store.recordDecision(decisionInput({ exprResult: 'unknown', conclusion: 'unknown', advisoryDelivered: false }), NOW);
      expect(record.conclusion).toBe('unknown');
      expect(record.advisoryDelivered).toBe(false);
    });

    it('lists decisions per rule lineage and per session, newest first, honoring since and limit', () => {
      const t = (offset: number) => new Date(NOW.getTime() + offset * 1000);
      store.recordDecision(decisionInput(), t(0));
      store.recordDecision(decisionInput({ conclusion: 'block' }), t(10));
      store.recordDecision(decisionInput({ ruleLineageId: 'other', hostSessionId: 'session-2' }), t(20));
      expect(store.listDecisionsForRule('artifact-first', t(0), 10).map((d) => d.conclusion)).toEqual(['block', 'remind']);
      expect(store.listDecisionsForRule('artifact-first', t(5), 10).map((d) => d.conclusion)).toEqual(['block']);
      expect(store.listDecisionsForRule('artifact-first', t(0), 1)).toHaveLength(1);
      expect(store.listDecisionsForSession(projectDir, 'session-2', 10).map((d) => d.ruleLineageId)).toEqual(['other']);
      expect(storeError(() => store.listDecisionsForRule('artifact-first', t(0), 0)).code).toBe('invalid_input');
    });

    it('records a scope-drift verdict whose trigger was false (exprResult false with remind)', () => {
      const record = store.recordDecision(decisionInput({ exprResult: 'false', conclusion: 'remind' }), NOW);
      expect(record.exprResult).toBe('false');
      expect(store.getDecision(record.decisionId)?.conclusion).toBe('remind');
    });

    it('rejects invalid input with field-level issues and writes nothing', () => {
      const bad = [
        decisionInput({ conclusion: 'satisfied', exprResult: 'false' }),
        decisionInput({ exprResult: 'maybe' as never }),
        decisionInput({ conclusion: 'block', exprResult: 'unknown' }),
        decisionInput({ conclusion: 'unknown', exprResult: 'true' }),
        decisionInput({ mode: 'other' as never }),
        decisionInput({ ruleId: ' ' }),
        decisionInput({ facts: { 'not.a.fact': 1 } }),
        decisionInput({ missing: { acts: [1 as never], customChecks: [] } }),
        decisionInput({ trace: { conditions: 'x' } as never }),
      ];
      for (const input of bad) {
        const error = storeError(() => store.recordDecision(input, NOW));
        expect(error.code).toBe('invalid_input');
        expect(error.issues.length).toBeGreaterThan(0);
        expect(error.nextAction.length).toBeGreaterThan(0);
      }
      expect(countRows('policy_decisions')).toBe(0);
    });

    it('refuses placeholder, padded and empty session ids', () => {
      for (const sessionId of ['', ' ', 'unknown', 'openclaw:session-unavailable', ' padded ']) {
        expect(storeError(() => store.recordDecision(decisionInput({ hostSessionId: sessionId }), NOW)).code).toBe('session_id_invalid');
        expect(storeError(() => store.bumpApplicable({ ruleId: 'r', mode: 'live', hostSessionId: sessionId }, NOW)).code).toBe('session_id_invalid');
        expect(storeError(() => store.listRemindersForSession({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: sessionId })).code).toBe('session_id_invalid');
      }
      expect(countRows('policy_decisions')).toBe(0);
    });
  });

  describe('append-only guarantees and CHECK constraints', () => {
    it('refuses UPDATE, INSERT OR REPLACE and young DELETE on decisions', () => {
      const record = store.recordDecision(decisionInput(), new Date());
      const db = connection.getDb();
      expect(() => db.exec("UPDATE policy_decisions SET conclusion = 'block'")).toThrow(/immutable/);
      expect(() => db.exec('DELETE FROM policy_decisions')).toThrow(/retention floor/);
      expect(() => db.prepare(`
        INSERT OR REPLACE INTO policy_decisions
        SELECT decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind, project_workspace_path,
               host_session_id, tool_call_id, decided_at, expr_result, 'block', missing_json, trace_json, facts_json, advisory_delivered
        FROM policy_decisions
      `).run()).toThrow(/immutable/);
      expect(store.getDecision(record.decisionId)?.conclusion).toBe('remind');
    });

    it('refuses UPDATE, DELETE and INSERT OR REPLACE on labels and label cases', () => {
      const label = store.addLabel(ownerLabel(), NOW);
      const labelCase = store.addLabelCase({ ruleLineageId: 'artifact-first', labelId: label.labelId, facts: { 'action.tool': 'Write' }, expect: 'trigger', description: 'd' }, NOW);
      const db = connection.getDb();
      expect(() => db.exec("UPDATE policy_labels SET label = 'unclear'")).toThrow(/immutable/);
      expect(() => db.exec('DELETE FROM policy_labels')).toThrow(/immutable/);
      expect(() => db.exec("UPDATE policy_label_cases SET expect = 'no_trigger'")).toThrow(/immutable/);
      expect(() => db.exec('DELETE FROM policy_label_cases')).toThrow(/immutable/);
      expect(() => db.prepare(`
        INSERT OR REPLACE INTO policy_labels
        SELECT label_id, rule_lineage_id, target_kind, target_id, 'unclear', note, actor_kind, owner_id, created_at FROM policy_labels
      `).run()).toThrow(/immutable/);
      // Replacing through the UNIQUE label_id with a new case id would delete the old case without firing DELETE triggers.
      expect(() => db.prepare(`
        INSERT OR REPLACE INTO policy_label_cases (case_id, rule_lineage_id, label_id, facts_json, expect, description, created_at)
        VALUES ('new-case', 'artifact-first', ?, '{}', 'no_trigger', 'x', ?)
      `).run(label.labelId, NOW.toISOString())).toThrow(/immutable/);
      expect(store.listLabelCases('artifact-first')).toEqual([labelCase]);
      expect(store.getLabel(label.labelId)).toEqual(label);
    });

    it('rejects values outside the enumerations even when written around the store', () => {
      const db = connection.getDb();
      const decision = (mode: string, conclusion: string, expr: string) => db.prepare(`
        INSERT INTO policy_decisions VALUES ('d-' || ?, 'r', 'l', 'a', 'x', ?, 'codex', 'p', 's', 'tc-' || ?, ?, ?, ?, '{}', '{}', '{}', 0)
      `).run(`${mode}-${conclusion}-${expr}`, mode, `${mode}-${conclusion}-${expr}`, NOW.toISOString(), expr, conclusion);
      expect(() => decision('bogus', 'remind', 'true')).toThrow(/CHECK/);
      expect(() => decision('live', 'bogus', 'true')).toThrow(/CHECK/);
      expect(() => decision('live', 'remind', 'maybe')).toThrow(/CHECK/);
      expect(() => decision('live', 'remind', 'true')).not.toThrow();
      const label = (actor: string, owner: string | null, kind = 'session') => db.prepare(`
        INSERT INTO policy_labels VALUES (?, 'l', ?, 't', 'missed', NULL, ?, ?, ?)
      `).run(`label-${actor}-${owner}-${kind}`, kind, actor, owner, NOW.toISOString());
      expect(() => label('robot', null)).toThrow(/CHECK/);
      expect(() => label('owner', null)).toThrow(/CHECK/);
      expect(() => label('offline_review', 'someone')).toThrow(/CHECK/);
      expect(() => label('owner', 'o', 'galaxy')).toThrow(/CHECK/);
      expect(() => db.prepare(`INSERT INTO policy_labels VALUES ('lb', 'l', 'session', 'target', 'bogus', NULL, 'owner', 'o', ?)`).run(NOW.toISOString())).toThrow(/CHECK/);
      expect(() => db.prepare(`INSERT INTO policy_label_cases VALUES ('c', 'l', 'lb2', '{}', 'maybe', 'd', ?)`).run(NOW.toISOString())).toThrow(/CHECK/);
      expect(() => db.prepare(`INSERT INTO policy_session_counters VALUES ('r', 'bogus', 's', 1, ?, ?)`).run(NOW.toISOString(), NOW.toISOString())).toThrow(/CHECK/);
      expect(() => db.prepare(`INSERT INTO policy_session_counters VALUES ('r', 'live', 's', 0, ?, ?)`).run(NOW.toISOString(), NOW.toISOString())).toThrow(/CHECK/);
    });
  });

  describe('session counters', () => {
    it('counts applicable judgments per rule, mode and session', () => {
      const bump = (overrides: Partial<{ ruleId: string; mode: 'live' | 'shadow'; hostSessionId: string }> = {}, at = NOW) =>
        store.bumpApplicable({ ruleId: 'r1', mode: 'live', hostSessionId: 's1', ...overrides }, at);
      expect(bump()).toBe(1);
      expect(bump({}, new Date(NOW.getTime() + 1000))).toBe(2);
      expect(bump({}, new Date(NOW.getTime() + 2000))).toBe(3);
      expect(bump({ mode: 'shadow' })).toBe(1);
      expect(bump({ hostSessionId: 's2' })).toBe(1);
      expect(bump({ ruleId: 'r2' })).toBe(1);
      const row = selectOne("SELECT * FROM policy_session_counters WHERE rule_id = 'r1' AND mode = 'live' AND host_session_id = 's1'");
      expect(row).toMatchObject({ applicable_count: 3, first_at: NOW.toISOString(), last_at: new Date(NOW.getTime() + 2000).toISOString() });
    });

    it('can only increase: decrease, key change, first_at change and replace are refused', () => {
      store.bumpApplicable({ ruleId: 'r1', mode: 'live', hostSessionId: 's1' }, NOW);
      store.bumpApplicable({ ruleId: 'r1', mode: 'live', hostSessionId: 's1' }, NOW);
      const db = connection.getDb();
      expect(() => db.exec('UPDATE policy_session_counters SET applicable_count = 1')).toThrow(/only increase/);
      expect(() => db.exec('UPDATE policy_session_counters SET applicable_count = 2')).toThrow(/only increase/);
      expect(() => db.exec("UPDATE policy_session_counters SET first_at = '2020-01-01T00:00:00.000Z', applicable_count = 9")).toThrow(/only increase/);
      expect(() => db.exec("UPDATE policy_session_counters SET host_session_id = 'other', applicable_count = 9")).toThrow(/only increase/);
      expect(() => db.prepare(`INSERT OR REPLACE INTO policy_session_counters VALUES ('r1', 'live', 's1', 1, ?, ?)`).run(NOW.toISOString(), NOW.toISOString())).toThrow(/only increase/);
      expect(() => db.exec('UPDATE policy_session_counters SET applicable_count = 5')).not.toThrow();
      expect(selectOne('SELECT applicable_count AS n FROM policy_session_counters').n).toBe(5);
    });

    it('counts applicable judgements by event time and counts decision sessions by distinct session', () => {
      const day = (n: number) => new Date(NOW.getTime() + n * DAY_MS);
      for (const [mode, offset] of [['live', 0], ['live', 0], ['live', 5], ['shadow', 5]] as const) {
        store.recordApplicable(decisionInput({ ruleId: 'r1', mode, hostSessionId: 'same', conclusion: 'observe', advisoryDelivered: false }), day(offset));
      }
      expect(store.countApplicableJudgements('r1', 'live', { since: day(0), until: day(3) })).toBe(2);
      expect(store.countApplicableJudgements('r1', 'live', { since: day(-1), until: day(10) })).toBe(3);
      expect(store.countApplicableJudgements('r1', 'live', { since: day(1), until: day(10) })).toBe(1);
      expect(store.countApplicableJudgements('r1', 'shadow', { since: day(-1), until: day(10) })).toBe(1);
      store.recordDecision(decisionInput({ ruleId: 'r1', conclusion: 'remind' }), day(0));
      store.recordDecision(decisionInput({ ruleId: 'r1', conclusion: 'block' }), day(1));
      store.recordDecision(decisionInput({ ruleId: 'r1', conclusion: 'satisfied' }), day(2));
      store.recordDecision(decisionInput({ ruleId: 'r1', conclusion: 'block', hostSessionId: 's2' }), day(5));
      expect(store.countDecisionSessions('r1', 'live', { since: day(-1), conclusions: ['remind', 'block'] })).toBe(2);
      expect(store.countDecisionSessions('r1', 'live', { since: day(-1), conclusions: ['satisfied'] })).toBe(1);
      expect(store.countDecisionSessions('r1', 'live', { since: day(3), conclusions: ['remind', 'block'] })).toBe(1);
      expect(storeError(() => store.countDecisionSessions('r1', 'live', { since: day(0), conclusions: [] })).code).toBe('invalid_input');
    });

    describe('pruning evidence', () => {
      let clock = 0;
      const relative = (offset: number) => new Date(clock + offset * DAY_MS);
      const ruleId = 'r-retention';
      const liveWindow = () => ({ since: relative(-14), until: relative(0) });
      const readLive = (ledger = store) => ledger.countApplicableJudgements(ruleId, 'live', liveWindow());
      const record = (offset: number, overrides: Partial<RecordDecisionInput> = {}) => store.recordApplicable(
        decisionInput({ ruleId, ...overrides }), relative(offset),
      );
      const hasAccounting = () => connection.getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'policy_decision_retention'").get() !== undefined;

      beforeEach(() => { clock = Date.now(); });

      it('keeps the recent denominator for the same session after real outside-window pruning and restart', () => {
        record(-18);
        record(-16);
        record(-1);
        expect(readLive()).toBe(1);
        expect(hasAccounting()).toBe(false);
        expect(store.purgeDecisionsOlderThan(relative(-16)).purged).toBe(1);
        expect(store.purgeDecisionsOlderThan(relative(-15)).purged).toBe(1);
        expect(store.purgeDecisionsOlderThan(relative(-15)).purged).toBe(0);
        expect(hasAccounting()).toBe(true);
        connection.close();
        connection = new SqliteConnection({ workspaceDir, readonly: true });
        store = new SqliteDecisionLedgerStore(connection);
        expect(readLive()).toBe(1);
        expect(store.countApplicableJudgements(ruleId, 'live', { since: relative(-18), until: relative(-18) })).toBeNull();
        expect(store.countApplicableJudgements(ruleId, 'live', { since: relative(-16), until: relative(-16) })).toBeNull();
        expect(store.countApplicableJudgements(ruleId, 'live', { since: relative(-25), until: relative(-19) })).toBe(0);
      });

      it('keeps an unknown pre-accounting loss unknown after deleting a different old judgment', () => {
        const old = record(-19);
        record(-18);
        record(-1);
        // Model a persisted database written by the original purge, without a retention witness.
        connection.getDb().prepare('DELETE FROM policy_decisions WHERE decision_id = ?').run(old.record.decisionId);
        expect(hasAccounting()).toBe(false);
        expect(readLive()).toBeNull();
        expect(store.purgeDecisionsOlderThan(relative(-15)).purged).toBe(1);
        expect(readLive()).toBeNull();
      });

      it('does not use standalone decisions to hide unpaired applicability after pruning', () => {
        record(-18);
        record(-1);
        store.bumpApplicable({ ruleId, mode: 'live', hostSessionId: 'session-1' }, relative(-3));
        store.recordDecision(decisionInput({ ruleId }), relative(-2));
        expect(store.purgeDecisionsOlderThan(relative(-15)).purged).toBe(1);
        expect(readLive()).toBeNull();
      });

      it('rejects real pruning on the inclusive boundary without affecting another rule or mode', () => {
        record(-14, { hostSessionId: 'pruned' });
        record(-1, { hostSessionId: 'other' });
        record(-18, { ruleId: 'r-other' });
        record(-1, { ruleId: 'r-other' });
        record(-18, { mode: 'shadow' });
        record(-1, { mode: 'shadow' });
        expect(store.purgeDecisionsOlderThan(relative(-13)).purged).toBe(3);
        expect(readLive()).toBeNull();
        expect(store.countApplicableJudgements(ruleId, 'shadow', liveWindow())).toBe(1);
        expect(store.countApplicableJudgements('r-other', 'live', liveWindow())).toBe(1);
        expect(store.countApplicableJudgements(ruleId, 'live', { since: relative(-13), until: relative(0) })).toBe(1);
      });

      it('rolls back both retention accounting and decisions when the real retention floor stops a purge', () => {
        record(-18);
        record(-1);
        expect(storeError(() => store.purgeDecisionsOlderThan(relative(0))).code).toBe('retention_floor');
        expect(countRows('policy_decisions')).toBe(2);
        expect(hasAccounting()).toBe(false);
        expect(readLive()).toBe(1);
        expect(store.purgeDecisionsOlderThan(relative(-15)).purged).toBe(1);
        expect(countRows('policy_decisions')).toBe(1);
        expect(readLive()).toBe(1);
      });

      it('does not mix snapshots when a real WAL purge commits before the count query', () => {
        record(-10);
        record(-1);
        const reader = new SqliteConnection({ workspaceDir, readonly: true });
        const db = reader.getDb();
        const prepare = db.prepare.bind(db);
        let concurrentDeletion: number | undefined;
        // Interleave the other real connection just as the final count is prepared.
        const seam = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
          if (sql.includes('AS n FROM policy_decisions WHERE rule_id') && concurrentDeletion === undefined) {
            concurrentDeletion = store.purgeDecisionsOlderThan(relative(-8)).purged;
          }
          return prepare(sql);
        });
        try {
          const readStore = new SqliteDecisionLedgerStore(reader);
          expect(readLive(readStore)).toBe(2);
          expect(concurrentDeletion).toBe(1);
          expect(readLive(readStore)).toBeNull();
        } finally {
          seam.mockRestore();
          reader.close();
        }
      });
    });

    it('returns null from countApplicableJudgements when retention pruning leaves the requested window incomplete', () => {
      const nowMs = Date.now();
      const tenDaysAgo = new Date(nowMs - 10 * DAY_MS);
      const oneDayAgo = new Date(nowMs - 1 * DAY_MS);
      const fourteenDaysAgo = new Date(nowMs - 14 * DAY_MS);
      store.recordApplicable(decisionInput({ ruleId: 'r-pruned', mode: 'live', hostSessionId: 'old-s', exprResult: 'false', conclusion: 'observe', advisoryDelivered: false }), tenDaysAgo);
      store.recordApplicable(decisionInput({ ruleId: 'r-pruned', mode: 'live', hostSessionId: 'new-s', exprResult: 'true', conclusion: 'remind', advisoryDelivered: true }), oneDayAgo);
      expect(store.countApplicableJudgements('r-pruned', 'live', { since: fourteenDaysAgo, until: new Date(nowMs) })).toBe(2);
      expect(store.purgeDecisionsOlderThan(new Date(nowMs - 8 * DAY_MS)).purged).toBe(1);
      // The 14-day window overlaps the pruned 10-day-old session counter -> unavailable (null).
      expect(store.countApplicableJudgements('r-pruned', 'live', { since: fourteenDaysAgo, until: new Date(nowMs) })).toBeNull();
      // A 7-day window that does not overlap the pruned counter remains intact.
      expect(store.countApplicableJudgements('r-pruned', 'live', { since: new Date(nowMs - 7 * DAY_MS), until: new Date(nowMs) })).toBe(1);
    });
  });

  describe('reminders', () => {
    it('lists only live remind decisions of the session, oldest first, grouped by rule', () => {
      const t = (offset: number) => new Date(NOW.getTime() + offset * 1000);
      store.recordDecision(decisionInput({ ruleId: 'r1' }), t(30));
      store.recordDecision(decisionInput({ ruleId: 'r1' }), t(10));
      store.recordDecision(decisionInput({ ruleId: 'r2' }), t(20));
      store.recordDecision(decisionInput({ ruleId: 'r1', conclusion: 'block' }), t(5));
      store.recordDecision(decisionInput({ ruleId: 'r1', mode: 'shadow' }), t(6));
      store.recordDecision(decisionInput({ ruleId: 'r1', mode: 'challenger' }), t(7));
      store.recordDecision(decisionInput({ ruleId: 'r1', hostSessionId: 'session-2' }), t(8));
      store.recordDecision(decisionInput({ ruleId: 'r1', projectWorkspacePath: path.join(workspaceDir, 'other') }), t(9));
      expect(store.listRemindersForSession({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1' })).toEqual({
        r1: [t(10).toISOString(), t(30).toISOString()],
        r2: [t(20).toISOString()],
      });
      expect(store.listRemindersForSession({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'never-seen' })).toEqual({});
    });

    it('makes replay of the same physical tool call idempotent', () => {
      const input = decisionInput({ toolCallId: 'physical-call-1' });
      const first = store.recordDecision(input, NOW);
      const replay = store.recordDecision({ ...input, conclusion: 'block' }, new Date(NOW.getTime() + 1000));
      expect(replay).toEqual(first);
      expect(countRows('policy_decisions')).toBe(1);
      expect(store.getDecision(first.decisionId)?.conclusion).toBe('remind');
    });

    it('counts only delivered reminders, deduplicates physical calls and isolates same session ids by host', () => {
      const t = (offset: number) => new Date(NOW.getTime() + offset * 1000);
      store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-delivered', advisoryDelivered: true }), t(1));
      store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-undelivered', advisoryDelivered: false }), t(2));
      store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-other-host', hostKind: 'openclaw', advisoryDelivered: true }), t(3));
      expect(store.listRemindersForSession({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1' })).toEqual({ r1: [t(1).toISOString()] });
      expect(store.listRemindersForSession({ hostKind: 'openclaw', projectWorkspacePath: projectDir, hostSessionId: 'session-1' })).toEqual({ r1: [t(3).toISOString()] });
    });

    it('marks only the matching live reminder delivered, once, without unlocking ordinary updates', () => {
      const first = store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-1', advisoryDelivered: false }), NOW);
      store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-2', advisoryDelivered: false }), NOW);
      store.recordDecision(decisionInput({ ruleId: 'r1', toolCallId: 'call-3', mode: 'shadow', advisoryDelivered: false }), NOW);
      expect(store.markAdvisoryDelivered({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', toolCallId: 'call-1', ruleIds: ['r1'] })).toEqual(['r1']);
      expect(store.getDecision(first.decisionId)?.advisoryDelivered).toBe(true);
      expect(store.markAdvisoryDelivered({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', toolCallId: 'call-1', ruleIds: ['r1'] })).toEqual([]);
      const db = connection.getDb();
      expect(db.prepare('SELECT COUNT(*) AS n FROM policy_decisions WHERE advisory_delivered = 1').get()).toMatchObject({ n: 1 });
      expect(() => db.exec("UPDATE policy_decisions SET conclusion = 'block'")).toThrow(/immutable/);
    });
  });

  describe('snapshot hygiene', () => {
    it('redacts secret-shaped strings in facts, trace and missing before storing', () => {
      const trace = {
        conditions: [{ leaf: 'cmp', facts: [{ fact: 'action.tool', value: `token ${SECRET}` }], detail: { kind: 'cmp' } }],
        unknownFacts: [], notes: [`saw ${SECRET}`],
      };
      const record = store.recordDecision(decisionInput({
        facts: { 'action.tool': `curl -H "x: ${SECRET}"`, 'action.targets': [`/${SECRET}/a`] },
        missing: { acts: [], customChecks: [`id-${SECRET}`] },
        trace: trace as never,
      }), NOW);
      const stored = JSON.stringify(connection.getDb().prepare('SELECT facts_json, trace_json, missing_json FROM policy_decisions').all());
      expect(stored).not.toContain(SECRET);
      expect(JSON.stringify(record)).not.toContain(SECRET);
    });

    it('refuses AWS keys, PEM blocks and Bearer tokens and writes nothing', () => {
      const secrets = [
        'AKIAABCDEFGHIJKLMNOP',
        '-----BEGIN RSA PRIVATE KEY-----',
        'Authorization: Bearer abcdefgh12345678',
      ];
      for (const secret of secrets) {
        const inFacts = storeError(() => store.recordDecision(decisionInput({ facts: { 'action.tool': secret } }), NOW));
        expect(inFacts.code).toBe('sanitization_invalid');
        expect(inFacts.message).toContain('facts.action.tool');
        expect(inFacts.message).not.toContain(secret);
        expect(storeError(() => store.recordDecision(decisionInput({ trace: { ...EMPTY_TRACE, notes: [secret] } }), NOW)).code).toBe('sanitization_invalid');
        expect(storeError(() => store.recordDecision(decisionInput({ missing: { acts: [], customChecks: [secret] } }), NOW)).code).toBe('sanitization_invalid');
        expect(storeError(() => store.addLabel(ownerLabel({ note: secret }), NOW)).code).toBe('sanitization_invalid');
      }
      expect(countRows('policy_decisions')).toBe(0);
      expect(countRows('policy_labels')).toBe(0);
    });

    it('shortens an oversized list fact to 10 items with a truncated marker and stays within 4096 bytes', () => {
      const targets = Array.from({ length: 400 }, (_, index) => `src/very/long/path/segment/number-${index}/file.ts`);
      const record = store.recordDecision(decisionInput({ facts: { 'action.targets': targets, 'action.tool': 'Write' } }), NOW);
      const row = selectOne('SELECT facts_json FROM policy_decisions');
      expect(Buffer.byteLength(String(row.facts_json), 'utf8')).toBeLessThanOrEqual(DECISION_FACTS_MAX_BYTES);
      expect(record.facts['action.targets']).toEqual({ items: targets.slice(0, 10), total: 400, truncated: true });
      expect(record.facts['action.tool']).toBe('Write');
    });

    it('replaces the largest facts with a bare marker when shortening lists is not enough', () => {
      const wide = Array.from({ length: 10 }, (_, index) => `${index}: ${'word '.repeat(100)}`);
      const record = store.recordDecision(decisionInput({
        facts: { 'action.targets': wide, 'action.tool': 'word '.repeat(600), 'session.hasWrites': true },
      }), NOW);
      const row = selectOne('SELECT facts_json FROM policy_decisions');
      expect(Buffer.byteLength(String(row.facts_json), 'utf8')).toBeLessThanOrEqual(DECISION_FACTS_MAX_BYTES);
      expect(record.facts['session.hasWrites']).toBe(true);
      expect(Object.values(record.facts).some((value) => JSON.stringify(value) === '{"truncated":true}')).toBe(true);
    });

    it('keeps a small snapshot untouched', () => {
      const record = store.recordDecision(decisionInput({ facts: { 'action.targets': ['a.ts', 'b.ts'] } }), NOW);
      expect(record.facts['action.targets']).toEqual(['a.ts', 'b.ts']);
    });

    it('shortens an oversized trace, marks it truncated and stays within 8192 bytes', () => {
      const leaf = (index: number) => ({ leaf: 'cmp', facts: [{ fact: 'action.tool', value: `${'word '.repeat(36)}${index}` }], detail: { kind: 'cmp', pad: 'pad '.repeat(75) } });
      const trace = { conditions: Array.from({ length: 80 }, (_, i) => leaf(i)), unknownFacts: [], notes: ['step_budget_exceeded'] };
      const record = store.recordDecision(decisionInput({ trace: trace as never }), NOW);
      const row = selectOne('SELECT trace_json FROM policy_decisions');
      expect(Buffer.byteLength(String(row.trace_json), 'utf8')).toBeLessThanOrEqual(DECISION_TRACE_MAX_BYTES);
      expect(record.trace.truncated).toBe(true);
      expect(record.trace.conditions.length).toBeGreaterThan(0);
      expect(record.trace.conditions.length).toBeLessThan(80);
      expect(record.trace.notes).toEqual(['step_budget_exceeded']);
    });
  });

  describe('read validation (rc-3)', () => {
    function tamper(sql: string, ...params: unknown[]): string {
      const record = store.recordDecision(decisionInput(), NOW);
      allowTamper();
      connection.getDb().prepare(sql).run(...params);
      return record.decisionId;
    }

    it('throws record_corrupt for malformed JSON columns', () => {
      const id = tamper('UPDATE policy_decisions SET facts_json = ?', '{not json');
      const error = storeError(() => store.getDecision(id));
      expect(error.code).toBe('record_corrupt');
      expect(error.nextAction).toMatch(/state\.db/);
    });

    it('throws record_corrupt when facts_json is not an object, holds a non-fact key, or exceeds 4096 bytes', () => {
      const id = tamper("UPDATE policy_decisions SET facts_json = '[1]'");
      expect(storeError(() => store.getDecision(id)).code).toBe('record_corrupt');
      connection.getDb().exec(`UPDATE policy_decisions SET facts_json = '{"bogus":1}'`);
      expect(storeError(() => store.getDecision(id)).message).toContain('not a catalog fact id');
      connection.getDb().prepare('UPDATE policy_decisions SET facts_json = ?').run(JSON.stringify({ 'action.tool': 'x'.repeat(5000) }));
      expect(storeError(() => store.getDecision(id)).message).toContain('4096');
    });

    it('throws record_corrupt when conclusion and expr_result disagree', () => {
      const id = tamper("UPDATE policy_decisions SET conclusion = 'unknown'");
      expect(storeError(() => store.getDecision(id)).message).toContain('unknown requires exprResult unknown');
      connection.getDb().exec("UPDATE policy_decisions SET conclusion = 'block', expr_result = 'unknown'");
      expect(storeError(() => store.getDecision(id)).message).toContain('requires exprResult true');
      connection.getDb().exec("UPDATE policy_decisions SET conclusion = 'satisfied', expr_result = 'false'");
      expect(storeError(() => store.getDecision(id)).code).toBe('record_corrupt');
    });

    it('throws record_corrupt for a bad timestamp, session id, trace and missing list', () => {
      const id = tamper("UPDATE policy_decisions SET decided_at = 'yesterday'");
      expect(storeError(() => store.getDecision(id)).message).toContain('decided_at');
      connection.getDb().exec("UPDATE policy_decisions SET decided_at = '2026-12-05T10:00:00.000Z', host_session_id = 'unknown'");
      expect(storeError(() => store.getDecision(id)).message).toContain('host_session_id');
      connection.getDb().exec("UPDATE policy_decisions SET host_session_id = 'session-1', trace_json = '{\"conditions\":1}'");
      expect(storeError(() => store.getDecision(id)).message).toContain('trace_json.conditions');
      connection.getDb().exec(`UPDATE policy_decisions SET trace_json = '{"conditions":[],"unknownFacts":[],"notes":[]}', missing_json = '{"acts":[1],"customChecks":[]}'`);
      expect(storeError(() => store.getDecision(id)).message).toContain('missing_json.acts');
    });

    it('fails every list read that meets a damaged row instead of skipping it', () => {
      store.recordDecision(decisionInput(), NOW);
      tamper("UPDATE policy_decisions SET facts_json = 'nope' WHERE rowid = 1");
      expect(storeError(() => store.listDecisionsForRule('artifact-first', new Date(0), 10)).code).toBe('record_corrupt');
      expect(storeError(() => store.listDecisionsForSession(projectDir, 'session-1', 10)).code).toBe('record_corrupt');
      connection.getDb().exec("UPDATE policy_decisions SET decided_at = 'bad'");
      expect(storeError(() => store.listRemindersForSession({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1' })).code).toBe('record_corrupt');
    });

    it('throws record_corrupt for a label with an inconsistent actor or note', () => {
      const label = store.addLabel(ownerLabel(), NOW);
      allowTamper();
      connection.getDb().exec('PRAGMA ignore_check_constraints = ON');
      connection.getDb().exec("UPDATE policy_labels SET owner_id = NULL");
      expect(storeError(() => store.getLabel(label.labelId)).message).toContain('owner label has no owner_id');
      connection.getDb().exec("UPDATE policy_labels SET owner_id = 'o', note = ''");
      expect(storeError(() => store.getLabel(label.labelId)).message).toContain('note');
    });
  });

  describe('retention purge', () => {
    it('deletes only decisions older than the cutoff and never touches labels, cases or counters', () => {
      const now = Date.now();
      const old = store.recordDecision(decisionInput({ ruleId: 'old' }), new Date(now - 100 * DAY_MS));
      const mid = store.recordDecision(decisionInput({ ruleId: 'mid' }), new Date(now - 30 * DAY_MS));
      const fresh = store.recordDecision(decisionInput({ ruleId: 'fresh' }), new Date(now));
      store.bumpApplicable({ ruleId: 'old', mode: 'live', hostSessionId: 'session-1' }, new Date(now - 100 * DAY_MS));
      const label = store.addLabel(ownerLabel({ targetKind: 'decision', targetId: old.decisionId, label: 'correct_block' }), new Date(now - 100 * DAY_MS));
      store.addLabelCase({ ruleLineageId: 'artifact-first', labelId: label.labelId, facts: old.facts, expect: 'trigger', description: 'from decision' }, new Date(now - 100 * DAY_MS));

      expect(store.purgeDecisionsOlderThan(new Date(now - 90 * DAY_MS))).toEqual({ purged: 1, retainedForActiveShadow: { activations: 0, decisions: 0 } });
      expect(store.getDecision(old.decisionId)).toBeNull();
      expect(store.getDecision(mid.decisionId)).not.toBeNull();
      expect(store.getDecision(fresh.decisionId)).not.toBeNull();
      expect(countRows('policy_labels')).toBe(1);
      expect(countRows('policy_label_cases')).toBe(1);
      expect(countRows('policy_session_counters')).toBe(1);
      expect(store.purgeDecisionsOlderThan(new Date(now - 90 * DAY_MS)).purged).toBe(0);
    });

    it('keeps the decisions of a still-active shadow activation and reports the exemption instead of skipping it silently', () => {
      const now = Date.now();
      const db = connection.getDb();
      const activatedAt = new Date(now - 120 * DAY_MS).toISOString();
      const insertActivation = db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at) VALUES (?, ?, 'artifact-1', 'code_tool_hook', ?, 'impl://rule', ?, ?)`);
      insertActivation.run('act-shadow-open', 'idem-shadow-open', 'code_tool_hook_shadow_activate', activatedAt, null);
      insertActivation.run('act-shadow-closed', 'idem-shadow-closed', 'code_tool_hook_shadow_activate', activatedAt, new Date(now - 110 * DAY_MS).toISOString());
      const shadow = (ruleId: string, activationId: string) => decisionInput({ ruleId, activationId, mode: 'shadow' });
      store.recordDecision(shadow('kept', 'act-shadow-open'), new Date(now - 100 * DAY_MS));
      store.recordDecision(shadow('kept', 'act-shadow-open'), new Date(now - 40 * DAY_MS));
      store.recordDecision(shadow('closed', 'act-shadow-closed'), new Date(now - 100 * DAY_MS));
      store.recordDecision(shadow('live', 'act-live'), new Date(now - 100 * DAY_MS));

      // Two expired rows are deleted (the closed shadow's and the live activation's). Both rows of
      // the open shadow stay, and the result counts the one of them that had already expired.
      expect(store.purgeDecisionsOlderThan(new Date(now - 90 * DAY_MS))).toEqual({ purged: 2, retainedForActiveShadow: { activations: 1, decisions: 1 } });
      expect(countRows('policy_decisions')).toBe(2);

      // Closing the shadow releases its rows back to the ordinary retention rule.
      db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = 'act-shadow-open'`).run(new Date(now - 50 * DAY_MS).toISOString());
      expect(store.purgeDecisionsOlderThan(new Date(now - 90 * DAY_MS))).toEqual({ purged: 1, retainedForActiveShadow: { activations: 0, decisions: 0 } });
      expect(countRows('policy_decisions')).toBe(1);
    });

    it('refuses a cutoff inside the 7-day floor and deletes nothing', () => {
      const now = Date.now();
      store.recordDecision(decisionInput(), new Date(now - 100 * DAY_MS));
      store.recordDecision(decisionInput(), new Date(now - 2 * DAY_MS));
      const error = storeError(() => store.purgeDecisionsOlderThan(new Date(now)));
      expect(error.code).toBe('retention_floor');
      expect(error.nextAction).toMatch(/7 days/);
      expect(countRows('policy_decisions')).toBe(2);
    });
  });

  describe('labels and label cases', () => {
    it('writes owner and offline-review labels and reads them back', () => {
      const owner = store.addLabel(ownerLabel({ note: 'should have asked first' }), NOW);
      const offline = store.addLabel(ownerLabel({ actorKind: 'offline_review', ownerId: undefined, label: 'unclear' }), new Date(NOW.getTime() + 1000));
      expect(owner).toMatchObject({ actorKind: 'owner', ownerId: 'owner-1', note: 'should have asked first', label: 'missed', targetKind: 'session' });
      expect(offline).toMatchObject({ actorKind: 'offline_review', ownerId: null, note: null });
      expect(store.listLabels('artifact-first', 10).map((l) => l.labelId)).toEqual([offline.labelId, owner.labelId]);
      expect(store.getLabel('missing')).toBeNull();
    });

    it('reads the complete label window newest first and excludes older labels', () => {
      const before = store.addLabel(ownerLabel({ targetId: 'before-window' }), new Date(NOW.getTime() - 2000));
      const first = store.addLabel(ownerLabel({ targetId: 'first-in-window' }), new Date(NOW.getTime() - 500));
      const second = store.addLabel(ownerLabel({ targetId: 'second-in-window' }), NOW);

      const rows = store.listLabelsForRuleInWindow('artifact-first', new Date(NOW.getTime() - 1000));
      expect(rows.map((label) => label.labelId)).toEqual([second.labelId, first.labelId]);
      expect(rows.some((label) => label.labelId === before.labelId)).toBe(false);
    });

    it('enforces owner identity, note length, enumerations and non-empty targets', () => {
      expect(storeError(() => store.addLabel(ownerLabel({ ownerId: undefined }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ ownerId: ' ' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ actorKind: 'offline_review' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ note: 'ab '.repeat(167) }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ note: '   ' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ label: 'nope' as never }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ targetKind: 'nope' as never }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ targetId: '' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabel(ownerLabel({ actorKind: 'agent' as never }), NOW)).code).toBe('invalid_input');
      expect(store.addLabel(ownerLabel({ note: 'ab '.repeat(166) + 'ab' }), NOW).note).toHaveLength(500);
      expect(countRows('policy_labels')).toBe(1);
    });

    it('accepts a decision label only for an existing decision of the same lineage', () => {
      const decision = store.recordDecision(decisionInput(), NOW);
      const ok = store.addLabel(ownerLabel({ targetKind: 'decision', targetId: decision.decisionId, label: 'false_positive' }), NOW);
      expect(ok.targetId).toBe(decision.decisionId);
      expect(storeError(() => store.addLabel(ownerLabel({ targetKind: 'decision', targetId: 'ghost' }), NOW)).message).toContain('does not exist');
      expect(storeError(() => store.addLabel(ownerLabel({ targetKind: 'decision', targetId: decision.decisionId, ruleLineageId: 'other' }), NOW)).message).toContain('different rule lineage');
    });

    it('stores one case per label, with redacted facts, in lineage order', () => {
      const first = store.addLabel(ownerLabel(), NOW);
      const second = store.addLabel(ownerLabel({ label: 'false_positive', targetKind: 'session', targetId: 'session-2' }), NOW);
      const caseInput = (labelId: string, overrides: Record<string, unknown> = {}) => ({
        ruleLineageId: 'artifact-first', labelId, facts: { 'action.tool': `Write ${SECRET}` }, expect: 'trigger' as const, description: 'should trigger', ...overrides,
      });
      const a = store.addLabelCase(caseInput(first.labelId), NOW);
      const b = store.addLabelCase(caseInput(second.labelId, { expect: 'no_trigger' }), new Date(NOW.getTime() + 1000));
      expect(JSON.stringify(a)).not.toContain(SECRET);
      expect(store.listLabelCases('artifact-first').map((c) => c.caseId)).toEqual([a.caseId, b.caseId]);
      expect(store.listLabelCases('other')).toEqual([]);
      expect(storeError(() => store.addLabelCase(caseInput(first.labelId), NOW)).code).toBe('duplicate_case');
    });

    it('rejects cases for unknown labels, other lineages, bad facts and oversized facts', () => {
      const label = store.addLabel(ownerLabel(), NOW);
      const base = { ruleLineageId: 'artifact-first', labelId: label.labelId, facts: { 'action.tool': 'Write' }, expect: 'trigger' as const, description: 'd' };
      expect(storeError(() => store.addLabelCase({ ...base, labelId: 'ghost' }, NOW)).message).toContain('does not exist');
      expect(storeError(() => store.addLabelCase({ ...base, ruleLineageId: 'other' }, NOW)).message).toContain('different rule lineage');
      expect(storeError(() => store.addLabelCase({ ...base, facts: { bogus: 1 } }, NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabelCase({ ...base, expect: 'maybe' as never }, NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabelCase({ ...base, description: '' }, NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.addLabelCase({ ...base, facts: { 'action.tool': 'word '.repeat(1000) } }, NOW)).message).toContain('4096');
      expect(storeError(() => store.addLabelCase({ ...base, facts: { 'action.tool': 'AKIAABCDEFGHIJKLMNOP' } }, NOW)).code).toBe('sanitization_invalid');
      expect(countRows('policy_label_cases')).toBe(0);
    });
  });

  describe('turn-end pushback reservations', () => {
    const KEY = 'pd-pushback:agent:main:session-1:run-1';
    const DAY = '2026-12-05T00:00:00.000Z';
    const MINUTE = 60 * 1000;

    function reservation(overrides: Partial<TurnEndPushbackReservationInput> = {}): TurnEndPushbackReservationInput {
      return {
        pushbackKey: KEY,
        hostKind: 'openclaw',
        projectWorkspacePath: projectDir,
        hostSessionId: 'session-1',
        dayStart: DAY,
        ruleId: 'policy_rule1',
        activationId: 'activation-1',
        cap: 5,
        ...overrides,
      };
    }

    function reserveKeys(count: number, now = NOW): void {
      for (let index = 1; index <= count; index += 1) {
        expect(store.reserveTurnEndPushback(reservation({ pushbackKey: `pd-pushback:run-${index}` }), now)).toEqual({ ok: true });
      }
    }

    function recordLegacySent(key: string | undefined, overrides: Partial<RecordDecisionInput> = {}, at = NOW, outcome = 'pushback_sent'): void {
      const input = decisionInput({ hostKind: 'openclaw', trace: { ...EMPTY_TRACE,
        notes: [...(key === undefined ? [] : [`pushback_key:${key}`]), outcome] }, ...overrides });
      store.recordApplicable({ ...input, toolCallId: `turn_end:${input.toolCallId}` }, at);
    }

    function turnJudgments(toolCallId = 'turn_end:run-1'): RecordDecisionInput[] {
      const sender = decisionInput({
        hostKind: 'openclaw', toolCallId, conclusion: 'observe', advisoryDelivered: false,
        trace: { ...EMPTY_TRACE, notes: ['evaluation_point:turn_end', 'pushback_key:' + KEY] },
      });
      return [sender, { ...sender, ruleId: 'observer', ruleLineageId: 'observer-lineage', artifactId: 'observer-art', activationId: 'observer-act' }];
    }

    it('retains both original evaluations through a silent reserved receipt, and later receipts only affect the sender projection', () => {
      const decisions = turnJudgments();
      const selected = { index: 0, reservation: reservation() };
      expect(store.recordTurnEndEvaluations({ decisions, pushbackKey: KEY, selected }, NOW)).toMatchObject({ kind: 'recorded', slot: 'reserved' });
      const original = connection.getDb().prepare('SELECT decision_id, rule_id, trace_json FROM policy_decisions ORDER BY rule_id').all();
      expect(original).toHaveLength(2);
      const later = new Date(NOW.getTime() + 2 * MINUTE);
      const reopened = new SqliteConnection(workspaceDir);
      try {
        const replay = new SqliteDecisionLedgerStore(reopened);
        expect(replay.recordTurnEndEvaluations({ decisions, pushbackKey: KEY, selected }, later)).toEqual({ kind: 'duplicate' });
        expect(replay.flagTurnEndPushbackUnverified(KEY, new Date(NOW.getTime() + MINUTE).toISOString(), later)).toBe(true);
        expect(replay.listDecisionsForRuleVersionInWindow('policy_rule1', 'live', NOW)[0]?.trace.notes).toContain('pushback_send_unverified');
        expect(replay.listDecisionsForRuleVersionInWindow('observer', 'live', NOW)[0]?.trace.notes).not.toContain('pushback_send_unverified');
        expect(replay.recordTurnEndPushbackOutcome(KEY, { status: 'settled', detail: 'pushback_settled:completed:ok' }, later)).toBe(true);
        expect(replay.listDecisionsForRuleVersionInWindow('policy_rule1', 'live', NOW)[0]?.trace.notes).toEqual(expect.arrayContaining(['pushback_sent', 'pushback_settled:completed:ok']));
        expect(replay.listDecisionsForRuleVersionInWindow('observer', 'live', NOW)[0]?.trace.notes).not.toContain('pushback_sent');
      } finally { reopened.close(); }
      expect(connection.getDb().prepare('SELECT decision_id, rule_id, trace_json FROM policy_decisions ORDER BY rule_id').all()).toEqual(original);
      expect(countRows('policy_pushback_sends')).toBe(1);
      expect(selectOne('SELECT SUM(applicable_count) AS n FROM policy_session_counters').n).toBe(2);
    });

    it('recognizes a legacy accepted receipt with only another rule verdict and refuses to fabricate its missing sender', () => {
      const decisions = turnJudgments();
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: true });
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'accepted' }, NOW)).toBe(true);
      const observer = decisions[1];
      if (observer === undefined) throw new Error('missing fixture');
      store.recordApplicable(observer, NOW);
      expect(store.recordTurnEndEvaluations({ decisions, pushbackKey: KEY, selected: { index: 0, reservation: reservation() } }, NOW))
        .toMatchObject({ kind: 'legacy_reservation', existing: { status: 'accepted' } });
      expect(countRows('policy_decisions')).toBe(1);
      expect(countRows('policy_pushback_sends')).toBe(1);
      expect(selectOne('SELECT SUM(applicable_count) AS n FROM policy_session_counters').n).toBe(1);
    });

    it('keeps the five same-day legacy sends against the cap on upgrade', () => {
      for (let i = 0; i < 5; i++) recordLegacySent(`pd-pushback:legacy-${i}`);
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
      expect(countRows('policy_pushback_sends')).toBe(0);
    });

    it('counts mixed legacy and durable sends once, not twice through their decision rows', () => {
      for (let i = 0; i < 3; i++) recordLegacySent(`pd-pushback:legacy-${i}`);
      const key = 'pd-pushback:matched';
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: key }), NOW)).toEqual({ ok: true });
      expect(store.recordTurnEndPushbackOutcome(key, { status: 'accepted' }, NOW)).toBe(true);
      recordLegacySent(key);
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:fifth' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:sixth' }), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
    });

    it('counts legacy sends only for the same host, project, session and UTC day', () => {
      for (let i = 0; i < 5; i++) {
        recordLegacySent(`pd-pushback:other-session-${i}`, { hostSessionId: 'other' });
        recordLegacySent(`pd-pushback:other-host-${i}`, { hostKind: 'codex' });
        recordLegacySent(`pd-pushback:other-project-${i}`, { projectWorkspacePath: path.join(workspaceDir, 'other') });
        recordLegacySent(`pd-pushback:past-${i}`, {}, new Date(Date.parse(DAY) - 1));
        recordLegacySent(`pd-pushback:future-${i}`, {}, new Date(Date.parse(DAY) + DAY_MS));
      }
      for (let i = 0; i < 4; i++) recordLegacySent(`pd-pushback:legacy-${i}`);
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:fifth' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:sixth' }), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
    });

    it('retains recorded send evidence when its slot failed, excluding refused and shadow verdicts', () => {
      for (let i = 0; i < 3; i++) recordLegacySent(`pd-pushback:legacy-${i}`);
      const key = 'pd-pushback:failed-linked';
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: key }), NOW)).toEqual({ ok: true });
      expect(store.recordTurnEndPushbackOutcome(key, { status: 'failed' }, NOW)).toBe(true);
      recordLegacySent(key);
      recordLegacySent('pd-pushback:refused', {}, NOW, 'pushback_failed:admission refused');
      recordLegacySent('pd-pushback:shadow', { mode: 'shadow', conclusion: 'observe', advisoryDelivered: false });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:fifth' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:sixth' }), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
    });

    it('does not drop known legacy sends with absent or malformed key markers', () => {
      for (let i = 0; i < 3; i++) recordLegacySent(`pd-pushback:legacy-${i}`);
      recordLegacySent(undefined);
      recordLegacySent('');
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
    });

    it('takes the slot of a turn once and refuses it again with the record that holds it', () => {
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: true });
      const reserved = { pushbackKey: KEY, status: 'reserved', detail: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
      expect(store.reserveTurnEndPushback(reservation(), new Date(NOW.getTime() + 1000))).toEqual({ ok: false, reason: 'already_reserved', existing: reserved });
      expect(store.getTurnEndPushbackSend(KEY)).toEqual(reserved);
      expect(countRows('policy_pushback_sends')).toBe(1);
    });

    it('counts the cap per session, workspace and day, and writes nothing for a refused turn', () => {
      reserveKeys(5);
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-6' }), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-6', hostSessionId: 'session-2' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-7', dayStart: '2026-12-06T00:00:00.000Z' }), NOW)).toEqual({ ok: true });
      expect(countRows('policy_pushback_sends')).toBe(7);
    });

    it('frees the slot of a failed send: it counts for nothing and the same turn may take it again', () => {
      reserveKeys(5);
      for (let index = 1; index <= 5; index += 1) {
        expect(store.recordTurnEndPushbackOutcome(`pd-pushback:run-${index}`, { status: 'failed', detail: `refused ${index}` }, NOW)).toBe(true);
      }
      expect(store.getTurnEndPushbackSend('pd-pushback:run-3')).toMatchObject({ status: 'failed', detail: 'refused 3' });
      // The day is free again, and a turn whose send failed may take a new slot.
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-6' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-3' }), NOW)).toEqual({ ok: true });
      expect(store.getTurnEndPushbackSend('pd-pushback:run-3')).toMatchObject({ status: 'reserved', detail: null });
    });

    it('keeps accepted, settled and unverified reservations against the cap', () => {
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-1' }), NOW);
      store.recordTurnEndPushbackOutcome('pd-pushback:run-1', { status: 'accepted' }, NOW);
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-2' }), NOW);
      store.recordTurnEndPushbackOutcome('pd-pushback:run-2', { status: 'settled', detail: 'pushback_settled:completed:ok' }, NOW);
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-3' }), NOW);
      store.flagTurnEndPushbackUnverified('pd-pushback:run-3', new Date(NOW.getTime() + MINUTE).toISOString(), new Date(NOW.getTime() + 2 * MINUTE));
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-4' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-5' }), NOW)).toEqual({ ok: true });
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:run-6' }), NOW)).toEqual({ ok: false, reason: 'cap_reached' });
      expect(store.getTurnEndPushbackSend('pd-pushback:run-1')).toMatchObject({ status: 'accepted', detail: null });
      expect(store.getTurnEndPushbackSend('pd-pushback:run-2')).toMatchObject({ status: 'settled', detail: 'pushback_settled:completed:ok' });
      expect(store.getTurnEndPushbackSend('pd-pushback:run-3')).toMatchObject({ status: 'pending_verification' });
    });

    it('flags only a reservation that is still reserved and older than the given instant', () => {
      const later = new Date(NOW.getTime() + 2 * MINUTE);
      const reservedBefore = new Date(NOW.getTime() + MINUTE).toISOString();
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:silent' }), NOW);
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:fresh' }), later);

      expect(store.flagTurnEndPushbackUnverified('pd-pushback:fresh', reservedBefore, later)).toBe(false);
      expect(store.flagTurnEndPushbackUnverified('pd-pushback:missing', reservedBefore, later)).toBe(false);
      expect(store.flagTurnEndPushbackUnverified('pd-pushback:silent', reservedBefore, later)).toBe(true);
      expect(store.flagTurnEndPushbackUnverified('pd-pushback:silent', reservedBefore, later)).toBe(false);
      expect(store.getTurnEndPushbackSend('pd-pushback:fresh')?.status).toBe('reserved');
      expect(store.getTurnEndPushbackSend('pd-pushback:silent')?.status).toBe('pending_verification');
      // A turn with an unverified pushback is still refused.
      expect(store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:silent' }), later)).toMatchObject({ ok: false, reason: 'already_reserved' });

      // The sender reporting late overwrites the flag with what it observed.
      expect(store.recordTurnEndPushbackOutcome('pd-pushback:silent', { status: 'accepted', detail: 'pushback_settled:timeout' }, later)).toBe(true);
      expect(store.getTurnEndPushbackSend('pd-pushback:silent')).toMatchObject({ status: 'accepted', detail: 'pushback_settled:timeout', updatedAt: later.toISOString() });
    });

    it('refuses malformed reservations and outcomes without writing anything', () => {
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ pushbackKey: '' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ pushbackKey: 'k'.repeat(301) }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ pushbackKey: 'a\u0000b' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ cap: 0 }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ cap: 1.5 }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ hostKind: 'nope' as never }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ dayStart: 'yesterday' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ ruleId: '' }), NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.reserveTurnEndPushback(reservation({ hostSessionId: '' }), NOW)).code).toBe('session_id_invalid');
      expect(storeError(() => store.recordTurnEndPushbackOutcome(KEY, { status: 'reserved' as never }, NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.recordTurnEndPushbackOutcome(KEY, { status: 'maybe' as never }, NOW)).code).toBe('invalid_input');
      expect(storeError(() => store.flagTurnEndPushbackUnverified(KEY, 'soon', NOW)).code).toBe('invalid_input');
      expect(countRows('policy_pushback_sends')).toBe(0);
    });

    it('reports an outcome for a turn that holds no reservation as not recorded', () => {
      expect(store.recordTurnEndPushbackOutcome('pd-pushback:nobody', { status: 'accepted' }, NOW)).toBe(false);
      expect(store.getTurnEndPushbackSend('pd-pushback:nobody')).toBeNull();
    });

    it('bounds the stored detail by code points, never through a surrogate pair', () => {
      store.reserveTurnEndPushback(reservation(), NOW);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'failed', detail: 'x'.repeat(500) }, NOW)).toBe(true);
      expect(store.getTurnEndPushbackSend(KEY)?.detail).toHaveLength(200);
      // 150 emoji are 150 code points: none is cut.
      const reason = '😀'.repeat(150);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'failed', detail: reason }, NOW)).toBe(true);
      expect(store.getTurnEndPushbackSend(KEY)?.detail).toBe(reason);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'failed', detail: '😀'.repeat(201) }, NOW)).toBe(true);
      expect(Array.from(store.getTurnEndPushbackSend(KEY)?.detail ?? '')).toHaveLength(200);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'accepted', detail: 'late_accepted' }, NOW)).toBe(false);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'settled', detail: 'late_settled' }, NOW)).toBe(false);
      expect(store.getTurnEndPushbackSend(KEY)).toMatchObject({ status: 'failed', detail: '😀'.repeat(200) });
    });

    it('purges reservations with the decisions of their day', () => {
      const now = Date.now();
      store.recordDecision(decisionInput(), new Date(now - 30 * DAY_MS));
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:old' }), new Date(now - 30 * DAY_MS));
      store.reserveTurnEndPushback(reservation({ pushbackKey: 'pd-pushback:recent' }), new Date(now - 2 * DAY_MS));
      expect(store.purgeDecisionsOlderThan(new Date(now - 8 * DAY_MS)).purged).toBe(1);
      expect(countRows('policy_decisions')).toBe(0);
      expect(countRows('policy_pushback_sends')).toBe(1);
      expect(store.getTurnEndPushbackSend('pd-pushback:old')).toBeNull();
      expect(store.getTurnEndPushbackSend('pd-pushback:recent')).not.toBeNull();
    });

    it('is created by the first turn that needs a slot in a workspace that predates it, and is not required to read one', () => {
      store.reserveTurnEndPushback(reservation(), NOW);
      connection.getDb().exec('DROP TABLE policy_pushback_sends');
      connection.close();

      // The turn-end hook starts on a read-only connection: the late table must not block it.
      const readOnly = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
      try {
        expect(readOnly.getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'policy_pushback_sends'").get()).toBeUndefined();
      } finally { readOnly.close(); }

      // Opening does not create it (initSchema runs for a new database only); reserving does.
      connection = new SqliteConnection(workspaceDir);
      store = new SqliteDecisionLedgerStore(connection);
      expect(connection.getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'policy_pushback_sends'").get()).toBeUndefined();
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: true });
      expect(countRows('policy_pushback_sends')).toBe(1);
    });

    it('purges decisions without throwing on a pre-existing workspace that lacks policy_pushback_sends', () => {
      store.recordDecision(decisionInput(), new Date('2026-01-01T00:00:00.000Z'));
      connection.getDb().exec('DROP TABLE policy_pushback_sends');
      connection.close();

      connection = new SqliteConnection(workspaceDir);
      store = new SqliteDecisionLedgerStore(connection);
      expect(connection.getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'policy_pushback_sends'").get()).toBeUndefined();
      const result = store.purgeDecisionsOlderThan(new Date('2026-06-01T00:00:00.000Z'));
      expect(result.purged).toBe(1);
    });

    it('does not overwrite a settled pushback reservation back to accepted or failed', () => {
      expect(store.reserveTurnEndPushback(reservation(), NOW)).toEqual({ ok: true });
      expect(store.recordTurnEndPushbackOutcome('pd-pushback:run-1', { status: 'settled', detail: 'wrong_key' }, NOW)).toBe(false);
      expect(store.getTurnEndPushbackSend('pd-pushback:run-1')).toBeNull();
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'settled', detail: 'pushback_settled:ok' }, NOW)).toBe(true);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'accepted', detail: 'late_accepted' }, NOW)).toBe(false);
      expect(store.recordTurnEndPushbackOutcome(KEY, { status: 'failed', detail: 'late_failed' }, NOW)).toBe(false);
      expect(store.getTurnEndPushbackSend(KEY)).toMatchObject({ status: 'settled', detail: 'pushback_settled:ok' });
    });
  });

  describe('schema baseline', () => {
    it.each(['policy_decisions', 'policy_label_cases', 'policy_labels', 'policy_session_counters'])(
      'refuses to repair an existing database that lacks the %s table',
      (table) => {
        const triggers = connection.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table);
        for (const trigger of triggers) {
          if (typeof trigger === 'object' && trigger !== null && 'name' in trigger && typeof trigger.name === 'string') {
            connection.getDb().exec(`DROP TRIGGER ${trigger.name}`);
          }
        }
        connection.getDb().exec(`DROP TABLE ${table}`);
        connection.close();
        connection = new SqliteConnection(workspaceDir);
        expect(() => connection.getDb()).toThrow(/schema baseline is incompatible/);
      },
    );

    it('keeps the ledger tables next to mode_declarations in one state.db', () => {
      const modes = new SqliteModeDeclarationStore(connection);
      modes.waive({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', waiver: { ruleId: 'policy_rule1', reason: 'This rule does not apply to this change at all.' }, now: NOW });
      store.recordDecision(decisionInput(), NOW);
      const names = connection.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mode_declarations','policy_decisions','policy_session_counters','policy_labels','policy_label_cases') ORDER BY name").all();
      expect(names).toHaveLength(5);
      expect(countRows('mode_declarations')).toBe(1);
      expect(countRows('policy_decisions')).toBe(1);
    });

    it('reopens an existing database without drift', () => {
      store.recordDecision(decisionInput(), NOW);
      connection.close();
      connection = new SqliteConnection(workspaceDir);
      store = new SqliteDecisionLedgerStore(connection);
      expect(store.listDecisionsForSession(projectDir, 'session-1', 5)).toHaveLength(1);
    });
  });
});
