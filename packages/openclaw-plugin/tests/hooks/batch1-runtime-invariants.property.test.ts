import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isCooldownActive,
  markEpisodeAsDiagnosed,
  isSharedCooldownActive,
  markSharedEpisodeAsDiagnosed,
  resetSharedCooldownForTest,
} from '../../src/hooks/trigger-cooldown-tracker.js';
import {
  patrolRecoveryEligibility,
  RECOVERY_ATTEMPT_MIN_INTERVAL_MS,
  RECOVERY_TERMINAL_RETRY_COOLDOWN_MS,
} from '../../src/openclaw-worker.js';
import {
  extractOpenclawReceipt,
  attemptPainReceiptFallback,
  painReceiptFallbackDiagnostic,
  OPENCLAW_PAIN_SUBMIT_TOOL_NAME,
} from '../../src/hooks/pain-receipt-fallback.js';

describe('Batch 1 Property Invariants — Cooldown, Clock Rollback, Patrol Convergence & Receipt Fallback', () => {
  beforeEach(() => {
    resetSharedCooldownForTest();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    resetSharedCooldownForTest();
    vi.restoreAllMocks();
  });

  describe('Invariant 2b: trigger-cooldown-tracker bounded memory & clock rollback resilience', () => {
    it('clock rollback (now < lastDiagnosedAt) never leaves cooldown permanently active', () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
          fc.integer({ min: 1, max: 86_400_000 }),
          (initialNow, rollbackDeltaMs) => {
            const map = new Map<string, number>();
            const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(initialNow);
            try {
              markEpisodeAsDiagnosed('owner_reported', 'sess-clock', 'hash-1', map, '/ws/clock');
              expect(isCooldownActive('owner_reported', 'sess-clock', 'hash-1', map, '/ws/clock')).toBe(true);

              // System clock rolls back
              nowSpy.mockReturnValue(initialNow - rollbackDeltaMs);
              expect(isCooldownActive('owner_reported', 'sess-clock', 'hash-1', map, '/ws/clock')).toBe(false);
            } finally {
              nowSpy.mockRestore();
            }
          },
        ),
        { numRuns: 40 },
      );
    });

    it('bounds cooldown map size under unbounded distinct episodes', () => {
      const map = new Map<string, number>();
      const total = 2500;
      for (let i = 0; i < total; i++) {
        markEpisodeAsDiagnosed('tool_failure', `sess-${i}`, `hash-${i}`, map, `/ws/${i % 4}`);
      }
      expect(map.size).toBeLessThanOrEqual(2048);
    });
  });

  describe('Invariant 3a: trigger-cooldown-tracker strict multi-workspace isolation', () => {
    it('same (source, sessionId, errorHash) in different workspaces does not cross-trigger cooldown', () => {
      const segArb = fc.stringMatching(/^[a-z0-9]{2,8}$/);
      fc.assert(
        fc.property(segArb, segArb, segArb, segArb, (wsASeg, wsBSeg, sid, hash) => {
          fc.pre(wsASeg !== wsBSeg);
          resetSharedCooldownForTest();
          const wsA = path.resolve(os.tmpdir(), `pd-cd-a-${wsASeg}`);
          const wsB = path.resolve(os.tmpdir(), `pd-cd-b-${wsBSeg}`);

          markSharedEpisodeAsDiagnosed('owner_reported', sid, hash, wsA);
          expect(isSharedCooldownActive('owner_reported', sid, hash, wsA)).toBe(true);
          expect(isSharedCooldownActive('owner_reported', sid, hash, wsB)).toBe(false);

          // Equivalent path spelling of wsA (slash / case / trailing sep on Windows) shares cooldown
          const wsAVariant = process.platform === 'win32'
            ? `${wsA.replace(/\\/g, '/').toUpperCase()}/`
            : `${wsA}/`;
          expect(isSharedCooldownActive('owner_reported', sid, hash, wsAVariant)).toBe(true);
        }),
        { numRuns: 30 },
      );
    });

    it('does not suffer delimiter collisions when sessionId or errorHash contains colons (e.g. OpenClaw session keys)', () => {
      const map = new Map<string, number>();
      markEpisodeAsDiagnosed('src', 'agent:main:a', 'b', map, '/ws/one');
      expect(isCooldownActive('src', 'agent:main', 'a:b', map, '/ws/one')).toBe(false);
      expect(isCooldownActive('src', 'agent:main:a', 'b', map, undefined)).toBe(false);
      markEpisodeAsDiagnosed('src', 'agent:main:a', 'b', map, undefined);
      expect(isCooldownActive('src', 'agent:main:a', 'b', map, 'default')).toBe(false);
    });
  });

  describe('Invariant 4: Bounded recovery patrol eligibility & receipt fallback idempotency (ERR-229)', () => {
    it('patrolRecoveryEligibility preserves permanent terminal states, spacing, cooldown retry, and clock rollback safety', () => {
      const permanentReasonArb = fc.constantFrom(
        'unrecoverable_no_correlation',
        'binding_anchor_not_found',
        'binding_conflict',
        'session_not_in_host_transcript',
      );

      fc.assert(
        fc.property(
          permanentReasonArb,
          fc.integer({ min: 0, max: 10 }),
          fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
          fc.integer({ min: -86_400_000, max: 10 * 86_400_000 }),
          (reason, attempts, lastMs, deltaMs) => {
            const res = patrolRecoveryEligibility(
              { attempts, lastAttemptAt: new Date(lastMs).toISOString(), terminalReason: reason },
              lastMs + deltaMs,
            );
            expect(res).toEqual({ eligible: false, reason: 'terminal_permanent' });
          },
        ),
        { numRuns: 50 },
      );

      // Budget exhausted: waits during [0, cooldown), eligible at >= cooldown, and never deadlocked on clock rollback
      fc.assert(
        fc.property(
          fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
          fc.integer({ min: 0, max: RECOVERY_TERMINAL_RETRY_COOLDOWN_MS - 1 }),
          fc.integer({ min: 0, max: 86_400_000 }),
          (lastMs, withinCooldown, afterCooldown) => {
            const prior = {
              attempts: 3,
              lastAttemptAt: new Date(lastMs).toISOString(),
              terminalReason: 'recovery_budget_exhausted',
            };
            expect(patrolRecoveryEligibility(prior, lastMs + withinCooldown)).toEqual({
              eligible: false,
              reason: 'terminal_cooldown_wait',
            });
            expect(patrolRecoveryEligibility(prior, lastMs + RECOVERY_TERMINAL_RETRY_COOLDOWN_MS + afterCooldown)).toEqual({
              eligible: true,
              cooldownRetry: true,
            });
            // Clock rollback must not deadlock cooldown retry
            expect(patrolRecoveryEligibility(prior, lastMs - 10_000)).toEqual({
              eligible: true,
              cooldownRetry: true,
            });
          },
        ),
        { numRuns: 50 },
      );

      // Non-terminal spacing: waits during [0, minInterval), eligible at >= minInterval, never deadlocked on rollback
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 2 }),
          fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
          fc.integer({ min: 0, max: RECOVERY_ATTEMPT_MIN_INTERVAL_MS - 1 }),
          (attempts, lastMs, withinInterval) => {
            const prior = {
              attempts,
              lastAttemptAt: new Date(lastMs).toISOString(),
              terminalReason: null,
            };
            expect(patrolRecoveryEligibility(prior, lastMs + withinInterval)).toEqual({
              eligible: false,
              reason: 'attempt_spacing_wait',
            });
            expect(patrolRecoveryEligibility(prior, lastMs + RECOVERY_ATTEMPT_MIN_INTERVAL_MS)).toEqual({
              eligible: true,
              cooldownRetry: false,
            });
            expect(patrolRecoveryEligibility(prior, lastMs - 5_000)).toEqual({
              eligible: true,
              cooldownRetry: false,
            });
          },
        ),
        { numRuns: 40 },
      );
    });

    it('extractOpenclawReceipt never throws on arbitrary adversarial envelopes and is deterministic', () => {
      fc.assert(
        fc.property(fc.anything(), (arbitraryInput) => {
          const r1 = extractOpenclawReceipt(arbitraryInput);
          const r2 = extractOpenclawReceipt(arbitraryInput);
          expect(r1).toEqual(r2);
          if (!r1.ok) {
            expect(typeof r1.reasonCode).toBe('string');
            expect(r1.reasonCode.length).toBeGreaterThan(0);
          }
        }),
        { numRuns: 100 },
      );
    });

    it('attemptPainReceiptFallback is strictly idempotent on repeated invocations with noisy/duplicate envelopes', async () => {
      const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-inv4-receipt-'));
      try {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(OPENCLAW_PAIN_SUBMIT_TOOL_NAME, 'other_tool', 'pd_submit_pain'),
            fc.option(fc.stringMatching(/^[a-z0-9_-]{1,16}$/), { nil: undefined }),
            fc.option(fc.stringMatching(/^[a-z0-9_-]{1,16}$/), { nil: undefined }),
            fc.boolean(),
            async (toolName, sessionId, toolCallId, minimalMetadataGranted) => {
              const input = {
                workspaceDir: wsDir,
                toolName,
                toolResult: {
                  details: { mcpServer: 'pd-recall', mcpTool: 'pd_submit_pain' },
                  content: [{ type: 'text', text: JSON.stringify({ status: 'refused', error: { code: 'invalid' } }) }],
                },
                identity: { sessionId, toolCallId },
                minimalMetadataGranted,
              };
              const first = await attemptPainReceiptFallback(input);
              const second = await attemptPainReceiptFallback(input);
              expect(second).toEqual(first);
              // Diagnostic formatting is also deterministic and single-line
              const diag = painReceiptFallbackDiagnostic(first);
              if (diag !== null) {
                expect(diag).not.toContain('\n');
              }
            },
          ),
          { numRuns: 30 },
        );
      } finally {
        fs.rmSync(wsDir, { recursive: true, force: true });
      }
    });
  });
});
