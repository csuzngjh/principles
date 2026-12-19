/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1 / §5.2 (phase 2B) — the shared keyword
 * snapshot carries the stable cue identities: ordinary reloads keep them, a
 * lexicon change assigns them once, and delete + re-add of a term is a new
 * instance whose old feedback does not transfer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import {
  CORRECTION_CUE_DOMAIN_ID,
  createSharedCorrectionKeywordStore,
  evaluateCorrectionSignal,
} from '../src/governance-signal-admission.js';
import { readCueFeedbackStats, recordCueFeedback } from '../src/cue-feedback.js';

const NOW = new Date('2026-12-19T05:00:00.000Z');
let workspaceDir: string;
let keywordsFile: string;
let dbPath: string;
let mtimeStep: number;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-identity-'));
  mtimeStep = 1;
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  keywordsFile = path.join(workspaceDir, '.state', 'correction_keywords.json');
  dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  const sqlite = new Database(dbPath);
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
});

afterEach(async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
});

function writeLearnedStore(keywords: readonly Record<string, unknown>[]): void {
  const stamp = new Date(NOW.getTime() + mtimeStep * 1000);
  mtimeStep += 1;
  fs.writeFileSync(keywordsFile, JSON.stringify({ keywords }));
  fs.utimesSync(keywordsFile, stamp, stamp);
}

function activeRows(): Array<{ term: string; cue_id: string }> {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    return sqlite.prepare('SELECT term, cue_id FROM governance_cue_state WHERE retired_at IS NULL ORDER BY term').all() as Array<{ term: string; cue_id: string }>;
  } finally {
    sqlite.close();
  }
}

describe('the shared snapshot carries stable cue identities (§5.2)', () => {
  it('every effective term gets an opaque identity that survives reloads', () => {
    const live = createSharedCorrectionKeywordStore({ workspaceDir });
    const first = live.resolve();
    const ids = Object.values(first.terms).map((kw) => kw.cueId ?? '');
    expect(ids.length).toBeGreaterThan(10);
    for (const cueId of ids) expect(cueId.startsWith('cue_')).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    const again = live.resolve();
    expect(Object.values(again.terms).map((kw) => kw.cueId)).toEqual(ids);
    expect(activeRows()).toHaveLength(ids.length);
  });

  it('matches carry the identity, not the store key', () => {
    const live = createSharedCorrectionKeywordStore({ workspaceDir });
    const detection = evaluateCorrectionSignal({ workspaceDir, text: '这是错的', sessionId: 's1', detectedAt: NOW.toISOString(), store: live.resolve() });
    const cueId = detection.output.candidates?.[0]?.matches[0]?.cueId ?? '';
    expect(cueId.startsWith('cue_')).toBe(true);
    expect(detection.output.matchedTerms).toEqual(['这是错的']);
  });

  it('delete + re-add of a learned term is a new instance: its earlier feedback does not transfer', () => {
    const live = createSharedCorrectionKeywordStore({ workspaceDir });
    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const added = live.resolve();
    const firstId = added.terms['先调查再说']?.cueId ?? 'missing';
    expect(firstId.startsWith('cue_')).toBe(true);
    // One FP contributed to the first instance.
    expect(recordCueFeedback({
      workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, target: { id: 'correction', active: true },
      source: { kind: 'classifier', evidenceRef: 'verdict:1' }, verdict: 'negative', now: NOW,
      detection: { detectionKey: 'det-1', hostKind: 'codex', recalled: true, storeRevision: added.version,
        attribution: [{ cueId: firstId, start: 0, end: 5 }] },
    })).toMatchObject({ ok: true, outcome: 'fp' });

    fs.rmSync(keywordsFile);
    live.resolve();
    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const rebuilt = live.resolve();
    const secondId = rebuilt.terms['先调查再说']?.cueId ?? 'missing';
    expect(secondId.startsWith('cue_')).toBe(true);
    expect(secondId).not.toBe(firstId);

    const stats = readCueFeedbackStats({ workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: 'correction' });
    expect(stats.ok && stats.stats.cues[firstId]).toMatchObject({ fp: 1 });
    expect(stats.ok && stats.stats.cues[secondId]).toBeUndefined();
  });

  it('without a trajectory database the snapshot still works and degrades to the store-key identity', () => {
    const degradations: string[] = [];
    const store = createSharedCorrectionKeywordStore({ workspaceDir: path.join(workspaceDir, 'no-db'), onDegradation: (code) => degradations.push(code) });
    const resolved = store.resolve();
    expect(resolved.terms['这是错的']).toBeDefined();
    expect(resolved.terms['这是错的']?.cueId).toBeUndefined();
    expect(degradations).toContain('CUE_IDENTITY_UNAVAILABLE');
    expect(evaluateCorrectionSignal({ workspaceDir: path.join(workspaceDir, 'no-db'), text: '这是错的', sessionId: 's1', detectedAt: NOW.toISOString(), store: resolved }).output.candidates?.[0]?.matches[0]?.cueId).toBe('这是错的');
  });
});
