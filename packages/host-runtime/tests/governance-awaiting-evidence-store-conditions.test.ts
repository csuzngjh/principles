/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 — the store conditions the
 * recoverable-evidence wait depends on (PR #3350 review convergence).
 *
 * Two contract edges, both reproduced against the code before the fix:
 *
 * - "no trajectory database" and "a database that cannot be opened" are
 *   different facts. The first legitimately holds nothing that waits; the
 *   second may hide waits that are due right now, and must surface as a
 *   failure of the scan instead of "nothing is waiting".
 * - the source-revocation sweep opens trajectory.db WITHOUT schema
 *   convergence, so it must stay executable on a workspace whose admission
 *   table predates the wait columns. A sweep that fails on the first pending
 *   row leaves the remaining conversation bodies uncleaned — the exact
 *   opposite of what the Owner asked it to do.
 *
 * Real files, real SQLite; no in-memory substitutes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, getDefaultPdConfig } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { admitTrustedWorkbuddyLiveCorrection, planWorkbuddyCatchUpCycle, resumeAwaitingEvidenceAdmissions } from '../src/governance-signal-admission.js';
import { runSourceRevocationSweep } from '../src/source-revocation-sweep.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';

const NOW = '2026-12-28T12:00:00.000Z';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-awaiting-store-'));
  dirs.push(workspace);
  fs.mkdirSync(path.join(workspace, '.state'), { recursive: true });
  return workspace;
}

const dbPathOf = (workspace: string): string => resolveTrajectoryDbPath(workspace);

const noWait = { waitingSessions: [], waitingBudget: 0, scannedKeys: 0 };
const plan = (workspaceDir: string): ReturnType<typeof planWorkbuddyCatchUpCycle> => (
  planWorkbuddyCatchUpCycle({ workspaceDir, limit: 8, checkpointSessions: [], isWorkable: () => true })
);

describe('§5.1.1 · the wait readers distinguish "no store" from "a store that cannot be opened"', () => {
  it('a workspace without a trajectory database is a legitimate no-op for both readers', () => {
    const workspace = makeWorkspace();
    expect(resumeAwaitingEvidenceAdmissions({ workspaceDir: workspace, hostKind: 'workbuddy' })).toMatchObject({
      ok: true, examined: 0, unavailable: 'trajectory_db_not_found',
    });
    expect(plan(workspace)).toEqual({ ok: true, plan: noWait });
  });

  it('a store that exists but cannot be opened is a FAILURE of the scan — never "nothing is waiting"', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(dbPathOf(workspace), 'this file is not a database');
    const resumed = resumeAwaitingEvidenceAdmissions({ workspaceDir: workspace, hostKind: 'workbuddy' });
    expect(resumed.ok).toBe(false);
    expect(resumed.unavailable).toBeUndefined();
    if (resumed.ok) throw new Error('expected a failed scan');
    expect(resumed.reason).toContain('trajectory_database_unavailable');
    expect(resumed.nextAction.length).toBeGreaterThan(0);
    const planned = plan(workspace);
    if (planned.ok) throw new Error('expected the waiting-target plan to fail, not to report an empty plan');
    expect(planned.reason).toContain('trajectory_database_unavailable');
    expect(planned.nextAction.length).toBeGreaterThan(0);
  });

  it('waits without a readable scan position (no state.db) are a FAILURE of the plan — never "no waiting session"', () => {
    const workspace = makeWorkspace();
    const base = new Database(dbPathOf(workspace));
    applyTrajectorySchemaBase(base);
    base.close();
    fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
    // Both flags on, as the live-keyword suites do (quiet, production default OFF).
    const config = getDefaultPdConfig();
    if (config.features['host.workbuddy']) config.features['host.workbuddy'].enabled = true;
    config.features['workbuddy_live_keyword_pain'] = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(workspace, '.pd', 'config.yaml'), JSON.stringify(config));
    const admitted = admitTrustedWorkbuddyLiveCorrection({
      workspaceDir: workspace,
      rawEvent: { hook_event_name: 'UserPromptSubmit', is_internal_continuation: false, session_id: 'a0000000-0000-4000-8000-000000000001', generation_id: 'g01', prompt: '这是错的，停下' },
    });
    if (!admitted.ok) throw new Error(`admission degraded: ${admitted.reason} / ${admitted.nextAction}`);
    // Something waits, and the position that makes the scan fair cannot be
    // read. An empty plan here would silently restart the scan from the same
    // first keys on every cycle — the starvation this plan exists to prevent.
    const planned = plan(workspace);
    if (planned.ok) throw new Error('expected the plan to fail, not to report an empty plan');
    expect(planned.reason).toContain('state.db does not exist');
    expect(planned.nextAction.length).toBeGreaterThan(0);
  });
});

describe('source-revocation sweep · executable on an admission table that predates the wait columns', () => {
  it('terminates the pending review of a revoked host instead of failing on the first row', async () => {
    const workspace = makeWorkspace();
    const base = new Database(dbPathOf(workspace));
    applyTrajectorySchemaBase(base);
    // The table exactly as a workspace predating the wait semantics has it:
    // every baseline column, none of native_trigger_key / canonical_observation_key / wait_*.
    base.exec('CREATE TABLE governance_signal_admissions (id INTEGER PRIMARY KEY AUTOINCREMENT, host_kind TEXT NOT NULL, logical_observation_key TEXT NOT NULL, rollout_identity TEXT NOT NULL, root_session_id TEXT NOT NULL, signal_kind TEXT NOT NULL, decision TEXT NOT NULL, canonical_pain_id TEXT, diagnostician_task_id TEXT, rule_version INTEGER, reason TEXT, task_payload_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(logical_observation_key))');
    base.prepare('INSERT INTO governance_signal_admissions (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, rule_version, reason, task_payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('codex', 'k-1', 'rollout', 'session', 'user_correction', 'pending_llm_review', 1,
        'ambiguous correction candidate awaiting Stage 2 review',
        JSON.stringify({ kind: 'pending_llm_review', review: { attempts: 0 }, trigger: { text: '这是错的，先停下' } }),
        NOW, NOW);
    base.close();

    const revoked = recordConversationIngestionConsent(workspace, 'codex', {
      decision: 'revoked', decidedVia: 'owner_directive', disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION, evidenceRef: 'test: Owner revoked',
    });
    expect(revoked.ok).toBe(true);

    const sweep = await runSourceRevocationSweep({ workspaceDir: workspace, apply: true, now: () => new Date(NOW) });
    // Before the fix the terminating UPDATE named `wait_next_check_at`, which
    // this table does not have: the step failed and the trigger text stayed.
    expect(sweep.outcome).toBe('completed');
    expect(sweep.hosts).toHaveLength(1);
    expect(sweep.hosts[0]!.failures.filter((failure) => failure.startsWith('trajectory_step_failed'))).toEqual([]);
    expect(sweep.hosts[0]!.purged.pendingReviewsTerminated).toBe(1);

    const db = new Database(dbPathOf(workspace), { readonly: true });
    try {
      expect(db.prepare('SELECT decision, reason, task_payload_json FROM governance_signal_admissions').all()).toEqual([
        { decision: 'abandoned', reason: 'source_revoked', task_payload_json: expect.not.stringContaining('这是错的') },
      ]);
    } finally {
      db.close();
    }
  });
});
