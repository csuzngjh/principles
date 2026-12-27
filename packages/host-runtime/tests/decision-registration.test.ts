import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computeEffectivePdConfig } from '@principles/core/runtime';
import { SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  createDecisionRegistrationCapability,
  isDecisionRegistrationEnabledForHost,
  PENDING_DECISION_PROTOCOL,
  registerModeDeclaration,
  validatePendingDecisionRegistration,
} from '../src/decision-registration.js';
import { digestDecisionRegistrationInput } from '../src/decision-delivery/host-decision-attestation.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const BLOCK = { start: 'block' as const, escalateAfterReminders: null, waiverQuota: 1 };
const LIVE = 'code_tool_hook_live_activate' as const;

let workspace: Workspace;

function writeConfig(enabledHosts: ('codex' | 'workbuddy' | 'openclaw')[] | null) {
  const pdDir = path.join(workspace.gov, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  const base = computeEffectivePdConfig(null).config;
  const payload = enabledHosts === null ? base : { ...base, decisionRegistration: { enabledHosts } };
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), JSON.stringify(payload), 'utf8');
}

const VALID_INPUT = {
  situation: 'substantial',
  decision: 'Read files first and keep edits strictly within src/.',
  goal: 'Inspect auth module behavior',
  doneWhen: 'Produce a concrete review with citations',
  readOnly: true,
};

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => {
  vi.restoreAllMocks();
  removeWorkspace(workspace);
});

describe('isDecisionRegistrationEnabledForHost', () => {
  it('returns true only when live config enables the exact host', () => {
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'codex')).toBe(false);
    writeConfig(['codex']);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'codex')).toBe(true);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'workbuddy')).toBe(false);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'openclaw')).toBe(false);
  });
});

describe('registerModeDeclaration', () => {
  it('fails closed with schema_not_ready when provenance columns are missing', async () => {
    const db = workspace.connection.getDb();
    db.exec('DROP TABLE IF EXISTS mode_declarations');
    db.exec(`
      CREATE TABLE mode_declarations (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        record_kind TEXT NOT NULL,
        host_kind TEXT NOT NULL,
        project_workspace_path TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        act_registry_version INTEGER NOT NULL,
        actor_kind TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      )
    `);
    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot: fs.realpathSync.native(workspace.project),
      sessionId: 'sess-schema',
      input: VALID_INPUT,
    });
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') {
      expect(result.reason).toBe('schema_not_ready');
      expect(result.missingColumns).toContain('source_invocation_key');
    }
  });

  it('computes real obligation, check, and nextAction from live rules and cross-check', async () => {
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-live-1',
      action: LIVE,
      enforcement: BLOCK,
      acts: ['scope', 'verify'],
    });
    const projectRoot = fs.realpathSync.native(workspace.project);
    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot,
      sessionId: 'sess-live-1',
      input: {
        situation: 'substantial',
        decision: 'Declare scope before modifying source files.',
        scope: { inScope: ['src'], outOfScope: [] },
      },
      crossCheckOverride: async () => ({
        acts: {},
        principles: { status: 'checked', entries: [{ principleId: 'p-1', status: 'active_in_workspace' }] },
      }),
    });
    expect(result.status).toBe('registered');
    if (result.status !== 'registered') return;
    expect(result.obligation).toBe('outstanding');
    expect(result.check).toBe('no_conflict_observed');
    expect(result.nextAction).toContain('verify');
  });

  it('reports principle_cross_check_unavailable warning when cross-check degrades', async () => {
    const projectRoot = fs.realpathSync.native(workspace.project);
    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot,
      sessionId: 'sess-warn-1',
      input: VALID_INPUT,
      crossCheckOverride: async () => ({
        acts: {},
        principles: { status: 'unavailable', entries: [] },
      }),
    });
    expect(result.status).toBe('registered');
    if (result.status !== 'registered') return;
    expect(result.warnings).toContain('principle_cross_check_unavailable');
  });

  it('recovers via bounded read-back returning replayed registered when commit succeeded before error', async () => {
    const projectRoot = fs.realpathSync.native(workspace.project);
    const invocationKey = digestDecisionRegistrationInput(['codex', 'inst-1', 'sess-rb', 'turn-1', 'call-1']);
    const requestDigest = digestDecisionRegistrationInput(VALID_INPUT);
    const realStore = new SqliteModeDeclarationStore(workspace.connection);
    realStore.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectRoot,
      hostSessionId: 'sess-rb',
      source: { invocationKey, requestDigest },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: VALID_INPUT.decision },
        mode: 'clarify',
        acts: {
          clarify: { goal: VALID_INPUT.goal, doneWhen: VALID_INPUT.doneWhen, constraints: [], openQuestions: [] },
        },
        decisionBasis: { principles: [], rationale: VALID_INPUT.decision, readOnly: true },
      },
      now: new Date(),
    });
    vi.spyOn(SqliteModeDeclarationStore.prototype, 'declare').mockImplementationOnce(() => {
      throw new Error('simulated_post_commit_error');
    });

    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot,
      sessionId: 'sess-rb',
      input: VALID_INPUT,
      source: { invocationKey, requestDigest },
    });
    expect(result.status).toBe('registered');
    if (result.status !== 'registered') return;
    expect(result.replayed).toBe(true);
    expect(realStore.findBySourceInvocationKey(invocationKey)).not.toBeNull();
  });

  it('returns unconfirmed with lookupRef when post-write error has no committed row', async () => {
    const projectRoot = fs.realpathSync.native(workspace.project);
    const invocationKey = digestDecisionRegistrationInput(['codex', 'inst-1', 'sess-unconf', 'turn-1', 'call-1']);
    const requestDigest = digestDecisionRegistrationInput(VALID_INPUT);
    vi.spyOn(SqliteModeDeclarationStore.prototype, 'declare').mockImplementationOnce(() => {
      throw new Error('simulated_write_error');
    });

    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot,
      sessionId: 'sess-unconf',
      input: VALID_INPUT,
      source: { invocationKey, requestDigest },
    });
    expect(result.status).toBe('unconfirmed');
    if (result.status !== 'unconfirmed') return;
    expect(result.reason).toBe('commit_unknown');
    expect(result.lookupRef).toBe(invocationKey.slice(0, 12));
  });
});

