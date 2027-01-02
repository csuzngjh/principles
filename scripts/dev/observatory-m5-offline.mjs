#!/usr/bin/env node
// PD Observatory — M5 offline simulation.
// Drives the real CLI (scan --save / compare) in an isolated temp copy with
// synthetic fixtures rebuilt from the historical 213-warning Codex archive
// case. Every comparison here is OFFLINE ONLY: the strongest verdict is
// `offline_pass` (`nativeRecovery=unverified`). It never reads a real
// workspace, an installed runtime or the host worktree's artifact store, and
// it must never be cited as real recovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest } from './observatory-checks.mjs';

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-m5-'));
const devRoot = path.join(iso, 'scripts', 'dev');
const inputRoot = path.join(iso, '.tmp', 'observatory');
const savedRoot = path.join(iso, 'artifacts', 'pd-observatory');
fs.mkdirSync(devRoot, { recursive: true });
fs.mkdirSync(inputRoot, { recursive: true });
fs.mkdirSync(savedRoot, { recursive: true });
for (const file of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
  fs.copyFileSync(path.join(scriptRoot, file), path.join(devRoot, file));
}

const W1 = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
const W3 = { from: '2027-01-01T23:00:00.000Z', until: '2027-01-02T01:00:00.000Z' };
const OLD_SESSION = 'archive-session-213';

