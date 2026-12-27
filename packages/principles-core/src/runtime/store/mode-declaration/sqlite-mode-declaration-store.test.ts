import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../sqlite-connection.js';
import {
  checkHostSessionId,
  inspectModeDeclarationSchemaReadiness,
  ModeDeclarationStoreError,
  SqliteModeDeclarationStore,
  type DeclareModeInput,
  type WaiveModeInput,
} from './sqlite-mode-declaration-store.js';

const NOW = new Date('2026-12-05T10:00:00.000Z');
const SECRET = 'sk-abcdefghijklmnopqrstuvwx';
const REASON = 'This rule does not apply to this change at all.';

describe('SqliteModeDeclarationStore', () => {
  let workspaceDir = '';
  let projectDir = '';
  let connection: SqliteConnection;
  let store: SqliteModeDeclarationStore;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-store-'));
    projectDir = path.join(workspaceDir, 'project');
    connection = new SqliteConnection(workspaceDir);
    connection.getDb();
    store = new SqliteModeDeclarationStore(connection);
  });

  afterEach(() => {
    connection?.close();
    if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const DEFAULT_BASIS = {
    principles: [{ principleId: 'p-1' }],
    rationale: 'Based on active workspace principles and current task scope.',
  };

  function declaration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 2,
      situation: { class: 'substantial', reason: 'multi-file change' },
      mode: 'plan',
      acts: {
        investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
        scope: { inScope: ['src/a.ts', 'docs'], outOfScope: ['everything else'] },
      },
      decisionBasis: DEFAULT_BASIS,
      ...overrides,
    };
  }

  function declareInput(overrides: Partial<DeclareModeInput> = {}): DeclareModeInput {
    return {
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: 'session-1',
      declaration: declaration(),
      now: NOW,
      ...overrides,
    };
  }

  function waiveInput(overrides: Partial<WaiveModeInput> = {}): WaiveModeInput {
    return {
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: 'session-1',
      waiver: { ruleId: 'rule-a', reason: REASON },
      now: NOW,
      ...overrides,
    };
  }

  function selectOne(sql: string): Record<string, unknown> {
    const row: unknown = connection.getDb().prepare(sql).get();
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error(`no row for: ${sql}`);
    return Object.fromEntries(Object.entries(row));
  }

  function rowCount(): number {
    const { n } = selectOne('SELECT COUNT(*) AS n FROM mode_declarations');
    return typeof n === 'number' ? n : -1;
  }

  function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  }

  function storeError(run: () => unknown): ModeDeclarationStoreError {
    try {
      run();
    } catch (error) {
      if (error instanceof ModeDeclarationStoreError) return error;
      throw error;
    }
    throw new Error('Expected a ModeDeclarationStoreError.');
  }

  function allowTamper(): void {
    connection.getDb().exec('DROP TRIGGER mode_declarations_no_update; DROP TRIGGER mode_declarations_no_delete;');
  }

  describe('revisions', () => {
    it('replays only the original native invocation and fails closed on conflicting provenance', () => {
      const source = { invocationKey: 'a'.repeat(64), requestDigest: 'b'.repeat(64) };
      const input = declareInput({ source });
      expect(store.declare(input).revision).toBe(1);
      const second = new SqliteModeDeclarationStore(connection);
      expect(second.declare(input)).toMatchObject({ revision: 1, replayed: true });
      expect(storeError(() => second.declare({ ...input, projectWorkspacePath: workspaceDir })).code).toBe('invocation_conflict');
      expect(storeError(() => second.declare({ ...input, source: { ...source, requestDigest: 'c'.repeat(64) } })).code).toBe('invocation_conflict');
      expect(rowCount()).toBe(1);
      expect(second.declare({ ...input, source: { ...source, invocationKey: 'd'.repeat(64) } }).revision).toBe(2);
      expect(rowCount()).toBe(2);
    });
    it('starts at revision 1 and shares one sequence between declarations and waivers', () => {
      expect(store.declare(declareInput()).revision).toBe(1);
      expect(store.waive(waiveInput()).revision).toBe(2);
      expect(store.declare(declareInput()).revision).toBe(3);
      expect(store.waive(waiveInput({ waiver: { ruleId: 'rule-b', reason: REASON } })).revision).toBe(4);
      const records = store.listForSession('codex', projectDir, 'session-1');
      expect(records.map((record) => [record.revision, record.recordKind])).toEqual([
        [1, 'declaration'], [2, 'waiver'], [3, 'declaration'], [4, 'waiver'],
      ]);
    });

    it('keeps sessions and projects independent', () => {
      store.declare(declareInput());
      store.declare(declareInput());
      expect(store.declare(declareInput({ hostSessionId: 'session-2' })).revision).toBe(1);
      expect(store.declare(declareInput({ projectWorkspacePath: path.join(workspaceDir, 'other') })).revision).toBe(1);
      expect(store.listForSession('codex', projectDir, 'session-1')).toHaveLength(2);
      expect(store.listForSession('codex', projectDir, 'session-2')).toHaveLength(1);
    });

    it('returns an empty list, not an error, for a session with no records', () => {
      expect(store.listForSession('codex', projectDir, 'never-seen')).toEqual([]);
    });

    it('refuses a duplicate revision written around the store (no-replace trigger; UNIQUE remains the backstop)', () => {
      store.declare(declareInput());
      const insertDuplicate = () => connection.getDb().prepare(`
        INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id, revision,
          content_json, content_digest, act_registry_version, actor_kind, recorded_at)
        VALUES ('waiver', 'codex', ?, 'session-1', 1, '{}', 'x', 1, 'host_agent', ?)
      `).run(projectDir, NOW.toISOString());
      expect(insertDuplicate).toThrow(/immutable|UNIQUE/);
    });
  });

  describe('concurrent writers', () => {
    it('reports store_busy while another connection holds the write lock and writes nothing', () => {
      const other = new SqliteConnection({ workspaceDir, busyTimeoutMs: 50 });
      try {
        const otherStore = new SqliteModeDeclarationStore(other);
        connection.getDb().exec('BEGIN IMMEDIATE');
        const error = storeError(() => otherStore.declare(declareInput()));
        expect(error.code).toBe('store_busy');
        expect(error.nextAction).toMatch(/Retry/);
        connection.getDb().exec('ROLLBACK');
        expect(rowCount()).toBe(0);
        expect(otherStore.declare(declareInput()).revision).toBe(1);
      } finally {
        other.close();
      }
    });

    it('allocates 1..n across two connections that alternate on one session', () => {
      const other = new SqliteConnection(workspaceDir);
      try {
        const otherStore = new SqliteModeDeclarationStore(other);
        const revisions = [
          store.declare(declareInput()).revision,
          otherStore.waive(waiveInput()).revision,
          store.declare(declareInput()).revision,
          otherStore.declare(declareInput()).revision,
        ];
        expect(revisions).toEqual([1, 2, 3, 4]);
        expect(store.listForSession('codex', projectDir, 'session-1')).toHaveLength(4);
      } finally {
        other.close();
      }
    });
  });

  describe('session identity (Requirement 5.5)', () => {
    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['unknown placeholder', 'unknown'],
      ['openclaw placeholder', 'openclaw:session-unavailable'],
      ['padded', ' session-1 '],
    ])('refuses a %s session id on every entry point and writes nothing', (_label, sessionId) => {
      expect(storeError(() => store.declare(declareInput({ hostSessionId: sessionId }))).code).toBe('session_id_invalid');
      expect(storeError(() => store.waive(waiveInput({ hostSessionId: sessionId }))).code).toBe('session_id_invalid');
      expect(storeError(() => store.listForSession('codex', projectDir, sessionId)).code).toBe('session_id_invalid');
      expect(storeError(() => store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: sessionId, ruleId: 'rule-a' })).code).toBe('session_id_invalid');
      expect(rowCount()).toBe(0);
    });

    it('refuses a missing or non-string session id with a reason and next action', () => {
      expect(checkHostSessionId(undefined)).toEqual({ ok: false, reason: 'session id must be a string' });
      expect(checkHostSessionId('real-session')).toEqual({ ok: true, sessionId: 'real-session' });
      const error = storeError(() => store.declare(declareInput({ hostSessionId: 'unknown' })));
      expect(error.message).toMatch(/placeholder/);
      expect(error.nextAction).toMatch(/session id the host reports/);
    });

    it('refuses an unknown host kind and an invalid clock', () => {
      expect(storeError(() => store.declare(declareInput({ hostKind: 'vim' as never }))).code).toBe('invalid_input');
      expect(storeError(() => store.declare(declareInput({ now: new Date('nope') }))).code).toBe('invalid_input');
      expect(rowCount()).toBe(0);
    });
  });

  describe('append-only and actor_kind', () => {
    function insertWithActor(actor: string): void {
      connection.getDb().prepare(`
        INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id, revision,
          content_json, content_digest, act_registry_version, actor_kind, recorded_at)
        VALUES ('waiver', 'codex', ?, 'session-9', 1, '{}', 'x', 1, ?, ?)
      `).run(projectDir, actor, NOW.toISOString());
    }

    it('fixes actor_kind to host_agent on every record', () => {
      const record = store.declare(declareInput());
      expect(record.actorKind).toBe('host_agent');
      const row = connection.getDb().prepare('SELECT actor_kind FROM mode_declarations').get();
      expect(row).toEqual({ actor_kind: 'host_agent' });
    });

    it('cannot be bypassed with another actor_kind by direct SQL', () => {
      expect(() => insertWithActor('owner')).toThrow(/CHECK constraint failed/);
      expect(() => insertWithActor('offline_review')).toThrow(/CHECK constraint failed/);
      expect(() => insertWithActor('host_agent')).not.toThrow();
    });

    it('refuses a blank host_session_id by direct SQL', () => {
      expect(() => connection.getDb().prepare(`
        INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id, revision,
          content_json, content_digest, act_registry_version, actor_kind, recorded_at)
        VALUES ('waiver', 'codex', ?, '  ', 1, '{}', 'x', 1, 'host_agent', ?)
      `).run(projectDir, NOW.toISOString())).toThrow(/CHECK constraint failed/);
    });

    it('refuses UPDATE and DELETE of recorded rows', () => {
      store.declare(declareInput());
      expect(() => connection.getDb().exec("UPDATE mode_declarations SET recorded_at = 'x'")).toThrow(/immutable/);
      expect(() => connection.getDb().exec('DELETE FROM mode_declarations')).toThrow(/immutable/);
      expect(rowCount()).toBe(1);
    });

    it('refuses INSERT OR REPLACE over an existing revision (REPLACE deletes without firing the DELETE trigger)', () => {
      store.declare(declareInput());
      expect(() => connection.getDb().exec(`
        INSERT OR REPLACE INTO mode_declarations
          (record_kind, host_kind, project_workspace_path, host_session_id, revision, content_json, content_digest, act_registry_version, actor_kind, recorded_at)
        SELECT record_kind, host_kind, project_workspace_path, host_session_id, revision, '{}', 'forged', act_registry_version, actor_kind, recorded_at
        FROM mode_declarations
      `)).toThrow(/immutable/);
      expect(selectOne('SELECT content_digest AS d FROM mode_declarations').d).not.toBe('forged');
      expect(rowCount()).toBe(1);
    });
  });

  describe('content, digest and redaction', () => {
    it('stores key-sorted JSON whose digest is the sha256 of the stored text', () => {
      const record = store.declare(declareInput());
      const row = selectOne('SELECT content_json, content_digest FROM mode_declarations');
      const text = row.content_json;
      if (typeof text !== 'string') throw new Error('content_json missing');
      expect(row.content_digest).toBe(sha256(text));
      expect(record.digest).toBe(sha256(text));
      expect(text.startsWith('{"acts":{')).toBe(true);
      expect(text.indexOf('"decisionBasis"')).toBeLessThan(text.indexOf('"mode"'));
      expect(text.indexOf('"mode"')).toBeLessThan(text.indexOf('"situation"'));
      expect(text.indexOf('"situation"')).toBeLessThan(text.indexOf('"version"'));
    });

    it('gives equal digests to declarations that differ only in key order', () => {
      const first = store.declare(declareInput());
      const reordered = {
        mode: 'plan',
        decisionBasis: { rationale: DEFAULT_BASIS.rationale, principles: [{ principleId: 'p-1' }] },
        acts: {
          scope: { outOfScope: ['everything else'], inScope: ['src/a.ts', 'docs'] },
          investigate: { affected: ['y'], existing: ['x'], findings: [{ verified: true, evidence: 'e', fact: 'f' }] },
        },
        situation: { reason: 'multi-file change', class: 'substantial' },
        version: 2,
      };
      expect(store.declare(declareInput({ declaration: reordered })).digest).toBe(first.digest);
    });

    it('redacts secret-like text before it is stored, digested or read back', () => {
      const withSecret = declaration({ situation: { class: 'routine', reason: `use key ${SECRET} for the call` } });
      const record = store.declare(declareInput({ declaration: withSecret }));
      expect(JSON.stringify(record.declaration)).not.toContain(SECRET);
      expect(record.declaration.situation.reason).toContain('___REDACTED___');
      const row = connection.getDb().prepare('SELECT content_json FROM mode_declarations').get();
      expect(JSON.stringify(row)).not.toContain(SECRET);
      expect(JSON.stringify(store.listForSession('codex', projectDir, 'session-1'))).not.toContain(SECRET);
    });

    it('computes the digest from the redacted content, not the submitted content', () => {
      const clean = store.declare(declareInput({ hostSessionId: 'clean', declaration: declaration({ situation: { class: 'routine', reason: 'use key sk-a___REDACTED___27 for the call' } }) }));
      const dirty = store.declare(declareInput({ hostSessionId: 'dirty', declaration: declaration({ situation: { class: 'routine', reason: `use key ${SECRET} for the call` } }) }));
      expect(dirty.digest).toBe(clean.digest);
    });

    it('redacts secrets and absolute paths in waiver reasons', () => {
      const record = store.waive(waiveInput({
        waiver: { ruleId: 'rule-a', reason: `Token ${SECRET} was pasted while editing ${path.join(projectDir, 'src', 'a.ts')} so this does not apply` },
      }));
      expect(record.waiver.reason).not.toContain(SECRET);
      expect(record.waiver.reason).toContain('___REDACTED___');
      expect(record.waiver.reason).not.toContain(workspaceDir);
    });

    it('refuses, with a reason, a waiver whose reason is empty after redaction, and writes nothing', () => {
      const error = storeError(() => store.waive(waiveInput({ waiver: { ruleId: 'rule-a', reason: '[EMPATHY_ROLLBACK_REQUEST]' } })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.issues.map((issue) => issue.path)).toEqual(['reason']);
      expect(error.nextAction).toMatch(/Remove secrets/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a declaration whose decisionBasis.principles[].principleId would be altered by redaction', () => {
      const error = storeError(() => store.declare(declareInput({
        declaration: declaration({
          decisionBasis: {
            principles: [{ principleId: `p-${SECRET}` }],
            rationale: 'Principle id containing a secret token must be rejected.',
          },
        }),
      })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/decisionBasis\.principles\[0\]\.principleId/);
      expect(error.nextAction).toMatch(/directive id/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a declaration when crossCheck contains an unredactable secret or redacted principleId', () => {
      const unredactable = storeError(() => store.declare(declareInput({
        crossCheck: {
          acts: {},
          principles: {
            status: 'checked',
            entries: [{ principleId: 'AKIAIOSFODNN7EXAMPLE', status: 'unknown_id' }],
          },
        },
      })));
      expect(unredactable.code).toBe('sanitization_invalid');
      expect(unredactable.message).toMatch(/crossCheck\.principles/);
      expect(unredactable.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(rowCount()).toBe(0);

      const redacted = storeError(() => store.declare(declareInput({
        crossCheck: {
          acts: {},
          principles: {
            status: 'checked',
            entries: [{ principleId: `p-${SECRET}`, status: 'unknown_id' }],
          },
        },
      })));
      expect(redacted.code).toBe('sanitization_invalid');
      expect(redacted.message).toMatch(/crossCheck\.principles\.entries\[0\]\.principleId/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a declaration whose scope path would be altered by redaction, and writes nothing', () => {
      const blob = `src/${'A'.repeat(45)}`;
      const error = storeError(() => store.declare(declareInput({
        declaration: declaration({ acts: { scope: { inScope: [blob], outOfScope: [] } } }),
      })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/acts\.scope\.inScope/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a waiver whose rule id would be altered by redaction', () => {
      const error = storeError(() => store.waive(waiveInput({ waiver: { ruleId: `rule-${SECRET}`, reason: REASON } })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/rule id/);
      expect(rowCount()).toBe(0);
    });

    // The shared sanitizer does not recognise these three secret shapes, and the table is append-only
    // (UPDATE/DELETE are blocked), so a value that slipped in could never be removed again.
    const UNREDACTABLE_SECRETS: readonly (readonly [string, string])[] = [
      ['an AWS access key id', 'key AKIAIOSFODNN7EXAMPLE was pasted'],
      ['a PEM private key block', 'saw -----BEGIN RSA PRIVATE KEY----- in the log'],
      ['a Bearer token', 'header was Authorization: Bearer abc123def456 in the log'],
    ];

    it.each(UNREDACTABLE_SECRETS)('refuses a declaration containing %s, names the field and writes nothing', (_label, text) => {
      const error = storeError(() => store.declare(declareInput({
        declaration: declaration({ situation: { class: 'routine', reason: text } }),
      })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/situation\.reason/);
      expect(error.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(error.nextAction).toMatch(/Remove/);
      expect(rowCount()).toBe(0);
    });

    it.each(UNREDACTABLE_SECRETS)('refuses a waiver whose reason contains %s and writes nothing', (_label, text) => {
      const error = storeError(() => store.waive(waiveInput({ waiver: { ruleId: 'rule-a', reason: `${REASON} ${text}` } })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/reason/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a declaration when tag stripping joins text into an unredactable secret', () => {
      const error = storeError(() => store.declare(declareInput({
        declaration: declaration({ situation: { class: 'routine', reason: ' pasted key AKIA<empathy>IOSFODNN7EXAMPLE in the note' } }),
      })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/situation\.reason/);
      expect(rowCount()).toBe(0);
    });

    it('refuses a waiver when tag stripping joins text into an unredactable secret', () => {
      const error = storeError(() => store.waive(waiveInput({
        waiver: { ruleId: 'rule-a', reason: `${REASON} AKIA<empathy>IOSFODNN7EXAMPLE` },
      })));
      expect(error.code).toBe('sanitization_invalid');
      expect(error.message).toMatch(/reason/);
      expect(rowCount()).toBe(0);
    });

    it('still accepts ordinary prose that merely mentions keys and tokens', () => {
      const record = store.declare(declareInput({
        declaration: declaration({ situation: { class: 'routine', reason: 'rotate the bearer scheme and the private key policy docs' } }),
      }));
      expect(record.revision).toBe(1);
    });

    it('rejects an invalid declaration and an invalid waiver with the offending paths', () => {
      const bad = storeError(() => store.declare(declareInput({ declaration: declaration({ mode: '' }) })));
      expect(bad.code).toBe('declaration_invalid');
      expect(bad.issues.map((issue) => issue.path)).toEqual(['mode']);
      const badWaiver = storeError(() => store.waive(waiveInput({ waiver: { ruleId: 'rule-a', reason: 'too short' } })));
      expect(badWaiver.code).toBe('waiver_invalid');
      expect(badWaiver.issues.map((issue) => issue.path)).toEqual(['reason']);
      expect(rowCount()).toBe(0);
    });

    it('enforces required follow-up answers at write time and accepts them when given', () => {
      const required = { clarify: [], investigate: ['q1'], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [] };
      expect(storeError(() => store.declare(declareInput({ requiredCustomCheckIds: required }))).code).toBe('declaration_invalid');
      const answered = declaration({
        acts: { investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: [], affected: [], customAnswers: { q1: 'because' } } },
      });
      const record = store.declare(declareInput({ declaration: answered, requiredCustomCheckIds: required }));
      expect(record.actIds).toEqual(['investigate']);
      // Read-time validation needs no rule knowledge: the stored answers define what was required.
      expect(store.listForSession('codex', projectDir, 'session-1')[0]).toMatchObject({ revision: 1 });
    });

    it('records the registry version and the injected clock', () => {
      const record = store.declare(declareInput({ now: new Date('2026-12-06T01:02:03.456Z') }));
      expect(record.recordedAt).toBe('2026-12-06T01:02:03.456Z');
      expect(record.actRegistryVersion).toBe(1);
    });
  });

  describe('record shape', () => {
    it('exposes derived fields of a declaration and of a waiver', () => {
      const declared = store.declare(declareInput());
      expect(declared).toMatchObject({
        recordKind: 'declaration',
        hostKind: 'codex',
        situationClass: 'substantial',
        mode: 'plan',
        actIds: ['investigate', 'scope'],
        scopePaths: ['src/a.ts', 'docs'],
        crossCheck: null,
      });
      const waived = store.waive(waiveInput());
      expect(waived).toMatchObject({ recordKind: 'waiver', ruleId: 'rule-a', waiver: { ruleId: 'rule-a', reason: REASON } });
      expect(store.listForSession('codex', projectDir, 'session-1')).toEqual([declared, waived]);
    });

    it('stores scopePaths as null when the declaration has no scope act', () => {
      const record = store.declare(declareInput({
        declaration: declaration({ acts: { investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: [], affected: [] } } }),
      }));
      expect(record.scopePaths).toBeNull();
    });

    it('round-trips a cross-check with acts and principles and rejects malformed ones', () => {
      const record = store.declare(declareInput({
        crossCheck: {
          acts: { investigate: { kind: 'reference', score: 0.5 }, verify: { kind: 'command', score: null } },
          principles: {
            status: 'checked',
            entries: [
              { principleId: 'p-1', status: 'active_in_workspace' },
              { principleId: 'p-2', status: 'inactive_in_workspace' },
              { principleId: 'p-3', status: 'unknown_id' },
            ],
          },
        },
      }));
      expect(store.listForSession('codex', projectDir, 'session-1')[0]).toMatchObject({
        crossCheck: {
          acts: { investigate: { kind: 'reference', score: 0.5 }, verify: { kind: 'command', score: null } },
          principles: {
            status: 'checked',
            entries: [
              { principleId: 'p-1', status: 'active_in_workspace' },
              { principleId: 'p-2', status: 'inactive_in_workspace' },
              { principleId: 'p-3', status: 'unknown_id' },
            ],
          },
        },
      });
      expect(record.revision).toBe(1);
      const badScore = storeError(() => store.declare(declareInput({
        crossCheck: { acts: { investigate: { kind: 'reference', score: 2 } } },
      })));
      expect(badScore.code).toBe('invalid_input');
      const badStatus = storeError(() => store.declare(declareInput({
        crossCheck: {
          acts: {},
          principles: { status: 'checked', entries: [{ principleId: 'p-1', status: 'bogus' as never }] },
        },
      })));
      expect(badStatus.code).toBe('invalid_input');
      const badEntryId = storeError(() => store.declare(declareInput({
        crossCheck: {
          acts: {},
          principles: { status: 'checked', entries: [{ principleId: 123 as never, status: 'unknown_id' }] },
        },
      })));
      expect(badEntryId.code).toBe('invalid_input');
      const unknownTopKey = storeError(() => store.declare(declareInput({
        crossCheck: { acts: {}, extra: true } as never,
      })));
      expect(unknownTopKey.code).toBe('invalid_input');
      expect(rowCount()).toBe(1);
    });
  });

  describe('damaged rows are never skipped (rc-3)', () => {
    function expectCorrupt(detail: RegExp): void {
      const error = storeError(() => store.listForSession('codex', projectDir, 'session-1'));
      expect(error.code).toBe('record_corrupt');
      expect(error.message).toMatch(detail);
      expect(error.nextAction).toMatch(/unavailable/);
    }

    it('throws when content_json no longer matches its digest', () => {
      store.declare(declareInput());
      allowTamper();
      connection.getDb().exec("UPDATE mode_declarations SET content_json = replace(content_json, 'plan', 'edit')");
      expectCorrupt(/content_digest does not match/);
    });

    it('throws when content_json is not JSON even with a recomputed digest', () => {
      store.declare(declareInput());
      allowTamper();
      connection.getDb().prepare('UPDATE mode_declarations SET content_json = ?, content_digest = ?').run('{not json', sha256('{not json'));
      expectCorrupt(/not valid JSON/);
    });

    it('throws when content_json is valid JSON but not a valid declaration', () => {
      store.declare(declareInput());
      allowTamper();
      const forged = '{"version":2}';
      connection.getDb().prepare('UPDATE mode_declarations SET content_json = ?, content_digest = ?').run(forged, sha256(forged));
      expectCorrupt(/declaration content failed validation/);
    });

    it('ignores known V1 bytes but appends V2 at the true physical revision in the same and another session', () => {
      const legacy = JSON.stringify({
        acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] } },
        mode: 'plan',
        situation: { class: 'substantial', reason: 'written before the V2 cut' },
        version: 1,
      });
      // Exact old writer's persisted shape and original canonical digest.
      connection.getDb().prepare(`
        INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id,
          revision, content_json, content_digest, act_ids_json, scope_json, situation_class,
          cross_check_json, act_registry_version, actor_kind, recorded_at)
        VALUES ('declaration','openclaw',?,'session-legacy',1,?,?,'["scope"]',
          '["src/a.ts"]','substantial','{}',1,'host_agent',?)
      `).run(projectDir, legacy, sha256(legacy), NOW.toISOString());
      const oldRow = selectOne("SELECT * FROM mode_declarations WHERE host_session_id = 'session-legacy'");
      expect(store.listForSession('openclaw', projectDir, 'session-legacy')).toEqual([]);
      expect(store.listProjectsForSession('session-legacy')).toEqual([]);
      expect(store.listScopesForSession('session-legacy')).toEqual([]);
      expect(store.listRecentSessions(10)).toEqual([]);
      expect(storeError(() => store.declare(declareInput({ declaration: JSON.parse(legacy) }))).code).toBe('declaration_invalid');
      expect(store.declare(declareInput({
        hostKind: 'openclaw', hostSessionId: 'session-legacy', now: new Date(NOW.getTime() + 1000),
      })).revision).toBe(2);
      expect(store.declare(declareInput({
        hostKind: 'openclaw', hostSessionId: 'session-new', now: new Date(NOW.getTime() + 2000),
      })).revision).toBe(1);
      const history = store.listForSession('openclaw', projectDir, 'session-legacy');
      expect(history.map((r) => [r.revision, r.recordKind === 'declaration' && r.declaration.version])).toEqual([[2, 2]]);
      expect(store.listRecentSessions(10).map((r) => [r.hostSessionId, r.recordCount, r.latestRevision]))
        .toEqual([['session-new', 1, 1], ['session-legacy', 1, 2]]);
      expect(selectOne("SELECT * FROM mode_declarations WHERE host_session_id = 'session-legacy' AND revision = 1")).toEqual(oldRow);
      expect(rowCount()).toBe(3);
    });

    it.each([true, '1', 3, null])('does not retire a declaration marked with unknown version %s', (version) => {
      store.declare(declareInput());
      allowTamper();
      const invalid = JSON.stringify({ version });
      connection.getDb().prepare('UPDATE mode_declarations SET content_json = ?, content_digest = ?').run(invalid, sha256(invalid));
      expectCorrupt(/declaration content failed validation/);
    });

    it('keeps checking physical revision continuity even for a retired V1 at the tail', () => {
      store.declare(declareInput());
      const legacy = '{"version":1}';
      connection.getDb().prepare(`
        INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id,
          revision, content_json, content_digest, act_ids_json, act_registry_version, actor_kind, recorded_at)
        VALUES ('declaration','codex',?,'session-1',3,?,?,'[]',1,'host_agent',?)
      `).run(projectDir, legacy, sha256(legacy), NOW.toISOString());
      expectCorrupt(/sequence has a gap/);
    });

    it('throws when the stored text is not the canonical key-sorted form', () => {
      store.waive(waiveInput());
      allowTamper();
      const unsorted = JSON.stringify({ ruleId: 'rule-a', reason: REASON });
      connection.getDb().prepare('UPDATE mode_declarations SET content_json = ?, content_digest = ?').run(unsorted, sha256(unsorted));
      expectCorrupt(/canonical/);
    });

    it.each([
      ['scope_json', "scope_json = '[\"elsewhere\"]'", /scope_json disagrees/],
      ['act_ids_json', "act_ids_json = '[\"scope\"]'", /act_ids_json disagrees/],
      ['situation_class', "situation_class = 'routine'", /situation_class disagrees/],
      ['waived_rule_id on a declaration', "waived_rule_id = 'rule-a'", /waived_rule_id/],
      ['recorded_at', "recorded_at = 'yesterday'", /recorded_at/],
      ['cross_check_json', "cross_check_json = '{\"nope\":1}'", /cross_check_json/],
      ['cross_check_json unknown principle status', "cross_check_json = '{\"acts\":{},\"principles\":{\"status\":\"checked\",\"entries\":[{\"principleId\":\"p-1\",\"status\":\"bad\"}]}}'", /cross_check_json/],
      ['cross_check_json forbidden key', "cross_check_json = '{\"acts\":{},\"__proto__\":{}}'", /cross_check_json/],
    ])('throws when %s disagrees with the content', (_label, assignment, detail) => {
      store.declare(declareInput());
      allowTamper();
      connection.getDb().exec(`UPDATE mode_declarations SET ${assignment}`);
      expectCorrupt(detail);
    });

    it('an invalid host_kind outside the queried host scope still fails loud through scope discovery', () => {
      store.declare(declareInput());
      allowTamper();
      connection.getDb().exec("UPDATE mode_declarations SET host_kind = 'vim'");
      expect(store.listForSession('codex', projectDir, 'session-1')).toEqual([]);
      const error = storeError(() => store.listScopesForSession('session-1'));
      expect(error.code).toBe('record_corrupt');
      expect(error.message).toMatch(/session scope row/);
    });

    it('throws when a waiver row names a different rule than its content', () => {
      store.waive(waiveInput());
      allowTamper();
      connection.getDb().exec("UPDATE mode_declarations SET waived_rule_id = 'rule-z'");
      expectCorrupt(/waived_rule_id disagrees/);
    });

    it('throws when the revision sequence has a gap', () => {
      store.declare(declareInput());
      store.waive(waiveInput());
      allowTamper();
      connection.getDb().exec('DELETE FROM mode_declarations WHERE revision = 1');
      expectCorrupt(/gap/);
    });

    it('does not hide one damaged row behind healthy ones', () => {
      store.declare(declareInput());
      store.waive(waiveInput());
      store.declare(declareInput());
      allowTamper();
      connection.getDb().exec("UPDATE mode_declarations SET content_digest = 'bad' WHERE revision = 2");
      expectCorrupt(/content_digest/);
    });
  });

  describe('countWaiversForRule', () => {
    it('counts waivers per rule and session, ignoring declarations', () => {
      store.declare(declareInput());
      store.waive(waiveInput());
      store.waive(waiveInput());
      store.waive(waiveInput({ waiver: { ruleId: 'rule-b', reason: REASON } }));
      store.waive(waiveInput({ hostSessionId: 'session-2' }));
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: 'rule-a' })).toBe(2);
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: 'rule-b' })).toBe(1);
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: 'rule-c' })).toBe(0);
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-2', ruleId: 'rule-a' })).toBe(1);
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: path.join(workspaceDir, 'other'), hostSessionId: 'session-1', ruleId: 'rule-a' })).toBe(0);
    });

    it('refuses an empty rule id', () => {
      expect(storeError(() => store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: ' ' })).code).toBe('invalid_input');
    });

    it('isolates revisions and waiver counts for the same host_session_id across hosts', () => {
      const codexDeclaration = store.declare(declareInput({ hostKind: 'codex' }));
      const openclawDeclaration = store.declare(declareInput({ hostKind: 'openclaw' }));
      expect(codexDeclaration.revision).toBe(1);
      expect(openclawDeclaration.revision).toBe(1);
      store.waive(waiveInput({ hostKind: 'codex' }));
      expect(store.countWaiversForRule({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: 'rule-a' })).toBe(1);
      expect(store.countWaiversForRule({ hostKind: 'openclaw', projectWorkspacePath: projectDir, hostSessionId: 'session-1', ruleId: 'rule-a' })).toBe(0);
      expect(store.listForSession('codex', projectDir, 'session-1')).toHaveLength(2);
      expect(store.listForSession('openclaw', projectDir, 'session-1')).toHaveLength(1);
    });

    it('waiveWithQuota writes while quota remains and atomically refuses without a row once exhausted', () => {
      const first = store.waiveWithQuota(waiveInput(), 1);
      expect(first).toMatchObject({ used: 0 });
      expect(first?.record.revision).toBe(1);
      const before = rowCount();
      expect(store.waiveWithQuota(waiveInput(), 1)).toBeNull();
      expect(rowCount()).toBe(before);
    });
  });

  describe('listRecentSessions', () => {
    it('lists sessions by latest activity with counts, and honours the limit', () => {
      store.declare(declareInput({ hostSessionId: 'old', now: new Date('2026-12-01T00:00:00.000Z') }));
      store.declare(declareInput({ hostSessionId: 'mid', hostKind: 'workbuddy', now: new Date('2026-12-02T00:00:00.000Z') }));
      store.waive(waiveInput({ hostSessionId: 'mid', hostKind: 'workbuddy', now: new Date('2026-12-02T01:00:00.000Z') }));
      store.declare(declareInput({ hostSessionId: 'new', hostKind: 'openclaw', now: new Date('2026-12-03T00:00:00.000Z') }));
      store.declare(declareInput({ hostSessionId: 'old', now: new Date('2026-12-04T00:00:00.000Z') }));
      const sessions = store.listRecentSessions(10);
      expect(sessions.map((s) => s.hostSessionId)).toEqual(['old', 'new', 'mid']);
      expect(sessions[0]).toEqual({
        projectWorkspacePath: projectDir,
        hostSessionId: 'old',
        hostKind: 'codex',
        recordCount: 2,
        latestRevision: 2,
        lastRecordedAt: '2026-12-04T00:00:00.000Z',
      });
      expect(sessions[2]).toMatchObject({ hostKind: 'workbuddy', recordCount: 2, lastRecordedAt: '2026-12-02T01:00:00.000Z' });
      expect(store.listRecentSessions(2).map((s) => s.hostSessionId)).toEqual(['old', 'new']);
    });

    it('returns an empty list for an empty store and refuses an out-of-range limit', () => {
      expect(store.listRecentSessions(5)).toEqual([]);
      expect(storeError(() => store.listRecentSessions(0)).code).toBe('invalid_input');
      expect(storeError(() => store.listRecentSessions(501)).code).toBe('invalid_input');
      expect(storeError(() => store.listRecentSessions(1.5)).code).toBe('invalid_input');
    });
  });

  describe('listProjectsForSession', () => {
    it('lists every project that holds records for the session id, first-recorded first, and no other session', () => {
      const otherProject = path.join(workspaceDir, 'other-project');
      store.declare(declareInput({ hostSessionId: 'shared', projectWorkspacePath: otherProject, now: new Date('2026-12-01T00:00:00.000Z') }));
      store.declare(declareInput({ hostSessionId: 'shared', now: new Date('2026-12-02T00:00:00.000Z') }));
      store.waive(waiveInput({ hostSessionId: 'shared', projectWorkspacePath: otherProject, now: new Date('2026-12-03T00:00:00.000Z') }));
      store.declare(declareInput({ hostSessionId: 'unrelated' }));
      expect(store.listProjectsForSession('shared')).toEqual([otherProject, projectDir]);
      expect(store.listProjectsForSession('never-recorded')).toEqual([]);
    });

    it('refuses placeholder and empty session ids', () => {
      expect(storeError(() => store.listProjectsForSession('unknown')).code).toBe('session_id_invalid');
      expect(storeError(() => store.listProjectsForSession('')).code).toBe('session_id_invalid');
    });
  });

  describe('findBySourceInvocationKey', () => {
    it('returns the stored declaration and requestDigest on hit, null on miss, and throws on malformed key', () => {
      const invocationKey = 'a'.repeat(64);
      const requestDigest = 'b'.repeat(64);
      expect(store.findBySourceInvocationKey(invocationKey)).toBeNull();
      const written = store.declare(declareInput({ source: { invocationKey, requestDigest } }));
      const found = store.findBySourceInvocationKey(invocationKey);
      expect(found).not.toBeNull();
      expect(found?.record.revision).toBe(written.revision);
      expect(found?.record.digest).toBe(written.digest);
      expect(found?.requestDigest).toBe(requestDigest);
      expect(store.findBySourceInvocationKey('f'.repeat(64))).toBeNull();
      for (const bad of ['', 'not-a-digest', 'A'.repeat(64), 'a'.repeat(63)]) {
        expect(storeError(() => store.findBySourceInvocationKey(bad)).code).toBe('invalid_input');
      }
    });
  });

  describe('inspectModeDeclarationSchemaReadiness', () => {
    it('reports ready=true for the current clean baseline schema with no legacy rows', () => {
      expect(inspectModeDeclarationSchemaReadiness(connection)).toEqual({
        ready: true,
        tableExists: true,
        missingColumns: [],
        legacyV1RowCount: 0,
      });
    });

    it('reports old-schema DB missing provenance columns as ready=false without mutating DB', () => {
      const legacyDbPath = path.join(workspaceDir, 'legacy.db');
      const legacyDb = connection.getDb();
      const rawConn = {
        getDb: () => legacyDb,
      } as unknown as SqliteConnection;
      // Recreate mode_declarations without the two new columns on a fresh file handle.
      const DatabaseCtor = legacyDb.constructor as new (file: string) => typeof legacyDb;
      const oldDb = new DatabaseCtor(legacyDbPath);
      try {
        oldDb.exec(`
          CREATE TABLE mode_declarations (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            record_kind TEXT NOT NULL,
            host_kind TEXT NOT NULL,
            project_workspace_path TEXT NOT NULL,
            host_session_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            content_json TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            act_registry_version INTEGER NOT NULL,
            actor_kind TEXT NOT NULL,
            recorded_at TEXT NOT NULL
          );
        `);
        const readiness = inspectModeDeclarationSchemaReadiness({
          getDb: () => oldDb,
        } as unknown as SqliteConnection);
        expect(readiness.ready).toBe(false);
        expect(readiness.tableExists).toBe(true);
        expect(readiness.missingColumns).toEqual(['source_invocation_key', 'source_request_digest']);
        expect(readiness.legacyV1RowCount).toBe(0);
        // Verify no mutation occurred: columns are still missing.
        const cols = oldDb.prepare('PRAGMA table_info(mode_declarations)').all() as { name: string }[];
        expect(cols.map((c) => c.name)).not.toContain('source_invocation_key');
        expect(cols.map((c) => c.name)).not.toContain('source_request_digest');
      } finally {
        oldDb.close();
        void rawConn;
      }
    });

    it('allows V2 registration beside a retired V1 row and leaves it untouched', () => {
      const v1Json = '{"acts":{"scope":{"inScope":["src/a.ts"],"outOfScope":[]}},"mode":"plan","situation":{"class":"substantial","reason":"before V2"},"version":1}';
      connection.getDb().prepare(`
        INSERT INTO mode_declarations (
          record_kind, host_kind, project_workspace_path, host_session_id, revision,
          content_json, content_digest, act_registry_version, actor_kind, recorded_at
        ) VALUES ('declaration', 'codex', ?, 'legacy-session', 1, ?, ?, 1, 'host_agent', ?)
      `).run(projectDir, v1Json, sha256(v1Json), NOW.toISOString());

      const readiness = inspectModeDeclarationSchemaReadiness(connection);
      expect(readiness.ready).toBe(true);
      expect(readiness.tableExists).toBe(true);
      expect(readiness.missingColumns).toEqual([]);
      expect(readiness.legacyV1RowCount).toBe(1);
      expect(rowCount()).toBe(1);
      expect(selectOne('SELECT content_json FROM mode_declarations').content_json).toBe(v1Json);
    });

    it.each(['{bad json', '{"version":true}', '{"version":"1"}', '{"version":3}', '{"version":null}'])(
      'does not treat malformed or unknown content %s as retired V1', (content) => {
        connection.getDb().prepare(`
          INSERT INTO mode_declarations (
            record_kind, host_kind, project_workspace_path, host_session_id, revision,
            content_json, content_digest, act_registry_version, actor_kind, recorded_at
          ) VALUES ('declaration', 'codex', ?, 'unknown-session', 1, ?, ?, 1, 'host_agent', ?)
        `).run(projectDir, content, sha256(content), NOW.toISOString());
        const readiness = inspectModeDeclarationSchemaReadiness(connection);
        expect(readiness.ready).toBe(false);
        expect(readiness.legacyV1RowCount).toBe(0);
        expect(readiness.reason).toMatch(/malformed or unsupported/);
      },
    );
  });

  describe('schema baseline', () => {
    it('refuses to repair an existing database that lacks the mode_declarations table', () => {
      connection.getDb().exec(`
        DROP TRIGGER mode_declarations_no_update;
        DROP TRIGGER mode_declarations_no_delete;
        DROP TABLE mode_declarations;
      `);
      connection.close();
      connection = new SqliteConnection(workspaceDir);
      expect(() => connection.getDb()).toThrow(/schema baseline is incompatible/);
    });
  });
});
