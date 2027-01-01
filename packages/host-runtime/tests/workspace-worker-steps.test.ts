import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  ensureGovernanceSchema,
  readSignalHealth,
  runWorkerCorrectionObserverTail,
  runWorkerIdleTurnAuditStep,
  runWorkerStage2CorrectionStep,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-worker-steps-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const dbPath = resolveTrajectoryDbPath(dir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    applyTrajectorySchemaBase(db);
    ensureGovernanceSchema(db);
  } finally {
    db.close();
  }
  const state = new SqliteConnection(dir);
  state.getDb();
  state.close();
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace-worker-steps', () => {
  describe('runWorkerStage2CorrectionStep', () => {
    it('marks classifier disabled when stage2Classifier is explicitly null', async () => {
      const workspaceDir = makeTempWorkspace();
      const report = await runWorkerStage2CorrectionStep({
        workspaceDir,
        stage2Classifier: null,
        enableContextDeferral: false,
      });

      expect(report.ok).toBe(true);
      expect(report.classifier).toBe('disabled');
      expect(report.claimed).toBe(0);
    });

    it('marks classifier used when an explicit stage2Classifier is supplied', async () => {
      const workspaceDir = makeTempWorkspace();
      const classify = vi.fn(async () => null);
      const report = await runWorkerStage2CorrectionStep({
        workspaceDir,
        stage2Classifier: classify,
        enableContextDeferral: true,
        aggregateBudgetMs: 5_000,
        now: new Date('2027-01-01T00:00:00.000Z'),
      });

      expect(report.ok).toBe(true);
      expect(report.classifier).toBe('used');
      expect(classify).not.toHaveBeenCalled();
    });

    it('resolves workspace classifier when stage2Classifier is omitted', async () => {
      const workspaceDir = makeTempWorkspace();
      const report = await runWorkerStage2CorrectionStep({
        workspaceDir,
        enableContextDeferral: false,
      });

      expect(report.ok).toBe(true);
      expect(['disabled', 'unavailable']).toContain(report.classifier);
    });
  });

  describe('runWorkerIdleTurnAuditStep', () => {
    it('skips cleanly without emitting unavailable event when idleTurnAuditor is explicitly null', async () => {
      const workspaceDir = makeTempWorkspace();
      const emitEvent = vi.fn();

      const report = await runWorkerIdleTurnAuditStep({
        workspaceDir,
        idleTurnAuditor: null,
        emitEvent,
      });

      expect(report.ok).toBe(true);
      expect(report.auditedSessions).toBe(0);
      expect(report.skippedReason).toBe('llm_not_configured');
      expect(emitEvent).not.toHaveBeenCalled();
    });

    it('emits IDLE_AUDIT_AUDITOR_UNAVAILABLE when workspace auditor cannot be resolved', async () => {
      const workspaceDir = makeTempWorkspace();
      const emitEvent = vi.fn();

      const report = await runWorkerIdleTurnAuditStep({
        workspaceDir,
        emitEvent,
      });

      expect(report.ok).toBe(true);
      expect(report.auditedSessions).toBe(0);
      expect(report.skippedReason).toMatch(/^llm_not_configured:/);
      expect(emitEvent).toHaveBeenCalledWith(
        'IDLE_AUDIT_AUDITOR_UNAVAILABLE',
        expect.stringContaining('"readiness"'),
      );
    });
  });

  describe('runWorkerCorrectionObserverTail', () => {
    it('completes cleanly without throwing when workspace observer is not configured', async () => {
      const workspaceDir = makeTempWorkspace();

      await expect(runWorkerCorrectionObserverTail({
        workspaceDir,
        hostKind: 'codex',
        now: new Date('2027-01-01T00:00:00.000Z'),
      })).resolves.toBeUndefined();
    });

    it('isolates unexpected exceptions and increments observerConsecutiveFailures', async () => {
      const workspaceDir = makeTempWorkspace();
      const throwingLogger = {
        debug: () => {
          throw new Error('logger failure');
        },
        info: () => {
          throw new Error('logger failure');
        },
        warn: () => {
          throw new Error('logger failure');
        },
      };

      await expect(runWorkerCorrectionObserverTail({
        workspaceDir,
        hostKind: 'workbuddy',
        logger: throwingLogger,
      })).resolves.toBeUndefined();

      const health = readSignalHealth(path.join(workspaceDir, '.state'));
      expect(health?.observerConsecutiveFailures).toBe(1);
    });
  });
});
