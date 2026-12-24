/**
 * Turn-end pushback day cap — REAL multi-process contention (SPEC-PD-RULE-POLICY-IMPACT-001 T04,
 * ERR-235: no mocks, no worker threads, no sequential calls).
 *
 * Before this change the cap was "count the sent rows, then send", plus an in-process counter
 * for sends whose row was not written yet. Each OpenClaw host process (and each hook
 * invocation the host spawns) has its own counter, so several processes deciding at the same
 * time each saw a free day and each sent: a session could get far more than five pushbacks.
 *
 * Now a turn takes a slot in `policy_pushback_sends` before it sends. The critical section is
 * `SqliteDecisionLedgerStore.write` → better-sqlite3 `transaction(...).immediate()`: the
 * database write lock (BEGIN IMMEDIATE) is held from the cap count through the insert, so of
 * several processes taking the last slot at once exactly one gets it.
 *
 * More contenders than the cap allows are forked from separate processes and released
 * together; afterwards exactly `cap` sends, `cap` reservations and `cap` ledger rows that
 * claim a send must exist.
 */
import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createWorkspace, removeWorkspace } from './helpers/rule-policy-gate-fixture.js';
import { seedTurnEndPushbackPolicy } from './helpers/turn-end-policy-fixture.js';

/** Fixed helper script (literal path relative to this file; only data on argv). It imports the BUILT hook from host-runtime's dist, so the package must be built before tests run, as CI does. */
const CHILD_SCRIPT = fileURLToPath(new URL('./helpers/turn-end-pushback-child.mjs', import.meta.url));
const SESSION = 'turn-end-session';
const SESSION_KEY = 'agent:main:turn-end-session';
const CAP = 5;
const CONTENDERS = 8;

interface ChildVerdict {
  readonly runId: string;
  readonly exitCode: number | null;
  readonly pushback: string;
}

async function waitFor(ready: () => boolean, what: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Forks the contenders, releases them together and returns each one's verdict. */
async function raceContenders(gov: string, project: string, outDir: string): Promise<ChildVerdict[]> {
  const runIds = Array.from({ length: CONTENDERS }, (_unused, index) => `run-race-${index + 1}`);
  const children = runIds.map((runId, index) => {
    const child = fork(CHILD_SCRIPT, [gov, project, SESSION, SESSION_KEY, runId, String(index * 25), outDir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => { stderr += String(chunk); });
    const exited = new Promise<{ readonly exitCode: number | null; readonly stderr: string }>((resolve) => {
      child.on('exit', (exitCode) => resolve({ exitCode, stderr }));
    });
    return { runId, exited };
  });

  // Every contender is loaded and parked; release them in the same instant.
  const ready = () => runIds.every((runId) => fs.existsSync(path.join(outDir, `ready-${runId}`)));
  await waitFor(ready, 'every contender to be parked', 60000);
  fs.writeFileSync(path.join(outDir, 'go'), 'go');

  const verdicts: ChildVerdict[] = [];
  for (const child of children) {
    const { exitCode, stderr } = await child.exited;
    const errorFile = path.join(outDir, `error-${child.runId}.txt`);
    if (exitCode !== 0) throw new Error(`${child.runId} exited with ${exitCode}: ${fs.existsSync(errorFile) ? fs.readFileSync(errorFile, 'utf8') : stderr}`);
    const result = JSON.parse(fs.readFileSync(path.join(outDir, `result-${child.runId}.json`), 'utf8')) as { pushback: string };
    verdicts.push({ runId: child.runId, exitCode, pushback: result.pushback });
  }
  return verdicts;
}

describe('turn-end pushback day cap across processes', () => {
  it('sends exactly five pushbacks when more processes than the cap race for the sixth slot', { timeout: 120_000 }, async () => {
    const workspace = createWorkspace();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pushback-capacity-'));
    try {
      await seedTurnEndPushbackPolicy(workspace, 'code_tool_hook_live_activate');
      const verdicts = await raceContenders(workspace.gov, workspace.project, outDir);

      const sends = fs.readFileSync(path.join(outDir, 'sends.txt'), 'utf8').split('\n').filter((line) => line.length > 0);
      // Exactly `cap` grants.
      expect(sends).toHaveLength(CAP);
      expect(verdicts.map((verdict) => verdict.pushback).sort()).toEqual(['cap_reached', 'cap_reached', 'cap_reached', 'sent', 'sent', 'sent', 'sent', 'sent']);

      const db = workspace.connection.getDb();
      // The immutable original judgments and their exactly linked receipts agree with the grants.
      const rows = db.prepare('SELECT decision_id, trace_json FROM policy_decisions').all() as { decision_id: string; trace_json: string }[];
      const sentRows = rows.filter((row) => workspace.ledger.getDecision(row.decision_id)?.trace.notes.includes('pushback_sent'));
      expect(rows).toHaveLength(CONTENDERS);
      expect(rows.every((row) => !(JSON.parse(row.trace_json) as { notes: string[] }).notes.includes('pushback_sent'))).toBe(true);
      expect(sentRows).toHaveLength(CAP);
      const reservations = db.prepare('SELECT status, detail FROM policy_pushback_sends').all() as { status: string; detail: string | null }[];
      expect(reservations).toHaveLength(CAP);
      expect(reservations.every((reservation) => reservation.status === 'settled' && reservation.detail === 'pushback_settled:completed:ok')).toBe(true);
      // The verdicts agree with the records: every child that believed it sent left exactly one trace of each kind.
      expect(verdicts.filter((verdict) => verdict.pushback === 'sent').map((verdict) => verdict.runId).sort()).toEqual(sends.sort());
    } finally {
      removeWorkspace(workspace);
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
