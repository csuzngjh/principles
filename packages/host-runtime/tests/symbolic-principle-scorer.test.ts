import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { ActivatedPrinciple } from '@principles/core/runtime';
import {
  DEFAULT_SYMBOLIC_SCORER_FORMULA,
  loadSymbolicScorerFormula,
  readPrincipleAuditStatsFromTrajectory,
  readSessionSpiralRiskFromTrajectory,
  scorePrinciplesSymbolically,
} from '../src/symbolic-principle-scorer.js';
import { resolveSessionSelectionFromConfig } from '../src/session-selection-config.js';

function makeCandidate(id: string, text: string, keywords: string[]): ActivatedPrinciple {
  return {
    activationId: `act-${id}`,
    principleId: id,
    artifactId: `art-${id}`,
    text,
    triggerPattern: `kw:${keywords.join(",")}`,
  };
}

describe('symbolic-principle-scorer (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 3)', () => {
  it('boosts high-adoption principles and penalizes high-ignore principles using audit verdicts', () => {
    const cHighAdoption = makeCandidate(
      'P-HIGH',
      'Always run vitest before pushing migration changes.',
      ['vitest', 'migration', 'push'],
    );
    const cHighIgnore = makeCandidate(
      'P-IGNORE',
      'Always run vitest before pushing migration changes.',
      ['vitest', 'migration', 'push'],
    );

    const auditStats = new Map([
      ['P-HIGH', { followed: 9, violated: 1, notApplicable: 0 }],
      ['P-IGNORE', { followed: 1, violated: 2, notApplicable: 17 }],
    ]);

    const result = scorePrinciplesSymbolically({
      currentInstruction: 'Please run vitest on the migration changes before push',
      candidates: [cHighAdoption, cHighIgnore],
      auditStatsByPrincipleId: auditStats,
    });

    const highScore = result.scores.get('act-P-HIGH') ?? 0;
    const ignoreScore = result.scores.get('act-P-IGNORE') ?? 0;
    expect(result.usedAuditStatsCount).toBe(2);
    expect(highScore).toBeGreaterThan(ignoreScore);
  });

  it('ranks all lexical matches before applying the dynamic cap, including threshold zero', () => {
    const candidates = ['A', 'B'].map(id => makeCandidate(id, 'Verify migration before push.', ['migration']));
    const auditStatsByPrincipleId = new Map([['A', { followed: 0, violated: 0, notApplicable: 20 }],
      ['B', { followed: 10, violated: 0, notApplicable: 0 }]]);
    for (const relevanceThreshold of [0, 0.14]) {
      const { scores } = scorePrinciplesSymbolically({ currentInstruction: 'migration', candidates, auditStatsByPrincipleId },
        { maxDynamicItems: 1, relevanceThreshold });
      expect(scores.has('act-B')).toBe(true);
      expect(scores.has('act-A')).toBe(false);
    }
  });

  it('never lets noisy audit history evict an inherited short continuation', () => {
    const candidate = makeCandidate('P', 'Verify migrations.', ['migration']);
    const result = scorePrinciplesSymbolically({
      currentInstruction: '继续', candidates: [candidate], previousDynamicActivationIds: ['act-P'],
      auditStatsByPrincipleId: new Map([['P', { followed: 0, violated: 0, notApplicable: 20 }]]),
    }, { relevanceThreshold: 0.30, maxDynamicItems: 1 });
    expect(result.inheritedContinuation).toBe(true);
    expect(result.scores.get('act-P')).toBeGreaterThanOrEqual(0.30);
  });

  it('stays silent on unrelated idle chat even when sessionSpiralRisk is elevated', () => {
    const candidate = makeCandidate(
      'P-SQL',
      'Check SQL rollback script before running database migration.',
      ['sql', 'migration', 'rollback'],
    );

    const result = scorePrinciplesSymbolically({
      currentInstruction: '早安，今天天气不错',
      candidates: [candidate],
      sessionSpiralRisk: 0.9,
    });

    expect(result.scores.get('act-P-SQL')).toBe(0);
  });

  it('loads valid .pd/symbolic-scorer.json and falls back safely on invalid files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sym-formula-'));
    try {
      expect(loadSymbolicScorerFormula(tmpDir)).toEqual(DEFAULT_SYMBOLIC_SCORER_FORMULA);

      const pdDir = path.join(tmpDir, '.pd');
      fs.mkdirSync(pdDir, { recursive: true });
      fs.writeFileSync(
        path.join(pdDir, 'symbolic-scorer.json'),
        JSON.stringify({
          formulaId: 'pysr-gen-4',
          version: 1,
          adoptionBonus: 0.42,
          ignorePenalty: 0.18,
          spiralRiskBoost: 0.25,
          minAuditSamples: 5,
        }),
        'utf8',
      );
      const loaded = loadSymbolicScorerFormula(tmpDir);
      expect(loaded.formulaId).toBe('pysr-gen-4');
      expect(loaded.adoptionBonus).toBe(0.42);
      expect(loaded.minAuditSamples).toBe(5);

      // Invalid out-of-range payload safely falls back to default
      fs.writeFileSync(
        path.join(pdDir, 'symbolic-scorer.json'),
        JSON.stringify({ version: 1, adoptionBonus: 99 }),
        'utf8',
      );
      expect(loadSymbolicScorerFormula(tmpDir)).toEqual(DEFAULT_SYMBOLIC_SCORER_FORMULA);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads idle_audit_principle_verdicts fail-open from trajectory.db', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sym-audit-'));
    try {
      expect(readPrincipleAuditStatsFromTrajectory(tmpDir).size).toBe(0);

      const stateDir = path.join(tmpDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      const db = new Database(path.join(stateDir, 'trajectory.db'));
      db.exec(`
        CREATE TABLE idle_audit_principle_verdicts (
          idempotency_key TEXT NOT NULL,
          principle_id TEXT NOT NULL,
          verdict TEXT NOT NULL,
          PRIMARY KEY (idempotency_key, principle_id)
        );
        INSERT INTO idle_audit_principle_verdicts VALUES ('k1', 'P-1', 'followed');
        INSERT INTO idle_audit_principle_verdicts VALUES ('k2', 'P-1', 'followed');
        INSERT INTO idle_audit_principle_verdicts VALUES ('k3', 'P-1', 'violated');
        INSERT INTO idle_audit_principle_verdicts VALUES ('k4', 'P-1', 'not_applicable');
      `);
      db.close();

      const stats = readPrincipleAuditStatsFromTrajectory(tmpDir);
      expect(stats.get('P-1')).toEqual({ followed: 2, violated: 1, notApplicable: 1 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads recent session spiral risk fail-open from trajectory.db tool_calls', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sym-spiral-'));
    try {
      expect(readSessionSpiralRiskFromTrajectory(tmpDir, 'sess-1')).toBe(0);

      const stateDir = path.join(tmpDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      const db = new Database(path.join(stateDir, 'trajectory.db'));
      db.exec(`
        CREATE TABLE tool_calls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          outcome TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO tool_calls (session_id, outcome, created_at) VALUES
          ('sess-1', 'failure', '2026-12-30T10:00:01.000Z'),
          ('sess-1', 'failure', '2026-12-30T10:00:02.000Z'),
          ('sess-1', 'failure', '2026-12-30T10:00:03.000Z'),
          ('sess-1', 'success', '2026-12-30T10:00:04.000Z'),
          ('sess-2', 'failure', '2026-12-30T10:00:05.000Z');
      `);
      db.close();

      expect(readSessionSpiralRiskFromTrajectory(tmpDir, 'sess-1')).toBeCloseTo(0.6, 5);
      expect(readSessionSpiralRiskFromTrajectory(tmpDir, 'sess-2')).toBeCloseTo(0.2, 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves local_symbolic backend without requiring external model or API key', () => {
    const resolved = resolveSessionSelectionFromConfig('/tmp/ws', {
      version: 1,
      sessionSelection: { backend: 'local_symbolic' },
    } as never);
    expect(resolved?.backend).toBe('local_symbolic');
    expect(resolved?.relevanceThreshold).toBe(0.14);
    expect(resolved?.maxDynamicItems).toBe(5);
  });

  it('re-ranks passing principles using intentFocusText without promoting below-threshold noise', () => {
    const matching = makeCandidate(
      'P-FOCUS',
      'Protect production deployment rollback safety gates.',
      ['deployment', 'safety'],
    );
    const other = makeCandidate(
      'P-OTHER',
      'Format markdown tables consistently in deployment notes.',
      ['deployment', 'safety'],
    );

    const ranked = scorePrinciplesSymbolically({
      currentInstruction: 'Update deployment safety checks',
      candidates: [matching, other],
      intentFocusText: 'production rollback safety gates',
    });
    expect(ranked.scores.get('act-P-FOCUS') ?? 0).toBeGreaterThan(ranked.scores.get('act-P-OTHER') ?? 0);

    // Below-threshold / zero-overlap candidate MUST NOT be promoted by intentFocusText
    const idleResult = scorePrinciplesSymbolically({
      currentInstruction: '早安，今天天气不错',
      candidates: [matching],
      intentFocusText: 'production rollback safety gates',
    });
    expect(idleResult.scores.get('act-P-FOCUS')).toBe(0);

    // Weak partial overlap below relevanceThreshold stays unboosted
    const weakCandidate = makeCandidate('P-WEAK', 'production rollback safety gates', ['alpha', 'beta', 'gamma', 'delta']);
    const withoutFocus = scorePrinciplesSymbolically(
      { currentInstruction: 'production', candidates: [weakCandidate] },
      { relevanceThreshold: 0.9 },
    );
    const withFocus = scorePrinciplesSymbolically(
      {
        currentInstruction: 'production',
        candidates: [weakCandidate],
        intentFocusText: 'production rollback safety gates',
      },
      { relevanceThreshold: 0.9 },
    );
    expect(withFocus.scores.get('act-P-WEAK')).toBe(withoutFocus.scores.get('act-P-WEAK'));
  });

  it('defaults omitted intentFocusBoost to 0.15 and falls back when out of range', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sym-intent-boost-'));
    try {
      const pdDir = path.join(tmpDir, '.pd');
      fs.mkdirSync(pdDir, { recursive: true });
      fs.writeFileSync(
        path.join(pdDir, 'symbolic-scorer.json'),
        JSON.stringify({
          formulaId: 'legacy-no-intent-boost',
          version: 1,
          adoptionBonus: 0.3,
          ignorePenalty: 0.2,
          spiralRiskBoost: 0.1,
          minAuditSamples: 3,
        }),
        'utf8',
      );
      expect(loadSymbolicScorerFormula(tmpDir).intentFocusBoost).toBe(0.15);

      const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sym-intent-boost-bad-'));
      try {
        const badPdDir = path.join(badDir, '.pd');
        fs.mkdirSync(badPdDir, { recursive: true });
        fs.writeFileSync(
          path.join(badPdDir, 'symbolic-scorer.json'),
          JSON.stringify({
            formulaId: 'bad-intent-boost',
            version: 1,
            adoptionBonus: 0.3,
            ignorePenalty: 0.2,
            spiralRiskBoost: 0.1,
            intentFocusBoost: 0.9,
            minAuditSamples: 3,
          }),
          'utf8',
        );
        expect(loadSymbolicScorerFormula(badDir)).toEqual(DEFAULT_SYMBOLIC_SCORER_FORMULA);
      } finally {
        fs.rmSync(badDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
