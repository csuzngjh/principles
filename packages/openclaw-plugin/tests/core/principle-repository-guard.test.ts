/**
 * Principle-repository guard (Round 3 follow-up, PRI-547).
 *
 * Distinguishes the three PRINCIPLES surfaces and locks each one down:
 *
 *   A. T-01..T-10 built-in core axioms  -> @principles/core runtime registry
 *   B. root core template PRINCIPLES.md -> neutral workspace template
 *   C. templates/workspace/.principles/PRINCIPLES.md -> principle repo scaffold
 *
 * This test prevents the author's historical P-10 from being shipped to new
 * users AND prevents "template cleanup" from breaking the runtime principle
 * system (registry, init chain, persistence, prompt injection source).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { CORE_PRINCIPLES, CORE_PRINCIPLE_IDS } from '@principles/core/runtime';
import { loadLedger, saveLedger, updatePrinciple } from '../../src/core/principle-tree-ledger.js';
import { ensureCorePrinciples } from '../../src/core/init.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

describe('AC-01/02: registry core axioms stay canonical (A)', () => {
  it('registry has exactly 10 built-in principles (pre-release reset model)', () => {
    expect(CORE_PRINCIPLES).toHaveLength(10);
    expect(CORE_PRINCIPLE_IDS).toHaveLength(10);
  });

  it('ids are exactly T-01 through T-10', () => {
    expect(CORE_PRINCIPLE_IDS.slice().sort()).toEqual([
      'T-01', 'T-02', 'T-03', 'T-04', 'T-05',
      'T-06', 'T-07', 'T-08', 'T-09', 'T-10',
    ]);
  });

  it('canonical source stays in runtime registry, not markdown', () => {
    const registryFile = path.join(
      PACKAGE_ROOT, '..', 'principles-core', 'src', 'runtime',
      'core-principles', 'core-principle-registry.ts',
    );
    expect(fs.existsSync(registryFile)).toBe(true);
  });
});

describe('AC-03: ensureCorePrinciples initializes all 10 from empty state', () => {
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  it('bootstraps exactly the registry set into the ledger without top-level training writes', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ac03-'));
    try {
      expect(ensureCorePrinciples(stateDir, logger)).toBe(true);
      const ledger = loadLedger(stateDir);
      expect(ledger.trainingStore).toEqual({});
      expect(Object.keys(ledger.tree.principles).sort()).toEqual(CORE_PRINCIPLE_IDS.slice().sort());
      for (const spec of CORE_PRINCIPLES) {
        expect(ledger.tree.principles[spec.id]).toMatchObject({
          version: 1, coreAxiomId: spec.id, text: spec.statement, status: 'active',
        });
      }

      updatePrinciple(stateDir, 'T-01', { text: 'Workspace-specific core principle wording' });
      const storePath = path.join(stateDir, 'principle_training_state.json');
      const persisted = fs.readFileSync(storePath, 'utf8');
      expect(ensureCorePrinciples(stateDir, logger)).toBe(false);
      expect(fs.readFileSync(storePath, 'utf8')).toBe(persisted);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('leaves existing legacy-only training records byte-for-byte unchanged', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ac03-legacy-'));
    try {
      saveLedger(stateDir, {
        trainingStore: {
          'P-001': {
            principleId: 'P-001', evaluability: 'manual_only', internalizationStatus: 'prompt_only',
            applicableOpportunityCount: 0, observedViolationCount: 0, complianceRate: 0,
            violationTrend: 0, generatedSampleCount: 0, approvedSampleCount: 0,
            includedTrainRunIds: [], deployedCheckpointIds: [],
          },
        },
        tree: loadLedger(stateDir).tree,
      });
      const storePath = path.join(stateDir, 'principle_training_state.json');
      const persisted = fs.readFileSync(storePath, 'utf8');
      expect(ensureCorePrinciples(stateDir, logger)).toBe(false);
      expect(fs.readFileSync(storePath, 'utf8')).toBe(persisted);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('fails closed without overwriting an unreadable ledger', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ac03-corrupt-'));
    try {
      const storePath = path.join(stateDir, 'principle_training_state.json');
      const corrupt = '{"_tree":';
      fs.writeFileSync(storePath, corrupt);
      expect(ensureCorePrinciples(stateDir, logger)).toBe(false);
      expect(fs.readFileSync(storePath, 'utf8')).toBe(corrupt);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('AC-04/05: principle templates (B/C)', () => {
  it('C: .principles/PRINCIPLES.md workspace scaffold ships', () => {
    const scaffold = path.join(
      PACKAGE_ROOT, 'templates', 'workspace', '.principles', 'PRINCIPLES.md',
    );
    expect(fs.existsSync(scaffold)).toBe(true);
  });

  it('B: root core PRINCIPLES.md is neutral, no author P-10, no T-list reprint', () => {
    for (const lang of ['en', 'zh']) {
      const f = path.join(PACKAGE_ROOT, 'templates', 'langs', lang, 'core', 'PRINCIPLES.md');
      const content = fs.readFileSync(f, 'utf8');
      expect(content.toLowerCase()).not.toContain('流程即权限');
      expect(content.toLowerCase()).not.toContain('process as authority');
      expect(content).not.toContain('2026-03-13');
      // T-list reprint would create a second source of truth; bare mention ok.
      const tNames = [
        'survey before acting',
        'intent & constraints first',
        'evidence over assumption',
        'reversible & safe by default',
        'safety rails',
        'minimal sufficient change',
        'minimal change',
        'pain as signal',
        'divide and conquer',
        'memory externalization',
        'close the loop',
      ];
      for (const name of tNames) {
        expect(content.toLowerCase()).not.toContain(name);
      }
    }
  });
});

describe('AC-06: runtime prompt injection does not depend on core PRINCIPLES.md', () => {
  it('prompt.ts consumes the shared Runtime activation prompt, not the legacy reducer or markdown template', () => {
    const promptSrc = fs.readFileSync(path.join(PACKAGE_ROOT, 'src', 'hooks', 'prompt.ts'), 'utf8');
    // PRI-1137: Runtime activations remain the single injection authority, and
    // the reader now lives in the shared host runtime; the plugin must consume
    // the shared result rather than re-reading activations locally.
    expect(promptSrc).toContain('sharedActivePrinciplePrompt');
    expect(promptSrc).not.toContain('readActivatedPrinciples');
    expect(promptSrc).not.toContain('trimToBudget');
    // The legacy evolution reducer is no longer an injection source.
    expect(promptSrc).not.toContain('getActivePrinciples');
    // Must not read the shipped core template as runtime source of truth.
    expect(promptSrc).not.toContain("'PRINCIPLES.md'");
    expect(promptSrc).not.toContain('"PRINCIPLES.md"');
    expect(promptSrc).not.toContain('templates/langs');
  });
});
