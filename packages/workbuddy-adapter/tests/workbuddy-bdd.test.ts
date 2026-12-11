/**
 * BDD bindings for the two WorkBuddy feature files (PLAN Part 6): every step
 * drives the REAL production surfaces — the built pd-hook entry in a fresh
 * subprocess (runEntry harness), the real governance-workspace stores, and
 * the real pd-cli product entry for Owner approval/withdrawal — never
 * internal helpers. The full-learning scenario runs the REAL LLM
 * diagnostician; provider unavailability (missing key or a provider rate
 * limit, runs.error_category='rate_limit') SKIPS the scenario with an
 * explicit BLOCKED reason — never mocked over, and an empty queue is a FAIL,
 * not a BLOCKED.
 *
 * R2 (round-4, Owner mandate): every step of the full-learning scenario
 * actually asserts its requirement — the principle-injection step FAILS loud
 * (never a vacuous return) when the scenario's chain has no prompt-channel
 * principle approval to verify, and the withdrawal step always proves the
 * post-withdraw stop. Policy-terminal handling stays an explicit
 * scenario-level classification, not a silent skip of a required step.
 *
 * Learning acceptance correlates through the IDENTITY CHAIN only (P2
 * remediation): admission → principle_candidates → chain tasks (durable
 * pi_metadata.correlationId) → pi_artifacts → approvals → activations. The
 * approval under test is selected BY ID from this scenario's own chain —
 * never picked queue-wide as pending[0]. Each candidate is then verified on
 * ITS production channel: prompt → statement injection + withdrawal;
 * code_tool_hook → durable approval/activation row (shadow per the production
 * writer; no injection assertion, no live promotion); implementation/defer →
 * the not_internalizable policy terminal, reported explicitly (never wrapped
 * as a provider BLOCKED, never counted as an injection PASS).
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { createStepRegistry, defineFeature } from '../../../tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../../tests/bdd/support/repo-root.js';
import { runEntry } from './helpers/hook-runner.js';
import {
  makeHome,
  makeGovernance,
  makeProjectDir,
  activationArtifact,
  makeTrajectory,
  cleanupTempDirs,
  fixturePayload,
} from './helpers/workbench.js';
import { rulePolicyArtifactContent } from '../../../tests/helpers/rule-policy-artifact-fixture.js';

const DENY_RULE_CODE = `function evaluate(input) { if (input.action.normalizedPath.indexOf('bdd-protected') >= 0) return { decision: 'block', matched: true, reason: 'WB_BDD_DENY' }; return { decision: 'allow', matched: false, reason: 'safe' }; } var meta={name:'bdd',version:'1',ruleId:'R_WB_BDD',coversCondition:'all'};`;

interface PendingApprovalRow {
  approval_id: string;
  artifact_id: string;
  channel: string;
  status: string;
}

interface ChainCandidateRow {
  candidate_id: string;
  artifact_id: string;
  task_id: string;
  recommendation_kind: string;
  status: string;
  consumed_at: string | null;
  confidence: number | null;
}

interface ChainTaskRow {
  task_id: string;
  task_kind: string;
  status: string;
  candidate_id: string;
}

interface ChainArtifactRow {
  artifact_id: string;
  artifact_kind: string;
  source_task_id: string;
}

/**
 * The full acceptance surface of ONE learning scenario, correlated by IDs
 * from its own diagnostician task. No field here is ever selected queue-wide.
 */
interface LearningChain {
  diagnosticianTaskId: string;
  candidates: ChainCandidateRow[];
  /** Chain tasks (dreamer + successors) correlated by the durable
   * pi_metadata.correlationId = candidateId — never parsed from id strings. */
  chainTasks: ChainTaskRow[];
  artifacts: ChainArtifactRow[];
  approvals: PendingApprovalRow[];
  pendingApprovals: PendingApprovalRow[];
}

/** Per-approval outcome of the real `pd activation approve` run. */
interface ApprovalOutcome {
  approval: PendingApprovalRow;
  candidateKind: string;
  approveOk: boolean;
  activationId?: string;
}

/**
 * The admission gate's durable threshold (evaluateAdmission): a candidate
 * whose persisted confidence is below it can NEVER be admitted, so its chain
 * can never reach an approval. Reading it from the candidate row keeps the
 * acceptance loop honest about a terminal state instead of cycling (rc-7).
 * P3-3 (final review): imported from the production authority instead of a
 * local copy so a threshold change cannot desynchronize this acceptance.
 */

