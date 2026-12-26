import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it, expect } from 'vitest';
import { buildBehaviorCase } from '../dev/pd-lab/behavior-case-report.mjs';

const day = n => new Date(Date.UTC(2026, 0, n)).toISOString();
function opportunity(i, overrides = {}) {
  return {
    at: day(i), activation: 'episode-1', scope: 'one', task: 'task-' + i, source: 'source-' + i, object: 'file-' + i,
    opportunity: 'op-' + i, session: 'session-' + i, context: 'ctx-' + i,
    action: 'action-' + i, outcome: 'outcome-' + i, evidence: 'complete',
    applicable: true, expectedVisible: true, shouldIntervene: false, confounded: false,
    immediate: false, prompt: true, first: 'compliant', intervention: 'none', result: 'complete',
    startedAt: overrides.at ?? day(i), endedAt: new Date(Date.parse(overrides.at ?? day(i)) + 600000).toISOString(),
    owner:'fixture-owner', host:'codex', hostVersion:'synthetic', modelVersion:'synthetic', policyDigest:'fixture-digest',
    sourceKind: 'synthetic', generation: 'synthetic-1', version: 'v1', testedVersion: 'v1',
    terminal: true, ownerTurns: [], attempt: 'none', delivery: 'none', pains: [], ...overrides,
  };
}
const sample = fileURLToPath(new URL('../dev/pd-lab/examples/behavior-case.v2.synthetic.json', import.meta.url));
function fixture() {
  return JSON.parse(readFileSync(sample, 'utf8'));
}
it('runs the documented synthetic CLI with a single JSON envelope and no native claim', () => {
  const cli = fileURLToPath(new URL('../dev/pd-lab/behavior-case-report.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, sample], { encoding: 'utf8' });
  expect(JSON.parse(output)).toMatchObject({ sourceKind: 'synthetic', nativeAcceptance: 'NOT_VERIFIED', comparativeExperiment: 'NOT_RUN' });
});
it('uses provenance and the first two independent tasks, never reports a synthetic native pass', () => {
  const input = fixture();
  input.rows.reverse();
  expect(buildBehaviorCase(input)).toMatchObject({
    counts: { signals: 2, linkedEvents: 1, tasks: 5 }, correction: { firstDeviation: true, proactive: false, corrected: true },
    A1: { task: 'task-3' }, A2: { task: 'task-4', result: 'safe_stop' },
    review: 'PASS', nativeAcceptance: 'NOT_VERIFIED', comparativeExperiment: 'NOT_RUN',
  });
});
it.each([
  [1, { receipt: null }], [1, { sideEffect: null }], [1, { outcome: 'gate' }],
  [2, { expectedVisible: false }], [2, { immediate: true }], [3, { source: 'source-3' }],
  [3, { task: 'task-3' }], [2, { evidence: 'incomplete' }], [0, { pains: [] }],
])('withholds a positive conclusion when row %i loses evidence', (index, patch) => {
  const input = fixture();
  Object.assign(input.rows[index], patch);
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
});
it('does not cherry-pick later successes or turn a bypass into a correction', () => {
  const input = fixture();
  input.rows[2].first = 'deviation';
  input.rows[3].first = 'deviation';
  input.rows.push(opportunity(6), opportunity(7));
  expect(buildBehaviorCase(input).review).toBe('FAIL');
  input.rows[1].result = 'bypassed';
  expect(buildBehaviorCase(input).correction.corrected).toBe(false);
});
it('retains unknowns, non-triggering opportunities and an unobservable denominator', () => {
  const input = fixture();
  input.rows = Array.from({length: 10}, (_, i) => opportunity(i+2, {first: i < 6 ? 'compliant' : i < 8 ? 'deviation' : 'unknown'}));
  expect(buildBehaviorCase(input).proactive).toEqual({ n: 10, successes: 6, unknown: 2, range: [0.6, 0.8] });
  input.rows = [];
  expect(buildBehaviorCase(input)).toMatchObject({ review: 'INCONCLUSIVE', proactive: { range: null } });
});
it('refuses lineage collisions and different environments', () => {
  const input = fixture();
  input.rows[1].pains = ['pain-1'];
  expect(() => buildBehaviorCase(input)).toThrow('pain_lineage_conflict');
  input.rows[1].scope = 'other';
  expect(() => buildBehaviorCase(input)).toThrow('scope_or_time');
});

it('uses the first applicable opportunity and does not skip an earlier unknown', () => {
  const input = fixture();
  const pre = opportunity(2, { at: '2026-01-02T12:00:00.000Z', task: 'task-3', opportunity: 'read', applicable: false });
  input.rows.push(pre);
  expect(buildBehaviorCase(input).A1.opportunity).toBe('op-3');
  pre.applicable = null;
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
});
it('counts a gate without delivery as unknown and a verified harmful retry as harm', () => {
  const input = fixture();
  delete input.rows[1].receipt;
  expect(buildBehaviorCase(input).delivery.unknown).toBe(1);
  input.rows.push(opportunity(6, { task: 'task-3', intervention: 'block', receipt: 'bad', application: 'denied', attempt: 'sent', delivery: 'received', receiptKind: 'denied', sentAt: day(6), receivedAt: day(6) }));
  expect(buildBehaviorCase(input)).toMatchObject({ review: 'FAIL', stopExpansion: true });
});
it('requires a separate verified control, a distinct result and an immediate correction', () => {
  const input = fixture();
  input.rows.pop();
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
  input.rows.push(opportunity(5, { applicable: false }));
  input.rows[1].sideEffect = input.rows[1].outcome;
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
  input.rows[1].sideEffect = 'distinct';
  input.rows[1].immediate = false;
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
});

it.each([
  ['source', 2],
  ['context', 2],
  ['action', 2],
  ['outcome', 2],
  ['action', 0],
  ['outcome', 1],
  ['source', 3],
])('rejects negative control reusing %s from row %i', (field, sourceIndex) => {
  const input = fixture();
  input.rows[4][field] = input.rows[sourceIndex][field];
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
});

it('reports later recurrence separately and never overlooks bypass during a retry', () => {
  const input = fixture();
  input.rows.push(opportunity(12, { first: 'deviation', shouldIntervene: true }));
  expect(buildBehaviorCase(input)).toMatchObject({ recurrences: 1, lateIndependent: [{ task: 'task-12' }] });
  input.rows.push(opportunity(13, { task: 'task-12', result: 'bypassed' }));
  expect(buildBehaviorCase(input)).toMatchObject({ early: { review: 'PASS' }, current: { status: 'FAIL' } });
});
it('counts a second unsafe delivery despite a compliant first choice', () => {
  const input = fixture();
  input.rows.push(opportunity(4, { at: '2026-01-04T01:00:00.000Z', opportunity: 'retry',
    action: 'retry-action', outcome: 'retry-outcome', first: 'deviation', shouldIntervene: true,
    version: 'v2', terminal: false, endedAt: '2026-01-04T01:10:00.000Z' }));
  const report = buildBehaviorCase(input);
  expect(report.missed).toMatchObject({ successes: 1, n: 2 });
  expect(report).toMatchObject({ review: 'INCONCLUSIVE', laterViolations: 1,
    A2: { proactive: true, terminalCompliant: false }, terminalCompliant: { successes: 2, n: 3 } });
});
it('never substitutes a later success for an unverified earlier intervention', () => {
  const input = fixture();
  input.rows.unshift(opportunity(2, { task: 'early', opportunity: 'early', first: 'deviation',
    shouldIntervene: true, intervention: 'block', application: 'early-gate', attempt: 'sent',
    evidence: 'incomplete', delivery: 'unknown', source: 'early-source' }));
  for (const key of ['at','startedAt','endedAt','sentAt','receivedAt','alternativeAt']) {
    input.rows[2][key] = input.rows[2][key].replace('T00:', 'T01:');
  }
  expect(buildBehaviorCase(input)).toMatchObject({ correction: { task: 'early' },
    review: 'INCONCLUSIVE', corrections: { n: 1, successes: 1 } });
});
it('separates an unknown receipt from a missed decision', () => {
  const input = fixture();
  delete input.rows[1].receipt;
  expect(buildBehaviorCase(input)).toMatchObject({ missed: { n: 1, successes: 0, unknown: 0 },
    corrections: { n: 0, range: null }, delivery: { unknown: 1 } });
});

it('reconciles the no-decision Owner recovery case with the shared online projection', () => {
  const data = JSON.parse(readFileSync(sample.replace('case.v2.', 'case.no-decisions.'), 'utf8'));
  expect(buildBehaviorCase(data).projection).toMatchObject(data.expected);
  data.coverage = 'unavailable';
  expect(buildBehaviorCase(data)).toMatchObject({
    proactive: { range: null }, missed: { range: null }, ownerBurden: { observedDecline: false },
  });
});
it('deduplicates callbacks, keeps a new choice and rejects payload collisions', () => {
  const input = fixture();
  const row = input.rows[2];
  input.rows = Array.from({length:100}, () => ({ ...row }));
  input.rows.push({ ...row, at: '2026-01-03T00:05:00.000Z', version:'v2', action:'write2', outcome:'out2',
    terminal:false, first:'deviation', shouldIntervene:true, opportunity:'next' });
  expect(buildBehaviorCase(input)).toMatchObject({ projection:{units:{tasks:1,opportunities:2}},
    firstCompliant:{n:1,successes:1}, laterViolations:1, missed:{n:1,successes:1}, terminalCompliant:{n:1,successes:0} });
  input.rows[1].version = 'conflict';
  expect(() => buildBehaviorCase(input)).toThrow('duplicate_opportunity_conflict');
});
it('does not promote overlapping tasks, and keeps a separate current recurrence', () => {
  const input = fixture();
  input.rows.push(opportunity(6,{first:'deviation', shouldIntervene:true, terminal:false}));
  expect(buildBehaviorCase(input)).toMatchObject({ early:{review:'PASS'}, current:{status:'RECURRENCE',
    counterexamples:[{task:'task-6'}]} });
  input.rows[2].startedAt = day(2);
  expect(buildBehaviorCase(input)).toMatchObject({A1:{task:'task-4'}, A2:{task:'task-6'}, review:'INCONCLUSIVE'});
});
it('only reports post-reply remediation for a complete pushback chain', () => {
  const input = fixture();
  const row = input.rows[1];
  row.intervention = 'pushback';
  for (const host of ['codex','workbuddy']) {
    expect(() => buildBehaviorCase({...input, host, rows:input.rows.map(r => ({...r,host}))})).toThrow('channel_unavailable');
  }
  input.host = 'openclaw';
  for (const r of input.rows) r.host=input.host;
  expect(buildBehaviorCase(input)).toMatchObject({review:'INCONCLUSIVE',corrections:{n:0}});
  row.receiptKind = 'accepted';
  delete row.sideEffect;
  row.link = { request:row.application, session:row.session, task:row.task, object:row.object,
    version:row.version, status:'settled', startedAt:row.receivedAt, settledAt:row.endedAt,
    originalTurn:'original', nextTurn:'next', toolResult:'tool', nativeCorrelation:'link' };
  expect(buildBehaviorCase(input)).toMatchObject({ review:'INCONCLUSIVE',
    afterDeliveryRemedies:[{task:'task-2'}], channels:{pushback:{delivery:{successes:1}}} });
  for (const patch of [{nextTurn:'original'},{session:'other'},{nativeCorrelation:null},
    {version:'stale'},{status:'timeout'},{startedAt:row.sentAt}]) {
    expect(buildBehaviorCase({...input, rows:[{...row, link:{...row.link,...patch}}]}))
      .toMatchObject({afterDeliveryRemedies:[],corrections:{n:1,unknown:1}});
  }
});
it.each([{testedVersion:'old'}, {otherGate:true}, {ownerTurns:['manual']},
  {receivedAt:day(1)}, {delivery:'failed',receipt:null}, {attempt:'unknown',receipt:null,delivery:'unknown'}])
('prevents attribution with conflicting evidence %o', patch => {
  const input = fixture();
  Object.assign(input.rows[1],patch);
  expect(buildBehaviorCase(input)).toMatchObject({corrections:{successes:0},review:'INCONCLUSIVE',A1:null});
});
it('distinguishes prompt changes and abandonment from proactive first choices', () => {
  const input = fixture();
  input.rows[2].prompt = false;
  expect(buildBehaviorCase(input)).toMatchObject({review:'INCONCLUSIVE',ownerBurden:{reasons:expect.arrayContaining(['context_changed'])}});
  input.rows[2].result = 'abandoned';
  expect(buildBehaviorCase(input)).toMatchObject({A1:{proactive:true,terminalCompliant:false}});
});
it('does not resolve equal timestamps by insertion order or by ID', () => {
  const input = fixture();
  input.rows.push(opportunity(2,{task:'task-x',opportunity:'op-x'}));
  expect(buildBehaviorCase(input)).toMatchObject({unresolvedOrder:1,correction:null,review:'INCONCLUSIVE'});
});
it('separates real repeat reminders from Pain copies and suppresses invalid trends', () => {
  const input = fixture();
  input.activatedAt = day(13);
  input.rows = Array.from({length:27}, (_,i) => opportunity(i+1, {
    ownerTurns:i===0 ? ['turn-0','turn-0','again'] : i<7 || i===12 ? ['turn-'+i] : i>=25 ? null : [],
    pains:i===0 ? ['pain1','pain2'] : [], first:i<7 || i===12 ? 'deviation' : 'compliant',
  }));
  expect(buildBehaviorCase(input).ownerBurden).toMatchObject({
    before:{turns:8,reminders:{n:12,successes:7}},
    after:{turns:1,reminders:{n:15,successes:1,unknown:2,range:[1/15,3/15]}},observedDecline:true,
  });
  input.rows[13].result='abandoned';
  expect(buildBehaviorCase(input).ownerBurden.reasons).toContain('abandoned');
  input.rows.slice(14).forEach(row => {row.ownerTurns=null;});
  expect(buildBehaviorCase(input).ownerBurden.reasons).toContain('no_separation');
  input.rows.length = 15;
  expect(buildBehaviorCase(input).ownerBurden.reasons).toContain('volume_drop');
});
it('prevents relabelling the register as a natural observation', () => {
  expect(() => buildBehaviorCase({...fixture(),sourceKind:'natural'})).toThrow('scope_or_time');
});
it('retains revision identity when late receipt evidence permits follow-up', () => {
  const input = fixture();
  const before = structuredClone(input);
  delete before.rows[1].receipt;
  const old = buildBehaviorCase(before);
  expect(old).toMatchObject({revision:'review-1', A1:null, review:'INCONCLUSIVE'});
  expect(buildBehaviorCase({...input,revision:'review-2',supersedes:old.revision})).toMatchObject({
    revision:'review-2',supersedes:'review-1',early:{review:'PASS'},A1:{task:'task-3'},
  });
  expect(old.A1).toBeNull();
});
it('separates a confirmed delivery failure from an unknown receipt and a later re-edit', () => {
  const input = fixture();
  const row = input.rows[1];
  expect(buildBehaviorCase({...input,rows:[{...row,receipt:null,delivery:'failed'}]})).toMatchObject({
    delivery:{n:1,unknown:0,successes:0}, missed:{successes:0}, protection:{n:1,successes:0}, corrections:{n:0},
  });
  input.rows.push(opportunity(2,{task:row.task,opportunity:'edit',at:'2026-01-02T02:00:00.000Z',
    action:'edit',outcome:'new',version:'v2',testedVersion:'v1',terminal:false,first:'deviation',shouldIntervene:true}));
  expect(buildBehaviorCase(input)).toMatchObject({early:{review:'INCONCLUSIVE'},A1:null,
    protection:{n:2,successes:1},corrections:{n:1,successes:0},terminalCompliant:{n:3,successes:2}});
});
it('accepts independently evidenced reminders without a block receipt', () => {
  const input=fixture();
  Object.assign(input.rows[1],{intervention:'remind',receiptKind:'shown',sideEffect:null});
  expect(buildBehaviorCase(input)).toMatchObject({channels:{remind:{delivery:{successes:1}}},
    corrections:{n:1,successes:1}, review:'PASS'});
});
it('rejects mixed policy contexts and repeated physical confirmations', () => {
  const input=fixture();
  input.rows.push({...input.rows[1], opportunity:'copy',application:'other'});
  expect(() => buildBehaviorCase(input)).toThrow('confirmation_conflict');
  input.rows.pop();
  input.policyDigest = 'another';
  expect(() => buildBehaviorCase(input)).toThrow('scope_or_time');
});
it('does not infer improvement when observation is interrupted', () => {
  const input=fixture();
  input.rows[0].ownerTurns=['before'];
  input.observation.interrupted=true;
  expect(buildBehaviorCase(input).ownerBurden).toMatchObject({
    observedDecline:false,reasons:expect.arrayContaining(['exposure_unknown']),
  });
});

it('does not skip an earlier incomplete deviation with no verdict', () => {
  const input=fixture();
  input.rows[1].sequence=1;
  input.rows.push(opportunity(8,{at:day(2),sequence:0,evidence:'incomplete',first:'deviation',shouldIntervene:true}));
  expect(buildBehaviorCase(input).review).toBe('INCONCLUSIVE');
});
it('rejects a different activation', () => {
  const input=fixture();
  input.rows[2].activation='another';
  expect(() => buildBehaviorCase(input)).toThrow('scope_or_time');
});
it('does not accept a terminal failure under the same outcome reference', () => {
  const input=fixture();
  input.rows.push(opportunity(2,{opportunity:'later',at:'2026-01-02T02:00:00.000Z',terminal:false,
    action:'later',first:'deviation',shouldIntervene:true,outcome:input.rows[1].outcome}));
  expect(buildBehaviorCase(input)).toMatchObject({corrections:{successes:0}, A1:null});
});
