/**
 * Trajectory schema authority guard.
 *
 * Clean-Slate removed v1 convergence and legacy column repair. This file keeps
 * the two still-current controls from the old single-writer suite: malformed
 * recognizable trajectory tables are not accepted as production pain schema,
 * and the plugin lifecycle does not write schema_version outside the core
 * authority path.
 */
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { hasProductionPainSchema } from '../src/production-pain-evidence.js';

const workspaces: string[] = [];

function workspaceWithoutProjectDir(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-schema-guard-'));
  workspaces.push(ws);
  fs.mkdirSync(path.join(ws, '.state'), { recursive: true });
  const db = new Database(path.join(ws, '.state', 'trajectory.db'));
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL,
      outcome TEXT NOT NULL, params_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, created_at TEXT NOT NULL);
  `);
  db.close();
  return ws;
}

afterEach(() => {
  for (const ws of workspaces.splice(0)) {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});

describe('trajectory schema authority', () => {
  it('hasProductionPainSchema stays false when a required column is missing', () => {
    const ws = workspaceWithoutProjectDir();
    const db = new Database(path.join(ws, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(hasProductionPainSchema(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('the plugin lifecycle delegates version handling to core instead of writing schema_version itself', () => {
    const src = readFileSync(
      new URL('../../openclaw-plugin/src/core/trajectory.ts', import.meta.url),
      'utf8',
    );
    expect(src).not.toMatch(/INSERT INTO schema_version|UPDATE schema_version SET version/);
    expect(src).toContain('convergeTrajectorySchemaVersion');
  });
});
