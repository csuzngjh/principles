/**
 * Property 25 (Mode_CLI half): `pd mode waive` never records more waivers than
 * the rule's quota (SPEC-PD-RULE-POLICY-001 v0.4 Requirement 12.6; design.md
 * Property 25). The judgement half ("waived iff unmet and a timely waiver")
 * is in principles-core `policy-evaluator.property.test.ts`.
 *
 * Real temp state.db / trajectory.db and the real handler; only the policy
 * seam is injected (phase 2's seam answers "no active policy"). A quota of 0
 * is modelled as the seam answering `null`, because `WaiverPolicy.quota` is at
 * least 1 and a rule without waivers is "not allowed".
 *
 * Validates: Requirements 10.6, 12.6
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { handleModeWaive } from '../mode.js';
import type { ModePolicySeam } from '../mode-rule-policy-seam.js';

const NOW = new Date('2026-12-05T10:00:00.000Z');
const REASON = 'This rule does not apply here because the change only touches docs.';
const GOVERNED = 'rule-a';

let gov = '';
let project = '';
let sessionCounter = 0;
const stdout: string[] = [];

type Call = 'governed' | 'other_rule';

function seamFor(quota: number): ModePolicySeam {
  return {
    loadRequiredCustomCheckIds: () => undefined,
    loadWaiverPolicy: ({ ruleId }) => (ruleId === GOVERNED && quota >= 1 ? { quota, obligationLabel: { 'zh-CN': '先查证再改动', en: 'investigate first' } } : null),
  };
}

function newSession(): string {
  sessionCounter += 1;
  const id = `quota-session-${sessionCounter}`;
  const db = new Database(resolveTrajectoryDbPath(gov));
  try {
    db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run(id, NOW.toISOString(), NOW.toISOString());
  } finally {
    db.close();
  }
  return id;
}

function storedWaivers(session: string): number {
  const db = new Database(resolveStateDbPath(gov), { readonly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM mode_declarations WHERE host_session_id = ? AND record_kind = 'waiver'").get(session) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

async function waive(session: string, rule: string, seam: ModePolicySeam): Promise<Record<string, unknown>> {
  stdout.length = 0;
  await handleModeWaive({ workspace: gov, project, session, rule, reason: REASON, host: 'openclaw', json: true }, { seam, now: () => NOW });
  process.exitCode = undefined;
  expect(stdout).toHaveLength(1);
  const parsed: unknown = JSON.parse(stdout[0] ?? '');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('pd mode waive --json must print one object');
  return Object.fromEntries(Object.entries(parsed));
}

beforeAll(() => {
  gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-waive-quota-gov-'));
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-waive-quota-proj-'));
  const connection = new SqliteConnection(gov);
  connection.getDb();
  connection.close();
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(gov)), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(gov));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, host_kind TEXT)');
  } finally {
    db.close();
  }
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.map(String).join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const dir of [gov, project]) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Property 25: waiver quota (Mode_CLI)', () => {
  // Validates: Requirements 10.6, 12.6
  it('Property 25: successful waivers never exceed the quota; the rest are quota_exhausted or not_allowed', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 }),
        fc.array(fc.constantFrom<Call>('governed', 'governed', 'governed', 'other_rule'), { maxLength: 8 }),
        async (quota, calls) => {
          const seam = seamFor(quota);
          const session = newSession();
          let accepted = 0;
          let governedAccepted = 0;
          for (const call of calls) {
            const out = await waive(session, call === 'governed' ? GOVERNED : 'rule-zzz', seam);
            if (out.status === 'waived') {
              accepted += 1;
              if (call === 'governed') governedAccepted += 1;
              expect(out.remaining).toBe(quota - governedAccepted);
            } else {
              expect(out.status).toBe('refused');
              const expectedReason = call === 'other_rule' || quota === 0 ? 'waiver_not_allowed' : 'waiver_quota_exhausted';
              expect(out.reason).toBe(expectedReason);
            }
          }
          expect(accepted).toBeLessThanOrEqual(quota);
          expect(governedAccepted).toBe(Math.min(calls.filter((call) => call === 'governed').length, quota));
          expect(storedWaivers(session)).toBe(accepted);
        },
      ),
      { numRuns: 50 },
    );
  });
});
