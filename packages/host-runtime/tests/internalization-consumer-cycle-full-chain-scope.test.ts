import { seedLedgerFixture } from "./sqlite-ledger-fixture.js";
/**
 * `internalization_full_chain` — REAL consumer-cycle config composition
 * regression tests.
 *
 * The flag is a core flag, default ON (registry truth:
 * feature-flag-contract.ts DEFAULT_FEATURE_FLAGS). Composition contract:
 *
 *   explicit `enabled: false`  → scan scope reverts to dreamer-only
 *                                (DEFAULT_CONSUMER_RUNNER_KINDS);
 *   entry absent / features:{} → registry default ON applies → the scan
 *                                covers the full chain
 *                                (FULL_CHAIN_CONSUMER_RUNNER_KINDS:
 *                                dreamer…rollout_reviewer).
 *
 * Every sibling consumer-cycle test pins the flag explicitly ON, so neither
 * composition path had real-cycle coverage: a regression that flipped the
 * absent-entry fallback to OFF (or ignored the explicit override) would have
 * stayed green everywhere. These tests drive the REAL
 * `runInternalizationConsumerCycle` against a real workspace state.db; only
 * the runner LLM boundary is doubled (each runner marks its task succeeded),
 * exactly like the sibling fairness/per-agent-profile tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRuntimeStateHandle,
  createRecoverySweepService,
  createPITaskDiagnosticJson,
  SqliteConnection,
  DreamerRunner,
  OwnerBriefRunner,
  PhilosopherRunner,
  ScribeRunner,
  PolicyRefinerRunner,
  getDefaultPdConfig,
  type RuntimeStateManager,
  type PdConfig,
  type PDTaskStatus,
} from '@principles/core/runtime';
import { runInternalizationConsumerCycle } from '../src/internalization-consumer-cycle.js';
import { readOwnerBrief, scanOwnerBriefs } from '../src/owner-brief.js';
import { completeTaskAsFencedOwner } from './fixtures/fenced-task-completion.js';
import { seedPolicy } from './helpers/rule-policy-gate-fixture.js';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';

const dirs: string[] = [];

function makeWorkspace(mutateFeatures: (config: PdConfig) => void): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cycle-fullchain-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  mutateFeatures(config);
  // Same ready-profile declaration as the sibling cycle tests: the shipped
  // default pi-ai profile is deliberately needs_setup, and these tests are
  // about scan-scope composition, not setup.
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'base-prov', model: 'base-model', apiKeyEnv: 'BASE_KEY',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  return root;
}

async function withState<T>(workspaceDir: string, fn: (sm: RuntimeStateManager) => Promise<T>): Promise<T> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
  try {
    return await fn(handle.stateManager);
  } finally {
    await handle.close();
  }
}

async function seedTask(workspaceDir: string, taskId: string, taskKind: string, status: PDTaskStatus, deps: string[]): Promise<void> {
  await withState(workspaceDir, async (sm) => {
    await sm.createTask({
      taskId,
      taskKind,
      status,
      attemptCount: status === 'succeeded' ? 1 : 0,
      maxAttempts: 3,
      ...(status === 'succeeded' ? { resultRef: `${taskKind}://seed` } : {}),
      diagnosticJson: createPITaskDiagnosticJson({
        dependencyTaskIds: deps,
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
        correlationId: 'corr-scope',
        parentTaskId: deps[0],
      }),
    });
  });
}

// Structural runner-class type: every peer runner implements run(taskId).
function markSucceeded(runner: { prototype: { run: (taskId: string) => Promise<unknown> } }): void {
  vi.spyOn(runner.prototype, 'run').mockImplementation(async function (this: { stateManager: RuntimeStateManager }, taskId: string) {
    await completeTaskAsFencedOwner(this.stateManager, taskId, 'test://run');
    return { status: 'succeeded', taskId, attemptCount: 1 } as never;
  });
}

let logger: { info: () => void; warn: () => void; error: () => void };

beforeEach(() => {
  process.env.BASE_KEY = 'test-key';
  logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  // The runner boundary is the only doubled seam; every stage succeeds.
  markSucceeded(DreamerRunner);
  markSucceeded(PhilosopherRunner);
  markSucceeded(ScribeRunner);
  markSucceeded(PolicyRefinerRunner);
});

afterEach(() => {
  delete process.env.BASE_KEY;
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  }
  vi.restoreAllMocks();
});

function cycle(workspace: string): Promise<{ ran: boolean; taskId?: string; taskKind?: string; skipReason?: string }> {
  return runInternalizationConsumerCycle(workspace, {
    owner: 'test',
    logLabel: 'SCOPE',
    logger,
    emitEvent: () => undefined,
  }) as Promise<{ ran: boolean; taskId?: string; taskKind?: string; skipReason?: string }>;
}

describe('internalization_full_chain scan scope — real cycle config composition', () => {
  it('flag explicitly OFF: the cycle executes dreamer tasks but never scans non-dreamer kinds', async () => {
    const workspace = makeWorkspace((config) => {
      // Core flags honor an explicit emergency disable (computeEffectivePdConfig
      // core-flag branch) — this is the documented rollback path.
      config.features.internalization_full_chain = { category: 'core', enabled: false };
    });
    // A succeeded seed dreamer satisfies the philosopher dependency, so the
    // philosopher task is genuinely READY — not merely pending-behind-deps.
    await seedTask(workspace, 'dreamer-seed-corr-scope-prompt', 'dreamer', 'succeeded', []);
    await seedTask(workspace, 'philosopher-1-corr-scope-prompt', 'philosopher', 'pending', ['dreamer-seed-corr-scope-prompt']);
    await seedTask(workspace, 'dreamer-1-corr-scope-prompt', 'dreamer', 'pending', []);

    // Cycle 1 positive control: the dreamer-only scan still executes dreamer
    // work — the flag-off path is a scope reduction, not a consumer shutdown.
    const first = await cycle(workspace);
    expect(first.ran).toBe(true);
    expect(first.taskKind).toBe('dreamer');
    expect(first.taskId).toBe('dreamer-1-corr-scope-prompt');

    // Cycle 2: dreamer work is exhausted. The queue still holds genuinely
    // ready philosopher tasks (the seeded one PLUS any successor the cycle
    // committed for the completed dreamer), yet the dreamer-only scan must
    // report no_ready_tasks — the scope excludes them from wakeOnce entirely.
    const second = await cycle(workspace);
    expect(second.ran).toBe(false);
    expect(second.skipReason).toBe('no_ready_tasks');

    // Negative control on the store: no non-dreamer task was ever leased or
    // executed — every one is still pending with zero attempts. If the scan
    // scope regressed to include them, at least one row would have moved.
    await withState(workspace, async (sm) => {
      const all = await sm.listTasks({});
      const nonDreamer = all.filter((t) => t.taskKind !== 'dreamer');
      expect(nonDreamer.length).toBeGreaterThan(0);
      for (const task of nonDreamer) {
        expect(task.status).toBe('pending');
        expect(task.attemptCount).toBe(0);
      }
    });
  });

  it('flag explicitly OFF: refinement triggers are not auto-enqueued even when scan evidence crosses the threshold', async () => {
    const workspace = makeWorkspace((config) => {
      config.features.internalization_full_chain = { category: 'core', enabled: false };
    });
    const connection = new SqliteConnection({ workspaceDir: workspace });
    try {
      await seedPolicy(connection, {
        ruleId: 'rule-cycle-scan-off',
        action: 'code_tool_hook_live_activate',
        enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
        rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-cycle-scan-off' }),
      });
      const ledger = new SqliteDecisionLedgerStore(connection);
      for (const targetId of ['session-scan-off-a', 'session-scan-off-b']) {
        ledger.addLabel({
          ruleLineageId: 'lineage-cycle-scan-off', targetKind: 'session', targetId,
          label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'threshold evidence',
        }, new Date());
      }
    } finally {
      connection.close();
    }

    await cycle(workspace);

    await withState(workspace, async (sm) => {
      const refiners = (await sm.listTasks({})).filter((task) => task.taskKind === 'policy_refiner');
      expect(refiners).toEqual([]);
    });
  });

  it('sparse config features:{} — registry default ON yields full-chain scan behavior', async () => {
    const workspace = makeWorkspace((config) => {
      // Extreme sparse shape: the features section exists (required by the
      // validator) but carries NO entries at all — every flag, including
      // internalization_full_chain, must fall back to the registry default (ON).
      config.features = {};
    });
    await seedTask(workspace, 'dreamer-seed-corr-scope-prompt', 'dreamer', 'succeeded', []);
    await seedTask(workspace, 'philosopher-1-corr-scope-prompt', 'philosopher', 'pending', ['dreamer-seed-corr-scope-prompt']);

    // No dreamer work exists at all. A dreamer-only scan would report
    // no_ready_tasks; the full-chain default must lease the philosopher.
    const outcome = await cycle(workspace);
    expect(outcome.ran).toBe(true);
    expect(outcome.taskKind).toBe('philosopher');
    expect(outcome.taskId).toBe('philosopher-1-corr-scope-prompt');

    await withState(workspace, async (sm) => {
      const task = await sm.getTask('philosopher-1-corr-scope-prompt');
      expect(task?.status).toBe('succeeded');
    });
  });

  it('legacy-shaped config (full_chain entry absent, other entries present) — registry default ON still yields full-chain scan', async () => {
    const workspace = makeWorkspace((config) => {
      // The production sparse shape: a workspace config written before the
      // flag existed (2026-08-12) carries sibling entries but no
      // internalization_full_chain row. computeFeatureFlagsFromConfig seeds
      // every registry default first, so the missing row must resolve ON.
      delete config.features.internalization_full_chain;
    });
    await seedTask(workspace, 'dreamer-seed-corr-scope-prompt', 'dreamer', 'succeeded', []);
    await seedTask(workspace, 'philosopher-1-corr-scope-prompt', 'philosopher', 'pending', ['dreamer-seed-corr-scope-prompt']);

    const outcome = await cycle(workspace);
    expect(outcome.ran).toBe(true);
    expect(outcome.taskKind).toBe('philosopher');
    expect(outcome.taskId).toBe('philosopher-1-corr-scope-prompt');
  });

  it('dispatches a ready policy_refiner task through the real consumer switch, then continues to later ready work', async () => {
    const workspace = makeWorkspace((config) => {
      config.features.internalization_full_chain = { category: 'core', enabled: true };
    });
    await seedTask(workspace, 'policy-refiner-oldest-corr-scope-prompt', 'policy_refiner', 'pending', []);
    await seedTask(workspace, 'dreamer-after-refiner-corr-scope-prompt', 'dreamer', 'pending', []);

    const first = await cycle(workspace);
    expect(first.ran).toBe(true);
    expect(first.taskKind).toBe('policy_refiner');
    expect(first.taskId).toBe('policy-refiner-oldest-corr-scope-prompt');

    const second = await cycle(workspace);
    expect(second.ran).toBe(true);
    expect(second.taskKind).toBe('dreamer');
    expect(second.taskId).toBe('dreamer-after-refiner-corr-scope-prompt');

    await withState(workspace, async (sm) => {
      expect((await sm.getTask('policy-refiner-oldest-corr-scope-prompt'))?.status).toBe('succeeded');
      expect((await sm.getTask('dreamer-after-refiner-corr-scope-prompt'))?.status).toBe('succeeded');
    });
  });
});

const BRIEF_PRINCIPLE = 'abc12345-abcd-4abc-9abc-123456789abc';
const BRIEF_STATEMENT = '变更前先给出影响范围。';
const BRIEF_REVISED = '修改后的做法。';
const briefArtifact = (statement: string): string => JSON.stringify({ principleId:BRIEF_PRINCIPLE,principleDraft:{statement},intentContract:{targetBehavior:statement} });
const briefTasks = (workspace: string): Promise<{ task_id: string; status: string; last_error: string | null }[]> =>
  withState(workspace, async sm => sm.connection.getDb().prepare("SELECT task_id,status,last_error FROM tasks WHERE task_kind='owner_brief' ORDER BY created_at,task_id").all() as { task_id: string; status: string; last_error: string | null }[]);

/** One pending prompt approval whose artifact is a scribe output; the brief stage flag is on. */
async function seedBriefSubject(): Promise<string> {
  const workspace = makeWorkspace(config => {
    config.features.owner_brief_generation = { category:'quiet', enabled:true };
  });
  await seedTask(workspace,'scribe-task','scribe','succeeded',[]);
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(workspace,'.state'),{recursive:true});
  seedLedgerFixture(path.join(workspace, '.state'), {_tree:{principles:{
    [BRIEF_PRINCIPLE]:{id:BRIEF_PRINCIPLE,text:BRIEF_STATEMENT,action:BRIEF_STATEMENT,version:1,status:'candidate',derivedFromPainIds:[],ruleIds:[],createdAt:now,updatedAt:now}
  },rules:{}}});
  await withState(workspace,async sm => {
    const db=sm.connection.getDb();
    db.prepare("INSERT INTO pi_artifacts (artifact_id,artifact_kind,source_task_id,source_principle_id,lineage_artifact_ids,validation_status,content_json,created_at,updated_at) VALUES ('art','principle','scribe-task',?,'[]','validated',?,?,?)").run(BRIEF_PRINCIPLE,briefArtifact(BRIEF_STATEMENT),now,now);
    db.prepare("INSERT INTO approvals (approval_id,artifact_id,channel,risk_level,status,confidence,requested_at,summary,trigger_reason) VALUES ('apr','art','prompt','low','pending',0.9,?,'sample','test')").run(now);
  });
  return workspace;
}

