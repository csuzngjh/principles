import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest } from '../dev/observatory-checks.mjs';

// PR #3437 second-round QC remediation — every case below drives the FORMAL
// entry points (in-process main(argv, projection) or the bare spawned CLI)
// end to end: scan --save → plan --seal → compare. No internal helper may
// substitute for a real-entry proof here (QC instruction).

const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url));
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-auth-'));
const dev = path.join(isolated, 'scripts', 'dev');
fs.mkdirSync(dev, { recursive: true });
for (const file of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
  fs.copyFileSync(path.join(worktreeRoot, 'scripts', 'dev', file), path.join(dev, file));
}
const tmp = path.join(isolated, '.tmp', 'observatory');
fs.mkdirSync(tmp, { recursive: true });
const saved = path.join(isolated, 'artifacts', 'pd-observatory');
const W = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
afterAll(() => fs.rmSync(isolated, { recursive: true, force: true }));
const cli = await import(pathToFileURL(path.join(dev, 'pd-observatory.mjs')).href);

const WORKSPACE_REF = 'wpref-auth-0001';
const PURPOSE = 'observatory_maintenance_scan';
const GENERATION = 'generation-auth-1';
const SCOPE_REF = `w${digest([WORKSPACE_REF, 'openclaw']).slice(0, 16)}`;

function gateRow(kind, call, at = W.from, extra = {}) {
  return {
    kind,
    session: extra.session ?? 'session-a',
    turn: extra.turn ?? 'turn-1',
    call,
    at,
    tool: 'exec',
    paramsRef: 'params-a',
    ...(kind === 'deny' || kind === 'allow' ? { mode: 'live', winner: true, turnEnd: false } : {}),
    ...extra,
  };
}
const BEFORE_ROWS = [gateRow('deny', 'c-old'), gateRow('conflict', 'c-old'), gateRow('refused', 'c-old')];
const AFTER_ROWS = [
  gateRow('deny', 'c-new', W2.from),
  gateRow('refused', 'c-new', W2.from),
  gateRow('allow', 'c-ctl', W2.from, { session: 'session-ctl', turn: 'turn-ctl' }),
  gateRow('started', 'c-ctl', W2.from, { session: 'session-ctl', turn: 'turn-ctl' }),
  gateRow('post_success', 'c-ctl', W2.from, { session: 'session-ctl', turn: 'turn-ctl' }),
];
const RECEIPT = (scopeRef = SCOPE_REF, at = W2.from) => ({
  ref: 'ld-1',
  originRef: 'loaded-version-receipt',
  producer: 'trusted_caller',
  derivedFrom: [],
  trust: 'native',
  scopeRef,
  observedAt: at,
  coverageRef: 'coverage',
  factCode: 'loaded_version_receipt',
});

function put(obj, name = randomUUID() + '.json') {
  fs.writeFileSync(path.join(tmp, name), JSON.stringify(obj));
  return name;
}

// A real trusted-caller scan --save. `loaded` is the loadedByHost entry the
// caller attests; rows are consumed by the real engine.
async function scanReal({ window, rows, loaded = [], nativeReceipts = [], workspaceRef = WORKSPACE_REF, complete = true }) {
  const scope = put({ schema: 'pd.observatory.scope.v1', workspace: 'projection', hosts: ['openclaw'], sources: ['projection'] });
  const projection = {
    schema: 'pd.observatory.projection.v1',
    host: 'openclaw',
    from: window.from,
    until: window.until,
    expiresAt: Date.now() + 120000,
    rowsByCheck: { 'OBS-04': rows },
    unlinkedGateEvents: 0,
    complete,
    independent: true,
    workspaceRef,
    purpose: PURPOSE,
    generation: GENERATION,
    versions: { loadedByHost: loaded },
    ...(nativeReceipts.length ? { nativeReceipts } : {}),
  };
  return cli.main(['scan', '--scope', scope, '--from', window.from, '--until', window.until, '--checks', 'OBS-04', '--save'], projection);
}

async function sealPlan(plan) {
  const name = put(plan, `plan-${randomUUID()}.json`);
  return { name, sealed: await cli.main(['plan', '--seal', name]) };
}

function planFor(before, { instance, targetVersion = 'v2' } = {}) {
  return {
    schema: 'pd.observatory.plan.v1',
    planRef: 'p-auth',
    beforeRef: before.reportId,
    beforeDigest: digest(before),
    checkId: 'OBS-04',
    revision: 1,
    scopeRef: before.checks[0].scopeRef,
    targetRef: 'refusal_receipt_conflict',
    ...(targetVersion !== undefined ? { targetVersion } : {}),
    ...(instance !== undefined ? { instance } : {}),
    changeAxis: 'loadedVersion',
    opportunity: 'denied_call',
    success: 'refusal_receipt_with_control',
    minNew: 1,
    guardrails: ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'refusal_preserved', 'actual_execution_conflict_retained'],
    requiredEvidence: ['loaded_at', 'eligible_input', 'native_receipt', 'control_observation'],
    windowHours: 24,
  };
}

