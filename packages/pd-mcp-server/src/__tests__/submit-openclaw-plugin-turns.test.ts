/**
 * Historical OpenClaw plugin rows prove a past session, not this request.
 * Neither a hit nor a miss in user_turns may upgrade an untrusted claim
 * or disclose the presence of a session through the reason code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getDefaultPdConfig, RuntimeStateManager, applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '@principles/host-runtime';
import { assembleSubmitCapability } from '../submit-assembly.js';
import { bootstrapTestWorkspaceDatabases } from './test-workspace-bootstrap.js';
import { deriveSubmitTaskId } from '@principles/core/runtime/pain-submit-capability';

let workspaceDir: string;

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pd-oc-claim-'));
  const config = getDefaultPdConfig();
  config.features.host_identity_minimal_metadata.enabled = true;
  await mkdir(join(dir, '.pd'), { recursive: true });
  await writeFile(join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  await mkdir(join(dir, '.state'), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(dir));
  applyTrajectorySchemaBase(db);
  db.prepare(
    'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?,?,?,?)',
  ).run('oc-sess-plugin-only', 0, 'Owner: 请自主完成，不要停下来等确认。', new Date().toISOString());
  db.close();
  await bootstrapTestWorkspaceDatabases(dir);
  const recorded = recordConversationIngestionConsent(dir, 'openclaw', {
    decision: 'granted',
    decidedVia: 'pd_codex_setup',
    decidedAt: new Date().toISOString(),
    disclosureVersion: 'g2b-2026-11-12',
  });
  if (!recorded.ok) throw new Error(recorded.reason);
  return dir;
}

beforeAll(async () => {
  workspaceDir = await makeWorkspace();
});

afterAll(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

async function submit(hostSession: unknown, host: 'openclaw' | 'codex' = 'openclaw'): Promise<{ status: string; association: unknown; error?: string }> {
  const assembly = assembleSubmitCapability(workspaceDir, host, {});
  if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
  const state = new RuntimeStateManager({ workspaceDir });
  await state.initialize();
  let association: unknown;
  try {
    const painId = `mcp_${Date.now()}_test${Math.floor(Math.random() * 1e6)}`;
    const result = await assembly.call({
      workspaceDir,
      painId,
      taskId: deriveSubmitTaskId(painId),
      submission: {
        reason: 'Anchor: Owner asked for autonomous completion. Observed: agent stopped. Deviation: unnecessary stop.',
        anchorType: 'owner_expectation',
        anchorRef: 'Owner directive in this session',
        painType: 'user_frustration',
        ...(hostSession !== undefined ? { hostSession } : {}),
      },
      observeSessionAssociation: (value: unknown) => {
        association = value;
      },
    });
    if (result.status === 'refused') {
      console.log('[submit-refused]', JSON.stringify(result).slice(0, 400));
    }
    return { status: result.status, association, error: result.error };
  } finally {
    await state.close();
  }
}

describe('pd_submit_pain claim verification over plugin user_turns (openclaw)', () => {
  it('does not verify a claim whose session exists only in the plugin user_turns table', async () => {
    const result = await submit({ sessionId: 'oc-sess-plugin-only' });
    expect(result.status).toBe('submitted');
    expect(result.association).toEqual({ status: 'unverified', detail: 'host_session_claim_unverified' });
  });

  it('keeps a nowhere-recorded session legally unbound with the specific cause', async () => {
    const result = await submit({ sessionId: 'oc-sess-nowhere' });
    expect(result.status).toBe('submitted');
    expect(result.association).toMatchObject({ status: 'unverified' });
    expect((result.association as { detail?: string }).detail).toBe('host_session_claim_unverified');
  });

  it('a submission without any claim stays unbound (host_session_claim_empty)', async () => {
    const result = await submit(undefined);
    expect(result.status).toBe('submitted');
    expect(result.association).toEqual({ status: 'unverified', detail: 'host_session_claim_empty' });
  });
});
