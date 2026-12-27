/**
 * Fixtures for the RuleHost gate's RulePolicyV2 integration tests: a hand-written policy,
 * the activation rows that arm it (activation + Owner decision carrying the digest and the
 * enforcement), and the host events that drive the gate.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import type { HostEvent } from '@principles/core/host';
import { SqliteDecisionLedgerStore, SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';

export const SESSION = 'policy-session-1';
export const LABEL = 'Verify before editing';

export type SeedAction = 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate' | 'code_tool_hook_challenger_activate';

export interface EnforcementSeed {
  start: 'observe' | 'remind' | 'block' | 'pushback';
  escalateAfterReminders: number | null;
  waiverQuota: number;
}

export interface PolicySeed {
  ruleId: string;
  action: SeedAction;
  /** The Owner's enforcement decision; null records no enforcement at all. */
  enforcement: EnforcementSeed | null;
  label?: string;
  appliesTo?: readonly string[];
  triggerKind?: 'write' | 'execute';
  factCatalogVersion?: number;
  customChecks?: readonly { id: string; act: string; question: string }[];
  /** Rewrites the artifact content BEFORE the Owner's digest is taken, so the digest still verifies. */
  rewriteContent?: (content: Record<string, unknown>) => Record<string, unknown>;
  /** Skips the approving Owner decision: the policy has no digest binding at all. */
  omitApproval?: boolean;
}

export interface Workspace {
  gov: string;
  project: string;
  connection: SqliteConnection;
  modeStore: SqliteModeDeclarationStore;
  ledger: SqliteDecisionLedgerStore;
}

export function createWorkspace(): Workspace {
  const gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-gate-'));
  const project = path.join(gov, 'project');
  fs.mkdirSync(project, { recursive: true });
  const connection = new SqliteConnection({ workspaceDir: gov });
  connection.getDb();
  return {
    gov,
    project,
    connection,
    modeStore: new SqliteModeDeclarationStore(connection),
    ledger: new SqliteDecisionLedgerStore(connection),
  };
}

export function removeWorkspace(workspace: Workspace): void {
  workspace.connection.close();
  fs.rmSync(workspace.gov, { recursive: true, force: true });
}

/** A valid hand-written policy: when the call is of `kind`, the host must have verified first. */
export function handWrittenPolicy(seed: Pick<PolicySeed, 'label' | 'appliesTo' | 'triggerKind' | 'customChecks'>): Record<string, unknown> {
  const kind = seed.triggerKind ?? 'write';
  const other = kind === 'write' ? 'read' : 'write';
  return {
    version: 2,
    principleId: 'P-HAND-1',
    appliesTo: seed.appliesTo ?? [kind],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: kind } },
    obligation: {
      label: seed.label ?? LABEL,
      acts: ['verify'],
      customChecks: seed.customChecks ?? [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': kind }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': kind }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'another typical call', facts: { 'action.kind': kind }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'an unrelated call', facts: { 'action.kind': other }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'another unrelated call', facts: { 'action.kind': other }, expect: 'no_trigger' },
    ],
  };
}

function artifactRow(artifactId: string, ruleId: string, contentJson: string): PiArtifactRow {
  return {
    artifact_id: artifactId,
    artifact_kind: 'rule',
    source_task_id: `task-${artifactId}`,
    source_principle_id: 'P-HAND-1',
    source_rule_id: ruleId,
    lineage_artifact_ids: '[]',
    validation_status: 'validated',
    content_json: contentJson,
    created_at: '2026-12-05T00:00:00.000Z',
    updated_at: '2026-12-05T00:00:00.000Z',
  };
}

function insertArtifact(connection: SqliteConnection, row: PiArtifactRow): void {
  connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
}

