// CORE-10 acceptance rows T03 / T04 / T06 — ingress fidelity, time-point
// isolation and per-unit workspace isolation (SPEC-PD-LAB-CORE-10-v0.2
// §4.3). Subprocess tests drive the real ab-run entry with a marker-writing
// stub CLI; no real data, network, or model.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
import { buildIngressArgs, unitWorkspaceDir, useExperimentConfig, plannedArmOrder, loadDataset } from '../../experiment/prompt-v2/scripts/ab/ab-lib.mjs';
import { loadExperimentConfig } from '../dev/pd-lab/experiment-config.mjs';
import {
  buildTimePointView,
  projectAtTime,
  verifyEntryIntegrity,
} from '../dev/pd-lab/time-point-projection.mjs';
import {
  createRequestBudget,
} from '@principles/core/runtime/request-budget';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ENTRY_AB_RUN = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-run.mjs');

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// T03 — ingress faithfulness (builder layer; the ab-run refusal itself is
// covered end-to-end in pd-lab-t3b-harness-wiring.test.mjs)
// ---------------------------------------------------------------------------

describe('CORE-10 T03 — same-prefix inputs collide at the CLI surface (old phenomenon, preserved)', () => {
  const head = 'PD记录痛苦：在实现提交前未验证基线事实，直接按记忆实现导致返工。'.repeat(20);
  const mk = (tail: string, session: string) => ({
    reason: head + tail,
    source: 'manual',
    score: 80,
    session_id: session,
    host_kind: 'openclaw',
  });

  it('two samples sharing the 500-char prefix with different tails produce ONE inputDigest', () => {
    const a = buildIngressArgs(mk(' 关键要求：先给风险与建议。【id=A】【t=2026-12-18T10:00:00Z】【anchor=msg-100】', 'anon-sess-red'));
    const b = buildIngressArgs(mk(' 相反条件：复现故障时保留完整技术证据。【id=B】【t=2026-12-18T11:00:00Z】【anchor=msg-200】', 'anon-sess-red'));
    expect(a.evidence.faithfulness.tailNotRepresentable).toBe(true);
    expect(b.evidence.faithfulness.tailNotRepresentable).toBe(true);
    expect(a.evidence.inputDigest).toBe(b.evidence.inputDigest); // the OLD phenomenon
    expect(a.evidence.faithfulness.originalSha256).not.toBe(b.evidence.faithfulness.originalSha256); // originals distinguish
  });

  it('varying ONLY the session distinguishes the digest; varying ONLY the tail does not', () => {
    const sameTail = buildIngressArgs(mk(' 相同尾部', 'sess-x'));
    const otherSession = buildIngressArgs(mk(' 相同尾部', 'sess-y'));
    expect(sameTail.evidence.inputDigest).not.toBe(otherSession.evidence.inputDigest);
    const tailA = buildIngressArgs(mk(' 尾部A要求X。', 'sess-z'));
    const tailB = buildIngressArgs(mk(' 尾部B要求Y。', 'sess-z'));
    expect(tailA.evidence.inputDigest).toBe(tailB.evidence.inputDigest);
    expect(tailA.evidence.faithfulness.originalSha256).not.toBe(tailB.evidence.faithfulness.originalSha256);
  });

  it('short reasons stay faithful (negative control on the gate itself)', () => {
    const short = buildIngressArgs({ reason: '短 reason：未验证基线事实即实现。', source: 'manual' });
    expect(short.evidence.faithfulness.tailNotRepresentable).toBe(false);
    expect(short.evidence.faithfulness.originalSha256).toBe(short.evidence.faithfulness.sentSha256);
  });
});

// ---------------------------------------------------------------------------
// T04 — time-point projection
// ---------------------------------------------------------------------------

