import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyze, compare, computeDiff, digest, LIMITS, normalizeReport } from '../dev/observatory-checks.mjs';

const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url));
function makeEnv() {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-m2-'));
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
const W3 = { from: '2027-01-01T23:00:00.000Z', until: '2027-01-02T01:00:00.000Z' };
const W4 = { from: '2027-01-02T01:00:00.000Z', until: '2027-01-02T02:00:00.000Z' };

function put(e, obj, name = randomUUID() + '.json', dir = e.tmp) {
  fs.writeFileSync(path.join(dir, name), typeof obj === 'string' ? obj : JSON.stringify(obj), { flag: 'wx' });
  return name;
}
function scopeFile(e, { hosts = ['openclaw'], fixture, sources = ['fixture'], workspace = 'fixture' }) {
  const s = { schema: 'pd.observatory.scope.v1', workspace, hosts, sources };
  if (fixture !== undefined) s.fixture = fixture;
  return put(e, s);
}
function fixtureFile(e, { rows, rowsByCheck, complete = true, scenario = 'synthetic', context, checks }) {
  const f = { scenario, complete };
  if (rowsByCheck) f.rowsByCheck = rowsByCheck;
  else f.rows = rows;
  if (context) f.context = context;
  if (checks) f.checks = checks;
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
async function loadCliModule(e) {
  return import(pathToFileURL(path.join(e.dev, 'pd-observatory.mjs')).href + '?v=' + randomUUID());
}

// ── AC-06 OBS-05 ─────────────────────────────────────────────────────────────
describe('AC-06 · OBS-05 task progress vs legitimate waiting', () => {
  const cycle = (id, at, extra = {}) => ({
    kind: 'cycle',
    cycleId: id,
    at,
    host: 'openclaw',
    consumerEnabled: true,
    workspaceOwned: true,
    schedulingActive: true,
    ...extra,
  });
  const obs = (taskId, at, extra = {}) => ({
    kind: 'observation',
    taskId,
    at,
    host: 'openclaw',
    state: 'ready',
    eligible: true,
    attempts: 0,
    ...extra,
  });
  function baseRows() {
    return [
      cycle('c1', '2027-01-01T08:00:00.000Z'),
      cycle('c2', '2027-01-01T08:15:00.000Z'),
      cycle('c3', '2027-01-01T08:30:00.000Z'),
      cycle('c4', '2027-01-01T08:45:00.000Z'),
      // t1 eligible stall
      obs('t1', '2027-01-01T08:00:00.000Z'),
      obs('t1', '2027-01-01T08:45:00.000Z'),
      // t2 legitimate owner wait
      obs('t2', '2027-01-01T08:00:00.000Z', { waitReason: 'owner' }),
      obs('t2', '2027-01-01T08:45:00.000Z', { waitReason: 'owner' }),
      // t3 expired lease: not a legitimate wait
      obs('t3', '2027-01-01T08:00:00.000Z', {
        state: 'running',
        runId: 'r1',
        lease: { generation: 1, runId: 'r1', expiresAt: '2027-01-01T08:10:00.000Z' },
      }),
      obs('t3', '2027-01-01T08:45:00.000Z', {
        state: 'running',
        runId: 'r1',
        lease: { generation: 1, runId: 'r1', expiresAt: '2027-01-01T08:10:00.000Z' },
      }),
      // t4 stale generation run
      obs('t4', '2027-01-01T08:00:00.000Z', {
        state: 'running',
        runId: 'r4',
        runLeaseGeneration: 1,
        lease: { generation: 2, runId: 'r4', expiresAt: '2027-01-01T09:00:00.000Z' },
      }),
      // t5 lease bound to another run
      obs('t5', '2027-01-01T08:00:00.000Z', {
        state: 'running',
        runId: 'r-b',
        lease: { generation: 1, runId: 'r-a', expiresAt: '2027-01-01T09:00:00.000Z' },
      }),
      // t6 duplicate terminal side effect
      obs('t6', '2027-01-01T08:00:00.000Z', {
        state: 'done',
        eligible: false,
        attempts: 1,
        idempotencyKey: 'k6',
      }),
      { kind: 'side_effect', taskId: 't6', idempotencyKey: 'k6', at: '2027-01-01T08:01:00.000Z', eventId: 'se1' },
      { kind: 'side_effect', taskId: 't6', idempotencyKey: 'k6', at: '2027-01-01T08:02:00.000Z', eventId: 'se2' },
      // t7 legitimate retry window that becomes due and progresses
      obs('t7', '2027-01-01T08:00:00.000Z', {
        eligible: false,
        waitReason: 'retry_window',
        retryAfter: '2027-01-01T08:20:00.000Z',
      }),
      obs('t7', '2027-01-01T08:30:00.000Z', { attempts: 1, runId: 'r7' }),
      // t8 consumed exactly once
      obs('t8', '2027-01-01T08:00:00.000Z', {
        state: 'done',
        eligible: false,
        attempts: 1,
        idempotencyKey: 'k8',
      }),
      { kind: 'side_effect', taskId: 't8', idempotencyKey: 'k8', at: '2027-01-01T08:01:00.000Z', eventId: 'se8' },
      // t9 legitimate evidence wait
      obs('t9', '2027-01-01T08:00:00.000Z', { waitReason: 'evidence' }),
      obs('t9', '2027-01-01T08:45:00.000Z', { waitReason: 'evidence' }),
      // t10 retry not yet due
      obs('t10', '2027-01-01T08:00:00.000Z', {
        eligible: true,
        waitReason: 'retry_window',
        retryAfter: '2027-01-01T09:00:00.000Z',
      }),
      // non-responsible cycle must not count
      cycle('c5', '2027-01-01T08:20:00.000Z', { consumerEnabled: false }),
    ];
  }
  it('reports exact progress faults and keeps legitimate waits separate', () => {
    const [code, report] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows: baseRows(), checks: ['OBS-05'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-05',
    );
    expect(code).toBe(0);
    const c = report.checks[0];
    const reasons = report.findings.map((f) => f.reason);
    expect(reasons.filter((r) => r === 'eligible_no_progress')).toHaveLength(2); // t1 + t3(expired lease)
    expect(reasons).toEqual(
      expect.arrayContaining(['stale_generation_run', 'lease_run_mismatch', 'duplicate_idempotent_side_effect']),
    );
    expect(reasons.filter((r) => r === 'stale_generation_run')).toHaveLength(1);
    expect(c.metrics).toMatchObject({
      responsibleCycles: 4,
      stalledTasks: 2,
      waitingTasks: 3,
      consumedOnce: 1,
      duplicateIdempotencyKeys: 1,
    });
    // waiting tasks are reported as waiting with a resume event, not as findings
    const waitingByObj = Object.fromEntries(c.waiting.map((w) => [w.reason, w.resumeOn]));
    expect(waitingByObj).toEqual(
      expect.objectContaining({ owner: 'owner_decision', evidence: 'evidence_available', retry_window: 'retry_due' }),
    );
    const t2 = report.samples.find((s) => s.disposition === 'legit_wait');
    expect(t2.control).toBe(true);
    // only one sample for t7 progressed, not a stall
    expect(c.metrics.progressedTasks).toBeGreaterThanOrEqual(1);
    // no automatic remediation command fields exist in the report
    expect(JSON.stringify(report)).not.toMatch(/auto_?(retry|resume|recover)/i);
  });

  it('distinguishes waiting-only from missing cycle evidence', () => {
    const waitingOnly = [
      obs('w1', '2027-01-01T08:00:00.000Z', { waitReason: 'owner' }),
      obs('w1', '2027-01-01T08:30:00.000Z', { waitReason: 'owner' }),
    ];
    const [c1, r1] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows: waitingOnly, checks: ['OBS-05'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-05',
    );
    expect(c1).toBe(0);
    expect(r1.checks[0]).toMatchObject({ state: 'waiting', reason: 'legitimate_wait' });
    expect(r1.findings).toHaveLength(0);

    const noCycles = [obs('x1', '2027-01-01T08:00:00.000Z'), obs('x1', '2027-01-01T08:45:00.000Z')];
    const [, r2] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows: noCycles, checks: ['OBS-05'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-05',
    );
    expect(r2.findings).toHaveLength(0);
    expect(r2.checks[0]).toMatchObject({ state: 'unknown', reason: 'cycle_evidence_missing' });
  });

  it('threshold boundary N-1 / N / N+1 for cycles, stall duration and lease expiry', () => {
    const mk = (cycleCount) => {
      const rows = [obs('b1', '2027-01-01T08:00:00.000Z'), obs('b1', '2027-01-01T08:45:00.000Z')];
      for (let i = 0; i < cycleCount; i++) {
        rows.push(cycle('bc' + i, new Date(Date.parse('2027-01-01T08:05:00.000Z') + i * 600000).toISOString()));
      }
      return rows;
    };
    for (const [count, expected] of [[2, 0], [3, 1], [4, 1]]) {
      const r = analyze({ checkId: 'OBS-05', rows: mk(count), window: W, complete: true, independent: true });
      expect(r.findings.filter((f) => f.reason === 'eligible_no_progress')).toHaveLength(expected);
    }
    // stall 29:59 / 30:00 / 30:01
    for (const [ms, expected] of [[29 * 60000 + 59000, 0], [30 * 60000, 1], [30 * 60000 + 1000, 1]]) {
      const at2 = new Date(Date.parse('2027-01-01T08:00:00.000Z') + ms).toISOString();
      const rows = [
        obs('d1', '2027-01-01T08:00:00.000Z'),
        obs('d1', at2),
        cycle('dc1', '2027-01-01T08:05:00.000Z'),
        cycle('dc2', '2027-01-01T08:10:00.000Z'),
        cycle('dc3', '2027-01-01T08:15:00.000Z'),
      ];
      const r = analyze({ checkId: 'OBS-05', rows, window: W, complete: true, independent: true });
      expect(r.findings.filter((f) => f.reason === 'eligible_no_progress').length).toBe(expected);
    }
  });
});

// ── AC-07 OBS-06 ─────────────────────────────────────────────────────────────
describe('AC-07 · OBS-06 scheduler gaps, ingress missing and observation interruption', () => {
  const schedule = (id, extra = {}) => ({
    kind: 'schedule',
    scheduleId: id,
    at: W.from,
    everyMs: 900000,
    anchorAt: '2027-01-01T08:00:00.000Z',
    enabled: true,
    hostRunnable: true,
    paused: false,
    confirmed: true,
    hostState: 'awake',
    manual: false,
    ...extra,
  });
  const nativeEvent = (id, at, extra = {}) => ({
    kind: 'native_event',
    eventId: id,
    at,
    host: 'openclaw',
    maxDelayMs: 60000,
    identityComplete: true,
    contractRequiresCollection: true,
    ...extra,
  });
  it('separates gap, scheduling failure, pause, sleep, manual and unconfirmed states', () => {
    const rows = [
      schedule('s1'),
      schedule('s2'),
      { kind: 'run_failure', scheduleId: 's2', at: '2027-01-01T08:20:00.000Z' },
      schedule('s3', { paused: true }),
      schedule('s4', { hostState: 'stopped' }),
      schedule('s5', { enabled: false }),
      schedule('s6', { manual: true }),
      schedule('s7', { confirmed: false }),
    ];
    const [code, report] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows, checks: ['OBS-06'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-06',
    );
    expect(code).toBe(0);
    const gap = report.findings.find((f) => f.reason === 'scheduler_evidence_gap');
    const failed = report.findings.find((f) => f.reason === 'scheduler_execution_failed');
    expect(gap).toMatchObject({ priority: 'P2', kind: 'coverage_gap' });
    expect(gap.occurrences).toBe(29);
    expect(failed).toMatchObject({ priority: 'P1', kind: 'discrepancy', occurrences: 1 });
    const c = report.checks[0];
    expect(c.metrics.expectedCycles).toBe(58);
    expect(c.metrics.missedCycles).toBe(58);
    expect(c.metrics.schedulingFailures).toBe(1);
    const dispositions = Object.fromEntries(report.samples.map((s) => [s.disposition, true]));
    expect(dispositions).toMatchObject({
      schedule_disabled: true,
      manual_mode: true,
      schedule_unconfirmed: true,
      schedule_paused: true,
      host_stopped: true,
    });
    const waiting = Object.fromEntries(c.waiting.map((w) => [w.reason, w.resumeOn]));
    expect(waiting).toMatchObject({ schedule_paused: 'schedule_resumed', host_stopped: 'host_started' });
    expect(c.excludedByReason.schedule_disabled).toBe(1);
  });

  it('identifies expected ingress missing after two complete samples, late receipts, wrong workspace and exclusions', () => {
    const rows = [
      nativeEvent('e1', '2027-01-01T08:00:00.000Z'),
      { kind: 'receipt', eventId: 'e1', at: '2027-01-01T08:00:30.000Z', workspaceMatch: true },
      nativeEvent('e2', '2027-01-01T08:10:00.000Z'),
      nativeEvent('e3', '2027-01-01T08:20:00.000Z'),
      nativeEvent('e4', '2027-01-01T08:30:00.000Z'),
      { kind: 'receipt', eventId: 'e4', at: '2027-01-01T08:31:00.000Z', workspaceMatch: false },
      nativeEvent('e5', '2027-01-01T08:40:00.000Z', { identityComplete: false }),
      nativeEvent('e6', '2027-01-01T08:50:00.000Z'),
      { kind: 'receipt', eventId: 'e6', at: '2027-01-01T08:53:00.000Z' }, // late beyond 60s
      { kind: 'sample', sampleId: 'sa', at: '2027-01-01T08:12:00.000Z', complete: true },
      { kind: 'sample', sampleId: 'sb', at: '2027-01-01T08:14:00.000Z', complete: true },
      { kind: 'sample', sampleId: 'sc', at: '2027-01-01T08:24:00.000Z', complete: true }, // only one for e3
      { kind: 'sample', sampleId: 'sd', at: '2027-01-01T08:52:00.000Z', complete: false },
    ];
    const [code, report] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows, checks: ['OBS-06'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-06',
    );
    expect(code).toBe(0);
    const by = Object.fromEntries(report.findings.map((f) => [f.reason, f]));
    expect(by.expected_ingress_missing).toMatchObject({ priority: 'P2', occurrences: 1 });
    expect(by.expected_ingress_late).toMatchObject({ priority: 'P2', occurrences: 1 });
    expect(by.ingress_wrong_workspace).toMatchObject({ priority: 'P1' });
    const c = report.checks[0];
    expect(c.metrics).toMatchObject({
      nativeEvents: 5,
      eventsExcluded: 1, // identity incomplete
      receivedEvents: 1,
      missingIngress: 2,
      wrongWorkspaceIngress: 1,
      awaitingSamples: 1,
    });
    const e3 = report.samples.find((s) => s.disposition === 'ingress_awaiting_receipt');
    expect(e3).toMatchObject({ outcomeClass: 'unknown' });
    // no native events → not_applicable, never healthy merely because PD has 0 rows
    const [, none] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows: [], checks: ['OBS-06'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-06',
    );
    expect(none.checks[0].state).toBe('not_applicable');
    expect(none.findings).toHaveLength(0);
  });

  it('reports missing observer runs as observation_interruption from prior report gaps only', async () => {
    const e = makeEnv();
    try {
      const sc = scopeFile(e, { fixture: fixtureFile(e, { rows: [], checks: ['OBS-06'] }) });
      const [c0, prior] = cli(
        e,
        'scan',
        '--scope',
        sc,
        '--from',
        '2026-12-31T00:00:00.000Z',
        '--until',
        '2026-12-31T07:30:00.000Z',
        '--checks',
        'OBS-06',
        '--save',
      );
      expect(c0).toBe(0);
      expect(prior.persistence.saved).toBe(true);
      const fixture = fixtureFile(e, { rows: [], checks: ['OBS-06'] });
      const [c1, cur] = cli(
        e,
        'scan',
        '--scope',
        scopeFile(e, { fixture }),
        '--from',
        W.from,
        '--until',
        W.until,
        '--checks',
        'OBS-06',
        '--prior',
        prior.persistence.name,
      );
      expect(c1).toBe(0);
      const f = cur.findings.find((x) => x.reason === 'observation_interruption');
      expect(f).toMatchObject({ priority: 'P2', occurrences: 3 });
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('manual mode is explicitly not_applicable and ingress threshold needs exactly two complete samples', () => {
    const [, manual] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { fixture: fixtureFile(env, { rows: [schedule('m1', { manual: true })], checks: ['OBS-06'] }) }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-06',
    );
    expect(manual.checks[0]).toMatchObject({ state: 'not_applicable', reason: 'manual_mode' });
    const mk = (samples) => [
      nativeEvent('n1', '2027-01-01T08:10:00.000Z'),
      ...samples.map((at, i) => ({ kind: 'sample', sampleId: 's' + i, at, complete: true })),
    ];
    const one = analyze({ checkId: 'OBS-06', rows: mk(['2027-01-01T08:12:00.000Z']), window: W, complete: true, independent: true });
    const two = analyze({
      checkId: 'OBS-06',
      rows: mk(['2027-01-01T08:12:00.000Z', '2027-01-01T08:13:00.000Z']),
      window: W,
      complete: true,
      independent: true,
    });
    expect(one.findings.filter((f) => f.reason === 'expected_ingress_missing')).toHaveLength(0);
    expect(one.check.state).toBe('unknown');
    expect(two.findings.filter((f) => f.reason === 'expected_ingress_missing')).toHaveLength(1);
  });
});

// ── AC-12 comparison ─────────────────────────────────────────────────────────
describe('AC-12 · symptom, attribution, native recovery and recurrence', () => {
  const old = { session: 's-old', offset: 99, reason: 'missing', file: 'archived' };
  const handled = (session) => ({
    session,
    offset: 7,
    reason: 'archive_handled',
    file: 'archived',
    lookup: 'catch_up_transcript_archived',
    repeatWarnings: 0,
  });
  const progress = (session) => ({
    session,
    offset: 5,
    reason: 'live_progress',
    file: 'live',
    previousOffset: 3,
    inserted: 2,
    replayDiagnostics: 0,
  });
  async function saveScan(e, rows, window, { complete = true, prior } = {}) {
    const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows, complete, checks: ['OBS-01'] }) });
    const args = ['scan', '--scope', sc, '--from', window.from, '--until', window.until, '--save'];
    if (prior) args.push('--prior', prior);
    const p = spawnSync(process.execPath, ['scripts/dev/pd-observatory.mjs', ...args, '--json'], {
      cwd: e.isolated,
      encoding: 'utf8',
    });
    expect([0, 2]).toContain(p.status);
    return JSON.parse(p.stdout);
  }
  function planFor(before, overrides = {}) {
    return {
      schema: 'pd.observatory.plan.v1',
      planRef: 'p1',
      beforeRef: before.reportId,
      beforeDigest: digest(before),
      checkId: 'OBS-01',
      revision: 1,
      scopeRef: before.checks[0].scopeRef,
      targetRef: 'possible_archive_misclassification',
      changeAxis: 'loadedVersion',
      opportunity: 'archive_recovery',
      success: 'archive_recognized_and_progress',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'control_preserved', 'no_replay'],
      requiredEvidence: [],
      windowHours: 24,
      ...overrides,
    };
  }
  it('requires new archive handling plus an independent progress control; silence/collection stop never passes', async () => {
    const e = makeEnv();
    try {
      const before = await saveScan(e, [{ ...old, at: W.from }], W);
      expect(before.findings[0].reason).toBe('possible_archive_misclassification');
      const plan = put(e, planFor(before));
      const [sealCode, sealResult] = cli(e, 'plan', '--seal', plan);
      expect(sealCode).toBe(0);
      expect(sealResult).toMatchObject({ sealed: true, plan });
      // true recovery
      const after = await saveScan(
        e,
        [
          { ...handled('new-session'), at: W2.from },
          { ...progress('progress-session'), at: W2.from },
        ],
        W2,
      );
      const [c1, cmp1] = cli(
        e,
        'compare',
        '--before',
        before.persistence.name,
        '--after',
        after.persistence.name,
        '--plan',
        plan,
      );
      expect(c1).toBe(0);
      expect(cmp1).toMatchObject({
        verdict: 'offline_pass',
        symptom: 'offline_only',
        attribution: 'offline_only',
        behavior: 'not_evaluated',
        nativeRecovery: 'unverified',
      });
      expect(cmp1.guardrails.every((g) => g.status === 'pass')).toBe(true);
      expect(new Set(cmp1.guardrails.map((g) => g.name)).size).toBe(cmp1.guardrails.length);
      // warnings zero but collection stopped (partial coverage) — must not pass
      const silent = await saveScan(e, [], W2, { complete: false });
      const [c2, cmp2] = cli(
        e,
        'compare',
        '--before',
        before.persistence.name,
        '--after',
        silent.persistence.name,
        '--plan',
        plan,
      );
      expect(c2).toBe(2);
      expect(['incomparable', 'insufficient_evidence']).toContain(cmp2.verdict);
      expect(cmp2.nativeRecovery).toBe('unverified');
      // control missing
      const noControl = await saveScan(e, [{ ...handled('new-session'), at: W2.from }], W2);
      const [, cmp3] = cli(
        e,
        'compare',
        '--before',
        before.persistence.name,
        '--after',
        noControl.persistence.name,
        '--plan',
        plan,
      );
      expect(cmp3.verdict).toBe('insufficient_evidence');
      expect(cmp3.missingEvidence).toEqual(expect.arrayContaining(['new_progress_control_opportunity']));
      // replayed old opportunity cannot count as new
      const replayed = await saveScan(
        e,
        [
          { ...handled('s-old'), offset: 99, at: W2.from },
          { ...progress('progress-session'), at: W2.from },
        ],
        W2,
      );
      const [, cmp4] = cli(
        e,
        'compare',
        '--before',
        before.persistence.name,
        '--after',
        replayed.persistence.name,
        '--plan',
        plan,
      );
      expect(cmp4.verdict).toBe('insufficient_evidence');
      expect(cmp4.missingEvidence).toContain('fresh_opportunities_after_loaded_version');
      // recurrence: target finding appears again in a later window → persists
      const again = await saveScan(e, [{ ...old, at: W3.from }], W3);
      const [, cmp5] = cli(
        e,
        'compare',
        '--before',
        before.persistence.name,
        '--after',
        again.persistence.name,
        '--plan',
        plan,
      );
      expect(cmp5.verdict).toBe('persists');
      expect(cmp5.symptom).toBe('observed_again');
      expect(cmp5.nativeRecovery).toBe('unverified');
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });
});