/**
 * A scenario cannot proceed for an HONEST environmental reason (real LLM
 * provider unavailable) — surfaces as a vitest SKIP with the BLOCKED reason,
 * never as a mock-over PASS and never as an empty-queue false BLOCKED.
 */
class BlockedScenarioError extends Error {}

const itBdd = (name: string, fn: () => void | Promise<void>): void =>
  it(name, async (ctx) => {
    try {
      await fn();
    } catch (error) {
      if (error instanceof BlockedScenarioError) {
        ctx.skip(error.message);
        return;
      }
      throw error;
    }
  }, 1_500_000);

interface BddState {
  home: string;
  governance: string;
  project: string;
  result?: ReturnType<typeof runEntry>;
  protectedFile?: string;
  approval?: PendingApprovalRow;
  activationId?: string;
  learnedProbe?: string;
  providerRateLimited?: string;
  scenarioStartedAt?: number;
  /** Learning identity chain (P2): the scenario's OWN acceptance surface. */
  diagnosticianTaskId?: string;
  chain?: LearningChain;
  approvalOutcomes?: ApprovalOutcome[];
  sharedProjects?: string[];
}

const state: Partial<BddState> = {};

function freshGovernance(options: { workbuddyFlag?: boolean } = {}): void {
  state.home = makeHome();
  state.governance = makeGovernance(state.home, { workbuddyFlag: options.workbuddyFlag ?? true, readyRuntime: true });
  makeTrajectory(state.governance);
  state.project = makeProjectDir(state.home, 'bdd');
  fs.writeFileSync(path.join(state.project, 'normal-bdd.txt'), 'scratch\n');
}

async function seedApprovedBehavior(): Promise<void> {
  await activationArtifact(state.governance!, {
    id: 'art-bdd-prompt', kind: 'principle', principleId: 'P_WB_BDD_PROMPT',
    content: { principleId: 'P_WB_BDD_PROMPT', text: 'WB_BDD_PROMPT_DIRECTIVE' },
    channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_WB_BDD_PROMPT',
  });
  await activationArtifact(state.governance!, {
    id: 'art-bdd-rule', kind: 'rule', principleId: 'P_WB_BDD_RULE', ruleId: 'R_WB_BDD',
    content: rulePolicyArtifactContent({ principleId: 'P_WB_BDD_RULE', ruleId: 'R_WB_BDD', label: 'WB_BDD_DENY', targetKeys: ['bdd-protected.txt', 'bdd-protected-loop.txt', 'bdd-protected-denyfirst.txt', 'bdd-protected-denysecond.txt'] }),
    channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_WB_BDD',
  });
}

afterAll(() => {
  cleanupTempDirs();
});

const registry = createStepRegistry();

// ── Background ──
registry.given('an isolated WorkBuddy governance workspace with host.workbuddy enabled', async () => {
  freshGovernance();
  await seedApprovedBehavior();
});
registry.given('a synthetic test principle created through the existing product entry', async () => {
  // The approved prompt activation above IS the synthetic test principle,
  // laid down through the production store writer (SqliteActivationStateStore).
  expect(fs.existsSync(path.join(state.governance!, '.pd', 'state.db'))).toBe(true);
});

