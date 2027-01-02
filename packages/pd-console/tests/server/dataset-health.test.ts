import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { forwardObservationScopeAuthorized } from '@principles/core/runtime/forward-observation-scope';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';
import { cleanupConsoleFixtures, createAggregateFixture, seedTestOpportunities, send } from './helpers/aggregate-console-fixture.js';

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

it('reads actual trajectory counts from three separate workspaces, including a shared binding', async () => {
  const fixture = await createAggregateFixture({withThird:true});
  const gamma = fixture.gamma!;
  const sources = [
    {dir:fixture.alpha, rows:[['codex',2]]},
    {dir:fixture.beta, rows:[['openclaw',1]]},
    {dir:gamma, rows:[['workbuddy',3]]},
  ] as const;
  for (const {dir, rows} of sources) {
    for (const [host, count] of rows) seedTestOpportunities(dir, host, count);
  }
  const read = async (dir:string) => {
    const target=fixture.target(dir);
    const response=await send(fixture.handler,{method:'GET',url:'/api/ingestion/dataset-health',
      headers:{[WORKSPACE_REF_HEADER]:target.workspaceRef,[BINDING_REVISION_HEADER]:target.bindingRevision}});
    expect(response.status,response.body).toBe(200);
    return JSON.parse(response.body).data;
  };
  for(const {dir,rows} of sources){
    const data=await read(dir);
    expect(data.counts).toMatchObject(rows.map(([host,opportunities])=>({host,opportunities,sessions:1})));
  }
  expect(fixture.target(fixture.beta).hostKinds).toEqual(expect.arrayContaining(['openclaw','workbuddy']));
  fs.unlinkSync(path.join(gamma,'.state','trajectory.db'));
  expect((await read(gamma)).counts).toBeNull();
});
