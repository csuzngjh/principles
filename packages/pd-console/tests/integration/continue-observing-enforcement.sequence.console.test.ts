/**
 * Spec rule-policy-continue-observing-enforcement, task 6.1 (Requirements 4.1, 4.4, 5.1, 5.2, 5.3).
 * ONE real SQLite workspace, the REAL production sequence:
 *   initial shadow approval (observe) -> production RuleHost gate judges a write call (policy_decisions row)
 *   -> Owner clicks "continue observing" WITHOUT enforcement (real HTTP route) -> the gate judges another
 *   write call and writes a NEW policy_decisions row. The Console list shows evaluable === true.
 * Second test replays the Owner's already-broken data shape (latest continue_observing row with NULL
 * enforcement) and the recovery click.
 *
 * Fixture note: the rule uses the shape of the Owner's `rule-pre-delivery-coverage-check-v1` as far as it
 * matters here (a RulePolicyV2 for write-class calls with a `verify` obligation) with an always-applicable
 * `action.kind == write` trigger, so every write call produces a policy decision.
 * The gate half runs in-process through the host-runtime export createProductionRuleHostGate.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRuntimeStateHandle } from '@principles/core/runtime';
import type { HostEvent } from '@principles/core/host';
import { createProductionRuleHostGate, evaluateRuleActivation } from '@principles/host-runtime';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import { SEED_OBSERVE, seedApprovedRulePolicyShadow, withWritableDb } from '../helpers/evaluability-seed.js';

const ACTIVATION_ID = 'act-pre-delivery';
const ARTIFACT_ID = 'pi-art-pre-delivery';
const RULE_ID = 'rule-pre-delivery-coverage-check-v1';
const SESSION = 'sequence-session-1';

let workspaceDir = '';
let projectDir = '';
let priorOwnerId: string | undefined;
let priorCredentialId: string | undefined;
let callCounter = 0;

function policyArtifact(): Record<string, unknown> {
  const facts = (kind: string): Record<string, unknown> => ({ 'action.kind': kind });
  return {
    ruleId: RULE_ID,
    rulePolicy: {
      version: 2,
      principleId: 'P-PRE-DELIVERY-1',
      appliesTo: ['write'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
      obligation: {
        label: 'Check coverage before delivery', acts: ['verify'], customChecks: [],
        freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
      extraExemptPrefixes: [],
      messages: { why: 'Coverage must be checked before delivering edits.' },
      tests: [
        { id: 'source-1', origin: 'source', description: 'the original incident', facts: facts('write'), expect: 'trigger' },
        { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: facts('write'), expect: 'trigger' },
        { id: 'pos-2', origin: 'positive', description: 'another typical call', facts: facts('write'), expect: 'trigger' },
        { id: 'neg-1', origin: 'negative', description: 'an unrelated call', facts: facts('read'), expect: 'no_trigger' },
        { id: 'neg-2', origin: 'negative', description: 'another unrelated call', facts: facts('read'), expect: 'no_trigger' },
      ],
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
  };
}

function writeEvent(): HostEvent {
  callCounter += 1;
  return {
    kind: 'before_tool_call',
    context: { workspaceDir, sessionId: SESSION, toolName: 'write_file', toolCallId: `sequence-call-${callCounter}` },
    rawPayload: { toolInput: { toolName: 'write_file', params: { path: path.join(projectDir, 'src', 'a.ts'), content: 'x' } } },
    source: 'test',
  };
}

interface GateOutcome { faultsAndWarnings: string }
async function runGate(): Promise<GateOutcome> {
  const gate = createProductionRuleHostGate({ hostKind: 'codex', projectDir });
  const result = await gate(writeEvent());
  expect(result.decision).toBe('allow');
  return { faultsAndWarnings: JSON.stringify([result.metadata?.evaluationFaults ?? [], result.warnings ?? []]) };
}

interface DecisionRow { rule_id: string; mode: string; conclusion: string }
interface Snapshot {
  evaluable: ReturnType<typeof evaluateRuleActivation>;
  policyRows: DecisionRow[];
  activationRows: { decision_id: string; decision: string; enforcement_json: string | null }[];
}
async function snapshot(): Promise<Snapshot> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const db = handle.stateManager.connection.getDb();
    return {
      evaluable: evaluateRuleActivation(db, ACTIVATION_ID, ARTIFACT_ID),
      policyRows: db.prepare('SELECT rule_id, mode, conclusion FROM policy_decisions WHERE activation_id = ? ORDER BY decided_at, rowid')
        .all(ACTIVATION_ID) as DecisionRow[],
      activationRows: db.prepare('SELECT decision_id, decision, enforcement_json FROM activation_decisions WHERE activation_id = ? ORDER BY decided_at, rowid')
        .all(ACTIVATION_ID) as Snapshot['activationRows'],
    };
  } finally {
    await handle.close();
  }
}

async function withServer<T>(run: (base: string) => Promise<T>): Promise<T> {
  const services = await initServices(workspaceDir);
  const server = http.createServer(handleRequest(services));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}

/** The Owner's click: continue observing, no enforcement in the body. */
async function ownerClicksContinueObserving(base: string, key: string): Promise<void> {
  const response = await fetch(`${base}/api/activations/${ACTIVATION_ID}/continue-observing`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotencyKey: key, reasonCode: 'collect_more_evidence' }),
  });
  expect(response.status, await response.text()).toBe(200);
}

