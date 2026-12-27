import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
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
import { collectDecisionChainEvidenceForDiagnosis } from '../src/decision-consistency.js';
import { digestDecisionRegistrationInput } from '../src/decision-delivery/host-decision-attestation.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const BLOCK = { start: 'block' as const, escalateAfterReminders: null, waiverQuota: 1 };
const LIVE = 'code_tool_hook_live_activate' as const;

let workspace: Workspace;

function writeConfig(enabledHosts: ('codex' | 'workbuddy' | 'openclaw')[] | null) {
  const pdDir = path.join(workspace.gov, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  const base = computeEffectivePdConfig(null).config;
  if (enabledHosts === null) delete base.decisionRegistration;
  else base.decisionRegistration = { enabledHosts };
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), JSON.stringify(base), 'utf8');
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
  it('defaults missing workspace and legacy config to three hosts; respects exact explicit live settings', () => {
    for (const host of ['codex', 'openclaw', 'workbuddy'] as const) {
      expect(isDecisionRegistrationEnabledForHost(workspace.gov, host)).toBe(true);
    }
    writeConfig(null);
    for (const host of ['codex', 'openclaw', 'workbuddy'] as const) {
      expect(isDecisionRegistrationEnabledForHost(workspace.gov, host)).toBe(true);
    }
    writeConfig([]);
    for (const host of ['codex', 'openclaw', 'workbuddy'] as const) {
      expect(isDecisionRegistrationEnabledForHost(workspace.gov, host)).toBe(false);
    }
    writeConfig(['codex']);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'codex')).toBe(true);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'workbuddy')).toBe(false);
    expect(isDecisionRegistrationEnabledForHost(workspace.gov, 'openclaw')).toBe(false);
  });
});

