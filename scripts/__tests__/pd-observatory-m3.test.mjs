import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyze, compare, computeDiff, digest, normalizeReport } from '../dev/observatory-checks.mjs';

const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url));
function makeEnv() {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-m3-'));
  const dev = path.join(isolated, 'scripts', 'dev');
  fs.mkdirSync(dev, { recursive: true });
  for (const file of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
    fs.copyFileSync(path.join(worktreeRoot, 'scripts', 'dev', file), path.join(dev, file));
  }
  const tmp = path.join(isolated, '.tmp', 'observatory');
  fs.mkdirSync(tmp, { recursive: true });
  const saved = path.join(isolated, 'artifacts', 'pd-observatory');
  return { isolated, dev, tmp, saved };
}
const env = makeEnv();
afterAll(() => {
  fs.rmSync(env.isolated, { recursive: true, force: true });
});
const W = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
const at = (base, i) => new Date(Date.parse(base) + i * 60000).toISOString();

function put(e, obj, name = randomUUID() + '.json', dir = e.tmp) {
  fs.writeFileSync(path.join(dir, name), typeof obj === 'string' ? obj : JSON.stringify(obj), { flag: 'wx' });
  return name;
}
function scopeFile(e, { hosts = ['openclaw'], fixture }) {
  return put(e, { schema: 'pd.observatory.scope.v1', workspace: 'fixture', hosts, sources: ['fixture'], fixture });
}
function fixtureFile(e, { rows, rowsByCheck, complete = true, context }) {
  const f = { scenario: 'synthetic', complete };
  if (rowsByCheck) f.rowsByCheck = rowsByCheck;
  else f.rows = rows;
  if (context) f.context = context;
  return put(e, f);
}
function cli(e, ...args) {
  const p = spawnSync(process.execPath, ['scripts/dev/pd-observatory.mjs', ...args, '--json'], {
    cwd: e.isolated,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (p.stderr?.length) throw new Error('unexpected stderr: ' + p.stderr);
  return [p.status, JSON.parse(p.stdout)];
}
function scan(e, rows, { window = W, save = false, prior = [], context } = {}) {
  const sc = scopeFile(e, { fixture: fixtureFile(e, { rows, context }) });
  const args = ['scan', '--scope', sc, '--from', window.from, '--until', window.until, '--checks', 'OBS-07'];
  if (save) args.push('--save');
  for (const p of prior) args.push('--prior', p);
  return cli(e, ...args);
}

// ── OBS-07 fixtures ──────────────────────────────────────────────────────────
function deliveryRow(objectRef, i, base, extra = {}) {
  return {
    edge: 'delivery',
    objectRef,
    opportunityId: `${objectRef}-op-${extra.tag ?? i}`,
    session: `${objectRef}-session-${extra.tag ?? i}`,
    version: extra.version ?? 'v2',
    activation: 'act-1',
    rule: 'rule-main',
    channel: 'prompt',
    at: at(base, i),
    requiredByContract: true,
    finalSelected: true,
    ...extra,
  };
}
const fulfilled = (objectRef, i, base, extra = {}) =>
  deliveryRow(objectRef, i, base, { delivered: true, receipt: true, ...extra });

describe('AC-16 · fixed total still reveals local failure; rotation and evidence gaps are separated', () => {
  it('finds mandatory-B while A and compensating C keep the total normal; rotation is not an error', () => {
    const rows = [];
    for (let i = 0; i < 12; i++) {
      rows.push(fulfilled('mandatory-A', i, W.from));
      rows.push(
        deliveryRow('mandatory-B', i, W.from, {
          delivered: false,
          stopReason: 'rotation',
          selectorTraceConsistent: true,
          stopJustified: false,
        }),
      );
      rows.push(fulfilled('mandatory-C', i, W.from));
    }
    for (let i = 0; i < 6; i++) {
      rows.push(
        deliveryRow('mandatory-D', i, W.from, {
          delivered: false,
          stopReason: 'rotation',
          selectorTraceConsistent: true,
          stopJustified: true,
        }),
      );
    }
    for (let i = 0; i < 3; i++) rows.push(deliveryRow('mandatory-E', i, W.from, { delivered: true, receipt: false }));
    rows.push(
      deliveryRow('activation-only', 0, W.from, { requiredByContract: false, finalSelected: false, delivered: true, receipt: true }),
    );
    const [code, report] = scan(env, rows);
    expect(code).toBe(0);
    const c = report.checks[0];
    expect(c.metrics).toMatchObject({
      opportunities: 45,
      fulfilled: 24,
      legitStop: 6,
      unexplainedMissing: 12,
      unknown: 3,
    });
    expect(c.metrics.byObject['mandatory-B']).toMatchObject({ opportunities: 12, fulfilled: 0, unexplained_missing: 12 });
    expect(c.metrics.byObject['mandatory-D']).toMatchObject({ legit_stop: 6, unexplained_missing: 0 });
    const bFinding = report.findings.find((f) => f.metrics?.objectRef === 'mandatory-B');
    expect(bFinding).toMatchObject({
      reason: 'selector_trace_consistent_but_wrong',
      priority: 'P1',
      occurrences: 12,
      denominator: 12,
    });
    expect(bFinding.factCodes).toEqual(
      expect.arrayContaining(['contract_requires_delivery', 'selector_trace_consistent_but_wrong']),
    );
    // rotation and evidence gap are not mislabeled
    expect(report.findings.some((f) => f.metrics?.objectRef === 'mandatory-D')).toBe(false);
    const eFinding = report.findings.find((f) => f.reason === 'delivery_receipt_missing');
    expect(eFinding).toMatchObject({ priority: 'P2', occurrences: 3 });
    // evidence gap is unknown, never counted as fulfilled
    expect(report.samples.filter((s) => s.objectRef === 'mandatory-E').every((s) => s.outcomeClass === 'unknown')).toBe(true);
    expect(c).toMatchObject({ eligible: 45, unknown: 3, evaluated: 42 });
    expect(c.excludedByReason.not_mandatory).toBe(1);
    // four-way partition sums to opportunities
    expect(c.metrics.fulfilled + c.metrics.legitStop + c.metrics.unexplainedMissing + c.metrics.unknown).toBe(45);
  });

  it('rechecks the mandatory premise instead of reporting a defect when every stop is justified', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      deliveryRow('mandatory-B', i, W.from, {
        delivered: false,
        stopReason: 'rotation',
        selectorTraceConsistent: true,
        stopJustified: true,
      }),
    );
    const [, report] = scan(env, rows);
    expect(report.findings).toHaveLength(0);
    expect(report.checks[0]).toMatchObject({ state: 'unknown', reason: 'contract_premise_recheck_needed' });
    expect(report.checks[0].metrics.premiseRecheckObjects).toContain('mandatory-B');
    expect(report.checks[0].thresholds.version).toBe('obs-thresholds-v1');
  });

  it('covers gate evaluation, selection blind spot and pre-selection evidence requirements', () => {
    const gate = (objectRef, i, extra = {}) => ({
      edge: 'gate',
      objectRef,
      opportunityId: `${objectRef}-g-${i}`,
      session: `${objectRef}-s-${i}`,
      version: 'v2',
      activation: 'act-1',
      rule: 'rule-1',
      at: at(W.from, i),
      requiredByContract: true,
      finalSelected: true,
      ...extra,
    });
    const rows = [
      gate('gate-ok', 0, { evaluated: true, decision: 'deny', classification: 'correct' }),
      gate('gate-ok', 1, { evaluated: true, decision: 'allow', classification: 'correct' }),
      gate('gate-ok', 2, { evaluated: false, skipReason: 'paused', skipJustified: true }),
      gate('gate-wrong', 0, { evaluated: false, skipReason: 'tool_not_applicable', selectorTraceConsistent: true, skipJustified: false }),
      gate('gate-missing', 0, { evaluated: false }),
      // only a final-selection record is available → selection blind spot must be explicit
      {
        edge: 'delivery',
        objectRef: 'blind',
        opportunityId: 'blind-0',
        session: 'blind-s',
        version: 'v2',
        activation: 'act-1',
        rule: 'rule-1',
        channel: 'prompt',
        at: at(W.from, 5),
        finalSelected: true,
        delivered: false,
      },
    ];
    const [, report] = scan(env, rows);
    const byObj = Object.fromEntries(
      report.findings.filter((f) => f.checkId === 'OBS-07').map((f) => [f.metrics.objectRef, f]),
    );
    expect(byObj['gate-ok']).toBeUndefined();
    expect(byObj['gate-wrong'].reason).toBe('selector_trace_consistent_but_wrong');
    expect(byObj['gate-missing'].reason).toBe('gate_evaluation_missing');
    expect(byObj.blind.reason).toBe('mandatory_delivery_missing');
    expect(byObj.blind.missingEvidence).toContain('pre_selection_conditions');
    expect(report.checks[0].metrics.selectionBlindSpot).toBe(true);
  });

  it('fixed total: B output zeroed while C compensates in a comparable prior/current diff', () => {
    const e = makeEnv();
    try {
      const mk = (base, tag, overrides = {}) => {
        const rows = [];
        for (let i = 0; i < 12; i++) {
          rows.push(fulfilled('mandatory-A', i, base, { tag: tag + i }));
          rows.push(fulfilled('mandatory-B', i, base, { tag: tag + i }));
          rows.push(fulfilled('mandatory-C', i, base, { tag: tag + i }));
        }
        return rows;
      };
      const priorRows = mk(W.from, 'p');
      const [c0, prior] = scan(e, priorRows, { window: W, save: true });
      expect(c0).toBe(0);
      const curRows = [];
      for (let i = 0; i < 12; i++) {
        curRows.push(fulfilled('mandatory-A', i, W2.from, { tag: 'c' + i }));
        curRows.push(
          deliveryRow('mandatory-B', i, W2.from, {
            tag: 'c' + i,
            delivered: false,
            stopReason: null,
          }),
        );
      }
      for (let i = 0; i < 24; i++) curRows.push(fulfilled('mandatory-C', i, W2.from, { tag: 'd' + i }));
      const [c1, cur] = scan(e, curRows, { window: W2, save: true, prior: [prior.persistence.name] });
      expect(c1).toBe(0);
      // totals: both sides deliver 36
      const priorReport = JSON.parse(fs.readFileSync(path.join(e.saved, prior.persistence.name), 'utf8'));
      expect(priorReport.checks[0].metrics.fulfilled).toBe(36);
      expect(cur.checks[0].metrics.fulfilled).toBe(36);
      const changeB = cur.changes.find((x) => x.objectRef === 'mandatory-B');
      expect(changeB).toMatchObject({ classification: 'output_zeroed', priority: 'P2' });
      expect(changeB.baseline).toMatchObject({ success: 12 });
      expect(changeB.current).toMatchObject({ success: 0 });
      expect(cur.findings.some((f) => f.metrics?.objectRef === 'mandatory-B')).toBe(true);
      // repeated run with same inputs must not escalate or duplicate the change
      const [c2, cur2] = scan(e, curRows, { window: W2, prior: [prior.persistence.name] });
      expect(c2).toBe(0);
      const norm = (x) => {
        const y = normalizeReport(x);
        delete y.persistence;
        return y;
      };
      expect(norm(cur2)).toEqual(norm(cur));
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });
});

// ── OBS-07 comparison ────────────────────────────────────────────────────────
describe('AC-16 / AC-18 · OBS-07 plan comparison with control object', () => {
  it('passes offline only with new confirmed delivery and preserved control object', () => {
    const e = makeEnv();
    try {
      const before = [];
      for (let i = 0; i < 2; i++) {
        before.push(fulfilled('mandatory-A', i, W.from, { tag: 'b' + i }));
        before.push(deliveryRow('mandatory-B', i, W.from, { tag: 'b' + i, delivered: false }));
      }
      const [c0, r0] = scan(e, before, { window: W, save: true });
      expect(c0).toBe(0);
      const plan = {
        schema: 'pd.observatory.plan.v1',
        planRef: 'obs07-p1',
        beforeRef: r0.reportId,
        beforeDigest: digest(r0),
        checkId: 'OBS-07',
        revision: 1,
        scopeRef: r0.checks[0].scopeRef,
        targetRef: 'mandatory-B',
        changeAxis: 'loadedVersion',
        opportunity: 'mandatory_delivery',
        success: 'confirmed_delivery',
        minNew: 1,
        controlRef: 'mandatory-A',
        guardrails: ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay'],
        requiredEvidence: [],
        windowHours: 24,
      };
      const planName = put(e, plan);
      const [sealCode] = cli(e, 'plan', '--seal', planName);
      expect(sealCode).toBe(0);
      // true recovery
      const after = [];
      for (let i = 0; i < 2; i++) {
        after.push(fulfilled('mandatory-A', i, W2.from, { tag: 'a' + i }));
        after.push(fulfilled('mandatory-B', i, W2.from, { tag: 'a' + i }));
      }
      const [, r1] = scan(e, after, { window: W2, save: true });
      const [c1, cmp1] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r1.persistence.name, '--plan', planName);
      expect(c1).toBe(0);
      expect(cmp1).toMatchObject({ verdict: 'offline_pass', nativeRecovery: 'unverified', attribution: 'offline_only' });
      expect(cmp1.guardrails.find((g) => g.name === 'control_preserved').status).toBe('pass');
      expect(cmp1.opportunities.target.new).toBe(2);

      // control object disappeared
      const noControl = after.filter((r) => r.objectRef === 'mandatory-B');
      const [, r2] = scan(e, noControl, { window: W2, save: true });
      const [, cmp2] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r2.persistence.name, '--plan', planName);
      expect(cmp2.verdict).toBe('insufficient_evidence');
      expect(cmp2.missingEvidence).toEqual(expect.arrayContaining(['control_preserved']));

      // replayed opportunities (same ids) cannot pass
      const replayed = after.map((r) => ({ ...r, opportunityId: r.opportunityId.replace('-a', '-b') }));
      const [, r3] = scan(e, replayed, { window: W2, save: true });
      const [, cmp3] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r3.persistence.name, '--plan', planName);
      expect(cmp3.verdict).toBe('insufficient_evidence');
      expect(cmp3.opportunities.replayed).toBeGreaterThan(0);

      // duplicate receipt on target → new invariant finding, never pass
      const dup = after.map((r) => (r.objectRef === 'mandatory-B' ? { ...r, duplicateReceipt: true } : r));
      const [, r4] = scan(e, dup, { window: W2, save: true });
      const [, cmp4] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r4.persistence.name, '--plan', planName);
      expect(['regressed', 'persists', 'insufficient_evidence']).toContain(cmp4.verdict);
      expect(cmp4.verdict).not.toBe('offline_pass');
      expect(cmp4.verdict).not.toBe('recovered_in_scope');

      // minNew=2 with only one new opportunity
      const plan2 = { ...plan, beforeDigest: digest(r0), minNew: 2 };
      const planName2 = put(e, plan2, 'plan-min2.json');
      const [sealCode2] = cli(e, 'plan', '--seal', planName2);
      expect(sealCode2).toBe(0);
      const oneB = [
        fulfilled('mandatory-A', 0, W2.from, { tag: 'a0' }),
        fulfilled('mandatory-A', 1, W2.from, { tag: 'a1' }),
        fulfilled('mandatory-B', 0, W2.from, { tag: 'a0' }),
      ];
      const [, r5] = scan(e, oneB, { window: W2, save: true });
      const [, cmp5] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r5.persistence.name, '--plan', planName2);
      expect(cmp5.verdict).toBe('insufficient_evidence');
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });
});