async function listedEvaluability(base: string): Promise<unknown> {
  const response = await fetch(`${base}/api/activations`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: { activations: { activationId: string; evaluability?: unknown }[] } };
  const record = body.data.activations.find(a => a.activationId === ACTIVATION_ID);
  expect(record, 'activation listed').toBeDefined();
  return record?.evaluability;
}

beforeEach(async () => {
  priorOwnerId = process.env.PD_OWNER_ID;
  priorCredentialId = process.env.PD_OWNER_CREDENTIAL_ID;
  process.env.PD_OWNER_ID = 'owner-evaluability-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'credential-evaluability-test';
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-continue-sequence-'));
  projectDir = path.join(workspaceDir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID, policyArtifact());
});
afterEach(async () => {
  if (priorOwnerId === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwnerId;
  if (priorCredentialId === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredentialId;
  await closeServices();
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('real sequence: approval -> gate -> Owner continue-observing -> gate (task 6.1)', () => {
  it('keeps judging write calls after continue-observing without enforcement, with the original enforcement', async () => {
    // (1)+(2) initial approval with observe; the gate judges a write call BEFORE the click.
    const initial = await snapshot();
    expect(initial.evaluable).toEqual({ evaluable: true });
    expect(JSON.parse(String(initial.activationRows[0]?.enforcement_json))).toEqual(SEED_OBSERVE);
    await runGate();
    const before = await snapshot();
    expect(before.policyRows).toHaveLength(1);
    expect(before.policyRows[0]).toMatchObject({ rule_id: RULE_ID, mode: 'shadow' });

    await withServer(async (base) => {
      // (3) the Owner's click, through the real route, without enforcement.
      await ownerClicksContinueObserving(base, 'sequence-continue-1');
      // (4) another write-class call: a NEW policy decision for the same rule, no enforcement_missing.
      const outcome = await runGate();
      expect(outcome.faultsAndWarnings).not.toContain('enforcement_missing');
      const after = await snapshot();
      expect(after.policyRows).toHaveLength(before.policyRows.length + 1);
      expect(after.policyRows[1]).toMatchObject({ rule_id: RULE_ID, mode: 'shadow' });
      expect(['observe', 'unknown']).toContain(after.policyRows[1]?.conclusion);
      // (5) the Console list and the production verdict agree the rule is evaluable.
      expect(await listedEvaluability(base)).toEqual({ evaluable: true });
      expect(after.evaluable).toEqual({ evaluable: true });
      // (6) the effective enforcement (latest decision row the gate binds) equals the initial observe enforcement.
      expect(after.activationRows).toHaveLength(2);
      expect(after.activationRows[1]?.decision).toBe('continue_observing');
      expect(JSON.parse(String(after.activationRows[1]?.enforcement_json))).toEqual(SEED_OBSERVE);
    });
  });

  it('replays the Owner\'s broken data shape: not evaluable and silent, then one click recovers it (Requirement 5)', async () => {
    // The legacy bad row, written with the raw writer exactly like the Owner's decision-07facb46...
    await withWritableDb(workspaceDir, (db) => {
      const approved = db.prepare('SELECT artifact_digest FROM activation_decisions WHERE activation_id = ?').get(ACTIVATION_ID) as { artifact_digest: string };
      db.prepare(`INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
         principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at)
        VALUES ('dec-legacy-null', 'dec-legacy-null-key', 'activation', ?, ?, ?, NULL, 'continue_observing',
         'configured_owner', 'owner-evaluability-test', 'local_owner_session', 'credential-evaluability-test', 'collect_more_evidence', '2026-12-10T00:00:00.000Z')`)
        .run(ACTIVATION_ID, ARTIFACT_ID, approved.artifact_digest);
    });

    await withServer(async (base) => {
      // Broken state: not evaluable, the gate writes no policy decision, the Console says so.
      const broken = await snapshot();
      expect(broken.evaluable).toMatchObject({ evaluable: false });
      expect(JSON.stringify(broken.evaluable)).toContain('enforcement_missing');
      await runGate();
      expect((await snapshot()).policyRows).toHaveLength(0);
      expect(await listedEvaluability(base)).toEqual({ evaluable: false, reasonCode: 'enforcement_missing' });

      // The Owner's recovery click (continue observing, no enforcement).
      await ownerClicksContinueObserving(base, 'sequence-recover-1');
      const recovered = await snapshot();
      expect(recovered.evaluable).toEqual({ evaluable: true });
      expect(recovered.activationRows).toHaveLength(3);
      expect(JSON.parse(String(recovered.activationRows[2]?.enforcement_json))).toEqual(SEED_OBSERVE);
      expect(await listedEvaluability(base)).toEqual({ evaluable: true });

      // The gate judges again and writes a policy decision.
      const outcome = await runGate();
      expect(outcome.faultsAndWarnings).not.toContain('enforcement_missing');
      const after = await snapshot();
      expect(after.policyRows).toHaveLength(1);
      expect(after.policyRows[0]).toMatchObject({ rule_id: RULE_ID, mode: 'shadow' });
    });
  });
});