// ── AC-13 limits, exit codes and compact outputs ─────────────────────────────
describe('AC-13 · bounded reads/outputs, partial vs findings and exit codes', () => {
  it('handles UTC half-open boundaries and keeps finding + partial independent', () => {
    const rows = [
      { session: 's', offset: 1, reason: 'missing', file: 'archived', at: W.until },
      { session: 's', offset: 1, reason: 'missing', file: 'archived', at: W.from },
      { session: 's', offset: 1, reason: 'missing', file: 'archived', at: '2027-01-01T15:29:59.999Z' },
      { session: 's', offset: 1, reason: 'missing', file: 'archived', at: '2027-01-01T07:59:59.999Z' },
      { session: 's2', offset: 2, reason: 'archive_handled', file: 'archived', lookup: 'catch_up_transcript_archived', repeatWarnings: 0, at: W.from },
    ];
    const sc = scopeFile(env, { hosts: ['codex'], fixture: fixtureFile(env, { rows, complete: false, checks: ['OBS-01'] }) });
    const p = spawnSync(process.execPath, ['scripts/dev/pd-observatory.mjs', 'scan', '--scope', sc, '--from', W.from, '--until', W.until], {
      cwd: env.isolated,
      encoding: 'utf8',
    });
    expect(p.status).toBe(2); // partial coverage even with findings
    expect(p.stdout).toContain('覆盖不完整');
    expect(p.stdout).toContain('possible_archive_misclassification');
    const [, r] = cli(env, 'scan', '--scope', sc, '--from', W.from, '--until', W.until);
    expect(r.checks[0].metrics).toMatchObject({ rawRows: 3, uniqueWarningEvents: 2 });
    expect(r.checks[0].eligible).toBe(2);
    expect(r.findings.length).toBeGreaterThan(0);
    expect(r.partialCoverage).toBe(true);
    expect(r.samples.some((s) => s.disposition === 'archive_handled')).toBe(true);
    expect(r.state).toBe('finding');
  });

  it('rejects an oversized fixture source (8 MiB limit) and shrinks an oversized report instead of losing failure semantics', () => {
    const big = '{"scenario":"huge","complete":true,"rows":[]}' + ' '.repeat(8 * 1024 * 1024 + 10);
    const bigName = put(env, big, 'oversized.json');
    const [code, err] = cli(
      env,
      'scan',
      '--scope',
      scopeFile(env, { hosts: ['codex'], fixture: bigName }),
      '--from',
      W.from,
      '--until',
      W.until,
      '--checks',
      'OBS-01',
    );
    expect(code).toBe(3);
    expect(err.reason).toBe('read_limit');

    // 12000 decisions produce >1MiB report → shrink keeps a valid single JSON object
    const rows = Array.from({ length: 12000 }, (_, i) => ({
      decisionId: 'd' + i,
      at: W.from,
      host: 'openclaw',
      version: 'v1',
      rule: 'r1',
      activation: 'a1',
      evalPoint: 'tool_call',
      mode: 'live',
      session: 's' + (i % 5),
      exprResult: 'true',
    }));
    const sc = scopeFile(env, { hosts: ['openclaw'], fixture: fixtureFile(env, { rows, checks: ['OBS-03'] }) });
    const p = spawnSync(
      process.execPath,
      ['scripts/dev/pd-observatory.mjs', 'scan', '--scope', sc, '--from', W.from, '--until', W.until, '--checks', 'OBS-03', '--json'],
      { cwd: env.isolated, encoding: 'utf8', timeout: 60000 },
    );
    expect(p.status).toBe(0);
    expect(Buffer.byteLength(p.stdout)).toBeLessThanOrEqual(1024 * 1024);
    const r = JSON.parse(p.stdout);
    expect(r.limits.truncated).toBe(true);
    expect(r.limits.samplesTruncated).toBeGreaterThan(0);
    expect(r.checks[0].truncated).toBe(true);
    expect(r.checks[0].metrics.liveDecisions).toBe(12000);
  });

  it('maps internal/cleanup errors to exit 4 and refuses cleanly when output cannot be written', async () => {
    const cliMod = await loadCliModule(env);
    expect(cliMod.classifyError(new Error('cleanup_failed'))).toMatchObject({
      result: { code: 'cleanup_failed', reason: 'cleanup_failed' },
      exitCode: 4,
    });
    expect(cliMod.classifyError(new TypeError('boom'))).toMatchObject({
      result: { code: 'internal_error', reason: 'input_or_read_failed' },
      exitCode: 4,
    });
    expect(cliMod.classifyError(new Error('invalid_scope'))).toMatchObject({
      result: { code: 'refused', reason: 'invalid_scope' },
      exitCode: 3,
    });
    expect(cliMod.classifyError(Object.assign(new Error('nope'), { code: 'ENOSPC' })).exitCode).toBe(4);

    // blocked output directory → structured refusal, no artifact written
    const e = makeEnv();
    try {
      fs.writeFileSync(path.join(e.isolated, 'artifacts'), 'blocker');
      const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows: [], checks: ['OBS-01'] }) });
      const [code, err] = cli(e, 'scan', '--scope', sc, '--from', W.from, '--until', W.until, '--save');
      expect(code).toBe(3);
      expect(err.code).toBe('refused');
      expect(err.nextAction).toBeTruthy();
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('enforces window and threshold boundaries (N-1 / N / N+1)', () => {
    const sc = scopeFile(env, { hosts: ['codex'], fixture: fixtureFile(env, { rows: [], checks: ['OBS-01'] }) });
    const atHours = (h) => new Date(Date.parse('2026-12-25T00:00:00.000Z') + h * 3600000).toISOString();
    expect(cli(env, 'scan', '--scope', sc, '--from', atHours(0), '--until', atHours(167.999))[0]).toBe(0);
    expect(cli(env, 'scan', '--scope', sc, '--from', atHours(0), '--until', atHours(168))[0]).toBe(0);
    expect(cli(env, 'scan', '--scope', sc, '--from', atHours(0), '--until', atHours(168.001))[1]).toMatchObject({ reason: 'invalid_window' });
    // OBS-01 repeat boundary 2/3 events
    const mkRepeat = (n) => [
      ...Array.from({ length: n }, (_, i) => ({
        session: 'r',
        offset: 2,
        reason: 'missing',
        file: 'live',
        at: new Date(Date.parse(W.from) + i * 600000).toISOString(),
      })),
    ];
    expect(analyze({ checkId: 'OBS-01', rows: mkRepeat(2), window: W, complete: true, independent: true }).findings.filter((f) => f.reason.startsWith('repeated')).length).toBe(0);
    expect(analyze({ checkId: 'OBS-01', rows: mkRepeat(3), window: W, complete: true, independent: true }).findings.some((f) => f.reason === 'repeated_warnings')).toBe(true);
  });
});

