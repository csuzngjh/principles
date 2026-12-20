// SPEC-PD-LAB-CORE-10 v0.3 §6.2 — V24/V12 supporting gate: the approved-real
// transport proof (executionProof). The fixture-byte offline lock stays the
// default for CORE-10/projected datasets; the ONLY alternative is a config
// executionProof whose window, bound D2 artifact, model/budget identity and
// revocation freshness are re-verified at every use. Also proves the legacy
// percent evaluator (ab-eval) refuses CORE-10 studies (§7.2).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AB_LIB = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-lib.mjs');
const AB_EVAL = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-eval.mjs');
const CONFIG_LOADER = path.join(REPO_ROOT, 'scripts/dev/pd-lab/experiment-config.mjs');
const AB_LIB_URL = pathToFileURL(AB_LIB).href;
const CONFIG_LOADER_URL = pathToFileURL(CONFIG_LOADER).href;

function fxDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pd-lab-real-transport-${label}-`));
}
function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const GENERATION_MODEL = { provider: 'zai', modelId: 'glm-5.3', version: '2026-12-01' };

function writeD2Artifact(dir, overrides = {}) {
  const d2 = {
    kind: 'owner-decision',
    scope: 'd2',
    approved: true,
    decidedBy: 'owner',
    decidedAt: '2026-12-18T00:00:00Z',
    decisionId: 'D2-REAL-1',
    purpose: 'core10-generation', role:'generation', withdrawn:false, batchId:'batch-core10-r1',
    endpoint:'https://api.example.com/v1/chat', ledgerPath:path.join(dir,'budget-ledger.json'),
    ledgerCreatedAt:'2026-12-18T00:00:00Z', maxRequestMicros:2, costCapMicros:288, roleCaps:{generation:144},
    expiresAt: '2099-06-01T00:00:00Z',
    parameters: {
      model: GENERATION_MODEL,
      alpha: '0.05',
      minimumIndependentSourceGroups: 6,
      callBudget: 144,
      licenseConditions: 'offline-drill-only',
    },
    ...overrides,
  };
  const file = path.join(dir, 'd2-decision.json');
  fs.writeFileSync(file, JSON.stringify(d2, null, 2), 'utf8');
  return file;
}

function writeRegistry(dir, entries) {
  const file = path.join(dir, 'decision-revocations.json');
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries }), 'utf8');
  return file;
}

function executionProof(dir, overrides = {}) {
  const d2File = overrides.__d2File ?? writeD2Artifact(dir);
  const registry = overrides.__registry ?? writeRegistry(dir, []);
  const proof = {
    version: 'pd-lab-core10-execution-proof.v1',
    batchId: 'batch-core10-r1',
    decisionRefs: ['D2-REAL-1'],
    d2Ref: { file: d2File, sha256: sha256File(d2File) },
    budget: { ledgerPath: path.join(dir, 'budget-ledger.json'), requestCap: 144 },
    endpoint: 'https://api.example.com/v1/chat',
    model: GENERATION_MODEL,
    window: { effectiveAt: '2026-12-18T00:00:00Z', expiresAt: '2098-01-31T00:00:00Z' },
    modelEnvNames: ['PD_LAB_REAL_MODEL_KEY'],
    revocationRegistry: registry,
    ...overrides,
  };
  delete proof.__d2File;
  delete proof.__registry;
  return proof;
}

function baseConfigLike(proof) {
  const config = {
    schema: 'pd-lab-experiment-config.v1',
    experimentId: 'core10-real-transport-probe',
    baselineArm: 'a1',
    candidateArm: 'a2',
    experimentRoot: '/tmp/synthetic-root',
    dataset: { file: '/tmp/synthetic-dataset.json', sha256: 'a'.repeat(64) },
    snapshot: { dir: '/tmp/synthetic-snap', sha256: { state: 'b'.repeat(64), trajectory: 'c'.repeat(64), blobManifest: 'd'.repeat(64) } },
    arms: {
      a1: { worktree: '/tmp/arm-a1', expectedHead: '1'.repeat(40) },
      a2: { worktree: '/tmp/arm-a2', expectedHead: '2'.repeat(40) },
    },
    modelEnv: ['PD_LAB_REAL_MODEL_KEY'],
  };
  if (proof !== undefined) config.executionProof = proof;
  return config;
}

describe('verifyExecutionProof — approved-real transport semantics', () => {
  it('accepts a fully bound, fresh, unrevoked proof and freezes the verified summary', async () => {
    const { verifyExecutionProof, core10TransportMode } = await import(AB_LIB_URL);
    const dir = fxDir('ok');
    const config = baseConfigLike(executionProof(dir));
    const summary = verifyExecutionProof(config);
    expect(summary.batchId).toBe('batch-core10-r1');
    expect(summary.endpoint).toBe('https://api.example.com/v1/chat');
    expect(summary.decisionRefs).toEqual(['D2-REAL-1']);
    expect(Object.isFrozen(summary)).toBe(true);
    // mode starts null until loadDataset resolves the transport
    expect(core10TransportMode(config)).toBe(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses when the proof is absent, stale-windowed, or env names drift', async () => {
    const { verifyExecutionProof } = await import(AB_LIB_URL);
    const dir = fxDir('neg1');
    expect(() => verifyExecutionProof(baseConfigLike(undefined))).toThrow(/CORE10_REAL_TRANSPORT_UNAUTHORIZED.*absent/);
    expect(() => verifyExecutionProof(baseConfigLike(executionProof(dir, { window: { effectiveAt: '2026-01-01T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z' } })))).toThrow(/does not cover/);
    const drifted = executionProof(dir);
    drifted.modelEnvNames = ['SOME_OTHER_KEY'];
    expect(() => verifyExecutionProof(baseConfigLike(drifted))).toThrow(/modelEnvNames/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses D2 digest drift, non-approved scope, unbound decisionId, model and budget mismatch', async () => {
    const { verifyExecutionProof } = await import(AB_LIB_URL);
    const dir = fxDir('neg2');
    // digest drift: mutate the artifact after recording its digest
    const drifted = executionProof(dir);
    const d2Raw = JSON.parse(fs.readFileSync(drifted.d2Ref.file, 'utf8'));
    d2Raw.parameters.callBudget = 999;
    fs.writeFileSync(drifted.d2Ref.file, JSON.stringify(d2Raw, null, 2), 'utf8');
    expect(() => verifyExecutionProof(baseConfigLike(drifted))).toThrow(/digest drift/);
    // re-issue with consistent digest but wrong binding facts
    const unbound = executionProof(dir, { decisionRefs: ['D2-OTHER'] });
    expect(() => verifyExecutionProof(baseConfigLike(unbound))).toThrow(/not bound in executionProof.decisionRefs/);
    const wrongModel = executionProof(dir, { model: { provider: 'zai', modelId: 'other-model', version: '1' } });
    expect(() => verifyExecutionProof(baseConfigLike(wrongModel))).toThrow(/model provider does not match|does not match the executionProof model binding/);
    for (const change of [{role:'calibration'}, {withdrawn:true}, {expiresAt:'2026-12-20T00:00:00Z'}, {endpoint:'https://other.invalid'}]) {
      const other = executionProof(dir, {__d2File:writeD2Artifact(dir,change)});
      expect(() => verifyExecutionProof(baseConfigLike(other))).toThrow(/generation scope/);
    }
    const wrongBudget = executionProof(dir, { budget: { ledgerPath: path.join(dir, 'x.json'), requestCap: 7 } });
    expect(() => verifyExecutionProof(baseConfigLike(wrongBudget))).toThrow(/callBudget does not match/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a revocation written after issuance stops verification with zero sends', async () => {
    const { verifyExecutionProof } = await import(AB_LIB_URL);
    const dir = fxDir('revoked');
    const registry = writeRegistry(dir, []);
    const proof = executionProof(dir, { __registry: registry });
    const config = baseConfigLike(proof);
    expect(verifyExecutionProof(config).batchId).toBe('batch-core10-r1');
    // Owner withdraws mid-run
    fs.writeFileSync(registry, JSON.stringify({ schemaVersion: 'pd-lab-decision-revocations.v1', entries: [{ decisionId: 'D2-REAL-1', revokedAt: new Date().toISOString(), reason: 'owner-withdrawal' }] }), 'utf8');
    expect(() => verifyExecutionProof(config)).toThrow(/D2-REAL-1 was revoked/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// The loader enforces the full layout (baseConfigFile, preregistration OR
// legacy, arm dirs, dataset/snapshot inside experimentRoot) — build it once
// here and share it across describes.
function buildLayout(dir, { core10, experimentId }) {
  const experimentRoot = path.join(dir, 'exp');
  fs.mkdirSync(experimentRoot, { recursive: true });
  const datasetFile = path.join(experimentRoot, 'dataset.json');
  fs.writeFileSync(datasetFile, JSON.stringify({
    spec: 'synthetic', frozenAt: '2026-12-19T00:00:00Z',
    ...(core10 ? { core10: { seed: 'seed-1', comparisonId: 'cmp-1' } } : {}),
    samples: [{ experimentPainId: 'syn-1', painEvent: { id: 'syn-1', reason: 'synthetic', score: 3, source: 'synthetic', session_id: 'sess-1', host_kind: 'openclaw' } }],
    repeatRunPicks: [],
  }), 'utf8');
  const snapshotDir = path.join(experimentRoot, 'snap');
  fs.mkdirSync(path.join(snapshotDir, 'blobs'), { recursive: true });
  const blobBody = 'synthetic blob';
  fs.writeFileSync(path.join(snapshotDir, 'blobs', 'b1.txt'), blobBody, 'utf8');
  fs.writeFileSync(path.join(snapshotDir, 'blob-manifest.json'), JSON.stringify({
    schema: 'pd-lab-blob-manifest.v1', generatedAt: '2026-12-19T00:00:00.000Z', sourceWorkspace: 'synthetic',
    blobDir: 'blobs', ok: true, consistencyStatus: 'CONSISTENT_WITHIN_WINDOW', consistencyReasons: [],
    files: [{ path: 'blobs/b1.txt', ref: 'b1.txt', bytes: Buffer.byteLength(blobBody, 'utf8'), sha256: sha256Text(blobBody), referenceCount: 1, referencedBy: ['assistant_turns'] }],
    counts: { referencedDistinct: 1, referencedRows: 1, copied: 1, orphansNotCopied: 0 },
  }, null, 2), 'utf8');
  for (const name of ['state.db', 'trajectory.db']) {
    fs.writeFileSync(path.join(snapshotDir, name), `synthetic ${name}`);
  }
  for (const arm of ['a1', 'a2']) fs.mkdirSync(path.join(dir, arm), { recursive: true });
  const baseConfigFile = path.join(dir, 'base-config.yaml');
  fs.writeFileSync(baseConfigFile, 'workspace:\n  default: .\n', 'utf8');
  const preregFile = path.join(dir, 'PREREG.md');
  fs.writeFileSync(preregFile, `---\nexperimentId: ${experimentId}\n---\n\n# synthetic preregistration\n`, 'utf8');
  const raw = {
    schema: 'pd-lab-experiment-config.v1',
    experimentId,
    preregistration: { file: preregFile, sha256: sha256File(preregFile) },
    baselineArm: 'a1',
    candidateArm: 'a2',
    experimentRoot,
    additionalForbiddenRoots: [],
    dataset: { file: datasetFile, sha256: sha256File(datasetFile) },
    snapshot: { dir: snapshotDir, sha256: {
      state: sha256File(path.join(snapshotDir, 'state.db')),
      trajectory: sha256File(path.join(snapshotDir, 'trajectory.db')),
      blobManifest: sha256File(path.join(snapshotDir, 'blob-manifest.json')),
    } },
    baseConfigFile,
    arms: { a1: { worktree: path.join(dir, 'a1'), expectedHead: '1'.repeat(40) }, a2: { worktree: path.join(dir, 'a2'), expectedHead: '2'.repeat(40) } },
    modelEnv: core10 ? ['PD_LAB_REAL_MODEL_KEY'] : ['PD_LAB_T5_MODEL_ENV_SENTINEL'],
  };
  const configFile = path.join(dir, 'config.json');
  const write = (doc) => { fs.writeFileSync(configFile, JSON.stringify(doc, null, 2), 'utf8'); return configFile; };
  return { raw, write };
}

