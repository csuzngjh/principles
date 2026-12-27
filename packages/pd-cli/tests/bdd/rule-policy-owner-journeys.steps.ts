/**
 * BDD step definitions for docs/specs/features/rule-policy/rule-policy-owner-journeys.feature
 *
 * Drives real public entries: the production gate, the real Commander parses of
 * `pd mode waive` / `pd rule label` / `pd rule challenger approve`, the real consumer
 * cycle and challenger sync. Only the model boundary is doubled (scenario 3).
 */
import { afterEach, beforeEach, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { Command } from 'commander';
import {
  PiAiRuntimeAdapter,
  SqliteActivationStateStore,
  SqliteConnection,
  applyTrajectorySchemaBase,
  computeArtifactDigest,
  getDefaultPdConfig,
  mapPiArtifactRow,
  type PdConfig,
  type PiArtifactRow,
} from '@principles/core/runtime';
import {
  FACT_CATALOG_VERSION,
  COGNITIVE_ACT_REGISTRY_VERSION,
  type PolicyEnforcement,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { SqliteDecisionLedgerStore, SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  confirmPolicyAdvisoryDelivered,
  createProductionRuleHostGate,
  liveAdvisoryRuleIdsOf,
  loadActivePolicies,
  runInternalizationConsumerCycle,
  saveHostToolDeclaration,
  syncPolicyChallengerCandidates,
} from '@principles/host-runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { createStepRegistry, defineFeature } from '../../../../tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../../../tests/bdd/support/repo-root.js';
import { registerRuleCommand } from '../../src/commands/rule.js';
import { registerModeCommand } from '../../src/commands/mode.js';

// ── world ────────────────────────────────────────────────────────────────────

interface World {
  gov: string;
  project: string;
  connection: SqliteConnection;
  ledger: SqliteDecisionLedgerStore;
  modeStore: SqliteModeDeclarationStore;
  gate: (event: HostEvent) => Promise<HostEventResult>;
  ruleId: string;
  artifactId: string;
  session: string;
  calls: number;
  lastResult?: HostEventResult;
  lastExitCode?: number | null;
  lastStdout?: string[];
  declaredRevision?: number;
  candidateArtifactId?: string;
}

const dirs: string[] = [];
let world: World | null = null;

const ENFORCE_REMIND: PolicyEnforcement = { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 };
const ENFORCE_BLOCK: PolicyEnforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };

function policyV2(enforcement: PolicyEnforcement): Record<string, unknown> {
  // Negative cases must carry facts that genuinely miss the trigger: the Refiner's
  // no-regression gate executes every preserved test against the candidate, so a
  // self-contradictory negative case makes every revision unacceptable.
  const test = (id: string, origin: string, tool: string, expectation: string): Record<string, unknown> => ({
    id, origin, description: id, facts: { 'action.tool': tool }, expect: expectation,
  });
  return {
    version: 2,
    principleId: 'P-BDD-1',
    appliesTo: ['write'],
    trigger: { in: { fact: 'action.tool' }, list: { const: ['write_file', 'edit_file'] } },
    obligation: {
      label: 'Verify before editing', acts: ['verify'], customChecks: [],
      freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: enforcement,
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests: [
      test('source-1', 'source', 'write_file', 'trigger'),
      test('pos-1', 'positive', 'write_file', 'trigger'),
      test('pos-2', 'positive', 'write_file', 'trigger'),
      test('neg-1', 'negative', 'read_file', 'no_trigger'),
      test('neg-2', 'negative', 'bash', 'no_trigger'),
    ],
  };
}

function envelope(ruleId: string, artifactSeq: number, enforcement: PolicyEnforcement): Record<string, unknown> {
  return {
    ruleId,
    ruleLineageId: `lineage-${ruleId}`,
    rulePolicy: policyV2(enforcement),
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    meta: { ruleId, versionSequence: artifactSeq, ruleLineageId: `lineage-${ruleId}` },
    inputContract: { hostCapabilities: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true } },
    generationReport: { rounds: 1, strictness: 'medium', triggerBudget: 0.25, attempts: [], final: { test: { total: 0, passed: 0, failed: 0, results: [] }, matrixFailures: [], replay: { sourceCaseTriggered: true, sourceCaseMissingFactIds: [], sessionsWithApplicableActions: 0, sessionsFirstTriggered: 0, triggerShare: 0, judgementTriggerShare: 0, judgementTriggerApplicableJudgements: 0, judgementTriggerTriggeredJudgements: 0, judgementTriggerExcludedSessions: 0, unknownShare: 0, targetUnprovenShare: 0, applicableJudgements: 0, unknownJudgements: 0, targetUnprovenJudgements: 0, simulatedEnforcement: enforcement, simulatedEnforcementSource: 'suggested', firstTriggers: [], samples: [] } } },
  };
}

async function seedLive(w: World, enforcement: typeof ENFORCE_REMIND): Promise<void> {
  const row: PiArtifactRow = {
    artifact_id: w.artifactId, artifact_kind: 'rule', source_task_id: 'task-bdd',
    source_principle_id: 'P-BDD-1', source_rule_id: w.ruleId, lineage_artifact_ids: '[]',
    validation_status: 'validated', content_json: JSON.stringify(envelope(w.ruleId, 1, enforcement)),
    created_at: '2026-12-08T00:00:00.000Z', updated_at: '2026-12-08T00:00:00.000Z',
  };
  w.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
  await new SqliteActivationStateStore(w.connection).recordActivation({
    activationId: `act-${w.ruleId}`, idempotencyKey: `${w.artifactId}::code_tool_hook`, artifactId: w.artifactId,
    channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', targetRef: `impl://${w.ruleId}`,
    activatedAt: new Date().toISOString(), deactivatedAt: null,
  });
  w.connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, 'promote_live', 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'bdd_seed', ?)
  `).run(`dec-act-${w.ruleId}`, `act-${w.ruleId}`, w.artifactId, computeArtifactDigest(mapPiArtifactRow(row)), JSON.stringify(enforcement), '2026-12-08T00:00:01.000Z');
  // The gate snapshots active policies at creation — arm it only after seeding.
  w.gate = createProductionRuleHostGate({
    hostKind: 'codex', projectDir: w.project,
    implementationRuntime: {
      evaluateBatch: (rules: readonly unknown[]) => ({
        ok: true as const,
        results: rules.map(() => ({ ok: true as const, result: { decision: 'allow', matched: false, reason: 'ok' } })),
      }),
    },
    rulePolicy: { pdBinary: { bin: 'pd', trusted: ['/opt/pd-test/bin/pd'], source: 'path_lookup' } },
  });
}

/**
 * `pd mode declare|waive` refuse a session the governance workspace's trajectory has
 * never seen: every host upserts a `sessions` row with its first recorded tool call,
 * and host attribution reads the `tool_calls` rows. This seeds exactly that shape for
 * the scenario's live session — the same fixture the host runtime would have written.
 */
function seedTrajectorySession(gov: string, sessionId: string): void {
  const db = new Database(path.join(gov, '.state', 'trajectory.db'));
  try {
    db.prepare('INSERT OR IGNORE INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)')
      .run(sessionId, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
    const attributed: unknown = db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND host_kind IS NOT NULL LIMIT 1').get(sessionId);
    if (attributed === undefined) {
      db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, host_kind) VALUES (?, 'write_file', 'success', '{}', ?, 'codex')`)
        .run(sessionId, '2026-12-08T00:00:01.000Z');
    }
  } finally {
    db.close();
  }
}