// ── AC-17 continuous mode, retention and restart ─────────────────────────────
describe('AC-17 · continuous external runs, restart, history and retention', () => {
  it('maintains legal history across processes, rejects missing/extra priors and isolates workspaces', async () => {
    const e = makeEnv();
    try {
      const mkScope = (rows) => scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows, checks: ['OBS-01'] }) });
      const runCli = (args) => {
        const p = spawnSync(process.execPath, ['scripts/dev/pd-observatory.mjs', ...args, '--json'], {
          cwd: e.isolated,
          encoding: 'utf8',
        });
        return [p.status, JSON.parse(p.stdout)];
      };
      const rowAt = (w, extra = {}) => ({ session: 's-cont', offset: 4, reason: 'live_progress', file: 'live', previousOffset: 3, inserted: 1, replayDiagnostics: 0, at: w.from, ...extra });
      // round 1 (process 1)
      const [c1, r1] = runCli(['scan', '--scope', mkScope([rowAt(W)]), '--from', W.from, '--until', W.until, '--save']);
      expect(c1).toBe(0);
      // round 2 (process 2, restart) with explicit prior
      const [c2, r2] = runCli(['scan', '--scope', mkScope([rowAt(W2)]), '--from', W2.from, '--until', W2.until, '--save', '--prior', r1.persistence.name]);
      expect(c2).toBe(0);
      expect(r2.diff.baseline).toMatchObject({ kind: 'explicit_priors', count: 1 });
      expect(r2.diff.baseline.reportRefs).toEqual([r1.reportId]);
      // duplicate run of same round must not escalate (normalized diff identical)
      const [c2b, r2b] = runCli(['scan', '--scope', mkScope([rowAt(W2)]), '--from', W2.from, '--until', W2.until, '--prior', r1.persistence.name]);
      expect(c2b).toBe(0);
      const norm = (x) => {
        const y = normalizeReport(x);
        delete y.persistence;
        return y;
      };
      expect(norm(r2b)).toEqual(norm(r2));
      // round 3, two priors
      const [c3, r3] = runCli(['scan', '--scope', mkScope([rowAt(W3)]), '--from', W3.from, '--until', W3.until, '--save', '--prior', r1.persistence.name, '--prior', r2.persistence.name]);
      expect(c3).toBe(0);
      expect(r3.diff.baseline.count).toBe(2);
      // round 4, three priors allowed
      const [c4, r4] = runCli([
        'scan', '--scope', mkScope([rowAt(W4)]), '--from', W4.from, '--until', W4.until, '--save',
        '--prior', r1.persistence.name, '--prior', r2.persistence.name, '--prior', r3.persistence.name,
      ]);
      expect(c4).toBe(0);
      expect(r4.diff.baseline.count).toBe(3);
      // 4 priors rejected
      const four = runCli([
        'scan', '--scope', mkScope([rowAt(W4)]), '--from', W4.from, '--until', W4.until,
        '--prior', r1.persistence.name, '--prior', r2.persistence.name, '--prior', r3.persistence.name, '--prior', r4.persistence.name,
      ]);
      expect(four[0]).toBe(3);
      expect(four[1].reason).toBe('invalid_options');
      // lost report → explicit refusal, never treated as first run
      const lost = runCli(['scan', '--scope', mkScope([rowAt(W4)]), '--from', W4.from, '--until', W4.until, '--prior', 'missing-report.json']);
      expect(lost[0]).toBe(3);
      expect(lost[1].code).toBe('refused');

      // changing workspace (scopeRef) isolates objects: no changes leak across scopes
      const reportA = await loadCliModule(e).then((m) =>
        m.main(['scan', '--scope', mkScope([rowAt(W)]), '--from', W.from, '--until', W.until]),
      );
      const b1 = await loadCliModule(e).then((m) =>
        m.main(['scan', '--scope', mkScope([rowAt(W)]), '--from', W.from, '--until', W.until], undefined),
      );
      expect(Array.isArray(reportA.samples)).toBe(true);
      expect(Array.isArray(b1.samples)).toBe(true);
      const scopeA = reportA.checks[0].scopeRef;
      const scopeB = 'different-workspace-scope';
      const diff = computeDiff({
        current: { ...reportA, checks: [{ ...reportA.checks[0], scopeRef: scopeB }] },
        priors: [reportA],
      });
      expect(diff.changes).toHaveLength(0);
      expect(diff.blocked.some((b) => b.reason === 'baseline_missing_for_check')).toBe(true);
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('rolls retention by budget, protects frozen baselines/pending plans and refuses when capacity cannot be freed', async () => {
    const e = makeEnv();
    try {
      const m = await loadCliModule(e);
      const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows: [], checks: ['OBS-01'] }) });
      const baseArgs = ['scan', '--scope', sc, '--from', W.from, '--until', W.until, '--save'];
      const savedIds = [];
      for (let i = 0; i < 30; i++) {
        const r = await m.main(baseArgs);
        savedIds.push(r.reportId);
      }
      expect(fs.readdirSync(e.saved).filter((n) => n.endsWith('.json'))).toHaveLength(30);
      // 31st save rolls the oldest unprotected report
      const r31 = await m.main(baseArgs);
      expect(r31.persistence.evicted).toHaveLength(1);
      expect(r31.persistence.evicted[0]).toBe(savedIds[0] + '.json');
      expect(fs.existsSync(path.join(e.saved, savedIds[0] + '.json'))).toBe(false);
      expect(fs.readdirSync(e.saved).filter((n) => n.endsWith('.json'))).toHaveLength(30);

      // freeze the now-oldest report with a pending plan
      const remaining = fs
        .readdirSync(e.saved)
        .filter((n) => n.endsWith('.json'))
        .map((n) => ({ name: n, mtime: fs.statSync(path.join(e.saved, n)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);
      const protectedBaseline = remaining[0].name;
      const protectedId = protectedBaseline.slice(0, -5);
      put(e, { schema: 'pd.observatory.plan.v1', planRef: 'pending', beforeRef: protectedId }, 'pending-plan.json');
      const r32 = await m.main(baseArgs);
      expect(r32.persistence.evicted).toEqual([remaining[1].name]);
      expect(fs.existsSync(path.join(e.saved, protectedBaseline))).toBe(true);
      // protected baseline's evidence references stay resolvable
      const baseline = JSON.parse(fs.readFileSync(path.join(e.saved, protectedBaseline), 'utf8'));
      const refs = new Set(baseline.evidence.map((x) => x.ref));
      expect(baseline.findings.every((f) => f.evidenceRefs.every((r) => refs.has(r)))).toBe(true);

      // age-based eviction: 15-day-old unprotected report is evicted even below count
      const oldName = 'old-report.json';
      const oldReport = { ...baseline, reportId: 'old-report' };
      fs.writeFileSync(path.join(e.saved, oldName), JSON.stringify(oldReport));
      const oldTime = new Date(Date.now() - 15 * 86400000);
      fs.utimesSync(path.join(e.saved, oldName), oldTime, oldTime);
      const beforeCount = fs.readdirSync(e.saved).filter((n) => n.endsWith('.json')).length;
      await m.main(baseArgs);
      expect(fs.existsSync(path.join(e.saved, oldName))).toBe(false);
      expect(beforeCount).toBe(31);
      expect(fs.readdirSync(e.saved).filter((n) => n.endsWith('.json')).length).toBe(30);

      // protect every remaining report via plans → capacity cannot be freed → refuse
      const current = fs.readdirSync(e.saved).filter((n) => n.endsWith('.json'));
      for (const n of current) {
        put(e, { schema: 'pd.observatory.plan.v1', planRef: 'p-' + n.slice(0, 8), beforeRef: n.slice(0, -5) }, 'protect-' + n);
      }
      await expect(m.main(baseArgs)).rejects.toThrow('retention_limit');
      const after = fs.readdirSync(e.saved).filter((n) => n.endsWith('.json'));
      expect(after.sort()).toEqual(current.sort());
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });
});

