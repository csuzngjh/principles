/**
 * ActivationsConsoleModel Tests — PRI-CR6
 *
 * Tests for the activations data model:
 * - Returns graceful degraded response when state.db missing
 * - Returns graceful degraded response when activation table missing
 * - Maps activation records to principleId via artifact lookup
 * - Handles deactivateActivation operation
 * - Returns proper error for already inactive activation
 *
 * ERR entries:
 * - ERR-002: Graceful degradation includes reason (note field)
 * - ERR-001/005: No `as` bypasses on untrusted data
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { updateFeatureFlag } from '../../src/server/config/pd-config-store.js';
import { SqliteConnection, collectOpenClawPromotionChecks } from '@principles/core/runtime';
import { saveHostToolDeclaration, OPENCLAW_HOST_LIVENESS_CONTRACT } from '@principles/host-runtime';
import type { GovernanceAuditWriter } from 'principles-disciple/governance-audit';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

// ── Test Setup ───────────────────────────────────────────────────────────────

let tempDir: string;
let workspaceDir: string;
let model: ActivationsConsoleModel;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-activations-model-test-'));
  workspaceDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  model = new ActivationsConsoleModel(workspaceDir);
});

afterEach(() => {
  model.dispose();
  // On Windows, SQLite file handles may not release immediately after close().
  // Retry the cleanup with a short delay to avoid EPERM errors.
  let attempts = 0;
  const maxAttempts = 5;
  while (attempts < maxAttempts) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      break;
    } catch (err) {
      attempts++;
      if (attempts >= maxAttempts) {
        // Log but don't fail the test — temp dirs are cleaned by OS eventually
        console.warn(`Failed to clean up temp dir after ${maxAttempts} attempts:`, err instanceof Error ? err.message : String(err));
        break;
      }
      // Small delay to let OS release file handles
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
});

// ── Missing Database Handling ────────────────────────────────────────────────

describe('ActivationsConsoleModel — missing database handling', () => {
  it('returns degraded response with note when state.db does not exist', async () => {
    const result = await model.getActivations();

    expect(result.activations).toEqual([]);
    expect(result.status).toBe('degraded');
    expect(result.reason).toBeDefined();
    expect(result.reason).toContain('state.db not found');
  });

  it('returns degraded fail-closed response when schema drift removes the activation table', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    db.exec('DROP TABLE IF EXISTS activations');
    conn.close();

    const result = await model.getActivations();

    expect(result.activations).toEqual([]);
    expect(result.status).toBe('degraded');
    expect(result.reason).toContain('state.db schema baseline is incompatible');
    expect(result.reasonCode).toBe('activation_read_failed');
  });
});

// ── Data Computation ─────────────────────────────────────────────────────────

describe('ActivationsConsoleModel — data computation', () => {
  it('returns empty activations when tables exist but no records', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    conn.getDb();
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toEqual([]);
    expect(result.reason).toBeUndefined();
  });

  it('maps activation records to principleId via artifact lookup', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    
    const now = new Date().toISOString();
    
    // Insert activations
    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES 
        ('act-001', 'idem-001', 'artifact-001', 'prompt', 'inject', 'THINKING_OS.md', '${now}', NULL),
        ('act-002', 'idem-002', 'artifact-002', 'code_tool_hook', 'inject', 'rule-host.ts', '${now}', '${now}')
    `);
    
    // Insert pi_artifacts for principleId mapping
    db.exec(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at)
      VALUES 
        ('artifact-001', 'test', 'task-001', 'principle-001', '{}', '${now}', '${now}'),
        ('artifact-002', 'test', 'task-002', 'principle-002', '{}', '${now}', '${now}')
    `);
    
    conn.close();

    const result = await model.getActivations();
    
    expect(result.activations).toHaveLength(2);
    
    // Active activation
    const active = result.activations.find(a => a.activationId === 'act-001');
    expect(active).toBeDefined();
    expect(active?.status).toBe('active');
    expect(active?.principleId).toBe('principle-001');
    expect(active?.channel).toBe('prompt');
    expect(active?.action).toBe('inject');
    
    // Inactive activation (deactivatedAt set → status 'deactivated' under PRI-491)
    const inactive = result.activations.find(a => a.activationId === 'act-002');
    expect(inactive).toBeDefined();
    expect(inactive?.status).toBe('deactivated');
    expect(inactive?.principleId).toBe('principle-002');
  });

  it('handles unlinked artifacts (missing principleId)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();

    const now = new Date().toISOString();

    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-unlinked', 'idem-unlinked', 'artifact-unlinked', 'prompt', 'inject', 'test.md', '${now}', NULL)
    `);

    // No artifact record
    conn.close();

    const result = await model.getActivations();

    expect(result.activations).toHaveLength(1);
    expect(result.activations[0].principleId).toBe('unlinked');
  });

  // Bug-O L2: when sourcePrincipleId column is null/empty but contentJson carries
  // a resolvable principleId, extractPrincipleId must fall back to contentJson.
  // Without this fix, dreamer artifacts whose sourcePrincipleId was stripped
  // (non-core-principle case) would show 'unlinked' even when the principle
  // link is recoverable from contentJson.
  it('extracts principleId from contentJson when sourcePrincipleId column is null (Bug-O L2)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();

    const now = new Date().toISOString();
    const contentJson = JSON.stringify({ principleId: 'P_fallback_001', text: 'Test principle' });

    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-fallback', 'idem-fallback', 'artifact-fallback', 'prompt', 'inject', 'test.md', '${now}', NULL)
    `);

    // source_principle_id is NULL, but content_json carries principleId
    db.exec(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at)
      VALUES ('artifact-fallback', 'principle', 'task-fallback', NULL, '${contentJson}', '${now}', '${now}')
    `);

    conn.close();

    const result = await model.getActivations();

    expect(result.activations).toHaveLength(1);
    expect(result.activations[0].principleId).toBe('P_fallback_001');
  });

  it('handles null activatedAt correctly', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    
    // Note: activated_at is NOT NULL in the schema, so this test verifies
    // that the model handles the case where activatedAt is properly set
    const now = new Date().toISOString();
    
    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-with-date', 'idem-with-date', 'artifact-001', 'prompt', 'inject', 'test.md', '${now}', NULL)
    `);
    
    db.exec(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at)
      VALUES ('artifact-001', 'test', 'task-001', 'principle-001', '{}', '${now}', '${now}')
    `);
    
    conn.close();

    const result = await model.getActivations();
    
    expect(result.activations).toHaveLength(1);
    expect(result.activations[0].activatedAt).toBe(now);
  });
});

// ── Deactivate Operation ─────────────────────────────────────────────────────

describe('ActivationsConsoleModel — deactivateActivation', () => {
  it('returns error when state.db does not exist', async () => {
    const result = await model.deactivateActivation('act-001');
    
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('state.db not found');
    expect(result.nextAction).toBeDefined();
  });

  it('returns error when activation not found or already inactive', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    
    const now = new Date().toISOString();
    
    // Insert an already inactive activation
    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-inactive', 'idem-inactive', 'artifact-001', 'prompt', 'inject', 'test.md', '${now}', '${now}')
    `);
    
    conn.close();

    // Try to deactivate already inactive
    const result = await model.deactivateActivation('act-inactive');
    
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not found or already inactive');
    expect(result.nextAction).toContain('Refresh');
  });

  it('successfully deactivates an active activation', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    
    const now = new Date().toISOString();
    
    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-active', 'idem-active', 'artifact-001', 'prompt', 'inject', 'test.md', '${now}', NULL)
    `);
    
    conn.close();

    const result = await model.deactivateActivation('act-active');
    
    expect(result.ok).toBe(true);
    
    // Verify the activation is now inactive
    const verifyResult = await model.getActivations();
    const deactivated = verifyResult.activations.find(a => a.activationId === 'act-active');
    expect(deactivated?.status).toBe('deactivated');
    expect(deactivated?.activatedAt).not.toBeNull();
  });

  it('keeps the activation active when canonical audit persistence fails', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const now = new Date().toISOString();
    conn.getDb().prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-audit-fail', 'idem-audit-fail', 'artifact-001', 'prompt', 'inject', 'test.md', ?, NULL)
    `).run(now);
    conn.close();
    const failingWriter: GovernanceAuditWriter = () => { throw new Error('disk full'); };
    const isolatedModel = new ActivationsConsoleModel(workspaceDir, failingWriter);

    const result = await isolatedModel.deactivateActivation('act-audit-fail');

    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('disk full') });
    const verify = new SqliteConnection({ workspaceDir, readonly: true });
    const row = verify.getDb().prepare('SELECT deactivated_at FROM activations WHERE activation_id = ?').get('act-audit-fail') as { deactivated_at: string | null };
    expect(row.deactivated_at).toBeNull();
    verify.close();
    isolatedModel.dispose();
  });

  it('returns error for non-existent activation ID', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    conn.getDb();
    conn.close();

    const result = await model.deactivateActivation('nonexistent-activation');
    
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not found or already inactive');
  });
});

describe('ActivationsConsoleModel — governance action event coverage', () => {
  it('audits an Owner promotion through the production commit callback', async () => {
    const events: Parameters<GovernanceAuditWriter>[1][] = [];
    const isolatedModel = new ActivationsConsoleModel(workspaceDir, (_stateDir, data) => { events.push(data); });
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-08-24T08:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-promote', 'diagnosis', 'pending', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-promote', 'rule', 'task-promote', 'rule-promote', '[]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({ implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") { return { decision: "allow", matched: false, reason: "target attribution unproven" }; } const risky = input.action.toolName === "edit_file" && input.action.normalizedPath === "/etc/passwd"; return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-promote', 'idem-promote', 'artifact-promote', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-promote', ?, NULL)`).run(now);
    db.prepare("INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-promote', 'eligible', 1, ?)").run(now);
    conn.close();

    const review = await isolatedModel.getOwnerReview('act-promote', true);
    vi.spyOn(isolatedModel, 'getOwnerReview').mockResolvedValue({
      ...review,
      readiness: { ...review.readiness, status: 'ready', failedChecks: [] },
    });
    const result = await isolatedModel.promoteRuleCode('act-promote', {
      artifactId: review.artifact.artifactId,
      artifactDigest: review.artifact.digest,
      controlVersion: review.controlState?.version ?? 1,
      confirmed: true,
    }, {
      actor: {
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'credential-1' },
      },
      idempotencyKey: 'decision-promote',
      reasonCode: 'owner_accepts_limited_evidence',
      note: 'Reviewed limited evidence.',
    });

    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ ok: true, decision: 'promoted', activationId: 'act-promote' });
    expect(events).toEqual([{
      action: 'promote', activationId: 'act-promote', actor: 'owner',
      reasonCode: 'owner_accepts_limited_evidence', outcome: 'authorized',
    }]);
    isolatedModel.dispose();
  });

  it('audits an Owner emergency deactivation before changing the activation', async () => {
    const events: Parameters<GovernanceAuditWriter>[1][] = [];
    const isolatedModel = new ActivationsConsoleModel(workspaceDir, (_stateDir, data) => { events.push(data); });
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-08-24T08:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-emergency', 'diagnosis', 'pending', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-emergency', 'rule', 'task-emergency', 'rule-emergency', '[]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({ implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") { return { decision: "allow", matched: false, reason: "target attribution unproven" }; } const risky = input.action.toolName === "edit_file" && input.action.normalizedPath === "/etc/passwd"; return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-emergency', 'idem-emergency', 'artifact-emergency', 'code_tool_hook', 'code_tool_hook_live_activate', 'impl://rule-emergency', ?, NULL)`).run(now);
    db.prepare("INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-emergency', 'eligible', 1, ?)").run(now);
    conn.close();

    const result = await isolatedModel.deactivateRuleCode('act-emergency', 'emergency_deactivate', {
      actor: {
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'credential-1' },
      },
      idempotencyKey: 'decision-emergency',
      reasonCode: 'incident_containment',
    });

    expect(result.activationId).toBe('act-emergency');
    expect(events).toEqual([{
      action: 'deactivate', activationId: 'act-emergency', actor: 'owner',
      reasonCode: 'incident_containment', outcome: 'authorized',
    }]);
    isolatedModel.dispose();
  });

  it('audits global pause with owner and reasonCode before mutating control state', async () => {
    const events: Parameters<GovernanceAuditWriter>[1][] = [];
    const auditWriter: GovernanceAuditWriter = (_stateDir, data) => { events.push(data); };
    const isolatedModel = new ActivationsConsoleModel(workspaceDir, auditWriter);

    const result = await isolatedModel.pauseAllRuleCode({
      actor: {
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'credential-1' },
      },
      idempotencyKey: 'pause-566',
      reasonCode: 'incident_containment',
    });

    expect(result.status).toBe('paused');
    expect(events).toEqual([{
      action: 'global_pause',
      subject: 'all_live_rulecode',
      actor: 'owner',
      reasonCode: 'incident_containment',
      outcome: 'authorized',
    }]);
    isolatedModel.dispose();
  });
});

describe('ActivationsConsoleModel — Owner review', () => {
  it('returns artifact-bound readiness and represents missing shadow telemetry as unavailable', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-08-21T06:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-review', 'diagnosis', 'pending', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-review', 'rule', 'task-review', 'rule-review', '["parent-1"]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({ implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") { return { decision: "allow", matched: false, reason: "target attribution unproven" }; } const risky = input.action.toolName === "edit_file" && input.action.normalizedPath === "/etc/passwd"; return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-review', 'idem-review', 'artifact-review', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-review', ?, NULL)`).run(now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-review', 'eligible', 1, ?)`).run(now);
    conn.close();

    const review = await model.getOwnerReview('act-review');

    expect(review.activation.activationId).toBe('act-review');
    expect(review.artifact.artifactId).toBe('artifact-review');
    expect(review.artifact.digest).toMatch(/^sha256:/);
    expect(review.readiness.evidenceSnapshot.shadowSummary).toEqual({ observed: null, matched: null, wouldBlock: null, wouldAllow: null, requireApproval: null, autoCorrect: null, errors: null, neutralControl: null, firstObservedAt: null, lastObservedAt: null, unavailableReason: 'rulecode_event_log_source_missing' });
    expect(review.readiness.status).not.toBe('ready');
  });

  it('reports policy shadow evidence as explicitly unavailable with a reason instead of zero counts', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-08-21T06:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-policy-review', 'artificer', 'succeeded', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-policy-review', 'rule', 'task-policy-review', 'rule-policy-console', '["parent-1"]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify(validPolicyArtifact()), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-policy-review', 'idem-policy-review', 'artifact-policy-review', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-console', ?, NULL)`).run(now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-policy-review', 'eligible', 1, ?)`).run(now);
    conn.close();

    const review = await model.getOwnerReview('act-policy-review');
    expect(review.readiness.evidenceSnapshot.shadowSummary).toMatchObject({
      observed: null,
      matched: null,
      wouldBlock: null,
      unavailableReason: 'policy_shadow_evidence_shape_unavailable',
    });
    expect(review.readiness.evidenceSnapshot.shadowSummary.observed).not.toBe(0);
  });

  it('SPEC-HOST-PROMOTION B: a Codex-declared workspace resolves its OWN evidence-backed contract — never the OpenClaw claim; wrong-host contracts still fail runtime_compatibility', async () => {
    // Before PRI-813 this fixture reported runtime_compatibility /
    // runtime_shadow_evidence as PASSED (the OpenClaw contract was passed
    // unconditionally). SPEC-RULECODE-HOST-PROMOTION-001 B then gave Codex
    // its OWN contract, so the truth this test locks in moves: the Codex
    // workspace now reports codex-v2@1 (NOT openclaw-legacy@1), and the
    // shape validator bound to the resolver's version rejects a wrong-host
    // contract (the false-claim guard the original Test F existed for).
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-09-16T06:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-codex-813', 'diagnosis', 'pending', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-codex-813', 'rule', 'task-codex-813', 'rule-codex-813', '["parent-1"]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({ implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") { return { decision: "allow", matched: false, reason: "target attribution unproven" }; } const risky = input.action.toolName === "edit_file" && input.action.normalizedPath === "/etc/passwd"; return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-codex-813', 'idem-codex-813', 'artifact-codex-813', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-codex-813', ?, NULL)`).run(now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-codex-813', 'eligible', 1, ?)`).run(now);
    conn.close();
    expect(saveHostToolDeclaration(workspaceDir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Bash', canonicalKind: 'execute' }],
      declaredAt: now,
    }).ok).toBe(true);

    const review = await model.getOwnerReview('act-codex-813');

    expect(review.readiness.status).not.toBe('ready');
    // The Codex contract is real now: the capability surface reports the
    // Codex runtime version and shadow support from Codex's own contract,
    // never from the OpenClaw legacy claim.
    expect(review.runtimeCapability).toEqual({ hostRuntimeVersion: 'codex-v2@1', shadowEvidence: true });
    const byId = new Map(review.readiness.evidenceSnapshot.safetyGateResults.map(check => [check.checkId, check.status]));
    expect(byId.get('runtime_compatibility')).toBe('passed');
    // The false-claim guard survives as a version-binding check: presenting
    // the OpenClaw legacy contract for this Codex workspace must fail
    // runtime_compatibility (wrong-host capability authority).
    const wrongHostChecks = await collectOpenClawPromotionChecks(
      { artifactId: 'artifact-codex-813', artifactKind: 'rule', sourceTaskId: 'task-codex-813', sourcePrincipleId: null, sourceRuleId: 'rule-codex-813', lineageArtifactIds: ['parent-1'], validationStatus: 'validated', contentJson: JSON.stringify({ implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") { return { decision: "allow", matched: false, reason: "target attribution unproven" }; } const risky = input.action.toolName === "edit_file" && input.action.normalizedPath === "/etc/passwd"; return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }', affectedTools: ['write'] }), createdAt: now, updatedAt: now },
      {
        ownerIdentityConfigured: true,
        safetyControlsEnabled: true,
        hostContract: OPENCLAW_HOST_LIVENESS_CONTRACT,
        expectedHostContractVersion: 'codex-v2@1',
        existingLiveArtifacts: [],
        validateProductionArtifact: async () => ({ ok: true }),
      },
    );
    expect(wrongHostChecks.find(check => check.checkId === 'runtime_compatibility')?.status).toBe('failed');
  });

  it('PRI-813 (Test G positive): an OpenClaw-declared workspace keeps the truthful OpenClaw capability — host checks stay passed', async () => {
    // Same fixture shape as the Codex negative above, but the workspace's
    // real declaration names OpenClaw: the resolver must resolve the OpenClaw
    // contract and the host checks must stay PASSED (no over-correction).
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-09-16T07:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-openclaw-813', 'diagnosis', 'pending', ?, ?)").run(now, now);
    // SPEC R1: emergency_controls now requires the recovery probes to replay
    // under composition — the fixture artifact carries a real golden trace and
    // a bounded affectedTools scope like production artifacts.
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-openclaw-813', 'rule', 'task-openclaw-813', 'rule-openclaw-813', '["parent-1"]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({
        // Real OpenClaw vocabulary: `exec` is the hook-face shell tool
        // (PRI-741); the rule, trace, and scope all use dispatched names so
        // the adapter-layer dispatchability check passes and the recovery
        // probes can actually replay (SPEC R1).
        implementationCode: 'function evaluate(input) { const risky = input.action.toolName === "exec" && String(input.action.paramsSummary.command ?? "").includes("/etc/passwd"); return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }',
        goldenTrace: {
          traceId: 'trace-openclaw-813', sourcePainId: 'pain-openclaw-813',
          cases: [
            { caseId: 'negative', kind: 'negative', toolName: 'exec', params: { command: 'echo x > /etc/passwd' }, expectedDecision: 'block' },
            { caseId: 'positive', kind: 'positive', toolName: 'exec', params: { command: 'echo ok' }, expectedDecision: 'allow' },
          ],
          createdAt: now, version: 1,
        },
        affectedTools: ['exec'], ruleHostGateDecision: 'accepted_shadow',
      }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-openclaw-813', 'idem-openclaw-813', 'artifact-openclaw-813', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-openclaw-813', ?, NULL)`).run(now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-openclaw-813', 'eligible', 1, ?)`).run(now);
    conn.close();
    expect(saveHostToolDeclaration(workspaceDir, {
      version: 1,
      hostKind: 'openclaw',
      mappings: [{ rawToolName: 'exec', canonicalKind: 'execute' }],
      declaredAt: now,
    }).ok).toBe(true);

    // Task 9.1: the pd mode recovery surfaces are evidenced by real refusals after the trajectory
    // lookup, so the governance workspace needs the trajectory.db every host creates with its first tool call.
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
    const trajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
    trajectory.exec('CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    trajectory.exec('CREATE TABLE IF NOT EXISTS tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, host_kind TEXT)');
    trajectory.close();
    // SPEC R4/P1: the owner_review_access capability is evidenced by the
    // REAL authenticated Console route serving this evaluation — the test
    // passes the same route signal the GET/promote routes pass in production.
    const review = await model.getOwnerReview('act-openclaw-813', false, { routeContext: { servedThroughAuthenticatedConsoleRoute: true } });

    const hostChecks = review.readiness.evidenceSnapshot.safetyGateResults
      .filter(check => ['runtime_compatibility', 'runtime_shadow_evidence', 'emergency_controls'].includes(check.checkId));
    expect(hostChecks).toHaveLength(3);
    expect(hostChecks.every(check => check.status === 'passed')).toBe(true);
    expect(review.runtimeCapability).toEqual({ hostRuntimeVersion: 'openclaw-legacy@1', shadowEvidence: true });
  });

  it('SPEC R4/P1: WITHOUT the route-served signal, owner_review_access is not evidenced and emergency_controls fails (direct model calls never self-certify the HTTP entry)', async () => {
    // Same workspace shape as Test G but WITHOUT the route signal: the
    // owner-review entry must stay unverified — a direct model call cannot
    // self-certify the browser→HTTP path.
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const now = '2026-09-16T07:30:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-noroute', 'diagnosis', 'pending', ?, ?)").run(now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('artifact-noroute', 'rule', 'task-noroute', 'rule-noroute', '["parent-1"]', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({
        implementationCode: 'function evaluate(input) { const risky = input.action.toolName === "exec" && String(input.action.paramsSummary.command ?? "").includes("/etc/passwd"); return { decision: risky ? "block" : "allow", matched: risky, reason: risky ? "risk path" : "neutral" }; }',
        goldenTrace: {
          traceId: 'trace-noroute', sourcePainId: 'pain-noroute',
          cases: [
            { caseId: 'negative', kind: 'negative', toolName: 'exec', params: { command: 'echo x > /etc/passwd' }, expectedDecision: 'block' },
            { caseId: 'positive', kind: 'positive', toolName: 'exec', params: { command: 'echo ok' }, expectedDecision: 'allow' },
          ],
          createdAt: now, version: 1,
        },
        affectedTools: ['exec'], ruleHostGateDecision: 'accepted_shadow',
      }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES ('act-noroute', 'idem-noroute', 'artifact-noroute', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-noroute', ?, NULL)`).run(now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-noroute', 'eligible', 1, ?)`).run(now);
    conn.close();
    expect(saveHostToolDeclaration(workspaceDir, {
      version: 1,
      hostKind: 'openclaw',
      mappings: [{ rawToolName: 'exec', canonicalKind: 'execute' }],
      declaredAt: now,
    }).ok).toBe(true);

    const review = await model.getOwnerReview('act-noroute');

    const emergency = review.readiness.evidenceSnapshot.safetyGateResults.find(check => check.checkId === 'emergency_controls');
    expect(emergency?.status).toBe('failed');
    expect(['recovery_capability_evidence_incomplete', 'recovery_reachability_unverified']).toContain(emergency?.reasonCode);
    // The overall readiness must never be promotable without the evidence.
    expect(review.readiness.status).not.toBe('ready');
  });
});

// ── PRI-491: Owner Observability (mode / status / contextVersion / evidenceRefs) ──

/**
 * PRI-491 — the Console must surface the same owner-observable fields as the
 * CLI: mode (shadow/live), status (active/deactivated/suspended_by_flag),
 * contextVersion (v1/v2), evidenceRefs, evidenceSummary, nextAction, and
 * promotedAt / deactivatedAt timestamps.
 *
 * Without these tests:
 * - flag-off v2 activations would silently show as "active" (false signal
 *   that the rule will block).
 * - shadow activations would not show the promote command, leaving the
 *   owner unable to act.
 * - evidenceRefs (PRI-490) would be invisible at the Console layer.
 *
 * ERR entries:
 * - ERR-002: degradation (suspended_by_flag) carries a reason via nextAction.
 * - ERR-088: tests assert unique status fields, not only absence of blocking.
 */
