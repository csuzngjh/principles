/**
 * Failure envelopes for `pd principles effectiveness` (PRI-1295): the cases
 * that produce no report at all.
 *
 * The read model is mocked here on purpose — the real path is covered by
 * principles-effectiveness.test.ts. This file pins the shell's own contract
 * (EP-03 fail loud / observable degradation, EP-04 CLI contract):
 *
 *   - every status maps to a documented exit code (ok/degraded → 0, others → 1);
 *   - a failure that yields no report goes to STDERR as one JSON envelope
 *     `{ ok:false, reason, message, nextAction }` and leaves stdout empty
 *     (cli-1-strict-json: stdout is reserved for the report);
 *   - the handler returns after failing — no later output, no throw
 *     (cli-2-exit-stops);
 *   - an unresolvable workspace never reaches the read model (cli-5).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

const mockReadPrincipleEffectiveness = vi.hoisted(() => vi.fn());
const mockResolveWorkspaceDir = vi.hoisted(() => vi.fn());

vi.mock('@principles/core/runtime', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>;
  return { ...original, readPrincipleEffectiveness: mockReadPrincipleEffectiveness };
});

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: mockResolveWorkspaceDir,
}));

import { handlePrinciplesEffectiveness } from '../../src/commands/principles-effectiveness.js';
import { unavailableFollowUp } from '../../../principles-core/src/runtime/rule-policy-follow-up.js';
import type { PrincipleEffectivenessReport } from '@principles/core/runtime';

const P1 = '11111111-1111-4111-8111-111111111111';

/** A minimal, shape-valid report; only status is varied by the cases below. */
function reportWithStatus(status: PrincipleEffectivenessReport['status']): PrincipleEffectivenessReport {
  return {
    schemaVersion: 'pd.principle-effectiveness.v1',
    readOnly: true,
    followUp: unavailableFollowUp('independent_task_scope_unavailable'),
    status,
    ...(status === 'degraded' ? { reason: 'partial_sources', nextAction: 'read missingEvidence' } : {}),
    ...(status !== 'ok' && status !== 'degraded' ? { reason: status, nextAction: 'fix the source' } : {}),
    warnings: [],
    principleId: P1,
    sources: { ledger: 'ok', stateDb: 'ok', trajectoryDb: 'ok' },
    activations: { count: 0, firstActivatedAt: null, anyCurrentlyActive: null, windows: [] },
    delivery: {
      sessionsWithPresence: 0, subagentSessionsWithPresence: 0, presenceRowsWithoutSession: 0,
      evidence: { available: true, complete: true, records: 0, byHost: {}, maxConfirmation: null },
    },
    behaviorEvidence: {
      receiptLedger: { ruleBlocked: 0, autoCorrectApplied: 0, selfReported: 0 },
      interventionLedger: {
        available: true, complete: true, runtimeVerified: 0, toolBlocked: 0, autoCorrectApplied: 0,
        agentClaimed: 0, pendingAssociation: 0, unresolvedReferences: 0,
      },
      runtimeVerifiedObserved: false,
      agentClaimedObserved: false,
    },
    sameAnchorPainRecurrence: {
      evaluated: false, windowFrom: null, count: 0, items: [], itemsTruncated: false,
      excludedBeforeActivation: 0, anchorRefs: [],
      scan: {
        tasksScanned: 0, truncated: false, unparseableDiagnosticJson: 0, anchorNotRecorded: 0,
        anchorMalformed: 0, otherAnchor: 0, invalidTimestamp: 0, incompleteCandidates: 0, timeSource: 'not_evaluated',
      },
    },
    verdict: 'insufficient_evidence',
    missingEvidence: [],
    retention: { receiptWindowDays: 90, observedFrom: null, lastObservedAt: null },
    semantics: [],
  };
}

