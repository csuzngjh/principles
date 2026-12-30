import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  filterCandidateKeywords,
  formatTriggerPattern,
  parseCliArgs,
  parseTriggerPatternLocal,
  rollbackTriggerPatternBackfill,
  runTriggerPatternBackfill,
  type PrincipleRecord,
} from '../backfill-principle-trigger-patterns.js';

interface SeedPrinciple {
  readonly id: string;
  readonly version: number;
  readonly text: string;
  readonly triggerPattern: string | null;
  readonly artifactContentJson?: string;
  readonly active?: boolean;
}

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trigger-backfill-'));
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function seedStateDb(workspaceDir: string, principles: readonly SeedPrinciple[]): string {
  const dbPath = path.join(workspaceDir, '.pd', 'state.db');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE principles (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL DEFAULT '',
        trigger_pattern TEXT
      );
      CREATE TABLE pi_artifacts (
        artifact_id TEXT PRIMARY KEY,
        artifact_kind TEXT NOT NULL,
        source_principle_id TEXT,
        validation_status TEXT NOT NULL,
        content_json TEXT NOT NULL
      );
      CREATE TABLE activations (
        activation_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        deactivated_at TEXT
      );
    `);

    const insertPrinciple = db.prepare(
      'INSERT INTO principles (id, version, text, trigger_pattern) VALUES (?, ?, ?, ?)',
    );
    const insertArtifact = db.prepare(
      'INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_principle_id, validation_status, content_json) VALUES (?, ?, ?, ?, ?)',
    );
    const insertActivation = db.prepare(
      'INSERT INTO activations (activation_id, artifact_id, channel, action, target_ref, activated_at, deactivated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );

    principles.forEach((p, idx) => {
      const artifactId = `art-${idx + 1}`;
      const activationId = `act-${idx + 1}`;
      const contentJson = p.artifactContentJson ?? JSON.stringify({
        principleId: p.id,
        text: p.text,
        immutableMarker: `v${p.version}`,
      });
      insertPrinciple.run(p.id, p.version, p.text, p.triggerPattern);
      insertArtifact.run(artifactId, 'principle', p.id, 'validated', contentJson);
      insertActivation.run(
        activationId,
        artifactId,
        'prompt',
        'prompt_activate',
        `ledger://${p.id}`,
        `2026-12-0${idx + 1}T00:00:00Z`,
        p.active === false ? `2026-12-1${idx + 1}T00:00:00Z` : null,
      );
    });
  } finally {
    db.close();
  }
  return dbPath;
}

