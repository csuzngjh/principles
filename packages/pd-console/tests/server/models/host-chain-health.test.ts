/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1 — the per-host 16-stage
 * expandable chain (采集健康). The REAL model against REAL workspace stores
 * (trajectory.db / state.db created with the production schema helpers); only
 * the `pd health` CLI authority is injected as a synthetic snapshot (its
 * passthrough contract is IngestionHealthModel's own test surface).
 *
 * Pins:
 * - all 16 stages, in SPEC order, for every host — by construction;
 * - 默认突出第一处断点: the FIRST blocking stage is the chain's answer;
 * - not_found (readable, zero rows) and Owner-waits are NOT faults (§5.4);
 * - one store's failure never distorts another stage (单表故障不失真);
 * - the M8 regression detectors: 缺序 (source_order unproven), 开关实际关闭,
 *   分类积压 (Stage-2 backlog, detection queue);
 * - 待补证 splits per host — another host's wait never lands on this chain.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { ensureGovernanceSchema, readGovernanceAdmissionCounts } from '@principles/host-runtime';
import { computeHostChainHealth } from '../../../src/server/models/HostChainHealthModel.js';
import type { IngestionHealthResult } from '../../../src/server/models/IngestionHealthModel.js';
import { HOST_CHAIN_STAGE_IDS } from '../../../src/shared/host-chain-contract.js';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const AT = '2026-12-29T11:00:00.000Z';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-host-chain-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTrajectoryDb(workspaceDir: string): Database.Database {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  ensureGovernanceSchema(db);
  db.close();
  // The admission markers table is created by the production health surface's
  // own schema-converging open (ensureGovernanceAdmissionSchema is internal);
  // one counts read converges it exactly like the real Codex health flow.
  expect(readGovernanceAdmissionCounts({ workspaceDir }).ok).toBe(true);
  return new Database(dbPath);
}

/** A production-shaped governance observation of a rollout of `host`. */
function seedObservation(db: Database.Database, host: string, kind: string, sourceOrder: number | null, at: string, ordinal: number): void {
  const rollout = db
    .prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(host, `rollout-${ordinal}`, `sess-${ordinal}`, at, at);
  db.prepare(
    `INSERT INTO governance_observations
     (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source_order, source, completeness, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'transcript', 'complete', ?)`,
  ).run(Number(rollout.lastInsertRowid), host, `rollout-${ordinal}`, `sess-${ordinal}`, `turn-${ordinal}`, kind, `obs-${ordinal}`, sourceOrder, at);
}

/** A production-shaped admission marker. */
function seedAdmission(db: Database.Database, host: string, decision: string, at: string, ordinal: number): void {
  db.prepare(
    `INSERT INTO governance_signal_admissions
     (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, reason, created_at, updated_at,
      wait_first_observed_at, wait_next_check_at, wait_deadline_at)
     VALUES (?, ?, ?, ?, 'user_correction', ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(host, `adm-${ordinal}`, `rollout-${ordinal}`, `sess-${ordinal}`, decision, at, at, decision === 'awaiting_evidence' ? at : null, decision === 'awaiting_evidence' ? at : null, decision === 'awaiting_evidence' ? at : null);
}

function createStateDb(workspaceDir: string): void {
  const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  conn.getDb();
  conn.close();
}

const CHECKPOINTS = {
  total: 1, lastSuccessAt: AT, checkpointOffset: 0, lagBytes: 0, lagUndetectable: false,
  incompleteTailCount: 0, lastDegradation: null, sessions: [], truncated: false,
};

function monitoredRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'monitored',
    hostFlag: { state: 'ENABLED', source: 'config.yaml' },
    liveKeywordFlag: { state: 'ENABLED', source: 'config.yaml' },
    ingestionFlag: { state: 'ENABLED', source: 'config.yaml' },
    consent: { state: 'granted_v3' },
    checkpoints: CHECKPOINTS,
    liveOnly: { sessions: [], truncated: false },
    ...overrides,
  };
}

function healthOf(ingestion: Record<string, unknown>): IngestionHealthResult {
  return { status: 'ok', snapshot: { status: 'ok', generatedAt: AT, workspace: 'synthetic', ingestion: ingestion as never } } as never;
}

const ALL_MONITORED = healthOf({ codex: monitoredRow(), workbuddy: monitoredRow(), openclaw: monitoredRow() });

async function chainOf(workspaceDir: string, ingestion: IngestionHealthResult = ALL_MONITORED) {
  const view = await computeHostChainHealth({ workspaceDir, now: NOW, ingestion });
  expect(view.schemaVersion).toBe('pd.hostChain.v1');
  return view.chains;
}

describe('HostChainHealthModel (§7.1 每宿主可展开链路)', () => {
  it('healthy empty workspace: all 16 stages in SPEC order, no breakpoint, honest not_found — never fabricated zeros', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();
    createStateDb(workspaceDir);

    for (const host of ['openclaw', 'codex', 'workbuddy'] as const) {
      const chain = (await chainOf(workspaceDir))[host];
      expect(chain.stages.map((s) => s.id)).toEqual([...HOST_CHAIN_STAGE_IDS]);
      expect(chain.firstBreakpoint).toBeNull();
      const byId = new Map(chain.stages.map((s) => [s.id, s]));
      expect(byId.get('binding')).toMatchObject({ state: 'observed', blocking: false });
      expect(byId.get('plugin')).toMatchObject({ state: 'not_found', blocking: false });
      expect(byId.get('user_messages')).toMatchObject({ state: 'not_found', blocking: false, lastSuccessAt: null });
      expect(byId.get('tools_and_order')).toMatchObject({ state: 'not_found', evidenceRef: 'tool_calls:0' });
      expect(byId.get('detection')).toMatchObject({ state: 'not_found', blocking: false });
      expect(byId.get('stage2')).toMatchObject({ state: 'not_found', evidenceRef: 'pending_llm_review:0' });
      expect(byId.get('formal_pain')).toMatchObject({ state: 'not_found', evidenceRef: 'pain_events:0' });
      expect(byId.get('tasks')).toMatchObject({ state: 'observed', evidenceRef: 'tasks:0' });
      expect(byId.get('activations')).toMatchObject({ state: 'not_found', evidenceRef: 'activations:0' });
    }
  });

  it('M8 开关实际关闭: a DISABLED host flag makes plugin the FIRST breakpoint', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();
    createStateDb(workspaceDir);
    const chains = await chainOf(workspaceDir, healthOf({
      codex: monitoredRow({ hostFlag: { state: 'DISABLED', source: 'config.yaml' } }),
      workbuddy: monitoredRow(),
      openclaw: monitoredRow(),
    }));
    const chain = chains.codex;
    expect(chain.stages[chain.firstBreakpoint ?? -1]).toMatchObject({ id: 'plugin', reasonCode: 'host_flag_disabled', blocking: true });
    // The OTHER hosts' chains are unaffected by codex's flag.
    expect(chains.workbuddy.firstBreakpoint).toBeNull();
    expect(chains.openclaw.firstBreakpoint).toBeNull();
  });

  it('isolates host evidence and distinguishes configured from observed', async () => {
    const dir = createWorkspace();
    const db = createTrajectoryDb(dir);
    seedObservation(db, 'codex', 'tool_call', null, AT, 1);
    seedAdmission(db, 'codex', 'pending_llm_review', AT, 1);
    db.close();
    const { workbuddy } = await chainOf(dir, healthOf({ workbuddy: monitoredRow({
      liveKeywordFlag: { state: 'DISABLED', source: 'config.yaml' }, checkpoints: null,
    }) }));
    const stages = new Map(workbuddy.stages.map(s => [s.id, s]));
    expect(stages.get('plugin')?.state).toBe('not_found');
    expect(stages.get('detection')?.reasonCode).toBe('live_keyword_disabled');
    expect(stages.get('tools_and_order')?.state).toBe('not_found');
    expect(stages.get('stage2')?.blocking).toBe(false);
  });

  it('M8 缺序: tool records without source_order block tools_and_order only — other stages keep their facts', async () => {
    const workspaceDir = createWorkspace();
    const db = createTrajectoryDb(workspaceDir);
    seedObservation(db, 'codex', 'tool_call', null, AT, 1);
    seedObservation(db, 'codex', 'tool_call', 7, AT, 2);
    db.close();
    createStateDb(workspaceDir);

    const chain = (await chainOf(workspaceDir)).codex;
    const byId = new Map(chain.stages.map((s) => [s.id, s]));
    expect(byId.get('tools_and_order')).toMatchObject({
      state: 'observed', evidenceRef: 'tool_calls:2', reasonCode: 'source_order_unproven', blocking: true,
    });
    expect(chain.stages[chain.firstBreakpoint ?? -1]?.id).toBe('tools_and_order');
    // 单表故障不失真: the rest of the chain still carries its own facts.
    expect(byId.get('stage2')).toMatchObject({ evidenceRef: 'pending_llm_review:0' });
    expect(byId.get('tasks')).toMatchObject({ state: 'observed' });
  });

  it('M8 分类积压: a pending Stage-2 review blocks stage2 with the backlog count', async () => {
    const workspaceDir = createWorkspace();
    const db = createTrajectoryDb(workspaceDir);
    seedAdmission(db, 'codex', 'pending_llm_review', AT, 1);
    db.close();
    createStateDb(workspaceDir);

    const chain = (await chainOf(workspaceDir)).codex;
    const byId = new Map(chain.stages.map((s) => [s.id, s]));
    expect(byId.get('stage2')).toMatchObject({ evidenceRef: 'pending_llm_review:1', reasonCode: 'stage2_backlog', blocking: true });
  });

  it('待补证 splits per host: a codex evidence wait never lands on the other chains', async () => {
    const workspaceDir = createWorkspace();
    const db = createTrajectoryDb(workspaceDir);
    seedAdmission(db, 'codex', 'awaiting_evidence', AT, 1);
    db.close();
    createStateDb(workspaceDir);

    const chains = await chainOf(workspaceDir);
    const codexById = new Map(chains.codex.stages.map((s) => [s.id, s]));
    expect(codexById.get('awaiting_evidence')).toMatchObject({ evidenceRef: 'awaits:1', reasonCode: 'evidence_wait', blocking: true });
    for (const host of ['workbuddy', 'openclaw'] as const) {
      const byId = new Map(chains[host].stages.map((s) => [s.id, s]));
      expect(byId.get('awaiting_evidence')).toMatchObject({ evidenceRef: 'awaits:0', blocking: false });
      expect(chains[host].firstBreakpoint).toBeNull();
    }
  });

  it('not_wired host: binding is the first breakpoint with the CLI authority\'s own nextAction', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();
    createStateDb(workspaceDir);
    const chains = await chainOf(workspaceDir, healthOf({
      codex: monitoredRow(),
      workbuddy: { status: 'not_wired', reason: 'no_binding', nextAction: 'run_pd_setup' },
      openclaw: monitoredRow(),
    }));
    const chain = chains.workbuddy;
    expect(chain.stages[chain.firstBreakpoint ?? -1]).toMatchObject({ id: 'binding', reasonCode: 'not_wired:no_binding', nextActionCode: 'wire_host' });
  });

  it('unknown health collection: binding+plugin degrade honestly, later store-backed stages keep their own facts', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();
    createStateDb(workspaceDir);
    const chains = await chainOf(workspaceDir, { status: 'unknown', reason: 'health_collection_failed', nextAction: 'run', productClaim: 'degraded' });
    const chain = chains.codex;
    expect(chain.stages[chain.firstBreakpoint ?? -1]).toMatchObject({ id: 'binding', reasonCode: 'health_collection_unknown' });
    const byId = new Map(chain.stages.map((s) => [s.id, s]));
    expect(byId.get('stage2')).toMatchObject({ state: 'not_found', evidenceRef: 'pending_llm_review:0' });
    expect(byId.get('tasks')).toMatchObject({ state: 'observed' });
  });

  it('workspace-owned stages are marked scope=workspace; an Owner-wait inbox is NOT a fault (§5.4)', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();
    createStateDb(workspaceDir);
    const chain = (await chainOf(workspaceDir)).codex;
    const byId = new Map(chain.stages.map((s) => [s.id, s]));
    for (const id of ['inbox', 'tasks', 'candidates', 'approvals', 'activations'] as const) {
      expect(byId.get(id)?.scope).toBe('workspace');
    }
    for (const id of ['binding', 'user_messages', 'awaiting_evidence', 'delivery'] as const) {
      expect(byId.get(id)?.scope).toBe('host');
    }
    // A confirmable candidate is an Owner decision wait, never a "broken" chain.
    expect(byId.get('inbox')).toMatchObject({ state: 'observed', blocking: false, evidenceRef: 'confirmable:no' });
  });

  it('missing state.db: tasks/candidates/activations go absent-blocking while trajectory stages stay readable', async () => {
    const workspaceDir = createWorkspace();
    createTrajectoryDb(workspaceDir).close();

    const chain = (await chainOf(workspaceDir)).codex;
    const byId = new Map(chain.stages.map((s) => [s.id, s]));
    expect(byId.get('tasks')).toMatchObject({ state: 'absent', reasonCode: 'state_db_missing', blocking: true });
    expect(byId.get('candidates')).toMatchObject({ state: 'absent', blocking: true });
    expect(byId.get('activations')).toMatchObject({ state: 'absent', blocking: true });
    expect(byId.get('stage2')).toMatchObject({ state: 'not_found', evidenceRef: 'pending_llm_review:0' });
    expect(byId.get('formal_pain')).toMatchObject({ state: 'not_found' });
  });
});