function put(obj, name) {
  fs.writeFileSync(path.join(inputRoot, name), typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
  return name;
}

function run(args) {
  const p = spawnSync(process.execPath, ['scripts/dev/pd-observatory.mjs', ...args, '--json'], {
    cwd: iso,
    encoding: 'utf8',
    timeout: 30000,
  });
  let json = null;
  try {
    json = JSON.parse(p.stdout);
  } catch {
    json = null;
  }
  return { status: p.status, json, stderr: p.stderr ?? '' };
}

function readSaved(name) {
  return JSON.parse(fs.readFileSync(path.join(savedRoot, name), 'utf8'));
}

function scan({ tag, rows, window, complete = true, prior }) {
  const fixture = put({ scenario: tag, complete, checks: ['OBS-01'], rows }, `${tag}-fixture.json`);
  const scope = put(
    { schema: 'pd.observatory.scope.v1', workspace: 'fixture', hosts: ['codex'], sources: ['fixture'], fixture },
    `${tag}-scope.json`,
  );
  const args = ['scan', '--scope', scope, '--from', window.from, '--until', window.until, '--save'];
  if (prior) args.push('--prior', prior);
  const r = run(args);
  const report = r.json;
  if (!report || !report.reportId || !report.persistence) {
    throw new Error(`scan ${tag} did not return a saved report: ${JSON.stringify(report)} ${r.stderr}`);
  }
  return { status: r.status, report, savedName: report.persistence.name, savedReport: readSaved(report.persistence.name) };
}

function freezePlan(tag, beforeSaved, overrides = {}) {
  const plan = {
    schema: 'pd.observatory.plan.v1',
    planRef: `m5-offline-${tag}`,
    beforeRef: beforeSaved.reportId,
    beforeDigest: digest(beforeSaved),
    checkId: 'OBS-01',
    revision: 1,
    scopeRef: beforeSaved.checks[0].scopeRef,
    targetRef: 'possible_archive_misclassification',
    changeAxis: 'loadedVersion',
    opportunity: 'archive_recovery',
    success: 'archive_recognized_and_progress',
    minNew: 1,
    guardrails: ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay'],
    requiredEvidence: [],
    windowHours: 24,
    ...overrides,
  };
  const planName = put(plan, `m5-plan-${tag}.json`);
  // Freeze the digest sidecar exactly as an external task would; compare later
  // refuses any plan whose content drifted from this independently saved seal.
  const seal = run(['plan', '--seal', planName]);
  if (seal.status !== 0 || seal.json?.sealed !== true) {
    throw new Error(`plan seal failed: ${JSON.stringify(seal.json)} ${seal.stderr}`);
  }
  return { plan, planName, planDigest: digest(plan), sealDigest: seal.json.digest };
}

function compare(beforeName, afterName, frozen) {
  const r = run(['compare', '--before', beforeName, '--after', afterName, '--plan', frozen.planName]);
  return { status: r.status, result: r.json };
}

function rowAt(window, i) {
  return {
    session: OLD_SESSION,
    offset: 99,
    reason: 'missing',
    file: 'archived',
    at: new Date(Date.parse(window.from) + i * 120000).toISOString(),
  };
}
const handled = (session, at) => ({
  session,
  offset: 7,
  reason: 'archive_handled',
  file: 'archived',
  lookup: 'catch_up_transcript_archived',
  repeatWarnings: 0,
  at,
});
const progress = (session, at) => ({
  session,
  offset: 5,
  reason: 'live_progress',
  file: 'live',
  previousOffset: 3,
  inserted: 2,
  replayDiagnostics: 0,
  at,
});
const findingSummary = (report) =>
  (report.findings ?? []).map((f) => ({
    reason: f.reason,
    priority: f.priority,
    occurrences: f.occurrences ?? f.count ?? null,
  }));

const checks = [];
function expect(name, actual, expected, ok) {
  const passed = ok === undefined ? JSON.stringify(actual) === JSON.stringify(expected) : Boolean(ok);
  checks.push({ name, ok: passed, expected, actual });
}

try {
  // 1) Baseline: repeated archive warnings look like misclassification.
  const before = scan({
    tag: 'm5-before',
    rows: Array.from({ length: 213 }, (_, i) => rowAt(W1, i)),
    window: W1,
  });
  const beforeFindings = findingSummary(before.report);
  expect('baseline is fixture', before.report.sourceKind, 'fixture');
  expect('baseline state', before.report.checks[0].state, 'finding');
  expect(
    'baseline detects target',
    beforeFindings.map((f) => f.reason),
    ['possible_archive_misclassification'],
    beforeFindings.some((f) => f.reason === 'possible_archive_misclassification'),
  );

  // 2) Freeze the plan against the saved baseline (as the protocol requires).
  const frozen = freezePlan('main', before.savedReport);
  expect('planDigest stable', frozen.planDigest, digest(JSON.parse(JSON.stringify(frozen.plan))));

  // 3) Post-fix window: new archive handling plus an independent live-progress control.
  const afterFix = scan({
    tag: 'm5-after-fix',
    rows: [handled('new-session-1', W2.from), progress('progress-session-1', W2.from)],
    window: W2,
    prior: before.savedName,
  });
  const pass = compare(before.savedName, afterFix.savedName, frozen);
  const r = pass.result;
  expect('offline comparison exit', pass.status, 0);
  expect('verdict', r.verdict, 'offline_pass');
  expect('symptom', r.symptom, 'offline_only');
  expect('attribution', r.attribution, 'offline_only');
  expect('behavior', r.behavior, 'not_evaluated');
  expect('nativeRecovery', r.nativeRecovery, 'unverified');
  expect('planDigest echoed', r.planDigest, frozen.planDigest);
  expect(
    'guardrails all pass once',
    r.guardrails.map((g) => `${g.name}:${g.status}`),
    'coverage_not_lower+control_preserved+no_duplicate+no_replay each pass once',
    r.guardrails.every((g) => g.status === 'pass') &&
      new Set(r.guardrails.map((g) => g.name)).size === r.guardrails.length &&
      ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay'].every((n) =>
        r.guardrails.some((g) => g.name === n),
      ),
  );

  // 4) Offline can never escalate to native recovery even when the plan asks
  //    for every real-evidence binding: fixtures stay capped at offline_pass.
  const strict = freezePlan('strict', before.savedReport, {
    requiredEvidence: ['loaded_at', 'eligible_input', 'native_receipt', 'control_observation'],
  });
  const strictCmp = compare(before.savedName, afterFix.savedName, strict);
  expect('strict plan stays offline_pass', strictCmp.result?.verdict, 'offline_pass');
  expect('strict plan nativeRecovery', strictCmp.result?.nativeRecovery, 'unverified');
  expect('strict plan attribution', strictCmp.result?.attribution, 'offline_only');

  // 5) Zero warnings with collection closed (partial) must be incomparable.
  const silentPartial = scan({ tag: 'm5-silent-partial', rows: [], window: W2, complete: false });
  const partCmp = compare(before.savedName, silentPartial.savedName, frozen);
  expect('collection-closed verdict', partCmp.result?.verdict, 'incomparable');
  expect('collection-closed native', partCmp.result?.nativeRecovery, 'unverified');
  expect(
    'collection-closed comparability',
    partCmp.result?.comparability?.reasons?.[0] ?? null,
    'coverage_drop:fixture:codex:complete->partial',
  );

  // 6) Zero warnings with collection open but no new input: not a pass.
  const silentOpen = scan({ tag: 'm5-silent-open', rows: [], window: W2, complete: true });
  const openCmp = compare(before.savedName, silentOpen.savedName, frozen);
  expect(
    'silence-without-input not a pass',
    openCmp.result?.verdict,
    ['insufficient_evidence', 'waiting_observation'],
    ['insufficient_evidence', 'waiting_observation'].includes(openCmp.result?.verdict),
  );
  expect('silence native', openCmp.result?.nativeRecovery, 'unverified');

  // 7) Archive handled but no independent progress control.
  const noControl = scan({ tag: 'm5-no-control', rows: [handled('new-session-2', W2.from)], window: W2 });
  const ncCmp = compare(before.savedName, noControl.savedName, frozen);
  expect('no-control verdict', ncCmp.result?.verdict, 'insufficient_evidence');
  expect(
    'no-control missingEvidence',
    ncCmp.result?.missingEvidence ?? [],
    ['new_progress_control_opportunity'],
    (ncCmp.result?.missingEvidence ?? []).includes('new_progress_control_opportunity'),
  );

  // 8) Old opportunity replayed in the new window cannot count as fresh.
  const replayed = scan({
    tag: 'm5-replayed',
    rows: [{ ...handled(OLD_SESSION, W2.from), offset: 99 }, progress('progress-session-2', W2.from)],
    window: W2,
  });
  const rpCmp = compare(before.savedName, replayed.savedName, frozen);
  expect('replay verdict', rpCmp.result?.verdict, 'insufficient_evidence');
  expect(
    'replay missingEvidence',
    (rpCmp.result?.missingEvidence ?? []).includes('fresh_opportunities_after_loaded_version'),
    true,
  );

  // 9) Recurrence in a later window is reported as persisting, never recovery.
  const recurrence = scan({ tag: 'm5-recurrence', rows: [rowAt(W3, 0)], window: W3 });
  const rcCmp = compare(before.savedName, recurrence.savedName, frozen);
  expect('recurrence verdict', rcCmp.result?.verdict, 'persists');
  expect('recurrence symptom', rcCmp.result?.symptom, 'observed_again');
  expect('recurrence native', rcCmp.result?.nativeRecovery, 'unverified');

  // 10) Plan tamper-proofing against the independently saved seal:
  //     (a) a plan without any seal sidecar is refused outright;
  //     (b) a VALID modified plan whose digest drifted from the seal is refused
  //         (this is the bypass the seal exists to close);
  //     (c) restoring the exact original bytes reopens the acceptance.
  const tamperedName = put({ ...frozen.plan, approved: true }, 'm5-plan-tampered.json');
  const tampered = run(['compare', '--before', before.savedName, '--after', afterFix.savedName, '--plan', tamperedName]);
  expect('unsealed plan refused', { status: tampered.status, reason: tampered.json?.reason }, { status: 3, reason: 'plan_seal_missing' });
  const planPath = path.join(inputRoot, frozen.planName);
  const originalBytes = fs.readFileSync(planPath, 'utf8');
  fs.writeFileSync(planPath, JSON.stringify({ ...frozen.plan, minNew: 2 }, null, 2));
  const drifted = run(['compare', '--before', before.savedName, '--after', afterFix.savedName, '--plan', frozen.planName]);
  expect('digest-drifted plan refused', { status: drifted.status, reason: drifted.json?.reason }, { status: 3, reason: 'plan_digest_mismatch' });
  fs.writeFileSync(planPath, originalBytes);
  const restored = run(['compare', '--before', before.savedName, '--after', afterFix.savedName, '--plan', frozen.planName]);
  expect('restored plan passes again', { status: restored.status, verdict: restored.json?.verdict }, { status: 0, verdict: 'offline_pass' });

  const ok = checks.every((c) => c.ok);
  console.log(
    JSON.stringify(
      {
        label: 'm5_offline_simulation',
        realRecoveryExecuted: false,
        note: 'Offline fixture-only simulation of the M5 protocol. It proves the comparison chain reaches offline_pass and refuses false positives; it is not evidence of real recovery.',
        window: { baseline: W1, afterFix: W2, recurrence: W3 },
        baseline: { state: before.report.checks[0].state, findings: beforeFindings, reportId: before.report.reportId },
        plan: { planRef: frozen.plan.planRef, planDigest: frozen.planDigest, beforeDigest: frozen.plan.beforeDigest },
        verdicts: {
          fix: { verdict: r.verdict, symptom: r.symptom, attribution: r.attribution, behavior: r.behavior, nativeRecovery: r.nativeRecovery },
          strictBinding: { verdict: strictCmp.result?.verdict, nativeRecovery: strictCmp.result?.nativeRecovery },
          collectionClosed: { verdict: partCmp.result?.verdict, comparability: partCmp.result?.comparability },
          silenceNoInput: { verdict: openCmp.result?.verdict, missingEvidence: openCmp.result?.missingEvidence },
          noControl: { verdict: ncCmp.result?.verdict, missingEvidence: ncCmp.result?.missingEvidence },
          replayed: { verdict: rpCmp.result?.verdict, missingEvidence: rpCmp.result?.missingEvidence },
          recurrence: { verdict: rcCmp.result?.verdict, symptom: rcCmp.result?.symptom },
          tampered: { status: tampered.status, reason: tampered.json?.reason },
          digestDrift: { status: drifted.status, reason: drifted.json?.reason },
          restored: { status: restored.status, verdict: restored.json?.verdict },
          planSeal: { sealed: true, digest: frozen.sealDigest },
        },
        checks,
        ok,
      },
      null,
      2,
    ),
  );
  process.exitCode = ok ? 0 : 1;
} finally {
  fs.rmSync(iso, { recursive: true, force: true });
}