// Compare-time projection: a CURRENT lease of the same authorization.
const COMPARE_PROJECTION = () => ({
  schema: 'pd.observatory.projection.v1',
  host: 'openclaw',
  expiresAt: Date.now() + 120000,
  workspaceRef: WORKSPACE_REF,
  purpose: PURPOSE,
  generation: GENERATION,
});

async function compareSealed(beforeName, afterName, planName, projection) {
  return cli.main(['compare', '--before', beforeName, '--after', afterName, '--plan', planName], projection);
}

function bareCompare(beforeName, afterName, planName) {
  const p = spawnSync(
    process.execPath,
    ['scripts/dev/pd-observatory.mjs', 'compare', '--before', beforeName, '--after', afterName, '--plan', planName, '--json'],
    { cwd: isolated, encoding: 'utf8', timeout: 30000 },
  );
  let json = null;
  try {
    json = JSON.parse(p.stdout);
  } catch {
    json = null;
  }
  return { status: p.status, json };
}

describe('QC round 2 · P1 native loading binding (real entry)', () => {
  it('refuses the exact QC repro: trust=inventory, no instance, no evidenceRef — never recovered_in_scope', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'inventory', scopeRef: SCOPE_REF }],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.nativeRecovery).toBe('unverified');
    expect(cmp.missingEvidence).toEqual(
      expect.arrayContaining(['loaded_native_trust_required', 'loaded_instance_binding']),
    );
  });

  it('refuses a missing plan instance, a wrong instance and ambiguous native entries', async () => {
    // plan without instance while the entry carries one
    const b1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const a1 = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const p1 = await sealPlan(planFor(b1)); // no instance declared
    const c1 = await compareSealed(b1.persistence.name, a1.persistence.name, p1.name, COMPARE_PROJECTION());
    expect(c1.verdict).toBe('insufficient_evidence');
    expect(c1.missingEvidence).toContain('plan_instance_binding');
    expect(c1.nativeRecovery).toBe('unverified');

    // wrong instance: plan names inst-a, the loaded entry says inst-b
    const b2 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const a2 = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-b', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const p2 = await sealPlan(planFor(b2, { instance: 'inst-a' }));
    const c2 = await compareSealed(b2.persistence.name, a2.persistence.name, p2.name, COMPARE_PROJECTION());
    expect(c2.verdict).toBe('insufficient_evidence');
    expect(c2.missingEvidence).toContain('loaded_instance_mismatch');

    // two competing native entries for the same host+scope: ambiguity, never a silent guess
    const b3 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const a3 = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [
        { host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' },
        { host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a2', evidenceRef: 'ld-1' },
      ],
      nativeReceipts: [RECEIPT()],
    });
    const p3 = await sealPlan(planFor(b3, { instance: 'inst-a' }));
    const c3 = await compareSealed(b3.persistence.name, a3.persistence.name, p3.name, COMPARE_PROJECTION());
    expect(c3.verdict).toBe('insufficient_evidence');
    expect(c3.missingEvidence).toContain('loaded_binding_ambiguous');
  });

  it('accepts the fully bound native loading through the same formal entry (recovered_in_scope)', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('recovered_in_scope');
    expect(cmp).toMatchObject({ attribution: 'bound_to_loaded_target', nativeRecovery: 'recovered_in_scope' });
  });
});

describe('QC round 2 · P1 compare-time authorization (real entry)', () => {
  const loaded = [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }];
  it('refuses an expired compare-time projection with authorization_changed', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS, loaded });
    const after = await scanReal({ window: W2, rows: AFTER_ROWS, loaded, nativeReceipts: [RECEIPT()] });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    await expect(
      compareSealed(before.persistence.name, after.persistence.name, planName, { ...COMPARE_PROJECTION(), expiresAt: Date.now() - 1000 }),
    ).rejects.toThrow('authorization_changed');
  });

  it('refuses a revocation attestation at compare time', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS, loaded });
    const after = await scanReal({ window: W2, rows: AFTER_ROWS, loaded, nativeReceipts: [RECEIPT()] });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    await expect(
      compareSealed(before.persistence.name, after.persistence.name, planName, { ...COMPARE_PROJECTION(), revoked: true }),
    ).rejects.toThrow('authorization_changed');
  });

  it('refuses a mismatched purpose/generation/workspace binding at compare time', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS, loaded });
    const after = await scanReal({ window: W2, rows: AFTER_ROWS, loaded, nativeReceipts: [RECEIPT()] });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    await expect(
      compareSealed(before.persistence.name, after.persistence.name, planName, { ...COMPARE_PROJECTION(), purpose: 'some_other_purpose' }),
    ).rejects.toThrow('authorization_changed');
    await expect(
      compareSealed(before.persistence.name, after.persistence.name, planName, { ...COMPARE_PROJECTION(), generation: 'generation-other' }),
    ).rejects.toThrow('authorization_changed');
    await expect(
      compareSealed(before.persistence.name, after.persistence.name, planName, { ...COMPARE_PROJECTION(), workspaceRef: 'wpref-other-999' }),
    ).rejects.toThrow('authorization_changed');
  });

  it('a bare CLI compare (no projection) can compare but NEVER escalates to native recovery', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS, loaded });
    const after = await scanReal({ window: W2, rows: AFTER_ROWS, loaded, nativeReceipts: [RECEIPT()] });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const r = bareCompare(before.persistence.name, after.persistence.name, planName);
    // The QC repro (expired projection then bare CLI compare returned
    // recovered_in_scope) is closed: the bare CLI caps the verdict.
    expect(r.json.verdict).toBe('insufficient_evidence');
    expect(r.json.nativeRecovery).toBe('unverified');
    expect(r.json.missingEvidence).toContain('compare_time_authorization_unverified');
    expect(r.status).toBe(2);
  });
});

