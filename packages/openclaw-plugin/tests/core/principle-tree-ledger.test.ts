import { seedTestLedger } from '../../../principles-core/tests/fixtures/sqlite-ledger.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  type LedgerPrinciple,
  type LegacyPrincipleTrainingStore,
  type LedgerRule,
  getPrincipleSubtree,
  loadLedger,
} from '../../src/core/principle-tree-ledger.js';
import type { PrincipleTreeStore } from '@principles/core/runtime';
import { safeRmDir } from '../test-utils.js';

function createLedgerPrinciple(overrides: Partial<LedgerPrinciple> = {}): LedgerPrinciple {
  return {
    id: 'P-001',
    version: 1,
    text: 'Write before delete',
    triggerPattern: 'delete',
    action: 'write replacement content first',
    status: 'active',
    priority: 'P1',
    scope: 'general',
    evaluability: 'deterministic',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: [],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-04-07T00:00:00.000Z',
    updatedAt: '2026-04-07T00:00:00.000Z',
    ...overrides,
  };
}

function createLedgerRule(overrides: Partial<LedgerRule> = {}): LedgerRule {
  return {
    id: 'R-001',
    version: 1,
    name: 'Protect deletes',
    description: 'Require safe file replacement sequence',
    type: 'hook',
    triggerCondition: 'tool=delete',
    enforcement: 'warn',
    action: 'block unsafe delete',
    principleId: 'P-001',
    status: 'proposed',
    coverageRate: 0,
    falsePositiveRate: 0,
    implementationIds: [],
    createdAt: '2026-04-07T00:00:00.000Z',
    updatedAt: '2026-04-07T00:00:00.000Z',
    ...overrides,
  };
}

function createLegacyStore(): LegacyPrincipleTrainingStore {
  return {
    'P-001': {
      principleId: 'P-001',
      evaluability: 'deterministic',
      applicableOpportunityCount: 0,
      observedViolationCount: 0,
      complianceRate: 0,
      violationTrend: 0,
      generatedSampleCount: 0,
      approvedSampleCount: 0,
      includedTrainRunIds: [],
      deployedCheckpointIds: [],
      internalizationStatus: 'needs_training',
    },
  };
}

function createEmptyTree(): PrincipleTreeStore {
  return {
    principles: {},
    rules: {},
    implementations: {},
    metrics: {},
    lastUpdated: '2026-04-07T00:00:00.000Z',
  };
}

describe('principle-tree-ledger', () => {
  let tempDir: string;
  let stateDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tree-ledger-'));
    stateDir = path.join(tempDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    safeRmDir(tempDir);
  });

  it('returns a Principle -> Rule -> Implementation subtree for direct ledger queries', () => {
    seedTestLedger(stateDir, {
      trainingStore: createLegacyStore(),
      tree: {
        ...createEmptyTree(),
        principles: {
          'P-001': createLedgerPrinciple({ ruleIds: ['R-001'] }),
        },
        rules: {
          'R-001': createLedgerRule({ implementationIds: ['IMPL-001', 'IMPL-002'] }),
        },
        implementations: {
          'IMPL-001': {
            id: 'IMPL-001',
            ruleId: 'R-001',
            type: 'prompt',
            path: 'prompts/write-before-delete.md',
            version: 'v1',
            coversCondition: 'delete protection',
            coveragePercentage: 70,
            createdAt: '2026-04-07T00:00:00.000Z',
            updatedAt: '2026-04-07T00:00:00.000Z',
          },
          'IMPL-002': {
            id: 'IMPL-002',
            ruleId: 'R-001',
            type: 'lora',
            path: 'models/write-before-delete',
            version: 'v3',
            coversCondition: 'delete protection',
            coveragePercentage: 30,
            createdAt: '2026-04-07T00:00:01.000Z',
            updatedAt: '2026-04-07T00:00:01.000Z',
          },
        },
      },
    });

    const subtree = getPrincipleSubtree(stateDir, 'P-001');

    expect(subtree?.principle.id).toBe('P-001');
    expect(subtree?.rules).toHaveLength(1);
    expect(subtree?.rules[0]?.rule.id).toBe('R-001');
    expect(subtree?.rules[0]?.implementations.map((entry) => entry.id)).toEqual(['IMPL-001', 'IMPL-002']);
    expect(subtree?.rules[0]?.implementations.map((entry) => entry.type)).toEqual(['prompt', 'lora']);
  });

  it('does not auto-backfill first-class rule entities from suggestedRules fields', () => {
    const principleWithSuggestedRules = createLedgerPrinciple({
      id: 'P-002',
      ruleIds: [],
      suggestedRules: ['warn before delete'],
    });

    seedTestLedger(stateDir, {
      trainingStore: {
        ...createLegacyStore(),
        'P-002': { ...createLegacyStore()['P-001']!, principleId: 'P-002', evaluability: 'manual_only', internalizationStatus: 'prompt_only' },
      },
      tree: {
        ...createEmptyTree(),
        principles: {
          'P-002': principleWithSuggestedRules,
        },
      },
    });

    const loaded = loadLedger(stateDir);

    expect(loaded.tree.principles['P-002']?.suggestedRules).toEqual(['warn before delete']);
    expect(loaded.tree.principles['P-002']?.ruleIds).toEqual([]);
    expect(loaded.tree.rules).toEqual({});
  });
});
