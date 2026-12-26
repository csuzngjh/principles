import { formatForwardObservationAuthorizationFixture, inspectForwardObservationAuthorization } from '../../src/runtime/forward-observation-scope.js';
import { linkToolCallToOpportunity, recordObservationOpportunity } from '../../src/runtime/forward-evidence.js';
import { vi } from 'vitest';


import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { applyTrajectorySchemaBase } from '../../src/runtime/trajectory-schema.js';
import { fileURLToPath } from 'node:url';

export const { expected } = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../../scripts/dev/pd-lab/examples/behavior-case.no-decisions.synthetic.json', import.meta.url)), 'utf8'));

export function seedCohort(dir: string, principleId: string, tasks = [['write','check','deliver'], ['write','deliver','reminder','check']]) {
    const file = path.join(dir, '.state', 'forward-observation-authorization.json');
    const nonce = crypto.randomUUID();
    vi.stubEnv('PD_FORWARD_SYNTHETIC_FIXTURE_NONCE', nonce);
    fs.writeFileSync(file, formatForwardObservationAuthorizationFixture(dir, nonce, new Date(Date.now() + 60000).toISOString()));
    const generation = inspectForwardObservationAuthorization(dir).generationDigest;
    expect(generation).toBeTruthy();
    const db = new Database(path.join(dir,'.state','trajectory.db'));
    try {
      applyTrajectorySchemaBase(db);
      const scope = tasks.map((steps, index) => {
        const taskId = 'task-' + index;
        const sessionId = 'private-session-' + index;
        const turnId = 'turn-' + index;
        let version = 0;
        let reminder = false;
        const calls: string[] = [];
        for (const [seq, step] of steps.entries()) {
          const toolName = 'synthetic.verification';
          if (step === 'reminder') { reminder = true; continue; }
          if (step === 'write') version++;
          const params = { version, step };
          const time = new Date(1700000000000 + seq * 1000).toISOString();
          const native = { sessionId, turnId, hostKind: 'codex', toolCallId: 'call-' + seq };
          const input = { ...native, toolName, params, preReceivedAt: time };
          const pre = recordObservationOpportunity(db, input);
          calls.push(pre.opportunityId);
          expect(recordObservationOpportunity(db, input).duplicate).toBe(true);
          const post = db.prepare(`INSERT INTO tool_calls(session_id,turn_id,host_kind,tool_use_id,tool_name,params_json,outcome,created_at)
            VALUES(?,?,'codex',?,?,?,'success',?)`).run(sessionId,turnId,native.toolCallId,toolName,JSON.stringify(params),time);
          expect(linkToolCallToOpportunity(db, { ...native, toolCallRowid: Number(post.lastInsertRowid), outcome: 'success', evidenceAt: time }).status).toBe('linked');
        }
        db.prepare(`INSERT INTO task_outcomes(session_id,task_id,outcome,principle_ids_json,created_at) VALUES(?,?,?,?,?)`)
          .run(sessionId, taskId, steps.at(-1) === 'check' || steps.at(-2) === 'check' ? 'verified' : 'unverified', JSON.stringify([principleId]), new Date().toISOString());
        return { taskId, sessionId, turnId, calls, reminder };
      });
      db.prepare(`INSERT INTO principle_events(principle_id,event_type,payload_json,created_at) VALUES(?,?,?,?)`)
        .run(principleId, 'synthetic_verification_scope.v1', JSON.stringify({ generation, scope }), new Date().toISOString());
    } finally { db.close(); }
    return file;
}