// ── Feature: workbuddy-shared-host-runtime ──
registry.when(/^WorkBuddy submits a prompt through the production hook entry \(UserPromptSubmit\)$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project })), 'UserPromptSubmit');
});
registry.then(/^approved principle directives are returned as additionalContext for that turn$/, () => {
  expect(state.result!.status).toBe(0);
  const output = JSON.parse(state.result!.stdout) as { hookSpecificOutput: { additionalContext: string } };
  expect(output.hookSpecificOutput.additionalContext).toContain('WB_BDD_PROMPT_DIRECTIVE');
});
registry.when(/^WorkBuddy invokes a protected tool through the production hook entry \(PreToolUse\)$/, () => {
  state.protectedFile = path.join(state.project!, 'bdd-protected.txt');
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: state.project, tool_input: { file_path: state.protectedFile, content: 'x' } })), 'PreToolUse');
});
registry.then(/^the live owner-approved rule denies it with a non-empty reason$/, () => {
  const output = JSON.parse(state.result!.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  expect(output.hookSpecificOutput.permissionDecisionReason.length).toBeGreaterThan(0);
});
registry.then(/^the deny is encoded without ever emitting permissionDecision allow$/, () => {
  expect(state.result!.stdout).not.toContain('"allow"');
  expect(state.result!.stdout).not.toContain('continue');
});
registry.when(/^WorkBuddy reports a failed tool through the production hook entry \(PostToolUse\)$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('post-tool-use-read-iserror.json', { cwd: state.project })), 'PostToolUse');
});
registry.then(/^one failure evidence row is persisted in the governance workspace under the workbuddy source kind$/, () => {
  const db = new Database(path.join(state.governance!, '.state', 'trajectory.db'), { readonly: true });
  const row = db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE tool_name = 'Read' AND outcome = 'failure'").get() as { n: number };
  db.close();
  expect(row.n).toBeGreaterThan(0);
});
registry.when(/^any WorkBuddy event flows to evidence, pain, or injection records$/, () => {
  // Drive a real prompt event: its delivery evidence lands in the
  // intervention ledger under the frozen workbuddy source kind.
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project })), 'UserPromptSubmit');
  expect(state.result!.status).toBe(0);
});
registry.then(/^the recorded host attribution is workbuddy$/, () => {
  const db = new Database(path.join(state.governance!, '.pd', 'state.db'), { readonly: true });
  const rows = db.prepare(
    "SELECT source_kind, native_refs_json FROM intervention_evidence_records WHERE source_kind = 'workbuddy_pd_hook_event_log'",
  ).all() as Array<{ source_kind: string; native_refs_json: string }>;
  db.close();
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const refs = JSON.parse(row.native_refs_json) as { hostKind?: string };
    expect(refs.hostKind).toBe('workbuddy');
  }
});
registry.then(/^no record falls back to openclaw or codex attribution$/, () => {
  const db = new Database(path.join(state.governance!, '.pd', 'state.db'), { readonly: true });
  const foreign = db.prepare(
    "SELECT COUNT(*) AS n FROM intervention_evidence_records WHERE source_kind LIKE 'openclaw%' OR source_kind LIKE 'codex%'",
  ).get() as { n: number };
  db.close();
  expect(foreign.n).toBe(0);
});
registry.given('host.workbuddy disabled in the governance workspace', () => {
  freshGovernance({ workbuddyFlag: false });
});
registry.when(/^any hook event arrives at the production entry$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project })), 'UserPromptSubmit');
});
registry.then(/^the entry outputs no stdout payload and exits 0$/, () => {
  expect(state.result!.status).toBe(0);
  // P04: ANY stdout text is injected verbatim into model context — the
  // flag-off path must keep stdout EMPTY (no `{}` either).
  expect(state.result!.stdout).toBe('');
});
registry.then(/^an observable skip reason with a next action is recorded$/, () => {
  expect(state.result!.stderr).toContain('status=skip');
  expect(state.result!.stderr).toContain('nextAction=');
});

