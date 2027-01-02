import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import * as yaml from 'js-yaml';
import { buildActiveIntentPrompt } from '@principles/host-runtime';
import { IntentPageModel } from '../src/server/models/IntentPageModel.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

const INTENT_ZH = `# INTENT.md

## 1. Why

确保三端行为对齐 Owner 预期。

## 3. Non-negotiables

不得静默吞错。
`;

function writeConfig(dir: string, intentEnabled: boolean): void {
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.pd', 'config.yaml'),
    yaml.dump({
      version: 1,
      features: {
        prompt: { category: 'core', enabled: true },
        code_tool_hook: { category: 'core', enabled: true },
        defer_archive: { category: 'core', enabled: true },
        intent_engineering: { category: 'quiet', enabled: intentEnabled },
      },
      runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
      internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
      ui: { diagnostics: { mode: 'simple' } },
    }),
    'utf8',
  );
}

describe('IntentPageModel (INTENT-ACTIVATION-V2 §4.6)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-intent-page-model-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns honest no_logs / no_db states and exact compact preview for requested lang', async () => {
    writeConfig(tmpDir, true);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), INTENT_ZH + '😀'.repeat(2001), 'utf8');

    const model = new IntentPageModel(tmpDir);
    const summary = await model.getSummary('zh-CN');

    expect(summary.ok).toBe(true);
    expect(summary.workspaceName).toBe(path.basename(tmpDir));
    expect(summary.telemetry?.telemetryStatus).toBe('no_logs');
    expect(summary.telemetry?.auditStatus).toBe('no_db');
    expect(summary.injectionPreview?.observedHosts).toEqual([]);
    expect(summary.injectionPreview?.effectiveLang).toBe('zh-CN');
    expect(summary.injectionPreview?.text).toContain('<intent_anchor>');
    expect(summary.injectionPreview?.text).not.toContain('<intent_friction>');
    const actual = buildActiveIntentPrompt(tmpDir, { lang: 'zh-CN' });
    expect(actual.block).toContain('😀'.repeat(2001));
    expect(summary.injectionPreview?.text).toBe(actual.block);
    expect(summary.injectionPreview?.estimatedTokens).toBe(Math.ceil(Buffer.byteLength(actual.block, 'utf8') / 4));
    expect(summary.injectionPreview?.estimatedTokens).toBe(actual.estimatedTokens);
  });

  it('aggregates 7-day injections and audit verdicts from fixture logs and trajectory.db', async () => {
    writeConfig(tmpDir, true);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), INTENT_ZH, 'utf8');

    const logsDir = path.join(tmpDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const todayKey = nowIso.slice(0, 10);
    fs.writeFileSync(
      path.join(logsDir, `events_${todayKey}.jsonl`),
      [
        JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: nowIso, data: { eventId: 'e1', workspaceDir: tmpDir, sessionId: 's1', hostKind: 'openclaw', activationIds: [], intentInjected: true } }),
        JSON.stringify({ type: 'runtime_v2_prompt_activations_injected', ts: nowIso, data: { eventId: 'e2', workspaceDir: tmpDir, sessionId: 's2', hostKind: 'workbuddy', activationIds: [], intentInjected: true } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const dbPath = resolveTrajectoryDbPath(tmpDir);
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE idle_audit_intent_verdicts (
        idempotency_key TEXT PRIMARY KEY,
        host_kind TEXT NOT NULL,
        session_id TEXT NOT NULL,
        intent_doc_hash TEXT NOT NULL,
        verdict TEXT NOT NULL,
        section_keys_json TEXT NOT NULL,
        reason_code TEXT,
        display_window_truncated INTEGER NOT NULL DEFAULT 0,
        audited_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare('INSERT INTO idle_audit_intent_verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('k1', 'openclaw', 's1', 'h1', 'aligned', '["why"]', null, 0, nowIso);
    insert.run('k2', 'workbuddy', 's2', 'h1', 'drifted', '["nonNegotiables"]', null, 0, nowIso);
    insert.run('k3', 'codex', 's3', 'h1', 'uncertain', '[]', 'intent_hash_changed', 1, nowIso);
    db.close();

    const model = new IntentPageModel(tmpDir);
    const summary = await model.getSummary('zh-CN');
    expect(summary.telemetry?.telemetryStatus).toBe('available');
    expect(summary.telemetry?.auditStatus).toBe('available');
    expect(summary.telemetry?.injectionsTotal).toBe(2);
    expect(summary.telemetry?.injectionsByHost).toEqual({ openclaw: 1, codex: 0, workbuddy: 1 });
    expect(summary.telemetry?.auditAligned).toBe(1);
    expect(summary.telemetry?.auditDrifted).toBe(1);
    expect(summary.telemetry?.auditUncertain).toBe(1);
    expect(summary.injectionPreview?.observedHosts).toEqual(['openclaw', 'workbuddy']);
  });

  it('previews authored intent despite a retired false flag', async () => {
    writeConfig(tmpDir, false);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), INTENT_ZH, 'utf8');

    const model = new IntentPageModel(tmpDir);
    const summary = await model.getSummary('zh-CN');
    expect(summary.ok).toBe(true);
    expect(summary.flagEnabled).toBe(true);
    expect(summary.injectionPreview?.text).toContain('<intent_doc>');
  });

  it('enforces expectedContentHash optimistic locking on atomic saveContent', async () => {
    writeConfig(tmpDir, true);
    const model = new IntentPageModel(tmpDir);
    const first = await model.saveContent(INTENT_ZH, 'zh-CN');
    expect(first.ok).toBe(true);
    expect(first.contentHash).toBeTruthy();

    const mismatch = await model.saveContent(INTENT_ZH + '\n更新', 'zh-CN', 'stale-hash');
    expect(mismatch.ok).toBe(false);
    expect(mismatch.saved).toBe(false);
    expect(mismatch.reason).toBe('content_hash_mismatch');

    const matched = await model.saveContent(INTENT_ZH + '\n更新', 'zh-CN', first.contentHash);
    expect(matched.ok).toBe(true);
    expect(matched.saved).toBe(true);
  });

  it('rejects saveContent with content_hash_mismatch when expectedContentHash is passed for missing file', async () => {
    writeConfig(tmpDir, true);
    const model = new IntentPageModel(tmpDir);
    const res = await model.saveContent(INTENT_ZH, 'zh-CN', 'stale-hash');
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('content_hash_mismatch');
  });

  it('reports runtimeEffectiveFile and degraded status on corrupt jsonl logs', async () => {
    writeConfig(tmpDir, true);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), INTENT_ZH, 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.en.md'), INTENT_ZH, 'utf8');

    const logsDir = path.join(tmpDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const todayKey = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(logsDir, `events_${todayKey}.jsonl`), '{not valid json\n', 'utf8');

    const model = new IntentPageModel(tmpDir);
    const enSummary = await model.getSummary('en');
    expect(enSummary.telemetry?.telemetryStatus).toBe('degraded');
    expect(enSummary.injectionPreview?.effectiveFile).toBe('.principles/INTENT.en.md');
    expect(enSummary.injectionPreview?.runtimeEffectiveFile).toBe('.principles/INTENT.zh-CN.md');
  });

  it('reports no_logs when .state/logs exists but contains zero event jsonl files', async () => {
    writeConfig(tmpDir, true);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), INTENT_ZH, 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.state', 'logs'), { recursive: true });

    const model = new IntentPageModel(tmpDir);
    const summary = await model.getSummary('zh-CN');
    expect(summary.telemetry?.telemetryStatus).toBe('no_logs');
  });
});
