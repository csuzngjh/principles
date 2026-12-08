import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { createWorkspaceFactRequestRecorder } from '../src/fact-request-recorder.js';

let workspaceDir = '';

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-fact-request-recorder-'));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('createWorkspaceFactRequestRecorder (Requirement 21 production persistence)', () => {
  it('writes one merged Fact_Request into the existing workspace state.db and closes its handle', () => {
    const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    connection.getDb();
    connection.close();

    const recorder = createWorkspaceFactRequestRecorder(workspaceDir);
    const first = recorder.recordFactRequest({
      observe: 'Whether the command exited successfully',
      why: 'The trigger depends on command failure',
      possibleSource: 'execute tool result exit code',
      principleId: 'principle-a',
      now: new Date('2026-12-08T12:00:00.000Z'),
    });
    const second = recorder.recordFactRequest({
      observe: '  whether   the COMMAND exited successfully\n',
      why: 'Same information need',
      possibleSource: 'execute tool result exit code',
      principleId: 'principle-b',
      now: new Date('2026-12-08T12:05:00.000Z'),
    });

    expect(second.requestId).toBe(first.requestId);
    const db = new Database(resolveStateDbPath(workspaceDir), { readonly: true });
    try {
      const rows = db.prepare('SELECT observe, principle_ids_json, request_count, status FROM fact_requests').all() as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ observe: first.observe, request_count: 2, status: 'open' });
      expect(JSON.parse(String(rows[0]?.principle_ids_json))).toEqual(['principle-a', 'principle-b']);
    } finally {
      db.close();
    }
  });

  it('fails loud when state.db is missing instead of implicitly creating or pretending the request was recorded', () => {
    const recorder = createWorkspaceFactRequestRecorder(workspaceDir);
    expect(() => recorder.recordFactRequest({
      observe: 'missing fact',
      why: 'needed',
      possibleSource: 'trajectory',
      principleId: 'principle-a',
    })).toThrow(/state\.db does not exist/);
    expect(fs.existsSync(resolveStateDbPath(workspaceDir))).toBe(false);
  });
});