it('scans only opted-in pending approvals, runs the real brief and never serves a stale version', async () => {
  const workspace = await seedBriefSubject();
  expect(await readOwnerBrief(workspace,'apr')).toMatchObject({status:'pending',statement:BRIEF_STATEMENT});
  expect(await cycle(workspace)).toMatchObject({ran:true,taskKind:'owner_brief'});
  expect(await readOwnerBrief(workspace,'apr')).toMatchObject({status:'ready',brief:{origin:'templated'}});
  expect((await cycle(workspace)).ran).toBe(false);
  await withState(workspace,async sm => {
    sm.connection.getDb().prepare("UPDATE pi_artifacts SET content_json=? WHERE artifact_id='art'").run(briefArtifact(BRIEF_REVISED));
  });
  expect(await readOwnerBrief(workspace,'apr')).toMatchObject({status:'stale',statement:BRIEF_REVISED});
  await withState(workspace,async sm => {
    sm.connection.getDb().prepare("UPDATE approvals SET status='rejected' WHERE approval_id='apr'").run();
  });
  expect(await readOwnerBrief(workspace,'apr')).toEqual({status:'unavailable'});
  // A revoked source: the sweep replaces the brief with a marker (see
  // source-revocation-safety "owner_brief"), after which nothing is served —
  // not the old brief, not excerpts of the revoked material.
  await withState(workspace,async sm => {
    const db=sm.connection.getDb();
    db.prepare("UPDATE approvals SET status='pending' WHERE approval_id='apr'").run();
    db.prepare("UPDATE pi_artifacts SET content_json=? WHERE artifact_kind='owner_brief'").run(JSON.stringify({kind:'owner_brief',revoked:true}));
  });
  await expect(readOwnerBrief(workspace,'apr')).rejects.toThrow('owner_brief_revoked');
});

