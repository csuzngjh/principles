import { seedLedgerFixture } from "../sqlite-ledger-fixture.js";
/**
 * Handler contract tests for `pd principles effectiveness` (PRI-1295,
 * SPEC-PD-PIPELINE-SPINE-001 §6 Phase 5).
 *
 * Real path: the read model is NOT mocked. The handler runs against real
 * temp workspaces (ledger file + production-schema state.db + trajectory.db)
 * and the real core read model, so the pd-cli → `@principles/core/runtime`
 * consumption is exercised end to end (EP-02: production path, not helpers).
 *
 * Shell contract only — evidence rules and verdicts are owned and tested by
 * core (principle-effectiveness-read-model.test.ts):
 *   - cli-1-strict-json: --json stdout is exactly one JSON object
 *   - cli-2-exit-stops / cli-6-output-next-action: a report that could not be
 *     answered exits 1 and carries a reason + next action
 *   - cli-5-failure-no-mutation: argument validation precedes any filesystem
 *     access
 *
 * Envelopes for failures that produce no report at all (unresolvable
 * workspace, unexpected read error) are covered by
 * principles-effectiveness-failures.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { SqliteConnection } from '@principles/core';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { seedCohort, expected } from '../../../principles-core/tests/fixtures/follow-up-fixture.js';
import { Command } from 'commander';
import { registerPrinciplesEffectivenessCommand, handlePrinciplesEffectiveness } from '../../src/commands/principles-effectiveness.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P_UNKNOWN = '33333333-3333-4333-8333-333333333333';
const ART_1 = 'art-00000000-0000-4000-8000-000000000001';
const ACT_1 = 'act-00000000-0000-4000-8000-000000000001';
const ACTIVATED_AT = '2026-10-01T00:00:00.000Z';

const workspaces: string[] = [];

function writeLedger(dir: string, ids: readonly string[]): void {
  const stateDir = path.join(dir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const principles: Record<string, unknown> = {};
  for (const id of ids) {
    principles[id] = {
      id, version: 1, text: 'verify first', triggerPattern: 'when in doubt', action: 'check',
      status: 'active', derivedFromPainIds: [],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }
  seedLedgerFixture(stateDir, {
    _tree: { principles, rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00.000Z' },
  });
}

/**
 * A workspace where P1 is activated and was returned to one session, with no
 * behavior evidence of any kind — the most common real state.
 */