describe('registerModeDeclaration', () => {
  it('registers native V2 in the same and a new OpenClaw session despite a retired V1 row', async () => {
    const db = workspace.connection.getDb();
    const projectRoot = fs.realpathSync.native(workspace.project);
    const legacy = '{"acts":{"scope":{"inScope":["src/a.ts"],"outOfScope":[]}},"mode":"plan","situation":{"class":"substantial","reason":"before V2"},"version":1}';
    db.prepare(`
      INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id,
        revision, content_json, content_digest, act_ids_json, scope_json, situation_class,
        cross_check_json, act_registry_version, actor_kind, recorded_at)
      VALUES ('declaration','openclaw',?,'sess-old',1,?,?,'["scope"]','["src/a.ts"]','substantial','{}',1,'host_agent',?)
    `).run(projectRoot, legacy, createHash('sha256').update(legacy).digest('hex'), new Date('2026-12-25T10:00:00.000Z').toISOString());
    const readOld = () => db.prepare("SELECT * FROM mode_declarations WHERE host_session_id='sess-old' AND revision=1").get();
    const old = readOld();
    const store = new SqliteModeDeclarationStore(workspace.connection);
    expect(store.listForSession('openclaw', projectRoot, 'sess-old')).toEqual([]);
    for (const [sessionId, revision] of [['sess-old', 2], ['sess-new', 1]] as const) {
      const source = {
        invocationKey: digestDecisionRegistrationInput(['openclaw', 'installation', sessionId, 'turn', 'call']),
        requestDigest: digestDecisionRegistrationInput(VALID_INPUT),
      };
      const args = {
        connection: workspace.connection, host: 'openclaw' as const, projectRoot, sessionId, input: VALID_INPUT,
        source, crossCheckOverride: async () => ({ acts: {} }),
      };
      const first = await registerModeDeclaration(args);
      expect(first).toMatchObject({ status: 'registered', revision });
      const replay = await registerModeDeclaration(args);
      expect(replay).toMatchObject({ status: 'registered', revision });
      expect(store.listForSession('openclaw', projectRoot, sessionId)).toEqual([
        expect.objectContaining({ revision, declaration: expect.objectContaining({ version: 2 }) }),
      ]);
    }
    expect(readOld()).toEqual(old);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mode_declarations').get()).toEqual({ n: 3 });
  });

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

  it('keeps target obligations unknown without a concrete action', async () => {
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
    expect(result.obligation).toBe('unknown');
    expect(result.check).toBe('no_conflict_observed');
    expect(result.nextAction).not.toContain('verify');
  });

  it('never grants satisfaction for a not-run check or narrows permissions for an unknown reference', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live-2', action: LIVE, enforcement: BLOCK, acts: ['verify'] });
    const result = await registerModeDeclaration({
      connection: workspace.connection, host: 'codex', projectRoot: fs.realpathSync.native(workspace.project),
      sessionId: 'session-not-run', input: {
        situation: 'closing', decision: 'Perform the current verification before delivery.',
        principles: [{ principleId: 'p-other' }],
        verify: { checks: [{ what: 'login', how: 'test', result: 'not_run' }], gaps: ['pending'] },
      },
      crossCheckOverride: async () => ({ acts: {}, principles: { status: 'checked', entries: [{ principleId: 'p-other', status: 'unknown_id' }] } }),
    });
    expect(result).toMatchObject({ status: 'registered', obligation: 'unknown', check: 'insufficient_evidence' });
    expect(result.nextAction).not.toContain('只读');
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

  it('records commit time after cross-check, isolates earlier diagnosis views, and keeps the original timestamp on replay', async () => {
    const projectRoot = fs.realpathSync.native(workspace.project);
    const sessionId = 'sess-commit-time';
    const source = {
      invocationKey: digestDecisionRegistrationInput(['codex', 'inst-time', sessionId, 'turn-1', 'call-1']),
      requestDigest: digestDecisionRegistrationInput(VALID_INPUT),
    };
    const start = new Date('2026-12-27T00:00:00.000Z');
    const during = new Date('2026-12-27T00:00:01.000Z');
    const committed = new Date('2026-12-27T00:00:02.000Z');
    const later = new Date('2026-12-27T00:00:03.000Z');
    const input = { connection: workspace.connection, host: 'codex' as const, projectRoot, sessionId, input: VALID_INPUT, source };
    const evidenceAt = (decisionPointAt: Date) => collectDecisionChainEvidenceForDiagnosis({
      governanceDb: workspace.connection, workspaceDir: workspace.gov, hostKind: 'codex',
      projectWorkspacePath: projectRoot, hostSessionId: sessionId,
      decisionPointAt: decisionPointAt.toISOString(), trajectoryRows: [],
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      expect(evidenceAt(start).decisionEvidenceStatus).toBe('no_declaration');
      const result = await registerModeDeclaration({
        ...input,
        crossCheckOverride: async () => {
          vi.setSystemTime(during);
          expect(workspace.modeStore.listForSession('codex', projectRoot, sessionId)).toHaveLength(0);
          await Promise.resolve();
          vi.setSystemTime(committed);
          return { acts: {} };
        },
      });
      expect(result).toMatchObject({ status: 'registered', revision: 1, replayed: false });
      expect(workspace.modeStore.findBySourceInvocationKey(source.invocationKey)?.record.recordedAt).toBe(committed.toISOString());
      expect(evidenceAt(start).decisionEvidenceStatus).toBe('no_declaration');
      expect(evidenceAt(during).decisionEvidenceStatus).toBe('no_declaration');
      expect(evidenceAt(committed)).toMatchObject({ decisionEvidenceStatus: 'declared', recordedAt: committed.toISOString() });
      vi.setSystemTime(later);
      const replay = await registerModeDeclaration({ ...input, crossCheckOverride: async () => ({
        acts: {}, principles: { status: 'checked', entries: [{ principleId: 'later', status: 'active_in_workspace' }] },
      }) });
      expect(replay).toMatchObject({ check: 'insufficient_evidence' });
      expect(replay).toMatchObject({ status: 'registered', revision: 1, replayed: true });
      expect(workspace.modeStore.listForSession('codex', projectRoot, sessionId)).toHaveLength(1);
      expect(evidenceAt(later)).toMatchObject({ decisionEvidenceStatus: 'declared', recordedAt: committed.toISOString() });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('checks continuing authority during post-commit read-back (authorized=%s)', async (authorized) => {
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
    let committed = false;
    vi.spyOn(SqliteModeDeclarationStore.prototype, 'declare').mockImplementationOnce(() => {
      committed = true;
      throw new Error('simulated_post_commit_error');
    });

    const result = await registerModeDeclaration({
      connection: workspace.connection,
      host: 'codex',
      projectRoot,
      sessionId: 'sess-rb',
      input: VALID_INPUT,
      source: { invocationKey, requestDigest },
      stillAuthorized: () => !committed || authorized,
    });
    if (!authorized) {
      expect(result.status).toBe('unconfirmed');
      return;
    }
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
      invocationKey: digestDecisionRegistrationInput(['codex', 'inst-cap-1', 'sess-cap-1', 'turn-cap-1', 'call-cap-1']),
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
