/**
 * `readGovernanceAdmissionCounts` — host attribution and expiry of the
 * recoverable evidence wait (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §5.1.1). A shared workspace serves several hosts: a per-host surface must
 * be able to read only its own waits. And a wait that runs out of its deadline
 * leaves `awaiting_evidence` — without a count of those, its disappearance
 * reads as "resolved".
 *
 * Real store, real schema, rows written through the real admission schema.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { openAdmissionStore, readGovernanceAdmissionCounts } from '../src/governance-admission-storage.js';

const NOW = new Date('2026-12-28T12:00:00.000Z');
const iso = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * 3600_000).toISOString();
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createStore(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-admission-counts-'));
  dirs.push(workspace);
  fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
  const dbPath = resolveTrajectoryDbPath(workspace);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const base = new Database(dbPath);
  applyTrajectorySchemaBase(base);
  base.close();
  return workspace;
}

const INSERT = `INSERT INTO governance_signal_admissions
  (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, reason, created_at, updated_at, wait_first_observed_at, wait_next_check_at)
  VALUES (?, ?, 'rollout', 'session', 'user_correction', ?, ?, ?, ?, ?, ?)`;

function seed(workspace: string, rows: readonly (readonly unknown[])[]): void {
  const opened = openAdmissionStore(workspace);
  if (!('db' in opened)) throw new Error(`admission store did not open: ${opened.reason}`);
  try {
    for (const row of rows) opened.db.prepare(INSERT).run(...row);
  } finally {
    opened.close();
  }
}

describe('readGovernanceAdmissionCounts — waits are attributed to their host', () => {
  it('splits the current waits by host and keeps the total authoritative', () => {
    const workspace = createStore();
    seed(workspace, [
      ['workbuddy', 'k-wb-1', 'awaiting_evidence', null, iso(5), iso(5), iso(5), iso(0.5)],
      ['codex', 'k-codex-1', 'awaiting_evidence', null, iso(2), iso(2), iso(2), iso(4)],
    ]);
    const result = readGovernanceAdmissionCounts({ workspaceDir: workspace, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.counts.awaitingEvidence).toBe(2);
    expect(result.counts.awaitingEvidenceByHost).toEqual({ openclaw: 0, codex: 1, workbuddy: 1 });
    expect(result.counts.awaitingEvidenceOldestAt).toBe(iso(5));
    // the earliest next check of all waits (MIN over the column)
    expect(result.counts.awaitingEvidenceNextCheckAt).toBe(iso(4));
  });

  it('counts the waits that ran out in the last 7 days, per host, and nothing else', () => {
    const workspace = createStore();
    seed(workspace, [
      // expired recently — counted for its own host
      ['workbuddy', 'k-wb-expired', 'abandoned', 'evidence_wait_expired', iso(30), iso(3), null, null],
      ['codex', 'k-codex-expired', 'abandoned', 'evidence_wait_expired', iso(30), iso(70), null, null],
      // expired 8 days ago — outside the window
      ['workbuddy', 'k-wb-old', 'abandoned', 'evidence_wait_expired', iso(200), iso(8 * 24), null, null],
      // abandoned for another reason — not an evidence wait that ran out
      ['workbuddy', 'k-wb-ttl', 'abandoned', 'ttl_expired', iso(30), iso(1), null, null],
      // still waiting — not an expiry
      ['workbuddy', 'k-wb-wait', 'awaiting_evidence', null, iso(1), iso(1), iso(1), iso(2)],
    ]);
    const result = readGovernanceAdmissionCounts({ workspaceDir: workspace, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.counts.evidenceWaitExpiredLast7d).toBe(2);
    expect(result.counts.evidenceWaitExpiredLast7dByHost).toEqual({ openclaw: 0, codex: 1, workbuddy: 1 });
    expect(result.counts.awaitingEvidence).toBe(1);
    expect(result.counts.awaitingEvidenceByHost).toEqual({ openclaw: 0, codex: 0, workbuddy: 1 });
  });

  it('an empty store reports zeros for every host, not an unknown', () => {
    const workspace = createStore();
    seed(workspace, []);
    const result = readGovernanceAdmissionCounts({ workspaceDir: workspace, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.counts.awaitingEvidenceByHost).toEqual({ openclaw: 0, codex: 0, workbuddy: 0 });
    expect(result.counts.evidenceWaitExpiredLast7d).toBe(0);
    expect(result.counts.awaitingEvidenceOldestAt).toBeNull();
  });
});
