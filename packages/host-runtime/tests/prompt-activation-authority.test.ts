import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
} from '@principles/core/runtime';
import { buildActivePrinciplePromptContext, readPromptActivationCandidates, revalidateAdaptivePrinciple } from '../src/index.js';

// F3 remediation: the batch authority read has no natural single-row failure on
// a healthy schema, so the failure is injected at the module boundary while the
// real rows, reader loop and single-row fallback stay live.
const authorityBatchFailure = vi.hoisted(() => ({ fail: false }));
vi.mock('../src/prompt-activation-authority.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/prompt-activation-authority.js')>();
  return {
    ...actual,
    readPromptActivationAuthorities: (...args: Parameters<typeof actual.readPromptActivationAuthorities>) => {
      if (authorityBatchFailure.fail) throw new Error('fixture: batch authority read failed');
      return actual.readPromptActivationAuthorities(...args);
    },
  };
});

const tempDirs: string[] = [];

function tempWorkspace(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-authority-'));
  tempDirs.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  return workspaceDir;
}

async function seedOwnerApprovedPrompt(workspaceDir: string): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    const db = connection.getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'principle', ?, ?, '[]', 'validated', ?, ?, ?)
    `).run('artifact-auth-1', 'task-auth-1', 'PRINCIPLE_AUTH_1', JSON.stringify({ principleId: 'PRINCIPLE_AUTH_1', text: 'Stable authorized body.' }), now, now);
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: 'activation-auth-1', idempotencyKey: 'artifact-auth-1::prompt', artifactId: 'artifact-auth-1',
      channel: 'prompt', action: 'prompt_activate', targetRef: 'ledger://PRINCIPLE_AUTH_1', activatedAt: now, deactivatedAt: null,
    });
    db.prepare(`
      INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
      VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, ?)
    `).run('approval-auth-1', 'artifact-auth-1', now, now, 'owner-1');
  } finally {
    connection.close();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ }
  }
});

describe('prompt activation authority shared read', () => {
  it('does not spend the host soft budget waiting for a locked database during revalidation', async () => {
    const workspaceDir = tempWorkspace();
    await seedOwnerApprovedPrompt(workspaceDir);
    const expected = (await readPromptActivationCandidates({ workspaceDir, includeAuthority: true })).principles[0]!;
    const connection = new SqliteConnection(workspaceDir);
    const db = connection.getDb();
    db.pragma('journal_mode = DELETE');
    db.exec('BEGIN EXCLUSIVE');
    const started = performance.now();
    let valid: string;
    try {
      valid = await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal);
    } finally {
      db.exec('ROLLBACK');
      connection.close();
    }
    expect(valid).toBe('invalid');
    // A soft timer cannot interrupt synchronous SQLite's default five-second busy wait.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('authority is observable in the one shared prompt and to revalidation', async () => {
    const workspaceDir = tempWorkspace();
    await seedOwnerApprovedPrompt(workspaceDir);

    const nativeCandidates = await readPromptActivationCandidates({ workspaceDir });
    expect(nativeCandidates.principles[0]?.authority).toBeUndefined();
    // PRI-1137: every host now renders through the shared prompt, so the
    // production read must annotate authority exactly as the retired OpenClaw
    // list route did (P0-G INV-05).
    const nativePrompt = await buildActivePrinciplePromptContext({ workspaceDir });
    expect(nativePrompt.additionalContext).toMatch(/<directive [^>]*authority="owner"/);
    expect(nativePrompt.principleIds).toEqual(['PRINCIPLE_AUTH_1']);

    const verifiedCandidates = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
    const expected = verifiedCandidates.principles[0]!;
    expect(expected).toMatchObject({ authority: 'owner', approvedBy: 'owner-1' });
    expect(await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal)).toBe('valid');

    const connection = new SqliteConnection(workspaceDir);
    connection.getDb().prepare('UPDATE approvals SET decided_by = ? WHERE approval_id = ?').run('owner-2', 'approval-auth-1');
    connection.close();
    expect(await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal)).toBe('invalid');

    const approvalRemoved = new SqliteConnection(workspaceDir);
    approvalRemoved.getDb().prepare('UPDATE approvals SET status = ? WHERE approval_id = ?').run('pending', 'approval-auth-1');
    approvalRemoved.close();
    const unapproved = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
    expect(unapproved.principles[0]).toMatchObject({ authority: 'system_policy' });
    expect(await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal)).toBe('invalid');
  });

  it('names a lost low-risk qualification as low_risk_unqualified, not ordinary invalidity', async () => {
    // F3 remediation red→green: with risk_level='low' the swap gate holds
    // ('valid'); raising the approval's risk after packing must return the
    // DISTINCT outcome — the pre-fix reader folded it into a generic failure.
    const workspaceDir = tempWorkspace();
    await seedOwnerApprovedPrompt(workspaceDir);
    const expected = (await readPromptActivationCandidates({ workspaceDir, includeAuthority: true })).principles[0]!;

    expect(await revalidateAdaptivePrinciple(workspaceDir, { ...expected, requireLowRisk: true }, new AbortController().signal)).toBe('valid');

    const raised = new SqliteConnection(workspaceDir);
    raised.getDb().prepare("UPDATE approvals SET risk_level = 'high' WHERE approval_id = ?").run('approval-auth-1');
    raised.close();
    expect(await revalidateAdaptivePrinciple(workspaceDir, { ...expected, requireLowRisk: true }, new AbortController().signal)).toBe('low_risk_unqualified');
    // The same state without the rotation requirement stays ordinary drift —
    // the distinct ending exists only for the automatic swap gate.
    expect(await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal)).toBe('valid');
  });

  it('warns and withholds rotation-swap evidence when the batch authority lookup fails', async () => {
    // F3 remediation red→green: a failed bulk lookup must leave the automatic
    // rotation grant empty AND say so (rc-9) — the pre-fix path stayed silent.
    const workspaceDir = tempWorkspace();
    await seedOwnerApprovedPrompt(workspaceDir);

    // Positive control: the healthy batch read grants the low-risk evidence.
    const healthy = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
    expect(healthy.warnings.some((warning) => warning.startsWith('prompt_activation_authority_batch_unavailable'))).toBe(false);
    expect(healthy.lowRiskArtifactIds?.has('artifact-auth-1')).toBe(true);

    authorityBatchFailure.fail = true;
    try {
      const degraded = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
      // The reader itself succeeded: the single-row fallback still annotates authority.
      expect(degraded.aborted).toBe(false);
      expect(degraded.principles[0]).toMatchObject({ authority: 'owner', approvedBy: 'owner-1' });
      // The automatic swap grant is positive batch evidence only — and now observable.
      expect(degraded.lowRiskArtifactIds?.has('artifact-auth-1')).toBe(false);
      expect(degraded.warnings).toContainEqual(expect.stringContaining('prompt_activation_authority_batch_unavailable'));
      expect(degraded.warnings).toContainEqual(expect.stringContaining('nextAction=check_approvals_table'));
    } finally {
      authorityBatchFailure.fail = false;
    }
  });

  it('treats missing approvals schema as an incompatible baseline and fails revalidation closed', async () => {
    const workspaceDir = tempWorkspace();
    await seedOwnerApprovedPrompt(workspaceDir);
    const expected = (await readPromptActivationCandidates({ workspaceDir, includeAuthority: true })).principles[0]!;
    const connection = new SqliteConnection(workspaceDir);
    connection.getDb().exec('DROP TABLE approvals');
    connection.close();

    const result = await readPromptActivationCandidates({ workspaceDir, includeAuthority: true });
    expect(result.principles).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes('activation_db_unreadable') && warning.includes('schema baseline is incompatible'))).toBe(true);
    expect(await revalidateAdaptivePrinciple(workspaceDir, expected, new AbortController().signal)).toBe('invalid');
  });
});
