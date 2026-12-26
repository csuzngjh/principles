import { seedLedgerFixture } from '../sqlite-ledger-fixture.js';
/**
 * BDD step definitions for `pd principles effectiveness` (PRI-1295,
 * SPEC-PD-PIPELINE-SPINE-001 §6 Phase 5; cli-1/cli-2/cli-5/cli-6 contract).
 *
 * Approach: in-process handler invocation against a real temp workspace
 * (same pattern as principles-stats.steps.ts — real ledger file + real
 * SqliteConnection-bootstrap schema + real trajectory schema; no mocks).
 * The state.db is kept in WAL mode with an open connection so the read goes
 * through the staged-snapshot path, the strictest read-only case.
 *
 * @see docs/specs/features/cli/principles-effectiveness.feature
 */
import { vi, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import * as path from 'path';
import Database from 'better-sqlite3';
import { SqliteConnection } from '@principles/core';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { readFileSync } from 'node:fs';
import { createStepRegistry, defineFeature } from '../../../../tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../../../tests/bdd/support/repo-root.js';
import { handlePrinciplesEffectiveness } from '../../src/commands/principles-effectiveness.js';

const registry = createStepRegistry();

const P1 = '11111111-1111-4111-8111-111111111111';
const P_UNKNOWN = '33333333-3333-4333-8333-333333333333';
const ART_1 = 'art-00000000-0000-4000-8000-000000000001';
const ACT_1 = 'act-00000000-0000-4000-8000-000000000001';
const ACTIVATED_AT = '2026-10-01T00:00:00.000Z';
/** Marker strings stored as the principle's own text; they must never reach the report. */
const PRINCIPLE_TEXT = 'verify first';
const PRINCIPLE_TRIGGER = 'when in doubt';

interface TreeSnapshot {
  /** Every file under the workspace with its content hash. */
  files: string[];
  /** Every directory and file name under the workspace. */
  entries: string[];
}

interface WsState {
  ws?: string;
  before?: TreeSnapshot;
  walHolder?: Database.Database;
}

const state: WsState = {};

let stdoutText = '';
let stderrText = '';
let lastExitCode: number | undefined;

afterEach(() => {
  if (state.walHolder) {
    try { state.walHolder.close(); } catch { /* already closed */ }
    state.walHolder = undefined;
  }
  if (state.ws) {
    try {
      fs.rmSync(state.ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows can briefly hold SQLite handles after close; cleanup failure must not fail the test.
    }
    state.ws = undefined;
  }
});

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotTree(root: string): TreeSnapshot {
  const files: string[] = [];
  const entries: string[] = [];
  const walk = (current: string, relative: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(current, entry.name);
      const childRelative = relative === '' ? entry.name : `${relative}/${entry.name}`;
      entries.push(entry.isDirectory() ? `${childRelative}/` : childRelative);
      if (entry.isDirectory()) walk(child, childRelative);
      else files.push(`${childRelative} ${sha256(child)}`);
    }
  };
  walk(root, '');
  return { files, entries };
}

function makeFixtureWorkspace(options: { trajectoryDb: boolean }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-principles-effectiveness-bdd-'));
  const stateDir = path.join(root, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  seedLedgerFixture(stateDir, {
    _tree: {
      principles: {
        [P1]: {
          id: P1, version: 1, text: PRINCIPLE_TEXT, triggerPattern: PRINCIPLE_TRIGGER, action: 'check',
          status: 'active', derivedFromPainIds: [],
          createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  });

  const connection = new SqliteConnection({ workspaceDir: root });
  try {
    const db = connection.getDb();
    db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
        lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'prompt', ?, ?, NULL, '[]', 'validated', '{}', ?, ?)
    `).run(ART_1, `task-${ART_1}`, P1, ACTIVATED_AT, ACTIVATED_AT);
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES (?, ?, ?, 'prompt', 'activate', 'prompt', ?, NULL, NULL)
    `).run(ACT_1, `idem-${ACT_1}`, ART_1, ACTIVATED_AT);
    db.prepare(`
      INSERT INTO principle_applications (principle_id, activation_id, rule_id, channel, level, kind, session_id, tool_name, file_path, digest, created_at)
      VALUES (?, NULL, NULL, 'prompt', 'presence', 'prompt_injected', 'sess-bdd-1', NULL, NULL, NULL, ?)
    `).run(P1, ACTIVATED_AT);
    db.pragma('journal_mode = WAL');
  } finally {
    connection.close();
  }
  // An idle connection keeps the -wal / -shm sidecars alive, so the command
  // must read through a staged snapshot instead of touching the live files.
  const holder = new Database(path.join(root, '.pd', 'state.db'));
  holder.prepare('SELECT 1').get();
  state.walHolder = holder;

  if (options.trajectoryDb) {
    const trajectory = new Database(path.join(stateDir, 'trajectory.db'));
    applyTrajectorySchemaBase(trajectory);
    trajectory.close();
  }
  return root;
}

// ── Given ────────────────────────────────────────────────────────────────────

registry.given('一个可用的 pd-cli 可执行文件', () => {
  state.ws = undefined;
  state.before = undefined;
});

registry.given('一个原则已激活但没有任何行为证据的临时工作区', () => {
  state.ws = makeFixtureWorkspace({ trajectoryDb: true });
});

registry.given('一个原则已激活且缺少轨迹库的临时工作区', () => {
  state.ws = makeFixtureWorkspace({ trajectoryDb: false });
});

// ── When ─────────────────────────────────────────────────────────────────────

/** Placeholders used in the feature text → fixture principle ids. */
const PRINCIPLE_PLACEHOLDERS: Readonly<Record<string, string>> = {
  '已激活原则': P1,
  '未知原则': P_UNKNOWN,
  // Every object inherits this key: it must never read as a ledger entry (rc-5).
  '继承来的名字': '__proto__',
};

registry.when(/operator 执行 "pd principles effectiveness(?: --principle-id <([^>]+)>)?( --json)?"/, async (_ctx, principleArg, jsonFlag) => {
  if (!state.ws) throw new Error('No fixture workspace; a Given step is missing');
  const placeholder = typeof principleArg === 'string' ? principleArg : undefined;
  // rc-3: an unknown placeholder fails loud instead of silently reporting another principle.
  const principleId = placeholder !== undefined && Object.hasOwn(PRINCIPLE_PLACEHOLDERS, placeholder)
    ? PRINCIPLE_PLACEHOLDERS[placeholder]
    : undefined;
  if (placeholder !== undefined && principleId === undefined) {
    throw new Error(`Unknown principle placeholder: ${placeholder}`);
  }
  // Snapshot immediately before the command so the comparison covers exactly the command's own effect.
  state.before = snapshotTree(state.ws);

  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const originalExitCode: typeof process.exitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await handlePrinciplesEffectiveness({ principleId, workspace: state.ws, json: typeof jsonFlag === 'string' });
  } finally {
    stdoutText = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    stderrText = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    logSpy.mockRestore();
    errSpy.mockRestore();
    lastExitCode = process.exitCode;
    process.exitCode = originalExitCode;
  }
});

// ── Then ─────────────────────────────────────────────────────────────────────

function parseJsonObject(text: string, source: string): Record<string, unknown> {
  // rc-1/rc-2: narrow from unknown via runtime guards before touching fields.
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object on ${source} but got: ${typeof parsed}`);
  }
  // runtime-contract-exempt: ERR-001 narrowed from unknown via typeof + Array.isArray check above (test-only helper on captured command output)
  return parsed as Record<string, unknown>;
}

function getParsed(): Record<string, unknown> {
  return parseJsonObject(stdoutText, 'stdout');
}

registry.then('stdout 是严格的单一 JSON 对象', () => {
  expect(stderrText).toBe('');
  expect(stdoutText.trim().startsWith('{')).toBe(true);
  expect(stdoutText.trim().endsWith('}')).toBe(true);
});

registry.then('该 JSON 对象可以被 JSON.parse 解析', () => {
  expect(() => JSON.parse(stdoutText)).not.toThrow();
});

registry.then('stdout 不包含任何 banner 或 heading', () => {
  const text = stdoutText.replace(/^\s*\{[\s\S]*\}\s*$/, '');
  expect(text).toBe('');
});

registry.then(/^退出码为 (\d)$/, (_ctx, exitCode) => {
  expect(lastExitCode).toBe(exitCode === '0' ? undefined : Number(exitCode));
});

registry.then('stdout 为空', () => {
  expect(stdoutText).toBe('');
});

registry.then('stderr 是包含 reason 与 nextAction 的单一 JSON 对象', () => {
  expect(stderrText.trim().startsWith('{')).toBe(true);
  expect(stderrText.trim().endsWith('}')).toBe(true);
  const error = parseJsonObject(stderrText, 'stderr');
  expect(error).toEqual({ ok: false, reason: expect.any(String), message: expect.any(String), nextAction: expect.any(String) });
});

registry.then(/^该 JSON 对象的 (\S+) 字段为 "([^"]*)"$/, (_ctx, field, value) => {
  expect(typeof field).toBe('string');
  expect(typeof value).toBe('string');
  expect(getParsed()[String(field)]).toBe(value);
});

registry.then(/^该 JSON 对象包含 (\S+) 证据组$/, (_ctx, field) => {
  expect(typeof field).toBe('string');
  const section = getParsed()[String(field)];
  expect(typeof section).toBe('object');
  expect(section).not.toBeNull();
});

registry.then('该 JSON 对象包含 nextAction 字段', () => {
  const nextAction = getParsed().nextAction;
  expect(typeof nextAction).toBe('string');
  expect((nextAction as string).length).toBeGreaterThan(0);
});

registry.then(/^该 JSON 对象的 (\S+) 字段包含 "([^"]+)"$/, (_ctx, field, value) => {
  expect(typeof field).toBe('string');
  const list = getParsed()[String(field)];
  expect(Array.isArray(list)).toBe(true);
  expect(list).toContain(value);
});

registry.then('该 JSON 对象的 semantics 字段说明拦截记录不等于原则有效', () => {
  const semantics = getParsed().semantics;
  expect(Array.isArray(semantics)).toBe(true);
  expect((semantics as string[]).some((note) => note.includes('do not prove the principle is effective'))).toBe(true);
});

registry.then('该 JSON 对象的 semantics 字段说明送达记录数与会话数口径不同', () => {
  const semantics = getParsed().semantics;
  expect(Array.isArray(semantics)).toBe(true);
  expect((semantics as string[]).some((note) => note.includes('different units, never compared'))).toBe(true);
});

registry.then('该 JSON 对象不包含原则正文', () => {
  expect(stdoutText).not.toContain(PRINCIPLE_TEXT);
  expect(stdoutText).not.toContain(PRINCIPLE_TRIGGER);
});

registry.then('该 JSON 对象不包含任何分数或排名字段', () => {
  const offending: string[] = [];
  const walk = (value: unknown, trail: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, trail));
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (/score|rate|ranking/iu.test(key)) offending.push(trail === '' ? key : `${trail}.${key}`);
        walk(child, trail === '' ? key : `${trail}.${key}`);
      }
    }
  };
  const parsed: unknown = JSON.parse(stdoutText);
  walk(parsed, '');
  expect(offending).toEqual([]);
});

registry.then('工作区文件在命令前后逐字节一致', () => {
  if (!state.ws || !state.before) throw new Error('No "before" snapshot; the When step did not run');
  const liveWalFiles = fs.readdirSync(path.join(state.ws, '.pd')).filter((name) => name.startsWith('state.db'));
  expect(liveWalFiles.sort()).toEqual(['state.db', 'state.db-shm', 'state.db-wal']);
  expect(snapshotTree(state.ws).files).toEqual(state.before.files);
});

registry.then('工作区目录清单在命令前后一致', () => {
  if (!state.ws || !state.before) throw new Error('No "before" snapshot; the When step did not run');
  expect(snapshotTree(state.ws).entries).toEqual(state.before.entries);
});

// ── Define Feature ───────────────────────────────────────────────────────────

const featurePath = resolveFeaturePath('docs/specs/features/cli/principles-effectiveness.feature');
const featureText = readFileSync(featurePath, 'utf8');
defineFeature(featureText, registry);