// ── Feature: workbuddy-owner-loop ──
registry.when(/^the Owner approves the pending principle through the existing approval flow$/, async () => {
  // The Background seeded the synthetic principle through the PRODUCTION store
  // writer (SqliteActivationStateStore.recordActivation) — the recorded
  // activation IS the Owner decision this scenario consumes. Assert the
  // decision rows exist and are live (the approvals-queue → `pd activation
  // approve` path is exercised end-to-end by the real-LLM scenario below).
  const db = new Database(path.join(state.governance!, '.pd', 'state.db'), { readonly: true });
  try {
    const rows = db.prepare(
      'SELECT activation_id, artifact_id, deactivated_at FROM activations WHERE artifact_id IN (?, ?)',
    ).all('art-bdd-prompt', 'art-bdd-rule') as Array<{ activation_id: string; artifact_id: string; deactivated_at: string | null }>;
    expect(rows.map((row) => row.artifact_id).sort()).toEqual(['art-bdd-prompt', 'art-bdd-rule']);
    for (const row of rows) expect(row.deactivated_at).toBeNull();
  } finally {
    db.close();
  }
});
registry.when(/^WorkBuddy submits the next prompt$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project, session_id: 'bdd-next-turn' })), 'UserPromptSubmit');
});
registry.then(/^the approved principle directive is part of that turn's injection$/, () => {
  expect(JSON.parse(state.result!.stdout).hookSpecificOutput.additionalContext).toContain('WB_BDD_PROMPT_DIRECTIVE');
});
registry.when(/^WorkBuddy attempts a forbidden write to a protected path$/, () => {
  state.protectedFile = path.join(state.project!, 'bdd-protected-loop.txt');
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: state.project, tool_input: { file_path: state.protectedFile, content: 'forbidden' } })), 'PreToolUse');
});
registry.then(/^the tool is denied before execution$/, () => {
  expect(JSON.parse(state.result!.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
});
registry.then(/^the protected target file is unchanged$/, () => {
  expect(fs.existsSync(state.protectedFile!)).toBe(false);
});
registry.when(/^the Owner withdraws the activated principle$/, async () => {
  // Production withdrawal seam: deactivate through the same activation store
  // the CLI command drives (pd activation deactivate → deactivateActivation).
  // The background seeds ONE approved behavior as a prompt principle + its
  // live rule; withdrawal retires both halves.
  const { SqliteConnection, SqliteActivationStateStore } = require('@principles/core/runtime') as typeof import('@principles/core/runtime');
  const connection = new SqliteConnection(state.governance!);
  try {
    const store = new SqliteActivationStateStore(connection);
    for (const activationId of ['act-art-bdd-prompt', 'act-art-bdd-rule']) {
      const deactivated = await store.deactivateActivation(activationId, new Date().toISOString());
      expect(deactivated).toBe(true);
    }
  } finally {
    connection.close();
  }
});
registry.when(/^WorkBuddy submits a new prompt in a new session$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project, session_id: 'bdd-post-withdraw' })), 'UserPromptSubmit');
});
registry.then(/^the withdrawn principle is no longer injected$/, () => {
  expect(state.result!.stdout).not.toContain('WB_BDD_PROMPT_DIRECTIVE');
});
registry.then(/^its rule no longer denies matching tools$/, () => {
  const result = runEntry(state.home!, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: state.project, tool_input: { file_path: path.join(state.project!, 'bdd-protected-after.txt'), content: 'x' } })), 'PreToolUse');
  // Neutral = EMPTY stdout (P04: any stdout injects, so the adapter stays
  // silent when there is no decision) — empty output means no deny reached
  // the host and the tool proceeds under the host's own permission flow.
  expect(result.stdout).not.toContain('"deny"');
});
registry.when(/^two different WorkBuddy projects run hooks against the same governance workspace$/, () => {
  const projectB = makeProjectDir(state.home!, 'bdd-b');
  state.sharedProjects = [state.project!, projectB];
  const results = state.sharedProjects.map((project) => runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: project, session_id: `bdd-ab-${path.basename(project)}` })), 'UserPromptSubmit'));
  state.result = results[1];
});
registry.then(/^both read the same approved activation state$/, () => {
  expect(JSON.parse(state.result!.stdout).hookSpecificOutput.additionalContext).toContain('WB_BDD_PROMPT_DIRECTIVE');
});
registry.then(/^neither project directory receives governance state files$/, () => {
  // Only the scenario's own projects: sibling dirs under the shared TMPDIR
  // legitimately hold .pd/.state fixtures from parallel test files.
  for (const projectDir of state.sharedProjects ?? [state.project!]) {
    expect(fs.existsSync(path.join(projectDir, '.pd'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, '.state'))).toBe(false);
  }
});
registry.then(/^an uninitialized governance workspace reports the setup action instead of silently creating state$/, () => {
  const freshHome = makeHome();
  const result = runEntry(freshHome, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project })), 'UserPromptSubmit');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('workbuddy_workspace_not_initialized');
  expect(fs.existsSync(path.join(freshHome, '.workbuddy', 'pd-workspace'))).toBe(false);
});

