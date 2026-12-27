import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, CorrectionObserver } from '@principles/core/runtime';
import {
  applyCueVerdictToRecordedDetection, openClawBatchCueEvidenceRef,
  readActiveCueFeedbackStats, readCueFeedbackStats, recordCueFeedback,
  recordConversationIngestionConsent, resolveObserverConfig, resolveSharedCorrectionKeywordStoreForDetection,
  CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID,
} from '@principles/host-runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { CorrectionObserverService, runCorrectionObserverCycle } from '../../src/service/correction-observer-service.js';

describe('OpenClaw correction feedback recovery on its existing timer', () => {
  it('drains attested old labels without a pending signal or an enabled Observer, never relabels them on replay', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-observer-feedback-recovery-'));
    const stateDir = path.join(workspaceDir, '.state');
    const scope = { workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID };
    const createdAt = new Date().toISOString();
    const model = vi.spyOn(CorrectionObserver.prototype, 'run').mockRejectedValue(new Error('No model call expected'));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const cfg = { workspaceDir, stateDir, logger, config: {} };
    const read = () => readActiveCueFeedbackStats({ ...scope, hostKind: 'openclaw' });
    const raw = () => readCueFeedbackStats(scope);
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), `
version: 1
features:
  prompt: { category: core, enabled: true }
  code_tool_hook: { category: core, enabled: true }
  defer_archive: { category: core, enabled: true }
runtimeProfiles:
  openclaw.default: { type: openclaw, source: default }
internalAgents:
  defaultRuntime: openclaw.default
  agents:
    diagnostician: { enabled: true }
    dreamer: { enabled: true }
    scribe: { enabled: true }
    artificer: { enabled: true }
    philosopher: { enabled: false }
    evaluator: { enabled: false }
    rolloutReviewer: { enabled: false }
    correctionObserver: { enabled: false }
    signalCollector: { enabled: true }
`);
      expect(resolveObserverConfig(workspaceDir, 'correctionObserver').readiness).toBe('disabled');
      expect(resolveObserverConfig(workspaceDir, 'signalCollector').enabled).toBe(true);
      const db = new Database(path.join(stateDir, 'trajectory.db'));
      try {
        applyTrajectorySchemaBase(db);
        db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('fixture', createdAt, createdAt);
        const terminal = db.prepare(`INSERT INTO signal_confirmations
          (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type,
           status, resolution, created_at, resolved_at, recent_assistant_turns_json)
          VALUES (?, 'fixture', ?, ?, 'fixture', '[]', 'correction', 'rejected',
            'inbox_dismissed', ?, ?, ?)`);
        for (let n = 1; n <= 51; n++) {
          const detectionKey = 'openclaw|fixture|user_turn:' + n;
          const source = { kind: 'classifier' as const, evidenceRef: openClawBatchCueEvidenceRef(detectionKey) };
          expect(recordCueFeedback({
            ...scope, target: { id: scope.targetId, active: true }, source, verdict: 'negative',
            detection: { detectionKey, hostKind: 'openclaw', recalled: true, storeRevision: 1,
              attribution: [{ cueId: 'fixture-cue', start: 0, end: 1 }] },
          }).ok).toBe(true);
          terminal.run('queue-' + n, n, String(n), createdAt, createdAt,
            JSON.stringify({ turns: [], verdict: { confidence: 0.74, reason: 'original mid-confidence' } }));
        }
      } finally { db.close(); }
      resolveSharedCorrectionKeywordStoreForDetection(workspaceDir);
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
      expect(wctx.trajectory.countPendingSignalConfirmations()).toBe(0);
      // An unauthorized cycle must not replay historical records.
      await runCorrectionObserverCycle(wctx, logger);
      expect(raw()).toMatchObject({ ok: true, stats: { counts: { fp: 51, unknown: 0 } } });
      expect(recordConversationIngestionConsent(workspaceDir, 'openclaw', {
        decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'fixture', evidenceRef: 'fixture',
      }).ok).toBe(true);
      expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_recovery_pending' });
      vi.useFakeTimers();
      CorrectionObserverService.start(cfg as Parameters<typeof CorrectionObserverService.start>[0]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(raw()).toMatchObject({ ok: true, stats: { counts: { fp: 1, unknown: 50 } } });
      expect(read()).toMatchObject({ ok: false, reason: 'cue_feedback_recovery_pending' });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(read()).toMatchObject({ ok: true, counts: { fp: 0, tp: 0, unknown: 51 } });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(read()).toMatchObject({ ok: true, counts: { fp: 0, tp: 0, unknown: 51 } });
      expect(applyCueVerdictToRecordedDetection({
        ...scope, detectionKey: 'openclaw|fixture|user_turn:1',
        source: { kind: 'classifier', evidenceRef: openClawBatchCueEvidenceRef('openclaw|fixture|user_turn:1') },
        verdict: 'negative',
      })).toMatchObject({ ok: true, changed: false, outcome: 'unknown' });
      expect(model).not.toHaveBeenCalled();
    } finally {
      CorrectionObserverService.stop?.(cfg as Parameters<typeof CorrectionObserverService.start>[0]);
      vi.useRealTimers();
      model.mockRestore();
      WorkspaceContext.dispose(workspaceDir);
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
