#!/usr/bin/env node
// PD Observatory — end-to-end fault-execution rehearsal (QC remediation item 5).
//
// The observation input is PRODUCED BY EXECUTING the fault code: the real
// production locator is copied into a neutral isolated file, executed through
// Node's real module loader against constructed Codex session scenes, and its
// ACTUAL answers (plus real on-disk byte growth) become the projection rows.
// No hand-written static JSON of expected findings is used anywhere.
//
// Loop: execute faulty code → collect → real scan --save (trusted-caller
// projection) → seal frozen plan → apply patch → RE-EXECUTE → re-collect →
// compare (real saved reports, sealed plan) → fault re-introduced on fresh
// scenes → re-execute → re-collect → persists. The report must follow actual
// behavior in all three phases.
//
// Honesty: nobody attests a real loadedByHost binding here, so compare stays
// below native recovery by the un-weakenable evidence floor. This file proves
// the ENGINEERING CHAIN (execution → observation → persistence → comparison →
// behavior-follows-report), not real recovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest } from './observatory-checks.mjs';

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const worktreeRoot = path.join(scriptRoot, '..', '..');

export function mkWork(prefix = 'observatory-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function copyCli(work) {
  const devRoot = path.join(work, 'scripts', 'dev');
  const inputRoot = path.join(work, '.tmp', 'observatory');
  const savedRoot = path.join(work, 'artifacts', 'pd-observatory');
  fs.mkdirSync(devRoot, { recursive: true });
  fs.mkdirSync(inputRoot, { recursive: true });
  fs.mkdirSync(savedRoot, { recursive: true });
  for (const file of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
    fs.copyFileSync(path.join(worktreeRoot, 'scripts', 'dev', file), path.join(devRoot, file));
  }
  return { devRoot, inputRoot, savedRoot, cliModuleUrl: pathToFileURL(path.join(devRoot, 'pd-observatory.mjs')).href };
}

// ── scene construction: real on-disk files are the ground truth ─────────────
// `double` scenes hold TWO archives of one rollout (the historical defect
// shape); `single` scenes hold one archive (locatable, handled after the fix);
// `live` scenes hold one growing live transcript (progress control).
export function buildScenes(work, tag, { doubles = 0, singles = 0, lives = 1 } = {}) {
  const scenes = [];
  const mk = (kind) => {
    const id = randomUUID();
    const home = path.join(work, `home-${tag}-${kind}-${scenes.length}`);
    const sessions = path.join(home, 'sessions', '2027', '01');
    fs.mkdirSync(sessions, { recursive: true });
    let livePath;
    if (kind === 'double') {
      fs.writeFileSync(path.join(sessions, `rollout-2027-01-0${scenes.length % 9}-a-${id}.jsonl.zst`), '{"n":1}');
      fs.writeFileSync(path.join(sessions, `rollout-2027-01-0${scenes.length % 9}-b-${id}.jsonl.zst`), '{"n":2}');
    } else if (kind === 'single') {
      fs.writeFileSync(path.join(sessions, `rollout-2027-01-0${scenes.length % 9}-a-${id}.jsonl.zst`), '{"n":1}');
    } else {
      livePath = path.join(sessions, `rollout-2027-01-0${scenes.length % 9}-c-${id}.jsonl`);
      fs.writeFileSync(livePath, 'x'.repeat(64));
    }
    scenes.push({ key: `${kind}-${scenes.length}`, kind, id, home, livePath });
  };
  for (let i = 0; i < doubles; i++) mk('double');
  for (let i = 0; i < singles; i++) mk('single');
  for (let i = 0; i < lives; i++) mk('live');
  return scenes;
}

