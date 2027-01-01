/**
 * SPEC-PD-LAB-CORE-10 v0.3 §6.2 — research send gate + budget ledger
 * acceptance (V13 调用覆盖 / V14 硬上限 / V15 崩溃窗口 / V16 权限变化).
 *
 * All tests are offline: the "wire" is a deterministic in-process fetch; the
 * ledger lives in a throwaway temp dir. This is WP5 evidence layer 2's unit
 * half — the real-chain net-denied drill composes these at the ab harness.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequestBudget } from '../../request-budget.js';
import { type ResearchSendBinding } from '../../request-budget-contracts.js';
import { createResearchSendGateFetch } from '../research-send-gate.js';

function fxDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-research-send-gate-'));
}

const JUDGE_MODEL = { provider: 'zai', modelId: 'glm-5.3', version: '2026-01-01' };
const ENDPOINT = 'https://api.example.com/v1/chat';

function binding(overrides: Partial<ResearchSendBinding> = {}): ResearchSendBinding {
  return {
    batchId: 'batch-1',
    role: 'judge',
    purpose: 'judge-calibration-r1',
    model: JUDGE_MODEL,
    endpoint: ENDPOINT,
    window: {
      effectiveAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
    decisionRefs: ['D2-test-1'],
    costMicrosMax: 100,
    ...overrides,
  };
}

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}

function gate(input: Parameters<typeof createResearchSendGateFetch>[0]) {
  return createResearchSendGateFetch(input);
}

// ---------------------------------------------------------------------------
// V13 — 调用覆盖: one reservation + one send per physical attempt
// ---------------------------------------------------------------------------

describe('research send gate — per-attempt coverage', () => {
  it('every call reserves exactly one attempt and settles sent on a response', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 10, costCapMicros: 1000, roleCaps: { judge: 5 } });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    const response = await fetch(ENDPOINT, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(1);
    const snap = budget.snapshot();
    expect(snap.spent).toBe(1);
    const [claim] = snap.claims;
    expect(claim).toBeDefined();
    expect(claim?.attemptId).toMatch(/^attempt-/);
    expect(claim?.role).toBe('judge');
    expect(claim?.model).toEqual(JUDGE_MODEL);
    expect(claim?.endpoint).toBe(ENDPOINT);
    expect(claim?.outcome).toMatchObject({ status: 'sent', httpStatus: 200 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a redirect response is settled failed and NEVER followed', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x' } }));
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'REDIRECT_REFUSED' });
    expect(inner).toHaveBeenCalledTimes(1); // no follow-up send
    expect(budget.snapshot().claims[0]?.outcome).toMatchObject({ status: 'failed', httpStatus: 302 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a target other than the authorized endpoint is refused with zero sends', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await expect(fetch('https://other.example.com/v1/chat', { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'ENDPOINT_REFUSED' });
    expect(inner).not.toHaveBeenCalled();
    expect(budget.snapshot().spent).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('CLI logical steps are recorded but never charged; each physical attempt charges', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 10 });
    const step = budget.recordStep({ purpose: 'calibration-call-1' });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner, parentStepId: step.stepId });
    await fetch(ENDPOINT, { method: 'POST' });
    await fetch(ENDPOINT, { method: 'POST' });
    const snap = budget.snapshot();
    expect(snap.spent).toBe(2); // two physical attempts, not one CLI step
    expect(snap.steps).toHaveLength(1);
    expect(snap.claims.every(c => c.parentStepId === step.stepId)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// V14 — 硬上限: shared cap, role sub-limits, non-https refusal
// ---------------------------------------------------------------------------

describe('research send gate — hard caps', () => {
  it('the shared cap stops the next attempt with zero sends', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 1 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await fetch(ENDPOINT, { method: 'POST' });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'REQUEST_BUDGET_EXHAUSTED' });
    expect(inner).toHaveBeenCalledTimes(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a role sub-limit refuses while the shared cap still has room', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 10, roleCaps: { judge: 1 } });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await fetch(ENDPOINT, { method: 'POST' });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'ROLE_BUDGET_EXHAUSTED' });
    // a different role still fits under the shared cap
    const other = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json') });
    const aux = other.claimAttempt({ role: 'aux', model: JUDGE_MODEL, endpoint: ENDPOINT, costMicros: 1 });
    expect(aux.ok).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a non-https endpoint is refused before any reservation', () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const verdict = budget.claimAttempt({ role: 'judge', model: JUDGE_MODEL, endpoint: 'http://api.example.com', costMicros: 1 });
    if (verdict.ok !== false) throw new Error('expected ENDPOINT_REFUSED');
    expect(verdict.reasonCode).toBe('ENDPOINT_REFUSED');
    expect(budget.snapshot().spent).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// V15 — 崩溃窗口: durable reservations, no refund, corrupted ledger quarantines
// ---------------------------------------------------------------------------

describe('research send gate — crash windows', () => {
  it('a reservation made before a crash survives restart and is never refunded', async () => {
    const dir = fxDir();
    const ledgerPath = path.join(dir, 'ledger.json');
    const budgetA = createRequestBudget({ ledgerPath, requestCap: 3 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget: budgetA, binding: binding(), innerFetch: inner });
    await fetch(ENDPOINT, { method: 'POST' });
    // "crash": a brand-new client attaches to the same durable ledger
    const budgetB = createRequestBudget({ ledgerPath, requestCap: 3 });
    expect(budgetB.spent()).toBe(1);
    const settled = budgetB.snapshot().claims[0]?.outcome;
    expect(settled).toMatchObject({ status: 'sent' });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an unknown outcome (network error) keeps the reservation; settle is one-shot', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 2 });
    const inner = vi.fn(async () => { throw new Error('ECONNRESET mid-flight'); });
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'ATTEMPT_OUTCOME_UNKNOWN' });
    const snap = budget.snapshot();
    expect(snap.spent).toBe(1);
    const [firstClaim] = snap.claims;
    expect(firstClaim?.outcome).toMatchObject({ status: 'unknown' });
    const settle = budget.settleAttempt({ claimId: firstClaim?.claimId ?? '', status: 'sent' });
    if (settle.ok !== false) throw new Error('expected kept-not-applied refusal');
    expect(settle.reasonCode).toBe('ATTEMPT_ALREADY_SETTLED');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a corrupted ledger is quarantined loudly, never rewritten or re-created', () => {
    const dir = fxDir();
    const ledgerPath = path.join(dir, 'ledger.json');
    createRequestBudget({ ledgerPath, requestCap: 2 });
    fs.writeFileSync(ledgerPath, '{not json', 'utf8');
    expect(() => createRequestBudget({ ledgerPath, requestCap: 2 })).toThrow(/not valid JSON.*quarantine/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a swapped ledger generation (different createdAt) refuses mid-flight claims', () => {
    const dir = fxDir();
    const ledgerPath = path.join(dir, 'ledger.json');
    const budgetA = createRequestBudget({ ledgerPath, requestCap: 2 });
    // replace the file with a foreign generation
    fs.writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 'pd-lab-request-budget-ledger.v1', requestCap: 2, spent: 0, claims: [], createdAt: '1999-01-01T00:00:00Z' }), 'utf8');
    expect(() => budgetA.claim({ purpose: 'x' })).toThrow('BUDGET_LEDGER_CHANGED');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// V16 — 权限变化: revocation freshness, window expiry, emergency stop
// ---------------------------------------------------------------------------

describe('research send gate — authorization changes mid-run', () => {
  function revocationRegistry(dir: string, entries: unknown[]): string {
    const registryPath = path.join(dir, 'decision-revocations.json');
    fs.writeFileSync(registryPath, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries }), 'utf8');
    return registryPath;
  }

  it('a revocation written between attempts stops the next send with zero egress', async () => {
    const dir = fxDir();
    const registryPath = revocationRegistry(dir, []);
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner, revocationRegistryPath: registryPath });
    await fetch(ENDPOINT, { method: 'POST' });
    // the Owner withdraws D2 mid-run
    fs.writeFileSync(registryPath, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries: [{ decisionId: 'D2-test-1', revokedAt: new Date().toISOString(), reason: 'owner-withdrawal' }] }), 'utf8');
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'DECISION_REVOKED' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(budget.snapshot().spent).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an unreadable or malformed revocation registry refuses every send', async () => {
    const dir = fxDir();
    const registryPath = path.join(dir, 'decision-revocations.json');
    fs.writeFileSync(registryPath, '{broken', 'utf8');
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner, revocationRegistryPath: registryPath });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'REVOCATION_REGISTRY_UNREADABLE' });
    expect(inner).not.toHaveBeenCalled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an expired authorization window refuses with zero sends', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({
      budget,
      binding: binding({ window: { effectiveAt: '2026-01-01T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z' } }),
      innerFetch: inner,
      now: () => new Date('2026-12-19T00:00:00Z'),
    });
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'AUTHORIZATION_WINDOW_EXPIRED' });
    expect(inner).not.toHaveBeenCalled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an emergency stop blocks the next send but never rewrites settled history', async () => {
    const dir = fxDir();
    const budget = createRequestBudget({ ledgerPath: path.join(dir, 'ledger.json'), requestCap: 5 });
    const inner = vi.fn(async () => okResponse());
    const fetch = gate({ budget, binding: binding(), innerFetch: inner });
    await fetch(ENDPOINT, { method: 'POST' });
    const stop = budget.requestEmergencyStop({ reason: 'owner-requested pause' });
    expect(stop.ok).toBe(true);
    const second = budget.requestEmergencyStop({ reason: 'different reason' });
    expect(second.ok).toBe(false); // kept-not-applied
    await expect(fetch(ENDPOINT, { method: 'POST' })).rejects.toMatchObject({ reasonCode: 'EMERGENCY_STOP_ACTIVE' });
    expect(inner).toHaveBeenCalledTimes(1);
    const snap = budget.snapshot();
    expect(snap.spent).toBe(1);
    expect(snap.claims[0]?.outcome).toMatchObject({ status: 'sent' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
