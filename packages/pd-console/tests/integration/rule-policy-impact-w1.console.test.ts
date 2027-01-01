// @vitest-environment jsdom
/**
 * SPEC-PD-RULE-POLICY-IMPACT-001 W1 acceptance along the production path (T01–T03).
 *
 * Real SQLite workspaces, the real stores, the real Console models and HTTP routes;
 * the only doubles are the browser API edge (fed with what the real model returned)
 * and react-i18next (a real instance). Nothing here reads source text.
 *
 * T01  the installed anomaly (D01): a rule judged after the turn and approved at block,
 *      with 146 verdicts in 7 days. Ledger -> activity model -> page view model -> Today,
 *      the rule card and the health page all say the same thing, and none says "blocked".
 * T02  what an Owner may choose, per host and check point, is the server's judgement; a
 *      refused level is refused by the real promotion route with nothing written.
 * T03  one unreadable rule does not take the others down; a live rule whose level cannot
 *      act is restarted with a level that can, through the real route, and the production
 *      gate then reads the new level.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createElement } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
  type PolicyEnforcement,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { evaluateRuleActivation, loadActivePolicies, saveHostToolDeclaration } from '@principles/host-runtime';
import { RuleGlance } from '../../src/ui/pages/today/RuleGlance.js';
import { RuleOverview } from '../../src/ui/pages/activation/RuleOverview.js';
import { glanceKind, hasUnreadableItems, parseRuleActivitySummary } from '../../src/ui/pages/activation/rule-activity.js';
import { RulePolicyConsoleModel } from '../../src/server/models/RulePolicyConsoleModel.js';
import { readPipelineOutcomes } from '../../src/server/models/pipeline-outcomes.js';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import zhCN from '../../src/ui/i18n/zh-CN.json';
import en from '../../src/ui/i18n/en.json';
import { bindNoticePolling, type NoticeRead, type TargetReading } from '../../../pd-companion/src/main/notice-targets.js';
import { tryParseConsoleOpenOutput } from '../../../pd-companion/src/lib/launch-result.js';
import { createAggregateFixture, cleanupConsoleFixtures } from '../server/helpers/aggregate-console-fixture.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';
import { seedApprovedRulePolicyShadow } from '../helpers/evaluability-seed.js';

const api = vi.hoisted(() => ({ impl: undefined as undefined | (() => Promise<unknown>) }));
// Only the browser edge is doubled: it answers with what the real model returned for the real workspace.
vi.mock('../../src/ui/api.js', () => ({
  get fetchRuleActivitySummary() {
    return api.impl;
  },
}));

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const en = (await import('../../src/ui/i18n/en.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh }, en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

const NOW = '2026-12-05T00:00:00.000Z';
const DAY = 24 * 60 * 60 * 1000;
const STARTS = ['observe', 'remind', 'block', 'pushback'] as const;
type Start = (typeof STARTS)[number];
type HostKind = 'openclaw' | 'codex' | 'workbuddy';
type Point = 'tool_call' | 'turn_end' | 'mixed';

/** The channels each host has proven, as host-runtime records them (rule-policy-host-defaults). */
const HOST_CHANNELS: Readonly<Record<HostKind, { readonly advisory: boolean; readonly pushback: boolean }>> = {
  codex: { advisory: true, pushback: false },
  openclaw: { advisory: false, pushback: true },
  workbuddy: { advisory: false, pushback: false },
};
const APPLIES_TO: Readonly<Record<Point, string[]>> = { tool_call: ['write'], turn_end: ['turn_end'], mixed: ['write', 'turn_end'] };

/**
 * The table an Owner should see, stated independently of the code under test: a rule judged
 * after the turn can only record or ask for a follow-up turn; one judged before a tool call can
 * record, remind or block; one that mixes both cannot act at all.
 */
const VALID_AT: Readonly<Record<Point, readonly Start[]>> = {
  tool_call: ['observe', 'remind', 'block'],
  turn_end: ['observe', 'pushback'],
  mixed: [],
};
const NEEDS_CHANNEL: Partial<Record<Start, 'advisory' | 'pushback'>> = { remind: 'advisory', pushback: 'pushback' };

function offeredStarts(point: Point, host: HostKind): Start[] {
  const channels = HOST_CHANNELS[host];
  return VALID_AT[point].filter((start) => {
    const channel = NEEDS_CHANNEL[start];
    return channel === undefined || channels[channel];
  });
}

/** Why a level is refused: the rule's check point first, the host's channel only for a level the check point allows. */
function refusalReason(point: Point, start: Start): string {
  if (point === 'mixed') return 'policy_kind_not_evaluable';
  return VALID_AT[point].includes(start) ? 'host_capability_unavailable' : 'incompatible_enforcement';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected an object');
  return Object.fromEntries(Object.entries(value));
}

/**
 * A valid RulePolicy artifact. A rule that is judged after the turn is written the way the
 * generator writes it: a turn fact in the trigger and tests, and a suggestion of observe.
 * The sealed capabilities say the generating host had neither delivery channel.
 */
function policyContent(input: { ruleId: string; appliesTo: readonly string[] }): Record<string, unknown> {
  const base = validPolicyArtifact();
  const rulePolicy = asRecord(base.rulePolicy);
  const obligation = asRecord(rulePolicy.obligation);
  const inputContract = asRecord(base.inputContract);
  const afterTurn = input.appliesTo.includes('turn_end');
  return {
    ...base,
    ruleId: input.ruleId,
    ruleLineageId: `lineage-${input.ruleId}`,
    meta: { ruleId: input.ruleId, versionSequence: 1, ruleLineageId: `lineage-${input.ruleId}` },
    rulePolicy: {
      ...rulePolicy,
      appliesTo: [...input.appliesTo],
      obligation: { ...obligation, label: `Rule ${input.ruleId}` },
      ...(afterTurn ? {
        trigger: { fact: 'turn.hasWrites' },
        suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
        tests: (rulePolicy.tests as { id: string; facts: Record<string, unknown> }[]).map((test) => ({ ...test, facts: { 'turn.hasWrites': !test.id.startsWith('negative') } })),
      } : {}),
    },
    inputContract: {
      ...inputContract,
      hostCapabilities: { ...asRecord(inputContract.hostCapabilities), hasAdvisoryChannel: false, hasTurnEndPushback: false },
    },
  };
}