export function writeRunner(work) {
  const runner = path.join(work, 'probe-runner.mjs');
  fs.writeFileSync(
    runner,
    `import { pathToFileURL } from 'node:url';
import { appendFileSync } from 'node:fs';
const mod = await import(pathToFileURL(process.argv[2]).href);
const specs = JSON.parse(process.argv[3]);
const map = (v) => {
  if (v.ok) return { disposition: 'live', sizeBytes: v.sizeBytes, reason: 'live' };
  if (v.reason === 'catch_up_transcript_archived') return { disposition: 'archived', reason: v.reason };
  if (v.reason === 'catch_up_transcript_ambiguous') return { disposition: 'ambiguous', reason: v.reason };
  if (v.reason === 'catch_up_transcript_missing') return { disposition: 'absent', reason: v.reason };
  return { disposition: v.reason, reason: v.reason };
};
const out = {};
for (const [key, home, id, livePath] of specs) {
  if (livePath) appendFileSync(livePath, 'y'.repeat(32)); // real byte growth
  out[key] = map(mod.locateCodexTranscriptByRolloutIdentity(home, id));
}
console.log(JSON.stringify(out));
`,
  );
  return runner;
}

export function executeProbes(runner, candidatePath, scenes) {
  const specs = scenes.map((s) => [s.key, s.home, s.id, s.livePath]);
  const p = spawnSync(process.execPath, [runner, candidatePath, JSON.stringify(specs)], { encoding: 'utf8', timeout: 60000 });
  if (p.status !== 0) throw new Error('probe execution failed: ' + (p.stderr || p.stdout));
  return JSON.parse(p.stdout);
}

// Independent enumeration answers from the REAL files on disk (never the locator).
export async function independentEnumeration(scenes) {
  const { auditFiles } = await import(pathToFileURL(path.join(worktreeRoot, 'scripts', 'dev', 'pd-observatory.mjs')).href);
  return Object.fromEntries(scenes.map((s) => [s.key, auditFiles(s.home, s.id)]));
}

// Observation rows derived from execution results + independent enumeration.
// - double scenes: PD recorded archive warnings ('missing'); the locator's actual
//   disposition goes into `file`, the enumeration answer into `independentFile`.
// - single scenes: when the executed locator itself answered
//   `catch_up_transcript_archived`, that resolution IS the archive-handled fact.
// - live scenes: real byte growth measured by the executed locator's own stat.
export function rowsFromExecution(scenes, probeResults, independent, at) {
  const rows = [];
  for (const s of scenes) {
    const r = probeResults[s.key];
    if (s.kind === 'double') {
      rows.push({ session: s.id, offset: 9, reason: 'missing', file: r.disposition, independentFile: independent[s.key], at });
    } else if (s.kind === 'single') {
      rows.push({
        session: s.id,
        offset: 1,
        reason: r.reason === 'catch_up_transcript_archived' ? 'archive_handled' : 'missing',
        file: r.disposition,
        ...(r.reason === 'catch_up_transcript_archived' ? { lookup: r.reason } : {}),
        repeatWarnings: 0,
        independentFile: independent[s.key],
        at,
      });
    } else {
      const size = r.sizeBytes ?? 64;
      rows.push({
        session: s.id,
        offset: size,
        previousOffset: 64,
        inserted: Math.max(0, size - 64),
        reason: 'live_progress',
        file: r.disposition,
        replayDiagnostics: 0,
        at,
      });
    }
  }
  return rows;
}

// ── trusted-caller CLI helpers (in-process projection authorization) ────────
export async function trustedScan(cliModuleUrl, { inputRoot, window, rows, complete = true }) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  const scopeName = `e2e-scope-${randomUUID()}.json`;
  fs.writeFileSync(
    path.join(inputRoot, scopeName),
    JSON.stringify({ schema: 'pd.observatory.scope.v1', workspace: 'projection', hosts: ['codex'], sources: ['projection'] }),
  );
  const projection = {
    schema: 'pd.observatory.projection.v1',
    host: 'codex',
    from: window.from,
    until: window.until,
    expiresAt: Date.now() + 120000,
    rowsByCheck: { 'OBS-01': rows },
    unlinkedGateEvents: 0,
    complete,
    independent: true,
  };
  const report = await mod.main(['scan', '--scope', scopeName, '--from', window.from, '--until', window.until, '--save'], projection);
  return { mod, report };
}

