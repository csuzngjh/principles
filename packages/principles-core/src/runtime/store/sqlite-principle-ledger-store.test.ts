import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection, STATE_DB_SCHEMA_VERSION } from './sqlite-connection.js';
import {
  addSqlitePrinciple,
  appendSqliteReuseEvidence,
  appendSqliteRuleCandidateBindingRevision,
  ensurePrincipleLedgerSchema,
  importHybridLedgerIntoSqlite,
  readSqlitePrincipleLedgerState,
  updateSqlitePrinciple,
  writeSqlitePrincipleLedger,
} from './sqlite-principle-ledger-store.js';
import type { HybridLedgerStore, LedgerPrinciple } from '../types/ledger-store.js';
import type { RuleCandidateBindingRevision } from '../types/rule-candidate-binding.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sqlite-ledger-'));
  tempDirs.push(dir);
  return dir;
}

function makePrinciple(overrides: Partial<LedgerPrinciple> = {}): LedgerPrinciple {
  return {
    id: '11111111-2222-4222-8222-222222222222',
    version: 1,
    text: 'Protect approved scope.',
    triggerPattern: 'write',
    action: 'verify scope first',
    status: 'active',
    priority: 'P1',
    scope: 'general',
    evaluability: 'deterministic',
    valueScore: 0.7,
    adherenceRate: 0.9,
    painPreventedCount: 2,
    derivedFromPainIds: ['pain-1'],
    ruleIds: ['rule-1'],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeBindingRevision(overrides: Partial<RuleCandidateBindingRevision> = {}): RuleCandidateBindingRevision {
  return {
    revision: 1,
    decisionId: '22222222-2222-4222-8222-222222222222',
    requestId: 'req-1',
    action: 'bind',
    principleId: '11111111-2222-4222-8222-222222222222',
    reason: 'Matches principle.',
    decidedAt: '2026-01-02T00:00:00.000Z',
    owner: { actorId: 'owner', source: 'authenticated_console' },
    reviewedCandidateDigest: 'sha256:' + 'a'.repeat(64),
    reviewedPrincipleDigest: 'sha256:' + 'b'.repeat(64),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sqlite-principle-ledger-store (PRI-1361 P4-3b)', () => {
  it('keeps state.db baseline version at 005 and provisions additive tables', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      expect(conn.getSchemaVersion()).toBe(STATE_DB_SCHEMA_VERSION);
      expect(STATE_DB_SCHEMA_VERSION).toBe('005');
      ensurePrincipleLedgerSchema(conn);
      const state = readSqlitePrincipleLedgerState(conn);
      expect(state.availability).toEqual({ status: 'ok' });
      expect(state.ledger.tree.principles).toEqual({});
    } finally {
      conn.close();
    }
  });

  it('returns empty availability without running DDL when opened readonly on a table-less current DB', () => {
    const ws = makeWorkspace();
    const init = new SqliteConnection({ workspaceDir: ws });
    init.getDb().exec('DROP TABLE IF EXISTS principles; DROP TABLE IF EXISTS rule_candidate_bindings; DROP TABLE IF EXISTS principle_ledger_meta;');
    init.close();

    const ro = new SqliteConnection({ workspaceDir: ws, readonly: true });
    try {
      const state = readSqlitePrincipleLedgerState(ro);
      expect(state.availability).toEqual({ status: 'empty' });
      expect(state.ledger.tree.principles).toEqual({});
    } finally {
      ro.close();
    }
  });

  it('round-trips extra fields, metrics, and omits reuseEvidence key when SQL NULL', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      const p = {
        ...makePrinciple({ suggestedRules: ['r-a'], lastTriggeredAt: '2026-06-01T00:00:00.000Z' }),
        customExtension: 'keep-me',
      } as LedgerPrinciple & { customExtension: string };

      const store: HybridLedgerStore = {
        trainingStore: {},
        tree: {
          principles: { [p.id]: p },
          rules: {},
          implementations: {},
          metrics: { [p.id]: { principleId: p.id, painPreventedCount: 5 } },
          lastUpdated: '2026-06-01T00:00:00.000Z',
        },
      };
      writeSqlitePrincipleLedger(conn, store);

      const loaded = readSqlitePrincipleLedgerState(conn).ledger;
      const got = loaded.tree.principles[p.id];
      expect(got).toBeDefined();
      if (!got) throw new Error('Expected principle to be persisted');
      expect((got as LedgerPrinciple & { customExtension?: unknown }).customExtension).toBe('keep-me');
      expect(got.suggestedRules).toEqual(['r-a']);
      expect(got.lastTriggeredAt).toBe('2026-06-01T00:00:00.000Z');
      expect(Object.hasOwn(got, 'reuseEvidence')).toBe(false);
      expect(loaded.tree.metrics[p.id]?.painPreventedCount).toBe(5);
      expect(loaded.tree.lastUpdated).toBe('2026-06-01T00:00:00.000Z');
    } finally {
      conn.close();
    }
  });

  it('never overwrites rule_candidate_bindings during writeSqlitePrincipleLedger', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      const p = makePrinciple();
      addSqlitePrinciple(conn, p);
      appendSqliteRuleCandidateBindingRevision(conn, 'cand-1', makeBindingRevision());

      writeSqlitePrincipleLedger(conn, {
        trainingStore: {},
        tree: {
          principles: { [p.id]: { ...p, text: 'Updated.' } },
          rules: {},
          implementations: {},
          metrics: {},
          lastUpdated: '2026-06-02T00:00:00.000Z',
        },
      });

      const reloaded = readSqlitePrincipleLedgerState(conn).ledger;
      expect(reloaded.tree.principles[p.id]?.text).toBe('Updated.');
      expect(reloaded.tree.ruleCandidateBindings?.['cand-1']?.revisions).toHaveLength(1);
    } finally {
      conn.close();
    }
  });

  it('appends reuse evidence idempotently without changing updated_at and enforces onlyFromStatus', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      const p = makePrinciple({ status: 'candidate', updatedAt: '2026-01-01T00:00:00.000Z' });
      addSqlitePrinciple(conn, p);

      const first = appendSqliteReuseEvidence(conn, p.id, {
        candidateId: 'cand-r1', painId: 'pain-1', decision: 'reuse', actor: { kind: 'owner', id: 'owner' }, reason: 'matches',
        decidedAt: '2026-05-01T00:00:00.000Z',
      });
      const second = appendSqliteReuseEvidence(conn, p.id, {
        candidateId: 'cand-r1', painId: 'pain-1', decision: 'reuse', actor: { kind: 'owner', id: 'owner' }, reason: 'matches',
        decidedAt: '2026-05-02T00:00:00.000Z',
      });
      expect(first.appended).toBe(true);
      expect(second.appended).toBe(false);
      expect(readSqlitePrincipleLedgerState(conn).ledger.tree.principles[p.id]?.updatedAt).toBe('2026-01-01T00:00:00.000Z');

      expect(() => updateSqlitePrinciple(conn, p.id, { updates: { status: 'active' }, onlyFromStatus: ['archived'] })).toThrow(/Cannot update principle/);
      const updated = updateSqlitePrinciple(conn, p.id, { updates: { status: 'active' }, onlyFromStatus: ['candidate'] });
      expect(updated.status).toBe('active');
    } finally {
      conn.close();
    }
  });

  it('imports once idempotently inside BEGIN IMMEDIATE transaction', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      const p = makePrinciple();
      const store: HybridLedgerStore = {
        trainingStore: {},
        tree: {
          principles: { [p.id]: p },
          rules: {},
          implementations: {},
          metrics: { [p.id]: { principleId: p.id, painPreventedCount: 1 } },
          ruleCandidateBindings: {
            'cand-1': { candidateId: 'cand-1', revisions: [makeBindingRevision()] },
          },
          lastUpdated: '2026-06-03T00:00:00.000Z',
        },
      };

      const r1 = importHybridLedgerIntoSqlite(conn, store, { now: '2026-12-25T00:00:00.000Z' });
      const r2 = importHybridLedgerIntoSqlite(conn, store, { now: '2026-12-25T00:01:00.000Z' });
      expect(r1).toEqual({
        status: 'imported',
        principlesCount: 1,
        metricsCount: 1,
        bindingsCount: 1,
        bindingRevisionsCount: 1,
      });
      expect(r2.status).toBe('already_migrated');
    } finally {
      conn.close();
    }
  });


  it('refuses migration when destination differs; dry-run keeps both stores unchanged', () => {
    const ws = makeWorkspace();
    const stateDir = path.join(ws, '.state');
    const jsonPath = path.join(stateDir, 'principle_training_state.json');
    const dbPath = path.join(ws, '.pd', 'state.db');
    const p = makePrinciple();
    const source: HybridLedgerStore = {
      trainingStore: {},
      tree: {
        principles: { [p.id]: p },
        rules: {},
        implementations: {},
        metrics: { [p.id]: { principleId: p.id, painPreventedCount: 5 } },
        lastUpdated: '2026-06-03T00:00:00.000Z',
      },
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify({ ...source.trainingStore, _tree: source.tree }));

    const conn = new SqliteConnection({ workspaceDir: ws });
    const existing = makePrinciple({ id: '33333333-4444-4444-8444-444444444444' });
    try {
      addSqlitePrinciple(conn, existing);
    } finally {
      conn.close();
    }

    const jsonBefore = fs.readFileSync(jsonPath);
    const dbBefore = fs.readFileSync(dbPath);
    const script = fileURLToPath(new URL('../../../../../scripts/migrate-principle-ledger-to-sqlite.mjs', import.meta.url));
    const run = (mode: '--confirm' | '--dry-run') =>
      spawnSync(process.execPath, [script, '--workspace', ws, mode, '--json'], { encoding: 'utf8' });

    const confirmed = run('--confirm');
    expect(confirmed.error).toBeUndefined();
    expect(confirmed.status).toBe(1);
    expect(JSON.parse(confirmed.stderr)).toMatchObject({ ok: false });
    expect(confirmed.stdout).toBe('');

    const preview = run('--dry-run');
    expect(preview.error).toBeUndefined();
    // Preflight refuses the same conflicting destination as the real import,
    // BEFORE upgrading or stopping old writers.
    expect(preview.status).toBe(1);
    expect(preview.stdout).toBe('');
    expect(JSON.parse(preview.stderr)).toMatchObject({ ok: false });
    expect(fs.readdirSync(stateDir)).toEqual(['principle_training_state.json']);
    expect(fs.readFileSync(jsonPath)).toEqual(jsonBefore);
    expect(fs.readFileSync(dbPath)).toEqual(dbBefore);

    const ro = new SqliteConnection({ workspaceDir: ws, readonly: true });
    try {
      expect(ro.getDb().prepare("SELECT value FROM principle_ledger_meta WHERE key = 'json_migrated_at'").get()).toBeUndefined();
      expect(Object.keys(readSqlitePrincipleLedgerState(ro).ledger.tree.principles)).toEqual([existing.id]);
    } finally {
      ro.close();
    }
  });

  it('accepts and round-trips scenario scope principles under CHECK constraint', () => {
    const ws = makeWorkspace();
    const conn = new SqliteConnection({ workspaceDir: ws });
    try {
      const p = makePrinciple({
        id: '33333333-4444-4444-8444-444444444444',
        scope: 'scenario',
        domain: 'checkout',
      });
      addSqlitePrinciple(conn, p);
      const reloaded = readSqlitePrincipleLedgerState(conn).ledger.tree.principles[p.id];
      expect(reloaded?.scope).toBe('scenario');
      expect(reloaded?.domain).toBe('checkout');
    } finally {
      conn.close();
    }
  });
});
