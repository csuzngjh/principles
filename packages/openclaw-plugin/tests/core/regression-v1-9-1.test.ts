/**
 * Regression tests for bug fixes in v1.9.1
 *
 * Validates fixes for:
 * - #212: evaluability defaults to weak_heuristic, principles are evaluable
 * - #213: fire-and-forget Promise has .catch()
 * - #214: sleep_reflection timeout expires nocturnal workflow
 * - #207/#210: stateDir properly passed through WorkspaceContext
 * (#208/#209 isExpectedSubagentError coverage removed in PRI-737 with the
 * retired subagent workflow chain)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { EvolutionReducerImpl } from '../../src/core/evolution-reducer.js';
import { loadLedger } from '../../src/core/principle-tree-ledger.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { safeRmDir } from '../test-utils.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-regression-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    safeRmDir(dir);
  }
});

// ── #212: evaluability defaults to weak_heuristic ──

describe('#212: principle evaluability and internalization status', () => {
  it('new principle without explicit evaluability defaults to weak_heuristic', () => {
    const workspace = makeTempDir();
    const reducer = new EvolutionReducerImpl({ workspaceDir: workspace, stateDir: workspace });

    const id = reducer.createPrincipleFromDiagnosis({
      painId: 'regression-212-1',
      painType: 'tool_failure',
      triggerPattern: 'api call times out after 30s',
      action: 'implement retry with exponential backoff',
      source: 'test',
    });

    expect(id).not.toBeNull();
    const principle = reducer.getPrincipleById(id!);
    expect(principle).not.toBeNull();
    expect(principle!.evaluability).toBe('weak_heuristic');
  });

  it('new principle with weak_heuristic evaluability gets needs_training status', () => {
    const workspace = makeTempDir();
    const reducer = new EvolutionReducerImpl({ workspaceDir: workspace, stateDir: workspace });

    const id = reducer.createPrincipleFromDiagnosis({
      painId: 'regression-212-2',
      painType: 'tool_failure',
      triggerPattern: 'database connection pool exhausted',
      action: 'queue requests and retry with timeout',
      source: 'test',
    });

    expect(id).not.toBeNull();
    const trainingState = loadLedger(workspace).trainingStore[id!]!;
    expect(trainingState.internalizationStatus).toBe('needs_training');
    expect(trainingState.evaluability).toBe('weak_heuristic');
  });

  it('new principle with manual_only evaluability gets prompt_only status', () => {
    const workspace = makeTempDir();
    const reducer = new EvolutionReducerImpl({ workspaceDir: workspace, stateDir: workspace });

    const id = reducer.createPrincipleFromDiagnosis({
      painId: 'regression-212-3',
      painType: 'user_frustration',
      triggerPattern: 'ambiguous user intent',
      action: 'ask clarifying questions before acting',
      source: 'test',
      evaluability: 'manual_only',
    });

    expect(id).not.toBeNull();
    const trainingState = loadLedger(workspace).trainingStore[id!]!;
    expect(trainingState.internalizationStatus).toBe('prompt_only');
    expect(trainingState.evaluability).toBe('manual_only');
  });

});

// ── #207/#210: stateDir via WorkspaceContext ──

describe('#207/#210: WorkspaceContext provides stateDir to evolutionReducer', () => {
  it('evolutionReducer from WorkspaceContext has stateDir', () => {
    const workspace = makeTempDir();
    const wctx = WorkspaceContext.fromHookContext({ workspaceDir: workspace });

    // The reducer should have stateDir set via WorkspaceContext
    // We can verify by creating a principle and checking training store
    const reducer = wctx.evolutionReducer;
    const id = reducer.createPrincipleFromDiagnosis({
      painId: 'regression-207-1',
      painType: 'tool_failure',
      triggerPattern: 'null pointer on empty list',
      action: 'check for empty list before iteration',
      source: 'test',
    });

    expect(id).not.toBeNull();
    // If stateDir was properly passed, training store should have been written
    expect(loadLedger(wctx.stateDir).trainingStore[id!]?.principleId).toBe(id);
  });
});
