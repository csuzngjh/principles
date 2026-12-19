/**
 * Cue State — the stable identity of cue instances
 * (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.2, phase 2B).
 *
 * A cue is identified by an opaque id, not by its text. Ordinary updates keep
 * the id; removing the term retires the instance, and adding the same term
 * again mints a NEW id, so feedback gathered for the old instance never
 * transfers to the new one. The text is only the lookup key while an instance
 * is active.
 *
 * One transaction assigns every id of one (domain, target): idempotent, safe
 * under concurrent writers, and never a throw — every failure is a structured
 * result. No model call, no network, no conversation text.
 *
 * This file deliberately has no runtime-relative imports, so a child process
 * can load it directly (Node type stripping) for cross-process tests.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

export interface CueDegradation {
  readonly ok: false;
  readonly reason: string;
  readonly nextAction: string;
}

export type AssignCueIdentitiesResult =
  | { readonly ok: true; readonly ids: Readonly<Record<string, string>>; readonly minted: number; readonly retired: number }
  | CueDegradation;

const MAX_IDENTITY_LENGTH = 512;
const MAX_TERMS = 1000;

const CUE_STATE_CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS governance_cue_state (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL,
    target_id TEXT NOT NULL,
    term TEXT NOT NULL,
    cue_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    retired_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (cue_id)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_governance_cue_state_active
     ON governance_cue_state(domain, target_id, term) WHERE retired_at IS NULL`,
];

function ensureCueStateSchema(db: Database.Database): void {
  db.transaction(() => {
    for (const statement of CUE_STATE_CREATE_STATEMENTS) db.exec(statement);
  })();
}

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_IDENTITY_LENGTH;
}

interface OpenCueStateStoreResult {
  readonly ok: true;
  db: Database.Database;
  close(): void;
}

function openCueStateStore(workspaceDir: string, factory?: ObservationDatabaseFactory): OpenCueStateStoreResult | CueDegradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before assigning cue identities' };
  }
  let db: Database.Database | undefined;
  try {
    db = factory ? factory(dbPath) : new Database(dbPath);
    // Prove the baseline before DDL can mutate the file (same discipline as admission).
    convergeTrajectorySchemaVersion(db);
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    ensureCueStateSchema(db);
    const opened = db;
    return { ok: true, db: opened, close: () => { try { opened.close(); } catch { /* result already determined */ } } };
  } catch (error) {
    try { db?.close(); } catch { /* best-effort cleanup of an unusable handle */ }
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database; no identity was assigned' };
  }
}

interface ActiveCueRow {
  readonly id: number;
  readonly term: string;
  readonly cue_id: string;
}

/** A stored row is narrowed only after every decision-bearing field is validated (rc-1). */
function isActiveCueRow(value: unknown): value is ActiveCueRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'number' && Number.isSafeInteger(row.id)
    && typeof row.term === 'string' && row.term.length > 0
    && typeof row.cue_id === 'string' && row.cue_id.length > 0;
}

/**
 * Assign the stable identities of the ACTIVE terms of one (domain, target).
 * Terms that already have an active instance keep their id; new terms get a
 * freshly minted one (also when an earlier instance of the same text was
 * retired); active instances whose term is no longer offered are retired.
 */
export function assignCueIdentities(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly terms: readonly string[];
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): AssignCueIdentitiesResult {
  const terms = [...new Set(input.terms)];
  if (!isIdentity(input.domain) || !isIdentity(input.targetId) || terms.length > MAX_TERMS || !terms.every(isIdentity)) {
    return { ok: false, reason: 'cue_identity_input_invalid', nextAction: 'Provide non-empty domain, target and cue terms.' };
  }
  const opened = openCueStateStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    return db.transaction((): AssignCueIdentitiesResult => {
      const rawRows = db.prepare('SELECT id, term, cue_id FROM governance_cue_state WHERE domain = ? AND target_id = ? AND retired_at IS NULL')
        .all(input.domain, input.targetId);
      const activeRows = rawRows.filter(isActiveCueRow);
      if (activeRows.length !== rawRows.length) {
        throw new Error('cue_state_row_invalid');
      }
      const activeByTerm = new Map<string, { id: number; cueId: string }>();
      for (const row of activeRows) {
        activeByTerm.set(row.term, { id: row.id, cueId: row.cue_id });
      }
      const insert = db.prepare('INSERT INTO governance_cue_state (domain, target_id, term, cue_id, first_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const retire = db.prepare('UPDATE governance_cue_state SET retired_at = ?, updated_at = ? WHERE id = ? AND retired_at IS NULL');
      const ids: Record<string, string> = {};
      let minted = 0;
      let retired = 0;
      for (const term of terms) {
        const existing = activeByTerm.get(term);
        if (existing !== undefined) {
          ids[term] = existing.cueId;
          continue;
        }
        // Delete + re-add of the same text is a NEW instance: never reuse a retired id.
        const cueId = 'cue_' + randomUUID();
        insert.run(input.domain, input.targetId, term, cueId, nowIso, nowIso, nowIso);
        ids[term] = cueId;
        minted += 1;
      }
      const wanted = new Set(terms);
      for (const [term, row] of activeByTerm) {
        if (wanted.has(term)) continue;
        if (retire.run(nowIso, nowIso, row.id).changes === 1) retired += 1;
      }
      return { ok: true, ids, minted, retired };
    }).immediate();
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_identity_store_unavailable:${detail}`, nextAction: 'retry the assignment; identities of the previous snapshot stay valid meanwhile' };
  } finally {
    close();
  }
}