// ── OBS-03 / OBS-02 comparisons ──────────────────────────────────────────────
function wrapResult(result, { window, sourceKind = 'fixture', loaded } = {}) {
  return {
    schema: 'pd.observatory.report.v1',
    reportId: randomUUID(),
    generatedAt: new Date().toISOString(),
    window,
    observerVersion: '0.2.0',
    thresholdsVersion: 'obs-thresholds-v1',
    sourceKind,
    scope: { hosts: ['openclaw'], scopeRefs: [{ host: 'openclaw', scopeRef: result.check.scopeRef }] },
    versions: { loadedByHost: loaded ? [{ host: 'openclaw', ...loaded }] : [] },
    coverage: [{ ref: 'c1', source: sourceKind === 'fixture' ? 'fixture' : 'projection', host: 'openclaw', status: 'complete' }],
    checks: [result.check],
    findings: result.findings,
    cases: result.cases,
    evidence: result.evidence,
    samples: result.samples,
    objects: result.objects,
    limits: {},
  };
}
function decisions({ n, unknown, version, tag, wrongAllow = 0, base = W.from }) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const extra = {};
    if (i < unknown) {
      extra.exprResult = 'unknown';
      extra.unknownFacts =
        i % 5 === 0
          ? [{ id: 'expr.syntax', reason: 'format_unrecognized' }]
          : [{ id: 'action.command', reason: 'dynamic_unresolved' }];
    }
    // Fixture oracle, independent of the recorded expression. Wrong-allow cases should have denied.
    extra.expected = i >= unknown && i < unknown + wrongAllow ? 'false' : 'true';
    rows.push({
      decisionId: `${tag}-d${i}`,
      at: base,
      host: 'openclaw',
      version,
      rule: 'rule-1',
      activation: 'act-1',
      evalPoint: 'tool_call',
      mode: 'live',
      session: 'sess-' + (i % 5),
      exprResult: 'true',
      ...extra,
    });
  }
  return rows;
}
describe('M3 · OBS-03 unknown-rate recovery and guardrails', () => {
  const plan = (before, overrides = {}) => ({
    schema: 'pd.observatory.plan.v1',
    planRef: 'obs03-p1',
    beforeRef: before.reportId,
    beforeDigest: digest(before),
    checkId: 'OBS-03',
    revision: 1,
    scopeRef: 'sc',
    targetRef: 'rule_unknown_rate_above_threshold',
    changeAxis: 'loadedVersion',
    opportunity: 'rule_decision',
    success: 'unknown_rate_improved',
    minNew: 1,
    guardrails: [
      'coverage_not_lower',
      'wrong_allow_not_increase',
      'wrong_deny_not_increase',
      'dropped_decisions_not_increase',
      'input_coverage_not_lower',
      'control_preserved',
      'no_replay',
    ],
    requiredEvidence: [],
    windowHours: 24,
    ...overrides,
  });
  const analyze03 = (rows, window, expectedDecisions = 263) =>
    analyze({
      checkId: 'OBS-03',
      rows,
      window,
      complete: true,
      independent: true,
      scopeRef: 'sc',
      host: 'openclaw',
      context: { expectedDecisions },
    });
  it('accepts improved unknown rate on same comparable input with new opportunities and known controls', () => {
    const before = wrapResult(analyze03(decisions({ n: 263, unknown: 44, version: 'v1', tag: 'b' }), W, 263), { window: W });
    const after = wrapResult(analyze03(decisions({ n: 263, unknown: 10, version: 'v2', tag: 'a', base: W2.from }), W2, 263), { window: W2 });
    const cmp = compare(before, after, plan(before));
    expect(cmp.verdict).toBe('offline_pass');
    expect(cmp.nativeRecovery).toBe('unverified');
    expect(cmp.guardrails.every((g) => g.status === 'pass')).toBe(true);
  });
  it('does not accept improvement created by dropping decisions or introducing wrong classification', () => {
    const before = wrapResult(analyze03(decisions({ n: 263, unknown: 44, version: 'v1', tag: 'b' }), W, 263), { window: W });
    const dropped = wrapResult(analyze03(decisions({ n: 250, unknown: 20, version: 'v2', tag: 'a', base: W2.from }), W2, 263), { window: W2 });
    const cmpDropped = compare(before, dropped, plan(before));
    expect(cmpDropped.verdict).toBe('insufficient_evidence');
    expect(cmpDropped.missingEvidence).toEqual(
      expect.arrayContaining(['dropped_decisions_not_increase', 'input_coverage_not_lower']),
    );
    expect(cmpDropped.verdict).not.toBe('offline_pass');
    const wrong = wrapResult(
      analyze03(decisions({ n: 263, unknown: 10, version: 'v2', tag: 'a', base: W2.from, wrongAllow: 1 }), W2, 263),
      { window: W2 },
    );
    // Even a legal, explicitly narrowed plan cannot turn off a check's required guardrails.
    for (const guardrails of [plan(before).guardrails, ['coverage_not_lower']]) {
      const cmpWrong = compare(before, wrong, plan(before, { guardrails }));
      expect(cmpWrong.verdict).toBe('regressed');
      expect(cmpWrong.guardrails).toContainEqual(expect.objectContaining({
        name: 'wrong_allow_not_increase', status: 'fail', actual: { before: 0, after: 1 },
      }));
    }
  });
  it('derives both error directions from the independent oracle, even with a conflicting correctness label', () => {
    const rows = decisions({ n: 4, unknown: 0, version: 'v2', tag: 'dir' });
    Object.assign(rows[0], { expected: 'false', classification: 'correct' });
    Object.assign(rows[1], { exprResult: 'false', expected: 'true', classification: 'correct' });
    delete rows[2].expected;
    rows[2].classification = 'correct';
    delete rows[3].expected;
    rows[3].classification = 'wrong_deny';
    const result = analyze03(rows, W, 4);
    expect(result.check.metrics).toMatchObject({ wrongAllow: 1, wrongDeny: 2, knownCorrect: 1 });
    expect(result.samples.filter((s) => s.control && s.success)).toHaveLength(1);
  });
  it('keeps unlabelled known decisions in coverage without treating them as proof of accuracy', () => {
    const before = wrapResult(analyze03(decisions({ n: 263, unknown: 44, version: 'v1', tag: 'b' }), W), { window: W });
    const rows = decisions({ n: 263, unknown: 10, version: 'v2', tag: 'a', base: W2.from });
    for (const row of rows) delete row.expected;
    const a = analyze03(rows, W2);
    expect(a.check).toMatchObject({ evaluated: 253, unknown: 10, metrics: { knownCorrect: 0, liveDecisions: 263 } });
    expect(a.samples.filter((s) => s.control || s.success)).toHaveLength(0);
    const cmp = compare(before, wrapResult(a, { window: W2 }), plan(before));
    expect(cmp.verdict).toBe('insufficient_evidence');
    expect(cmp.missingEvidence).toContain('known_classification_control');
  });
});

