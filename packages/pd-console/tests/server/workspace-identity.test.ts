/**
 * readWorkspaceIdentity — the tri-state behind the sidebar workspace badge
 * (incident 2026-12-15). The contract that matters:
 *   false = PROVABLY no conversation activity (the empty-hint may show)
 *   true  = at least one user turn on any host
 *   null  = cannot tell (unreadable db) — the UI must NOT claim emptiness
 * The disagreeing combinations are the point (EP-03 item 6): an empty db and
 * an unreadable db must never produce the same witness as a populated one.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { readWorkspaceIdentity } from '../../src/server/workspace-identity.js';

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ws-identity-'));
}

function trajectoryDbPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', 'trajectory.db');
}

function writeTrajectoryDb(workspaceDir: string, userTurns: number): void {
  const dbPath = trajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE user_turns (id INTEGER PRIMARY KEY, created_at TEXT)');
    for (let i = 0; i < userTurns; i += 1) {
      db.prepare('INSERT INTO user_turns (created_at) VALUES (?)').run(new Date().toISOString());
    }
  } finally {
    db.close();
  }
}

describe('readWorkspaceIdentity', () => {
  it('reports the resolved dir and its basename as identity', () => {
    const ws = makeWorkspace();
    const identity = readWorkspaceIdentity(ws);
    expect(identity.dir).toBe(path.resolve(ws));
    expect(identity.name).toBe(path.basename(path.resolve(ws)));
  });

  it('hasConversationActivity=false when the trajectory database does not exist', () => {
    const ws = makeWorkspace();
    expect(readWorkspaceIdentity(ws).hasConversationActivity).toBe(false);
  });

  it('hasConversationActivity=false when the database exists but holds no user turns', () => {
    const ws = makeWorkspace();
    writeTrajectoryDb(ws, 0);
    expect(readWorkspaceIdentity(ws).hasConversationActivity).toBe(false);
  });

  it('hasConversationActivity=true once any user turn exists', () => {
    const ws = makeWorkspace();
    writeTrajectoryDb(ws, 1);
    expect(readWorkspaceIdentity(ws).hasConversationActivity).toBe(true);
  });

  it('hasConversationActivity=null when the database cannot be opened — never a false empty claim', () => {
    const ws = makeWorkspace();
    const dbPath = trajectoryDbPath(ws);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, Buffer.from('this is not a sqlite database at all'));
    expect(readWorkspaceIdentity(ws).hasConversationActivity).toBeNull();
  });
});