function makeWorkspace(options: { trajectoryDb?: boolean; ledger?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-principles-effectiveness-'));
  workspaces.push(dir);
  if (options.ledger !== false) writeLedger(dir, [P1]);

  const connection = new SqliteConnection({ workspaceDir: dir });
  try {
    const db = connection.getDb();
    db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
        lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'prompt', ?, ?, NULL, '[]', 'validated', '{}', ?, ?)
    `).run(ART_1, `task-${ART_1}`, P1, ACTIVATED_AT, ACTIVATED_AT);
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES (?, ?, ?, 'prompt', 'activate', 'prompt', ?, NULL, NULL)
    `).run(ACT_1, `idem-${ACT_1}`, ART_1, ACTIVATED_AT);
    db.prepare(`
      INSERT INTO principle_applications (principle_id, activation_id, rule_id, channel, level, kind, session_id, tool_name, file_path, digest, created_at)
      VALUES (?, NULL, NULL, 'prompt', 'presence', 'prompt_injected', 'sess-1', NULL, NULL, NULL, ?)
    `).run(P1, ACTIVATED_AT);
  } finally {
    connection.close();
  }

  if (options.trajectoryDb !== false) {
    fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
    const trajectory = new Database(path.join(dir, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(trajectory);
    trajectory.close();
  }
  return dir;
}

function parseJson(text: string): Record<string, unknown> {
  // rc-1/rc-2: narrow from unknown before touching fields (trusted test stdout).
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object but got: ${typeof parsed}`);
  }
  return parsed as Record<string, unknown>;
}

describe('pd principles effectiveness — handler contract (real read model)', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrWriteSpy: ReturnType<typeof vi.spyOn>;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    stderrWriteSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrWriteSpy.mockRestore();
    process.exitCode = originalExitCode;
    for (const ws of workspaces.splice(0)) {
      try {
        fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows can briefly hold SQLite handles after close; cleanup failure must not fail the test.
      }
    }
  });

  function stdoutText(): string {
    return stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  function stderrText(): string {
    return stderrWriteSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
  }

  it('T19 parses the explicit --follow-up projection without changing the standard report', async () => {
    const ws = makeWorkspace();
    try {
      seedCohort(ws, P1);
      const program = new Command();
      registerPrinciplesEffectivenessCommand(program);
      await program.parseAsync(['effectiveness', '--principle-id', P1, '-w', ws, '--follow-up', '--json'], { from: 'user' });
      expect(parseJson(stdoutText())).toMatchObject(expected);
      expect(stderrText()).toBe('');
    } finally { vi.unstubAllEnvs(); }
  });

  it('--json prints exactly one JSON object and exits 0 for an activated principle without behavior evidence (cli-1)', async () => {
    const ws = makeWorkspace();

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: ws, json: true });

    // One console.log call = one JSON document; nothing else reaches stdout or stderr.
    expect(stdoutSpy.mock.calls.length).toBe(1);
    expect(stderrText()).toBe('');
    expect(process.exitCode).toBeUndefined();

    const report = parseJson(stdoutText());
    expect(report.schemaVersion).toBe('pd.principle-effectiveness.v1');
    expect(report.readOnly).toBe(true);
    expect(report.principleId).toBe(P1);
    expect(report.status).toBe('ok');
    expect(report.verdict).toBe('insufficient_evidence');
    expect(report.reason).toBeUndefined();
    expect(report.nextAction).toBeUndefined();

    const activations = report.activations as Record<string, unknown>;
    expect(activations.count).toBe(1);
    expect(activations.firstActivatedAt).toBe(ACTIVATED_AT);
    const delivery = report.delivery as Record<string, unknown>;
    expect(delivery.sessionsWithPresence).toBe(1);
    expect(delivery.subagentSessionsWithPresence).toBe(0);
  });

  it('a readable but partial answer is still an answer: degraded exits 0 with reason + nextAction (rc-9 / cli-6)', async () => {
    const ws = makeWorkspace({ trajectoryDb: false });

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: ws, json: true });

    expect(stderrText()).toBe('');
    expect(process.exitCode).toBeUndefined();
    const report = parseJson(stdoutText());
    expect(report.status).toBe('degraded');
    expect(report.reason).toBe('partial_sources');
    expect(typeof report.nextAction).toBe('string');
    expect((report.nextAction as string).length).toBeGreaterThan(0);
    expect(report.missingEvidence).toContain('trajectory_db_unavailable');
    // The unreadable source is named, never presented as "no Pain".
    expect((report.sources as Record<string, unknown>).trajectoryDb).toBe('missing');
  });

  it('an unknown principle exits 1 and the report itself names the reason and the next action (cli-2 / cli-6)', async () => {
    const ws = makeWorkspace();

    await handlePrinciplesEffectiveness({ principleId: P_UNKNOWN, workspace: ws, json: true });

    expect(process.exitCode).toBe(1);
    expect(stderrText()).toBe('');
    const report = parseJson(stdoutText());
    expect(report.status).toBe('principle_not_found');
    expect(report.reason).toBe('principle_not_found');
    expect(typeof report.nextAction).toBe('string');
    // Not-found is not an empty tally: no section claims "observed nothing".
    expect(report.verdict).toBe('insufficient_evidence');
    expect(report.missingEvidence).toEqual(['principle_not_found']);
  });

  it('a workspace without the ledger exits 1 with source_missing instead of an empty report (rc-3 / rc-9)', async () => {
    const ws = makeWorkspace({ ledger: false, trajectoryDb: false });
    // Model a table-less pre-cutover 004 store, not a missing JSON file.
    const db = new Database(path.join(ws, '.pd', 'state.db'));
    try { db.exec('DROP TABLE IF EXISTS principles; DROP TABLE IF EXISTS rule_candidate_bindings; DROP TABLE IF EXISTS principle_ledger_meta'); } finally { db.close(); }

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: ws, json: true });

    expect(process.exitCode).toBe(1);
    const report = parseJson(stdoutText());
    expect(report.status).toBe('source_missing');
    expect(typeof report.nextAction).toBe('string');
    expect((report.sources as Record<string, unknown>).ledger).toBe('missing');
  });

  it('a missing --principle-id fails on stderr before any filesystem access (cli-2 / cli-5 / cli-6)', async () => {
    // The path does not exist: if the handler touched the workspace before
    // validating its argument it would report workspace/ledger failures instead,
    // and a non-read-only implementation could create it.
    const neverCreated = path.join(os.tmpdir(), `pd-principles-effectiveness-absent-${String(process.pid)}-${String(Date.now())}`);

    await handlePrinciplesEffectiveness({ workspace: neverCreated, json: true });

    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const error = parseJson(stderrText());
    expect(error).toEqual({
      ok: false,
      reason: 'principle_id_required',
      message: expect.any(String),
      nextAction: expect.any(String),
    });
    expect(fs.existsSync(neverCreated)).toBe(false);
  });

  it('a whitespace-only --principle-id is treated as missing', async () => {
    await handlePrinciplesEffectiveness({ principleId: '   ', workspace: os.tmpdir(), json: true });

    expect(process.exitCode).toBe(1);
    expect(parseJson(stderrText()).reason).toBe('principle_id_required');
    expect(stdoutText()).toBe('');
  });

  it('text mode prints a human summary (no JSON) with the verdict and the honesty notes', async () => {
    const ws = makeWorkspace();

    await handlePrinciplesEffectiveness({ principleId: P1, workspace: ws, json: false });

    expect(process.exitCode).toBeUndefined();
    expect(stderrText()).toBe('');
    const text = stdoutText();
    expect(stdoutSpy.mock.calls.length).toBe(1);
    expect(text).toContain(`Principle:   ${P1}`);
    expect(text).toContain('Verdict:     insufficient_evidence');
    expect(text).toContain('Delivery:    sessions=1');
    expect(text).toContain('[read-only]');
    expect(text).toContain('Semantics:');
    expect(text).toContain('do not prove the principle is effective');
    expect(text.trimStart().startsWith('{')).toBe(false);
  });

  it('text mode reports a failure on stderr with Error/Next lines and nothing on stdout', async () => {
    await handlePrinciplesEffectiveness({ workspace: os.tmpdir(), json: false });

    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const text = stderrText();
    expect(text).toContain('Error: --principle-id <id> is required');
    expect(text).toContain('Next: ');
  });
});
