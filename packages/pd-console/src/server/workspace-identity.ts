/**
 * Workspace identity for the console shell (incident 2026-12-15: the Owner
 * watched an empty codex workspace console for two months because nowhere in
 * the UI said WHICH workspace was being shown). This module is the single
 * authority for "which workspace is this console bound to, and does it hold
 * any conversation activity at all".
 *
 * `hasConversationActivity` is deliberately tri-state:
 *   true  — at least one user turn was ingested on any host
 *   false — the trajectory database exists/absent and provably holds no turns
 *   null  — cannot tell (database unreadable): the UI must NOT claim emptiness
 * The count has no time window: identity answers "has this workspace EVER seen
 * a conversation", which is exactly the signal that separates "new workspace"
 * from "you are looking at the wrong room".
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { READ_BUSY_TIMEOUT_MS } from './read-busy-timeout.js';

export interface WorkspaceIdentity {
  readonly dir: string;
  readonly name: string;
  readonly hasConversationActivity: boolean | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row: unknown = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
  return isRecord(row);
}

function readCount(db: Database.Database, sql: string): number {
  const row: unknown = db.prepare(sql).get();
  if (isRecord(row) && typeof row.n === 'number') {
    return row.n;
  }
  return 0;
}

export function readWorkspaceIdentity(workspaceDir: string): WorkspaceIdentity {
  const dir = path.resolve(workspaceDir);
  const name = path.basename(dir);
  const dbPath = resolveTrajectoryDbPath(workspaceDir);

  if (!fs.existsSync(dbPath)) {
    return { dir, name, hasConversationActivity: false };
  }

  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    let turns = 0;
    if (tableExists(db, 'user_turns')) {
      turns += readCount(db, 'SELECT COUNT(*) AS n FROM user_turns');
    }
    if (tableExists(db, 'governance_observations')) {
      turns += readCount(
        db,
        `SELECT COUNT(*) AS n
         FROM governance_observations
         WHERE kind = 'user_turn'
           AND retention_class IN ('operational', 'promoted')`,
      );
    }
    return { dir, name, hasConversationActivity: turns > 0 };
  } catch {
    return { dir, name, hasConversationActivity: null };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}
