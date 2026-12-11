/**
 * PRI-483 Phase 4 — RuleContext v2 gate E2E test (ERR-025)
 *
 * The executable RuleCode engine is retired, so this suite no longer captures
 * `implementationRuntime` input. It verifies the surviving production chain in
 * two honest layers:
 *
 *   1. real trajectory rows → real `buildRuleContextIfEnabled` → RuleContextV2
 *      facts such as `priorReadOfTarget` (these facts are still assembled even
 *      though the closed RulePolicy catalog does not expose them directly);
 *   2. real trajectory rows → production shared gate → policy fact assembly →
 *      a history-counting RulePolicy verdict.
 *
 * This preserves the recordToolCall → before_tool_call coverage without
 * pretending that a retired executable engine still exists.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { createProductionRuleHostGate } from '@principles/host-runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { SqliteConnection } from '@principles/core/runtime';
import { buildRuleContextIfEnabled } from '../../src/hooks/gate.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { primeOpenclawTestDatabases } from '../test-utils.js';
import { seedRulePolicy } from '../helpers/rule-policy-fixture.js';

vi.mock('../../src/core/session-tracker.js', () => ({
  getSession: vi.fn(() => ({ currentGfi: 0 })),
  trackBlock: vi.fn(),
  trackReceiptAutoCorrect: vi.fn(),
  setInjectedPrincipleIds: vi.fn(),
}));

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

let tempWorkspaceDir: string;
let sqliteConn: SqliteConnection;
const sessionId = 'e2e-ctx-v2-session';

function setupTempWorkspace(): void {
  tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gate-ctx-v2-'));
  primeOpenclawTestDatabases(tempWorkspaceDir);
  const configDir = path.join(tempWorkspaceDir, '.pd');
  fs.mkdirSync(configDir, { recursive: true });

  const config = {
    version: 1,
    features: {
      prompt: { category: 'core', enabled: true },
      code_tool_hook: { category: 'core', enabled: true },
      defer_archive: { category: 'core', enabled: true },
    },
    runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
    internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
    ui: { diagnostics: { mode: 'simple' } },
  };
  fs.writeFileSync(path.join(configDir, 'config.yaml'), yaml.dump(config), 'utf8');
}

async function seedLivePolicy(): Promise<void> {
  sqliteConn = new SqliteConnection(tempWorkspaceDir);
  sqliteConn.getDb();
  await seedRulePolicy(sqliteConn, {
    artifactId: 'artifact-e2e-ctx-v2',
    activationId: 'act-e2e-ctx-v2',
    principleId: 'P_E2E_CTX',
    ruleId: 'R_E2E_CTX',
    label: 'E2E_CTX_HISTORY_BLOCK',
    trigger: {
      cmp: '>=',
      left: { countHistory: { kind: ['read'] }, window: 10 },
      right: { const: 1 },
    },
  });
}

function teardownTempWorkspace(): void {
  sqliteConn?.close();
  WorkspaceContext.clearCache();
  try {
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  } catch {
    // Windows: best-effort
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  setupTempWorkspace();
  await seedLivePolicy();
});

afterEach(() => {
  teardownTempWorkspace();
});

function hookWorkspace() {
  return WorkspaceContext.fromHookContext({
    workspaceDir: tempWorkspaceDir,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
}

function assembleContext(targetPath: string) {
  return buildRuleContextIfEnabled(hookWorkspace(), targetPath, sessionId, undefined, 'structured_path');
}

function makeHostEvent(targetPath: string): HostEvent {
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: tempWorkspaceDir, sessionId, toolName: 'write' },
    rawPayload: {
      toolInput: {
        toolName: 'write',
        params: { file_path: targetPath, content: 'modified' },
      },
    },
    source: 'openclaw:before_tool_call',
  } as HostEvent;
}

async function runProductionGate(targetPath: string): Promise<HostEventResult> {
  const gate = createProductionRuleHostGate({
    hostKind: 'openclaw',
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    ruleContextProvider: (request) => buildRuleContextIfEnabled(
      WorkspaceContext.fromHookContext({ workspaceDir: request.workspaceDir, sessionId: request.sessionId }),
      request.targetPath,
      request.sessionId,
      undefined,
      request.targetEvidence,
    ),
  });
  return gate(makeHostEvent(targetPath));
}

function recordRead(target = 'src/auth.ts', session = sessionId): void {
  hookWorkspace().trajectory.recordToolCall({
    sessionId: session,
    toolName: 'read_file',
    outcome: 'success',
    paramsJson: { file_path: target },
  });
}

describe('RuleContext v2 real assembly — recordToolCall → context facts', () => {
  it('Test G: read recorded → write target same path → priorReadOfTarget is yes', () => {
    recordRead('src/auth.ts');

    const context = assembleContext('src/auth.ts');

    expect(context?.version).toBe(2);
    expect(context?.history.status).toBe('available');
    expect(context?.history.calls).toHaveLength(1);
    expect(context?.history.calls[0]?.toolName).toBe('read_file');
    expect(context?.history.calls[0]?.canonicalKind).toBe('read');
    expect(context?.facts.priorReadOfTarget).toBe('yes');
    expect(context?.facts.readCount).toBe(1);
    expect(context?.facts.writeCount).toBe(0);
  });

  it('Test H: read recorded → write target different path → priorReadOfTarget is no', () => {
    recordRead('src/auth.ts');

    const context = assembleContext('src/other.ts');

    expect(context?.history.status).toBe('available');
    expect(context?.history.calls).toHaveLength(1);
    expect(context?.facts.priorReadOfTarget).toBe('no');
    expect(context?.facts.readCount).toBe(1);
  });

  it('Test I: no prior tool calls → empty available history and priorReadOfTarget is no', () => {
    const context = assembleContext('src/new.ts');

    expect(context?.history.status).toBe('available');
    expect(context?.history.calls).toHaveLength(0);
    expect(context?.facts.priorReadOfTarget).toBe('no');
    expect(context?.facts.readCount).toBe(0);
  });

  it('Test J: sessionId isolation — a read in another session does not affect current context', () => {
    recordRead('src/auth.ts', 'other-session');

    const context = assembleContext('src/auth.ts');

    expect(context?.history.status).toBe('available');
    expect(context?.history.calls).toHaveLength(0);
    expect(context?.facts.priorReadOfTarget).toBe('no');
  });
});

describe('RuleContext v2 production gate — trajectory history reaches RulePolicy evaluation', () => {
  it('a read recorded in the current session triggers the history-counting policy', async () => {
    recordRead('src/auth.ts');

    const result = await runProductionGate('src/auth.ts');

    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('E2E_CTX_HISTORY_BLOCK');
    expect(result.metadata?.['ruleId']).toBe('R_E2E_CTX');
    expect(result.metadata?.['policyEvaluated']).toBe(true);
  });

  it('an empty current-session history does not trigger the same policy', async () => {
    const result = await runProductionGate('src/new.ts');

    expect(result.decision).toBe('allow');
    expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
    expect(result.metadata?.['policyEvaluated']).toBe(true);
  });

  it('a read recorded only in another session does not trigger the policy', async () => {
    recordRead('src/auth.ts', 'other-session');

    const result = await runProductionGate('src/auth.ts');

    expect(result.decision).toBe('allow');
    expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
    expect(result.metadata?.['policyEvaluated']).toBe(true);
  });
});