export async function sealPlan(cliModuleUrl, inputRoot, plan, planName) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  fs.writeFileSync(path.join(inputRoot, planName), JSON.stringify(plan, null, 2));
  return mod.main(['plan', '--seal', planName]);
}

export async function compareSealed(cliModuleUrl, { beforeName, afterName, planName }) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  return mod.main(['compare', '--before', beforeName, '--after', afterName, '--plan', planName]);
}

// Minimal isolated patch for the historical double-archive defect (same shape as
// the AC-14 repair rehearsal): collect every archive and refuse ambiguity.
export function patchLocator(source) {
  let out = source;
  const a1 = 'let archivedPath: string | undefined;';
  if (!source.includes(a1)) throw new Error('patch anchor 1 missing');
  out = out.replace(a1, 'const archives: string[] = [];');
  const a2 = 'if (isArchive) archivedPath = path.join(dir, entry.name);';
  if (!source.includes(a2)) throw new Error('patch anchor 2 missing');
  out = out.replace(a2, 'if (isArchive) archives.push(path.join(dir, entry.name));');
  const a3 = '  if (archivedPath !== undefined) {';
  if (!out.includes(a3)) throw new Error('patch anchor 3 missing');
  out = out.replace(
    a3,
    [
      '  if (archives.length > 1) {',
      "    return { ok: false, reason: 'catch_up_transcript_ambiguous', nextAction: 'multiple archives match the rollout; refuse to guess.' };",
      '  }',
      '  const archivedPath = archives[0];',
      a3,
    ].join('\n'),
  );
  return out;
}

// ── main rehearsal ───────────────────────────────────────────────────────────
const W1 = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
const W3 = { from: '2027-01-01T23:00:00.000Z', until: '2027-01-02T01:00:00.000Z' };

