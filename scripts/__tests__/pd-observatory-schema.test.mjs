import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import { analyze, compare, digest } from '../dev/observatory-checks.mjs';

const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url));
const schemaDir = path.join(worktreeRoot, 'scripts', 'dev', 'observatory-schemas');
const loadSchema = (name) => JSON.parse(fs.readFileSync(path.join(schemaDir, name), 'utf8'));
const ajv = new Ajv({ allErrors: true });
function validator(name) {
  const v = ajv.compile(loadSchema(name));
  return (data) => v(data);
}
const validateReport = validator('pd.observatory.report.v1.json');
const validateComparison = validator('pd.observatory.comparison.v1.json');
const validatePlan = validator('pd.observatory.plan.v1.json');
const validateScope = validator('pd.observatory.scope.v1.json');
const validateProjection = validator('pd.observatory.projection.v1.json');

const W = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'observatory-schema-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

describe('v1 strict schemas and examples', () => {
  it('validates a CLI fixture report and an in-memory projection report', async () => {
    const dev = path.join(work, 'scripts', 'dev');
    fs.mkdirSync(dev, { recursive: true });
    for (const f of ['pd-observatory.mjs', 'observatory-checks.mjs']) fs.copyFileSync(path.join(worktreeRoot, 'scripts/dev', f), path.join(dev, f));
    const tmp = path.join(work, '.tmp', 'observatory');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'fx.json'),
      JSON.stringify({
        scenario: 'example',
        complete: true,
        rows: [
          { session: 's-example', offset: 3, reason: 'missing', file: 'archived', at: W.from },
          { session: 's-example', offset: 3, reason: 'missing', file: 'archived', at: '2027-01-01T08:05:00.000Z' },
          { session: 's-live', offset: 5, reason: 'live_progress', file: 'live', previousOffset: 3, inserted: 2, replayDiagnostics: 0, at: W.from },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, 'sc.json'),
      JSON.stringify({ schema: 'pd.observatory.scope.v1', workspace: 'fixture', hosts: ['codex'], sources: ['fixture'], fixture: 'fx.json' }),
    );
    const p = spawnSync(
      process.execPath,
      ['scripts/dev/pd-observatory.mjs', 'scan', '--scope', 'sc.json', '--from', W.from, '--until', W.until, '--json'],
      { cwd: work, encoding: 'utf8' },
    );
    expect(p.status).toBe(0);
    const report = JSON.parse(p.stdout);
    expect(validateReport(report)).toBe(true);
    expect(validateScope(JSON.parse(fs.readFileSync(path.join(tmp, 'sc.json'), 'utf8')))).toBe(true);

    // invalid report must be rejected (missing required fields / wrong enum)
    const broken = { ...report, sourceKind: 'mixed', findings: [{ ...report.findings[0], priority: 'PX' }] };
    expect(validateReport(broken)).toBe(false);
    const { findings, ...noFindings } = report;
    expect(validateReport(noFindings)).toBe(false);

    // projection report (real, partial)
    const mod = await import(pathToFileURL(path.join(dev, 'pd-observatory.mjs')).href);
    fs.writeFileSync(
      path.join(tmp, 'sc-prop.json'),
      JSON.stringify({ schema: 'pd.observatory.scope.v1', workspace: 'projection', hosts: ['openclaw'], sources: ['projection'] }),
    );
    const projection = {
      schema: 'pd.observatory.projection.v1',
      host: 'openclaw',
      ...W,
      expiresAt: Date.now() + 60000,
      rows: [
        { kind: 'deny', session: 's', turn: 't', call: 'c', at: W.from, tool: 'exec', paramsRef: 'p', mode: 'live', winner: true, turnEnd: false },
        { kind: 'conflict', session: 's', turn: 't', call: 'c', at: W.from, tool: 'exec', paramsRef: 'p' },
      ],
      unlinkedGateEvents: 0,
      workspaceRef: 'wpref-schema-01',
      purpose: 'observatory_maintenance_scan',
      generation: 'gen-1',
    };
    expect(validateProjection(projection)).toBe(true);
    expect(validateProjection({ ...projection, approved: true })).toBe(false);
    const projected = await mod.main(['scan', '--scope', 'sc-prop.json', '--from', W.from, '--until', W.until], projection);
    expect(validateReport(projected)).toBe(true);
    expect(projected.sourceKind).toBe('real');
    expect(validateReport({ ...projected, sourceKind: 'fixture' }) === false || projected.coverage[0].status === 'partial').toBe(true);
  });

  it('validates plans, strict plan keys and a comparison result', () => {
    const beforeRes = analyze({
      checkId: 'OBS-04',
      rows: [
        { kind: 'deny', session: 's', turn: 't', call: 'c1', at: W.from, tool: 'exec', paramsRef: 'p', mode: 'live', winner: true, turnEnd: false },
        { kind: 'conflict', session: 's', turn: 't', call: 'c1', at: W.from, tool: 'exec', paramsRef: 'p' },
        { kind: 'refused', session: 's', turn: 't', call: 'c1', at: W.from, tool: 'exec', paramsRef: 'p' },
      ],
      window: W,
      complete: true,
      independent: true,
      scopeRef: 'sc',
      host: 'openclaw',
    });
    const afterRes = analyze({
      checkId: 'OBS-04',
      rows: [
        { kind: 'deny', session: 's', turn: 't', call: 'c2', at: W2.from, tool: 'exec', paramsRef: 'p', mode: 'live', winner: true, turnEnd: false },
        { kind: 'refused', session: 's', turn: 't', call: 'c2', at: W2.from, tool: 'exec', paramsRef: 'p' },
        { kind: 'allow', session: 's', turn: 't', call: 'c3', at: W2.from, tool: 'exec', paramsRef: 'p', mode: 'live', winner: true, turnEnd: false },
        { kind: 'started', session: 's', turn: 't', call: 'c3', at: W2.from, tool: 'exec', paramsRef: 'p' },
        { kind: 'post_success', session: 's', turn: 't', call: 'c3', at: W2.from, tool: 'exec', paramsRef: 'p' },
      ],
      window: W2,
      complete: true,
      independent: true,
      scopeRef: 'sc',
      host: 'openclaw',
    });
    const wrap = (res, window, loaded) => ({
      schema: 'pd.observatory.report.v1',
      reportId: randomUUID(),
      generatedAt: new Date().toISOString(),
      window,
      observerVersion: '0.2.0',
      thresholdsVersion: 'obs-thresholds-v1',
      sourceKind: 'real',
      scope: { scopeRef: 'r', workspaceAlias: 'r', hosts: ['openclaw'], sources: ['projection'], scopeRefs: [{ host: 'openclaw', scopeRef: 'sc' }] },
      versions: {
        repoSha: { value: null, basis: 'b' },
        installedVersion: { value: null, basis: 'b' },
        installedSourceSha: { value: null, basis: 'b' },
        loadedByHost: [
          {
            host: 'openclaw',
            scopeRef: 'sc',
            version: loaded,
            loadedAt: window.from,
            trust: 'native',
            instance: 'inst-a',
            evidenceRef: 'ld-1',
          },
        ],
        bindingEpoch: { value: null, basis: 'b' },
        configRef: { value: null, basis: 'b' },
        ruleSetVersion: { value: null, basis: 'b' },
      },
      coverage: [{ ref: 'c1', source: 'projection', host: 'openclaw', status: 'complete', from: window.from, to: window.until, readBytes: 1, rows: 1, knownTotal: 1, truncated: 0, reason: 'test', checkRefs: ['OBS-04'] }],
      checks: [res.check],
      evidence: res.evidence,
      findings: res.findings,
      cases: res.cases,
      samples: res.samples,
      objects: res.objects,
      limits: { observerVersion: '0.2.0', thresholdsVersion: 'obs-thresholds-v1', maxDurationMs: 120000, rowsRead: 1, rowsLimit: 50000, truncated: false, cleanup: { created: 0, removed: 0, residual: 0, status: 'none' } },
      nextActions: ['review_cases'],
      state: res.findings.length ? 'finding' : 'clear',
      summary: { topFindingRefs: res.findings.map((f) => f.findingRef), totalFindings: res.findings.length, overflowCount: 0, p0Overflow: false },
      diff: { baseline: { kind: 'none' } },
      changes: [],
    });
    const before = wrap(beforeRes, W, 'v1');
    const after = wrap(afterRes, W2, 'v2');
    // native loading receipt in the after report, referenced by evidenceRef
    after.evidence = [
      ...after.evidence,
      { ref: 'ld-1', originRef: 'origin-1', producer: 'trusted_caller', derivedFrom: [], trust: 'native', scopeRef: 'sc', observedAt: W2.from, coverageRef: 'c1', factCode: 'loaded_version_receipt', host: 'openclaw', instance: 'inst-a', version: 'v2' },
    ];
    const authorization = { ref: 'auth-1', purpose: 'observatory_maintenance_scan', generation: 'gen-1', host: 'openclaw', workspaceRef: 'wpref-schema-01', expiresAt: Date.now() + 600000 };
    before.authorization = authorization;
    after.authorization = authorization;
    expect(validateReport(before)).toBe(true);
    expect(validateReport(after)).toBe(true);
    const plan = {
      schema: 'pd.observatory.plan.v1',
      planRef: 'p1',
      beforeRef: before.reportId,
      beforeDigest: digest(before),
      checkId: 'OBS-04',
      revision: 1,
      scopeRef: 'sc',
      targetRef: 'refusal_receipt_conflict',
      targetVersion: 'v2',
      instance: 'inst-a',
      changeAxis: 'loadedVersion',
      opportunity: 'denied_call',
      success: 'refusal_receipt_with_control',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'control_preserved', 'refusal_preserved'],
      requiredEvidence: ['loaded_at', 'eligible_input', 'native_receipt', 'control_observation'],
      windowHours: 24,
    };
    expect(validatePlan(plan)).toBe(true);
    expect(validatePlan({ ...plan, extra: true })).toBe(false);
    expect(validatePlan({ ...plan, success: 'anything' })).toBe(false);
    expect(() => compare(before, after, { ...plan, extra: true })).toThrow('invalid_evidence');
    const authContext = { authorization: { verified: true, ref: authorization.ref, purpose: authorization.purpose, generation: authorization.generation, host: authorization.host, workspaceRef: authorization.workspaceRef } };
    const cmp = compare(before, after, plan, authContext);
    expect(cmp.verdict).toBe('recovered_in_scope');
    expect(validateComparison(cmp)).toBe(true);
    expect(validateComparison({ ...cmp, verdict: 'approved' })).toBe(false);
  });

  it('ships valid example inputs, report and frozen plan (offline reproducible)', () => {
    const dir = path.join(worktreeRoot, 'docs', 'specs', 'observatory-fixtures');
    const exampleReport = JSON.parse(fs.readFileSync(path.join(dir, 'observatory-example-report.json'), 'utf8'));
    const exampleScope = JSON.parse(fs.readFileSync(path.join(dir, 'observatory-example-scope.json'), 'utf8'));
    const examplePlan = JSON.parse(fs.readFileSync(path.join(dir, 'observatory-example-plan.json'), 'utf8'));
    const exampleFixture = JSON.parse(fs.readFileSync(path.join(dir, 'observatory-example-fixture.json'), 'utf8'));
    expect(validateReport(exampleReport)).toBe(true);
    expect(validateScope(exampleScope)).toBe(true);
    expect(validatePlan(examplePlan)).toBe(true);
    expect(validateProjection({ schema: 'pd.observatory.projection.v1', host: 'openclaw', ...W, expiresAt: 1, rows: [], unlinkedGateEvents: 0, workspaceRef: 'wpref-schema-01', purpose: 'observatory_maintenance_scan', generation: 'gen-1' })).toBe(true);
    expect(exampleReport.findings[0].reason).toBe('possible_archive_misclassification');
    expect(exampleScope.fixture).toBe('observatory-example-fixture.json');
    expect(exampleFixture.complete).toBe(true);
    expect(examplePlan.beforeRef).toBe(exampleReport.reportId);
    expect(examplePlan.beforeDigest).toBe(digest(exampleReport));
    expect(examplePlan.scopeRef).toBe(exampleReport.checks[0].scopeRef);
  });
});

