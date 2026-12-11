/**
 * Write-like tools with no path are not silently skipped by the policy path.
 *
 * RulePolicy deliberately cannot enforce an unproven write target. The correct
 * production behavior is therefore not a block: the write must still reach the
 * policy evaluator and produce a bounded `policy_target_unproven` observation.
 * Bash is the negative control because it is not a write-like tool.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { createProductionHostRuntime } from '@principles/host-runtime';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { seedRulePolicy } from '../helpers/rule-policy-fixture.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';

const createdDirs: string[] = [];
afterEach(() => {
  for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-no-path-policy-'));
  createdDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  return dir;
}

async function seedPolicy(workspaceDir: string): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    await seedRulePolicy(connection, {
      artifactId: 'art-no-path-policy',
      activationId: 'act-no-path-policy',
      ruleId: 'R_NO_PATH_POLICY',
      label: 'NO_PATH_POLICY_BLOCK',
      trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['protected/'] },
    });
  } finally {
    connection.close();
  }
}

async function dispatch(workspaceDir: string, toolName: string, params: Record<string, unknown>) {
  const runtime = createProductionHostRuntime({
    hostKind: 'openclaw',
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    afterToolCall: async (event) => ({ decision: 'observe', source: event.source }),
  });
  return runtime.dispatch({
    kind: 'before_tool_call',
    context: { workspaceDir, sessionId: 's-no-path', toolName },
    rawPayload: { toolInput: { toolName, params } },
    source: 'test:no-path-policy',
  });
}

type GateResult = Awaited<ReturnType<typeof dispatch>>;
function policyObservations(result: GateResult): Array<Record<string, unknown>> {
  const observations = result.metadata?.['policyObservations'];
  return Array.isArray(observations) ? observations.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : [];
}

describe.each([
  ['write', { content: 'x' }],
  ['edit', { new_string: 'x' }],
])('pathless write-like tool %s', (toolName, params) => {
  it('reaches policy evaluation as target_unproven instead of disappearing', async () => {
    const workspaceDir = workspace();
    await seedPolicy(workspaceDir);

    const result = await dispatch(workspaceDir, toolName, params);

    expect(result.decision).toBe('allow');
    expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
    expect(policyObservations(result)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'policy_target_unproven', ruleId: 'R_NO_PATH_POLICY', reason: 'target_unproven' }),
    ]));
  });
});

describe('write-target policy boundary', () => {
  it('blocks a proven write target selected by the policy', async () => {
    const workspaceDir = workspace();
    await seedPolicy(workspaceDir);

    const result = await dispatch(workspaceDir, 'write', {
      file_path: path.join(workspaceDir, 'protected', 'blocked.txt'),
      content: 'x',
    });

    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('NO_PATH_POLICY_BLOCK');
    expect(result.metadata?.['policyEvaluated']).toBe(true);
  });

  it('does not manufacture write-target evidence for bash', async () => {
    const workspaceDir = workspace();
    await seedPolicy(workspaceDir);

    const result = await dispatch(workspaceDir, 'exec', { command: 'echo hi' });

    expect(result.decision).toBe('allow');
    expect(policyObservations(result).some((item) => item['kind'] === 'policy_target_unproven')).toBe(false);
  });
});