describe('validatePendingDecisionRegistration', () => {
  it('validates without writing any rows to mode_declarations', () => {
    writeConfig(['workbuddy']);
    const projectRoot = fs.realpathSync.native(workspace.project);
    const result = validatePendingDecisionRegistration({
      connection: workspace.connection,
      governanceWorkspace: workspace.gov,
      host: 'workbuddy',
      projectRoot,
      input: VALID_INPUT,
      ttlMs: 5_000,
      now: new Date('2026-12-27T00:00:00.000Z'),
    });
    expect(result.status).toBe('pending_host_confirmation');
    if (result.status !== 'pending_host_confirmation') return;
    expect(result.protocol).toBe(PENDING_DECISION_PROTOCOL);
    expect(result.inputDigest).toBe(digestDecisionRegistrationInput(VALID_INPUT));
    expect(result.expiresAt).toBe('2026-12-27T00:00:05.000Z');

    const countRow = workspace.connection.getDb().prepare('SELECT COUNT(*) AS n FROM mode_declarations').get() as { n: number };
    expect(countRow.n).toBe(0);
  });

  it('refuses when host is not enabled in live config', () => {
    writeConfig(['codex']);
    const projectRoot = fs.realpathSync.native(workspace.project);
    const result = validatePendingDecisionRegistration({
      connection: workspace.connection,
      governanceWorkspace: workspace.gov,
      host: 'workbuddy',
      projectRoot,
      input: VALID_INPUT,
    });
    expect(result.status).toBe('refused');
    if (result.status === 'refused') {
      expect(result.reason).toBe('host_decision_registration_disabled');
    }
  });
});

describe('createDecisionRegistrationCapability', () => {
  it('delegates through registerModeDeclaration and enforces live stillAuthorized', async () => {
    const projectRoot = fs.realpathSync.native(workspace.project);
    const capability = createDecisionRegistrationCapability(workspace.connection, 'codex', () => ({
      instanceId: 'inst-cap-1',
      projectRoot,
      sessionId: 'sess-cap-1',
      callId: 'call-cap-1',
      turnId: 'turn-cap-1',
      stillAuthorized: () => true,
      crossCheck: async () => ({ acts: {} }),
    }));
    const controller = new AbortController();
    const res = await capability.submit(VALID_INPUT, {}, controller.signal) as { status: string; revision?: number };
    expect(res.status).toBe('registered');
    expect(res.revision).toBe(1);
  });
});