describe('QC round 4 · loading receipt binding fields in JSON Schemas', () => {
  it('projection nativeReceipts require host, instance and version binding fields', () => {
    const projectionSchema = loadSchema('pd.observatory.projection.v1.json');
    const base = {
      schema: 'pd.observatory.projection.v1',
      host: 'openclaw',
      from: '2027-01-01T00:00:00.000Z',
      until: '2027-01-01T01:00:00.000Z',
      expiresAt: Date.now() + 60000,
      rowsByCheck: {},
      unlinkedGateEvents: 0,
      complete: true,
      independent: true,
      workspaceRef: 'wpref-12345',
      purpose: 'observatory_maintenance_scan',
      generation: 'gen-1',
      nativeReceipts: [
        {
          ref: 'ld-1',
          originRef: 'loaded-version-receipt',
          producer: 'trusted_caller',
          derivedFrom: [],
          trust: 'native',
          scopeRef: 'sc-1',
          observedAt: '2027-01-01T00:30:00.000Z',
          coverageRef: 'c1',
          factCode: 'loaded_version_receipt',
          host: 'openclaw',
          instance: 'inst-a',
          version: 'v2',
        },
      ],
    };
    const validate = ajv.compile(projectionSchema);
    expect(validate(base)).toBe(true);
    for (const field of ['host', 'instance', 'version']) {
      const broken = JSON.parse(JSON.stringify(base));
      delete broken.nativeReceipts[0][field];
      expect(validate(broken)).toBe(false);
    }
  });
});

describe('QC round 4 · loading receipt binding in report evidence schema', () => {
  it('report evidence with loading factCode must carry host/instance/version (business events unaffected)', () => {
    const reportSchema = loadSchema('pd.observatory.report.v1.json');
    const validate = ajv.compile(reportSchema.definitions.evidence);
    const base = {
      ref: 'ld-1',
      originRef: 'loaded-version-receipt',
      producer: 'trusted_caller',
      derivedFrom: [],
      trust: 'native',
      scopeRef: 'sc',
      observedAt: '2027-01-01T00:30:00.000Z',
      coverageRef: 'c1',
      factCode: 'loaded_version_receipt',
      host: 'openclaw',
      instance: 'inst-a',
      version: 'v2',
    };
    expect(validate(base)).toBe(true);
    for (const field of ['host', 'instance', 'version']) {
      const broken = { ...base };
      delete broken[field];
      expect(validate(broken)).toBe(false);
    }
    const business = { ...base, factCode: 'refusal_confirmed' };
    delete business.host;
    delete business.instance;
    delete business.version;
    expect(validate(business)).toBe(true);
  });
});