function writeConfig(dir: string): void {
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  const project = path.join(dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  const config = getDefaultPdConfig();
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify({
    ...config, workspace: { ...config.workspace, default: dir, strictness: 'medium' },
  }), 'utf8');
}

function newWorkspace(label: string, host: HostKind | null = null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-impact-w1-${label}-`));
  writeConfig(dir);
  if (host !== null) {
    const declared = saveHostToolDeclaration(dir, {
      version: 1, hostKind: host, declaredAt: NOW, mappings: [{ rawToolName: 'write', canonicalKind: 'write' }],
    });
    if (!declared.ok) throw new Error(`host declaration save failed: ${declared.reason}`);
  }
  return dir;
}

function removeWorkspace(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function fetchJson(baseUrl: string, urlPath: string, options?: RequestInit): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${baseUrl}${urlPath}`, options);
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text), text };
  } catch {
    return { status: response.status, body: null, text };
  }
}

/** A field of a JSON body, as a record; fails the test with the whole body when it is missing or not an object. */
function partOf(body: unknown, key: string, whole: string): Record<string, unknown> {
  const value = typeof body === 'object' && body !== null ? Reflect.get(body, key) : undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`unexpected response shape (${key}): ${whole}`);
  return Object.fromEntries(Object.entries(value));
}

/** The `enforcement` body of a refusal, with the levels it names. */
function refusedEnforcement(body: unknown, whole: string): { field: unknown; reason: unknown; allowedStarts: unknown } {
  const enforcement = partOf(body, 'enforcement', whole);
  return { field: enforcement.field, reason: enforcement.reason, allowedStarts: enforcement.allowedStarts };
}

async function decisionRows(dir: string, activationId: string): Promise<{ decision: string; enforcement_json: string | null }[]> {
  const connection = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
  try {
    return connection.getDb().prepare('SELECT decision, enforcement_json FROM activation_decisions WHERE activation_id = ? ORDER BY decided_at, rowid')
      .all(activationId) as { decision: string; enforcement_json: string | null }[];
  } finally {
    connection.close();
  }
}

