import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { recordObservationOpportunity } from '@principles/core/runtime/forward-evidence';
import { openSqliteDatabase } from '../src/workspace-database.js';
import { describe, expect, it } from 'vitest';
import { observeForwardTurnClose } from '../src/forward-observation.js';

function computeWorkspaceDigest(workspaceDir: string): string {
  const real = fs.realpathSync.native(path.resolve(workspaceDir));
  const normalized = real.split(path.sep).join('/').replace(/\/+$/, '');
  const canonical = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-v02-perf-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-v02-perf-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  return dir;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

describe('forward observation v0.2 openclaw close & perf (S1)', () => {
  it('writes openclaw_stop_candidate when observeForwardTurnClose is called with hostKind=openclaw on an authorized workspace', () => {
    const workspaceDir = createTempWorkspace();
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    let oppId = '';
    try {
      fs.writeFileSync(
        path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
        `${JSON.stringify({
          schema: 'pd-forward-observation-authorization.v4',
          synthetic: true,
          scope: 'synthetic_fixture',
          nonce: forwardFixtureNonce,
          expiresAt: '2099-01-01T00:00:00.000Z',
          workspaceDigest: computeWorkspaceDigest(workspaceDir),
        }, null, 2)}\n`,
      );

      const db = openSqliteDatabase(dbPath, { busyTimeoutMs: 100, wal: false });
      try {
        applyTrajectorySchemaBase(db);
        const opp = recordObservationOpportunity(db, {
          hostKind: 'openclaw',
          sessionId: 'oc-sess-1',
          turnId: 'oc-turn-1',
          toolCallId: 'oc-call-1',
          openClawPre: {
            sessionId: 'oc-sess-1',
            runId: 'oc-turn-1',
            toolCallId: 'oc-call-1',
          },
          toolName: 'Read',
          params: { file_path: 'README.md' },
          preReceivedAt: '2026-01-01T00:00:00.000Z',
        });
        oppId = opp.opportunityId;
      } finally {
        db.close();
      }

      const warnings = observeForwardTurnClose({
        workspaceDir,
        hostKind: 'openclaw',
        sessionId: 'oc-sess-1',
        turnId: 'oc-turn-1',
      });
      expect(warnings).toEqual([]);

      const verifyDb = openSqliteDatabase(dbPath, { busyTimeoutMs: 100, wal: false });
      try {
        const row = verifyDb.prepare('SELECT close_state, close_evidence_kind FROM observation_opportunities WHERE opportunity_id = ?').get(oppId) as { close_state?: string; close_evidence_kind?: string } | undefined;
        expect(row?.close_state).toBe('INDETERMINATE');
        expect(row?.close_evidence_kind).toBe('openclaw_stop_candidate');
      } finally {
        verifyDb.close();
      }
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('TC-04: 100 paired baseline vs unauthorized/miss observeForwardTurnClose runs add <= 20ms p95 overhead with no side effects', () => {
    const workspaceDir = createTempWorkspace();
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const samples = 100;
    const baselineMs: number[] = [];
    const enabledMs: number[] = [];
    const deltaMs: number[] = [];

    try {
      // Paired warm-up + 100 runs on an unauthorized workspace (no auth file => fail-closed fast path).
      for (let i = 0; i < samples; i += 1) {
        const t0 = performance.now();
        // Baseline: original gate no-op check
        const gateResult = { allowed: true, reason: 'unchanged' };
        const t1 = performance.now();
        baselineMs.push(t1 - t0);

        const t2 = performance.now();
        const warnings = observeForwardTurnClose({
          workspaceDir,
          hostKind: 'openclaw',
          sessionId: `sess-miss-${i}`,
          turnId: `turn-miss-${i}`,
        });
        const t3 = performance.now();
        enabledMs.push(t3 - t2);
        deltaMs.push((t3 - t2) - (t1 - t0));

        expect(warnings).toEqual([]);
        expect(gateResult).toEqual({ allowed: true, reason: 'unchanged' });
      }

      // No trajectory.db should be created on unauthorized fast path.
      expect(fs.existsSync(dbPath)).toBe(false);

      const sortedBase = [...baselineMs].sort((a, b) => a - b);
      const sortedEnabled = [...enabledMs].sort((a, b) => a - b);
      const sortedDelta = [...deltaMs].sort((a, b) => a - b);

      const stats = {
        baseline: {
          p50: Number(percentile(sortedBase, 50).toFixed(4)),
          p95: Number(percentile(sortedBase, 95).toFixed(4)),
          max: Number(Math.max(...sortedBase).toFixed(4)),
        },
        enabled: {
          p50: Number(percentile(sortedEnabled, 50).toFixed(4)),
          p95: Number(percentile(sortedEnabled, 95).toFixed(4)),
          max: Number(Math.max(...sortedEnabled).toFixed(4)),
        },
        delta: {
          p50: Number(percentile(sortedDelta, 50).toFixed(4)),
          p95: Number(percentile(sortedDelta, 95).toFixed(4)),
          max: Number(Math.max(...sortedDelta).toFixed(4)),
        },
      };

      console.info(`[TC-04 perf n=${samples}] ${JSON.stringify(stats)}`);
      expect(stats.delta.p95).toBeLessThanOrEqual(20);
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
