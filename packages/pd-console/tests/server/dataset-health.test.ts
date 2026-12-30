import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { forwardObservationScopeAuthorized } from '@principles/core/runtime/forward-observation-scope';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';
import { cleanupConsoleFixtures, createAggregateFixture, send } from './helpers/aggregate-console-fixture.js';

afterEach(cleanupConsoleFixtures);

it('pauses only the addressed workspace, retains its counters and rejects stale bindings', async () => {
  const fixture = await createAggregateFixture();
  for (const dir of [fixture.alpha, fixture.beta]) fs.mkdirSync(path.join(dir,'.state'),{recursive:true});
  const db = new Database(path.join(fixture.alpha,'.state','trajectory.db'));
  db.exec(`CREATE TABLE observation_opportunities(host_kind,host_session_id,pre_received_at);
    INSERT INTO observation_opportunities VALUES ('codex','s','2026-12-28T01:00:00Z'),('codex','s','2026-12-28T02:00:00Z')`);
  db.close();
  const target = fixture.target(fixture.alpha);
  const change = (paused:unknown, revision = target.bindingRevision) => send(fixture.handler, {
    method:'PATCH', url:'/api/ingestion/dataset-health',
    headers:{ [WORKSPACE_REF_HEADER]:target.workspaceRef, [BINDING_REVISION_HEADER]:revision },
    body:JSON.stringify({paused}),
  });
  expect((await change(true,'stale')).status).toBeGreaterThanOrEqual(400);
  expect((await change('false')).status).toBe(400);
  expect(forwardObservationScopeAuthorized(fixture.alpha,'codex')).toBe(true);
  for (const paused of [true,true,false]) {
    const result = await change(paused);
    expect(result.status,result.body).toBe(200);
    expect(JSON.parse(result.body).data).toMatchObject({paused, counts:[{host:'codex',sessions:1,opportunities:2}]});
    expect(forwardObservationScopeAuthorized(fixture.alpha,'codex')).toBe(!paused);
    expect(forwardObservationScopeAuthorized(fixture.beta,'workbuddy')).toBe(true);
  }
});