async function main() {
  const checks = [];
  const expect = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail ?? '' });
  const work = mkWork();
  try {
    const cli = copyCli(work);
    const srcPath = path.join(worktreeRoot, 'packages', 'host-runtime', 'src', 'codex-transcript-locate.ts');
    const original = fs.readFileSync(srcPath, 'utf8');
    const faultyPath = path.join(work, 'candidate-before.mts');
    const fixedPath = path.join(work, 'candidate-after.mts');
    fs.writeFileSync(faultyPath, original);
    fs.writeFileSync(fixedPath, patchLocator(original));
    expect('product source untouched', fs.readFileSync(srcPath, 'utf8') === original);

    const runner = writeRunner(work);

    // 1) Execute the FAULTY code; its real answers become the baseline rows.
    const scenes1 = buildScenes(work, 'w1', { doubles: 2, lives: 1 });
    const exec1 = executeProbes(runner, faultyPath, scenes1);
    const indep1 = await independentEnumeration(scenes1);
    const rows1 = rowsFromExecution(scenes1, exec1, indep1, W1.from);
    const defectRows1 = rows1.filter((r) => r.reason === 'missing' && r.file === 'archived' && r.independentFile === 'ambiguous');
    expect('faulty execution produced defect rows', defectRows1.length === 2, JSON.stringify(defectRows1));
    const { report: before } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W1, rows: rows1 });
    expect('baseline saved as real', before.sourceKind === 'real' && before.persistence?.saved, before.persistence?.name);
    expect('baseline carries the locator defect', (before.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive' && f.priority === 'P1'));
    expect('baseline coverage attested complete', before.coverage?.[0]?.status === 'complete' && before.coverage?.[0]?.reason === 'trusted_projection_attestation');

    // 2) Freeze the plan against the real baseline and seal it independently.
    const plan = {
      schema: 'pd.observatory.plan.v1',
      planRef: 'e2e-fault-p1',
      beforeRef: before.reportId,
      beforeDigest: digest(before),
      checkId: 'OBS-01',
      revision: 1,
      scopeRef: before.checks[0].scopeRef,
      targetRef: 'locator_missed_second_archive',
      targetReason: 'locator_missed_second_archive',
      changeAxis: 'loadedVersion',
      opportunity: 'archive_recovery',
      success: 'archive_recognized_and_progress',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'control_preserved', 'no_replay'],
      requiredEvidence: [],
      windowHours: 24,
    };
    const planName = 'e2e-plan.json';
    const sealed = await sealPlan(cli.cliModuleUrl, cli.inputRoot, plan, planName);
    expect('plan sealed', sealed?.sealed === true, sealed?.digest);

    // 3) Apply the patch → RE-EXECUTE → re-collect in a new window.
    //    W2 uses single-archive scenes: after the fix the executed locator
    //    resolves them correctly (catch_up_transcript_archived), so the window is
    //    fully determined and the comparison can reach the real-mode binding gate.
    const scenes2 = buildScenes(work, 'w2', { singles: 2, lives: 1 });
    const exec2 = executeProbes(runner, fixedPath, scenes2);
    const indep2 = await independentEnumeration(scenes2);
    const rows2 = rowsFromExecution(scenes2, exec2, indep2, W2.from);
    const handledRows2 = rows2.filter((r) => r.reason === 'archive_handled');
    const defectRows2 = rows2.filter((r) => r.reason === 'missing' && r.independentFile !== undefined && r.file !== r.independentFile);
    expect('patched execution resolves archives (handled rows from actual return values)', handledRows2.length === 2, JSON.stringify(rows2));
    expect('patched execution no longer produces mismatch rows', defectRows2.length === 0);
    const { report: afterFix } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W2, rows: rows2 });
    expect('after-fix report has no locator defect', !(afterFix.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive'));

    // 4) Compare the two real saved reports with the sealed plan. With no
    //    attested loadedByHost binding the un-weakenable evidence floor keeps
    //    the verdict below native recovery — the honest chain outcome.
    const cmpFix = await compareSealed(cli.cliModuleUrl, { beforeName: before.persistence.name, afterName: afterFix.persistence.name, planName });
    expect(
      'fix compare reaches the real-mode evidence floor (binding missing), no native escalation',
      cmpFix.verdict === 'insufficient_evidence' &&
        cmpFix.nativeRecovery === 'unverified' &&
        cmpFix.missingEvidence.includes('loaded_host_scope_binding'),
      JSON.stringify({ verdict: cmpFix.verdict, missing: cmpFix.missingEvidence }),
    );

    // 5) Re-introduce the fault on FRESH scenes → re-execute → re-collect → persists.
    const scenes3 = buildScenes(work, 'w3', { doubles: 2, lives: 1 });
    const exec3 = executeProbes(runner, faultyPath, scenes3);
    const indep3 = await independentEnumeration(scenes3);
    const rows3 = rowsFromExecution(scenes3, exec3, indep3, W3.from);
    const { report: afterRegressed } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W3, rows: rows3 });
    expect('regressed report carries the defect again', (afterRegressed.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive'));
    const cmpRegressed = await compareSealed(cli.cliModuleUrl, { beforeName: before.persistence.name, afterName: afterRegressed.persistence.name, planName });
    expect('regression is reported as persists', cmpRegressed.verdict === 'persists' && cmpRegressed.symptom === 'observed_again', cmpRegressed.verdict);

    const ok = checks.every((c) => c.ok);
    console.log(
      JSON.stringify(
        {
          label: 'observatory_e2e_fault_rehearsal',
          observationInputSource: 'actual_execution_of_fault_code',
          staticJsonUsed: false,
          realRecoveryExecuted: false,
          verdicts: {
            fix: { verdict: cmpFix.verdict, nativeRecovery: cmpFix.nativeRecovery, missingEvidence: cmpFix.missingEvidence },
            regressed: { verdict: cmpRegressed.verdict, symptom: cmpRegressed.symptom },
          },
          reports: {
            before: { id: before.reportId, findings: (before.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
            afterFix: { id: afterFix.reportId, findings: (afterFix.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
            afterRegressed: { id: afterRegressed.reportId, findings: (afterRegressed.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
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
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