async function productionVerdict(dir: string, activationId: string, artifactId: string): Promise<unknown> {
  const connection = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
  try {
    return {
      verdict: evaluateRuleActivation(connection.getDb(), activationId, artifactId),
      // What the RuleHost gate loads at the start of a call.
      enforcement: loadActivePolicies(connection).active.find((policy) => policy.activationId === activationId)?.enforcement ?? null,
    };
  } finally {
    connection.close();
  }
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(cleanup);

// ─── T01 ────────────────────────────────────────────────────────────────────

describe('T01: the installed anomaly reads the same everywhere, and never as 59 blocks', () => {
  const D01_RULE = 'rule-d01-turn-end-block';
  const D01_ARTIFACT = 'art-d01';
  const D01_ACTIVATION = 'act-d01';
  const BLOCK: PolicyEnforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 };
  let dir = '';
  let summary: ReturnType<RulePolicyConsoleModel['getActivitySummary']>;

  beforeAll(async () => {
    dir = newWorkspace('d01', 'openclaw');
    const project = path.join(dir, 'project');
    const connection = new SqliteConnection({ workspaceDir: dir });
    connection.getDb();
    try {
      const content = policyContent({ ruleId: D01_RULE, appliesTo: ['turn_end'] });
      const row: PiArtifactRow = {
        artifact_id: D01_ARTIFACT, artifact_kind: 'rule', source_task_id: 'task-d01', source_principle_id: 'P-D01-1', source_rule_id: D01_RULE,
        lineage_artifact_ids: '[]', validation_status: 'validated', content_json: JSON.stringify(content), created_at: NOW, updated_at: NOW,
      };
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
      await new SqliteActivationStateStore(connection).recordActivation({
        activationId: D01_ACTIVATION, idempotencyKey: `${D01_ARTIFACT}::code_tool_hook`, artifactId: D01_ARTIFACT, channel: 'code_tool_hook',
        action: 'code_tool_hook_live_activate', targetRef: `impl://${D01_RULE}`, activatedAt: NOW, deactivatedAt: null,
      });
      // The anomaly as it sits in the installed workspace: approved at block before the check point was judged.
      // No production writer writes this level for this rule any more, so the row is seeded directly.
      connection.getDb().prepare(`
        INSERT INTO activation_decisions (
          decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
          decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
        ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-d01', 'console_token', 'cred-d01', ?, ?)
      `).run('dec-d01', D01_ACTIVATION, D01_ARTIFACT, computeArtifactDigest(mapPiArtifactRow(row)), JSON.stringify(BLOCK), 'promote_live', 'test_policy_gate', NOW);
      expect(evaluateRuleActivation(connection.getDb(), D01_ACTIVATION, D01_ARTIFACT)).toEqual({ evaluable: true });

      // 146 verdicts in the window, written the way the turn-end hook writes them.
      const ledger = new SqliteDecisionLedgerStore(connection);
      const now = Date.now();
      let seq = 0;
      const verdict = (exprResult: 'true' | 'false' | 'unknown', conclusion: 'block' | 'observe' | 'unknown'): void => {
        seq += 1;
        ledger.recordDecision({
          ruleId: D01_RULE, ruleLineageId: `lineage-${D01_RULE}`, artifactId: D01_ARTIFACT, activationId: seq === 147 ? 'another-epoch' : D01_ACTIVATION, mode: 'live',
          hostKind: 'openclaw', projectWorkspacePath: project, hostSessionId: `d01-session-${Math.floor(seq / 4)}`, toolCallId: `d01-turn-${seq}`,
          exprResult, conclusion, missing: { acts: [], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: ['evaluation_point:turn_end'] },
          facts: {}, advisoryDelivered: false,
        }, new Date(now - seq * 60_000));
      };
      for (let i = 0; i < 59; i += 1) verdict('true', 'block');
      for (let i = 0; i < 55; i += 1) verdict('false', 'observe');
      for (let i = 0; i < 32; i += 1) verdict('unknown', 'unknown');
      verdict('true', 'block'); // another activation of this same rule must not contribute
    } finally {
      connection.close();
    }
    summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();
  }, 30_000);

  afterAll(() => removeWorkspace(dir));

  it('S1-A: single and addressed aggregate return a real nonempty rule projection to Companion; an unscoped aggregate still refuses', async () => {
    vi.stubEnv('PD_OWNER_ID', 'owner-d01');
    vi.stubEnv('PD_OWNER_CREDENTIAL_ID', 'cred-d01');
    try { for (const scopeMode of ['single', 'aggregate'] as const) {
      const fixture = await createAggregateFixture({ scopeMode, alpha: dir, withLedgers: true });
      const services = scopeMode === 'single' ? { ...fixture.services, workspaceDir: dir } : fixture.services;
      const server = http.createServer(handleRequest(services));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('missing test listener');
        const url = 'http://127.0.0.1:' + address.port;
        const statuses: number[] = [];
        const read: NoticeRead = async (at, headers) => {
          const response = await fetch(at, { headers });
          if (at.includes('/api/approvals?') || at.includes('/api/rule-policy/attention')) statuses.push(response.status);
          return { body: await response.json(), ref: response.headers.get('x-pd-workspace-ref'), revision: response.headers.get('x-pd-binding-revision') };
        };
        if (scopeMode === 'aggregate') expect((await fetch(url + '/api/approvals?status=pending&pageSize=0')).status).toBe(428);
        const health = await read(url + '/api/health');
        const identity = partOf(partOf(health.body, 'data', 'health'), 'instance', 'health');
        const launch = tryParseConsoleOpenOutput(JSON.stringify({ status: 'started', port: address.port, url, workspaceDir: scopeMode === 'single' ? dir : '',
          scopeMode, installationId: identity.installationId, instanceId: identity.instanceId }));
        if (!launch) throw new Error('launch handshake was incomplete');
        let results: TargetReading[] = [];
        await bindNoticePolling(launch, read, () => true).poll(rows => { results = rows; }, () => {});
        expect(statuses).toEqual(scopeMode === 'single' ? [200,200] : [200,200,200,200]);
        const row = scopeMode === 'aggregate' ? results.find(r => r.target.ref === fixture.target(dir).workspaceRef) : results[0];
        expect(row?.approvals?.pendingCount).toBe(0);
        expect(row?.rules?.current).toMatchObject([{ activationId: D01_ACTIVATION }]);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        cleanupConsoleFixtures();
      }
    } } finally { vi.unstubAllEnvs(); }
  }, 60000);

  it('the activity model reports 59 verdicts that could not act, 55 not triggered and 32 undecidable, and no block', () => {
    expect(summary.unavailable).toEqual([]);
    expect(summary.windowSince).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(summary.coverage).toEqual({ shownRules: 1, missingRules: 0 });
    expect(summary.hosts).toEqual([{ hostKind: 'openclaw', ruleCount: 1, restrictedCount: 1 }]);
    expect(summary.entries).toHaveLength(1);
    const entry = summary.entries[0]!;
    expect(entry).toMatchObject({ ruleId: D01_RULE, mode: 'live', enforcement: BLOCK, runningState: { state: 'running' } });
    if (entry.activity.status !== 'ok') throw new Error(`activity unavailable: ${entry.activity.reason}`);
    expect(entry.activity.checkedCount).toBe(146);
    expect(entry.activity.digest.counts).toEqual({
      followed: 0, not_triggered: 55, recorded_only: 0, reminded: 0, reminder_undelivered: 0, blocked: 0,
      unexecutable: 59, pushback_requested: 0, pushback_undelivered: 0, pushback_would_send: 0, waived: 0, undecidable: 32,
    });
    expect(entry.activity.impact).toMatchObject({
      hosts: ['openclaw'], evaluationPoint: 'turn_end', configuredStart: 'block', effectiveAction: null,
      restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] },
      unit: 'turn', evaluated: 146, notTriggered: 55, undecidable: 32, blockDecisions: 59, confirmedBlocks: 0,
      pushbackAttempts: 0, behaviorChange: 'unknown', nextAction: 'review_enforcement',
    });
    // Fields that do not apply to this rule are absent, never a placeholder number.
    const impact = entry.activity.impact;
    expect(Object.hasOwn(impact, 'hostBlockConfirmation')).toBe(false);
    expect(Object.hasOwn(impact, 'behaviorChange') && impact.behaviorChange).toBe('unknown');
  });

  it('the page reads it as a rule that cannot act, and Today and the rule card say so without ever saying a block happened', async () => {
    const parsed = parseRuleActivitySummary(JSON.parse(JSON.stringify(summary)));
    if (parsed === null) throw new Error('the real activity payload did not parse');
    expect(hasUnreadableItems(parsed)).toBe(false);
    expect(glanceKind(parsed)).toBe('attention');

    api.impl = async () => ({ success: true, data: JSON.parse(JSON.stringify(summary)) });
    render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    await settle();
    const glance = screen.getByTestId('rule-glance');
    expect(screen.getByTestId('rule-glance-restricted').textContent).toContain('1 条规则的执行方式无法按批准的方式生效。');
    expect(screen.getByTestId('rule-glance-restricted-rule').textContent).toContain('59 次在回复结束后判定需要拦截。回复已经发出，当前设置拦不下，也没有发起补做。');
    expect(screen.getByTestId('rule-glance-sentence').textContent).toBe(
      '过去 7 天，1 条规则检查了智能体 146 次操作：0 次智能体表示已先做到要求，0 次被提醒，0 次判定应拦截（是否真的拦下未确认）。',
    );
    expect(glance.textContent).not.toMatch(/被拦下|拦下了|会拦下|代码修改前/);
    cleanup();

    render(createElement(MemoryRouter, { initialEntries: ['/activation'] }, createElement(RuleOverview)));
    await settle();
    const card = screen.getByTestId(`rule-overview-card-${D01_ACTIVATION}`);
    expect(within(card).getByTestId(`rule-overview-badge-${D01_ACTIVATION}`).getAttribute('data-badge-kind')).toBe('live_restricted');
    expect(screen.getByTestId(`rule-overview-distribution-${D01_ACTIVATION}`).textContent).toBe('146 次回合检查：59 次判定需要处理，55 次未触发，32 次无法判断。');
    expect(screen.getByTestId(`rule-overview-outcome-${D01_ACTIVATION}`).textContent).toContain('59 次判决无法执行（回复已经发出）');
    expect(screen.getByTestId(`rule-overview-behavior-${D01_ACTIVATION}`).textContent).toBe('智能体之后的行为是否改变，目前没有测量。');
    expect(screen.getByTestId('rule-overview-data-time').textContent).toMatch(/^数据取于 .+，统计 .+ 以来的情况。$/);
    expect(card.textContent).not.toMatch(/被拦下|拦下了|会拦下|代码修改前/);
  });

  it('the health page row keeps "block verdicts" as verdicts, states the check point, and its legend never says a block happened', () => {
    const connection = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
    try {
      const until = new Date().toISOString();
      const since = new Date(Date.now() - 8 * DAY).toISOString();
      const row = readPipelineOutcomes(connection, since, until).decisions.find((item) => item.rule === D01_RULE);
      expect(row).toMatchObject({
        host: 'openclaw', mode: 'live', observations: 146, triggered: 59, unknown: 32,
        blockVerdicts: 59, turnEndVerdicts: 146, unexecutable: 59, evaluationPoint: 'turn_end', accepted: 0, settled: 0,
      });
    } finally {
      connection.close();
    }
    for (const key of ['legend', 'limit']) {
      const copy = readLocale(zhCN, `pages.failedTasks.outcomes.${key}`);
      expect(typeof copy, key).toBe('string');
      expect(String(copy)).not.toMatch(/被拦下|拦下了|代码修改前/);
    }
  });
});