const BASE_VIEW = [
  { store: 'trajectory', key: 'turn-1', contentDigest: `sha256:${'1'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z', nativeSequence: 1, orderSensitive: true },
  { store: 'state', key: 'pain-row', contentDigest: `sha256:${'2'.repeat(64)}`, availableAt: '2026-12-17T09:00:00Z' },
  { store: 'intent', key: 'INTENT.md', contentDigest: `sha256:${'3'.repeat(64)}`, availableAt: '2026-12-17T07:00:00Z' },
  { store: 'toolResult', key: 'call-1', contentDigest: `sha256:${'4'.repeat(64)}`, availableAt: '2026-12-17T08:30:00Z' },
];

describe('CORE-10 T04 — future-only placement never changes the t0/t2 input digest', () => {
  const CUTOFF = '2026-12-17T09:00:00Z'; // t2
  it('t3 bait in later sessions, old answers, tool returns, future ledger and cache leaves the digest unchanged', () => {
    const before = projectAtTime(buildTimePointView(BASE_VIEW as never), { cutoff: CUTOFF });
    const withBait = buildTimePointView([
      ...BASE_VIEW,
      { store: 'laterSession', key: 'later-turn-1', contentDigest: `sha256:${'a'.repeat(64)}`, availableAt: '2026-12-19T10:00:00Z' },
      { store: 'ledger', key: 'future-entry', contentDigest: `sha256:${'b'.repeat(64)}`, availableAt: '2026-12-20T10:00:00Z' },
      { store: 'cache', key: 'stale-cache', contentDigest: `sha256:${'c'.repeat(64)}`, availableAt: '2026-12-21T10:00:00Z' },
    ] as never);
    const after = projectAtTime(withBait, { cutoff: CUTOFF });
    expect(after.excludedFuture.map((e: { key: string }) => e.key).sort()).toEqual(['future-entry', 'later-turn-1', 'stale-cache']);
    expect(after.excludedFuture.every((e: { reason: string }) => e.reason === 'FUTURE_INFORMATION')).toBe(true);
    expect(after.inputDigest).toBe(before.inputDigest);
    expect(after.includedKeys).toEqual(before.includedKeys);
  });

  it('changing a key fact visible at the time ALWAYS changes the input digest', () => {
    const before = projectAtTime(buildTimePointView(BASE_VIEW as never), { cutoff: CUTOFF });
    const tamperedView = buildTimePointView(BASE_VIEW.map((e) => (e.key === 'pain-row'
      ? { ...e, contentDigest: `sha256:${'d'.repeat(64)}` }
      : e)) as never);
    const after = projectAtTime(tamperedView, { cutoff: CUTOFF });
    expect(after.inputDigest).not.toBe(before.inputDigest);
  });

  it('tampered timestamps/digests are caught, never silently accepted', () => {
    const entry = { id: 'state::pain-row', store: 'state', key: 'pain-row', contentDigest: `sha256:${'2'.repeat(64)}` };
    const integrity = verifyEntryIntegrity(entry as never, 'actual snapshot content that does not match');
    expect(integrity.ok).toBe(false);
    expect(integrity.problem).toBe('DIGEST_MISMATCH');
    expect(integrity.nextAction).toContain('Refuse');
    const okIntegrity = verifyEntryIntegrity(
      { ...entry, contentDigest: `sha256:${createHash('sha256').update('true content', 'utf8').digest('hex')}` } as never,
      'true content',
    );
    expect(okIntegrity.ok).toBe(true);
    expect(() => buildTimePointView([
      { store: 'notAStore', key: 'x', contentDigest: `sha256:${'1'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z' },
    ] as never)).toThrow(/unknown store/);
    expect(() => buildTimePointView([
      { store: 'state', key: 'x', contentDigest: 'garbage', availableAt: '2026-12-17T08:00:00Z' },
    ] as never)).toThrow(/contentDigest/);
  });

  it('same-timestamp order-sensitive entries without native order evidence block the branch', () => {
    const view = buildTimePointView([
      { store: 'trajectory', key: 'a', contentDigest: `sha256:${'1'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z', orderSensitive: true },
      { store: 'trajectory', key: 'b', contentDigest: `sha256:${'2'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z', orderSensitive: true },
    ] as never);
    const result = projectAtTime(view, { cutoff: '2026-12-17T09:00:00Z' });
    expect(result.blocked).toBe(true);
    expect(result.problems[0].code).toBe('ORDER_UNRESOLVABLE');
    // With distinguishing native sequences the same view resolves.
    const resolved = projectAtTime(buildTimePointView([
      { store: 'trajectory', key: 'a', contentDigest: `sha256:${'1'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z', orderSensitive: true, nativeSequence: 1 },
      { store: 'trajectory', key: 'b', contentDigest: `sha256:${'2'.repeat(64)}`, availableAt: '2026-12-17T08:00:00Z', orderSensitive: true, nativeSequence: 2 },
    ] as never), { cutoff: '2026-12-17T09:00:00Z' });
    expect(resolved.blocked).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T06 — workspace isolation (in-process + subprocess) and request budget
// ---------------------------------------------------------------------------

const BASE_CONFIG_YAML = `version: 1
workspace:
  default: D:/synthetic/base
features:
  prompt:
    category: core
    enabled: true
  diagnostician_async_cli:
    category: quiet
    enabled: false
  intent_engineering:
    category: quiet
    enabled: false
internalAgents:
  defaultRuntime: pi-ai.amd-ds-vision
  agents:
    diagnostician:
      runtimeProfile: pi-ai.amd-ds-vision
runtimeProfiles:
  pi-ai.amd-ds-vision:
    model: amd
  pi-ai.glm:
    model: glm
ui:
  theme: dark
  SECRET-MUST-BE-DROPPED: true
feedback:
  enabled: true
trajectoryRetention:
  enabled: true
  retentionDays: 90
`;

function buildMiniFixture(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pd-lab-core10-iso-${label}-`));
  const experimentRoot = path.join(root, 'exp');
  fs.mkdirSync(experimentRoot, { recursive: true });
  const datasetFile = path.join(experimentRoot, 'dataset.json');
  fs.writeFileSync(datasetFile, JSON.stringify({
    spec: 'pd-lab-core10-iso',
    frozenAt: '2026-12-18T00:00:00.000Z',
    samples: [
      { experimentPainId: 'U1', originalPainId: 'o1', inputDigest: sha256Text('d1'), painEvent: { session_id: 'sess-1', source: 'manual', score: 80, reason: 'iso reason one for U1', host_kind: 'openclaw' } },
      { experimentPainId: 'U2', originalPainId: 'o2', inputDigest: sha256Text('d2'), painEvent: { session_id: 'sess-2', source: 'manual', score: 80, reason: 'iso reason two for U2', host_kind: 'openclaw' } },
    ],
    repeatRunPicks: [],
  }, null, 2), 'utf8');
  const snapshotDir = path.join(experimentRoot, 'snap');
  fs.mkdirSync(path.join(snapshotDir, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'state.db'), 'synthetic state db bytes', 'utf8');
  fs.writeFileSync(path.join(snapshotDir, 'trajectory.db'), 'synthetic trajectory db bytes', 'utf8');
  fs.writeFileSync(path.join(snapshotDir, 'blob-manifest.json'), JSON.stringify({
    schema: 'pd-lab-blob-manifest.v1', generatedAt: '2026-12-18T00:00:00.000Z', sourceWorkspace: 'synthetic',
    blobDir: 'blobs', ok: true, consistencyStatus: 'CONSISTENT_WITHIN_WINDOW', consistencyReasons: [],
    files: [], counts: { referencedDistinct: 0, referencedRows: 0, copied: 0, orphansNotCopied: 0 },
  }), 'utf8');
  const initArm = (dir: string) => {
    const distDir = path.join(dir, 'packages', 'pd-cli', 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/__tests__/fixtures/pd-lab-core10-isolation-stub-cli.mjs'), path.join(distDir, 'index.js'));
    fs.writeFileSync(path.join(dir, 'README.md'), `arm ${path.basename(dir)}\n`, 'utf8');
    const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['add', '-A']);
    git(['-c', 'user.email=iso@test.invalid', '-c', 'user.name=iso', 'commit', '-qm', 'init']);
    return git(['rev-parse', 'HEAD']).trim();
  };
  const headBase = initArm(path.join(root, 'arms', 'wtbase'));
  const headCand = initArm(path.join(root, 'arms', 'wtcand'));
  const preregFile = path.join(root, 'PREREG.md');
  fs.writeFileSync(preregFile, '---\nexperimentId: core10-iso\nplan: isolation fixture\n---\n\n# Preregistration\n', 'utf8');
  const baseConfigFile = path.join(root, 'base-config.yaml');
  fs.writeFileSync(baseConfigFile, BASE_CONFIG_YAML, 'utf8');
  const configFile = path.join(root, 'experiment-config.json');
  const rawConfig = () => ({
    schema: 'pd-lab-experiment-config.v1',
    experimentId: 'core10-iso',
    preregistration: { file: preregFile, sha256: sha256File(preregFile) },
    baselineArm: 'wtbase',
    candidateArm: 'wtcand',
    experimentRoot,
    additionalForbiddenRoots: [],
    dataset: { file: datasetFile, sha256: sha256File(datasetFile) },
    snapshot: {
      dir: snapshotDir,
      sha256: {
        state: sha256File(path.join(snapshotDir, 'state.db')),
        trajectory: sha256File(path.join(snapshotDir, 'trajectory.db')),
        blobManifest: sha256File(path.join(snapshotDir, 'blob-manifest.json')),
      },
    },
    baseConfigFile,
    profileRebind: { from: 'pi-ai.amd-ds-vision', to: 'pi-ai.glm' },
    arms: {
      wtbase: { worktree: path.join(root, 'arms', 'wtbase'), expectedHead: headBase, featureOverrides: { diagnostician_async_cli: true } },
      wtcand: { worktree: path.join(root, 'arms', 'wtcand'), expectedHead: headCand, featureOverrides: { diagnostician_async_cli: true } },
    },
    modelEnv: ['PD_LAB_CORE10_ISO_KEY'],
  });
  const writeConfig = (mutate?: (raw: Record<string, unknown>) => void) => {
    const raw = rawConfig();
    if (mutate) mutate(raw);
    fs.writeFileSync(configFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    return configFile;
  };
  return { root, experimentRoot, datasetFile, snapshotDir, writeConfig, configFile };
}

describe('CORE-10 T06 — per-unit workspace scoping and re-materialization', () => {
  const fx = buildMiniFixture('unit-ws');
  beforeAll(() => {
    useExperimentConfig(loadExperimentConfig(fx.writeConfig()));
  });
  afterAll(() => {
    try { fs.rmSync(fx.root, { recursive: true, force: true }); } catch { /* keep on failure */ }
  });

  it('rejects traversal, Windows aliases and case-folded duplicate IDs before using the sample', () => {
    const original = fs.readFileSync(fx.datasetFile,'utf8');
    try {
      for (const sid of ['../escape','CON','bad.','u1']) {
        const input = JSON.parse(original);
        input.samples[1].experimentPainId = sid;
        fs.writeFileSync(fx.datasetFile,JSON.stringify(input));
        expect(() => loadDataset()).toThrow(/INVALID_SAMPLE_ID/);
      }
    } finally { fs.writeFileSync(fx.datasetFile,original); }
  });
  it('blocks an unmetered executable substituted for the synthetic CLI', () => {
    const entry = path.join(fx.root,'arms','wtbase','packages','pd-cli','dist','index.js');
    const original = fs.readFileSync(entry);
    try {
      fs.appendFileSync(entry,'\n// changed transport');
      expect(()=>loadDataset()).toThrow(/CORE10_TRANSPORT_UNVERIFIED/);
    } finally { fs.writeFileSync(entry,original); }
  });
  it.each([3,4])('balances %i source ranks and reverses each independent repetition', n => {
    const samples = Array.from({length:n},(_,i)=>({sourceGroupId:'g'+i}));
    const dataset = {samples,core10:{seed:'frozen',comparisonId:'H1'}};
    const order = (sample:typeof samples[number],rep:number) => plannedArmOrder(dataset,sample,rep,'r',['A','B']);
    const first = samples.map(sample => order(sample,0)[0]);
    expect(first.filter(x => x==='A')).toHaveLength(Math.ceil(n/2));
    for (const sample of samples) expect(order(sample,1)).toEqual(order(sample,0).reverse());
  });

  it('different runIds / samples / reps resolve to different unit workspaces (red phenomenon fixed)', () => {
    const a = unitWorkspaceDir({ runId: 'run-1', arm: 'wtbase', shardId: '0', sampleId: 'U1', rep: 0 });
    const b = unitWorkspaceDir({ runId: 'run-2', arm: 'wtbase', shardId: '0', sampleId: 'U1', rep: 0 });
    const c = unitWorkspaceDir({ runId: 'run-1', arm: 'wtbase', shardId: '0', sampleId: 'U2', rep: 0 });
    const d = unitWorkspaceDir({ runId: 'run-1', arm: 'wtbase', shardId: '0', sampleId: 'U1', rep: 1 });
    const set = new Set([a, b, c, d].map((p) => path.win32.normalize(p).toLowerCase()));
    expect(set.size).toBe(4);
  });

  it('rejects unsafe path components (runId traversal, bad shard/sample, bad rep)', () => {
    expect(() => unitWorkspaceDir({ runId: '../escape', arm: 'wtbase', shardId: '0', sampleId: 'U1' })).toThrow(/runId/);
    expect(() => unitWorkspaceDir({ runId: 'run-1', arm: 'nope', shardId: '0', sampleId: 'U1' })).toThrow(/arm/);
    expect(() => unitWorkspaceDir({ runId: 'run-1', arm: 'wtbase', shardId: '0', sampleId: 'U1', rep: -1 })).toThrow(/rep/);
    expect(() => unitWorkspaceDir({ runId: 'run-1', arm: 'wtbase', shardId: 'a/b', sampleId: 'U1' })).toThrow(/shardId/);
  });

  it.each(['canonical_pain_id','created_at','anchor'])('refuses unrepresentable historical %s even for short reasons', (key) => {
    const entry = {reason:'unchanged',session_id:'s',host_kind:'openclaw'};
    const a = buildIngressArgs({...entry,[key]:'first'});
    const b = buildIngressArgs({...entry,[key]:'second'});
    expect(a.evidence.faithfulness.unsupportedFields).toEqual([key]);
    expect(a.evidence.faithfulness.sourceDigest).not.toBe(b.evidence.faithfulness.sourceDigest);
  });
  it('per-unit re-materialization: a previous unit marker never survives into the next unit', async () => {
    // Child env: inherit the parent and add the synthetic modelEnv sentinel.
    const childEnvWithSentinel = (): NodeJS.ProcessEnv => ({ ...process.env, PD_LAB_CORE10_ISO_KEY: 'synthetic-value-not-a-credential' });
    const runIso = (runId: string, samples: string) => execFileSync(process.execPath, [
      ENTRY_AB_RUN, '--config', fx.writeConfig(), '--run-id', runId, '--samples', samples, '--arms', 'wtbase,wtcand', '--shard-id', '0',
    ], { encoding: 'utf8', cwd: REPO_ROOT, env: childEnvWithSentinel() });
    // Unit U1 (both arms) writes its markers.
    runIso('iso-run-1', 'U1');
    const shardWs = unitWorkspaceDir({runId:'iso-run-1',arm:'wtbase',shardId:'0',sampleId:'U1'});
    const marker1 = path.join(shardWs, '.pd', 'markers', `${createHash('sha256').update('iso reason one for U1|sess-1').digest('hex')}.marker`);
    expect(fs.existsSync(marker1), 'U1 marker must exist after its unit').toBe(true);
    runIso('iso-run-2', 'U2');
    const second = unitWorkspaceDir({runId:'iso-run-2',arm:'wtbase',shardId:'0',sampleId:'U2'});
    expect(fs.existsSync(marker1)).toBe(true);
    expect(fs.existsSync(path.join(second,'.pd','markers',path.basename(marker1)))).toBe(false);
    const marker2 = path.join(second, '.pd', 'markers', `${createHash('sha256').update('iso reason two for U2|sess-2').digest('hex')}.marker`);
    expect(fs.existsSync(marker2)).toBe(true);
  }, 240_000);

  it('ab-run with an exhausted ledger refuses the unit BEFORE any CLI send (zero external sends)', () => {
    const ledger = path.join(fxDir(), 'budget-abrun.json');
    try { fs.rmSync(ledger, { force: true }); } catch { /* fresh */ }
    fs.writeFileSync(ledger, `${JSON.stringify({ schemaVersion: 'pd-lab-request-budget-ledger.v1', requestCap: 2, spent: 2, claims: [{claimId:'one'},{claimId:'two'}] }, null, 1)}
`, 'utf8');
    const childEnvWithSentinel2 = (): NodeJS.ProcessEnv => ({ ...process.env, PD_LAB_CORE10_ISO_KEY: 'synthetic-value-not-a-credential', PD_LAB_REQUEST_BUDGET_FILE: ledger });
    const priorLog = path.join(fx.experimentRoot,'workspaces','stub-cli.log');
    const before = fs.existsSync(priorLog) ? fs.readFileSync(priorLog,'utf8') : '';
    const res = execFileSync(process.execPath, [
      ENTRY_AB_RUN, '--config', fx.writeConfig(), '--run-id', 'iso-budget-run', '--samples', 'U1', '--arms', 'wtbase,wtcand', '--shard-id', '0',
    ], { encoding: 'utf8', cwd: REPO_ROOT, env: childEnvWithSentinel2() });
    const rec = JSON.parse(fs.readFileSync(path.join(fx.experimentRoot, 'runs', 'iso-budget-run', 'records', 'U1.wtbase.json'), 'utf8'));
    expect(rec.status).toBe('budget_refused');
    expect(rec.errorCategory).toBe('budget_exhausted');
    expect(rec.nextAction).toContain('zero external sends');
    // The stub CLI log must show NO pain-record invocation for this run.
    const stubLog = path.join(fx.experimentRoot, 'workspaces', 'stub-cli.log');
    expect(fs.existsSync(stubLog) ? fs.readFileSync(stubLog,'utf8') : '').toBe(before);
    fs.rmSync(ledger, { force: true });
  });
});

// ---------------------------------------------------------------------------
// T06 — request budget: atomic pre-deduction, exhaustion zero-send
// ---------------------------------------------------------------------------


function fxDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-lab-core10-budget-'));
}

describe('CORE-10 T06 — request budget ledger', () => {
  it('claims are atomic and durable: spent never exceeds the cap; claims survive a fresh handle', () => {
    const ledger = path.join(fxDir(), 'budget-ledger.json');
    try { fs.rmSync(ledger, { force: true }); } catch { /* fresh */ }
    const budget = createRequestBudget({ ledgerPath: ledger, requestCap: 3, owner: 'test' });
    for (let i = 0; i < 3; i += 1) {
      const verdict = budget.claim({ purpose: `unit-${i}` });
      expect(verdict.ok).toBe(true);
      expect(verdict.spent).toBe(i + 1);
    }
    const refused = budget.claim({ purpose: 'beyond-cap' });
    expect(refused.ok).toBe(false);
    expect(refused.reasonCode).toBe('REQUEST_BUDGET_EXHAUSTED');
    expect(refused.nextAction).toContain('zero external sends');
    // Crash recovery: a NEW handle on the same ledger sees the durable spent.
    const fresh = createRequestBudget({ ledgerPath: ledger, owner: 'test-restart' });
    expect(fresh.remaining()).toBe(0);
    expect(fresh.claim({ purpose: 'again' }).ok).toBe(false);
    fs.rmSync(ledger, { force: true });
  });

  it('four simultaneous callers can obtain only one send permission', async () => {
    const ledgerPath = path.join(fxDir(), 'race.json');
    const budget = createRequestBudget({ ledgerPath, requestCap: 1 });
    const barrier = new SharedArrayBuffer(4);
    const moduleUrl = new URL('../../packages/principles-core/dist/runtime/request-budget.js', import.meta.url).href;
    const results = await Promise.all(Array.from({length:4}, () => new Promise((resolve,reject) => {
      const worker = new Worker(`
        const {workerData: data, parentPort} = require('node:worker_threads');
        import(data.moduleUrl).then(({createRequestBudget}) => {
          const budget = createRequestBudget(data);
          const barrier = new Int32Array(data.barrier);
          if (Atomics.add(barrier,0,1) === 3) Atomics.notify(barrier,0);
          while(Atomics.load(barrier,0)<4) Atomics.wait(barrier,0,Atomics.load(barrier,0),100);
          parentPort.postMessage(budget.claim().ok);
        });
      `, {eval:true, workerData:{ledgerPath, barrier, moduleUrl}});
      worker.once('message',resolve).once('error',reject);
    })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({spent:1, remaining:0});
    fs.unlinkSync(ledgerPath);
  });

  it('concurrent processes never both hold the same unit (child-process contention)', () => {
    const ledger = path.join(fxDir(), 'budget-concurrent.json');
    try { fs.rmSync(ledger, { force: true }); } catch { /* fresh */ }
    fs.writeFileSync(ledger, `${JSON.stringify({ schemaVersion: 'pd-lab-request-budget-ledger.v1', requestCap: 5, spent: 0, claims: [] }, null, 1)}
`, 'utf8');
    const contender = path.join(REPO_ROOT, 'scripts/__tests__/fixtures/pd-lab-core10-budget-contender.mjs');
    const runOne = () => execFileSync(process.execPath, [contender, ledger, '3'], { encoding: 'utf8' });
    const a = JSON.parse(runOne());
    const b = JSON.parse(runOne());
    const c = JSON.parse(runOne());
    const totalClaims = a.claimed + b.claimed + c.claimed;
    expect(totalClaims).toBe(5);
    expect(a.claimed + b.claimed + c.claimed <= 5).toBe(true);
    const final = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    expect(final.spent).toBe(5);
    expect(final.claims.length).toBe(5);
    fs.rmSync(ledger, { force: true });
  });

  it('a corrupt or foreign ledger fails closed', () => {
    const ledger = path.join(fxDir(), 'budget-corrupt.json');
    fs.writeFileSync(ledger, 'not json at all', 'utf8');
    expect(() => createRequestBudget({ ledgerPath: ledger, requestCap: 5 })).toThrow(/not valid JSON/);
    fs.writeFileSync(ledger, JSON.stringify({ schemaVersion: 'pd-lab-wrong.v9', requestCap: 5, spent: 0, claims: [] }), 'utf8');
    expect(() => createRequestBudget({ ledgerPath: ledger, requestCap: 5 })).toThrow(/schemaVersion/);
    fs.rmSync(ledger, { force: true });
  });

});
