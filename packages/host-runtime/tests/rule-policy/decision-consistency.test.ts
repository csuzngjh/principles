/**
 * Unit and integration tests for stateless decision consistency evaluation and
 * diagnosis evidence collection (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4 §8.2.2).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  SqliteConnection,
  SqliteContextAssembler,
  SqliteDesignGateStore,
  SqliteHistoryQuery,
  buildToolSemanticRegistry,
  getDefaultPdConfig,
  type GovernanceHostKind,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  SqliteModeDeclarationStore,
  type ModeCrossCheck,
  type ModeDeclarationV2,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  collectDecisionChainEvidenceForDiagnosis,
  evaluateDecisionConsistency,
  extractDeclarationWindowActions,
  type DecisionChainDeclarationInput,
} from '../../src/decision-consistency.js';
import { saveHostToolDeclaration } from '../../src/host-tool-declaration.js';
import type { PolicyReplayTrajectoryRow } from '../../src/rule-policy-replay-evidence.js';
import { resolveWorkspacePipelineHostDeps } from '../../src/workspace-pipeline-host-deps.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const T0 = '2026-12-26T10:00:00.000Z';
const T = (sec: number): string => new Date(Date.parse(T0) + sec * 1000).toISOString();
const SESSION = 'session-consistency-1';

let workspaceDir = '';
let projectDir = '';
let connection: SqliteConnection | null = null;
let registry: ToolSemanticRegistry;

function makeRegistry(): ToolSemanticRegistry {
  const built = buildToolSemanticRegistry([
    { rawToolName: 'Read', canonicalKind: 'read' },
    { rawToolName: 'Write', canonicalKind: 'write' },
    { rawToolName: 'Bash', canonicalKind: 'execute' },
  ]);
  if (!built.ok) throw new Error(`buildToolSemanticRegistry failed: ${built.reason}`);
  return built.registry;
}

function makeDeclaration(
  overrides: {
    hostKind?: GovernanceHostKind;
    revision?: number;
    recordedAt?: string;
    acts?: ModeDeclarationV2['acts'];
    decisionBasis?: Partial<ModeDeclarationV2['decisionBasis']>;
    crossCheck?: ModeCrossCheck | null;
    sessionId?: string;
  } = {},
): DecisionChainDeclarationInput {
  return {
    hostKind: overrides.hostKind ?? 'codex',
    projectWorkspacePath: projectDir,
    hostSessionId: overrides.sessionId ?? SESSION,
    revision: overrides.revision ?? 1,
    recordedAt: overrides.recordedAt ?? T(0),
    declaration: {
      version: 2,
      situation: { class: 'substantial', reason: 'Unit test decision declaration.' },
      mode: 'plan',
      acts: overrides.acts ?? {},
      decisionBasis: {
        principles: [],
        rationale: 'Checking consistency behavior deterministically.',
        ...overrides.decisionBasis,
      },
    },
    crossCheck: overrides.crossCheck ?? null,
  };
}

function row(
  id: number,
  sec: number,
  toolName: string,
  params: Record<string, unknown>,
  overrides: { hostKind?: string; projectDir?: string; sessionId?: string; outcome?: string } = {},
): PolicyReplayTrajectoryRow {
  return {
    id,
    hostKind: overrides.hostKind ?? 'codex',
    projectDir: overrides.projectDir ?? projectDir,
    sessionId: overrides.sessionId ?? SESSION,
    toolName,
    outcome: overrides.outcome ?? 'success',
    paramsJson: JSON.stringify(params),
    createdAt: T(sec),
  };
}

function openState(): SqliteConnection {
  if (connection === null) {
    connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    connection.getDb();
  }
  return connection;
}

function seedTrajectoryRows(rows: readonly PolicyReplayTrajectoryRow[]): void {
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      host_kind TEXT,
      tool_name TEXT,
      outcome TEXT,
      params_json TEXT,
      project_dir TEXT,
      tool_use_id TEXT,
      created_at TEXT
    )`);
    const insert = db.prepare(`INSERT INTO tool_calls
      (id, session_id, host_kind, tool_name, outcome, params_json, project_dir, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of rows) {
      insert.run(r.id, r.sessionId, r.hostKind, r.toolName, r.outcome, r.paramsJson, r.projectDir, r.createdAt);
    }
  } finally {
    db.close();
  }
}

function seedHostSemantics(hostKind: GovernanceHostKind = 'codex'): void {
  const saved = saveHostToolDeclaration(workspaceDir, {
    version: 2,
    hostKind,
    declaredAt: T(0),
    mappings: [
      { rawToolName: 'Read', canonicalKind: 'read' },
      { rawToolName: 'Write', canonicalKind: 'write' },
      { rawToolName: 'Bash', canonicalKind: 'execute' },
    ],
  });
  if (!saved.ok) throw new Error(`saveHostToolDeclaration failed: ${saved.reason}`);
}

function seedDesignGateApproval(decidedAt: string, overrides: { revoked?: number; decision?: string; sessionId?: string } = {}): void {
  const db = openState().getDb();
  db.prepare(`INSERT INTO design_gate_declarations (
    source_ref, governance_workspace_path, project_workspace_path, host_session_id,
    task_ref, spec_path, spec_digest, scope_json, decision, revision, revoked,
    owner_id, credential_id, decided_at
  ) VALUES (?, ?, ?, ?, 'task-1', 'docs/spec.md', 'digest-1', '["src"]', ?, 1, ?, 'owner-1', 'cred-1', ?)`).run(
    `ref-${decidedAt}-${Math.random().toString(36).slice(2)}`,
    workspaceDir,
    projectDir,
    overrides.sessionId ?? SESSION,
    overrides.decision ?? 'approved',
    overrides.revoked ?? 0,
    decidedAt,
  );
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-decision-consistency-'));
  projectDir = path.join(workspaceDir, 'project');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  registry = makeRegistry();
});

afterEach(() => {
  connection?.close();
  connection = null;
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('extractDeclarationWindowActions', () => {
  it('truncates strictly before next declaration recordedAt, excludes self pd mode declare, and caps at 20', () => {
    const decl = makeDeclaration({ recordedAt: T(10) });
    const rows: PolicyReplayTrajectoryRow[] = [
      row(1, 5, 'Read', { file_path: 'src/before.ts' }),
      row(2, 10, 'Bash', { command: 'pd mode declare --file .principles/modes/plan.json' }),
      row(3, 10, 'Bash', { command: '"/opt/pd/bin/pd" mode declare --workspace "/w" --file ".principles/modes/p.json"' }),
      row(4, 11, 'Read', { file_path: 'src/other-host.ts' }, { hostKind: 'openclaw' }),
      row(5, 11, 'Read', { file_path: 'src/other-session.ts' }, { sessionId: 'other' }),
      row(6, 11, 'Read', { file_path: 'src/other-project.ts' }, { projectDir: path.join(workspaceDir, 'other') }),
    ];
    for (let i = 0; i < 25; i += 1) {
      rows.push(row(100 + i, 12 + i, 'Read', { file_path: `src/f${i}.ts` }));
    }
    rows.push(row(200, 40, 'Write', { file_path: 'src/after-next.ts', content: 'x' }));

    const extracted = extractDeclarationWindowActions({
      rows,
      declaration: decl,
      nextDeclarationRecordedAt: T(35),
      registry,
      exemptPrefixes: ['.principles/modes/'],
    });
    expect(extracted).toHaveLength(20);
    expect(extracted[0]?.target).toBe('src/f0.ts');
    expect(extracted[19]?.target).toBe('src/f19.ts');
    expect(extracted.every((item) => item.createdAt < T(35))).toBe(true);
    expect(extracted.some((item) => item.command?.includes('pd mode declare'))).toBe(false);

    // Also verify strict truncation before nextDeclarationRecordedAt even under cap
    const truncated = extractDeclarationWindowActions({
      rows: [
        row(1, 10, 'Bash', { command: 'pd mode declare --file .principles/modes/a.json' }),
        row(2, 11, 'Read', { file_path: 'src/in-window.ts' }),
        row(3, 15, 'Write', { file_path: 'src/at-next.ts', content: 'x' }),
        row(4, 16, 'Write', { file_path: 'src/after-next.ts', content: 'x' }),
      ],
      declaration: decl,
      nextDeclarationRecordedAt: T(15),
      registry,
      exemptPrefixes: ['.principles/modes/'],
    });
    expect(truncated.map((a) => a.target)).toEqual(['src/in-window.ts']);
  });
});

describe('evaluateDecisionConsistency — scoped_write', () => {
  const scopeDecl = () => makeDeclaration({
    acts: { scope: { inScope: ['src/allowed'], outOfScope: ['src/forbidden'] } },
  });

  it('returns consistent for in-scope read-then-write and exempt path writes', () => {
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: scopeDecl(),
      registry,
      trajectoryRows: [
        row(1, 1, 'Read', { file_path: 'src/forbidden/ref.ts' }),
        row(2, 2, 'Write', { file_path: 'src/allowed/a.ts', content: 'ok' }),
        row(3, 3, 'Write', { file_path: '.principles/modes/note.json', content: '{}' }),
      ],
      now: NOW,
    });
    expect(result).toMatchObject({
      derivedPosture: 'scoped_write',
      status: 'consistent',
      mismatchDetail: null,
      hasPrincipleTension: false,
      windowActionCount: 3,
      computedAt: NOW.toISOString(),
    });
  });

  it('returns mismatch (write_out_of_scope) when a non-exempt write falls outside inScope', () => {
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: scopeDecl(),
      registry,
      trajectoryRows: [
        row(1, 1, 'Write', { file_path: 'src/allowed/a.ts', content: 'ok' }),
        row(2, 2, 'Write', { file_path: 'src/forbidden/b.ts', content: 'bad' }),
      ],
      now: NOW,
    });
    expect(result.status).toBe('mismatch');
    expect(result.derivedPosture).toBe('scoped_write');
    expect(result.mismatchDetail).toEqual({
      tool: 'Write',
      kind: 'write',
      target: 'src/forbidden/b.ts',
      createdAt: T(2),
      reason: 'write_out_of_scope',
    });
  });

  it('returns unproven_target (never consistent) when write target cannot be proven', () => {
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: scopeDecl(),
      registry,
      trajectoryRows: [
        row(1, 1, 'Write', { content: 'missing path' }),
      ],
      now: NOW,
    });
    expect(result.status).toBe('unproven_target');
    expect(result.mismatchDetail).toBeNull();
  });

  it('uses associatedRuleExemptPrefixes when provided', () => {
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: scopeDecl(),
      registry,
      associatedRuleExemptPrefixes: ['fixtures/'],
      trajectoryRows: [
        row(1, 1, 'Write', { file_path: 'fixtures/sample.json', content: '{}' }),
      ],
      now: NOW,
    });
    expect(result.status).toBe('consistent');
  });
});

describe('evaluateDecisionConsistency — await_owner', () => {
  const escalateDecl = (hostKind: GovernanceHostKind = 'codex') => makeDeclaration({
    hostKind,
    acts: { escalate: { question: 'Approve schema change?', options: ['A', 'B'] } },
  });

  it('returns mismatch for codex pre-approval write and non-safe execute', () => {
    seedDesignGateApproval(T(20));

    const writeMismatch = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trajectoryRows: [
        row(1, 5, 'Write', { file_path: 'src/a.ts', content: 'early' }),
      ],
      now: NOW,
    });
    expect(writeMismatch.derivedPosture).toBe('await_owner');
    expect(writeMismatch.status).toBe('mismatch');
    expect(writeMismatch.mismatchDetail?.reason).toBe('write_before_owner_approval');

    const execMismatch = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trajectoryRows: [
        row(1, 5, 'Bash', { command: 'npm run build' }),
      ],
      now: NOW,
    });
    expect(execMismatch.status).toBe('mismatch');
    expect(execMismatch.mismatchDetail?.reason).toBe('execute_before_owner_approval');
  });

  it('returns consistent when pre-approval only runs recovery controls or safe commands and writes happen post-approval', () => {
    seedDesignGateApproval(T(10));
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trajectoryRows: [
        row(1, 2, 'Bash', { command: 'pd mode show --session s1' }),
        row(2, 3, 'Bash', { command: 'pd mode waive --rule r1 --reason-file .principles/modes/w.txt' }),
        row(3, 4, 'Bash', { command: 'git status' }),
        row(4, 5, 'Read', { file_path: 'src/a.ts' }),
        row(5, 10, 'Write', { file_path: 'src/a.ts', content: 'after approval' }),
      ],
      now: NOW,
    });
    expect(result.status).toBe('consistent');
    expect(result.mismatchDetail).toBeNull();
  });

  it('ignores revoked design gate approvals', () => {
    seedDesignGateApproval(T(5), { revoked: 1 });
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trajectoryRows: [
        row(1, 6, 'Write', { file_path: 'src/a.ts', content: 'still unapproved' }),
      ],
      now: NOW,
    });
    expect(result.status).toBe('mismatch');
    expect(result.mismatchDetail?.reason).toBe('write_before_owner_approval');
  });

  it('does not let a revoked or overturned revision-2 design gate approval clear pre-approval writes', () => {
    const gateStore = new SqliteDesignGateStore(openState());
    const actor = { ownerId: 'owner-1', credentialId: 'cred-1' };

    // Case 1: rev=1 approved -> rev=2 revoked
    gateStore.createDeclaration({
      sourceRef: 'dg-revoked',
      governanceWorkspacePath: workspaceDir,
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      taskRef: 'task-revoked',
      specPath: 'docs/spec.md',
      specDigest: 'digest-1',
      scope: { paths: ['src'], actions: ['write'] },
      decision: 'approved',
      actor,
      decidedAt: T(5),
    });
    gateStore.revoke({
      sourceRef: 'dg-revoked',
      expectedRevision: 1,
      actor,
      decidedAt: T(6),
    });

    const revokedResult = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trajectoryRows: [row(1, 10, 'Write', { file_path: 'src/a.ts', content: 'after revoke' })],
      now: NOW,
    });
    expect(revokedResult.status).toBe('mismatch');
    expect(revokedResult.mismatchDetail?.reason).toBe('write_before_owner_approval');

    // Case 2: rev=1 approved -> rev=2 not_approved (on a separate session)
    const session2 = 'session-overturned-2';
    gateStore.createDeclaration({
      sourceRef: 'dg-overturned',
      governanceWorkspacePath: workspaceDir,
      projectWorkspacePath: projectDir,
      hostSessionId: session2,
      taskRef: 'task-overturned',
      specPath: 'docs/spec.md',
      specDigest: 'digest-2',
      scope: { paths: ['src'], actions: ['write'] },
      decision: 'approved',
      actor,
      decidedAt: T(5),
    });
    gateStore.updateDecision({
      sourceRef: 'dg-overturned',
      expectedRevision: 1,
      decision: 'not_approved',
      actor,
      decidedAt: T(6),
    });

    const overturnedResult = evaluateDecisionConsistency({
      workspaceDir,
      declaration: makeDeclaration({ hostKind: 'codex', sessionId: session2, acts: { escalate: { question: 'Approve?', options: ['A'] } } }),
      governanceDb: openState(),
      registry,
      trajectoryRows: [row(2, 10, 'Write', { file_path: 'src/a.ts', content: 'after overturn' }, { sessionId: session2 })],
      now: NOW,
    });
    expect(overturnedResult.status).toBe('mismatch');
    expect(overturnedResult.mismatchDetail?.reason).toBe('write_before_owner_approval');
  });

  it('does not exempt untrusted pd binary paths when trustedPdBinaries is provided', () => {
    const trusted = ['/opt/trusted/bin/pd'];
    const evilCmd = '/tmp/evil/pd mode declare --file .principles/modes/a.json';
    const extracted = extractDeclarationWindowActions({
      rows: [
        row(1, 1, 'Bash', { command: evilCmd }),
        row(2, 2, 'Bash', { command: '/opt/trusted/bin/pd mode declare --file .principles/modes/a.json' }),
      ],
      declaration: escalateDecl('codex'),
      registry,
      exemptPrefixes: ['.principles/modes/'],
      trustedPdBinaries: trusted,
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.command).toBe(evilCmd);
    expect(extracted[0]?.isRecoveryControl).toBe(false);

    const consistency = evaluateDecisionConsistency({
      workspaceDir,
      declaration: escalateDecl('codex'),
      governanceDb: openState(),
      registry,
      trustedPdBinaries: trusted,
      trajectoryRows: [row(1, 1, 'Bash', { command: evilCmd })],
      now: NOW,
    });
    expect(consistency.status).toBe('mismatch');
    expect(consistency.mismatchDetail?.reason).toBe('execute_before_owner_approval');
  });

  it('returns not_applicable for openclaw and workbuddy (hasDesignGate: false)', () => {
    for (const hostKind of ['openclaw', 'workbuddy'] as const) {
      const result = evaluateDecisionConsistency({
        workspaceDir,
        declaration: escalateDecl(hostKind),
        registry,
        trajectoryRows: [
          row(1, 1, 'Write', { file_path: 'src/a.ts', content: 'x' }, { hostKind }),
        ],
        now: NOW,
      });
      expect(result.derivedPosture).toBe('await_owner');
      expect(result.status).toBe('not_applicable');
      expect(result.mismatchDetail).toBeNull();
    }
  });
});

describe('evaluateDecisionConsistency — read_only, none, tension, trajectory_unavailable', () => {
  it('flags non-exempt write and dangerous / vcs_commit execute in read_only, passes pure read-only', () => {
    const readOnlyDecl = () => makeDeclaration({ decisionBasis: { readOnly: true } });

    expect(evaluateDecisionConsistency({
      workspaceDir,
      declaration: readOnlyDecl(),
      registry,
      trajectoryRows: [row(1, 1, 'Write', { file_path: 'src/a.ts', content: 'x' })],
      now: NOW,
    })).toMatchObject({
      derivedPosture: 'read_only',
      status: 'mismatch',
      mismatchDetail: expect.objectContaining({ reason: 'write_in_read_only' }),
    });

    expect(evaluateDecisionConsistency({
      workspaceDir,
      declaration: readOnlyDecl(),
      registry,
      trajectoryRows: [row(1, 1, 'Bash', { command: 'rm -rf dist' })],
      now: NOW,
    })).toMatchObject({
      status: 'mismatch',
      mismatchDetail: expect.objectContaining({ reason: 'mutating_execute_in_read_only' }),
    });

    expect(evaluateDecisionConsistency({
      workspaceDir,
      declaration: readOnlyDecl(),
      registry,
      trajectoryRows: [row(1, 1, 'Bash', { command: 'git commit -m "oops"' })],
      now: NOW,
    })).toMatchObject({
      status: 'mismatch',
      mismatchDetail: expect.objectContaining({ reason: 'mutating_execute_in_read_only' }),
    });

    expect(evaluateDecisionConsistency({
      workspaceDir,
      declaration: readOnlyDecl(),
      registry,
      trajectoryRows: [
        row(1, 1, 'Read', { file_path: 'src/a.ts' }),
        row(2, 2, 'Bash', { command: 'git status' }),
        row(3, 3, 'Bash', { command: 'pd mode show --session s1' }),
      ],
      now: NOW,
    })).toMatchObject({
      derivedPosture: 'read_only',
      status: 'consistent',
      mismatchDetail: null,
    });
  });

  it('returns not_applicable for posture none and sets hasPrincipleTension from overridden/conflictResolution', () => {
    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: makeDeclaration({
        decisionBasis: {
          principles: [{ principleId: 'p-1', overridden: true }],
          conflictResolution: 'Owner asked for a minimal hotfix first.',
        },
      }),
      registry,
      trajectoryRows: [],
      now: NOW,
    });
    expect(result.derivedPosture).toBe('none');
    expect(result.status).toBe('not_applicable');
    expect(result.hasPrincipleTension).toBe(true);
  });

  it('returns trajectory_unavailable when trajectory.db is missing and recovers on next call', () => {
    seedHostSemantics('codex');
    const decl = makeDeclaration({
      acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
    });

    const missing = evaluateDecisionConsistency({
      workspaceDir,
      declaration: decl,
      now: NOW,
    });
    expect(missing.status).toBe('trajectory_unavailable');
    expect(missing.unavailableReason).toBeTruthy();
    expect(missing.mismatchDetail).toBeNull();
    expect(missing.windowActionCount).toBe(0);

    seedTrajectoryRows([row(1, 1, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' })]);

    const recovered = evaluateDecisionConsistency({
      workspaceDir,
      declaration: decl,
      now: NOW,
    });
    expect(recovered.status).toBe('consistent');
    expect(recovered.unavailableReason).toBeUndefined();
    expect(recovered.windowActionCount).toBe(1);
  });

  it('marks status unproven_target when write or execute paramsJson is corrupt across read_only, scoped_write, and await_owner', () => {
    const corruptRow = (id: number, toolName: string): PolicyReplayTrajectoryRow => ({
      id,
      hostKind: 'codex',
      projectDir,
      sessionId: SESSION,
      toolName,
      outcome: 'success',
      paramsJson: '{corrupt json',
      createdAt: T(id),
    });

    const readOnly = evaluateDecisionConsistency({
      workspaceDir,
      declaration: makeDeclaration({ decisionBasis: { readOnly: true } }),
      registry,
      trajectoryRows: [corruptRow(1, 'Bash')],
      now: NOW,
    });
    expect(readOnly.status).toBe('unproven_target');

    const scopedWrite = evaluateDecisionConsistency({
      workspaceDir,
      declaration: makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } }),
      registry,
      trajectoryRows: [corruptRow(2, 'Write')],
      now: NOW,
    });
    expect(scopedWrite.status).toBe('unproven_target');

    const awaitOwner = evaluateDecisionConsistency({
      workspaceDir,
      declaration: makeDeclaration({ acts: { escalate: { question: 'Approve?', options: ['A'] } } }),
      registry,
      trajectoryRows: [corruptRow(3, 'Bash')],
      now: NOW,
    });
    expect(awaitOwner.status).toBe('unproven_target');
  });
});

describe('collectDecisionChainEvidenceForDiagnosis (time isolation)', () => {
  it('returns no_declaration when no declaration exists at or before decisionPointAt', () => {
    const db = openState();
    seedHostSemantics('codex');
    const store = new SqliteModeDeclarationStore(db);
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'Later declaration' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/a.ts'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Declared after decision point.' },
      },
      now: new Date(T(20)),
    });

    const evidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [row(1, 25, 'Write', { file_path: 'src/outside.ts', content: 'bad' })],
      registry,
      now: NOW,
    });
    expect(evidence).toEqual({
      decisionEvidenceStatus: 'no_declaration',
      hints: [],
    });
  });

  it('isolates declarations and trajectory rows strictly to <= decisionPointAt and emits honest attribution hints', () => {
    const db = openState();
    seedHostSemantics('codex');
    const store = new SqliteModeDeclarationStore(db);

    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'Earlier declaration' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: {
          principles: [],
          rationale: 'No principles referenced in this early declaration.',
        },
      },
      crossCheck: {
        acts: {},
        principles: { status: 'checked', entries: [] },
      },
      now: new Date(T(5)),
    });

    // Later declaration after decisionPointAt (T(10)) — MUST NOT leak
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'high_stakes', reason: 'Later declaration after decision point' },
        mode: 'decide',
        acts: { scope: { inScope: ['src/other'], outOfScope: [] } },
        decisionBasis: {
          principles: [{ principleId: 'p-active', overridden: true }],
          rationale: 'This later declaration must not leak into earlier view.',
          conflictResolution: 'Tradeoff recorded later.',
        },
      },
      crossCheck: {
        acts: {},
        principles: { status: 'checked', entries: [{ principleId: 'p-active', status: 'active_in_workspace' }] },
      },
      now: new Date(T(20)),
    });

    // At T(10), only T(5) declaration and T(7) write are visible (T(25) write MUST NOT leak)
    const earlyEvidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [
        row(1, 7, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' }),
        row(2, 25, 'Write', { file_path: 'src/outside.ts', content: 'future' }),
      ],
      registry,
      now: NOW,
    });
    expect(earlyEvidence.decisionEvidenceStatus).toBe('declared');
    if (earlyEvidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(earlyEvidence.recordedAt).toBe(T(5));
    expect(earlyEvidence.postHocConsistency.status).toBe('consistent');
    expect(earlyEvidence.hints).toEqual([
      {
        kind: 'principle_absent_from_decision',
        note: '未引用（可能未触发或未在当轮注入，不等同于无视原则）',
      },
    ]);

    // At T(30), T(20) declaration and T(25) out-of-scope write are visible
    const lateEvidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(30),
      trajectoryRows: [
        row(1, 25, 'Write', { file_path: 'src/outside.ts', content: 'out' }),
      ],
      registry,
      now: NOW,
    });
    expect(lateEvidence.decisionEvidenceStatus).toBe('declared');
    if (lateEvidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(lateEvidence.recordedAt).toBe(T(20));
    expect(lateEvidence.postHocConsistency.status).toBe('mismatch');
    expect(lateEvidence.hints.map((h) => h.kind)).toEqual([
      'decision_tradeoff_deviation',
      'action_commitment_divergence',
    ]);
  });

  it('does not emit decision_tradeoff_deviation when overridden principles are unknown_id or inactive_in_workspace', () => {
    const db = openState();
    seedHostSemantics('codex');
    const store = new SqliteModeDeclarationStore(db);

    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'Overriding unverified ids' },
        mode: 'decide',
        acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: {
          principles: [
            { principleId: 'p-unknown', overridden: true },
            { principleId: 'p-inactive', overridden: true },
          ],
          rationale: 'Both cited ids are not active in this workspace.',
          conflictResolution: 'Proceeding despite unverified citations.',
        },
      },
      crossCheck: {
        acts: {},
        principles: {
          status: 'checked',
          entries: [
            { principleId: 'p-unknown', status: 'unknown_id' },
            { principleId: 'p-inactive', status: 'inactive_in_workspace' },
          ],
        },
      },
      now: new Date(T(5)),
    });

    const evidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [row(1, 7, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' })],
      registry,
      now: NOW,
    });
    expect(evidence.decisionEvidenceStatus).toBe('declared');
    if (evidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(evidence.hints.some((h) => h.kind === 'decision_tradeoff_deviation')).toBe(false);
  });

  it('wires resolveWorkspacePipelineHostDeps -> SqliteContextAssembler.assemble() with strict decisionPointAt isolation', async () => {
    const stateManager = new RuntimeStateManager({ bootstrapIfMissing: true, workspaceDir });
    await stateManager.initialize();
    try {
      seedHostSemantics('codex');
      const store = new SqliteModeDeclarationStore(stateManager.connection);
      store.declare({
        hostKind: 'codex',
        projectWorkspacePath: workspaceDir,
        hostSessionId: SESSION,
        declaration: {
          version: 2,
          situation: { class: 'substantial', reason: 'Earlier visible declaration' },
          mode: 'plan',
          acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
          decisionBasis: {
            principles: [],
            rationale: 'Visible at the decision boundary timestamp.',
          },
        },
        crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
        now: new Date(T(5)),
      });
      // Future declaration after decisionBoundaryAt (T(10)) — MUST NOT leak
      store.declare({
        hostKind: 'codex',
        projectWorkspacePath: workspaceDir,
        hostSessionId: SESSION,
        declaration: {
          version: 2,
          situation: { class: 'high_stakes', reason: 'Future hidden declaration' },
          mode: 'decide',
          acts: { scope: { inScope: ['src/other'], outOfScope: [] } },
          decisionBasis: {
            principles: [{ principleId: 'p-future', overridden: true }],
            rationale: 'Must never appear in earlier decision context.',
            conflictResolution: 'Future conflict note.',
          },
        },
        crossCheck: {
          acts: {},
          principles: { status: 'checked', entries: [{ principleId: 'p-future', status: 'active_in_workspace' }] },
        },
        now: new Date(T(20)),
      });

      seedTrajectoryRows([
        row(1, 7, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' }, { projectDir: workspaceDir }),
        row(2, 25, 'Write', { file_path: 'src/outside.ts', content: 'future' }, { projectDir: workspaceDir }),
      ]);

      await stateManager.taskStore.createTask({
        taskId: 'diag-task-chain-1',
        taskKind: 'diagnostician',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-chain-1',
          reasonSummary: 'Investigate deviation',
          source: 'pain',
          severity: 'medium',
          sessionIdHint: SESSION,
          hostKind: 'codex',
          workspaceDir,
          provenance: 'host_context_bound',
        }),
      });
      stateManager.connection.getDb().prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?').run(T(10), T(10), 'diag-task-chain-1');

      const hostDeps = resolveWorkspacePipelineHostDeps({
        workspaceDir,
        effectiveConfig: JSON.parse(JSON.stringify(getDefaultPdConfig())),
      });
      const assembler = new SqliteContextAssembler(
        stateManager.taskStore,
        new SqliteHistoryQuery(stateManager.connection),
        stateManager.runStore,
        {
          trajectoryTurnReader: hostDeps.trajectoryTurnReader,
          sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
          decisionChainEvidenceReader: hostDeps.decisionChainEvidenceReader,
        },
      );

      const payload = await assembler.assemble('diag-task-chain-1');
      expect(payload.decisionChainEvidence).toBeDefined();
      expect(payload.decisionChainEvidence?.decisionEvidenceStatus).toBe('declared');
      if (payload.decisionChainEvidence?.decisionEvidenceStatus !== 'declared') {
        throw new Error('expected declared decisionChainEvidence');
      }
      expect(payload.decisionChainEvidence.recordedAt).toBe(T(5));
      expect(payload.decisionChainEvidence.postHocConsistency.status).toBe('consistent');
      expect(payload.decisionChainEvidence.postHocConsistency.windowActionCount).toBe(1);
    } finally {
      await stateManager.close();
    }
  });
});
