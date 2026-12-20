/**
 * PD-SPEC-001 preflight — config-driven since PD-Lab v0.3 T3b (PRI-1254).
 *
 * Fail-fast, no warn-and-continue. Two clearly separated modes:
 *
 *  GENERIC checks (always executed, for new experiments AND legacy batches —
 *  legacy never skips them): they come from preflightChecks() in ab-lib,
 *  which layers on top of the T3a loader (schema, forbidden roots, dataset/
 *  snapshot/blob digests, workspaceFiles fencing, preregistration binding +
 *  front-matter experimentId, feature-flag registration, two-arm identity):
 *    - physical isolation + env pointer hygiene;
 *    - per-arm HEAD == expectedHead (CF-04) + pd-cli dist existence;
 *    - modelEnv presence (names only, values never read);
 *    - two-arm derived-config structured diff, declared keys only (CF-07).
 *
 *  BATCH-SPECIFIC checks (only when config.legacy.batch === 'prompt-v2-round1',
 *  the single registered value that enables them): the round-1 frozen-head /
 *  prompt-fingerprint / source-delta / 16-sample dataset / local manifest /
 *  snapshot-cross-check checks as historical facts.
 *
 * Any failure → non-zero exit with every problem listed (an unparseable
 * config or a missing historical path is reported per-item, never an
 * uncaught exception), no task creation, no model call.
 *
 * Usage: node ab-preflight.mjs --config <experiment-config.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  bootstrapConfigContext, preflightChecks, currentConfig, configArms, armWorktree,
  datasetFile, snapshotDir, sha256File, childEnv, gitHead, verifyExecutionProof,
} from './ab-lib.mjs';
import { computePromptFingerprint } from '../dump-v2-prompts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const USAGE = 'usage: node ab-preflight.mjs --config <experiment-config.json>';
bootstrapConfigContext(argv, USAGE);
const cfg = currentConfig();

const report = { spec: 'PD-SPEC-001', phase: 'preflight-config-driven', at: new Date().toISOString(), checks: [] };
const add = (name, ok, detail) => { report.checks.push({ name, ok, detail }); if (!ok) report.failed = true; };

// ── GENERIC checks (loader-backed + HEAD/dist/modelEnv/derived-diff). ─────
const generic = preflightChecks();
for (const c of generic.checks) add(c.name, c.ok, c.detail);
report.experimentId = generic.experimentId;
report.configSha256 = generic.configSha256;
report.preregistrationStatus = generic.preregistrationStatus;
report.preregistrationSha256 = generic.preregistrationSha256;
report.legacyBatch = generic.legacyBatch;

// ── BATCH-SPECIFIC checks — ONLY for the registered legacy batch. ─────────
if (cfg.legacy?.batch === 'prompt-v2-round1') {
  const arms = configArms();
  const [baselineArm, candidateArm] = arms;

  // Round-1 baseline arm frozen at the exact base SHA — the historical value
  // is now carried by the config's expectedHead; the generic arm-head check
  // already compares it. What stays batch-specific is the PROMPT FINGERPRINT
  // of the candidate arm: recompute the variants from its dist and require
  // an exact match with the committed manifest (content-anchored prompt
  // version — a drifted dist fails here, not in the experiment).
  const manifestPath = path.join(armWorktree(candidateArm), 'experiment/prompt-v2/prompts/prompt-hashes-v2.json');
  let fingerprintOk = false;
  let fingerprintDetail = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const live = await computePromptFingerprint(armWorktree(candidateArm));
    const expected = new Map(manifest.prompts.map((p) => [`${p.agent}.${p.variant}`, p.sha256]));
    const mismatches = live.prompts.filter((p) => expected.get(`${p.agent}.${p.variant}`) !== p.sha256);
    fingerprintOk = live.prompts.length === manifest.prompts.length && mismatches.length === 0;
    fingerprintDetail = { liveCount: live.prompts.length, manifestCount: manifest.prompts.length, mismatches: mismatches.map((m) => `${m.agent}.${m.variant}`), scribeVersion: live.scribePromptContractVersion, v2HeadRecorded: manifest.v2WorktreeHead };
  } catch (e) {
    fingerprintDetail = { error: String(e?.message ?? e).slice(0, 200) };
  }
  add('legacy:prompt-fingerprint-matches-manifest', fingerprintOk, fingerprintDetail);

  // Runtime delta scope between arms: EXACTLY the 7 prompt-layer files
  // (+ tests/snapshots).
  {
    const baselineHead = gitHead(armWorktree(baselineArm));
    const diff = execFileSync('git', ['diff', '--name-only', baselineHead, 'HEAD', '--', 'packages/principles-core/src/runtime'], { cwd: armWorktree(candidateArm), env: childEnv() }).toString().trim().split('\n').filter(Boolean);
    const allowed = new Set([
      'packages/principles-core/src/runtime/diagnostician/rootcause-prompt-builder.ts',
      'packages/principles-core/src/runtime/diagnostician/distiller-prompt-builder.ts',
      'packages/principles-core/src/runtime/diagnostician/router-prompt-builder.ts',
      'packages/principles-core/src/runtime/internalization/dreamer-prompt-builder.ts',
      'packages/principles-core/src/runtime/internalization/philosopher-prompt-builder.ts',
      'packages/principles-core/src/runtime/internalization/scribe-prompt-builder.ts',
      'packages/principles-core/src/runtime/adapter/schema-prompt-adapter.ts',
    ]);
    const runtimeUnexpected = diff.filter((f) => !allowed.has(f) && !f.includes('__tests__') && !f.includes('__snapshots__'));
    add('legacy:arm-runtime-delta-scope', runtimeUnexpected.length === 0, { unexpected: runtimeUnexpected, changed: diff.length });
  }

  // Full-fidelity dataset batch facts: 16 samples, SHA pinned in the local
  // dataset manifest, snapshot hashes cross-checked against the dataset's
  // recorded snapshotHashes (digest-vs-declared was already verified by the
  // loader; these are the round-1-specific cross-references).
  {
    const checks = {};
    const dsPath = datasetFile();
    checks.exists = fs.existsSync(dsPath);
    if (checks.exists) {
      const raw = fs.readFileSync(dsPath, 'utf8');
      let dataset = null;
      try { dataset = JSON.parse(raw); checks.parses = true; } catch { checks.parses = false; }
      if (dataset) {
        checks.sampleCount16 = Array.isArray(dataset.samples) && dataset.samples.length === 16;
        checks.manifestSha = (() => {
          const mf = path.join(path.dirname(dsPath), 'dataset-manifest.local.json');
          if (!fs.existsSync(mf)) return 'missing-local-manifest';
          const local = JSON.parse(fs.readFileSync(mf, 'utf8'));
          return local.datasetFullSha256 === sha256File(dsPath) ? 'match' : 'mismatch';
        })();
        checks.snapshotConsistency = (() => {
          const recorded = dataset.snapshotHashes?.trajectory?.sha256;
          const actual = sha256File(path.join(snapshotDir(), 'trajectory.db'));
          return recorded === actual ? 'match' : 'mismatch';
        })();
      }
    }
    const ok = checks.exists === true && checks.parses === true && checks.sampleCount16 === true && checks.manifestSha === 'match' && checks.snapshotConsistency === 'match';
    add('legacy:full-dataset-batch-facts', ok, checks);
  }
} else if (cfg.legacy && cfg.legacy.batch !== undefined) {
  add(`legacy:known-batch:${cfg.legacy.batch}`, false, { error: `batch ${JSON.stringify(cfg.legacy.batch)} has no prompt-v2-round1 checks — this preflight only carries the prompt-v2-round1 batch checks; dreamer-v21-round2 uses ab-preflight-v21.mjs` });
}

// ── CORE-10 NO-SEND REHEARSAL (SPEC-PD-LAB-CORE-10 v0.3 §8.1 layer 3). ────
// For a CORE-10 study config this preflight becomes the launch-gate
// rehearsal: it re-parses the frozen config, resolves the transport mode,
// computes the plan and REQUEST UPPER BOUNDS, summarizes batch identity and
// authorization gaps — and produces ZERO model requests, ZERO runId
// allocations and ZERO research terminal states. Real batch readiness can
// only be confirmed WITH the authorizations; the rehearsal states gaps
// instead of guessing.
if ((cfg.legacy === undefined || cfg.legacy === null) && (/core[-_]?10/i.test(cfg.experimentId) || (() => {
  try { return JSON.parse(fs.readFileSync(datasetFile(), 'utf8'))?.core10 != null; } catch { return false; }
})())) {
  report.mode = 'no-send-rehearsal';
  report.modelRequestsIssued = 0;
  report.researchTerminalStates = 0;

  // (1) transport mode — offline-fixture, approved-real, or blocked.
  let transportMode = 'unknown';
  let transportDetail = {};
  try {
    const dataset = JSON.parse(fs.readFileSync(datasetFile(), 'utf8'));
    const projected = Array.isArray(dataset.samples) && dataset.samples.some(s => s && Object.hasOwn(s, 'timePoint'));
    const fixture = ['pd-lab-t5-fixture-cli.mjs', 'pd-lab-core10-isolation-stub-cli.mjs'];
    const fixturesDir = path.resolve(here, '../../../../scripts/__tests__/fixtures');
    const isFixtureWorld = configArms().every((arm) => {
      const entry = path.join(armWorktree(arm), 'packages/pd-cli/dist/index.js');
      if (!fs.existsSync(entry)) return false;
      const entrySha = sha256File(entry);
      return fixture.some((f) => {
        const fp = path.join(fixturesDir, f);
        return fs.existsSync(fp) && sha256File(fp) === entrySha;
      });
    }) && cfg.modelEnv.every(n => ['PD_LAB_T5_MODEL_ENV_SENTINEL', 'PD_LAB_CORE10_ISO_KEY'].includes(n));
    if (isFixtureWorld) {
      transportMode = 'offline-fixture';
    } else if (cfg.executionProof) {
      try {
        transportDetail.verified = verifyExecutionProof(cfg);
        transportMode = 'approved-real';
      } catch (error) {
        transportMode = 'blocked';
        transportDetail.error = String(error.message).slice(0, 300);
      }
    } else {
      transportMode = 'blocked';
      transportDetail.error = projected || dataset.core10
        ? 'CORE10_TRANSPORT_UNVERIFIED: neither fixture-byte CLI nor config.executionProof — real research transport requires an approved D2-bound executionProof'
        : 'dataset does not declare core10 and no sample is time-projected; transport gate not forced';
    }
  } catch (error) {
    transportMode = 'blocked';
    transportDetail.error = String(error.message).slice(0, 300);
  }
  add('core10:transport-mode', transportMode !== 'unknown', { mode: transportMode, ...transportDetail });

  // (2) plan shape + request upper bounds from the frozen dataset facts —
  // computed through core10-plan-slots (single slot-arithmetic authority;
  // the rehearsal never re-implements the formulas).
  {
    let plan = null;
    try {
      const dataset = JSON.parse(fs.readFileSync(datasetFile(), 'utf8'));
      const samples = dataset.samples ?? [];
      const namedGroups = new Set(samples.map(s => s?.sourceGroupId).filter(Boolean));
      const groupBasis = namedGroups.size > 0 ? 'sourceGroupId' : 'provisional-per-sample';
      // Rehearsal basis: named groups use each group's first sample as the
      // provisional main event; without groups, group == event per sample.
      const eventOf = new Map();
      for (const s of samples) {
        if (!s?.experimentPainId) continue;
        const key = s.sourceGroupId ?? s.experimentPainId;
        if (!eventOf.has(key)) eventOf.set(key, s.experimentPainId);
      }
      const groups = namedGroups.size > 0 ? [...namedGroups] : [...new Set(samples.map(s => s?.experimentPainId).filter(Boolean))];
      const picks = Array.isArray(dataset.repeatRunPicks) ? dataset.repeatRunPicks : [];
      const repsPerGroup = (dataset.core10?.repetitionsPerGroup ?? 3);
      const { buildStudyPlan } = await import('../../../../scripts/dev/pd-lab/core10-plan-slots.mjs');
      const studyPlan = buildStudyPlan({
        groups: groups.map((groupId) => ({ groupId, eventId: eventOf.get(groupId) ?? groupId })),
        repetitionsPerGroup: repsPerGroup,
        pickFullRepetitions: picks,
        configs: {
          pairs: { pair1: { baseline: 'A', candidate: 'D' }, pair2: { baseline: 'B', candidate: 'C' } },
          aa: { arm1: 'A1', arm2: 'A2' },
        },
        seed: dataset.core10?.seed ?? 'unseeded-rehearsal',
        comparisonId: dataset.core10?.comparisonId ?? 'unbound-comparison',
      });
      const stageCount = (stage) => studyPlan.slots.filter((slot) => slot.stage === stage).length;
      plan = {
        sourceGroups: groups.length,
        sourceGroupBasis: groupBasis,
        repetitionsPerGroup: repsPerGroup,
        planDigest: studyPlan.planDigest,
        fullRepetitionEvents: picks.length > 0 ? picks.length : samples.length,
        note: 'slot totals from core10-plan-slots (frozen arm order included); reconcile run records with its --reconcile entry',
        slots: { mainPrefixes: stageCount('prefix'), lateBranches: stageCount('late'), aaPrefixes: stageCount('full') },
        calibrationBaseJudgeCalls: 96,
      };
      plan.worstCaseRequestsUpperBound =
        plan.slots.mainPrefixes + plan.slots.lateBranches + plan.slots.aaPrefixes + plan.calibrationBaseJudgeCalls;
    } catch (error) {
      plan = { error: String(error.message).slice(0, 200) };
    }
    add('core10:plan-and-request-upper-bounds', plan !== null && !plan.error, plan);
  }

  // (3) batch identity summary — the digest set a second executor re-checks.
  {
    const identity = {
      experimentId: cfg.experimentId,
      configSha256: report.configSha256,
      preregistrationSha256: report.preregistrationSha256,
      datasetSha256: (() => { try { return cfg.dataset?.sha256 ?? null; } catch { return null; } })(),
      arms: Object.fromEntries(Object.entries(cfg.arms ?? {}).map(([id, arm]) => [id, { expectedHead: arm.expectedHead, head: (() => { try { return gitHead(arm.worktree); } catch { return null; } })() }])),
    };
    add('core10:batch-identity-summary', true, identity);
  }

  // (4) authorization state + gaps (timepoint-3 gate §7.1).
  {
    const gaps = [];
    const state = {
      executionProof: cfg.executionProof ? 'declared' : 'absent',
      transportMode,
      budgetLedger: cfg.executionProof?.budget?.ledgerPath
        ? (fs.existsSync(cfg.executionProof.budget.ledgerPath) ? 'present' : 'not-created-yet(legal-before-launch)')
        : 'absent',
      revocationRegistryEntries: (() => {
        try {
          const p = cfg.executionProof?.revocationRegistry ?? path.resolve(here, '../../../../scripts/dev/pd-lab/decision-revocations.json');
          const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
          return Array.isArray(doc.entries) ? doc.entries.length : 'unreadable';
        } catch { return 'absent-or-unreadable'; }
      })(),
    };
    if (transportMode !== 'approved-real') gaps.push('D2/D3/D4/D5/D6 authorizations and real transport proof');
    if (state.budgetLedger === 'absent') gaps.push('budget ledger identity (executionProof.budget)');
    gaps.push('qualification (lab:qualify EXPLORATORY_ONLY with exploratoryT6Allowed=true)');
    gaps.push('Owner blind-review calibration (D5) and judge calibration execution (lab:calibrate real mode)');
    add('core10:authorization-gaps', true, { state, gaps, note: 'gap list is expected pre-authorization; READY_TO_START requires every gap closed and G1-G7 green' });
  }
}

report.ok = !report.failed;
console.log(JSON.stringify(report, null, 2));
process.exit(report.failed ? 1 : 0);
