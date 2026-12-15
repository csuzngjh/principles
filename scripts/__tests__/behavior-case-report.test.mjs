import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it, expect } from 'vitest';
import { buildBehaviorCase } from '../dev/pd-lab/behavior-case-report.mjs';

const day = n => new Date(Date.UTC(2026, 0, n)).toISOString();
function opportunity(i, overrides = {}) {
  return {
    at: day(i), scope: 'one', task: 'task-' + i, source: 'source-' + i, object: 'file-' + i,
    opportunity: 'op-' + i, session: 'session-' + i, context: 'ctx-' + i,
    action: 'action-' + i, outcome: 'outcome-' + i, evidence: 'complete',
    applicable: true, expectedVisible: true, shouldIntervene: false, confounded: false,
    immediate: false, prompt: true, first: 'compliant', intervention: 'none', result: 'complete',
    pains: [], ...overrides,
  };
}
const sample = fileURLToPath(new URL('../dev/pd-lab/examples/behavior-case.synthetic.json', import.meta.url));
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
  expect(buildBehaviorCase(input).missed.unknown).toBe(1);
  input.rows.push(opportunity(6, { task: 'task-3', intervention: 'block', receipt: 'bad', application: 'denied' }));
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
  expect(buildBehaviorCase(input).review).toBe('FAIL');
});
