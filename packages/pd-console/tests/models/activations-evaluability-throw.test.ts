/**
 * Spec rule-policy-continue-observing-enforcement, task 5.1: a genuine throw from the evaluation maps to
 * `{ evaluable: 'unknown' }`, never to "evaluable". The model has no injection seam, so the dependency is
 * stubbed at the module boundary (everything else in @principles/host-runtime stays real).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('@principles/host-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/host-runtime')>();
  return {
    ...actual,
    evaluateRuleActivation: () => { throw new Error('simulated evaluation failure'); },
  };
});

import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { seedApprovedRulePolicyShadow } from '../helpers/evaluability-seed.js';

let workspaceDir = '';
beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-evaluability-throw-'));
});
afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('ActivationsConsoleModel evaluability when evaluation throws', () => {
  it('maps the throw to unknown and still lists the activation', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-throw', 'pi-art-throw');
    const model = new ActivationsConsoleModel(workspaceDir);
    try {
      const response = await model.getActivations();
      const record = response.activations.find(a => a.activationId === 'act-throw');
      expect(record?.evaluability).toEqual({ evaluable: 'unknown' });
    } finally {
      model.dispose();
    }
  });
});
