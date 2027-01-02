import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest, LIMITS } from '../dev/observatory-checks.mjs';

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
// must stay strictly before the real wall clock (windowOf refuses future windows)
const W3 = { from: '2027-01-01T23:00:00.000Z', until: '2027-01-02T04:00:00.000Z' };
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
const RECEIPT = (scopeRef = SCOPE_REF, at = W2.from, binding = {}) => ({
  ref: 'ld-1',
  originRef: 'loaded-version-receipt',
  producer: 'trusted_caller',
  derivedFrom: [],
  trust: 'native',
  scopeRef,
  observedAt: at,
  coverageRef: 'coverage',
  factCode: 'loaded_version_receipt',
  // R4 binding contract: a receipt binds the exact host, instance and version
  // it proves (override via `binding` for negative cases).
  host: 'openclaw',
  instance: 'inst-a',
  version: 'v2',
  ...binding,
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

  it.each(['openclaw_gateway_native_log', 'codex_host_hook_timing_log', 'workbuddy_host_hook_executor_log'])('does not accept an old sealed heuristic load receipt from %s', async producer => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2, rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' }],
      nativeReceipts: [{ ...RECEIPT(), producer }],
    });
    const plan = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, plan.name, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_binding_unverified');
    // This suite also exercises bounded retention; don't leave these fixtures
    // frozen by plans in its shared synthetic directory.
    for (const name of [plan.name, plan.name.replace(/\.json$/, '.sha256')]) fs.unlinkSync(path.join(tmp, name));
    for (const { reportId } of [before, after]) {
      for (const ext of ['.json', '.sha256']) fs.unlinkSync(path.join(saved, reportId + ext));
    }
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

// ── QC round 3 ───────────────────────────────────────────────────────────────

describe('QC round 3 · P1 loading receipt business semantics (real entry)', () => {
  const loaded = (evidenceRef = 'ld-1') => [
    { host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef },
  ];
  const run = async ({ nativeReceipts }) => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({ window: W2, rows: AFTER_ROWS, loaded: loaded(), nativeReceipts });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    return compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
  };

  it('refuses a receipt whose scopeRef differs from the loading entry (never recovered_in_scope)', async () => {
    const cmp = await run({ nativeReceipts: [RECEIPT('wother-scope-000000000')] });
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.nativeRecovery).toBe('unverified');
    expect(cmp.missingEvidence).toContain('loaded_receipt_scope_mismatch');
  });

  it('refuses a receipt whose factCode is a business event (tool_post)', async () => {
    const cmp = await run({
      nativeReceipts: [{ ...RECEIPT(), factCode: 'tool_post' }],
    });
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_event_mismatch');
  });

  it('refuses a stale 2020 receipt: load-time skew is bounded', async () => {
    const cmp = await run({ nativeReceipts: [RECEIPT(SCOPE_REF, '2020-01-01T00:00:00.000Z')] });
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_stale');
  });

  it('refuses when the receipt is gone and evidenceRef points at a refusal_confirmed evidence entry', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      // the loading entry points at a native business event (refusal_confirmed)
      // instead of a version-loading receipt — a refusal is not a load.
      loaded: [{ host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'rc-bus1' }],
      nativeReceipts: [{ ...RECEIPT(), ref: 'rc-bus1', factCode: 'refusal_confirmed' }],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_event_mismatch');
    expect(cmp.missingEvidence).not.toContain('loaded_native_evidence_receipt');
  });

  it('refuses a receipt shared by two loadedByHost entries (evidence uniqueness)', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      // one native (the candidate) + one inventory entry reusing the same
      // receipt: not ambiguous (only one native candidate) but the receipt is
      // no longer unique evidence of ONE loading event.
      loaded: [
        { host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance: 'inst-a', evidenceRef: 'ld-1' },
        { host: 'openclaw', version: 'v2', loadedAt: W2.from, trust: 'inventory', scopeRef: SCOPE_REF, instance: 'inst-b', evidenceRef: 'ld-1' },
      ],
      nativeReceipts: [RECEIPT()],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_shared');
  });

  it('a receipt with the exact load time, scope and loading factCode still recovers (positive control)', async () => {
    const cmp = await run({ nativeReceipts: [RECEIPT(SCOPE_REF, W2.from)] });
    expect(cmp.verdict).toBe('recovered_in_scope');
  });
});