describe('M3 · OBS-02 effective-output recovery with invalid-output control', () => {
  const mkOutcome = (i, outcome, extra = {}) => ({
    kind: 'outcome',
    auditKey: (extra.keyPrefix ?? 'k-') + i,
    at: at(W.from, i),
    host: 'openclaw',
    version: 'v1',
    configRef: 'cfg1',
    session: (extra.keyPrefix ?? 'k-') + 'sess-' + i,
    outcome,
    ...extra,
  });
  it('requires a new effective judgment, a still-rejected invalid control and no duplicate budget charge', () => {
    const beforeRows = Array.from({ length: 20 }, (_, i) => mkOutcome(i, 'llm_failed'));
    const beforeRes = analyze({ checkId: 'OBS-02', rows: beforeRows, window: W, complete: true, independent: true, scopeRef: 'sc', host: 'openclaw' });
    const before = wrapResult(beforeRes, { window: W });
    expect(beforeRes.findings.some((f) => f.reason === 'idle_audit_no_effective_judgment')).toBe(true);
    const successRows = Array.from({ length: 3 }, (_, i) => [
      mkOutcome(i, 'no_deviation', { keyPrefix: 'k2-', version: 'v2', at: at(W2.from, i) }),
      { kind: 'verdict', auditKey: 'k2-' + i, at: at(W2.from, i), host: 'openclaw', target: 'principle', verdict: 'followed' },
    ]).flat();
    const controlRow = mkOutcome(9, 'invalid_output', {
      keyPrefix: 'k2-',
      version: 'v2',
      at: at(W2.from, 9),
      rejected: true,
    });
    const afterRows = [...successRows, controlRow];
    const runAfter = (rows) => {
      const res = analyze({ checkId: 'OBS-02', rows, window: W2, complete: true, independent: true, scopeRef: 'sc', host: 'openclaw' });
      return wrapResult(res, { window: W2 });
    };
    const after = runAfter(afterRows);
    const planFor = (b, overrides = {}) => ({
      schema: 'pd.observatory.plan.v1',
      planRef: 'obs02-p1',
      beforeRef: b.reportId,
      beforeDigest: digest(b),
      checkId: 'OBS-02',
      revision: 1,
      scopeRef: 'sc',
      targetRef: 'idle_audit_no_effective_judgment',
      changeAxis: 'loadedVersion',
      opportunity: 'idle_audit',
      success: 'effective_judgment',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'invalid_still_rejected', 'no_duplicate_budget_charge', 'no_replay'],
      requiredEvidence: ['eligible_input', 'invalid_reject_control'],
      windowHours: 24,
      ...overrides,
    });
    const cmp = compare(before, after, planFor(before));
    expect(cmp.verdict).toBe('offline_pass');
    // invalid control missing → cannot prove invalid responses are still rejected
    const noControl = runAfter(successRows);
    const cmp2 = compare(before, noControl, planFor(before));
    expect(cmp2.verdict).toBe('insufficient_evidence');
    expect(cmp2.missingEvidence).toEqual(
      expect.arrayContaining(['invalid_still_rejected', 'invalid_output_still_rejected_control']),
    );
    // duplicate budget charge → regressed guardrail
    const dup = runAfter([
      ...afterRows,
      mkOutcome(10, 'llm_failed', { keyPrefix: 'k2-', version: 'v2', at: at(W2.from, 11), duplicateCharge: true }),
    ]);
    const cmp3 = compare(before, dup, planFor(before));
    expect(cmp3.verdict).toBe('regressed');
  });
});