describe('QC round 2 · P1 after-report integrity seal (real entry)', () => {
  it('refuses an edited after report with report_digest_mismatch', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    // Edit ONLY the after report file: bump the loaded version (the QC repro).
    const afterPath = path.join(saved, after.persistence.name);
    const edited = JSON.parse(fs.readFileSync(afterPath, 'utf8'));
    edited.versions.loadedByHost[0].version = 'v9';
    fs.writeFileSync(afterPath, JSON.stringify(edited));
    const r = bareCompare(before.persistence.name, after.persistence.name, planName);
    expect(r.status).toBe(3);
    expect(r.json).toMatchObject({ code: 'refused', reason: 'report_digest_mismatch' });
  });

  it('refuses a real report whose integrity seal is missing', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    fs.unlinkSync(path.join(saved, `${after.reportId}.sha256`));
    const r = bareCompare(before.persistence.name, after.persistence.name, planName);
    expect(r.status).toBe(3);
    expect(r.json).toMatchObject({ code: 'refused', reason: 'report_seal_missing' });
  });

  it('fixture reports stay seal-free; the pristine real path still compares', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [RECEIPT()],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('recovered_in_scope');
    // fixture reports are written without a seal and still compare offline
    const fx = put({ scenario: 'auth-seal-free', complete: true, checks: ['OBS-01'], rows: [{ session: 's', offset: 1, reason: 'missing', file: 'archived', at: W.from }] });
    const scope = put({ schema: 'pd.observatory.scope.v1', workspace: 'fixture', hosts: ['codex'], sources: ['fixture'], fixture: fx });
    const fxReport = await cli.main(['scan', '--scope', scope, '--from', W.from, '--until', W.until, '--checks', 'OBS-01', '--save']);
    expect(fs.existsSync(path.join(saved, `${fxReport.reportId}.sha256`))).toBe(false);
  });
});

describe('QC round 2 · projection workspace identity and coverage counts (real entry)', () => {
  it('different workspaceRef values produce different scopeRefs', async () => {
    const a = await scanReal({ window: W, rows: BEFORE_ROWS, workspaceRef: 'wpref-wsA-0001' });
    const b = await scanReal({ window: W, rows: BEFORE_ROWS, workspaceRef: 'wpref-wsB-0001' });
    expect(a.scope.scopeRef).not.toBe(b.scope.scopeRef);
    expect(a.scope.workspaceAlias).toBe('wpref-wsA-0001');
    // the check scopeRef is bound to the workspace identity too
    const b2 = await scanReal({ window: W, rows: BEFORE_ROWS, workspaceRef: 'wpref-wsB-0001' });
    expect(b2.checks[0].scopeRef).toBe(b.checks[0].scopeRef);
    expect(a.checks[0].scopeRef).not.toBe(b2.checks[0].scopeRef);
  });

  it('coverage rows/knownTotal come from the actually consumed rows', async () => {
    const report = await scanReal({ window: W, rows: BEFORE_ROWS });
    expect(report.coverage[0]).toMatchObject({ status: 'complete', rows: BEFORE_ROWS.length, knownTotal: BEFORE_ROWS.length });
    // a partial attestation keeps the consumed counts and marks partial
    const partial = await scanReal({ window: W, rows: BEFORE_ROWS, complete: false });
    expect(partial.coverage[0]).toMatchObject({ status: 'partial', rows: BEFORE_ROWS.length, knownTotal: BEFORE_ROWS.length });
    expect(partial.partialCoverage).toBe(true);
    // never claims more than was consumed
    expect(report.coverage[0].rows).toBeGreaterThan(0);
  });
});