describe('QC round 3 · P1 scan --prior shares the compare trust boundary (real entry)', () => {
  async function scanWithPrior({ window, rows, prior, generation = GENERATION }) {
    const scope = put({ schema: 'pd.observatory.scope.v1', workspace: 'projection', hosts: ['openclaw'], sources: ['projection'] });
    const projection = {
      schema: 'pd.observatory.projection.v1',
      host: 'openclaw',
      from: window.from,
      until: window.until,
      expiresAt: Date.now() + 120000,
      rowsByCheck: { 'OBS-04': rows },
      unlinkedGateEvents: 0,
      complete: true,
      independent: true,
      workspaceRef: WORKSPACE_REF,
      purpose: PURPOSE,
      generation,
    };
    const args = ['scan', '--scope', scope, '--from', window.from, '--until', window.until, '--checks', 'OBS-04', '--save'];
    for (const p of prior ?? []) args.push('--prior', p);
    return cli.main(args, projection);
  }

  it('refuses a prior from another authorization generation with authorization_changed', async () => {
    const p1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    await expect(
      scanWithPrior({ window: W2, rows: AFTER_ROWS, prior: [p1.persistence.name], generation: 'generation-auth-2' }),
    ).rejects.toThrow('authorization_changed');
    // the cross-generation prior was never consumed: no new report was saved
  });

  it('refuses a prior whose integrity seal is missing with report_seal_missing', async () => {
    const p1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    fs.unlinkSync(path.join(saved, `${p1.reportId}.sha256`));
    await expect(scanWithPrior({ window: W2, rows: AFTER_ROWS, prior: [p1.persistence.name] })).rejects.toThrow(
      'report_seal_missing',
    );
  });

  it('a same-generation sealed prior is still consumed and produces trend deltas (positive control)', async () => {
    const p1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const r2 = await scanWithPrior({ window: W2, rows: AFTER_ROWS, prior: [p1.persistence.name] });
    expect(r2.sourceKind).toBe('real');
    expect(r2.reportId).toBeTruthy();
    expect(r2.diff).toBeTruthy();
  });
});

