// SPEC-PD-LAB-CORE-10 v0.3 §6.1 — V17 校准权限: the pre-qualification
// calibration send path. Proves (a) calibration runs BEFORE qualification
// without any T6 input, (b) only the authorized judge model/set/batch
// combination sends, (c) a judge ticket cannot send a generator model and
// vice versa, (d) calibration spends count into the same shared ledger so
// qualification recomputation sees them, (e) stop/revocation/withdrawal
// semantics match sendQualifiedRequest.
import { describe, expect, it, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRequestBudget } = require('@principles/core/runtime/request-budget') as {
  createRequestBudget: typeof import('@principles/core/runtime/request-budget')['createRequestBudget'];
};
const { sendCalibrationRequest, assertRevocationsFresh } = require('../dev/pd-lab/research-send-authorization.mjs') as {
  sendCalibrationRequest: (input: Record<string, unknown>) => Record<string, unknown> & { ok: boolean };
  assertRevocationsFresh: (registryPath: string, refs: string[]) => void;
};

it('reads the shipped decision registry before any real capture or send', () => {
  assertRevocationsFresh(require.resolve('../dev/pd-lab/decision-revocations.json'), []);
});

let tempRoot: string;
beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-calib-auth-'));
});
afterAll(() => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* temp best effort */ }
});

const JUDGE_MODEL = { provider: 'zai', modelId: 'glm-5.3-judge', version: '2026-12-01' };
const GEN_MODEL = { provider: 'zai', modelId: 'glm-5.3-generator', version: '2026-12-01' };
const ENDPOINT = 'https://api.example.com/v1/chat';
const CAL_SET_SHA = createHash('sha256').update('calibration-set-v1').digest('hex');

function calibrationAuthorization(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'owner-decision',
    scope: 'calibration',
    approved: true,
    decidedBy: 'owner',
    decidedAt: '2026-12-18T00:00:00Z',
    decisionId: 'D2-CAL-1',
    purpose: 'judge-calibration-r1',
    effectiveAt: '2026-12-18T00:00:00Z',
    expiresAt: '2027-01-31T00:00:00Z',
    judgeModel: JUDGE_MODEL,
    endpoint: ENDPOINT,
    maxCostMicros: 500,
    calibrationSetSha256: CAL_SET_SHA,
    batchId: 'batch-core10-r1',
    ...overrides,
  };
}

function binding(overrides: Record<string, unknown> = {}) {
  return {
    batchId: 'batch-core10-r1',
    purpose: 'judge-calibration-r1',
    calibrationSetSha256: CAL_SET_SHA,
    ...overrides,
  };
}