it('a queued brief whose subject changed before it runs fails without a model call; the current revision gets its own task', async () => {
  const workspace = await seedBriefSubject();
  await withState(workspace, sm => scanOwnerBriefs(workspace, sm));
  expect((await briefTasks(workspace)).map(task => task.status)).toEqual(['pending']);
  // The subject is revised while the brief task is still queued.
  await withState(workspace,async sm => {
    sm.connection.getDb().prepare("UPDATE pi_artifacts SET content_json=? WHERE artifact_id='art'").run(briefArtifact(BRIEF_REVISED));
  });
  const warnings: string[] = [];
  logger.warn = (message: string) => { warnings.push(message); };
  const invoke = vi.spyOn(OwnerBriefRunner.prototype, 'invokeRuntime');
  expect(await cycle(workspace)).toMatchObject({ran:true,taskKind:'owner_brief',runStatus:'failed'});
  // The superseded task never reaches the pipeline and says why it was refused
  // (not the misleading "approval subject was not found").
  expect(invoke).not.toHaveBeenCalled();
  const tasks = await briefTasks(workspace);
  expect(tasks.map(task => task.status)).toEqual(['failed','pending']);
  expect(warnings.join('\n')).toContain('owner_brief_subject_changed');
  expect(warnings.join('\n')).not.toContain('was not found');
  // The current revision already has its own queued task, so the Owner sees excerpts
  // of the current material with "being prepared", never anything from the old revision.
  expect(await readOwnerBrief(workspace,'apr')).toMatchObject({status:'pending',statement:BRIEF_REVISED});
});