function insertDecision(connection: SqliteConnection, input: { activationId: string; artifactId: string; digest: string; enforcement: EnforcementSeed | null; action: SeedAction }): void {
  if (input.action === 'code_tool_hook_challenger_activate') {
    connection.getDb().prepare(`
      INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
        decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
      ) VALUES (?, 'activation', ?, ?, ?, ?, 'continue_observing', 'system_safety', NULL, 'system', NULL, 'rule-policy-challenger-trial-v1', 'policy_challenger_trial_start', ?)
    `).run(`dec-${input.activationId}`, input.activationId, input.artifactId, input.digest, input.enforcement === null ? null : JSON.stringify(input.enforcement), '2026-12-05T00:00:01.000Z');
    return;
  }
  // A shadow activation is bound by the row the production approval path writes
  // (continue_observing / initial_shadow_approval, see
  // production-rulehost-gate-shadow-owner-approval.test.ts which drives the real
  // write path). A live activation is bound by the promotion decision.
  const shadow = input.action === 'code_tool_hook_shadow_activate';
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', ?, ?)
  `).run(`dec-${input.activationId}`, input.activationId, input.artifactId, input.digest, input.enforcement === null ? null : JSON.stringify(input.enforcement),
    shadow ? 'continue_observing' : 'promote_live', shadow ? 'initial_shadow_approval' : 'test_policy_gate', '2026-12-05T00:00:01.000Z');
}

async function activate(connection: SqliteConnection, input: { activationId: string; artifactId: string; ruleId: string; action: SeedAction }): Promise<void> {
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId: input.activationId,
    idempotencyKey: `${input.artifactId}::code_tool_hook`,
    artifactId: input.artifactId,
    channel: 'code_tool_hook',
    action: input.action,
    targetRef: `impl://${input.ruleId}`,
    activatedAt: new Date().toISOString(),
    deactivatedAt: null,
  });
}

/**
 * Test-only SHORTCUT that pre-seeds the activation AND its approving decision row so a gate test can
 * start from "an Owner-approved rule exists". It does NOT prove the production approval path writes
 * that row (the original defect hid behind exactly this shortcut). Whether approval → shadow produces
 * an evaluable rule is covered only by production-rulehost-gate-shadow-owner-approval.test.ts.
 */
export async function seedPolicy(connection: SqliteConnection, seed: PolicySeed): Promise<{ artifactId: string; activationId: string }> {
  const artifactId = `art-${seed.ruleId}`;
  const activationId = `act-${seed.ruleId}`;
  const content = {
    ruleId: seed.ruleId,
    rulePolicy: handWrittenPolicy(seed),
    factCatalogVersion: seed.factCatalogVersion ?? 1,
    actRegistryVersion: 1,
  };
  const row = artifactRow(artifactId, seed.ruleId, JSON.stringify(seed.rewriteContent === undefined ? content : seed.rewriteContent(content)));
  insertArtifact(connection, row);
  await activate(connection, { activationId, artifactId, ruleId: seed.ruleId, action: seed.action });
  if (seed.omitApproval === true) return { artifactId, activationId };
  insertDecision(connection, { activationId, artifactId, digest: computeArtifactDigest(mapPiArtifactRow(row)), enforcement: seed.enforcement, action: seed.action });
  return { artifactId, activationId };
}

/** Arms a historical implementationCode row. It must never execute; tests use it only to prove read-only retirement behavior. */
export async function seedCodeRule(connection: SqliteConnection, seed: string | { ruleId: string; implementationCode?: string }): Promise<void> {
  const ruleId = typeof seed === 'string' ? seed : seed.ruleId;
  const implementationCode = typeof seed === 'string'
    ? 'function evaluate(){ return { decision: "allow", matched: false, reason: "ok" }; }'
    : seed.implementationCode ?? 'function evaluate(){ return { decision: "allow", matched: false, reason: "ok" }; }';
  const artifactId = `art-${ruleId}`;
  const activationId = `act-${ruleId}`;
  const row = artifactRow(artifactId, ruleId, JSON.stringify({ principleId: 'P-HAND-1', ruleId, implementationCode }));
  insertArtifact(connection, row);
  await activate(connection, { activationId, artifactId, ruleId, action: 'code_tool_hook_live_activate' });
  insertDecision(connection, { activationId, artifactId, digest: computeArtifactDigest(mapPiArtifactRow(row)), enforcement: null, action: 'code_tool_hook_live_activate' });
}

