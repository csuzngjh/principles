/**
 * PRI-532 BDD: agent self-report 📌 line — template instruction + capture.
 * Renderer is the REAL core production function; capture is the REAL helper
 * the llm_output / before_message_write hooks call; ledger rows asserted via
 * readonly SqliteConnection against a real temp workspace + real config flags.
 */
import { beforeEach, afterEach, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import {
  SqliteConnection,
  getDefaultPdConfig,
  renderPrinciplesToDirectives,
} from '@principles/core/runtime';
import {
  recordSelfReportFromText,
  clearPrincipleApplicationLedgerCache,
} from '../../src/core/principle-application-ledger.js';
import { createStepRegistry, defineFeature } from '../../../../tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../../../tests/bdd/support/repo-root.js';
import { primeOpenclawTestDatabases, seedOpenClawPromptDelivery } from '../test-utils.js';

const registry = createStepRegistry();

let workspaceDir = '';
let readerConn: SqliteConnection | undefined;
let rendered = '';
let captureWarnings: string[] = [];

const PRINCIPLES = [
  { principleId: 'princ-A', text: '修改前先调查相关上下文', artifactId: 'art-A', activationId: 'act-A' },
];

const FIXTURE_RUN = 'native-run';

function captureOptions(runId = FIXTURE_RUN) {
  return { runId, logger: { warn: (message: string) => captureWarnings.push(message) } };
}

function writeConfig(enabled: boolean): void {
  const cfg = getDefaultPdConfig() as unknown as {
    features: Record<string, { category?: string; enabled: boolean }>;
  };
  cfg.features.principle_receipt_self_report = { category: 'quiet', enabled };
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(cfg));
}

function countRows(where: string): number {
  const row = readerConn!.getDb()
    .prepare(`SELECT COUNT(*) AS n FROM principle_applications ${where}`)
    .get() as { n: number };
  return row.n;
}

registry.given(/存在过时的 principle_receipt_self_report 关闭配置/, () => {
  writeConfig(false);
});

registry.given(/会话 (sess-[\w-]+) 已注入原则 (princ-[\w-]+)/, (_m: string, sessionId: string, principleId: string) => {
  seedOpenClawPromptDelivery({
    workspaceDir, sessionId, runId: FIXTURE_RUN, principleId, activationId: 'act-A', artifactId: 'art-A',
  });
});

registry.given(/princ-A 的提交回执属于 (sess-[\w-]+) 的另一次宿主运行/, (_m: string, sessionId: string) => {
  // The callback below reports under 'later-empty-run'; the ONLY persisted
  // delivery for this session belongs to the fixture run. Verifying that
  // fixture state is the point of the scenario: a receipt from ANOTHER run
  // must not be borrowed as proof for this callback.
  const row = readerConn!.getDb().prepare(`
    SELECT COUNT(*) AS n,
           SUM(CASE WHEN json_extract(native_refs_json, '$.runId') = ? THEN 1 ELSE 0 END) AS forCallbackRun
    FROM intervention_evidence_records
    WHERE principle_id = 'princ-A' AND record_kind = 'delivery'
      AND json_extract(native_refs_json, '$.sessionId') = ?
  `).get('later-empty-run', sessionId) as { n: number; forCallbackRun: number | null };
  expect(row.n).toBe(1);
  expect(row.forCallbackRun ?? 0).toBe(0);
});

registry.when(/渲染原则指令块/, () => {
  rendered = renderPrinciplesToDirectives(
    PRINCIPLES,
    new Set(PRINCIPLES.map(p => p.principleId)),
    { selfReportInstruction: true },
  );
});

registry.then(/输出包含自述格式行「📌 应用了你的原则」/, () => {
  expect(rendered).toContain('📌 应用了你的原则「<directive id>」');
});

registry.then(/输出包含"每原则每会话至多一行"约束/, () => {
  expect(rendered).toContain('At most one line per directive per session');
});

registry.then(/输出指示使用 directive 的 id/, () => {
  expect(rendered).toContain("directive's exact id attribute");
});

registry.when(/assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-sr）/, () => {
  const written = recordSelfReportFromText(
    workspaceDir,
    '我先查了相关模块的调用方。\n📌 应用了你的原则「princ-A」：先读文档再动手',
    'sess-sr',
    captureOptions(),
  );
  expect(written).toBe(1);
});