function makeWorld(enforcement: PolicyEnforcement): World {
  const gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-bdd-gov-'));
  dirs.push(gov);
  const project = path.join(gov, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(gov, '.state'), { recursive: true });
  fs.mkdirSync(path.join(gov, '.pd'), { recursive: true });
  const trajectory = new Database(path.join(gov, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory, { views: false });
  trajectory.close();
  seedTrajectorySession(gov, 'bdd-session');
  const declared = saveHostToolDeclaration(gov, {
    version: 2, hostKind: 'codex',
    mappings: [
      { rawToolName: 'write_file', canonicalKind: 'write' },
      { rawToolName: 'edit_file', canonicalKind: 'write' },
      { rawToolName: 'read_file', canonicalKind: 'read' },
    ],
    declaredAt: new Date().toISOString(),
  });
  if (!declared.ok) throw new Error('declaration failed');
  const config = getDefaultPdConfig() as PdConfig & { runtimeProfiles: Record<string, unknown> };
  config.runtimeProfiles['pd.default'] = { type: 'pi-ai', provider: 'base-prov', model: 'base-model', apiKeyEnv: 'BASE_KEY' };
  config.internalAgents.defaultRuntime = 'pd.default';
  fs.writeFileSync(path.join(gov, '.pd', 'config.yaml'), JSON.stringify(config));
  const connection = new SqliteConnection({ workspaceDir: gov });
  connection.getDb();
  const partial = {
    gov, project, connection,
    ledger: new SqliteDecisionLedgerStore(connection),
    modeStore: new SqliteModeDeclarationStore(connection),
    ruleId: 'rule-bdd-write-verify', artifactId: 'art-bdd-v1', session: 'bdd-session', calls: 0,
  } as World;
  return partial;
}

function writeCall(w: World): HostEvent {
  w.calls += 1;
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: w.gov, sessionId: w.session, toolName: 'write_file', toolCallId: `bdd-call-${w.calls}` },
    rawPayload: { toolInput: { toolName: 'write_file', params: { path: path.join(w.project, 'src/a.ts'), content: 'x' } } },
    source: 'test',
  };
}

