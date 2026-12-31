import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  MAX_EVIDENCE_ROWS,
  MAX_FACT_ROWS,
  readAuditEvidence,
  readAuditEvidenceSnapshot,
} from '../src/idle-audit-evidence.js';
import { extractVerificationFacts } from '../src/verification-evidence-facts.js';
import type { IdleAuditSessionCandidate } from '../src/idle-turn-audit.js';

const baseCandidate: IdleAuditSessionCandidate = {
  hostKind: 'codex',
  sessionId: 's1',
  rolloutIdentity: 'r1',
  turnCount: 20,
  lastObservationId: 'gov:25',
  lastTurnCompletedAt: '2026-12-03T10:01:00.000Z',
  turnEndSource: 'hook_stop',
};

function governanceDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE governance_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_kind TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    kind TEXT NOT NULL,
    host_turn_id TEXT,
    visible_text TEXT,
    sanitized_tool_facts_json TEXT,
    observed_at TEXT NOT NULL,
    source_order INTEGER,
    source_ordinal INTEGER,
    retention_class TEXT NOT NULL DEFAULT 'operational'
  )`);
  return db;
}

function insertRow(db: Database.Database, row: {
  kind: string;
  text?: string | null;
  at: string;
  sourceOrder?: number | null;
  sourceOrdinal?: number | null;
  facts?: unknown;
  hostTurnId?: string | null;
}): void {
  db.prepare(
    `INSERT INTO governance_observations
      (host_kind, root_session_id, rollout_identity, kind, host_turn_id, visible_text, sanitized_tool_facts_json, observed_at, source_order, source_ordinal)
     VALUES ('codex', 's1', 'r1', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.kind,
    row.hostTurnId ?? null,
    row.text ?? null,
    row.facts === undefined ? null : JSON.stringify({ facts: row.facts }),
    row.at,
    row.sourceOrder ?? null,
    row.sourceOrdinal ?? null,
  );
}

function at(second: number): string {
  const base = Date.parse('2026-12-03T10:00:00.000Z');
  return new Date(base + second * 1000).toISOString();
}

