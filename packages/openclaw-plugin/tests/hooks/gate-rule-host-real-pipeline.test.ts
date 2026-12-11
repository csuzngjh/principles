/**
 * PRI-1208 — the real production wiring path for policy enforcement.
 *
 * This file deliberately avoids executable-rule fixtures and hand-built gate
 * doubles: it seeds a valid Owner-approved RulePolicy through the same
 * artifact/activation/decision rows the production gate reads, then invokes
 * `createProductionHostRuntime`. The block proves that artifact loading,
 * fact assembly, policy evaluation, and OpenClaw result mapping are connected.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProductionHostRuntime } from '@principles/host-runtime';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { seedRulePolicy } from '../helpers/rule-policy-fixture.js';

const createdDirs: string[] = [];
let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-real-pipeline-'));
  createdDirs.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
});

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function writeParams(fileName: string): Record<string, unknown> {
  return { file_path: path.join(workspaceDir, fileName), content: 'x' };
}

describe('PRI-1208: production RulePolicy pipeline', () => {
  it('blocks a write selected by the Owner-approved policy trigger', async () => {
    const connection = new SqliteConnection(workspaceDir);
    try {
      await seedRulePolicy(connection, {
        activationId: 'act-real-pipeline',
        activationId: 'act-real-pipeline',
        ruleId: 'R_REAL_PIPELINE',
        label: 'REAL_PIPELINE_POLICY_BLOCK',
        trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['protected/'] },
      });
    } finally {
      connection.close();
    }

    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      afterToolCall: async (event) => ({ decision: 'observe', source: event.source }),
    });
    const result = await runtime.dispatch({
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-real-pipeline', toolName: 'write_file' },
      rawPayload: { toolInput: { toolName: 'write_file', params: writeParams(path.join('protected', 'blocked.txt')) } },
      source: 'test:real-pipeline',
    });

    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('REAL_PIPELINE_POLICY_BLOCK');
    expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
    const evaluations = result.metadata?.['evaluations'];
    expect(evaluations).toEqual([
      expect.objectContaining({
        decision: 'block',
        ruleId: 'R_REAL_PIPELINE',
        activationId: 'act-real-pipeline',
      }),
    ]);
  });

  it('evaluates the policy without blocking a write outside the protected prefix', async () => {
    const connection = new SqliteConnection(workspaceDir);
    try {
      await seedRulePolicy(connection, {
        artifactId: 'art-real-pipeline-safe',
        activationId: 'act-real-pipeline-safe',
        ruleId: 'R_REAL_PIPELINE_SAFE',
        label: 'REAL_PIPELINE_SAFE_POLICY',
        trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['protected/'] },
      });
    } finally {
      connection.close();
    }

    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      afterToolCall: async (event) => ({ decision: 'observe', source: event.source }),
    });
    const result = await runtime.dispatch({
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-real-pipeline-safe', toolName: 'write_file' },
      rawPayload: { toolInput: { toolName: 'write_file', params: writeParams('safe.txt') } },
      source: 'test:real-pipeline',
    });

    expect(result.decision).toBe('allow');
    expect(result.metadata?.['evaluatedLiveRules']).toBe(1);
    expect(result.metadata?.['evaluations']).toEqual([
      expect.objectContaining({ decision: 'allow', matched: false, activationMode: 'live' }),
    ]);
    expect(result.metadata?.['policyEvaluated']).toBe(true);
  });
});