// ── QC remediation · retention plan-first eviction and frozen-plan seal ──────
describe('QC remediation · expired frozen baseline never deletes fresh evidence; seal blocks plan drift', () => {
  it('refuses with retention_limit and deletes NOTHING when only an expired frozen baseline blocks (plan-first eviction)', async () => {
    const e = makeEnv();
    try {
      const m = await loadCliModule(e);
      const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows: [], checks: ['OBS-01'] }) });
      const baseArgs = ['scan', '--scope', sc, '--from', W.from, '--until', W.until, '--save'];
      for (let i = 0; i < 30; i++) await m.main(baseArgs);
      // Freeze the oldest report via a pending plan, then age it past retention.
      // QC reproduction of the old behaviour: the age condition stayed true for the
      // protected baseline, the loop evicted every fresh unprotected report and THEN
      // still refused — destroying valid evidence for nothing (red).
      const remaining = fs
        .readdirSync(e.saved)
        .filter((n) => n.endsWith('.json'))
        .map((n) => ({ name: n, mtime: fs.statSync(path.join(e.saved, n)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);
      const frozen = remaining[0].name;
      put(e, { schema: 'pd.observatory.plan.v1', planRef: 'expired-baseline', beforeRef: frozen.slice(0, -5) }, 'expired-baseline.json');
      const oldTime = new Date(Date.now() - 20 * 86400000);
      fs.utimesSync(path.join(e.saved, frozen), oldTime, oldTime);
      const beforeFiles = fs.readdirSync(e.saved).filter((n) => n.endsWith('.json')).sort();
      expect(beforeFiles).toHaveLength(30);
      await expect(m.main(baseArgs)).rejects.toThrow('retention_limit');
      // green: nothing was deleted; every fresh report survives untouched
      const afterFiles = fs.readdirSync(e.saved).filter((n) => n.endsWith('.json')).sort();
      expect(afterFiles).toEqual(beforeFiles);
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('still evicts stale UNPROTECTED reports below and above capacity (fresh protection unaffected)', async () => {
    const e = makeEnv();
    try {
      const m = await loadCliModule(e);
      const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows: [], checks: ['OBS-01'] }) });
      const baseArgs = ['scan', '--scope', sc, '--from', W.from, '--until', W.until, '--save'];
      const r1 = await m.main(baseArgs);
      // a stale unprotected report is evicted even far below capacity
      const staleName = 'stale-report.json';
      fs.writeFileSync(path.join(e.saved, staleName), JSON.stringify({ ...r1, reportId: 'stale-report' }));
      const staleTime = new Date(Date.now() - (LIMITS.maxSavedAgeDays + 1) * 86400000);
      fs.utimesSync(path.join(e.saved, staleName), staleTime, staleTime);
      const r2 = await m.main(baseArgs);
      expect(fs.existsSync(path.join(e.saved, staleName))).toBe(false);
      expect(r2.persistence.evicted).toContain(staleName);
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });

  it('plan seal: missing seal, digest drift on a VALID modified plan, restore reopens acceptance', async () => {
    const e = makeEnv();
    try {
      const sc = scopeFile(e, { hosts: ['codex'], fixture: fixtureFile(e, { rows: [{ session: 's', offset: 1, reason: 'missing', file: 'archived', at: W.from }], checks: ['OBS-01'] }) });
      const [, r0] = cli(e, 'scan', '--scope', sc, '--from', W.from, '--until', W.until, '--save');
      const plan = {
        schema: 'pd.observatory.plan.v1',
        planRef: 'seal-p1',
        beforeRef: r0.reportId,
        beforeDigest: digest(r0),
        checkId: 'OBS-01',
        revision: 1,
        scopeRef: r0.checks[0].scopeRef,
        targetRef: 'possible_archive_misclassification',
        changeAxis: 'loadedVersion',
        opportunity: 'archive_recovery',
        success: 'archive_recognized_and_progress',
        minNew: 1,
        guardrails: ['coverage_not_lower', 'control_preserved', 'no_replay'],
        requiredEvidence: [],
        windowHours: 24,
      };
      const planName = put(e, plan, 'seal-plan.json');
      // (a) no seal → refuse outright
      const [c0, rSeal0] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r0.persistence.name, '--plan', planName);
      expect(c0).toBe(3);
      expect(rSeal0).toMatchObject({ code: 'refused', reason: 'plan_seal_missing' });
      // (b) seal → fixture compare works; a VALID modified plan drifts from the seal → refuse
      const [cSeal, sealResult] = cli(e, 'plan', '--seal', planName);
      expect(cSeal).toBe(0);
      expect(sealResult).toMatchObject({ sealed: true, plan: planName });
      // same-report compare is refused for its own reasons (identical windows), so
      // assert on the seal mechanism, not the verdict: drift must be caught BEFORE compare.
      const planPath = path.join(e.tmp, planName);
      const originalBytes = fs.readFileSync(planPath, 'utf8');
      fs.writeFileSync(planPath, JSON.stringify({ ...plan, minNew: 2 }));
      const [c1, rDrift] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r0.persistence.name, '--plan', planName);
      expect(c1).toBe(3);
      expect(rDrift).toMatchObject({ code: 'refused', reason: 'plan_digest_mismatch' });
      // (c) restoring the exact original bytes reopens the acceptance path
      fs.writeFileSync(planPath, originalBytes);
      const [c2, rOk] = cli(e, 'compare', '--before', r0.persistence.name, '--after', r0.persistence.name, '--plan', planName);
      expect(c2).not.toBe(3);
      expect(rOk.reason).not.toBe('plan_digest_mismatch');
    } finally {
      fs.rmSync(e.isolated, { recursive: true, force: true });
    }
  });
});

