/**
 * PRI-483 Phase 4 — RuleContext v2 gate integration tests.
 *
 * The executable RuleCode engine is retired, so these tests no longer spy on
 * an implementation runtime. They prove the surviving production contract
 * behaviorally: the shared gate assembles RuleContextV2 through the same
 * provider wired by src/index.ts, the policy fact assembler consumes that
 * context, and a history-dependent RulePolicy changes its verdict accordingly.
 * ERR-024 remains covered: context assembly failure degrades the policy to
 * unknown/allow instead of throwing or skipping evaluation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createProductionRuleHostGate } from '@principles/host-runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { SqliteConnection } from '@principles/core/runtime';
import type { RuleContextV2 } from '@principles/core/runtime';
import { buildRuleContextIfEnabled } from '../../src/hooks/gate.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { buildProductionRuleContext } from '../../src/core/rule-context-assembler.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { primeOpenclawTestDatabases } from '../test-utils.js';
import { seedRulePolicy } from '../helpers/rule-policy-fixture.js';

const sessionId = 'test-session-ctx-v2';

vi.mock('../../src/core/event-log.js', () => ({
  EventLogService: { get: vi.fn(() => ({
    recordRuleHostEvaluated: vi.fn(),
    recordRuleEnforced: vi.fn(),
    recordRuleHostBlocked: vi.fn(),
    recordRuleHostRequireApproval: vi.fn(),
    recordRuleHostAutoCorrectProposed: vi.fn(),
    recordRuleHostAutoCorrectApplied: vi.fn(),
  })) },
}));

vi.mock('../../src/core/principle-tree-ledger.js', () => ({
  loadLedger: vi.fn(),
}));

vi.mock('../../src/core/rule-context-assembler.js', () => ({
  buildProductionRuleContext: vi.fn(),
}));

let tempWorkspaceDir: string;
let sqliteConn: SqliteConnection;

function availableContext(overrides: Partial<RuleContextV2> = {}): RuleContextV2 {
  return {
    version: 2,
    history: { status: 'available', truncated: false, calls: [] },
    facts: {
      priorReadOfTarget: 'unknown',
      readCount: 0,
      writeCount: 0,
      uniqueWritePathCount: 0,
      sameActionBlockCount: null,
    },
    ...overrides,
  };
}

function unavailableContext(reason: string): RuleContextV2 {
  return {
    version: 2,
    history: { status: 'unavailable', unavailableReason: reason, truncated: false, calls: [] },
    facts: {
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    },
  };
}

function readHistoryContext(): RuleContextV2 {
  return availableContext({
    history: {
      status: 'available',
      truncated: false,
      calls: [
        {
          sequenceId: 1,
          toolName: 'read',
          canonicalKind: 'read',
          normalizedPath: 'src/auth.ts',
          paramsSummary: { file_path: 'src/auth.ts' },
          outcome: 'success',
        },
      ],
    },
    facts: {
      priorReadOfTarget: 'yes',
      readCount: 1,
      writeCount: 0,
      uniqueWritePathCount: 0,
      sameActionBlockCount: null,
    },
  });
}

async function seedLivePolicy(): Promise<void> {
  sqliteConn = new SqliteConnection(tempWorkspaceDir);
  sqliteConn.getDb();
  await seedRulePolicy(sqliteConn, {
    artifactId: 'artifact-ctx-v2-probe',
    activationId: 'act-ctx-v2-probe',
    principleId: 'P_CTX_V2',
    ruleId: 'R_CTX_V2',
    label: 'CTX_V2_HISTORY_BLOCK',
    trigger: {
      cmp: '>=',
      left: { countHistory: { kind: ['read'], tool: ['read'] }, window: 10 },
      right: { const: 1 },
    },
  });
}

function makeHostEvent(targetPath: string): HostEvent {
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: tempWorkspaceDir, sessionId, toolName: 'write' },
    rawPayload: {
      toolInput: {
        toolName: 'write',
        params: { file_path: targetPath, content: 'const x = 1;' },
      },
    },
    source: 'openclaw:before_tool_call',
  } as HostEvent;
}

async function runGate(targetPath: string): Promise<HostEventResult> {
  const gate = createProductionRuleHostGate({
    hostKind: 'openclaw',
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    ruleContextProvider: (request) => buildRuleContextIfEnabled(
      WorkspaceContext.fromHookContext({ workspaceDir: request.workspaceDir, sessionId: request.sessionId }),
      request.targetPath,
      request.sessionId,
      undefined,
    ),
  });
  return gate(makeHostEvent(targetPath));
}

function policyObservations(result: HostEventResult): Array<Record<string, unknown>> {
  const observations = result.metadata?.['policyObservations'];
  return Array.isArray(observations) ? observations.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : [];
}

describe('Gate RuleContext v2 — production context assembly', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gate-ctx-v2-'));
    primeOpenclawTestDatabases(tempWorkspaceDir);
    fs.mkdirSync(path.join(tempWorkspaceDir, '.pd'), { recursive: true });
    await seedLivePolicy();
    vi.mocked(buildProductionRuleContext).mockReturnValue(availableContext());
  });

  afterEach(() => {
    sqliteConn.close();
    WorkspaceContext.clearCache();
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  });

  describe('current write targets', () => {
    it('task 3.8: forwards the current call write targets to the assembler', () => {
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir: tempWorkspaceDir, sessionId: 's-on' });

      buildRuleContextIfEnabled(wctx, 'src/a.ts', 's-on', undefined, 'structured_path', ['src/a.ts']);

      expect(buildProductionRuleContext).toHaveBeenCalledWith(
        's-on', 'src/a.ts', expect.anything(), tempWorkspaceDir, undefined, 'structured_path', ['src/a.ts'],
      );
    });
  });

  describe('context assembly', () => {
    it('assembles context unconditionally and allows an empty matching history', async () => {
      vi.mocked(buildProductionRuleContext).mockReturnValue(availableContext());

      const result = await runGate('src/default-on.ts');

      expect(buildProductionRuleContext).toHaveBeenCalledTimes(1);
      expect(result.decision).toBe('allow');
      expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
      expect(result.metadata?.['policyEvaluated']).toBe(true);
    });

    it('passes sessionId, targetPath, trajectory source, and workspaceDir to buildProductionRuleContext', async () => {
      vi.mocked(buildProductionRuleContext).mockReturnValue(availableContext());

      await runGate('src/target.ts');

      expect(buildProductionRuleContext).toHaveBeenCalledTimes(1);
      const [callSessionId, callTargetPath, callSource, callProjectDir] =
        vi.mocked(buildProductionRuleContext).mock.calls[0];
      expect(callSessionId).toBe(sessionId);
      expect(callTargetPath).toBe('src/target.ts');
      expect(callSource).toBeDefined();
      expect(typeof callSource.getRuleHostContextRows).toBe('function');
      expect(callProjectDir).toBe(WorkspaceContext.fromHookContext({ workspaceDir: tempWorkspaceDir, sessionId }).workspaceDir);
    });

    it('a read in the assembled history reaches policy evaluation and blocks', async () => {
      vi.mocked(buildProductionRuleContext).mockReturnValue(readHistoryContext());

      const result = await runGate('src/auth.ts');

      expect(result.decision).toBe('deny');
      expect(result.reason).toContain('CTX_V2_HISTORY_BLOCK');
      expect(result.metadata?.['ruleId']).toBe('R_CTX_V2');
      expect(result.metadata?.['policyEvaluated']).toBe(true);
    });

    it('a history without a matching read does not trigger the same policy', async () => {
      vi.mocked(buildProductionRuleContext).mockReturnValue(availableContext({
        facts: {
          priorReadOfTarget: 'no',
          readCount: 1,
          writeCount: 0,
          uniqueWritePathCount: 0,
          sameActionBlockCount: null,
        },
      }));

      const result = await runGate('src/other.ts');

      expect(result.decision).toBe('allow');
      expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
      expect(result.metadata?.['policyEvaluated']).toBe(true);
    });
  });

  describe('fail-soft (ERR-024)', () => {
    it('buildProductionRuleContext throws → policy still evaluates as unknown/allow', async () => {
      vi.mocked(buildProductionRuleContext).mockImplementation(() => {
        throw new Error('unexpected DB failure');
      });

      const result = await runGate('src/safe.ts');

      expect(result.decision).toBe('allow');
      expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
      expect(policyObservations(result)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'policy_unknown', ruleId: 'R_CTX_V2' }),
      ]));
    });

    it('buildProductionRuleContext returns unavailable → the unavailable history reaches policy evaluation', async () => {
      vi.mocked(buildProductionRuleContext).mockReturnValue(
        unavailableContext('query or assembly failed'),
      );

      const result = await runGate('src/safe.ts');

      expect(result.decision).toBe('allow');
      expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
      expect(policyObservations(result)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'policy_unknown', ruleId: 'R_CTX_V2' }),
      ]));
    });
  });
});