// ── AC-20 generic diff and false-positive revoke ─────────────────────────────
describe('AC-20 · generic diff surfaces unclassified change; false positives are revoked by counterfactual', () => {
  it('flags an unclassified disposition shift without a dedicated detector', () => {
    const e = makeEnv();
    try {
      const priorRows = Array.from({ length: 12 }, (_, i) => fulfilled('object-D', i, W.from, { tag: 'p' + i }));
      const [c0, prior] = scan(e, priorRows, { window: W, save: true });
      expect(c0).toBe(0);
      const curRows = [
        ...Array.from({ length: 6 }, (_, i) => fulfilled('object-D', i, W2.from, { tag: 'c' + i })),
        ...Array.from({ length: 6 }, (_, i) =>
          deliveryRow('object-D', i, W2.from, {
            tag: 'c' + (i + 6),
            delivered: false,
            stopReason: 'rotation',
            stopJustified: true,
          }),
        ),
      ];
      const [c1, cur] = scan(e, curRows, { window: W2, prior: [prior.persistence.name] });
      expect(c1).toBe(0);
      expect(cur.findings).toHaveLength(0); // no dedicated detector fired
      const change = cur.changes.find((x) => x.objectRef === 'object-D');
      expect(change).toMatchObject({ classification: 'unclassified' });
      expect(cur.diff.unclassifiedReview).toMatchObject({ changeId: change.changeId, checkId: 'OBS-07' });
      expect(cur.diff.reviewQueue.some((r) => r.type === 'change' && r.reason === 'unclassified')).toBe(true);
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('revokes a would-be defect via independent justification instead of changing a threshold', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      deliveryRow('mandatory-B', i, W.from, {
        delivered: false,
        stopReason: 'rotation',
        selectorTraceConsistent: true,
        stopJustified: true,
      }),
    );
    const [, report] = scan(env, rows);
    expect(report.findings).toHaveLength(0);
    expect(report.checks[0]).toMatchObject({ state: 'unknown', reason: 'contract_premise_recheck_needed' });
    expect(report.checks[0].thresholds).toEqual({ version: 'obs-thresholds-v1' });
    // archived-after-warning is likewise a clue, not a defect
    const archiveRows = [
      {
        session: 's1',
        offset: 1,
        reason: 'missing',
        file: 'archived',
        archivedAfterWarning: true,
        at: W.from,
      },
    ];
    const [c2, archive] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { hosts: ['codex'], fixture: fixtureFile(env, { rows: archiveRows }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-01',
    );
    expect(c2).toBe(0);
    expect(archive.findings.filter((f) => f.reason === 'possible_archive_misclassification')).toHaveLength(0);
    expect(archive.samples[0].disposition).toBe('archived_after_warning');
  });
});
