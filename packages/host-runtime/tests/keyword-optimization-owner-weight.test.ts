import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CorrectionCueLearner, _resetCorrectionCueCache, _resetCorrectionCueLearnerInstance } from '../src/correction-cue-learner.js';
import { KeywordOptimizationService } from '../src/keyword-optimization-service.js';

let workspaceDir: string | undefined;
afterEach(() => {
  _resetCorrectionCueCache();
  _resetCorrectionCueLearnerInstance();
  KeywordOptimizationService.reset();
  if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('Observer preserves hand-authored Owner keyword weight (§5.4)', () => {
  it('ignores model weight changes to Owner entries to all existing entries but retains explicit user changes and ADD', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-observer-owner-'));
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir);
    const learner = CorrectionCueLearner.get(stateDir);
    learner.add({ term: 'owner cue', weight: 0.9, source: 'user' });
    learner.add({ term: 'learned cue', weight: 0.5, source: 'llm' });
    learner.add({ term: 'seed cue', weight: 0.8, source: 'seed' });
    const original = structuredClone(learner.find('owner cue'));
    const audit: string[] = [];
    const service = new KeywordOptimizationService(stateDir, workspaceDir, { audit: detail => audit.push(detail) });
    const proposal = {
      updated: true,
      updates: {
        ' OWNER CUE ': { action: 'update', weight: 0.1, reasoning: 'observer proposes a lower weight' },
        'learned cue': { action: 'update', weight: 0.7, reasoning: 'learned term update' },
        'seed cue': { action: 'update', weight: 0.6, reasoning: 'existing seed update semantics' },
        'new cue': { action: 'add', weight: 0.5, reasoning: 'new fragment' },
      },
      summary: 'mixed model result',
    } as const;
    const sources = ['please consider the new cue in this answer'];
    const heldout = [
      { excerpt: 'the new cue remains unaddressed', positive: true },
      { excerpt: 'the new cue concerns another response', positive: true },
      { excerpt: 'today is sunny', positive: false },
      { excerpt: 'schedule a meeting tomorrow', positive: false },
    ];
    expect(service.applyResult(proposal)).toEqual({ applied: 0, rejected: 4, failed: 0 });
    expect(service.applyResult(proposal, sources)).toEqual({ applied: 0, rejected: 4, failed: 0 });
    expect(learner.find('new cue')).toBeUndefined();
    expect(service.applyResult(proposal, sources, heldout)).toEqual({ applied: 1, rejected: 3, failed: 0 });
    const afterAdd = fs.readFileSync(path.join(stateDir,'correction_keywords.json'),'utf8');
    expect(service.applyResult(proposal, sources, heldout)).toMatchObject({ applied: 0, failed: 0 });
    expect(fs.readFileSync(path.join(stateDir,'correction_keywords.json'),'utf8')).toBe(afterAdd);
    expect(audit.filter(entry=>entry.startsWith('ADD applied'))).toHaveLength(1);
    expect(learner.find('owner cue')).toEqual(original);
    expect(learner.find('learned cue')?.weight).toBe(0.5);
    expect(learner.find('seed cue')?.weight).toBe(0.8);
    expect(learner.find('new cue')?.source).toBe('llm');
    expect(audit).not.toContainEqual(expect.stringMatching(/^UPDATE term="owner cue"/));

    // Raising is also a model-authored rewrite; the Owner still controls it.
    expect(learner.updateWeight('owner cue', 0.7)).toBe(true);
    const explicit = structuredClone(learner.find('owner cue'));
    for (const weight of [0.9, -42, NaN]) {
      service.applyResult({
        updated: true,
        updates: { 'owner cue': { action: 'update', weight, reasoning: 'untrusted automatic adjustment' } },
        summary: 'automatic adjustment',
      });
      expect(learner.find('owner cue')).toEqual(explicit);
    }
    service.applyResult({
      updated: true,
      updates: { 'owner cue': { action: 'remove', reasoning: 'attempt to remove' }, 'learned cue': { action: 'remove', reasoning: 'ordinary unconfirmed learned cue' } },
      summary: 'remove trial',
    });
    expect(learner.find('owner cue')).toEqual(explicit);
    expect(learner.find('learned cue')?.weight).toBe(0.5);
    _resetCorrectionCueCache();
    _resetCorrectionCueLearnerInstance();
    const reopened = CorrectionCueLearner.get(stateDir);
    expect(reopened.find('owner cue')).toEqual(explicit);
    expect(reopened.find('new cue')).toMatchObject({weight:0.5,source:'llm'});

    // An explicit lexicon edit is still available; no model auto-retirement.
    expect(reopened.find('learned cue')?.weight).toBe(0.5);
    expect(reopened.remove('learned cue')).toBe(true);
    expect(reopened.find('learned cue')).toBeUndefined();
    expect(reopened.find('owner cue')).toEqual(explicit);
  });
});