describe('QC round 3 · P2 retention removes the seal with the report (real entry)', () => {
  it('an evicted real report loses BOTH the json and its seal; missing seals are tolerated', async () => {
    const old1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const fresh = await scanReal({ window: W2, rows: AFTER_ROWS });
    const oldPath = path.join(saved, old1.persistence.name);
    const oldSeal = path.join(saved, `${old1.reportId}.sha256`);
    expect(fs.existsSync(oldSeal)).toBe(true);
    // age the old report beyond maxSavedAgeDays, then trigger retention with a
    // real scan --save
    const stale = new Date(Date.now() - (LIMITS.maxSavedAgeDays + 2) * 86400000);
    fs.utimesSync(oldPath, stale, stale);
    const trigger = await scanReal({ window: W3, rows: AFTER_ROWS });
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(fs.existsSync(oldSeal)).toBe(false); // seal evicted together
    expect(fs.existsSync(path.join(saved, trigger.persistence.name))).toBe(true);
    // a victim whose seal is ALREADY missing is still evicted cleanly
    const old2 = await scanReal({ window: W3, rows: AFTER_ROWS });
    fs.utimesSync(path.join(saved, old2.persistence.name), stale, stale);
    fs.unlinkSync(path.join(saved, `${old2.reportId}.sha256`));
    const trigger2 = await scanReal({ window: W2, rows: AFTER_ROWS });
    expect(fs.existsSync(path.join(saved, old2.persistence.name))).toBe(false);
    expect(fs.existsSync(path.join(saved, trigger2.persistence.name))).toBe(true);
  });

  it('an expired FROZEN baseline keeps its json AND seal; nothing is deleted', async () => {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const { name: planName } = await sealPlan(planFor(before, { instance: 'inst-a' }));
    // the plan's beforeRef freezes the baseline; age it beyond retention
    const stale = new Date(Date.now() - (LIMITS.maxSavedAgeDays + 2) * 86400000);
    const beforePath = path.join(saved, before.persistence.name);
    fs.utimesSync(beforePath, stale, stale);
    await expect(scanReal({ window: W2, rows: AFTER_ROWS })).rejects.toThrow('retention_limit');
    expect(fs.existsSync(beforePath)).toBe(true);
    expect(fs.existsSync(path.join(saved, `${before.reportId}.sha256`))).toBe(true);
    // un-freeze: remove the plan (and its seal) so later cases are not blocked
    // by this expired frozen baseline
    fs.unlinkSync(path.join(tmp, planName));
    fs.unlinkSync(path.join(tmp, planName.slice(0, -5) + '.sha256'));
  });

  it('a FAILED seal removal never deletes the report (one retention unit, fail-closed)', async () => {
    const old1 = await scanReal({ window: W, rows: BEFORE_ROWS });
    const oldPath = path.join(saved, old1.persistence.name);
    const oldSeal = path.join(saved, `${old1.reportId}.sha256`);
    const stale = new Date(Date.now() - (LIMITS.maxSavedAgeDays + 2) * 86400000);
    fs.utimesSync(oldPath, stale, stale);
    // sabotage the seal by replacing it with a directory: safe() must refuse
    fs.rmSync(oldSeal);
    fs.mkdirSync(oldSeal);
    await expect(scanReal({ window: W2, rows: AFTER_ROWS })).rejects.toThrow('unsafe_path');
    expect(fs.existsSync(oldPath)).toBe(true); // report intact for a retry
    fs.rmSync(oldSeal, { recursive: true });
  });
});

// ── QC round 4 ───────────────────────────────────────────────────────────────

