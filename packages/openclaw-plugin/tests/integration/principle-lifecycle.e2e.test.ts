/**
 * Historical reducer training-store integration. The supported developer
 * replay runner still loads this reducer; check its persisted contract through
 * the canonical ledger rather than the retired plugin training-state adapter.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EvolutionReducerImpl } from '../../src/core/evolution-reducer.js';
import { loadLedger } from '../../src/core/principle-tree-ledger.js';
import { PathResolver } from '../../src/core/path-resolver.js';
import { safeRmDir } from '../test-utils.js';

describe('Principle Lifecycle E2E', () => {
  let tempDir: string;
  let workspaceDir: string;
  let stateDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-lifecycle-test-'));
    workspaceDir = tempDir;
    stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    // Create required directories
    const resolver = new PathResolver({ workspaceDir });
    const memoryDir = path.dirname(resolver.resolve('EVOLUTION_STREAM'));
    if (!fs.existsSync(memoryDir)) {
      fs.mkdirSync(memoryDir, { recursive: true });
    }
  });

  afterEach(() => {
    safeRmDir(tempDir);
  });

  describe('Training Store Integration (#204)', () => {
    it('should set needs_training for auto-evaluable principles', () => {
      // Arrange: Create EvolutionReducer with stateDir
      const reducer = new EvolutionReducerImpl({ workspaceDir, stateDir });

      // Act: Create a principle from diagnosis with complete detectorMetadata
      const principleId = reducer.createPrincipleFromDiagnosis({
        painId: 'pain-001',
        painType: 'tool_failure',
        triggerPattern: 'file not found',
        action: 'check file existence before access',
        source: 'test',
        evaluability: 'weak_heuristic',
        detectorMetadata: {
          applicabilityTags: ['file-operations'],
          positiveSignals: ['file-exists-check'],
          negativeSignals: ['file-not-found-error'],
          toolSequenceHints: [['fs.existsSync', 'fs.readFile']],
          confidence: 'medium',
        },
      });

      // Assert: Principle should exist in training store with needs_training status
      expect(principleId).not.toBeNull();

      const store = loadLedger(stateDir).trainingStore;
      expect(store[principleId!]).toBeDefined();
      expect(store[principleId!].evaluability).toBe('weak_heuristic');
      expect(store[principleId!].internalizationStatus).toBe('needs_training');
    });

    it('should set prompt_only for manual_only principles', () => {
      // Arrange: Create EvolutionReducer with stateDir
      const reducer = new EvolutionReducerImpl({ workspaceDir, stateDir });

      // Act: Create a manual_only principle
      const principleId = reducer.createPrincipleFromDiagnosis({
        painId: 'pain-manual',
        painType: 'user_frustration',
        triggerPattern: 'user is confused',
        action: 'ask clarifying question',
        source: 'test',
        evaluability: 'manual_only', // Cannot be auto-evaluated
      });

      // Assert: Principle should have prompt_only status
      expect(principleId).not.toBeNull();

      const store = loadLedger(stateDir).trainingStore;
      expect(store[principleId!]).toBeDefined();
      expect(store[principleId!].evaluability).toBe('manual_only');
      expect(store[principleId!].internalizationStatus).toBe('prompt_only');
    });

  });

  describe('State Consistency', () => {
    it('should maintain consistency across evolution.jsonl, PRINCIPLES.md, and training store', () => {
      // Arrange
      const reducer = new EvolutionReducerImpl({ workspaceDir, stateDir });

      // Act: Create multiple principles with complete detectorMetadata
      const ids = [
        reducer.createPrincipleFromDiagnosis({
          painId: 'pain-a',
          painType: 'tool_failure',
          triggerPattern: 'pattern a',
          action: 'action a',
          source: 'test',
          evaluability: 'deterministic',
          detectorMetadata: {
            applicabilityTags: ['test-a'],
            positiveSignals: ['signal-a'],
            negativeSignals: ['neg-a'],
            toolSequenceHints: [['tool-a']],
            confidence: 'high',
          },
        }),
        reducer.createPrincipleFromDiagnosis({
          painId: 'pain-b',
          painType: 'subagent_error',
          triggerPattern: 'pattern b',
          action: 'action b',
          source: 'test',
          evaluability: 'weak_heuristic',
          detectorMetadata: {
            applicabilityTags: ['test-b'],
            positiveSignals: ['signal-b'],
            negativeSignals: ['neg-b'],
            toolSequenceHints: [['tool-b']],
            confidence: 'medium',
          },
        }),
      ];

      // Assert: All should be in training store with needs_training (auto-evaluable)
      const store = loadLedger(stateDir).trainingStore;
      ids.forEach(id => {
        expect(id).not.toBeNull();
        expect(store[id!]).toBeDefined();
        expect(store[id!].internalizationStatus).toBe('needs_training');
      });

      expect(Object.keys(store)).toHaveLength(2);
    });
  });
});