describe('ActivationsConsoleModel — PRI-491 owner observability', () => {
  /**
   * Write a valid base config (without a features: section, mimicking a fresh
   * install) and toggle rulecode_context_v2 via the public updateFeatureFlag
   * API. Hand-writing a partial config.yaml without
   * version/runtimeProfiles/internalAgents/ui would fail validatePdConfig,
   * causing loadPdConfig to fall back to defaults.
   */
  function enableV2FlagViaConfig(enabled: boolean): void {
    const pdDir = path.join(workspaceDir, '.pd');
    fs.mkdirSync(pdDir, { recursive: true });
    const yamlLines = [
      'version: 1',
      'runtimeProfiles:',
      '  openclaw.default:',
      '    type: openclaw',
      '    source: default',
      'internalAgents:',
      '  defaultRuntime: openclaw.default',
      '  agents:',
      '    diagnostician:',
      '      enabled: true',
      '    dreamer:',
      '      enabled: true',
      '    scribe:',
      '      enabled: true',
      'ui:',
      '  diagnostics:',
      '    mode: simple',
    ];
    fs.writeFileSync(path.join(pdDir, 'config.yaml'), yamlLines.join('\n') + '\n', 'utf8');
    const flagResult = updateFeatureFlag(workspaceDir, 'rulecode_context_v2', enabled);
    expect(flagResult.ok).toBe(true);
  }

  function seedV2Artifact(db: ReturnType<SqliteConnection['getDb']>, artifactId: string, evidenceRefs: string[]) {
    const now = new Date().toISOString();
    const contentJson = JSON.stringify({
      requiresContextVersion: 2,
      evidenceRefs,
      implementationCode: 'return { decision: "allow" };',
    });
    db.exec(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at)
      VALUES ('${artifactId}', 'rule', 'task-v2', 'principle-v2', '${contentJson}', '${now}', '${now}')
    `);
  }

  function seedV1Artifact(db: ReturnType<SqliteConnection['getDb']>, artifactId: string) {
    const now = new Date().toISOString();
    const contentJson = JSON.stringify({ implementationCode: 'return { decision: "allow" };' });
    db.exec(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at)
      VALUES ('${artifactId}', 'rule', 'task-v1', 'principle-v1', '${contentJson}', '${now}', '${now}')
    `);
  }

  function insertActivation(
    db: ReturnType<SqliteConnection['getDb']>,
    fields: {
      activationId: string;
      artifactId: string;
      action: string;
      channel?: string;
      activatedAt?: string | null;
      deactivatedAt?: string | null;
      promotedAt?: string | null;
    },
  ) {
    const now = fields.activatedAt ?? new Date().toISOString();
    const channel = fields.channel ?? 'code_tool_hook';
    // Treat null AND undefined as SQL NULL — otherwise `'${undefined}'` becomes
    // the literal string "undefined" in the column, which is truthy and breaks
    // status derivation (the record would look deactivated).
    const deactivatedSql = fields.deactivatedAt == null ? 'NULL' : `'${fields.deactivatedAt}'`;
    const promotedSql = fields.promotedAt == null ? 'NULL' : `'${fields.promotedAt}'`;
    db.exec(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at, promoted_at)
      VALUES (
        '${fields.activationId}',
        'idem-${fields.activationId}',
        '${fields.artifactId}',
        '${channel}',
        '${fields.action}',
        'edit_tool',
        '${now}',
        ${deactivatedSql},
        ${promotedSql}
      )
    `);
  }

  it('shadow v2 activation with flag off shows status=suspended_by_flag and nextAction to enable flag or deactivate', async () => {
    // PRI-780: rulecode_context_v2 defaults ON — "flag off" means the explicit
    // config kill switch, not a missing config entry (rc-9: reason surfaced
    // via nextAction).
    enableV2FlagViaConfig(false);
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV2Artifact(db, 'art-v2-shadow', ['ex-1', 'ex-2']);
    insertActivation(db, {
      activationId: 'act-v2-shadow',
      artifactId: 'art-v2-shadow',
      action: 'code_tool_hook_shadow_activate',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    expect(rec.status).toBe('suspended_by_flag');
    expect(rec.mode).toBe('shadow');
    expect(rec.contextVersion).toBe('v2');
    expect(rec.evidenceRefs).toEqual(['ex-1', 'ex-2']);
    expect(rec.evidenceSummary).toContain('2 evidence ref(s)');
    expect(rec.nextAction).toContain('Enable rulecode_context_v2 flag');
    expect(rec.nextAction).toContain('pd activation deactivate --activation-id act-v2-shadow');
    expect(rec.nextAction).not.toContain('--confirm');
    expect(rec.deactivatedAt).toBeNull();
  });

  it('live v2 activation with flag off still shows suspended_by_flag (not silently active)', async () => {
    enableV2FlagViaConfig(false);
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV2Artifact(db, 'art-v2-live', ['ex-1']);
    insertActivation(db, {
      activationId: 'act-v2-live',
      artifactId: 'art-v2-live',
      action: 'code_tool_hook_live_activate',
      promotedAt: '2026-06-15T10:00:00.000Z',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    // Even though the action is "live", the v2 flag is off, so the rule is
    // suspended. ERR-088: assert the unique status field, not only absence
    // of "active".
    expect(rec.status).toBe('suspended_by_flag');
    expect(rec.mode).toBe('live');
    expect(rec.contextVersion).toBe('v2');
    expect(rec.promotedAt).toBe('2026-06-15T10:00:00.000Z');
    expect(rec.nextAction).toContain('Enable rulecode_context_v2 flag');
  });

  it('PRI-780 B3: unreadable config fail-closes the display — v2 activation shows suspended_by_flag, never active', async () => {
    // The registry default is ON, but a malformed config means the gate cannot
    // know the flag state and fails closed (context undefined → v2 skipped).
    // Status derivation must mirror that: no config-defaulted "active".
    const pdDir = path.join(workspaceDir, '.pd');
    fs.mkdirSync(pdDir, { recursive: true });
    fs.writeFileSync(path.join(pdDir, 'config.yaml'), 'features: [bad', 'utf8');

    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV2Artifact(db, 'art-v2-broken-cfg', ['ex-1']);
    insertActivation(db, {
      activationId: 'act-v2-broken-cfg',
      artifactId: 'art-v2-broken-cfg',
      action: 'code_tool_hook_live_activate',
      promotedAt: '2026-09-13T10:00:00.000Z',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);
    const rec = result.activations[0]!;
    expect(rec.status).toBe('suspended_by_flag');
    expect(rec.nextAction).toContain('Enable rulecode_context_v2 flag');
  });

  it('shadow v1 activation (no requiresContextVersion) shows status=active and promote nextAction', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV1Artifact(db, 'art-v1-shadow');
    insertActivation(db, {
      activationId: 'act-v1-shadow',
      artifactId: 'art-v1-shadow',
      action: 'code_tool_hook_shadow_activate',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    expect(rec.status).toBe('active');
    expect(rec.mode).toBe('shadow');
    expect(rec.contextVersion).toBe('v1');
    expect(rec.evidenceRefs).toBeUndefined();
    expect(rec.nextAction).toBe(
      'Keep shadow; promotion requires an authenticated Owner decision, immutable evidence bindings, and a passing Promotion Readiness result.',
    );
  });

  it('live v1 activation shows status=active and deactivate nextAction', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV1Artifact(db, 'art-v1-live');
    insertActivation(db, {
      activationId: 'act-v1-live',
      artifactId: 'art-v1-live',
      action: 'code_tool_hook_live_activate',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    expect(rec.status).toBe('active');
    expect(rec.mode).toBe('live');
    expect(rec.nextAction).toBe('pd activation deactivate --activation-id act-v1-live');
  });

  it('deactivated activation shows status=deactivated regardless of contextVersion or flag (precedence)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV2Artifact(db, 'art-v2-dead', ['ex-1']);
    insertActivation(db, {
      activationId: 'act-v2-dead',
      artifactId: 'art-v2-dead',
      action: 'code_tool_hook_live_activate',
      deactivatedAt: '2026-06-20T12:00:00.000Z',
      promotedAt: '2026-06-15T10:00:00.000Z',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    // deactivated > suspended_by_flag > active (matches CLI).
    expect(rec.status).toBe('deactivated');
    expect(rec.deactivatedAt).toBe('2026-06-20T12:00:00.000Z');
    expect(rec.promotedAt).toBe('2026-06-15T10:00:00.000Z');
    // No nextAction for a deactivated record — nothing more to do.
    expect(rec.nextAction).toBeUndefined();
  });

  it('v2 activation with rulecode_context_v2 flag ON shows status=active (not suspended)', async () => {
    // PRI-780: the flag defaults ON, but this test pins it explicitly so the
    // assertion stays meaningful regardless of the registry default.
    enableV2FlagViaConfig(true);

    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV2Artifact(db, 'art-v2-flag-on', ['ex-1']);
    insertActivation(db, {
      activationId: 'act-v2-flag-on',
      artifactId: 'art-v2-flag-on',
      action: 'code_tool_hook_shadow_activate',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    // Flag is on, so v2 shadow activation is active and shows promote nextAction.
    expect(rec.status).toBe('active');
    expect(rec.mode).toBe('shadow');
    expect(rec.contextVersion).toBe('v2');
    expect(rec.nextAction).toBe(
      'Keep shadow; promotion requires an authenticated Owner decision, immutable evidence bindings, and a passing Promotion Readiness result.',
    );
  });

  it('evidenceSummary truncates long evidence refs list', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    const refs = ['e1', 'e2', 'e3', 'e4', 'e5'];
    seedV2Artifact(db, 'art-v2-many-refs', refs);
    insertActivation(db, {
      activationId: 'act-v2-many-refs',
      artifactId: 'art-v2-many-refs',
      action: 'code_tool_hook_shadow_activate',
    });
    conn.close();

    const result = await model.getActivations();
    const rec = result.activations[0]!;
    expect(rec.evidenceRefs).toEqual(refs);
    // Summary shows first 3 refs + "..." indicator.
    expect(rec.evidenceSummary).toContain('5 evidence ref(s)');
    expect(rec.evidenceSummary).toContain('e1, e2, e3');
    expect(rec.evidenceSummary).toContain('...');
  });

  it('orphaned activation (artifact not in pi_artifacts) shows warning + note (rc-9)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    insertActivation(db, {
      activationId: 'act-orphan',
      artifactId: 'art-missing',
      action: 'code_tool_hook_shadow_activate',
    });
    conn.close();

    const result = await model.getActivations();
    expect(result.activations).toHaveLength(1);

    const rec = result.activations[0]!;
    expect(rec.warning).toContain('artifact_id "art-missing" does not exist');
    expect(rec.warning).toContain('orphaned');
    // rc-9: the response reason must also surface the dangling reference.
    expect(result.reason).toContain('1 activation(s) reference non-existent artifact_id');
    expect(result.reason).toContain('art-missing');
  });

  it('unrecognized action yields undefined mode and undefined nextAction (no false mode label)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV1Artifact(db, 'art-unknown-action');
    insertActivation(db, {
      activationId: 'act-unknown-action',
      artifactId: 'art-unknown-action',
      action: 'some_future_action',
    });
    conn.close();

    const result = await model.getActivations();
    const rec = result.activations[0]!;
    expect(rec.mode).toBeUndefined();
    expect(rec.status).toBe('active');
    // No actionable nextAction for an unrecognized action — the owner must
    // manually inspect. (The CLI emits the same undefined-nextAction signal.)
    expect(rec.nextAction).toBeUndefined();
  });

  it('v1 activation with no evidenceRefs shows undefined evidenceSummary (no empty placeholder)', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    const db = conn.getDb();
    seedV1Artifact(db, 'art-v1-no-evidence');
    insertActivation(db, {
      activationId: 'act-v1-no-evidence',
      artifactId: 'art-v1-no-evidence',
      action: 'code_tool_hook_live_activate',
    });
    conn.close();

    const result = await model.getActivations();
    const rec = result.activations[0]!;
    expect(rec.evidenceRefs).toBeUndefined();
    expect(rec.evidenceSummary).toBeUndefined();
  });
});

// ── Disposal ─────────────────────────────────────────────────────────────────

describe('ActivationsConsoleModel — disposal', () => {
  it('dispose() closes connections without error', async () => {
    const conn = new SqliteConnection({ workspaceDir, readonly: false });
    conn.getDb();
    conn.close();

    await model.getActivations();
    model.dispose();
    
    // Second dispose should not throw
    model.dispose();
  });
});