function readLocale(locale: unknown, key: string): unknown {
  let node: unknown = locale;
  for (const segment of key.split('.')) {
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, segment)) return undefined;
    node = Reflect.get(node, segment);
  }
  return node;
}

// ─── T02 ────────────────────────────────────────────────────────────────────

describe('T02: what an Owner may choose is judged per host and check point, and a refused level writes nothing', () => {
  const HOSTS: readonly HostKind[] = ['openclaw', 'codex', 'workbuddy'];
  const POINTS: readonly Point[] = ['tool_call', 'turn_end', 'mixed'];
  const worlds = new Map<HostKind, { dir: string; base: string }>();

  beforeAll(async () => {
    process.env.PD_OWNER_ID = 'owner-impact-w1';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-impact-w1';
    for (const host of HOSTS) {
      const dir = newWorkspace(`matrix-${host}`, host);
      for (const point of POINTS) {
        const id = `matrix-${host}-${point}`;
        await seedApprovedRulePolicyShadow(dir, `act-${id}`, `art-${id}`, policyContent({ ruleId: `rule-${id}`, appliesTo: APPLIES_TO[point] }));
      }
      const services = await initServices(dir);
      const server = http.createServer(handleRequest(services));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server address');
      worlds.set(host, { dir, base: `http://127.0.0.1:${address.port}` });
    }
  }, 120_000);

  afterAll(async () => {
    delete process.env.PD_OWNER_ID;
    delete process.env.PD_OWNER_CREDENTIAL_ID;
    await closeServices();
    for (const world of worlds.values()) removeWorkspace(world.dir);
  });

  /** The owner review of an activation: what the route hands the page. */
  async function review(host: HostKind, id: string): Promise<Record<string, unknown>> {
    const world = worlds.get(host);
    if (!world) throw new Error(`no world for ${host}`);
    const response = await fetchJson(world.base, `/api/activations/${encodeURIComponent(`act-${id}`)}/owner-review`);
    expect(response.status, response.text).toBe(200);
    return partOf(response.body, 'data', response.text);
  }

  it.each(HOSTS.flatMap((host) => POINTS.map((point) => [host, point] as const)))(
    '%s / %s: the review states the levels this rule can act with on this host',
    async (host, point) => {
      const offered = offeredStarts(point, host);
      const options = partOf(await review(host, `matrix-${host}-${point}`), 'policyEnforcementOptions', 'owner review');
      expect(options, JSON.stringify(options)).toMatchObject({ evaluationPoint: point, allowedStarts: offered });
      const unavailable = options.unavailable;
      if (!Array.isArray(unavailable)) throw new Error(`no unavailable list: ${JSON.stringify(options)}`);
      const refused = unavailable.map((item) => {
        if (typeof item !== 'object' || item === null) throw new Error('unavailable entry is not an object');
        const start = Reflect.get(item, 'start');
        const reason = Reflect.get(item, 'reason');
        return [start, reason];
      });
      expect(refused.map(([start]) => start)).toEqual(STARTS.filter((start) => !offered.includes(start)));
      for (const [start, reason] of refused) expect(reason, String(start)).toBe(refusalReason(point, start as Start));
    },
  );

  // One review per test: a review takes about 1.5 s, and three in one test ran into the 5 s limit on CI.
  it.each(HOSTS)('%s: the host that declared itself in the workspace decides, not the capabilities the artifact sealed', async (host) => {
    // Every artifact above was sealed with neither channel. Codex has proven a reminder channel here,
    // so remind is offered on codex and on no other host.
    const options = partOf(await review(host, `matrix-${host}-tool_call`), 'policyEnforcementOptions', 'owner review');
    expect(options.allowedStarts).toEqual(host === 'codex' ? ['observe', 'remind', 'block'] : ['observe', 'block']);
  });
});