describe('readAuditEvidenceSnapshot (§7.2)', () => {
  it('binds only a unique native WorkBuddy tool call to its actual hook generation, never a message id or duplicate', () => {
    const db=governanceDb();
    try {
      db.exec("ALTER TABLE governance_observations ADD COLUMN tool_use_id TEXT; CREATE TABLE tool_calls(host_kind TEXT,session_id TEXT,tool_use_id TEXT,turn_id TEXT)");
      const insert=db.prepare(`INSERT INTO governance_observations(host_kind,root_session_id,rollout_identity,kind,host_turn_id,visible_text,
        sanitized_tool_facts_json,observed_at,source_order,tool_use_id) VALUES ('workbuddy','s1',?,?,'message-not-generation',?,?,?, ?,?)`);
      insert.run('r1','user_turn','goal',null,at(0),1,null);
      insert.run('r1','tool_call',null,JSON.stringify({facts:{toolName:'Bash',params:{command:'npm test'},resultStatus:'success',exitCode:0}}),at(1),2,'native-call');
      insert.run('r1','assistant_turn','actual reply',null,at(2),3,null);
      db.prepare("INSERT INTO tool_calls VALUES ('workbuddy','s1','native-call','real-generation')").run();
      db.prepare("INSERT INTO tool_calls VALUES ('codex','s1','native-call','wrong-host')").run();
      db.prepare("INSERT INTO tool_calls VALUES ('workbuddy','s-other','native-call','wrong-session')").run();
      const wb={...baseCandidate,hostKind:'workbuddy' as const};
      let rows=readAuditEvidenceSnapshot(db,wb).displayRows;
      expect(rows.find(r=>r.kind==='tool_call')?.runId).toBe('real-generation');
      expect(rows.find(r=>r.kind==='assistant_turn')?.runId).toBeUndefined();
      insert.run('other-rollout','tool_call',null,'{}',at(3),4,'native-call');
      rows=readAuditEvidenceSnapshot(db,wb).displayRows;
      expect(rows.find(r=>r.kind==='tool_call')?.runId).toBeUndefined();
      db.prepare("DELETE FROM governance_observations WHERE rollout_identity='other-rollout'").run();
      db.prepare("INSERT INTO tool_calls VALUES ('workbuddy','s1','native-call','conflicting-generation')").run();
      rows=readAuditEvidenceSnapshot(db,wb).displayRows;
      expect(rows.find(r=>r.kind==='tool_call')?.runId).toBeUndefined();
    } finally {db.close();}
  });

  it('keeps the first Owner goal plus the newest tail in the display window while facts use the larger fact window', () => {
    const db = governanceDb();
    try {
      insertRow(db, { kind: 'user_turn', text: 'first owner goal', at: at(0), sourceOrder: 1 });
      // A passing test run sits far outside the 18-row display window.
      insertRow(db, {
        kind: 'tool_call', at: at(1), sourceOrder: 2,
        facts: { toolName: 'Bash', params: { command: 'npm test' }, resultStatus: 'success', exitCode: 0, output: '10 passed' },
      });
      for (let i = 3; i <= 19; i++) {
        insertRow(db, { kind: 'assistant_turn', text: `progress ${i}`, at: at(i), sourceOrder: i });
      }
      insertRow(db, {
        kind: 'tool_call', at: at(20), sourceOrder: 20,
        facts: { toolName: 'edit_file', params: { file_path: 'src/a.ts' }, resultStatus: 'success' },
      });
      for (let i = 21; i <= 25; i++) {
        insertRow(db, { kind: 'assistant_turn', text: `tail ${i}`, at: at(i), sourceOrder: i });
      }

      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      expect(snapshot.displayRows.length).toBeLessThanOrEqual(MAX_EVIDENCE_ROWS);
      expect(snapshot.factRows.length).toBe(25);
      expect(snapshot.displayRows[0]?.isFirstUserGoal).toBe(true);
      expect(snapshot.displayRows[0]?.text).toBe('first owner goal');
      expect(snapshot.displayRows.at(-1)?.text).toBe('tail 25');
      expect(snapshot.coverage).toMatchObject({
        firstUserGoal: 'included',
        factWindowTruncated: false,
        displayWindowTruncated: true,
        observedRows: 25,
      });
      expect(snapshot.coverage.omittedBetweenFirstGoalAndTail).toBe(25 - MAX_EVIDENCE_ROWS);
      expect(snapshot.displayRows.some(row => row.text === '10 passed')).toBe(false);

      // The pass (row 2) predates the edit (row 20) with no later pass: the
      // fact is only derivable from the fact window, not the display tail.
      const facts = extractVerificationFacts(snapshot.factRows, {
        windowTruncated: snapshot.coverage.factWindowTruncated,
      });
      expect(facts.testCommandObserved).toBe(true);
      expect(facts.latestTestOutcome).toBe('passed');
      expect(facts.staleAfterEdit).toBe(true);
      expect(facts.fileReadRelationComplete).toBe(true);
      expect(facts.editedWithoutSuccessfulReadPaths).toEqual(['src/a.ts']);
    } finally {
      db.close();
    }
  });

  it('reports the first Owner goal unavailable when the earliest user turn is redacted and never relabels a later row as first', () => {
    const db = governanceDb();
    try {
      insertRow(db, { kind: 'user_turn', text: '', at: at(0), sourceOrder: 1 });
      insertRow(db, { kind: 'user_turn', text: 'later owner goal', at: at(1), sourceOrder: 2 });
      for (let i = 3; i <= 8; i++) {
        insertRow(db, { kind: 'assistant_turn', text: `reply ${i}`, at: at(i), sourceOrder: i });
      }
      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      expect(snapshot.coverage.firstUserGoal).toBe('unavailable');
      expect(snapshot.displayRows.some(row => row.isFirstUserGoal === true)).toBe(false);
      expect(snapshot.displayRows[0]?.text).toBe('later owner goal');
    } finally {
      db.close();
    }
  });

  it('orders by source_order, not arrival/observed time, when both rows carry a transcript order', () => {
    const db = governanceDb();
    try {
      // Inserted first/arrival id 1 with a LATER observed_at but EARLIER source_order.
      insertRow(db, { kind: 'user_turn', text: 'earlier source', at: at(10), sourceOrder: 1, sourceOrdinal: 1 });
      // Inserted second with an EARLIER observed_at but LATER source_order.
      insertRow(db, { kind: 'assistant_turn', text: 'later source', at: at(1), sourceOrder: 2, sourceOrdinal: 2 });
      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      expect(snapshot.factRows.map(row => row.text)).toEqual(['earlier source', 'later source']);
      expect(snapshot.displayRows.map(row => row.text)).toEqual(['earlier source', 'later source']);
    } finally {
      db.close();
    }
  });

  it('caps the fact window and marks truncation', () => {
    const db = governanceDb();
    try {
      for (let i = 1; i <= MAX_FACT_ROWS + 5; i++) {
        insertRow(db, { kind: 'assistant_turn', text: `row ${i}`, at: at(i), sourceOrder: i });
      }
      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      expect(snapshot.factRows.length).toBe(MAX_FACT_ROWS);
      expect(snapshot.coverage.factWindowTruncated).toBe(true);
      expect(snapshot.coverage.omittedBetweenFirstGoalAndTail).toBeNull();
    } finally {
      db.close();
    }
  });

  it('derives per-file relations only from successful content reads, not failed reads or listings', () => {
    const db = governanceDb();
    try {
      insertRow(db, { kind: 'tool_call', at: at(1), sourceOrder: 1, facts: { toolName: 'read_file', params: { file_path: 'A.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(2), sourceOrder: 2, facts: { toolName: 'edit_file', params: { file_path: 'B.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(3), sourceOrder: 3, facts: { toolName: 'read_file', params: { file_path: 'C.ts' }, resultStatus: 'failed' } });
      insertRow(db, { kind: 'tool_call', at: at(4), sourceOrder: 4, facts: { toolName: 'write_file', params: { file_path: 'C.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(5), sourceOrder: 5, facts: { toolName: 'read_file', params: { file_path: 'E.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(6), sourceOrder: 6, facts: { toolName: 'edit_file', params: { file_path: 'E.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(7), sourceOrder: 7, facts: { toolName: 'list_dir', params: { path: 'D.ts' }, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(8), sourceOrder: 8, facts: { toolName: 'edit_file', params: { file_path: 'D.ts' }, resultStatus: 'success' } });

      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      const facts = extractVerificationFacts(snapshot.factRows, {
        windowTruncated: snapshot.coverage.factWindowTruncated,
      });
      expect(facts.successfullyReadFilePaths).toEqual(['A.ts', 'E.ts']);
      expect(facts.editedWithoutSuccessfulReadPaths).toEqual(['B.ts', 'C.ts', 'D.ts']);
      expect(facts.fileReadRelationComplete).toBe(true);
      expect(facts.missingToolFieldsObserved).toBe(false);
      expect(facts.unresolvedToolOutcomeObserved).toBe(false);
    } finally {
      db.close();
    }
  });

  it('keeps unknown/missing tool fields visible in coverage and relation completeness', () => {
    const db = governanceDb();
    try {
      insertRow(db, { kind: 'tool_call', at: at(1), sourceOrder: 1, facts: { toolName: 'read_file', params: {}, resultStatus: 'success' } });
      insertRow(db, { kind: 'tool_call', at: at(2), sourceOrder: 2, facts: { toolName: 'edit_file', params: { file_path: 'B.ts' } } });
      const snapshot = readAuditEvidenceSnapshot(db, baseCandidate);
      expect(snapshot.coverage.missingToolFieldsObserved).toBe(true);
      expect(snapshot.coverage.unresolvedToolOutcomesObserved).toBe(true);
      const facts = extractVerificationFacts(snapshot.factRows, {
        windowTruncated: snapshot.coverage.factWindowTruncated,
      });
      expect(facts.fileReadRelationComplete).toBe(false);
    } finally {
      db.close();
    }
  });

  it('keeps readAuditEvidence as the display-window view', () => {
    const db = governanceDb();
    try {
      for (let i = 1; i <= 25; i++) {
        insertRow(db, { kind: 'assistant_turn', text: `row ${i}`, at: at(i), sourceOrder: i });
      }
      const rows = readAuditEvidence(db, baseCandidate);
      expect(rows.length).toBe(MAX_EVIDENCE_ROWS);
      expect(rows[0]?.text).toBe('row 8');
      expect(rows.at(-1)?.text).toBe('row 25');
    } finally {
      db.close();
    }
  });
});