describe('sendCalibrationRequest — V17 校准权限', () => {
  it('sends pre-qualification: NO T6 input, NO D2-D6 decisions — only the calibration authorization', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'ledger.json'), requestCap: 10, costCapMicros: 5000, roleCaps: { calibration: 2, judge: 5 } });
    let sends = 0;
    const result = sendCalibrationRequest({
      authorization: calibrationAuthorization(),
      binding: binding(),
      model: JUDGE_MODEL,
      budget,
      sendOnce: () => { sends += 1; return { status: 'sent', httpStatus: 200 }; },
    });
    expect(result.ok).toBe(true);
    expect(sends).toBe(1);
    const snap = budget.snapshot();
    expect(snap.spent).toBe(1);
    const [claim] = snap.claims;
    expect(claim?.role).toBe('calibration');
    expect(claim?.attemptId).toMatch(/^attempt-/);
    expect(claim?.outcome).toMatchObject({ status: 'sent', httpStatus: 200 });
    // calibration spends share the approved total so the qualification
    // recomputation can see them (v0.3 §6.1 校准计入总额)
    expect(budget.remaining()).toBe(9);
  });

  it('refuses when the model is not exactly the authorized judge model (a judge ticket cannot send a generator)', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l2.json'), requestCap: 5 });
    const result = sendCalibrationRequest({
      authorization: calibrationAuthorization(),
      binding: binding(),
      model: GEN_MODEL,
      budget,
      sendOnce: () => ({ status: 'sent' }),
    });
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('CALIBRATION_MODEL_MISMATCH');
    expect(budget.snapshot().spent).toBe(0);
  });

  it('refuses a binding that does not match the authorized batch/purpose/calibration set', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l3.json'), requestCap: 5 });
    for (const [patch, code] of [
      [binding({ batchId: 'other-batch' }), 'CALIBRATION_BINDING_MISMATCH'],
      [binding({ purpose: 'formal-generation' }), 'CALIBRATION_BINDING_MISMATCH'],
      [binding({ calibrationSetSha256: 'f'.repeat(64) }), 'CALIBRATION_BINDING_MISMATCH'],
    ] as const) {
      const result = sendCalibrationRequest({
        authorization: calibrationAuthorization(),
        binding: patch,
        model: JUDGE_MODEL,
        budget,
        sendOnce: () => ({ status: 'sent' }),
      });
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe(code);
    }
    expect(budget.snapshot().spent).toBe(0);
  });

  it('refuses an expired window, a withdrawn flag, or a malformed authorization', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l4.json'), requestCap: 5 });
    for (const patch of [
      { expiresAt: '2026-12-18T12:00:00Z' },
      { withdrawn: true },
      { scope: 'd6' },
      { approved: false },
    ]) {
      const result = sendCalibrationRequest({
        authorization: calibrationAuthorization(patch),
        binding: binding(),
        model: JUDGE_MODEL,
        budget,
        sendOnce: () => ({ status: 'sent' }),
      });
      expect(result.ok).toBe(false);
      expect(String(result.reasonCode)).toMatch(/^CALIBRATION_/);
    }
    expect(budget.snapshot().spent).toBe(0);
  });

  it('counts against role sub-limits and the shared cap', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l5.json'), requestCap: 10, roleCaps: { calibration: 1 } });
    const send = { sendOnce: () => ({ status: 'sent' }) };
    const first = sendCalibrationRequest({ authorization: calibrationAuthorization(), binding: binding(), model: JUDGE_MODEL, budget, ...send });
    expect(first.ok).toBe(true);
    const second = sendCalibrationRequest({ authorization: calibrationAuthorization(), binding: binding(), model: JUDGE_MODEL, budget, ...send });
    expect(second.ok).toBe(false);
    expect(second.reasonCode).toBe('ROLE_BUDGET_EXHAUSTED');
  });

  it('an emergency stop blocks the calibration send with zero egress', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l6.json'), requestCap: 5 });
    budget.requestEmergencyStop({ reason: 'drill' });
    let sends = 0;
    const result = sendCalibrationRequest({
      authorization: calibrationAuthorization(),
      binding: binding(),
      model: JUDGE_MODEL,
      budget,
      sendOnce: () => { sends += 1; return { status: 'sent' }; },
    });
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('EMERGENCY_STOP_ACTIVE');
    expect(sends).toBe(0);
  });

  it('a revoked calibration decision is caught by the fresh registry re-read before any send', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l7.json'), requestCap: 5 });
    const registryPath = path.join(tempRoot, 'decision-revocations.json');
    fs.writeFileSync(registryPath, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries: [{ decisionId: 'D2-CAL-1', revokedAt: new Date().toISOString(), reason: 'owner-withdrawal' }] }), 'utf8');
    let sends = 0;
    expect(() => sendCalibrationRequest({
      authorization: calibrationAuthorization(),
      binding: binding(),
      model: JUDGE_MODEL,
      budget,
      revocationRegistryPath: registryPath,
      sendOnce: () => { sends += 1; return { status: 'sent' }; },
    })).toThrow(/D2-CAL-1 was revoked/);
    expect(sends).toBe(0);
    expect(budget.snapshot().spent).toBe(0);
  });

  it('an unknown send outcome settles unknown and keeps the reservation', () => {
    const budget = createRequestBudget({ ledgerPath: path.join(tempRoot, 'l8.json'), requestCap: 5 });
    expect(() => sendCalibrationRequest({
      authorization: calibrationAuthorization(),
      binding: binding(),
      model: JUDGE_MODEL,
      budget,
      sendOnce: () => { throw new Error('timeout without response'); },
    })).toThrow('timeout without response');
    const [claim] = budget.snapshot().claims;
    expect(claim?.outcome).toMatchObject({ status: 'unknown' });
  });

  it('assertRevocationsFresh accepts the empty baseline registry', () => {
    const registryPath = path.join(tempRoot, 'registry.json');
    fs.writeFileSync(registryPath, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries: [] }), 'utf8');
    expect(() => assertRevocationsFresh(registryPath, ['D2-CAL-1'])).not.toThrow();
  });
});