// ─── T03 ────────────────────────────────────────────────────────────────────

it('T07 distinguishes two matching rules from a single native call', async () => {
  const dir = newWorkspace('shared', 'codex');
  const connection = new SqliteConnection({ workspaceDir: dir });
  try {
    const ledger = new SqliteDecisionLedgerStore(connection);
    for (const ruleId of ['one', 'two']) {
      await seedApprovedRulePolicyShadow(dir, `act-${ruleId}`, `art-${ruleId}`, policyContent({ ruleId, appliesTo: ['write'] }));
      ledger.recordDecision({
        ruleId, ruleLineageId: `lineage-${ruleId}`, artifactId: `art-${ruleId}`, activationId: `act-${ruleId}`, mode: 'shadow',
        hostKind: 'codex', projectWorkspacePath: path.join(dir, 'project'), hostSessionId: 'shared', toolCallId: 'one-operation',
        exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
      }, new Date());
    }
    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();
    expect(summary.entries).toHaveLength(2);
    expect(summary).toMatchObject({ operationCount: 1 });
    expect(parseRuleActivitySummary(summary)).toMatchObject({ operationCount: 1 });
  } finally { connection.close(); removeWorkspace(dir); }
});

describe('T03: one unreadable rule leaves the others readable', () => {
  let dir = '';
  let summary: ReturnType<RulePolicyConsoleModel['getActivitySummary']>;

  beforeAll(async () => {
    dir = newWorkspace('corrupt', 'codex');
    for (const ruleId of ['rule-healthy', 'rule-corrupt']) {
      await seedApprovedRulePolicyShadow(dir, `act-${ruleId}`, `art-${ruleId}`, policyContent({ ruleId, appliesTo: ['write'] }));
    }
    const connection = new SqliteConnection({ workspaceDir: dir });
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      const project = path.join(dir, 'project');
      for (const [index, ruleId] of ['rule-healthy', 'rule-corrupt'].entries()) {
        ledger.recordDecision({
          ruleId, ruleLineageId: `lineage-${ruleId}`, artifactId: `art-${ruleId}`, activationId: `act-${ruleId}`, mode: 'shadow',
          hostKind: 'codex', projectWorkspacePath: project, hostSessionId: `session-${ruleId}`, toolCallId: `call-${index}`,
          exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: ['policy_conclusion:not_triggered'] }, facts: { 'session.writeTargets': 1 }, advisoryDelivered: false,
        }, new Date());
      }
      // One more row of one rule that can no longer be read. The ledger forbids changing a row
      // (and the schema guard refuses a store whose guard was removed), so the damaged row is
      // appended the way damaged rows appear: behind the writer, with a trace that is not JSON.
      const columns = (connection.getDb().prepare('PRAGMA table_info(policy_decisions)').all() as { name: string }[]).map((column) => column.name);
      const copied = (name: string): string => {
        if (name === 'decision_id') return "'decision-corrupt-row'";
        if (name === 'tool_call_id') return "'call-corrupt-row'";
        return name === 'trace_json' ? "'{not json'" : name;
      };
      connection.getDb().prepare(`INSERT INTO policy_decisions (${columns.join(', ')}) SELECT ${columns.map(copied).join(', ')} FROM policy_decisions WHERE rule_id = ?`).run('rule-corrupt');
    } finally {
      connection.close();
    }
    summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();
  }, 30_000);

  afterAll(() => removeWorkspace(dir));

  it('the corrupt rule reports its activity as unavailable with a reason; the healthy rule is untouched', async () => {
    const byRule = new Map(summary.entries.map((entry) => [entry.ruleId, entry]));
    expect(byRule.get('rule-corrupt')?.activity).toMatchObject({ status: 'unavailable' });
    if (byRule.get('rule-corrupt')?.activity.status !== 'unavailable') throw new Error('expected the corrupt rule to be unavailable');
    expect(byRule.get('rule-corrupt')?.activity.reason.length).toBeGreaterThan(0);
    const healthy = byRule.get('rule-healthy')?.activity;
    if (healthy?.status !== 'ok') throw new Error('expected the healthy rule to be readable');
    expect(healthy.digest.counts.not_triggered).toBe(1);

    api.impl = async () => ({ success: true, data: JSON.parse(JSON.stringify(summary)) });
    render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    await settle();
    expect(screen.getByTestId('rule-glance-sentence').textContent).toContain('1 条规则检查了智能体 1 次操作');
    expect(screen.getByTestId('rule-glance-partial')).not.toBeNull();
    expect(screen.queryByTestId('rule-glance-restricted')).toBeNull();
    cleanup();

    render(createElement(MemoryRouter, { initialEntries: ['/activation'] }, createElement(RuleOverview)));
    await settle();
    const card = screen.getByTestId('rule-overview-card-act-rule-corrupt');
    expect(card.textContent).toContain('过去 7 天的情况暂时读不到');
    expect(card.textContent).toContain('ledger record is damaged');
    expect(card.textContent).not.toMatch(/\b0 次/);
    expect(screen.getByTestId('rule-overview-card-act-rule-healthy').textContent).not.toContain('暂时读不到');
  });
});

