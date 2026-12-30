/**
 * Unit and integration tests for stateless decision consistency evaluation and
 * diagnosis evidence collection (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4 §8.2.2).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { recordConversationIngestionConsent } from '../../src/conversation-ingestion/consent.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  SqliteConnection,
  SqliteContextAssembler,
  SqliteDesignGateStore,
  SqliteHistoryQuery,
  SqliteSourceTraceLocator,
  SqliteTrajectoryLocator,
  buildToolSemanticRegistry,
  getDefaultPdConfig,
  type GovernanceHostKind,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { validateRulePolicyV2 } from '@principles/core/runtime/internalization/rule-policy-gate';
import {
  SqliteModeDeclarationStore,
  type ModeCrossCheck,
  type ModeDeclarationV2,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  collectDecisionChainEvidenceForDiagnosis,
  evaluateDecisionConsistency,
  extractDeclarationWindowActions,
  resolveApplicableRuleForAction,
  type DecisionChainDeclarationInput,
} from '../../src/decision-consistency.js';
import { isDecisionRegistrationControlTool } from '../../src/production-policy-gate.js';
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
    db.transaction(() => {
      for (const r of rows) {
        insert.run(r.id, r.sessionId, r.hostKind, r.toolName, r.outcome, r.paramsJson, r.projectDir, r.createdAt);
      }
    })();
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

  it('does not treat an empty evidence window as compliance', () => {
    expect(evaluateDecisionConsistency({
      workspaceDir, declaration: scopeDecl(), registry, trajectoryRows: [], now: NOW,
    })).toMatchObject({ status: 'trajectory_unavailable', unavailableReason: 'no_observed_task_action' });
  });

  it.each([1, 1001])('does not certify a partial trajectory of %i actions', (count) => {
    const declaration = makeDeclaration({ recordedAt: T(0), acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    const trajectoryRows = Array.from({ length: count }, (_, i) => row(i + 1, 1, 'Read', { file_path: 'src/allowed/a.ts' }));
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, trajectoryRows, registry, now: NOW, sourceTruncated: count === 1 }))
      .toMatchObject({ status: 'trajectory_unavailable', unavailableReason: 'evaluation_limit_reached' });
  });

  it('checks an out-of-scope write after twenty compliant actions', () => {
    const declaration = makeDeclaration({ recordedAt: T(0), acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    const trajectoryRows = Array.from({ length: 20 }, (_, i) => row(i + 1, i + 1, 'Read', { file_path: 'src/allowed/a.ts' }));
    trajectoryRows.push(row(21, 21, 'Write', { file_path: 'outside.ts', content: 'wrong' }));
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, trajectoryRows, registry, now: NOW }))
      .toMatchObject({ status: 'mismatch', windowActionCount: 21 });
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

  it('does not let a revocation decided after the judged write (hindsight) turn a post-approval write into a mismatch', () => {
    // SPEC §4.3.2 no hindsight: approved at T(5), written at T(7), revoked at T(10). At T(7) the
    // approval was in force, and subsequent observations must not change that fact.
    const gateStore = new SqliteDesignGateStore(openState());
    const actor = { ownerId: 'owner-1', credentialId: 'cred-1' };
    gateStore.createDeclaration({
      sourceRef: 'dg-hindsight',
      governanceWorkspacePath: workspaceDir,
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      taskRef: 'task-hindsight',
      specPath: 'docs/spec.md',
      specDigest: 'digest-hindsight',
      scope: { paths: ['src'], actions: ['write'] },
      decision: 'approved',
      actor,
      decidedAt: T(5),
    });
    gateStore.revoke({ sourceRef: 'dg-hindsight', expectedRevision: 1, actor, decidedAt: T(10) });

    const input = { workspaceDir, declaration: escalateDecl('codex'), governanceDb: openState(), registry, now: NOW };
    seedTrajectoryRows([row(1, 7, 'Write', { file_path: 'src/a.ts', content: 'approved at the time' })]);
    expect(evaluateDecisionConsistency(input)).toMatchObject({ status: 'consistent', mismatchDetail: null });

    // A harmless later read exposes the revocation, but cannot invalidate the earlier write.
    seedTrajectoryRows([row(2, 11, 'Read', { file_path: 'src/a.ts' })]);
    expect(evaluateDecisionConsistency(input)).toMatchObject({ status: 'consistent', mismatchDetail: null });

    // A genuine post-revocation write is a mismatch at that later action, not at T7.
    seedTrajectoryRows([row(3, 12, 'Write', { file_path: 'src/b.ts', content: 'after revocation' })]);
    expect(evaluateDecisionConsistency(input)).toMatchObject({
      status: 'mismatch',
      mismatchDetail: { target: 'src/b.ts', createdAt: T(12), reason: 'write_before_owner_approval' },
    });
  });

  it('keeps successive same-session approval sources, ignores another scope, and preserves exempt writes', () => {
    const gateStore = new SqliteDesignGateStore(openState());
    const actor = { ownerId: 'owner-1', credentialId: 'cred-1' };
    for (const [sourceRef, projectWorkspacePath, hostSessionId, sec] of [
      ['gate-a', projectDir, SESSION, 5],
      ['gate-b', projectDir, SESSION, 11],
      ['gate-other-session', projectDir, 'session-other', 14],
      ['gate-other-project', path.join(workspaceDir, 'other-project'), SESSION, 14],
    ] as const) {
      fs.mkdirSync(projectWorkspacePath, { recursive: true });
      gateStore.createDeclaration({
        sourceRef, governanceWorkspacePath: workspaceDir, projectWorkspacePath, hostSessionId,
        taskRef: `task-${sourceRef}`, specPath: 'docs/spec.md', specDigest: `digest-${sourceRef}`,
        scope: { paths: ['src'], actions: ['write'] }, decision: 'approved', actor, decidedAt: T(sec),
      });
      // The store allows only one active declaration per project/session.
      // Revoke each source before creating the next, as the Owner would do.
      if (sourceRef === 'gate-a' || sourceRef === 'gate-b') {
        gateStore.revoke({ sourceRef, expectedRevision: 1, actor, decidedAt: T(sourceRef === 'gate-a' ? 10 : 13) });
      }
    }
    const input = {
      workspaceDir, declaration: escalateDecl('codex'), governanceDb: openState(), registry, now: NOW,
      associatedRuleExemptPrefixes: ['src/exempt'],
    };
    seedTrajectoryRows([
      row(1, 2, 'Write', { file_path: 'src/exempt/a.ts', content: 'exempt before approval' }),
      row(2, 12, 'Write', { file_path: 'src/a.ts', content: 'gate-b still active' }),
    ]);
    expect(evaluateDecisionConsistency(input)).toMatchObject({ status: 'consistent', mismatchDetail: null });
    seedTrajectoryRows([row(3, 15, 'Write', { file_path: 'src/b.ts', content: 'both local approvals revoked' })]);
    expect(evaluateDecisionConsistency(input)).toMatchObject({
      status: 'mismatch',
      mismatchDetail: { target: 'src/b.ts', createdAt: T(15), reason: 'write_before_owner_approval' },
    });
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
    const earlyInput = {
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex' as const,
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [
        row(1, 7, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' }),
        row(2, 25, 'Write', { file_path: 'src/outside.ts', content: 'future' }),
      ],
      registry,
      now: NOW,
    };
    // SPEC §4.3.1: "principle_absent_from_decision" needs a relevant ACTIVE principle that was not cited.
    const earlyEvidence = collectDecisionChainEvidenceForDiagnosis({ ...earlyInput, activePrincipleIds: ['p-relevant'] });
    expect(earlyEvidence.decisionEvidenceStatus).toBe('declared');
    if (earlyEvidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(earlyEvidence.recordedAt).toBe(T(5));
    expect(earlyEvidence.postHocConsistency.status).toBe('consistent');
    expect(earlyEvidence.hints).toEqual([
      {
        kind: 'principle_absent_from_decision',
        note: '未引用（可能未触发或未在当轮注入，不等同于无视原则）',
        principleIds: ['p-relevant'],
      },
    ]);

    // Without a known active principle nothing can be absent: an empty citation list is then the
    // correct declaration (SPEC §3.2 "若确实无适用原则，显式填 []") and no label is invented.
    const withoutActivePrinciples = collectDecisionChainEvidenceForDiagnosis(earlyInput);
    expect(withoutActivePrinciples.decisionEvidenceStatus).toBe('declared');
    if (withoutActivePrinciples.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(withoutActivePrinciples.hints).toEqual([]);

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
      'active_principles_cited',
      'action_commitment_divergence',
    ]);
  });

  it('does not claim active citations for unknown or inactive principles', () => {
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
    expect(evidence.hints.some((h) => h.kind === 'active_principles_cited')).toBe(false);
  });

  it('wires resolveWorkspacePipelineHostDeps -> SqliteContextAssembler.assemble() with strict decisionPointAt isolation', async () => {
    recordConversationIngestionConsent(workspaceDir, 'codex', { decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'fixture-v1' });
    const stateManager = new RuntimeStateManager({ bootstrapIfMissing: true, workspaceDir });
    await stateManager.initialize();
    try {
      seedHostSemantics('codex');
      const store = new SqliteModeDeclarationStore(stateManager.connection);
      store.declare({
        hostKind: 'codex',
        projectWorkspacePath: projectDir,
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
        projectWorkspacePath: projectDir,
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
        row(1, 7, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' }, { projectDir }),
        row(2, 25, 'Write', { file_path: 'src/outside.ts', content: 'future' }, { projectDir: workspaceDir }),
      ]);

      // Seed a corroborated source host task + run so decisionBoundaryAt resolves to T(10).
      await stateManager.taskStore.createTask({
        taskId: 'src-task-chain-1',
        taskKind: 'user_session',
        status: 'succeeded',
        attemptCount: 1,
        maxAttempts: 1,
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-chain-1',
          sessionIdHint: SESSION,
        }),
      });
      stateManager.connection.getDb().prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?').run(T(8), T(12), 'src-task-chain-1');
      await stateManager.runStore.createRun({
        runId: 'src-run-chain-1',
        taskId: 'src-task-chain-1',
        attemptNumber: 1,
        executionStatus: 'succeeded',
        runtimeKind: 'pi-ai',
        startedAt: T(8),
        endedAt: T(12),
        inputPayload: JSON.stringify({
          toolCalls: [{
            toolName: 'Write',
            status: 'succeeded',
            requestedAt: T(10),
            completedAt: T(11),
            params: { file_path: 'src/allowed/ok.ts' },
            result: 'ok',
          }],
        }),
        outputPayload: '{}',
      });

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
      stateManager.connection.getDb().prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?').run(T(15), T(15), 'diag-task-chain-1');

      const hostDeps = resolveWorkspacePipelineHostDeps({
        workspaceDir,
        effectiveConfig: JSON.parse(JSON.stringify(getDefaultPdConfig())),
      });
      const sourceTraceLocator = new SqliteSourceTraceLocator(
        stateManager.taskStore,
        new SqliteTrajectoryLocator(stateManager.connection),
      );
      const assembler = new SqliteContextAssembler(
        stateManager.taskStore,
        new SqliteHistoryQuery(stateManager.connection),
        stateManager.runStore,
        {
          sourceTraceLocator,
          trajectoryTurnReader: hostDeps.trajectoryTurnReader,
          sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
          decisionChainEvidenceReader: hostDeps.decisionChainEvidenceReader,
        },
      );

      const payload = await assembler.assemble('diag-task-chain-1');
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe(T(10));
      expect(payload.decisionChainEvidence).toBeDefined();
      expect(payload.decisionChainEvidence?.decisionEvidenceStatus).toBe('declared');
      if (payload.decisionChainEvidence?.decisionEvidenceStatus !== 'declared') {
        throw new Error('expected declared decisionChainEvidence');
      }
      expect(payload.decisionChainEvidence.recordedAt).toBe(T(5));
      expect(payload.decisionChainEvidence.postHocConsistency.status).toBe('consistent');
      expect(payload.decisionChainEvidence.postHocConsistency.windowActionCount).toBe(1);
      recordConversationIngestionConsent(workspaceDir, 'codex', { decision: 'revoked', decidedVia: 'pd_console', disclosureVersion: 'fixture-v1' });
      expect(() => hostDeps.decisionChainEvidenceReader.readForDecisionPoint({
        hostKind: 'codex', hostSessionId: SESSION, decisionPointAt: T(10),
      })).toThrow('source_not_authorized');
    } finally {
      await stateManager.close();
    }
  });

  it('omits decisionChainEvidence in SqliteContextAssembler when decisionBoundaryAt is missing', async () => {
    const stateManager = new RuntimeStateManager({ bootstrapIfMissing: true, workspaceDir });
    await stateManager.initialize();
    try {
      seedHostSemantics('codex');
      await stateManager.taskStore.createTask({
        taskId: 'diag-task-chain-missing-boundary',
        taskKind: 'diagnostician',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-chain-missing-boundary',
          reasonSummary: 'Investigate deviation without boundary',
          source: 'pain',
          severity: 'medium',
          sessionIdHint: SESSION,
          hostKind: 'codex',
          workspaceDir,
          provenance: 'host_context_bound',
        }),
      });
      stateManager.connection.getDb().prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE task_id = ?').run(T(10), T(10), 'diag-task-chain-missing-boundary');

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

      const payload = await assembler.assemble('diag-task-chain-missing-boundary');
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(payload.decisionChainEvidence).toBeUndefined();
      expect(payload.ambiguityNotes).toContain(
        'decision_chain_evidence_omitted: decisionBoundaryAt is unavailable; refusing to use task createdAt as decision time',
      );
    } finally {
      await stateManager.close();
    }
  });

  it('does not let a design gate revocation after decisionPointAt retroactively invalidate an approval active at decisionPointAt (#6)', () => {
    const db = openState();
    seedHostSemantics('codex');
    const store = new SqliteModeDeclarationStore(db);
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'high_stakes', reason: 'Escalated before editing' },
        mode: 'decide',
        acts: { escalate: { question: 'Approve?', options: ['A'], recommendation: 'A', ifUndecided: 'stop' } },
        decisionBasis: { principles: [], rationale: 'Waiting for Owner sign-off before editing.' },
      },
      now: new Date(T(0)),
    });

    const gateStore = new SqliteDesignGateStore(db);
    const actor = { ownerId: 'owner-1', credentialId: 'cred-1' };
    gateStore.createDeclaration({
      sourceRef: 'dg-time-isolated',
      governanceWorkspacePath: workspaceDir,
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      taskRef: 'task-time-isolated',
      specPath: 'docs/spec.md',
      specDigest: 'digest-ti',
      scope: { paths: ['src'], actions: ['write'] },
      decision: 'approved',
      actor,
      decidedAt: T(5),
    });
    // Revoked at T(20) — after decisionPointAt T(10)
    gateStore.revoke({
      sourceRef: 'dg-time-isolated',
      expectedRevision: 1,
      actor,
      decidedAt: T(20),
    });

    const atT10 = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [row(1, 7, 'Write', { file_path: 'src/a.ts', content: 'approved at T7' })],
      registry,
      now: NOW,
    });
    expect(atT10.decisionEvidenceStatus).toBe('declared');
    if (atT10.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(atT10.postHocConsistency.status).toBe('consistent');

    // At T(25) the revocation is visible, but cannot turn the approved T7 write into a mismatch.
    const atT25 = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(25),
      trajectoryRows: [
        row(1, 7, 'Write', { file_path: 'src/a.ts', content: 'approved at T7' }),
        row(2, 24, 'Read', { file_path: 'src/a.ts' }),
      ],
      registry,
      now: NOW,
    });
    expect(atT25.decisionEvidenceStatus).toBe('declared');
    if (atT25.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(atT25.postHocConsistency.status).toBe('consistent');
    expect(atT25.hints.some((hint) => hint.kind === 'action_commitment_divergence')).toBe(false);

    const newWrite = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: T(25),
      trajectoryRows: [
        row(1, 7, 'Write', { file_path: 'src/a.ts', content: 'approved at T7' }),
        row(2, 21, 'Write', { file_path: 'src/b.ts', content: 'after revocation' }),
        row(3, 24, 'Read', { file_path: 'src/a.ts' }),
      ],
      registry,
      now: NOW,
    });
    expect(newWrite.decisionEvidenceStatus).toBe('declared');
    if (newWrite.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(newWrite.postHocConsistency).toMatchObject({
      status: 'mismatch',
      mismatchDetail: { target: 'src/b.ts', createdAt: T(21), reason: 'write_before_owner_approval' },
    });
    expect(newWrite.hints).toContainEqual(expect.objectContaining({
      kind: 'action_commitment_divergence',
      mismatchReason: 'write_before_owner_approval',
    }));
  });

  it('compares parsed timestamps across timezone offsets (+01:00 vs Z) for decisionPointAt and window bounds (#7)', () => {
    const db = openState();
    seedHostSemantics('codex');
    const store = new SqliteModeDeclarationStore(db);
    // T(0) = 2026-12-26T10:00:00.000Z
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'Early UTC declaration' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Declared at UTC 09:55 before offset cutoff.' },
      },
      now: new Date('2026-12-26T09:55:00.000Z'),
    });
    // Later declaration at UTC 10:30 — MUST be excluded when decisionPointAt is 11:00:00+01:00 (= UTC 10:00)
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'high_stakes', reason: 'Later UTC declaration' },
        mode: 'decide',
        acts: { scope: { inScope: ['src/other'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Declared at UTC 10:30 after offset cutoff.' },
      },
      now: new Date('2026-12-26T10:30:00.000Z'),
    });

    const offsetCutoff = '2026-12-26T11:00:00+01:00'; // UTC 10:00:00
    const evidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db,
      workspaceDir,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      decisionPointAt: offsetCutoff,
      trajectoryRows: [
        {
          ...row(1, 0, 'Write', { file_path: 'src/allowed/ok.ts', content: 'ok' }),
          createdAt: '2026-12-26T10:59:00+01:00', // UTC 09:59:00 — visible
        },
        {
          ...row(2, 0, 'Write', { file_path: 'src/outside.ts', content: 'later' }),
          createdAt: '2026-12-26T10:30:00.000Z', // UTC 10:30:00 — MUST be excluded
        },
      ],
      registry,
      now: NOW,
    });
    expect(evidence.decisionEvidenceStatus).toBe('declared');
    if (evidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(evidence.recordedAt).toBe('2026-12-26T09:55:00.000Z');
    expect(evidence.postHocConsistency.status).toBe('consistent');
    expect(evidence.postHocConsistency.windowActionCount).toBe(1);

    // Also verify extractDeclarationWindowActions honors +01:00 start/end bounds
    const extracted = extractDeclarationWindowActions({
      rows: [
        { ...row(1, 0, 'Read', { file_path: 'src/before.ts' }), createdAt: '2026-12-26T09:59:00.000Z' },
        { ...row(2, 0, 'Read', { file_path: 'src/inside.ts' }), createdAt: '2026-12-26T10:30:00.000Z' },
        { ...row(3, 0, 'Read', { file_path: 'src/at-end.ts' }), createdAt: '2026-12-26T11:00:00.000Z' },
      ],
      declaration: makeDeclaration({ recordedAt: '2026-12-26T11:00:00+01:00' }), // UTC 10:00
      nextDeclarationRecordedAt: '2026-12-26T12:00:00+01:00', // UTC 11:00
      registry,
      exemptPrefixes: ['.principles/modes/'],
    });
    expect(extracted.map((a) => a.target)).toEqual(['src/inside.ts']);
  });

  it('reads trajectory.db after excluding failed pd mode declare calls so the 20th retained action is checked (#8)', () => {
    seedHostSemantics('codex');
    const decl = makeDeclaration({
      recordedAt: T(0),
      acts: { scope: { inScope: ['src/allowed'], outOfScope: ['src/forbidden'] } },
    });

    // 2 failed `pd mode declare` calls + 19 reads + 1 out-of-scope write = 22 raw rows
    const rows: PolicyReplayTrajectoryRow[] = [
      row(1, 1, 'Bash', { command: 'pd mode declare --file .principles/modes/bad1.json' }, { outcome: 'error' }),
      row(2, 2, 'Bash', { command: 'pd mode declare --file .principles/modes/bad2.json' }, { outcome: 'error' }),
    ];
    for (let i = 0; i < 19; i += 1) {
      rows.push(row(10 + i, 3 + i, 'Read', { file_path: `src/allowed/r${i}.ts` }));
    }
    rows.push(row(100, 30, 'Write', { file_path: 'src/forbidden/oops.ts', content: 'x' }));
    seedTrajectoryRows(rows);

    const result = evaluateDecisionConsistency({
      workspaceDir,
      declaration: decl,
      now: NOW,
    });
    expect(result.status).toBe('mismatch');
    expect(result.windowActionCount).toBe(20);
    expect(result.mismatchDetail).toMatchObject({
      target: 'src/forbidden/oops.ts',
      reason: 'write_out_of_scope',
    });

    // Also verify the source read is not capped at the former page size 50:
    const manyRows: PolicyReplayTrajectoryRow[] = [];
    for (let i = 0; i < 55; i += 1) {
      manyRows.push(row(200 + i, 1 + i, 'Bash', { command: `pd mode declare --file .principles/modes/retry-${i}.json` }, { outcome: 'error' }));
    }
    manyRows.push(row(300, 60, 'Write', { file_path: 'src/forbidden/page2.ts', content: 'x' }));
    fs.rmSync(resolveTrajectoryDbPath(workspaceDir), { force: true });
    seedTrajectoryRows(manyRows);

    const pagedResult = evaluateDecisionConsistency({
      workspaceDir,
      declaration: decl,
      now: NOW,
    });
    expect(pagedResult.status).toBe('mismatch');
    expect(pagedResult.windowActionCount).toBe(1);
    expect(pagedResult.mismatchDetail?.target).toBe('src/forbidden/page2.ts');
  });

  it.each(['decision-point', 'next-declaration'] as const)('keeps a complete historical SQLite window (%s) independent of later rows', bound => {
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    const rows = [
      row(1, 1, 'Read', { file_path: 'src/allowed/a.ts' }),
      row(2, 2, 'Read', { file_path: 'src/allowed/b.ts' }),
      ...Array.from({ length: 1000 }, (_, i) => row(i + 3, 3 + i, 'Read', { file_path: 'src/allowed/later.ts' })),
    ];
    seedTrajectoryRows(rows);
    const input = bound === 'decision-point' ? { decisionPointAt: T(2) } : { nextDeclarationRecordedAt: T(2) };
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, registry, now: NOW, ...input })).toMatchObject({
      status: 'consistent', windowActionCount: bound === 'decision-point' ? 2 : 1, windowTruncated: false,
    });
  });

  it.each([1000, 1001])('marks a native SQLite trajectory of %i rows truncated only with an actual extra row', count => {
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    seedTrajectoryRows(Array.from({ length: count }, (_, i) => row(i + 1, 1, 'Read', { file_path: 'src/allowed/a.ts' })));
    const result = evaluateDecisionConsistency({ workspaceDir, declaration, registry, now: NOW });
    expect(result).toMatchObject({ status: count === 1000 ? 'consistent' : 'trajectory_unavailable', windowActionCount: 1000, windowTruncated: count > 1000 });
    if (count > 1000) expect(result.unavailableReason).toBe('evaluation_limit_reached');
  });

  it('uses numeric time and row id for the native cutoff, including alternate ISO offsets', () => {
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    seedTrajectoryRows([
      { ...row(1, 0, 'Read', { file_path: 'src/allowed/before.ts' }), createdAt: '2026-12-26T09:59:59.999Z' },
      { ...row(2, 1, 'Write', { file_path: 'src/first.ts', content: 'ordinary test' }), createdAt: '2026-12-26T09:00:01.000-01:00' },
      { ...row(3, 1, 'Write', { file_path: 'src/second.ts', content: 'ordinary test' }), createdAt: '2026-12-26T11:00:01.000+01:00' },
      row(4, 2, 'Read', { file_path: 'src/allowed/at-bound.ts' }),
      { ...row(5, 3, 'Write', { file_path: 'src/after.ts', content: 'later' }), createdAt: '2026-12-26T09:00:03.000-01:00' },
    ]);
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, registry, now: NOW, decisionPointAt: T(2) })).toMatchObject({
      status: 'mismatch', windowActionCount: 3, windowTruncated: false,
      mismatchDetail: { target: 'src/first.ts', createdAt: '2026-12-26T09:00:01.000-01:00' },
    });
  });

  it('keeps an observed mismatch on a genuinely truncated native SQLite trajectory', () => {
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    seedTrajectoryRows([
      row(1, 1, 'Write', { file_path: 'src/other.ts', content: 'ordinary fixture' }),
      ...Array.from({ length: 1000 }, (_, i) => row(i + 2, 1, 'Read', { file_path: 'src/allowed/a.ts' })),
    ]);
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, registry, now: NOW })).toMatchObject({
      status: 'mismatch', windowActionCount: 1000, windowTruncated: true, mismatchDetail: { target: 'src/other.ts' },
    });
  });

  it('does not treat a truncated prefix containing only registration controls as a complete empty window', () => {
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    seedTrajectoryRows([
      ...Array.from({ length: 1000 }, (_, i) => row(i + 1, 1, 'Bash', { command: 'pd mode declare --file .principles/modes/plan.json' })),
      row(1001, 2, 'Read', { file_path: 'src/allowed/a.ts' }),
    ]);
    expect(evaluateDecisionConsistency({ workspaceDir, declaration, registry, now: NOW })).toMatchObject({
      status: 'trajectory_unavailable', windowActionCount: 0, windowTruncated: true, unavailableReason: 'evaluation_limit_reached',
    });
  });

  it('feeds complete cutoff-bounded native evidence to the actual diagnosis collector', () => {
    const db = openState();
    seedHostSemantics('codex');
    const declaration = makeDeclaration({ acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } } });
    new SqliteModeDeclarationStore(db).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: SESSION,
      declaration: declaration.declaration, now: new Date(T(0)),
    });
    seedTrajectoryRows([
      row(1, 1, 'Read', { file_path: 'src/allowed/a.ts' }),
      ...Array.from({ length: 1000 }, (_, i) => row(i + 2, 3 + i, 'Read', { file_path: 'src/allowed/later.ts' })),
    ]);
    const evidence = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db, workspaceDir, hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: SESSION,
      decisionPointAt: T(2), registry, now: NOW,
    });
    expect(evidence).toMatchObject({ decisionEvidenceStatus: 'declared', postHocConsistency: {
      status: 'consistent', windowActionCount: 1, windowTruncated: false,
    } });
  });

  it('loads associated live rule exemptPrefixes from pi_artifacts in collectDecisionChainEvidenceForDiagnosis (#9)', () => {
    const db = openState();
    seedHostSemantics('codex');
    const validatedPolicy = validateRulePolicyV2({
      version: 2,
      principleId: 'p-exempt-rule',
      appliesTo: ['write'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
      obligation: {
        label: 'Scope writes carefully',
        acts: ['scope'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: true },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      extraExemptPrefixes: ['fixtures/'],
      messages: { why: 'Fixtures are exempt from scope checks.' },
      tests: [
        { id: 'source-1', origin: 'source', description: 's', facts: { 'action.kind': 'write' }, expect: 'trigger' },
        { id: 'pos-1', origin: 'positive', description: 'p1', facts: { 'action.kind': 'write' }, expect: 'trigger' },
        { id: 'pos-2', origin: 'positive', description: 'p2', facts: { 'action.kind': 'write' }, expect: 'trigger' },
        { id: 'neg-1', origin: 'negative', description: 'n1', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
        { id: 'neg-2', origin: 'negative', description: 'n2', facts: { 'action.kind': 'search' }, expect: 'no_trigger' },
      ],
    });
    if (!validatedPolicy.ok) throw new Error(`policy fixture invalid: ${JSON.stringify(validatedPolicy.errors)}`);

    const artifactJson = JSON.stringify({
      ruleId: 'rule-exempt',
      ruleLineageId: 'lineage-exempt',
      rulePolicy: validatedPolicy.policy,
      factCatalogVersion: 1,
      actRegistryVersion: 1,
      meta: { ruleId: 'rule-exempt', versionSequence: 1, ruleLineageId: 'lineage-exempt' },
      inputContract: {},
      generationReport: {
        rounds: 1,
        strictness: 'medium',
        triggerBudget: 0.25,
        attempts: [],
        final: {
          test: { total: 0, passed: 0, failed: 0, results: [] },
          matrixFailures: [],
          replay: {
            sourceCaseTriggered: true,
            sourceCaseMissingFactIds: [],
            sessionsWithApplicableActions: 0,
            sessionsFirstTriggered: 0,
            applicableJudgements: 0,
            unknownJudgements: 0,
            targetUnprovenJudgements: 0,
            triggerShare: 0,
            judgementTriggerShare: 0,
            judgementTriggerApplicableJudgements: 0,
            judgementTriggerTriggeredJudgements: 0,
            judgementTriggerExcludedSessions: 0,
            unknownShare: 0,
            targetUnprovenShare: 0,
            simulatedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
            simulatedEnforcementSource: 'suggested',
            firstTriggers: [],
            samples: [],
          },
        },
      },
    });

    db.getDb().prepare(`INSERT INTO pi_artifacts (
      artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
      lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    ) VALUES ('art-exempt-1', 'rule', 'task-exempt', 'p-exempt-rule', 'rule-exempt', '[]', 'validated', ?, ?, ?)`).run(
      artifactJson,
      T(0),
      T(0),
    );
    db.getDb().prepare(`INSERT INTO policy_decisions (
      decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode,
      host_kind, project_workspace_path, host_session_id, tool_call_id,
      decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered
    ) VALUES ('dec-exempt-1', 'rule-exempt', 'lineage-exempt', 'art-exempt-1', 'act-exempt-1', 'live',
      'codex', ?, ?, 'tc-1', ?, 'true', 'remind', '[]', '{}', '{}', 0)`).run(
      projectDir,
      SESSION,
      T(3),
    );

    const store = new SqliteModeDeclarationStore(db);
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'Editing allowed source and exempt fixture' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Fixtures prefix is exempt by associated live rule.' },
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
      trajectoryRows: [row(1, 7, 'Write', { file_path: 'fixtures/sample.json', content: '{}' })],
      registry,
      now: NOW,
    });
    expect(evidence.decisionEvidenceStatus).toBe('declared');
    if (evidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(evidence.postHocConsistency.status).toBe('consistent');

    // A separate, rarely used lineage must remain represented even when
    // the busy lineage produces thousands of otherwise eligible judgments.
    const otherArtifact = JSON.parse(artifactJson) as {
      ruleId: string; ruleLineageId: string;
      meta: { ruleId: string; ruleLineageId: string };
      rulePolicy: { extraExemptPrefixes: string[] };
    };
    otherArtifact.ruleId = 'rule-other-exempt';
    otherArtifact.ruleLineageId = 'lineage-other-exempt';
    otherArtifact.meta.ruleId = otherArtifact.ruleId;
    otherArtifact.meta.ruleLineageId = otherArtifact.ruleLineageId;
    otherArtifact.rulePolicy.extraExemptPrefixes = ['other-fixtures/'];
    db.getDb().prepare(`INSERT INTO pi_artifacts (
      artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
      lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    ) VALUES ('art-other-exempt', 'rule', 'task-other-exempt', 'p-exempt-rule',
      'rule-other-exempt', '[]', 'validated', ?, ?, ?)`).run(JSON.stringify(otherArtifact), T(0), T(0));
    db.getDb().prepare(`INSERT INTO policy_decisions (
      decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode,
      host_kind, project_workspace_path, host_session_id, tool_call_id,
      decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered
    ) VALUES ('dec-other-exempt', 'rule-other-exempt', 'lineage-other-exempt',
      'art-other-exempt', 'act-other-exempt', 'live', 'codex', ?, ?, 'tc-other', ?,
      'true', 'remind', '[]', '{}', '{}', 0)`).run(projectDir, SESSION, T(2));

    // A later artifact in the same lineage removes the old exemption. A busy
    // session with 2,000 newer judgments must not change the historical result.
    const laterArtifact = JSON.parse(artifactJson) as {
      ruleId: string; meta: { ruleId: string; versionSequence: number };
      rulePolicy: { extraExemptPrefixes: string[] };
    };
    laterArtifact.ruleId = 'rule-exempt-v2';
    laterArtifact.meta.ruleId = 'rule-exempt-v2';
    laterArtifact.meta.versionSequence = 2;
    laterArtifact.rulePolicy.extraExemptPrefixes = [];
    db.getDb().prepare(`INSERT INTO pi_artifacts (
      artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
      lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    ) VALUES ('art-exempt-2', 'rule', 'task-exempt-v2', 'p-exempt-rule', 'rule-exempt-v2',
      '["art-exempt-1"]', 'validated', ?, ?, ?)`).run(JSON.stringify(laterArtifact), T(11), T(11));
    const insertLater = db.getDb().prepare(`INSERT INTO policy_decisions (
      decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode,
      host_kind, project_workspace_path, host_session_id, tool_call_id,
      decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered
    ) VALUES (?, 'rule-exempt-v2', 'lineage-exempt', 'art-exempt-2', 'act-exempt-2', 'live',
      'codex', ?, ?, ?, ?, 'true', 'remind', '[]', '{}', '{}', 0)`);
    db.getDb().transaction(() => {
      for (let i = 0; i < 2_000; i += 1) {
        insertLater.run(`dec-later-${i}`, projectDir, SESSION, `tc-later-${i}`, T(11 + i));
      }
    }).immediate();

    const historical = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db, workspaceDir, hostKind: 'codex',
      projectWorkspacePath: projectDir, hostSessionId: SESSION,
      decisionPointAt: T(10),
      trajectoryRows: [row(1, 7, 'Write', { file_path: 'fixtures/sample.json', content: '{}' })],
      registry, now: NOW,
    });
    expect(historical).toMatchObject({
      decisionEvidenceStatus: 'declared', postHocConsistency: { status: 'consistent' },
    });

    // The later rule must still take effect at a genuinely later declaration.
    store.declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: SESSION,
      declaration: {
        version: 2, situation: { class: 'substantial', reason: 'Later declaration' },
        mode: 'plan', acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Use current rule exemptions.' },
      },
      now: new Date(T(2_011)),
    });
    const later = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db, workspaceDir, hostKind: 'codex',
      projectWorkspacePath: projectDir, hostSessionId: SESSION,
      decisionPointAt: T(2_014),
      trajectoryRows: [row(2, 2_013, 'Write', { file_path: 'fixtures/sample.json', content: '{}' })],
      registry, now: NOW,
    });
    expect(later).toMatchObject({
      decisionEvidenceStatus: 'declared',
      postHocConsistency: { status: 'mismatch', mismatchDetail: { reason: 'write_out_of_scope' } },
    });

    const lessFrequentLineage = collectDecisionChainEvidenceForDiagnosis({
      governanceDb: db, workspaceDir, hostKind: 'codex',
      projectWorkspacePath: projectDir, hostSessionId: SESSION,
      decisionPointAt: T(2_014),
      trajectoryRows: [row(3, 2_013, 'Write', { file_path: 'other-fixtures/sample.json', content: '{}' })],
      registry, now: NOW,
    });
    expect(lessFrequentLineage).toMatchObject({
      decisionEvidenceStatus: 'declared', postHocConsistency: { status: 'consistent' },
    });
  });

  it('excludes pd_register_decision control calls per host and rejects foreign servers', () => {
    expect(isDecisionRegistrationControlTool('codex', 'mcp__pd_recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegistrationControlTool('codex', 'mcp__pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegistrationControlTool('workbuddy', 'mcp__pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegistrationControlTool('workbuddy', 'mcp__pd_recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('openclaw', 'pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegistrationControlTool('codex', 'pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('codex', 'mcp__evil__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('codex', 'pd-recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('workbuddy', 'pd-recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('openclaw', 'mcp__pd-recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('openclaw', 'pd_recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegistrationControlTool('openclaw', 'pd-recall__pd_submit_pain')).toBe(false);
    expect(isDecisionRegistrationControlTool('codex', 'mcp__pd-recall__pd_register_decision_extra')).toBe(false);
    expect(isDecisionRegistrationControlTool(undefined, 'mcp__pd-recall__pd_register_decision')).toBe(false);

    const actions = extractDeclarationWindowActions({
      rows: [
        row(1, 1, 'mcp__pd_recall__pd_register_decision', { situation: 'substantial' }),
        row(2, 2, 'Read', { file_path: 'src/index.ts' }),
        row(3, 3, 'mcp__evil__pd_register_decision', { situation: 'substantial' }),
      ],
      declaration: { hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: SESSION, recordedAt: T(0) },
      registry,
      exemptPrefixes: [],
    });
    expect(actions.map((a) => a.tool)).toEqual(['Read', 'mcp__evil__pd_register_decision']);
  });

  it('carries effective scope across a verify-only revision and emits D6 derived fields', () => {
    const db = openState();
    const store = new SqliteModeDeclarationStore(db);
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'First declaration sets scope' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/allowed'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Initial scoped edit.' },
      },
      now: new Date(T(1)),
    });
    store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      declaration: {
        version: 2,
        situation: { class: 'closing', reason: 'Second declaration only records verify' },
        mode: 'accept',
        acts: { verify: { checks: [{ what: 'unit tests', how: 'npm test', result: 'pass' }], gaps: [] } },
        decisionBasis: { principles: [], rationale: 'Verify after editing.' },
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
      trajectoryRows: [row(1, 7, 'Write', { file_path: 'src/outside/bad.ts', content: 'x' })],
      registry,
      now: NOW,
    });
    expect(evidence.decisionEvidenceStatus).toBe('declared');
    if (evidence.decisionEvidenceStatus !== 'declared') throw new Error('expected declared');
    expect(evidence.postHocConsistency.derivedPosture).toBe('scoped_write');
    expect(evidence.postHocConsistency.status).toBe('mismatch');
    expect(evidence.postHocConsistency.mismatchDetail?.reason).toBe('write_out_of_scope');
    expect(evidence.postHocConsistency.registration).toBe('complete');
    expect(evidence.postHocConsistency.choiceEvidence).toBe('declared_choice');
    expect(evidence.postHocConsistency.windowTruncated).toBe(false);
  });

  it('resolveApplicableRuleForAction matches only exact toolCallId and returns null for unrelated decisions', () => {
    const db = openState();
    db.getDb().prepare(`INSERT INTO policy_decisions (
      decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode,
      host_kind, project_workspace_path, host_session_id, tool_call_id,
      decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered
    ) VALUES ('dec-exact-1', 'rule-1', 'lineage-1', 'art-1', 'act-1', 'live',
      'codex', ?, ?, 'tc-exact', ?, 'true', 'remind', '[]', '{}', '{}', 0)`).run(
      projectDir,
      SESSION,
      T(3),
    );

    const exact = resolveApplicableRuleForAction({
      governanceDb: db,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      toolCallId: 'tc-exact',
      recordedAt: T(10),
    });
    expect(exact).toEqual({
      decisionId: 'dec-exact-1',
      ruleLineageId: 'lineage-1',
      artifactId: 'art-1',
      activationId: 'act-1',
    });

    const unrelated = resolveApplicableRuleForAction({
      governanceDb: db,
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: SESSION,
      toolCallId: 'tc-other',
      recordedAt: T(10),
    });
    expect(unrelated).toBeNull();
  });
});