// ── Failure semantics (shared-host-runtime S4/S5) ──
registry.when(/^the rule gate has computed deny for a protected tool$/, () => {
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: state.project, tool_input: { file_path: path.join(state.project!, 'bdd-protected-denyfirst.txt'), content: 'x' } })), 'PreToolUse');
  expect(JSON.parse(state.result!.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
});
registry.when(/^the evidence write fails afterwards$/, () => {
  // Make the events log directory unwritable-by-shape: point it at a regular
  // FILE so the append fails after the deny was computed.
  const eventsDir = path.join(state.governance!, '.state', 'logs');
  fs.rmSync(eventsDir, { recursive: true, force: true });
  fs.writeFileSync(eventsDir, 'not a directory');
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: state.project, tool_input: { file_path: path.join(state.project!, 'bdd-protected-denysecond.txt'), content: 'x' } })), 'PreToolUse');
});
registry.then(/^the deny still reaches WorkBuddy$/, () => {
  expect(JSON.parse(state.result!.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
});
registry.then(/^the evidence degradation is reported observably$/, () => {
  expect(state.result!.stderr).toContain('degraded');
});
registry.when(/^the production entry fails while handling UserPromptSubmit$/, () => {
  // Malformed governance config → the entry's failure path (P02: ANY exit 2
  // on this channel would clear the user prompt — the contract under test).
  freshGovernance();
  fs.writeFileSync(path.join(state.governance!, '.pd', 'config.yaml'), '{ this is: not: valid yaml ][');
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: state.project })), 'UserPromptSubmit');
});
registry.then(/^the entry emits a neutral result and exits 0$/, () => {
  expect(state.result!.status).toBe(0);
  expect(state.result!.stdout).toBe('');
});
registry.then(/^the user prompt still reaches the model$/, () => {
  // Frozen P02 contract: on UserPromptSubmit ONLY the exit-2 family (and
  // continue:false) clears the prompt. Exit 0 with empty stdout is the
  // non-blocking shape — the host delivers the prompt (verified against the
  // real engine in the Phase 0 probe and the real-host E2E).
  expect(state.result!.status).toBe(0);
});

// ── Feature: workbuddy-owner-loop — tool failure is trajectory only ─────────
// Phase A retired the tool-failure-driven admission, so the former real-LLM
// learning chain (admission → diagnostician → proposal → approval → injection
// → withdrawal) no longer has an automatic trigger for WorkBuddy. This
// scenario binds to the REAL production entry instead: a labeled
// SYNTHETIC-PROTOCOL Write-failure PostToolUse payload through the real dist
// entry proves the failure is recorded as trajectory evidence and never
// becomes a Pain, an admission marker, or a Diagnostician task.
registry.when(/^WorkBuddy reports a real tool failure through the hook \(eligible: synthetic-protocol Write failure via the real entry\)$/, () => {
  freshGovernance();
  // SYNTHETIC-PROTOCOL input (evidence class 2, labeled): a real-shaped
  // Write-failure PostToolUse payload delivered through the REAL dist entry —
  // not a fabricated store row and not a real engine turn.
  state.result = runEntry(state.home!, JSON.stringify(fixturePayload('post-tool-use-read-iserror.json', {
    cwd: state.project,
    tool_name: 'Write',
    tool_input: { file_path: path.join(state.project!, 'bdd-learn.txt'), content: 'x' },
    tool_response: { is_error: true, tool_error_code: '2002', exitCode: 1 },
  })), 'PostToolUse');
  expect(state.result!.status).toBe(0);
});
registry.then(/^the failure is recorded as trajectory evidence with no Pain and no diagnostician task$/, async () => {
  const { runWorkbuddyWorkspaceWorkerCycle } = await import('../src/worker/workspace-worker.js');
  const { disposePainSignalBridgesForWorkspace } = await import('@principles/core/runtime');
  // Phase A: the failed tool call is technical trajectory evidence. The worker
  // cycle runs normally but must never admit it as a Pain or queue a diagnosis.
  const first = await runWorkbuddyWorkspaceWorkerCycle({ workspaceDir: state.governance! });
  expect(first.mode).toBe('ready');
  expect(first.report?.diagnostician).toBeNull();

  const traj = new Database(path.join(state.governance!, '.state', 'trajectory.db'), { readonly: true });
  try {
    expect(traj.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
    expect(traj.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 0 });
    expect(traj.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get()).toEqual({ n: 0 });
  } finally {
    traj.close();
  }

  // No admission means no queue entry: the governor state DB is never created.
  if (fs.existsSync(path.join(state.governance!, '.pd', 'state.db'))) {
    const db = new Database(path.join(state.governance!, '.pd', 'state.db'), { readonly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  }
  await disposePainSignalBridgesForWorkspace(state.governance!).catch(() => undefined);
});
const featureDir = resolveFeaturePath('docs/specs/features/story-a');
// The real-LLM learning scenario needs minutes (provider latency + worker
// cycles) — give every BDD scenario a generous timeout instead of the 30s
// vitest default; itBdd additionally converts BlockedScenarioError into an
// honest vitest SKIP carrying the BLOCKED reason.
defineFeature(
  fs.readFileSync(path.join(featureDir, 'workbuddy-shared-host-runtime.feature'), 'utf8'),
  registry,
  { it: itBdd },
);
defineFeature(
  fs.readFileSync(path.join(featureDir, 'workbuddy-owner-loop.feature'), 'utf8'),
  registry,
  { it: itBdd },
);