let nextFixtureToolCall = 1;

export function writeEvent(workspace: Workspace, file = 'src/a.ts', sessionId = SESSION, toolCallId = `fixture-call-${nextFixtureToolCall++}`): HostEvent {
  const target = path.join(workspace.project, ...file.split('/'));
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: workspace.gov, sessionId, toolName: 'write_file', toolCallId },
    rawPayload: { toolInput: { toolName: 'write_file', params: { path: target, content: 'x' } } },
    source: 'test',
  };
}

export function bashEvent(workspace: Workspace, command: string, toolCallId = `fixture-bash-${nextFixtureToolCall++}`): HostEvent {
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName: 'bash', toolCallId },
    rawPayload: { toolInput: { toolName: 'bash', params: { command } } },
    source: 'test',
  };
}

/** Records a valid `verify` declaration, which satisfies the hand-written policy's obligation. */
export function declareVerify(workspace: Workspace): void {
  workspace.modeStore.declare({
    hostKind: 'codex',
    projectWorkspacePath: workspace.project,
    hostSessionId: SESSION,
    declaration: {
      version: 2,
      situation: { class: 'substantial', reason: 'testing the gate' },
      mode: 'plan',
      acts: { verify: { checks: [{ what: 'unit tests', how: 'vitest', result: 'pass' }], gaps: [] } },
      decisionBasis: { principles: [], rationale: 'Testing the production gate with a verify declaration.' },
    },
    requiredCustomCheckIds: undefined,
    now: new Date(),
  });
}

export function waiveRule(workspace: Workspace, ruleId: string): void {
  workspace.modeStore.waive({
    hostKind: 'codex',
    projectWorkspacePath: workspace.project,
    hostSessionId: SESSION,
    waiver: { ruleId, reason: 'This rule does not apply because only documents change here.' },
    now: new Date(),
  });
}

function stringColumn(row: object, column: string): string {
  const value: unknown = Reflect.get(row, column);
  if (typeof value !== 'string') throw new Error(`artifact column ${column} is not a string`);
  return value;
}
function readArtifactRow(connection: SqliteConnection, ruleId: string): PiArtifactRow {
  const row: unknown = connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(`art-${ruleId}`);
  if (typeof row !== 'object' || row === null) throw new Error(`no artifact for ${ruleId}`);
  return {
    artifact_id: stringColumn(row, 'artifact_id'),
    artifact_kind: stringColumn(row, 'artifact_kind'),
    source_task_id: stringColumn(row, 'source_task_id'),
    source_principle_id: stringColumn(row, 'source_principle_id'),
    source_rule_id: stringColumn(row, 'source_rule_id'),
    lineage_artifact_ids: stringColumn(row, 'lineage_artifact_ids'),
    validation_status: stringColumn(row, 'validation_status'),
    content_json: stringColumn(row, 'content_json'),
    created_at: stringColumn(row, 'created_at'),
    updated_at: stringColumn(row, 'updated_at'),
  };
}
/** Changes one byte of the stored artifact without re-approving it: a post-approval tamper. */
export function tamperArtifactByte(connection: SqliteConnection, ruleId: string, edit: { position: number; replacement: string }): void {
  const { position, replacement } = edit;
  const content = readArtifactRow(connection, ruleId).content_json;
  const index = position % content.length;
  const next = replacement === content[index] ? String.fromCharCode(replacement.charCodeAt(0) + 1) : replacement;
  connection.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?').run(`${content.slice(0, index)}${next}${content.slice(index + 1)}`, `art-${ruleId}`);
}