// ─── T03: the way out of the anomaly, through the real route ────────────────

describe.each([false, true])('T03/T14 Live=%s rule whose approved level cannot act is restarted with a level that can, and the gate reads the new level', (live) => {
  const RULE = 'rule-restart-turn-end';
  const ARTIFACT = 'art-restart-turn-end';
  const ACTIVATION = 'act-restart-turn-end';
  const BLOCK: PolicyEnforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 };
  const PUSHBACK: PolicyEnforcement = { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 };
  let dir = '';
  let base = '';
  let server: http.Server | undefined;
  let priorOwner: string | undefined;
  let priorCredential: string | undefined;
  let digest = '';
  let recovered = '';

  beforeAll(async () => {
    priorOwner = process.env.PD_OWNER_ID;
    priorCredential = process.env.PD_OWNER_CREDENTIAL_ID;
    process.env.PD_OWNER_ID = 'owner-impact-w1';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-impact-w1';
    dir = newWorkspace('restart', 'openclaw');
    const content = policyContent({ ruleId: RULE, appliesTo: live ? ['write'] : ['turn_end'] });
    // The artifact seals "this host can ask for a follow-up turn"; OpenClaw declared itself here and has that channel.
    const withPushback = JSON.parse(JSON.stringify(content)) as { inputContract: { hostCapabilities: Record<string, unknown> } };
    withPushback.inputContract.hostCapabilities.hasTurnEndPushback = true;
    const connection = new SqliteConnection({ workspaceDir: dir });
    connection.getDb();
    try {
      const row: PiArtifactRow = {
        artifact_id: ARTIFACT, artifact_kind: 'rule', source_task_id: 'task-restart', source_principle_id: 'P-RESTART-1', source_rule_id: RULE,
        lineage_artifact_ids: '[]', validation_status: 'validated', content_json: JSON.stringify(withPushback), created_at: NOW, updated_at: NOW,
      };
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
      await new SqliteActivationStateStore(connection).recordActivation({
        activationId: ACTIVATION, idempotencyKey: `${ARTIFACT}::code_tool_hook`, artifactId: ARTIFACT, channel: 'code_tool_hook',
        action: live ? 'code_tool_hook_live_activate' : 'code_tool_hook_shadow_activate', targetRef: `impl://${RULE}`, activatedAt: NOW, deactivatedAt: null,
      });
      digest = computeArtifactDigest(mapPiArtifactRow(row));
      const approved = live ? { start: 'remind', escalateAfterReminders: 1, waiverQuota: 0 } : BLOCK;
      // Approved at block while the rule is judged after the turn: written before that was judged.
      connection.getDb().prepare(`
        INSERT INTO activation_decisions (
          decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
          decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
        ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-impact-w1', 'local_owner_session', 'credential-impact-w1', ?, ?)
      `).run('dec-restart-init', ACTIVATION, ARTIFACT, computeArtifactDigest(mapPiArtifactRow(row)), JSON.stringify(approved), live ? 'promote_live' : 'continue_observing', 'initial_shadow_approval', NOW);
      expect(await productionVerdict(dir, ACTIVATION, ARTIFACT)).toEqual({ verdict: { evaluable: true }, enforcement: approved });
    } finally {
      connection.close();
    }
    const services = await initServices(dir);
    server = http.createServer(handleRequest(services));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    base = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    if (priorOwner === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwner;
    if (priorCredential === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredential;
    if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close(error => (error ? reject(error) : resolve())));
    await closeServices();
    removeWorkspace(dir);
  });

  const post = (operation: string, body: Record<string, unknown>) => fetchJson(base, `/api/activations/${encodeURIComponent(ACTIVATION)}/${operation}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reasonCode: 'restart_shadow_observation', note: 'Pick a level this rule can act with.', ...body }),
  });

  it('the page is told the approved level cannot act, and which levels can', async () => {
    const review = await fetchJson(base, `/api/activations/${encodeURIComponent(ACTIVATION)}/owner-review`);
    expect(review.status, review.text).toBe(200);
    const data = partOf(review.body, 'data', review.text);
    if (live) {
      expect(data.repairHost).toBe('openclaw');
      expect(data.policyEnforcement).toMatchObject({ start: 'remind' });
      expect(data.policyEnforcementOptions).toMatchObject({ allowedStarts: ['observe', 'block'] });
      return;
    }
    expect(data.policyEnforcement).toEqual(BLOCK);
    expect(partOf(data, 'policyEnforcementOptions', review.text)).toMatchObject({ evaluationPoint: 'turn_end', allowedStarts: ['observe', 'pushback'] });
  });

  it.runIf(!live)('"continue observing" would carry the level forward, so it is refused and writes nothing', async () => {
    const before = await decisionRows(dir, ACTIVATION);
    const response = await post('continue-observing', { idempotencyKey: 'continue-anomaly' });
    expect(response.status, response.text).toBe(409);
    expect(response.body).toMatchObject({ success: false, error: 'policy_enforcement_incompatible' });
    expect(refusedEnforcement(response.body, response.text)).toMatchObject({ field: 'enforcement.start', allowedStarts: ['observe', 'pushback'] });
    expect(await decisionRows(dir, ACTIVATION)).toEqual(before);
  });

  it('"restart with this level" writes the chosen level, and the production gate then loads it', async () => {
    const review = partOf((await fetchJson(base, `/api/activations/${encodeURIComponent(ACTIVATION)}/owner-review`)).body, 'data', 'owner review');
    const controlVersion = partOf(review, 'controlState', 'owner review').version;
    expect(typeof controlVersion).toBe('number');

    const refused = await post('recover-to-shadow', { idempotencyKey: 'restart-anomaly-remind', controlVersion, enforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 0 } });
    expect(refused.status, refused.text).toBe(409);
    expect(await decisionRows(dir, ACTIVATION)).toHaveLength(1);

    if (live) {
      const repair = { idempotencyKey: 'live-repair', hostKind: 'openclaw', reasonCode: 'repair_incompatible_live', controlVersion, artifactId: ARTIFACT, artifactDigest: digest, confirmed: true, enforcement: BLOCK };
      for (const invalid of [{ confirmed: false }, { artifactDigest: 'wrong' }, { controlVersion: -1 }, { enforcement: PUSHBACK }]) {
        expect((await post('recover-to-shadow', { ...repair, ...invalid })).status).toBe(409);
      }
      expect(await decisionRows(dir, ACTIVATION)).toHaveLength(1);
      const ledgerConnection = new SqliteConnection({ workspaceDir: dir });
      try {
        const ledger = new SqliteDecisionLedgerStore(ledgerConnection);
        for (let index = 0; index < 211; index++) {
          const unknown = index < 148;
          ledger.recordDecision({
            activationId: ACTIVATION, ruleId: RULE, ruleLineageId: `lineage-${RULE}`, artifactId: ARTIFACT, mode: 'live',
            hostKind: 'openclaw', projectWorkspacePath: path.join(dir, 'project'), hostSessionId: 'session-private', toolCallId: 'tool-' + index,
            exprResult: unknown ? 'unknown' : index === 148 ? 'true' : 'false', conclusion: unknown ? 'unknown' : 'observe',
            missing: { acts: [], customChecks: [] }, advisoryDelivered: false, facts: {},
            trace: { conditions: [], unknownFacts: unknown ? [{ id: 'action.commandClasses', reason: 'command_dynamic_unresolved' }] : [], notes: [] },
          }, new Date(Date.now() - (211 - index) * 1000));
        }
      } finally { ledgerConnection.close(); }
      const eventsPath = '/api/rule-policy/events?activationId=' + ACTIVATION;
      const events = await fetchJson(base, eventsPath + '&unknown=1');
      expect(events.status).toBe(200);
      expect(events.text).not.toContain('session-private');
      const page = partOf(events.body, 'data', events.text);
      expect(page.items).toHaveLength(20);
      expect(page.items).toContainEqual(expect.objectContaining({ reason: 'command_dynamic_unresolved', category: 'undecidable' }));
      expect((await fetchJson(base, eventsPath + '&owner=fake')).status).toBe(400);
      const activity = await fetchJson(base, '/api/rule-policy/activity');
      expect(partOf(activity.body, 'data', activity.text).entries).toMatchObject([{ activity: { checkedCount: 211,
        digest: { counts: { undecidable: 148, not_triggered: 62, recorded_only: 1 } } } }]);
      const snapshot = await fetchJson(base, '/api/rule-policy/attention');
      expect(partOf(snapshot.body, 'data', snapshot.text)).toEqual({ attention: partOf(activity.body, 'data', activity.text).attention });
      const declarations = path.join(dir, '.pd', 'host-tool-semantics');
      const filename = path.join(declarations, 'openclaw.json');
      const original = fs.readFileSync(filename);
      try {
        fs.writeFileSync(filename, '{');
        const broken = await fetchJson(base, '/api/rule-policy/activity');
        expect(partOf(broken.body, 'data', broken.text).attention).toBeUndefined();
        expect((await post('recover-to-shadow', repair)).status).toBe(409);
      } finally { fs.writeFileSync(filename, original); }
      expect((await post('recover-to-shadow', { ...repair, hostKind: 'codex' })).status).toBe(409);
      expect(partOf(activity.body, 'data', activity.text).attention).toMatchObject({
        items: [{ activationId: ACTIVATION, kind: 'restricted' }],
      });
      const failure = new SqliteConnection({ workspaceDir: dir });
      try {
        const db = failure.getDb();
        // On Codex the same immutable remind approval is healthy. Neither a stale
        // OpenClaw review nor forging the new host gives the caller repair authority.
        const held = filename + '.held';
        fs.renameSync(filename, held);
        try {
          const declared = saveHostToolDeclaration(dir, {
            version: 1, hostKind: 'codex', declaredAt: NOW, mappings: [{ rawToolName: 'write', canonicalKind: 'write' }],
          });
          expect(declared.ok).toBe(true);
          expect((await post('recover-to-shadow', repair)).status).toBe(409);
          expect((await post('recover-to-shadow', { ...repair, hostKind: 'codex' })).status).toBe(409);
          expect(await decisionRows(dir, ACTIVATION)).toHaveLength(1);
        } finally {
          fs.rmSync(path.join(declarations, 'codex.json'), { force: true });
          fs.renameSync(held, filename);
        }
        db.exec(`CREATE TRIGGER fail_child BEFORE INSERT ON activations
          WHEN NEW.action='code_tool_hook_shadow_activate'
          BEGIN SELECT RAISE(ABORT,'simulated child insert failure'); END`);
        try {
          expect((await post('recover-to-shadow', repair)).status).toBe(500);
          expect(await decisionRows(dir, ACTIVATION)).toHaveLength(1);
          expect(db.prepare('SELECT deactivated_at FROM activations WHERE activation_id=?').get(ACTIVATION)).toEqual({ deactivated_at: null });
        } finally { db.exec('DROP TRIGGER fail_child'); }
      } finally { failure.close(); }
      if (process.env.PD_IMPACT_BROWSER === '1') {
        const { stdout } = await promisify(execFile)(process.execPath, ['tests/helpers/live-repair-browser.mjs', base, ACTIVATION], { timeout: 110000 });
        const payload: unknown = JSON.parse(stdout);
        if (typeof payload !== 'object' || !payload || !('idempotencyKey' in payload) || typeof payload.idempotencyKey !== 'string') throw new Error('Missing browser request');
        Object.assign(repair, payload);
        console.info('T14 Chromium zh-CN/en 390/1280: Live -> Shadow confirmed');
      }
      const [result, replay] = await Promise.all([post('recover-to-shadow', repair), post('recover-to-shadow', repair)]);
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(result.body);
      expect(result.status, result.text).toBe(200);
      recovered = String(partOf(result.body, 'data', result.text).shadowActivationId);
      expect((await post('recover-to-shadow', repair)).body).toEqual(result.body);
      expect((await post('recover-to-shadow', { ...repair, note: 'changed' })).status).toBe(409);
      expect((await post('recover-to-shadow', { ...repair, idempotencyKey: 'late' })).status).toBe(409);
      expect(await productionVerdict(dir, recovered, ARTIFACT)).toEqual({ verdict: { evaluable: true }, enforcement: BLOCK });
      const finalState = new SqliteConnection({ workspaceDir: dir, readonly: true });
      try {
        expect(finalState.getDb().prepare('SELECT activation_id, action FROM activations WHERE deactivated_at IS NULL').all())
          .toEqual([{ activation_id: recovered, action: 'code_tool_hook_shadow_activate' }]);
      } finally { finalState.close(); }
      const after = await fetchJson(base, '/api/rule-policy/attention');
      expect(partOf(after.body, 'data', after.text).attention).toMatchObject({ items: [] });
      return;
    }
    const restarted = await post('recover-to-shadow', { idempotencyKey: 'restart-anomaly-pushback', controlVersion, enforcement: PUSHBACK });
    expect(restarted.status, restarted.text).toBe(200);
    const data = partOf(restarted.body, 'data', restarted.text);
    expect(typeof data.shadowActivationId).toBe('string');
    recovered = String(data.shadowActivationId);
    expect(await productionVerdict(dir, recovered, ARTIFACT)).toEqual({ verdict: { evaluable: true }, enforcement: PUSHBACK });
    // The recovered row records what the Owner chose.
    const rows = await decisionRows(dir, recovered);
    expect(rows.map((row) => [row.decision, JSON.parse(String(row.enforcement_json))])).toEqual([['continue_observing', PUSHBACK]]);
  }, 130_000);

  it.runIf(!live)('after the restart, continuing the observation keeps the level that can act', async () => {
    const review = partOf((await fetchJson(base, `/api/activations/${encodeURIComponent(recovered)}/owner-review`)).body, 'data', 'owner review');
    const controlVersion = partOf(review, 'controlState', 'owner review').version;
    const response = await fetchJson(base, `/api/activations/${encodeURIComponent(recovered)}/continue-observing`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'continue-after-restart', reasonCode: 'collect_more_evidence', note: 'Keep observing.' }),
    });
    expect(response.status, response.text).toBe(200);
    expect(await productionVerdict(dir, recovered, ARTIFACT)).toEqual({ verdict: { evaluable: true }, enforcement: PUSHBACK });
  });
});

// ─── T02: the host's half of the judgement, on the write path ───────────────

describe('T02: a level the host of this workspace has no channel for is refused on the write path too', () => {
  const ACTIVATION = 'act-workbuddy-turn-end';
  const ARTIFACT = 'art-workbuddy-turn-end';
  let dir = '';
  let base = '';
  let server: http.Server | undefined;
  let priorOwner: string | undefined;
  let priorCredential: string | undefined;

  beforeAll(async () => {
    priorOwner = process.env.PD_OWNER_ID;
    priorCredential = process.env.PD_OWNER_CREDENTIAL_ID;
    process.env.PD_OWNER_ID = 'owner-impact-w1';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-impact-w1';
    dir = newWorkspace('workbuddy', 'workbuddy');
    // A rule judged after the turn, in a workspace whose host (WorkBuddy) cannot deliver a follow-up turn.
    await seedApprovedRulePolicyShadow(dir, ACTIVATION, ARTIFACT, policyContent({ ruleId: 'rule-workbuddy-turn-end', appliesTo: ['turn_end'] }));
    const services = await initServices(dir);
    server = http.createServer(handleRequest(services));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    base = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    if (priorOwner === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwner;
    if (priorCredential === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredential;
    if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close(error => (error ? reject(error) : resolve())));
    await closeServices();
    removeWorkspace(dir);
  });

  it('"restart with pushback" is refused with the host reason and writes nothing; "restart with observe" is written', async () => {
    const review = partOf((await fetchJson(base, `/api/activations/${encodeURIComponent(ACTIVATION)}/owner-review`)).body, 'data', 'owner review');
    const controlVersion = partOf(review, 'controlState', 'owner review').version;
    expect(partOf(review, 'policyEnforcementOptions', 'owner review')).toMatchObject({ allowedStarts: ['observe'] });

    const restart = (key: string, start: 'observe' | 'pushback') => fetchJson(base, `/api/activations/${encodeURIComponent(ACTIVATION)}/recover-to-shadow`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: key, reasonCode: 'restart_shadow_observation', note: 'Restart with an explicit level.', controlVersion, enforcement: { start, escalateAfterReminders: null, waiverQuota: 0 } }),
    });

    const refused = await restart('restart-workbuddy-pushback', 'pushback');
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ success: false, error: 'policy_enforcement_incompatible' });
    expect(partOf(refused.body, 'enforcement', refused.text)).toEqual({ field: 'enforcement.start', reason: 'host_capability_unavailable', allowedStarts: ['observe'] });
    expect(await decisionRows(dir, ACTIVATION)).toHaveLength(1);

    const accepted = await restart('restart-workbuddy-observe', 'observe');
    expect(accepted.status, accepted.text).toBe(200);
    const recovered = String(partOf(accepted.body, 'data', accepted.text).shadowActivationId);
    expect(await productionVerdict(dir, recovered, ARTIFACT)).toEqual({
      verdict: { evaluable: true }, enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    });
  });
});