registry.when(/assistant 回复包含「📌 应用了你的原则「princ-B」：自称用了别的原则」（会话 sess-sr）/, () => {
  // PRI-755: princ-B was never injected into sess-sr — unverified claim.
  const written = recordSelfReportFromText(
    workspaceDir,
    '📌 应用了你的原则「princ-B」：自称用了别的原则',
    'sess-sr',
    captureOptions(),
  );
  expect(written).toBe(0);
});

registry.when(/assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-fresh）/, () => {
  // PRI-755: sess-fresh never went through prompt-build tracking in this
  // process — membership cannot be proven, so nothing is recorded.
  const written = recordSelfReportFromText(
    workspaceDir,
    '📌 应用了你的原则「princ-A」：先读文档再动手',
    'sess-fresh',
    captureOptions(),
  );
  expect(written).toBe(0);
});

registry.when(/assistant 回复包含「📌 应用了你的原则「princ-A」：上一轮用过」（会话 sess-stale）/, () => {
  // PRI-755 review fix: this late callback belongs to a run that received no
  // princ-A delivery — the earlier run's receipt must not be borrowed.
  const written = recordSelfReportFromText(
    workspaceDir,
    '📌 应用了你的原则「princ-A」：上一轮用过',
    'sess-stale',
    captureOptions('later-empty-run'),
  );
  expect(written).toBe(0);
});

registry.then(/捕获侧发出未验证告警/, () => {
  expect(captureWarnings.length).toBeGreaterThan(0);
  expect(captureWarnings.some((m) => m.includes('PRI-755'))).toBe(true);
});

registry.when(/assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-off）/, () => {
  // Flag is off in this scenario — the helper must skip capture entirely
  // (config on disk carries the flag state; the flag cache was reset in
  // beforeEach so this scenario reads the fresh off state).
  const written = recordSelfReportFromText(
    workspaceDir,
    '📌 应用了你的原则「princ-A」：先读文档再动手',
    'sess-off',
  );
  expect(written).toBe(0);
});

registry.when(/同一会话的两次 assistant 回复包含相同原则的标记行/, () => {
  recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「princ-A」：先看调用方', 'sess-dup', captureOptions());
  recordSelfReportFromText(workspaceDir, '📌 应用了你的原则「princ-A」：再次先看调用方', 'sess-dup', captureOptions());
});

registry.when(/assistant 回复包含空 id 与超长 id 的伪标记行/, () => {
  const longId = 'x'.repeat(500);
  recordSelfReportFromText(
    workspaceDir,
    `📌 应用了你的原则「${longId}」：超长 id\n📌 应用了你的原则「」：空 id`,
    'sess-bad',
  );
});

registry.then(/principle_applications 新增一行 kind=self_reported level=effect/, () => {
  expect(countRows("WHERE kind='self_reported' AND level='effect'")).toBe(1);
});

registry.then(/该行 principle_id=princ-A、session_id=sess-sr、digest 为自述内容的 sha256 指纹/, () => {
  const row = readerConn!.getDb()
    .prepare("SELECT * FROM principle_applications WHERE kind='self_reported'")
    .get() as { principle_id: string; session_id: string; digest: string };
  expect(row.principle_id).toBe('princ-A');
  expect(row.session_id).toBe('sess-sr');
  // F13 (consent fail-closed): the digest is a fact-only fingerprint —
  // it must NOT contain the verbatim self-report text anymore.
  expect(row.digest).toMatch(/^sha256:[0-9a-f]{64}\(\d+B\)$/);
  expect(row.digest).not.toContain('先读文档再动手');
});

registry.then(/principle_applications 只有一行 kind=self_reported/, () => {
  expect(countRows("WHERE kind='self_reported'")).toBe(1);
});

registry.then(/principle_applications 没有新增任何 self_reported 行/, () => {
  expect(countRows("WHERE kind='self_reported'")).toBe(0);
});

beforeEach(() => {
  clearPrincipleApplicationLedgerCache();
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-selfreport-bdd-'));
  primeOpenclawTestDatabases(workspaceDir);
  readerConn = new SqliteConnection({ workspaceDir, readonly: true });
  rendered = '';
  captureWarnings = [];
});

afterEach(() => {
  readerConn?.close();
  readerConn = undefined;
  clearPrincipleApplicationLedgerCache();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

defineFeature(
  fs.readFileSync(resolveFeaturePath('docs/specs/features/receipt/receipt-self-report.feature'), 'utf8'),
  registry,
);
