import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import type { ActivationStatusRecord } from '../activation-types.js';

const mockDb = {
  prepare: vi.fn(),
  exec: vi.fn(),
};

const mockConnection = {
  getDb: vi.fn(() => mockDb),
} as unknown as SqliteConnection;

describe('SqliteActivationStateStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getActivationStatus', () => {
    it('returns null when no activation exists for idempotency key', async () => {
      const mockGet = vi.fn().mockReturnValue(undefined);
      mockDb.prepare.mockReturnValue({ get: mockGet });

      const store = new SqliteActivationStateStore(mockConnection);
      const result = await store.getActivationStatus('art-001::prompt');

      expect(result).toBeNull();
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('SELECT'));
      expect(mockGet).toHaveBeenCalledWith('art-001::prompt');
    });

    it('returns activation record when exists', async () => {
      const mockGet = vi.fn().mockReturnValue({
        activation_id: 'act_001',
        idempotency_key: 'art-001::prompt',
        artifact_id: 'art-001',
        channel: 'prompt',
        action: 'prompt_activate',
        target_ref: 'ledger://P_001',
        activated_at: '2026-05-17T00:00:00.000Z',
        deactivated_at: null,
      });
      mockDb.prepare.mockReturnValue({ get: mockGet });

      const store = new SqliteActivationStateStore(mockConnection);
      const result = await store.getActivationStatus('art-001::prompt');

      expect(result).toEqual({
        activationId: 'act_001',
        idempotencyKey: 'art-001::prompt',
        artifactId: 'art-001',
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: 'ledger://P_001',
        activatedAt: '2026-05-17T00:00:00.000Z',
        promotedAt: null,
        deactivatedAt: null,
      });
    });

    it('returns activation record for defer_archive channel', async () => {
      const mockGet = vi.fn().mockReturnValue({
        activation_id: 'act_002',
        idempotency_key: 'art-002::defer_archive',
        artifact_id: 'art-002',
        channel: 'defer_archive',
        action: 'defer_archive',
        target_ref: 'ledger://P_002#archived',
        activated_at: '2026-05-17T01:00:00.000Z',
        deactivated_at: null,
      });
      mockDb.prepare.mockReturnValue({ get: mockGet });

      const store = new SqliteActivationStateStore(mockConnection);
      const result = await store.getActivationStatus('art-002::defer_archive');

      expect(result).toEqual({
        activationId: 'act_002',
        idempotencyKey: 'art-002::defer_archive',
        artifactId: 'art-002',
        channel: 'defer_archive',
        action: 'defer_archive',
        targetRef: 'ledger://P_002#archived',
        activatedAt: '2026-05-17T01:00:00.000Z',
        promotedAt: null,
        deactivatedAt: null,
      });
    });
  });

  describe('listPromptActivations', () => {
    it('SQL query includes deactivated_at IS NULL filter by default', async () => {
      const mockAll = vi.fn().mockReturnValue([]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      await store.listPromptActivations();

      expect(mockDb.prepare).toHaveBeenCalledWith(
        expect.stringContaining('deactivated_at IS NULL'),
      );
    });

    it('includeDeactivated=true omits the deactivated_at IS NULL filter (P2 #5 fix)', async () => {
      const mockAll = vi.fn().mockReturnValue([]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      await store.listPromptActivations(true);

      const [sqlCall] = mockDb.prepare.mock.calls;
      const sql = sqlCall ? String(sqlCall) : '';
      expect(sql).toContain("channel = 'prompt'");
      expect(sql).not.toContain('deactivated_at IS NULL');
    });

    it('PRI-904: prompt queries tie-break equal activated_at by activation_id ASC (stable ring base order)', async () => {
      const mockAll = vi.fn().mockReturnValue([]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      await store.listPromptActivations();
      await store.listPromptActivations(true);

      const sqls = mockDb.prepare.mock.calls.map((c) => String(c));
      for (const sql of sqls) {
        expect(sql).toContain('ORDER BY activated_at ASC, activation_id ASC');
      }
    });
  });

  describe('listCodeToolHookActivations', () => {
    it('SQL query filters by code_tool_hook channel and deactivated_at IS NULL by default', async () => {
      const mockAll = vi.fn().mockReturnValue([]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      await store.listCodeToolHookActivations();

      expect(mockDb.prepare).toHaveBeenCalledWith(
        expect.stringContaining("channel = 'code_tool_hook'"),
      );
      expect(mockDb.prepare).toHaveBeenCalledWith(
        expect.stringContaining('deactivated_at IS NULL'),
      );
    });

    it('includeDeactivated=true omits the deactivated_at IS NULL filter (P2 #5 fix)', async () => {
      const mockAll = vi.fn().mockReturnValue([]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      await store.listCodeToolHookActivations(true);

      const [sqlCall] = mockDb.prepare.mock.calls;
      const sql = sqlCall ? String(sqlCall) : '';
      expect(sql).toContain("channel = 'code_tool_hook'");
      expect(sql).not.toContain('deactivated_at IS NULL');
    });

    it('returns mapped ActivationStatusRecord for code_tool_hook rows', async () => {
      const mockAll = vi.fn().mockReturnValue([{
        activation_id: 'act_code_001',
        idempotency_key: 'art-rule-001::code_tool_hook',
        artifact_id: 'art-rule-001',
        channel: 'code_tool_hook',
        action: 'code_tool_hook_shadow_activate',
        target_ref: 'impl://rule-001',
        activated_at: '2026-06-17T00:00:00.000Z',
        deactivated_at: null,
      }]);
      mockDb.prepare.mockReturnValue({ all: mockAll });

      const store = new SqliteActivationStateStore(mockConnection);
      const result = await store.listCodeToolHookActivations();

      expect(result).toHaveLength(1);
      const [first] = result;
      if (!first) {
        throw new Error('Expected one code_tool_hook activation record');
      }
      expect(first.channel).toBe('code_tool_hook');
      expect(first.activationId).toBe('act_code_001');
      expect(first.artifactId).toBe('art-rule-001');
    });
  });

  describe('recordActivation', () => {
    function mockActivationWriteQueries() {
      const mockRun = vi.fn();
      const artifactExists = vi.fn().mockReturnValue({ exists: 1 });
      const artifactContent = vi.fn().mockReturnValue({ content_json: '{}' });
      const receiptLookup = vi.fn().mockReturnValue(undefined);
      mockDb.prepare.mockImplementation((sql: string) => {
        if (sql.includes('SELECT 1 FROM pi_artifacts')) return { get: artifactExists };
        if (sql.includes('SELECT content_json FROM pi_artifacts')) return { get: artifactContent };
        if (sql.includes('FROM sqlite_master')) return { get: vi.fn().mockReturnValue({ exists: 1 }) };
        if (sql.includes('FROM source_rule_review_receipts')) return { get: receiptLookup };
        if (sql.includes('INSERT OR REPLACE INTO activations')) return { run: mockRun };
        throw new Error('Unexpected activation query in fixture: ' + sql);
      });
      return { mockRun, artifactContent, receiptLookup };
    }

    it('inserts activation record with INSERT OR REPLACE', async () => {
      const { mockRun, artifactContent, receiptLookup } = mockActivationWriteQueries();

      const record: ActivationStatusRecord = {
        activationId: 'act_001',
        idempotencyKey: 'art-001::prompt',
        artifactId: 'art-001',
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: 'ledger://P_001',
        activatedAt: '2026-05-17T00:00:00.000Z',
        deactivatedAt: null,
      };

      const store = new SqliteActivationStateStore(mockConnection);
      await store.recordActivation(record);

      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT OR REPLACE'));
      expect(artifactContent).toHaveBeenCalledWith('art-001');
      expect(receiptLookup).toHaveBeenCalledWith('art-001');
      expect(mockRun).toHaveBeenCalledWith(
        'act_001',
        'art-001::prompt',
        'art-001',
        'prompt',
        'prompt_activate',
        'ledger://P_001',
        '2026-05-17T00:00:00.000Z',
        null,
        null,
      );
    });

    it('handles different channel types correctly', async () => {
      const { mockRun, artifactContent, receiptLookup } = mockActivationWriteQueries();

      const record: ActivationStatusRecord = {
        activationId: 'act_003',
        idempotencyKey: 'art-003::defer_archive',
        artifactId: 'art-003',
        channel: 'defer_archive',
        action: 'defer_archive',
        targetRef: 'ledger://P_003#archived',
        activatedAt: '2026-05-17T02:00:00.000Z',
        deactivatedAt: null,
      };

      const store = new SqliteActivationStateStore(mockConnection);
      await store.recordActivation(record);

      expect(artifactContent).toHaveBeenCalledWith('art-003');
      expect(receiptLookup).toHaveBeenCalledWith('art-003');
      expect(mockRun).toHaveBeenCalledWith(
        'act_003',
        'art-003::defer_archive',
        'art-003',
        'defer_archive',
        'defer_archive',
        'ledger://P_003#archived',
        '2026-05-17T02:00:00.000Z',
        null,
        null,
      );
    });
    it('does not bypass a recorded machine rule when the artifact envelope has no stamp', async () => {
      const { mockRun, receiptLookup } = mockActivationWriteQueries();
      receiptLookup.mockReturnValue({ exists: 1 });
      const store = new SqliteActivationStateStore(mockConnection);
      await expect(store.recordActivation({
        activationId: 'act-machine', idempotencyKey: 'art-machine::code_tool_hook', artifactId: 'art-machine',
        channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'ledger://P_001',
        activatedAt: '2026-05-17T02:00:00.000Z', deactivatedAt: null,
      })).rejects.toThrow('machine_source_rule_requires_verified_shadow_decision');
      expect(receiptLookup).toHaveBeenCalledWith('art-machine');
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockDb.exec).toHaveBeenCalledWith('ROLLBACK');
    });
  });

  describe('promoteActivation', () => {
    it('atomically promotes only an active code_tool_hook shadow activation', async () => {
      const mockRun = vi.fn().mockReturnValue({ changes: 1 });
      const mockGet = vi.fn().mockReturnValue({ cnt: 1 });
      mockDb.prepare.mockImplementation((sql: string) => {
        if (sql.includes('COUNT(*)')) return { get: mockGet };
        return { run: mockRun };
      });
      const store = new SqliteActivationStateStore(mockConnection);

      const promoted = await store.promoteActivation('act_code_001', '2026-06-29T00:00:00.000Z');

      expect(promoted).toBe(true);
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("action = 'code_tool_hook_shadow_activate'"));
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("SET action = 'code_tool_hook_live_activate'"));
      expect(mockRun).toHaveBeenCalledWith('2026-06-29T00:00:00.000Z', 'act_code_001');
      // PR #1122 fix: COUNT guard + UPDATE run inside a single IMMEDIATE transaction.
      expect(mockDb.exec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(mockDb.exec).toHaveBeenCalledWith('COMMIT');
    });

    it('returns false when the activation is not an active shadow activation', async () => {
      const mockGet = vi.fn().mockReturnValue({ cnt: 0 });
      const mockRun = vi.fn().mockReturnValue({ changes: 0 });
      mockDb.prepare.mockImplementation((sql: string) => {
        if (sql.includes('COUNT(*)')) return { get: mockGet };
        return { run: mockRun };
      });
      const store = new SqliteActivationStateStore(mockConnection);

      await expect(store.promoteActivation('act_code_001', '2026-06-29T00:00:00.000Z')).resolves.toBe(false);
      // UPDATE should not be called when COUNT guard returns 0
      expect(mockRun).not.toHaveBeenCalled();
      // Empty-result path still commits the transaction cleanly (no ROLLBACK).
      expect(mockDb.exec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(mockDb.exec).toHaveBeenCalledWith('COMMIT');
      expect(mockDb.exec).not.toHaveBeenCalledWith('ROLLBACK');
    });

    it('throws when multiple shadow activations share the same activation_id', async () => {
      const mockGet = vi.fn().mockReturnValue({ cnt: 2 });
      mockDb.prepare.mockImplementation((sql: string) => {
        if (sql.includes('COUNT(*)')) return { get: mockGet };
        return { run: vi.fn() };
      });
      const store = new SqliteActivationStateStore(mockConnection);

      await expect(
        store.promoteActivation('act_code_001', '2026-06-29T00:00:00.000Z'),
      ).rejects.toThrow(/refused: 2 shadow activations share activation_id/);
      // Duplicate-detection path rolls back the transaction.
      expect(mockDb.exec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(mockDb.exec).toHaveBeenCalledWith('ROLLBACK');
    });

    it('throws when UPDATE affects != 1 rows (TOCTOU detection inside transaction)', async () => {
      // Simulate a concurrent insert sneaking in between COUNT and UPDATE:
      // COUNT sees 1 row, but UPDATE matches 2 rows (changes=2). The post-
      // UPDATE row-count check must fail loud and roll back the transaction.
      const mockGet = vi.fn().mockReturnValue({ cnt: 1 });
      const mockRun = vi.fn().mockReturnValue({ changes: 2 });
      mockDb.prepare.mockImplementation((sql: string) => {
        if (sql.includes('COUNT(*)')) return { get: mockGet };
        return { run: mockRun };
      });
      const store = new SqliteActivationStateStore(mockConnection);

      await expect(
        store.promoteActivation('act_code_001', '2026-06-29T00:00:00.000Z'),
      ).rejects.toThrow(/expected to update 1 row, updated 2/);
      expect(mockDb.exec).toHaveBeenCalledWith('BEGIN IMMEDIATE');
      expect(mockDb.exec).toHaveBeenCalledWith('ROLLBACK');
      expect(mockDb.exec).not.toHaveBeenCalledWith('COMMIT');
    });
  });
});

describe('SqliteActivationStateStore listPromptActivations — PRI-904 deterministic tie-break (real SQLite)', () => {
  it('identical activated_at rows return in activation_id ASC order regardless of insertion order (T9)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pri904-tie-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
      const connection = new SqliteConnection({ workspaceDir: tmpDir });
      const store = new SqliteActivationStateStore(connection);
      const artifactStore = new SqlitePIArtifactStore(connection);
      const tie = '2026-09-22T16:01:19.111Z';
      const ids = ['act_zz', 'act_mm', 'act_aa', 'act_bb'];
      for (const id of ids) {
        await artifactStore.upsertArtifact({
          artifactId: `art-${id}`, artifactKind: 'principle', sourceTaskId: `task-${id}`,
          lineageArtifactIds: [], validationStatus: 'validated',
          contentJson: JSON.stringify({ principleId: id, text: `text ${id}` }),
          createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
        });
      }
      const record = (activationId: string, activatedAt: string): ActivationStatusRecord => ({
        activationId,
        idempotencyKey: `art-${activationId}::prompt`,
        artifactId: `art-${activationId}`,
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: `ledger://P_${activationId}`,
        activatedAt,
        promotedAt: null,
        deactivatedAt: null,
      });
      // Insert out of id order; the query must still return ASC.
      await store.recordActivation(record('act_zz', tie));
      await store.recordActivation(record('act_mm', tie));
      await store.recordActivation(record('act_aa', tie));
      await store.recordActivation(record('act_bb', '2026-09-18T00:00:00.000Z'));

      const listed = await store.listPromptActivations();
      expect(listed.map((r) => r.activationId)).toEqual(['act_bb', 'act_aa', 'act_mm', 'act_zz']);
      connection.close();
    } finally {
      // Best-effort teardown per the test temp lifecycle SPEC — the managed
      // .pd-test-temp root reclaims leftovers at the next run on Windows.
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* EPERM while SQLite handle drains */ }
    }
  });
});