// ── AC-18 native recovery guards ─────────────────────────────────────────────
describe('AC-18 · compare refuses native recovery for tamper, replay, version mismatch, missing control and truncation', () => {
  const gateRow = (kind, call, at, extra = {}) => ({
    kind,
    session: extra.session ?? 'session-a',
    turn: extra.turn ?? 'turn-1',
    call,
    at,
    tool: 'exec',
    paramsRef: 'params-a',
    ...(kind === 'deny' || kind === 'allow' ? { mode: 'live', winner: true, turnEnd: false } : {}),
    ...extra,
  });
  function wrap(result, { window, sourceKind = 'real', reportId = randomUUID(), loaded }) {
    return {
      schema: 'pd.observatory.report.v1',
      reportId,
      generatedAt: new Date().toISOString(),
      window,
      observerVersion: '0.2.0',
      thresholdsVersion: 'obs-thresholds-v1',
      sourceKind,
      scope: { hosts: ['openclaw'], scopeRefs: [{ host: 'openclaw', scopeRef: result.check.scopeRef }] },
      versions: { loadedByHost: loaded ? [{ host: 'openclaw', scopeRef: result.check.scopeRef, ...loaded }] : [] },
      coverage: [{ ref: 'c1', source: sourceKind === 'fixture' ? 'fixture' : 'projection', host: 'openclaw', status: 'complete' }],
      checks: [result.check],
      findings: result.findings,
      cases: result.cases,
      evidence: result.evidence,
      samples: result.samples,
      objects: result.objects,
      limits: {},
      authorization: { ref: 'auth-ac18', purpose: 'observatory_maintenance_scan', generation: 'gen-1', host: 'openclaw', workspaceRef: 'wpref-ac18-001', expiresAt: Date.now() + 600000 },
    };
  }
  const AUTH_CTX = { authorization: { verified: true, ref: 'auth-ac18', purpose: 'observatory_maintenance_scan', generation: 'gen-1', host: 'openclaw', workspaceRef: 'wpref-ac18-001' } };
  const FULL_LOADED = { version: 'v2', loadedAt: W2.from, trust: 'native', instance: 'inst-a', evidenceRef: 'ld-1' };
  function build({ afterRows, afterAt = W2.from, beforeRows, loaded = FULL_LOADED, afterLoaded, truncate = false, sourceKind = 'real' }) {
    const scopeRef = 'sc-1';
    const beforeRes = analyze({
      checkId: 'OBS-04',
      rows: beforeRows ?? [
        gateRow('deny', 'c1', W.from),
        gateRow('conflict', 'c1', W.from),
        gateRow('refused', 'c1', W.from),
      ],
      window: W,
      complete: true,
      independent: true,
      scopeRef,
      host: 'openclaw',
    });
    const afterRes = analyze({
      checkId: 'OBS-04',
      rows: afterRows ?? [
        gateRow('deny', 'c-new', afterAt),
        gateRow('refused', 'c-new', afterAt),
        gateRow('allow', 'c-ctl', afterAt),
        gateRow('started', 'c-ctl', afterAt),
        gateRow('post_success', 'c-ctl', afterAt),
      ],
      window: W2,
      complete: true,
      independent: true,
      scopeRef,
      host: 'openclaw',
    });
    const before = wrap(beforeRes, { window: W, sourceKind, loaded: { version: 'v1', loadedAt: W.from, trust: 'native', instance: 'inst-a', evidenceRef: 'ld-1' } });
    const after = wrap(afterRes, { window: W2, sourceKind, loaded: afterLoaded ?? loaded });
    // native loading receipt referenced by evidenceRef, produced by the trusted caller
    after.evidence = [
      ...after.evidence,
      { ref: 'ld-1', originRef: 'origin-1', producer: 'trusted_caller', derivedFrom: [], trust: 'native', scopeRef: 'sc-1', observedAt: W2.from, coverageRef: 'c1', factCode: 'loaded_version_receipt', host: 'openclaw', instance: 'inst-a', version: 'v2' },
    ];
    if (truncate) after.limits.truncated = true;
    const plan = {
      schema: 'pd.observatory.plan.v1',
      planRef: 'p1',
      beforeRef: before.reportId,
      beforeDigest: digest(before),
      checkId: 'OBS-04',
      revision: 1,
      scopeRef,
      targetRef: 'refusal_receipt_conflict',
      targetVersion: 'v2',
      instance: 'inst-a',
      changeAxis: 'loadedVersion',
      opportunity: 'denied_call',
      success: 'refusal_receipt_with_control',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'refusal_preserved', 'actual_execution_conflict_retained'],
      requiredEvidence: ['loaded_at', 'eligible_input', 'native_receipt', 'control_observation'],
      windowHours: 24,
    };
    return { before, after, plan };
  }
  it('accepts only complete same-type new opportunities with loaded binding and control', () => {
    const { before, after, plan } = build({});
    const cmp = compare(before, after, plan, AUTH_CTX);
    expect(cmp.verdict).toBe('recovered_in_scope');
    expect(cmp).toMatchObject({ attribution: 'bound_to_loaded_target', nativeRecovery: 'recovered_in_scope', behavior: 'not_evaluated' });
    expect(cmp.guardrails.every((g) => g.status === 'pass')).toBe(true);
  });
  it('rejects version mismatch, replay, missing control, truncation, tampered plan and mixed source kinds', () => {
    // loaded version does not match target version
    const v = build({ afterLoaded: { version: 'v1', loadedAt: W2.from, trust: 'native', instance: 'inst-a', evidenceRef: 'ld-1' } });
    const r1 = compare(v.before, v.after, v.plan, AUTH_CTX);
    expect(r1.verdict).toBe('insufficient_evidence');
    expect(r1.missingEvidence).toContain('loaded_target_version_mismatch');
    expect(r1.nativeRecovery).toBe('unverified');

    // opportunities before loadedAt
    const early = build({
      afterAt: W2.from,
      afterLoaded: { version: 'v2', loadedAt: '2027-01-01T15:31:00.000Z', trust: 'native' },
      afterRows: [
        gateRow('deny', 'c-new', W2.from),
        gateRow('refused', 'c-new', W2.from),
        gateRow('allow', 'c-ctl', W2.from),
        gateRow('started', 'c-ctl', W2.from),
        gateRow('post_success', 'c-ctl', W2.from),
      ],
    });
    const rEarly = compare(early.before, early.after, early.plan, AUTH_CTX);
    expect(rEarly.verdict).toBe('insufficient_evidence');
    expect(rEarly.missingEvidence).toContain('opportunity_before_loaded_at');

    // replayed old opportunity
    const replay = build({
      afterRows: [
        gateRow('deny', 'c1', W2.from),
        gateRow('refused', 'c1', W2.from),
        gateRow('allow', 'c-ctl', W2.from),
        gateRow('started', 'c-ctl', W2.from),
        gateRow('post_success', 'c-ctl', W2.from),
      ],
    });
    const rReplay = compare(replay.before, replay.after, replay.plan, AUTH_CTX);
    expect(rReplay.verdict).toBe('insufficient_evidence');

    // control disappeared
    const noCtrl = build({
      afterRows: [gateRow('deny', 'c-new', W2.from), gateRow('refused', 'c-new', W2.from)],
    });
    const rCtrl = compare(noCtrl.before, noCtrl.after, noCtrl.plan, AUTH_CTX);
    expect(rCtrl.verdict).toBe('insufficient_evidence');
    expect(rCtrl.missingEvidence).toEqual(expect.arrayContaining(['control_preserved', 'normal_execution_control']));

    // truncated after samples
    const trunc = build({ truncate: true });
    const rTrunc = compare(trunc.before, trunc.after, trunc.plan, AUTH_CTX);
    expect(rTrunc.verdict).toBe('insufficient_evidence');
    expect(rTrunc.missingEvidence).toContain('after_samples_truncated');

    // tampered plan: changing accepted fields invalidates the frozen digest / whitelist
    const base = build({});
    expect(() => compare(base.before, base.after, { ...base.plan, minNew: 0 })).toThrow('invalid_evidence');
    expect(() => compare(base.before, base.after, { ...base.plan, extraField: true })).toThrow('invalid_evidence');
    const original = compare(base.before, base.after, base.plan, AUTH_CTX);
    const tampered = compare(base.before, { ...base.after }, { ...base.plan, targetRef: 'post_for_denied_unresolved' }, AUTH_CTX);
    expect(tampered.planDigest).not.toBe(original.planDigest);
    expect(tampered.verdict).not.toBe('recovered_in_scope');
    // source kind change is incomparable
    const mixed = { ...base.after, sourceKind: 'fixture' };
    expect(compare(base.before, mixed, base.plan, AUTH_CTX).verdict).toBe('incomparable');
  });
  it('QC remediation · evidence floor cannot be weakened by plan, source labels or partial coverage', () => {
    const base = build({});
    // (1) empty plan.requiredEvidence + no loading entry at all: every floor item missing
    const noBinding = compare(
      base.before,
      { ...base.after, versions: { ...base.after.versions, loadedByHost: [] } },
      { ...base.plan, requiredEvidence: [] },
      AUTH_CTX,
    );
    expect(noBinding.verdict).toBe('insufficient_evidence');
    expect(noBinding.nativeRecovery).toBe('unverified');
    expect(noBinding.missingEvidence).toEqual(
      expect.arrayContaining(['loaded_host_scope_binding', 'loaded_at']),
    );
    // (2) a loading entry whose scopeRef disagrees is not a binding
    const wrongScope = compare(
      base.before,
      {
        ...base.after,
        versions: {
          ...base.after.versions,
          loadedByHost: [{ host: 'openclaw', scopeRef: 'sc-other', version: 'v2', loadedAt: W2.from, trust: 'native' }],
        },
      },
      base.plan,
      AUTH_CTX,
    );
    expect(wrongScope.verdict).toBe('insufficient_evidence');
    expect(wrongScope.missingEvidence).toContain('loaded_host_scope_binding');
    // (3) partial coverage can never carry a native recovery verdict: with BOTH
    // sides partial the coverage guardrail passes, so the floor itself must fire
    const partialize = (r) => ({ ...r, coverage: r.coverage.map((c) => ({ ...c, status: 'partial' })) });
    const beforePartial = partialize(base.before);
    const partialPlan = { ...base.plan, beforeDigest: digest(beforePartial) };
    const partial = compare(beforePartial, partialize(base.after), partialPlan, AUTH_CTX);
    expect(partial.missingEvidence).toContain('complete_after_coverage');
    // (4) a plan without targetVersion is refused the version binding
    const noTarget = { ...base.plan };
    delete noTarget.targetVersion;
    const noTv = compare(base.before, base.after, noTarget, AUTH_CTX);
    expect(noTv.verdict).toBe('insufficient_evidence');
    expect(noTv.missingEvidence).toContain('loaded_target_version_binding');
    // (5) loadedAt after the new opportunities (stale binding) is refused
    const lateLoad = compare(
      base.before,
      {
        ...base.after,
        versions: {
          ...base.after.versions,
          loadedByHost: [{ host: 'openclaw', scopeRef: 'sc-1', version: 'v2', loadedAt: '2027-01-01T23:00:00.000Z', trust: 'native' }],
        },
      },
      base.plan,
      AUTH_CTX,
    );
    expect(lateLoad.missingEvidence).toContain('opportunity_before_loaded_at');
  });
});