describe('pd principles effectiveness — failure envelopes and exit-code mapping', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrWriteSpy: ReturnType<typeof vi.spyOn>;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    stderrWriteSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    mockReadPrincipleEffectiveness.mockReset();
    mockResolveWorkspaceDir.mockReset();
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrWriteSpy.mockRestore();
    process.exitCode = originalExitCode;
  });

  function stdoutText(): string {
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  function stderrText(): string {
    return stderrWriteSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  /** rc-1/rc-2: the failure envelope is parsed output — narrow it through runtime guards, never a bare cast. */
  function stderrJson(): Record<string, unknown> {
    const parsed: unknown = JSON.parse(stderrText());
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected a JSON error envelope on stderr but got: ${typeof parsed}`);
    }
    // runtime-contract-exempt: ERR-001 narrowed from unknown via typeof + Array.isArray check above (test-only helper on captured stderr)
    return parsed as Record<string, unknown>;
  }

  describe('exit-code mapping (cli-2-exit-stops)', () => {
    it.each([
      ['ok', undefined],
      ['degraded', undefined],
      ['principle_not_found', 1],
      ['source_missing', 1],
      ['source_unreadable', 1],
    ] as const)('status %s → exit code %s', async (status, expectedExitCode) => {
      mockReadPrincipleEffectiveness.mockResolvedValue(reportWithStatus(status));

      await handlePrinciplesEffectiveness({ principleId: P1, workspace: 'X:\\ws', json: true });

      expect(process.exitCode).toBe(expectedExitCode);
      // The report is the result in every case: one stdout document, nothing on stderr.
      expect(stdoutSpy.mock.calls.length).toBe(1);
      expect(stderrText()).toBe('');
      expect(JSON.parse(stdoutText())).toMatchObject({ status });
    });
  });

  it('an unresolvable workspace fails on stderr with workspace_unresolved and never calls the read model (cli-5 / cli-6)', async () => {
    mockResolveWorkspaceDir.mockImplementation(() => {
      throw new Error('No workspace directory configured.');
    });

    await handlePrinciplesEffectiveness({ principleId: P1, json: true });

    expect(mockReadPrincipleEffectiveness).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const error = stderrJson();
    expect(error).toEqual({
      ok: false,
      reason: 'workspace_unresolved',
      message: expect.stringContaining('No workspace directory configured'),
      nextAction: expect.stringContaining('-w'),
    });
  });

  it('an unexpected read error fails on stderr with read_failed; the raw exception never escapes --json (cli-2 / cli-6)', async () => {
    mockReadPrincipleEffectiveness.mockRejectedValue(new Error('disk on fire'));

    await expect(
      handlePrinciplesEffectiveness({ principleId: P1, workspace: 'X:\\ws', json: true }),
    ).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const error = stderrJson();
    expect(error).toEqual({
      ok: false,
      reason: 'read_failed',
      message: expect.stringContaining('disk on fire'),
      nextAction: expect.stringContaining('never mutates'),
    });
  });

  it('a non-Error rejection is still rendered (rc-8-safe-serialization)', async () => {
    mockReadPrincipleEffectiveness.mockRejectedValue('just a string');

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: 'X:\\ws', json: true });

    expect(process.exitCode).toBe(1);
    expect(stderrJson().message).toContain('just a string');
  });

  it('a third-party error message is rendered as a bounded preview, never verbatim at full length (rc-8 / ERR-198)', async () => {
    mockReadPrincipleEffectiveness.mockRejectedValue(new Error(`disk on fire\n${'x'.repeat(5000)}`));

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: 'X:\\ws', json: true });

    const error = stderrJson();
    const message = error.message as string;
    expect(message.startsWith('principle effectiveness read failed: disk on fire')).toBe(true);
    expect(message.length).toBeLessThanOrEqual('principle effectiveness read failed: '.length + 160);
  });

  it('passes the resolved workspace and the trimmed principle id to the read model, and nothing else', async () => {
    mockReadPrincipleEffectiveness.mockResolvedValue(reportWithStatus('ok'));
    mockResolveWorkspaceDir.mockReturnValue('Y:\\discovered');

    await handlePrinciplesEffectiveness({ principleId: `  ${P1}  `, json: false });
    expect(mockReadPrincipleEffectiveness).toHaveBeenCalledTimes(1);
    expect(mockReadPrincipleEffectiveness).toHaveBeenLastCalledWith('Y:\\discovered', P1);

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: 'relative/ws', json: false });
    expect(mockReadPrincipleEffectiveness).toHaveBeenLastCalledWith(path.resolve('relative/ws'), P1);

    expect(process.exitCode).toBeUndefined();
  });

  it('in text mode a no-report failure is two plain lines on stderr and nothing on stdout', async () => {
    mockResolveWorkspaceDir.mockImplementation(() => {
      throw new Error('No workspace directory configured.');
    });

    await handlePrinciplesEffectiveness({ principleId: P1, json: false });

    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const lines = stderrText().trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Error: workspace resolution failed: No workspace directory configured\.$/);
    expect(lines[1]).toMatch(/^Next: Pass -w <path>/);
  });
});