describe('experiment-config schema — executionProof field', () => {
  it('accepts a well-formed executionProof and rejects unknown inner fields', async () => {
    const { loadExperimentConfig } = await import(CONFIG_LOADER_URL);
    const dir = fxDir('schema');
    const layout = buildLayout(dir, { core10: true, experimentId: 'core10-proof-schema' });
    layout.raw.executionProof = executionProof(dir);
    const ok = loadExperimentConfig(layout.write(layout.raw));
    expect(ok.executionProof.batchId).toBe('batch-core10-r1');
    expect(() => loadExperimentConfig(layout.write({ ...layout.raw, executionProof: { ...layout.raw.executionProof, magicExtraField: true } }))).toThrow(/unknown field/);
    expect(() => loadExperimentConfig(layout.write({ ...layout.raw, executionProof: { ...layout.raw.executionProof, endpoint: 'http://api.example.com' } }))).toThrow(/https/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('ab-eval — CORE10_EVAL_FORBIDDEN guard (§7.2)', () => {
  it('refuses a CORE-10 config before any evaluator credential or network access', () => {
    const dir = fxDir('eval-guard');
    const layout = buildLayout(dir, { core10: true, experimentId: 'core10-eval-guard' });
    const configFile = layout.write(layout.raw);
    let code = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [AB_EVAL, '--config', configFile, '--run-id', 'guard-run'], { encoding: 'utf8', env: { ...process.env, ZAI_API_KEY: 'unused-the-guard-fires-first' } });
    } catch (error) {
      code = error.status;
      stderr = `${error.stderr ?? ''}${error.stdout ?? ''}`;
    }
    expect(code).toBe(1);
    expect(stderr).toContain('CORE10_EVAL_FORBIDDEN');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// ab-preflight CORE-10 no-send rehearsal (v0.3 §8.1 layer 3 / V24 offline
// half): zero model requests, zero runId allocations, plan upper bounds and
// authorization gaps stated explicitly.
// ---------------------------------------------------------------------------

describe('ab-preflight CORE-10 no-send rehearsal', () => {
  const AB_PREFLIGHT = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-preflight.mjs');

  it('reports the rehearsal blocks with zero sends for a blocked (pre-authorization) CORE-10 config', () => {
    const dir = fxDir('rehearsal');
    const layout = buildLayout(dir, { core10: true, experimentId: 'core10-rehearsal-probe' });
    const configFile = layout.write(layout.raw); // no executionProof → transport blocked
    let code = 0;
    let stdout = '';
    try {
      execFileSync(process.execPath, [AB_PREFLIGHT, '--config', configFile], { encoding: 'utf8' });
    } catch (error) {
      code = error.status;
      stdout = `${error.stdout ?? ''}`;
    }
    expect(code).toBe(1); // gaps reported → non-zero exit is CORRECT for a rehearsal
    const report = JSON.parse(stdout);
    expect(report.mode).toBe('no-send-rehearsal');
    expect(report.modelRequestsIssued).toBe(0);
    expect(report.researchTerminalStates).toBe(0);
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    expect(byName['core10:transport-mode'].detail.mode).toBe('blocked');
    expect(byName['core10:transport-mode'].detail.error).toContain('CORE10_TRANSPORT_UNVERIFIED');
    expect(byName['core10:plan-and-request-upper-bounds'].ok).toBe(true);
    // one provisional group, NOT in repeatRunPicks → rep0 only (frozen
    // repeatRunPicks semantics): prefix 2, late 4, aa 2.
    expect(byName['core10:plan-and-request-upper-bounds'].detail.slots).toEqual({ mainPrefixes: 2, lateBranches: 4, aaPrefixes: 2 });
    expect(byName['core10:plan-and-request-upper-bounds'].detail.worstCaseRequestsUpperBound).toBe(2 + 4 + 2 + 96);
    expect(byName['core10:batch-identity-summary'].ok).toBe(true);
    expect(byName['core10:batch-identity-summary'].detail.experimentId).toBe('core10-rehearsal-probe');
    expect(byName['core10:authorization-gaps'].ok).toBe(true);
    expect(byName['core10:authorization-gaps'].detail.gaps).toContain('qualification (lab:qualify EXPLORATORY_ONLY with exploratoryT6Allowed=true)');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

it('passes a verified batch and zero-cost step to the actual spawned child; rejects a different ledger',async()=>{
  const dir=fxDir('spawn');
  const {createRequestBudget}=await import('@principles/core/runtime/request-budget');
  const layout=buildLayout(dir,{core10:true,experimentId:'core10-spawn'});
  const proof=executionProof(dir);
  const ledger=createRequestBudget({ledgerPath:proof.budget.ledgerPath,requestCap:144,costCapMicros:288,roleCaps:{generation:144}});
  proof.d2Ref.file=writeD2Artifact(dir,{ledgerCreatedAt:ledger.snapshot().createdAt});
  proof.d2Ref.sha256=sha256File(proof.d2Ref.file);
  const file=layout.write({...layout.raw,executionProof:proof});
  const ws=path.join(layout.raw.experimentRoot,'workspaces','a1');
  fs.mkdirSync(ws,{recursive:true});
  for(const {worktree} of Object.values(layout.raw.arms)){
    const dist=path.join(worktree,'packages','pd-cli','dist');
    fs.mkdirSync(dist,{recursive:true});
    fs.writeFileSync(path.join(dist,'index.js'),"const {workspace,proof,stepId}=JSON.parse(process.env.PD_LAB_GENERATION);console.log(JSON.stringify([workspace===process.env.PD_WORKSPACE_DIR,proof.batchId,stepId]))");
  }
  const script=[
    'import * as lab from '+JSON.stringify(AB_LIB_URL),
    'import {loadExperimentConfig} from '+JSON.stringify(CONFIG_LOADER_URL),
    'lab.useExperimentConfig(loadExperimentConfig('+JSON.stringify(file)+'))',
    'lab.loadDataset()',
    'const x=await lab.runPd("a1",["diagnose"],{workspaceDir:'+JSON.stringify(ws)+'})',
    'if(x.code) throw Error(x.stderr)',
    'console.log(x.stdout)',
  ].join(';');
  const run=ledgerPath=>execFileSync(process.execPath,['--input-type=module','-e',script],{
    env:{...process.env,PD_LAB_REQUEST_BUDGET_FILE:ledgerPath,PD_LAB_GENERATION:'foreign'},encoding:'utf8',stdio:'pipe'});
  try {
    expect(()=>run(path.join(dir,'foreign.json'))).toThrow(/CORE10_LEDGER_MISMATCH/);
    const receipt=JSON.parse(run(proof.budget.ledgerPath));
    expect(receipt).toEqual([true,proof.batchId,ledger.snapshot().steps[0].stepId]);
    expect(ledger.snapshot().steps).toHaveLength(1);
    expect(ledger.spent()).toBe(0);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
},30000);