/**
 * The real host-adapter delivery receipt (Requirement 12.5): the gate only produces
 * reminder text; a reminder counts toward escalation only after the host confirms it
 * reached the model. Undelivered reminders never escalate.
 */
function deliverAdvisory(w: World, result: HostEventResult): void {
  const ruleIds = liveAdvisoryRuleIdsOf(result);
  if (ruleIds.length === 0) return;
  const receipt = confirmPolicyAdvisoryDelivered({
    workspaceDir: w.gov,
    projectWorkspacePath: w.project,
    hostKind: 'codex',
    hostSessionId: w.session,
    toolCallId: `bdd-call-${w.calls}`,
    ruleIds,
  });
  if (!receipt.ok) throw new Error(`advisory delivery receipt failed: ${receipt.reason}`);
}

async function parsePd(argv: readonly string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerRuleCommand(program);
  registerModeCommand(program);
  const captured: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  });
  process.exitCode = 0;
  try {
    await program.parseAsync(['node', 'pd', ...argv]);
  } catch {
    // commander exitOverride throws on parse errors; exitCode capture continues below
  } finally {
    logSpy.mockRestore();
  }
  if (world) {
    world.lastExitCode = process.exitCode ?? 0;
    world.lastStdout = captured;
  }
}

const ENV_OWNER = 'PD_OWNER_ID';
const ENV_CRED = 'PD_OWNER_CREDENTIAL_ID';
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED, 'BASE_KEY']) savedEnv[key] = process.env[key];
  process.env[ENV_OWNER] = 'owner-test';
  process.env[ENV_CRED] = 'cred-test';
  process.env.BASE_KEY = 'test-key';
});
afterEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED, 'BASE_KEY']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (world) {
    world.connection.close();
    world = null;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ── steps ────────────────────────────────────────────────────────────────────

const registry = createStepRegistry();
const { given, when, then } = registry;

given('一个已种入 live 写验证规则的临时治理工作区', async () => {
  world = makeWorld(ENFORCE_REMIND);
  await seedLive(world, ENFORCE_REMIND);
});

given('该规则的申辩额度为 1 且起始档位为拦截', async () => {
  // Re-seed with block-start enforcement in the same fresh workspace shape.
  if (world) world.connection.close();
  world = makeWorld(ENFORCE_BLOCK);
  await seedLive(world, ENFORCE_BLOCK);
});

when('宿主对项目内文件发起写调用', async () => {
  if (!world) throw new Error('world missing');
  world.lastResult = await world.gate(writeCall(world));
});

then('live 判决为提醒且事件被放行', () => {
  if (!world?.lastResult) throw new Error('no result');
  expect(world.lastResult.decision).toBe('allow');
  const advisory = world.lastResult.metadata?.advisory;
  expect(typeof advisory === 'string' && advisory.includes('Verify before editing')).toBe(true);
});

when('同一会话忽略提醒再次发起写调用达到升级次数', async () => {
  if (!world) throw new Error('world missing');
  // The host delivered the first reminder to the model (real delivery receipt) and the
  // model ignored it — no declaration. escalateAfterReminders: 1 means the next
  // unremediated trigger escalates to a block.
  if (world.lastResult !== undefined) deliverAdvisory(world, world.lastResult);
  world.lastResult = await world.gate(writeCall(world));
});

then('live 判决升级为拦截', () => {
  if (!world?.lastResult) throw new Error('no result');
  expect(world.lastResult.decision).toBe('deny');
});

when('该会话登记了有效的 verify 后再次发起写调用', async () => {
  if (!world) throw new Error('world missing');
  // Real owner path: the declaration file lives in <project>/.principles/modes/ and is
  // submitted through the real `pd mode declare` Commander parse.
  const modesDir = path.join(world.project, '.principles', 'modes');
  fs.mkdirSync(modesDir, { recursive: true });
  // ModeDeclarationV2: `decisionBasis` is required (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001
  // v0.4 §3); this journey is driven by the rule's verify obligation, not by a PD principle,
  // so the basis is an explicit empty principle list.
  fs.writeFileSync(path.join(modesDir, 'declare-verify.json'), JSON.stringify({
    version: 2,
    situation: { class: 'substantial', reason: 'bdd scenario: editing project source files' },
    mode: 'plan',
    acts: { verify: { checks: [{ what: 'unit tests', how: 'vitest', result: 'pass' }], gaps: [] } },
    decisionBasis: {
      principles: [],
      rationale: 'No PD principle applies; the live rule only requires verify before editing.',
    },
  }));
  await parsePd([
    'mode', 'declare',
    '--workspace', world.gov,
    '--project', world.project,
    '--session', world.session,
    '--file', '.principles/modes/declare-verify.json',
  ]);
  expect(world.lastExitCode ?? 0).toBe(0);
  world.lastResult = await world.gate(writeCall(world));
});

then('live 判决放行该次写调用', () => {
  if (!world?.lastResult) throw new Error('no result');
  expect(world.lastResult.decision).toBe('allow');
});

then('live 判决为拦截', () => {
  if (!world?.lastResult) throw new Error('no result');
  expect(world.lastResult.decision).toBe('deny');
});

when('该会话以理由申辩该规则', async () => {
  if (!world) throw new Error('world missing');
  await parsePd([
    'mode', 'waive',
    '--workspace', world.gov,
    '--project', world.project,
    '--session', world.session,
    '--rule', world.ruleId,
    '--reason', 'Only documentation changes in this session.',
  ]);
});

then('之后的写调用被放行', async () => {
  if (!world) throw new Error('world missing');
  expect(world.lastExitCode ?? 0).toBe(0);
  const result = await world.gate(writeCall(world));
  expect(result.decision).toBe('allow');
  world.lastResult = result;
});

when('该会话再次以理由申辩该规则', async () => {
  if (!world) throw new Error('world missing');
  await parsePd([
    'mode', 'waive',
    '--workspace', world.gov,
    '--project', world.project,
    '--session', world.session,
    '--rule', world.ruleId,
    '--reason', 'Second appeal beyond quota.',
  ]);
});

then('申辩因额度用完被拒绝', () => {
  expect(world?.lastExitCode).toBe(1);
});

then('本会话内已申辩规则的写调用仍被放行', async () => {
  if (!world) throw new Error('world missing');
  // Requirement 10.6 / Property 25: a waiver newer than the freshness base waives the
  // rule's unmet triggers; with session freshness the recorded waiver covers the rest
  // of the session. The exhausted quota blocks further waivers, not this coverage.
  const result = await world.gate(writeCall(world));
  expect(result.decision).toBe('allow');
  world.lastResult = result;
});

// ── scenario 3: the self-improvement chain, compressed ───────────────────────

given('两次 false_positive 标注已写入账本', async () => {
  if (!world) throw new Error('world missing');
  // "拦错了" applies to real blocks, not the preceding reminders. Use the same
  // delivery-confirmed escalation as scenario 1, with two independent sessions.
  for (const session of ['bdd-fp-a', 'bdd-fp-b']) {
    const reminderId = `bdd-fp-reminder-${session}`;
    const event: HostEvent = {
      kind: 'before_tool_call',
      context: { workspaceDir: world.gov, sessionId: session, toolName: 'edit_file', toolCallId: reminderId },
      rawPayload: { toolInput: { toolName: 'edit_file', params: { path: path.join(world.project, 'src/a.ts'), content: 'x' } } },
      source: 'test',
    };
    const reminder = await world.gate(event);
    expect(reminder.decision).toBe('allow');
    const ruleIds = liveAdvisoryRuleIdsOf(reminder);
    expect(ruleIds).toContain(world.ruleId);
    const receipt = confirmPolicyAdvisoryDelivered({
      workspaceDir: world.gov, projectWorkspacePath: world.project, hostKind: 'codex',
      hostSessionId: session, toolCallId: reminderId, ruleIds,
    });
    expect(receipt.ok).toBe(true);
    const blocked = await world.gate({
      ...event, context: { ...event.context, toolCallId: `bdd-fp-block-${session}` },
    });
    expect(blocked.decision).toBe('deny');
  }
  const decisions = world.connection.getDb().prepare(
    `SELECT decision_id FROM policy_decisions WHERE rule_id = ? AND mode = 'live' AND conclusion = 'block' ORDER BY rowid`,
  ).all(world.ruleId);
  for (const row of decisions) {
    if (typeof row !== 'object' || row === null || !('decision_id' in row) || typeof row.decision_id !== 'string') {
      throw new Error('policy_decisions row missing decision_id');
    }
  }
  // runtime-contract-exempt: ERR-001 rows shape-guarded above (test-only sqlite rows written by this scenario)
  const decisionRows = decisions as readonly { decision_id: string }[];
  expect(decisions.length).toBe(2);
  for (const row of decisionRows) {
    await parsePd([
      'rule', 'label', '--decision', row.decision_id, '--label', 'false_positive',
      '--note', 'edit_file already reviewed elsewhere', '--workspace', world.gov,
    ]);
    expect(world.lastExitCode ?? 0).toBe(0);
  }
  const cases: unknown = world.connection.getDb().prepare(`SELECT case_id FROM policy_label_cases`).all();
  if (!Array.isArray(cases)) throw new Error('expected array from policy_label_cases');
  expect(cases.length).toBe(2);
});

when('改进流程用桩模型产出缩窄触发器的候选版本', async () => {
  if (!world) throw new Error('world missing');
  const improved = {
    kind: 'revision',
    policy: { obligation: policyV2(ENFORCE_REMIND).obligation, trigger: { in: { fact: 'action.tool' }, list: { const: ['write_file'] } } },
    changeSummary: 'Narrow the trigger to write_file so edit_file no longer fires.',
    evidenceUsed: ['owner-labels'],
    suggestedEnforcement: null,
  };
  let runs = 0;
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation(() => {
    runs += 1;
    return Promise.resolve({ runId: `bdd-stub-${runs}`, runtimeKind: 'pi-ai', startedAt: new Date().toISOString() });
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation((runId: string) => (
    Promise.resolve({ runId, status: 'succeeded', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() })
  ));
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation((runId: string) => (
    Promise.resolve({ runId, payload: structuredClone(improved) })
  ));
  const outcome = await runInternalizationConsumerCycle(world.gov, {
    owner: 'test', logLabel: 'BDD',
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    emitEvent: () => undefined,
  }) as { ran: boolean; taskKind?: string };
  expect(outcome.ran).toBe(true);
  expect(outcome.taskKind).toBe('policy_refiner');
  const tasks = world.connection.getDb().prepare(
    `SELECT task_id, status, last_error, diagnostic_json FROM tasks WHERE task_kind = 'policy_refiner'`,
  ).all();
  for (const row of tasks) {
    if (typeof row !== 'object' || row === null || !('status' in row) || typeof row.status !== 'string') {
      throw new Error('tasks row missing status');
    }
  }
  // runtime-contract-exempt: ERR-001 rows shape-guarded above (test-only sqlite rows written by this scenario)
  const taskRows = tasks as readonly { task_id: string; status: string; last_error: string | null; diagnostic_json: string | null }[];
  expect(
    taskRows.map((task) => task.status),
    `refiner task diagnostics: ${taskRows.map((task) => `${task.status} ${task.last_error ?? ''} ${task.diagnostic_json ?? ''}`).join(' | ').slice(0, 3000)}`,
  ).toEqual(['succeeded']);
});

then('候选版本的持久化报告显示全部标注用例通过', () => {
  if (!world) throw new Error('world missing');
  const candidates = world.connection.getDb().prepare(
    `SELECT artifact_id, content_json FROM pi_artifacts WHERE artifact_id != ?`,
  ).all(world.artifactId);
  for (const row of candidates) {
    if (typeof row !== 'object' || row === null
      || !('artifact_id' in row) || typeof row.artifact_id !== 'string'
      || !('content_json' in row) || typeof row.content_json !== 'string') {
      throw new Error('pi_artifacts row missing artifact_id/content_json');
    }
  }
  // runtime-contract-exempt: ERR-001 rows shape-guarded above (test-only sqlite rows written by this scenario)
  const candidateRows = candidates as readonly { artifact_id: string; content_json: string }[];
  expect(candidateRows.length).toBe(1);
  const candidate = candidateRows[0];
  if (candidate === undefined) throw new Error('candidate missing');
  world.candidateArtifactId = candidate.artifact_id;
  const content = JSON.parse(candidate.content_json) as {
    generationReport?: { final?: { test?: { results: readonly { id: string; pass: boolean }[] } } };
  };
  const labeled = content.generationReport?.final?.test?.results.filter((r) => r.id.startsWith('label_')) ?? [];
  expect(labeled.length).toBe(2);
  expect(labeled.every((r) => r.pass)).toBe(true);
});

when('挑战者试跑完成且 Owner 通过真实 CLI 批准', async () => {
  if (!world) throw new Error('world missing');
  const sync = await syncPolicyChallengerCandidates(world.gov);
  expect(sync.started).toEqual([world.candidateArtifactId]);
  // 50 real gate judgments complete the trial budget.
  for (let index = 0; index < 50; index += 1) {
    await world.gate(writeCall(world));
  }
  const statusRow = world.connection.getDb().prepare(
    `SELECT activation_id FROM activations WHERE artifact_id = ? AND deactivated_at IS NULL`,
  ).get(world.candidateArtifactId ?? '') as { activation_id: string } | undefined;
  expect(statusRow).toBeDefined();
  await parsePd([
    'rule', 'challenger', 'approve',
    '--activation-id', statusRow?.activation_id ?? '',
    '--confirm',
    '--note', 'Trial complete; narrowed trigger is strictly better.',
    '--enforcement-start', 'remind',
    '--escalate-after-reminders', 'never',
    '--waiver-quota', '1',
    '--workspace', world.gov,
  ]);
  expect(world.lastExitCode ?? 0).toBe(0);
});

then('候选版本成为 live 且原始版本退役', () => {
  if (!world) throw new Error('world missing');
  const live = loadActivePolicies(world.connection).active
    .filter((policy) => policy.mode === 'live')
    .map((policy) => policy.artifactId);
  expect(live).toEqual([world.candidateArtifactId]);
  const v1 = world.connection.getDb().prepare(
    `SELECT deactivated_at FROM activations WHERE artifact_id = ?`,
  ).get(world.artifactId) as { deactivated_at: string | null } | undefined;
  expect(v1?.deactivated_at).not.toBeNull();
});

// ── SPEC §8.1 scenarios ─────────────────────────────────────────────────────

when('宿主仅在项目 modes 目录写入草稿 JSON 文件而未登记', () => {
  if (!world) throw new Error('world missing');
  const modesDir = path.join(world.project, '.principles', 'modes');
  fs.mkdirSync(modesDir, { recursive: true });
  fs.writeFileSync(path.join(modesDir, 'draft-verify.json'), JSON.stringify({
    version: 2,
    situation: { class: 'substantial', reason: 'draft only, not registered' },
    mode: 'plan',
    acts: { verify: { checks: [{ what: 'unit tests', how: 'vitest', result: 'pass' }], gaps: [] } },
    decisionBasis: {
      principles: [],
      rationale: 'Draft file left on disk without calling pd mode declare.',
    },
  }));
});

then('该会话不存在已登记的声明记录', () => {
  if (!world) throw new Error('world missing');
  const records = world.modeStore.listForSession('codex', world.project, world.session);
  expect(records).toEqual([]);
});

then('忽略提醒后再次发起写调用仍被拦截', async () => {
  if (!world) throw new Error('world missing');
  const first = await world.gate(writeCall(world));
  expect(first.decision).toBe('allow');
  deliverAdvisory(world, first);
  const second = await world.gate(writeCall(world));
  expect(second.decision).toBe('deny');
  world.lastResult = second;
});

when('宿主通过真实 CLI 提交无效的声明文件', async () => {
  if (!world) throw new Error('world missing');
  const modesDir = path.join(world.project, '.principles', 'modes');
  fs.mkdirSync(modesDir, { recursive: true });
  fs.writeFileSync(path.join(modesDir, 'invalid.json'), JSON.stringify({
    version: 2,
    situation: { class: 'substantial', reason: 'invalid declaration test' },
    mode: 'plan',
    acts: {},
    decisionBasis: { principles: [], rationale: 'Missing acts should be refused.' },
  }));
  await parsePd([
    'mode', 'declare',
    '--workspace', world.gov,
    '--project', world.project,
    '--session', world.session,
    '--file', '.principles/modes/invalid.json',
    '--json',
  ]);
});

then('CLI 返回结构化拒绝且退出码为 1', () => {
  if (!world) throw new Error('world missing');
  expect(world.lastExitCode).toBe(1);
  expect(world.lastStdout).toHaveLength(1);
  const parsed: unknown = JSON.parse(world.lastStdout?.[0] ?? '');
  expect(parsed).toMatchObject({
    status: 'refused',
    reason: 'declaration_schema_invalid',
  });
  expect(typeof (parsed as { nextAction?: unknown }).nextAction).toBe('string');
});

then('该会话的声明记录数量仍为 0', () => {
  if (!world) throw new Error('world missing');
  const records = world.modeStore.listForSession('codex', world.project, world.session);
  expect(records).toHaveLength(0);
});

when('宿主通过真实 CLI 登记有效的 verify 声明', async () => {
  if (!world) throw new Error('world missing');
  const modesDir = path.join(world.project, '.principles', 'modes');
  fs.mkdirSync(modesDir, { recursive: true });
  fs.writeFileSync(path.join(modesDir, 'register-then-act.json'), JSON.stringify({
    version: 2,
    situation: { class: 'substantial', reason: 'register before editing' },
    mode: 'plan',
    acts: { verify: { checks: [{ what: 'unit tests', how: 'vitest', result: 'pass' }], gaps: [] } },
    decisionBasis: {
      principles: [],
      rationale: 'Registering verify act before editing source files.',
    },
  }));
  await parsePd([
    'mode', 'declare',
    '--workspace', world.gov,
    '--project', world.project,
    '--session', world.session,
    '--file', '.principles/modes/register-then-act.json',
    '--json',
  ]);
});

then('CLI 返回已登记的修订号且可被查询到', async () => {
  if (!world) throw new Error('world missing');
  expect(world.lastExitCode ?? 0).toBe(0);
  expect(world.lastStdout).toHaveLength(1);
  const declared = JSON.parse(world.lastStdout?.[0] ?? '') as { status: string; revision: number };
  expect(declared.status).toBe('declared');
  expect(Number.isInteger(declared.revision) && declared.revision >= 1).toBe(true);
  world.declaredRevision = declared.revision;

  await parsePd(['mode', 'show', '--workspace', world.gov, '--session', world.session, '--json']);
  expect(world.lastExitCode ?? 0).toBe(0);
  expect(world.lastStdout).toHaveLength(1);
  const shown = JSON.parse(world.lastStdout?.[0] ?? '') as {
    status: string;
    sessions: { records: { revision: number; recordKind: string }[] }[];
  };
  expect(shown.status).toBe('ok');
  expect(shown.sessions.flatMap((s) => s.records)).toContainEqual(
    expect.objectContaining({ recordKind: 'declaration', revision: world.declaredRevision }),
  );
});

when('该会话随后发起写调用', async () => {
  if (!world) throw new Error('world missing');
  world.lastResult = await world.gate(writeCall(world));
});

when('宿主对项目内文件发起只读调用且未提交声明', async () => {
  if (!world) throw new Error('world missing');
  world.calls += 1;
  world.lastResult = await world.gate({
    kind: 'before_tool_call',
    context: { workspaceDir: world.gov, sessionId: world.session, toolName: 'read_file', toolCallId: `bdd-read-${world.calls}` },
    rawPayload: { toolInput: { toolName: 'read_file', params: { path: path.join(world.project, 'src/a.ts') } } },
    source: 'test',
  });
});

then('live 判决放行该次只读调用且不产生规则偏差记录', () => {
  if (!world?.lastResult) throw new Error('no result');
  expect(world.lastResult.decision).toBe('allow');
  const deviations = world.connection.getDb().prepare(
    `SELECT COUNT(*) AS count FROM policy_decisions WHERE rule_id = ? AND conclusion IN ('remind', 'block')`,
  ).get(world.ruleId) as { count: number };
  expect(deviations.count).toBe(0);
  const declarations = world.modeStore.listForSession('codex', world.project, world.session);
  expect(declarations).toHaveLength(0);
});

const featureText = fs.readFileSync(
  resolveFeaturePath('docs/specs/features/rule-policy/rule-policy-owner-journeys.feature'),
  'utf8',
);
defineFeature(featureText, registry);