function readDbSnapshot(dbPath: string): {
  principles: Array<{ id: string; version: number; text: string; trigger_pattern: string | null }>;
  artifacts: Array<{ artifact_id: string; content_json: string }>;
} {
  const db = new Database(dbPath, { readonly: true });
  try {
    const principles = db.prepare(
      'SELECT id, version, text, trigger_pattern FROM principles ORDER BY id ASC',
    ).all() as Array<{ id: string; version: number; text: string; trigger_pattern: string | null }>;
    const artifacts = db.prepare(
      'SELECT artifact_id, content_json FROM pi_artifacts ORDER BY artifact_id ASC',
    ).all() as Array<{ artifact_id: string; content_json: string }>;
    return { principles, artifacts };
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('backfill-principle-trigger-patterns', () => {
  it('rolls back every staged change when the recovery file cannot be written', async () => {
    const workspaceDir = createTempWorkspace();
    const dbPath = seedStateDb(workspaceDir, [{ id: 'one', text: 'test', triggerPattern: null, version: 1 }]);
    fs.writeFileSync(path.join(workspaceDir, '.tmp'), 'not a directory');
    const before = readDbSnapshot(dbPath);
    await expect(runTriggerPatternBackfill({
      workspaceDir, apply: true, dfThreshold: 1, generateKeywords: async () => ['回归测试'],
    })).rejects.toThrow();
    expect(readDbSnapshot(dbPath)).toEqual(before);
  });

  it('filters the terms actually stored and rejects rollback against a different workspace', async () => {
    const workspaceDir = createTempWorkspace();
    const otherWorkspace = createTempWorkspace();
    const row = { id: 'one', text: 'test', triggerPattern: null, version: 1 };
    const dbPath = seedStateDb(workspaceDir, [row]);
    const otherDb = seedStateDb(otherWorkspace, [{ ...row, triggerPattern: 'kw:回归测试' }]);
    const result = await runTriggerPatternBackfill({
      workspaceDir, apply: true, dfThreshold: 1,
      generateKeywords: async () => ['回归测试, 代码；文件', 'wrong | tool:fake'],
    });
    expect(readDbSnapshot(dbPath).principles[0]?.trigger_pattern).toBe('kw:回归测试');
    expect(() => rollbackTriggerPatternBackfill({workspaceDir: otherWorkspace, snapshotPath: result.snapshotPath!})).toThrow(/another workspace/);
    expect(readDbSnapshot(otherDb).principles[0]?.trigger_pattern).toBe('kw:回归测试');
  });

  it('parses CLI args and enforces mode/threshold/concurrency constraints', () => {
    expect(parseCliArgs(['--workspace', '/tmp/ws'])).toMatchObject({
      mode: 'dry-run',
      maxConcurrency: 2,
      dfThreshold: 0.2,
    });
    expect(parseCliArgs(['--workspace=/tmp/ws', '--apply', '--max-concurrency', '0', '--df-threshold=0.35'])).toMatchObject({
      mode: 'apply',
      maxConcurrency: 1,
      dfThreshold: 0.35,
    });
    expect(parseCliArgs(['--workspace', '/tmp/ws', '--rollback', '/tmp/snap.json']).mode).toBe('rollback');
    expect(() => parseCliArgs(['--dry-run'])).toThrow(/--workspace/);
    expect(() => parseCliArgs(['--workspace', '/tmp/ws', '--apply', '--dry-run'])).toThrow(/Cannot combine/);
    expect(() => parseCliArgs(['--workspace', '/tmp/ws', '--df-threshold', '1.5'])).toThrow(/--df-threshold/);
  });

  it('parses and formats trigger patterns without losing tool segments', () => {
    expect(parseTriggerPatternLocal('tool:git,pnpm | kw: 单测，构建; CI')).toEqual({
      tools: ['git', 'pnpm'],
      keywords: ['单测', '构建', 'ci'],
    });
    expect(parseTriggerPatternLocal('kw:alpha,beta | tool:pytest')).toEqual({
      tools: ['pytest'],
      keywords: ['alpha', 'beta'],
    });
    expect(parseTriggerPatternLocal('plain, fallback; words')).toEqual({
      tools: [],
      keywords: ['plain', 'fallback', 'words'],
    });
    // Match the live scorer's untagged segment boundaries when backfilling.
    const plain = parseTriggerPatternLocal('迁移|备份');
    expect(plain).toEqual({ tools: [], keywords: ['迁移', '备份'] });
    const enriched = formatTriggerPattern(plain.tools, [...plain.keywords, '回滚', 'schema']);
    expect(parseTriggerPatternLocal(enriched)).toEqual({ tools: [], keywords: ['迁移', '备份', '回滚', 'schema'] });
    expect(parseTriggerPatternLocal(null)).toEqual({ tools: [], keywords: [] });
    expect(formatTriggerPattern(['git', 'Git'], ['单测', '单测', 'vitest'])).toBe('tool:git | kw:单测,vitest');
  });

  it('filters stopwords, small-talk guard words, high-DF terms, and caps at 12 keywords', () => {
    const df = new Map<string, number>([
      ['通用高频词', 0.4],
      ['vitest', 0.2],
    ]);
    const candidates = [
      'the', '你好', 'hello', '通用高频词', 'x', 'vitest',
      'kw1', 'kw2', 'kw3', 'kw4', 'kw5', 'kw6', 'kw7', 'kw8', 'kw9', 'kw10', 'kw11',
    ];
    const result = filterCandidateKeywords({
      candidates,
      documentFrequencyRatio: df,
      dfThreshold: 0.2,
      existingKeywords: ['已有词'],
      maxKeywords: 12,
    });
    expect(result.accepted).toHaveLength(12);
    expect(result.accepted[0]).toBe('已有词');
    expect(result.accepted).toContain('vitest');
    expect(result.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyword: 'the', reason: 'stopword' }),
      expect.objectContaining({ keyword: '你好', reason: 'small_talk_guard' }),
      expect.objectContaining({ keyword: 'hello', reason: 'small_talk_guard' }),
      expect.objectContaining({ keyword: '通用高频词', reason: 'high_df' }),
      expect.objectContaining({ keyword: 'x', reason: 'too_short' }),
    ]));
  });

  it('--dry-run performs zero DB writes and reports accepted and rejected keywords', async () => {
    const ws = createTempWorkspace();
    const dbPath = seedStateDb(ws, [
      { id: 'p-1', version: 2, text: '先跑单元测试再提交', triggerPattern: null },
      { id: 'p-2', version: 1, text: '数据库迁移前必须备份', triggerPattern: 'tool:psql | kw:迁移' },
      { id: 'p-3', version: 1, text: '检查构建产物', triggerPattern: 'kw:build,dist,产物,打包,bundle' },
      { id: 'p-4', version: 1, text: '排查日志错误', triggerPattern: 'kw:log,error,trace,stack' },
      { id: 'p-5', version: 1, text: '清理临时文件', triggerPattern: 'kw:tmp,cleanup,cache,junk' },
    ]);
    const before = readDbSnapshot(dbPath);

    const mockGen = vi.fn(async (p: PrincipleRecord): Promise<string[]> => {
      if (p.id === 'p-1') return ['the', '你好', '高频泛化词', 'vitest', '单元测试', 'regression', '回归测试'];
      return ['高频泛化词', '备份', 'rollback', '回滚', 'schema'];
    });

    const result = await runTriggerPatternBackfill({
      workspaceDir: ws,
      apply: false,
      dfThreshold: 0.2,
      generateKeywords: mockGen,
    });

    expect(result.ok).toBe(true);
    expect(result.mode).toBe('dry-run');
    expect(result.eligibleCount).toBe(2);
    expect(result.skippedCount).toBe(3);
    expect(result.updatedCount).toBe(0);
    expect(result.snapshotPath).toBeUndefined();

    const p1Item = result.items.find((item) => item.id === 'p-1');
    expect(p1Item?.acceptedKeywords).toEqual(['vitest', '单元测试', 'regression', '回归测试']);
    expect(p1Item?.rejectedKeywords).toEqual(expect.arrayContaining([
      expect.objectContaining({ keyword: 'the', reason: 'stopword' }),
      expect.objectContaining({ keyword: '你好', reason: 'small_talk_guard' }),
      expect.objectContaining({ keyword: '高频泛化词', reason: 'high_df' }),
    ]));

    expect(readDbSnapshot(dbPath)).toEqual(before);
  });

  it('--apply updates only principles.trigger_pattern, preserves tool segments, is idempotent, and supports --rollback', async () => {
    const ws = createTempWorkspace();
    const dbPath = seedStateDb(ws, [
      { id: 'p-1', version: 3, text: '先跑测试再提交', triggerPattern: null },
      { id: 'p-2', version: 2, text: '数据库迁移前必须备份', triggerPattern: 'tool:psql,sqlite | kw:迁移' },
      { id: 'p-3', version: 1, text: '已充足原则', triggerPattern: 'kw:a1,a2,a3,a4' },
    ]);
    const before = readDbSnapshot(dbPath);

    const mockGen = vi.fn(async (p: PrincipleRecord): Promise<string[]> => {
      if (p.id === 'p-1') return ['单测', 'vitest', 'regression', '回归测试', 'test'];
      if (p.id === 'p-2') return ['备份', 'backup', 'rollback', 'schema'];
      return [];
    });

    const firstRun = await runTriggerPatternBackfill({
      workspaceDir: ws,
      apply: true,
      dfThreshold: 0.4,
      generateKeywords: mockGen,
      now: () => new Date('2026-12-30T01:02:03.456Z'),
    });

    expect(firstRun.ok).toBe(true);
    expect(firstRun.updatedCount).toBe(2);
    expect(firstRun.snapshotPath).toBeTruthy();
    expect(firstRun.snapshotPath?.includes(`${path.sep}.tmp${path.sep}`)).toBe(true);
    expect(fs.existsSync(firstRun.snapshotPath ?? '')).toBe(true);

    const afterApply = readDbSnapshot(dbPath);
    // pi_artifacts.content_json and principles text/version must remain byte-for-byte identical.
    expect(afterApply.artifacts).toEqual(before.artifacts);
    expect(afterApply.principles.map((p) => ({ id: p.id, version: p.version, text: p.text })))
      .toEqual(before.principles.map((p) => ({ id: p.id, version: p.version, text: p.text })));

    const p1After = afterApply.principles.find((p) => p.id === 'p-1');
    const p2After = afterApply.principles.find((p) => p.id === 'p-2');
    expect(p1After?.trigger_pattern).toBe('kw:单测,vitest,regression,回归测试,test');
    expect(p2After?.trigger_pattern).toBe('tool:psql,sqlite | kw:迁移,备份,backup,rollback,schema');

    // Second --apply run must be idempotent (0 eligible, 0 updated).
    const secondRun = await runTriggerPatternBackfill({
      workspaceDir: ws,
      apply: true,
      dfThreshold: 0.4,
      generateKeywords: mockGen,
    });
    expect(secondRun.ok).toBe(true);
    expect(secondRun.eligibleCount).toBe(0);
    expect(secondRun.updatedCount).toBe(0);

    // Rollback must restore exact original values including NULL.
    const rollbackResult = rollbackTriggerPatternBackfill({
      workspaceDir: ws,
      snapshotPath: firstRun.snapshotPath ?? '',
    });
    expect(rollbackResult.ok).toBe(true);
    expect(rollbackResult.restoredCount).toBe(2);
    expect(rollbackResult.missingIds).toEqual([]);
    expect(readDbSnapshot(dbPath)).toEqual(before);
  });

  it('isolates single-item LLM failure and reports ok: false with failedCount: 1 (EP-03)', async () => {
    const ws = createTempWorkspace();
    const dbPath = seedStateDb(ws, [
      { id: 'p-ok', version: 1, text: '先跑测试', triggerPattern: null },
      { id: 'p-fail', version: 1, text: '先查日志', triggerPattern: null },
    ]);

    const mockGen = vi.fn(async (p: PrincipleRecord): Promise<string[]> => {
      if (p.id === 'p-fail') {
        throw new Error('simulated upstream 503');
      }
      return ['vitest', '单测', '回归', 'regression'];
    });

    const result = await runTriggerPatternBackfill({
      workspaceDir: ws,
      apply: true,
      maxConcurrency: 2,
      dfThreshold: 0.5,
      generateKeywords: mockGen,
    });

    expect(result.ok).toBe(false);
    expect(result.partialFailure).toBe(true);
    expect(result.failedCount).toBe(1);
    expect(result.updatedCount).toBe(1);
    expect(result.failures).toEqual([{ id: 'p-fail', reason: 'simulated upstream 503' }]);
    expect(result.warnings).toHaveLength(1);

    const after = readDbSnapshot(dbPath);
    expect(after.principles.find((p) => p.id === 'p-ok')?.trigger_pattern).toBe('kw:vitest,单测,回归,regression');
    expect(after.principles.find((p) => p.id === 'p-fail')?.trigger_pattern).toBeNull();
  });

  it('skips concurrent edits during --apply and preserves manual edits during --rollback', async () => {
    const ws = createTempWorkspace();
    const dbPath = seedStateDb(ws, [
      { id: 'p-race', version: 1, text: '先跑测试', triggerPattern: null },
      { id: 'p-clean', version: 1, text: '先查日志', triggerPattern: null },
    ]);

    const mockGen = vi.fn(async (p: PrincipleRecord): Promise<string[]> => {
      if (p.id === 'p-race') {
        // Simulate a concurrent manual edit while LLM generation is in flight.
        const db = new Database(dbPath, { readonly: false });
        try {
          db.prepare('UPDATE principles SET trigger_pattern = ? WHERE id = ?').run('kw:manual,edit', 'p-race');
        } finally {
          db.close();
        }
        return ['vitest', '单测', '回归', 'regression'];
      }
      return ['trace', '日志', '排查', 'diagnostics'];
    });

    const applyResult = await runTriggerPatternBackfill({
      workspaceDir: ws,
      apply: true,
      maxConcurrency: 1,
      dfThreshold: 0.5,
      generateKeywords: mockGen,
    });

    expect(applyResult.ok).toBe(false);
    expect(applyResult.partialFailure).toBe(true);
    expect(applyResult.conflictCount).toBe(1);
    expect(applyResult.updatedCount).toBe(1);

    const afterApply = readDbSnapshot(dbPath);
    // Concurrent edit must NOT be overwritten.
    expect(afterApply.principles.find((p) => p.id === 'p-race')?.trigger_pattern).toBe('kw:manual,edit');
    expect(afterApply.principles.find((p) => p.id === 'p-clean')?.trigger_pattern).toBe('kw:trace,日志,排查,diagnostics');

    // Now manually edit p-clean after backfill; rollback must preserve the manual edit.
    const db = new Database(dbPath, { readonly: false });
    try {
      db.prepare('UPDATE principles SET trigger_pattern = ? WHERE id = ?').run('kw:owner,custom', 'p-clean');
    } finally {
      db.close();
    }

    const rollbackResult = rollbackTriggerPatternBackfill({
      workspaceDir: ws,
      snapshotPath: applyResult.snapshotPath ?? '',
    });
    expect(rollbackResult.ok).toBe(false);
    expect(rollbackResult.restoredCount).toBe(0);
    expect(rollbackResult.skippedModifiedIds).toEqual(['p-clean']);
    expect(readDbSnapshot(dbPath).principles.find((p) => p.id === 'p-clean')?.trigger_pattern).toBe('kw:owner,custom');
  });
});