it('recovery of a completed approval brief must be ineligible and not repeat its failed worker run', async () => {
  const workspace = await seedBriefSubject();
  await withState(workspace, sm => scanOwnerBriefs(workspace, sm));
  const [{task_id: taskId}] = await briefTasks(workspace);
  await withState(workspace, async sm => {
    sm.connection.getDb().prepare("UPDATE approvals SET status='approved' WHERE approval_id='apr'").run();
  });
  const invoke = vi.spyOn(OwnerBriefRunner.prototype, 'invokeRuntime');
  expect(await cycle(workspace)).toMatchObject({ran:true,taskKind:'owner_brief',runStatus:'failed'});
  const {service,close} = await createRecoverySweepService({workspaceDir:workspace,operator:'console'});
  try {
    await expect(service.inspectFailedRecoveryPlan(taskId)).rejects.toThrow('already decided');
    expect(await service.recoverFailedTaskGroup(taskId, {force:true,authorizedFailedTaskIds:[taskId]})).toEqual([]);
    expect((await cycle(workspace)).ran).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    // The first stale run remains as history; recovery must not create a second one.
    await withState(workspace,async sm => {
      expect(sm.connection.getDb().prepare("SELECT count(*) AS n FROM runs WHERE task_id=?").get(taskId)).toEqual({n:1});
    });
  } finally {await close();}
});
