import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { expect, it } from 'vitest';
import { handlePainInboxRoute } from '../../../src/server/routes/pain-inbox.js';

it('serves snooze, list and restore over HTTP with the real legacy database', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-inbox-route-'));
  const server = createServer((req, res) => {
    const subPath = new URL(req.url ?? '/', 'http://localhost').pathname.slice('/api/pain-inbox'.length);
    void handlePainInboxRoute(req, res, { workspaceDir, subPath }).catch((error: unknown) => res.destroy(
      error instanceof Error ? error : new Error(String(error)),
    ));
  });
  try {
    mkdirSync(join(workspaceDir, '.state'));
    const db = new Database(join(workspaceDir, '.state', 'trajectory.db'));
    try {
      applyTrajectorySchemaBase(db);
      const insert = db.prepare(`INSERT INTO signal_confirmations
        (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
        VALUES (?, 's', ?, 'x', 'Correction', '[]', 'correction', ?, ?, ?)`);
      const createdAt = new Date().toISOString();
      insert.run('one', 1, 'pending', 'inbox_candidate', createdAt);
      insert.run('resolved', 2, 'rejected', 'inbox_dismissed', createdAt);
    } finally {
      db.close();
    }
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const url = `http://127.0.0.1:${address.port}/api/pain-inbox`;
    const request = (subPath: string, body?: string) => fetch(url + subPath, {
      method: subPath.includes('/snooze') || subPath.includes('/unsnooze') ? 'POST' : 'GET',
      ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } }),
    });
    const initial = await request('');
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({ data: { total: 1, snoozedCount: 0 } });
    for (const body of ['{}', '{broken', '[]', '{"preset":"1h"}', '{"preset":"3d","durationHours":999}']) {
      const invalid = await request('/oc%3Aone/snooze', body);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ success: false, error: 'bad_request' });
    }
    const preset = '{"preset":"3d"}';
    expect((await request('/%ED%A0%80/snooze', preset)).status).toBe(400);
    expect((await request('/oc%3Amissing/snooze', preset)).status).toBe(404);
    expect((await request('/oc%3Amissing/unsnooze')).status).toBe(404);
    expect(await (await request('/oc%3Aresolved/snooze', preset)).json())
      .toMatchObject({ success: true, data: { disposition: 'already_resolved' } });
    expect((await fetch(url + '/oc%3Aone/snooze')).status).toBe(405);

    const started = Date.now();
    const updated = await request('/oc%3Aone/snooze', preset);
    expect(updated.status).toBe(200);
    const body = await updated.json() as { data: { disposition: string; snoozedUntil: string } };
    expect(body.data.disposition).toBe('snoozed');
    const delay = Date.parse(body.data.snoozedUntil) - started;
    expect(delay).toBeGreaterThanOrEqual(3 * 86_400_000);
    expect(delay).toBeLessThan(3 * 86_400_000 + 5000);
    expect(await (await request('')).json()).toMatchObject({ data: { total: 0, items: [], snoozedCount: 1 } });
    expect(await (await request('?host=codex&includeSnoozed=true')).json())
      .toMatchObject({ data: { items: [], snoozedCount: 0 } });
    expect(await (await request('?host=openclaw&includeSnoozed=true')).json())
      .toMatchObject({ data: { total: 1, snoozedCount: 1, items: [{ id: 'oc:one', snoozedUntil: body.data.snoozedUntil }] } });
    expect(await (await request('/oc%3Aone/unsnooze')).json())
      .toMatchObject({ success: true, data: { disposition: 'unsnoozed' } });
    expect(await (await request('')).json())
      .toMatchObject({ data: { total: 1, snoozedCount: 0, items: [{ id: 'oc:one', snoozedUntil: null }] } });

    // The runtime test proves the full v3 migration. Here exercise the HTTP
    // mapping when the workspace's schema version is not compatible.
    const legacy = new Database(join(workspaceDir, '.state', 'trajectory.db'));
    try {
      legacy.prepare('UPDATE schema_version SET version = 3').run();
    } finally {
      legacy.close();
    }
    expect((await request('')).status).toBe(200);
    for (const res of [
      await request('/oc%3Aone/snooze', preset),
      await request('/oc%3Aone/unsnooze'),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        success: false, error: 'inbox_snooze_schema_incompatible', nextAction: expect.any(String),
      });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});