describe('QC round 4 · P1 loading receipt binds host/instance/version (formal entry)', () => {
  // Drive scan --save + plan --seal + compare through the formal entry with the
  // EXACT SAME native receipt bytes and the given loading declaration / plan.
  async function scenario(receipt, { instance = 'inst-a', version = 'v2' } = {}) {
    const before = await scanReal({ window: W, rows: BEFORE_ROWS });
    const after = await scanReal({
      window: W2,
      rows: AFTER_ROWS,
      loaded: [{ host: 'openclaw', version, loadedAt: W2.from, trust: 'native', scopeRef: SCOPE_REF, instance, evidenceRef: 'ld-1' }],
      nativeReceipts: [receipt],
    });
    const { name: planName } = await sealPlan(planFor(before, { instance, targetVersion: version }));
    const cmp = await compareSealed(before.persistence.name, after.persistence.name, planName, COMPARE_PROJECTION());
    const storedReceipt = after.evidence.find((e) => e.ref === 'ld-1');
    return { cmp, receiptDigest: digest(storedReceipt) };
  }

  it('1. the SAME receipt bytes cannot prove two different target versions (inst-a/v2 vs inst-a/v3)', async () => {
    const receipt = RECEIPT();
    const a = await scenario(receipt, { instance: 'inst-a', version: 'v2' });
    expect(a.cmp.verdict).toBe('recovered_in_scope');
    const b = await scenario(receipt, { instance: 'inst-a', version: 'v3' });
    // identical receipt object (and identical stored receipt content) in both runs
    expect(b.receiptDigest).toBe(a.receiptDigest);
    expect(b.cmp.verdict).toBe('insufficient_evidence');
    expect(b.cmp.nativeRecovery).toBe('unverified');
    expect(b.cmp.missingEvidence).toContain('loaded_receipt_version_mismatch');
  });

  it('2. the SAME receipt bytes cannot prove two different instances (inst-a vs inst-b)', async () => {
    const receipt = RECEIPT();
    const a = await scenario(receipt, { instance: 'inst-a', version: 'v2' });
    expect(a.cmp.verdict).toBe('recovered_in_scope');
    const b = await scenario(receipt, { instance: 'inst-b', version: 'v2' });
    expect(b.receiptDigest).toBe(a.receiptDigest);
    expect(b.cmp.verdict).toBe('insufficient_evidence');
    expect(b.cmp.nativeRecovery).toBe('unverified');
    expect(b.cmp.missingEvidence).toContain('loaded_receipt_instance_mismatch');
  });

  it('2b. QC exact repro: one receipt reused for inst-a+v2 and inst-b+v3', async () => {
    const receipt = RECEIPT();
    const a = await scenario(receipt, { instance: 'inst-a', version: 'v2' });
    const b = await scenario(receipt, { instance: 'inst-b', version: 'v3' });
    expect(b.receiptDigest).toBe(a.receiptDigest);
    expect(a.cmp.verdict).toBe('recovered_in_scope');
    expect(b.cmp.verdict).toBe('insufficient_evidence');
  });

  it('3. refuses when the receipt carries a conflicting host', async () => {
    const { cmp } = await scenario({ ...RECEIPT(), host: 'codex' }, { instance: 'inst-a', version: 'v2' });
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('loaded_receipt_host_mismatch');
  });

  it('4. refuses a receipt missing ANY required binding field (host / instance / version)', async () => {
    for (const field of ['host', 'instance', 'version']) {
      const r = RECEIPT();
      delete r[field];
      const { cmp } = await scenario(r, { instance: 'inst-a', version: 'v2' });
      expect(cmp.verdict).toBe('insufficient_evidence');
      expect(cmp.nativeRecovery).toBe('unverified');
      expect(cmp.missingEvidence).toContain('loaded_receipt_binding_missing');
    }
  });

  it('5. a fully consistent receipt (host+instance+version+scope+time) still recovers', async () => {
    const { cmp } = await scenario(RECEIPT(), { instance: 'inst-a', version: 'v2' });
    expect(cmp.verdict).toBe('recovered_in_scope');
    expect(cmp.missingEvidence).toEqual([]);
  });
});

describe('QC round 4 · seal immutability and .part cleanup (formal entry)', () => {
  it('re-sealing an already sealed plan never overwrites the existing seal and leaves no .part litter', async () => {
    const { name, sealed } = await sealPlan(planFor({ reportId: 'r-pub-1', checks: [{ scopeRef: SCOPE_REF }] }, { instance: 'inst-a' }));
    const sealPath = path.join(tmp, name.slice(0, -5) + '.sha256');
    expect(fs.readFileSync(sealPath, 'utf8')).toBe(sealed.digest + '\n');
    // mutate the plan and try to re-seal through the formal CLI: must refuse
    // and MUST NOT overwrite the original seal
    const planPath = path.join(tmp, name);
    fs.writeFileSync(planPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(planPath, 'utf8')), instance: 'inst-b' }));
    await expect(cli.main(['plan', '--seal', name])).rejects.toThrow();
    expect(fs.readFileSync(sealPath, 'utf8')).toBe(sealed.digest + '\n');
    // no leftover .part temporary files anywhere in the input or saved roots
    expect(fs.readdirSync(tmp).filter((n) => n.endsWith('.part'))).toEqual([]);
    expect(fs.readdirSync(saved).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  it('a real report scan --save publishes json+seal cleanly without .part litter', async () => {
    const r = await scanReal({ window: W, rows: BEFORE_ROWS });
    expect(fs.existsSync(path.join(saved, r.persistence.name))).toBe(true);
    expect(fs.existsSync(path.join(saved, `${r.reportId}.sha256`))).toBe(true);
    expect(fs.readdirSync(saved).filter((n) => n.endsWith('.part'))).toEqual([]);
  });
});
