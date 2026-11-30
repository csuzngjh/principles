/**
 * PRI-1326 end-to-end acceptance (Phase 3 / Phase 4): the real production
 * chain over a real SQLite workspace —
 *
 *   validated artifact
 *     → RuleHostWriter.canActivate (evidence-semantics gate, REAL sandbox deps)
 *     → ActivationCompatibilityReadModel (real pi_artifacts ⋈ activations)
 *     → operator-facing classification.
 *
 * Negative: an evidence-incompatible artifact is refused with a structured
 * reason and shows up as evidence_incompatible (active → attribution);
 * unreadable artifacts keep the section at 'incomplete' (never clean).
 * Positive: an evidence-aware v2 rule passes the REAL sandbox gate.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { SqliteConnection } from '../store/sqlite-connection.js';
import { ActivationCompatibilityReadModel } from '../activation-compatibility-read-model.js';
import { createRuleArtifact, seedArtifactToDb } from '../activation/__tests__/helpers.js';
import { RuleHostWriter } from '../activation/writers/rule-host-writer.js';
import { createProductionGateDeps } from '../activation/production-gate-deps.js';
import type { PIArtifactSnapshot } from '../activation/activation-types.js';

const RULE_PRINCIPLE_ID = 'b1100000-0000-4000-8000-000000000132';

interface TestWorkspace {
  workspaceDir: string;
  connection: SqliteConnection;
  cleanup: () => void;
}

function createWorkspace(): TestWorkspace {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pri1326-e2e-'));
  fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
  const connection = new SqliteConnection({ workspaceDir: tmpDir });
  connection.getDb();
  return {
    workspaceDir: tmpDir,
    connection,
    cleanup: () => {
      connection.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const RAW_PATH_CODE = `function evaluate(input) {
  if (input.action.normalizedPath === '/repo/secrets.env') {
    return { decision: 'block', matched: true, reason: 'raw path match' };
  }
  return { decision: 'allow', matched: false, reason: 'no match' };
}`;

/**
 * Evidence-aware v2 rule whose golden trace is consistent with the REAL
 * sandbox replay: negative case = proven distinct failed write at the
 * structured target → block; positive case = unrelated target → allow.
 */
const EVIDENCE_AWARE_CODE = `function evaluate(input) {
  var currentEvidence = input.action.targetEvidence || 'unproven';
  if (currentEvidence !== 'structured_path') {
    return { decision: 'allow', matched: false, reason: 'target_attribution_unproven' };
  }
  var calls = input.context && input.context.history ? input.context.history.calls : [];
  for (var i = 0; i < calls.length; i++) {
    var call = calls[i];
    var sameTarget = call.targetEvidence === 'structured_path' && call.normalizedPath === input.action.normalizedPath;
    if (!sameTarget) continue;
    if (call.canonicalKind === 'write' && call.outcome === 'failure') {
      if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') {
        return { decision: 'allow', matched: false, reason: 'call_identity_unproven' };
      }
      return { decision: 'block', matched: true, reason: 'proven failed write to target' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'no proven fact' };
}`;

function evidenceAwareGoldenTrace() {
  const baseFacts = { priorReadOfTarget: 'unknown', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null };
  return {
    traceId: 'gt-pri1326-e2e',
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    cases: [
      {
        caseId: 'negative-proven-failed-write',
        kind: 'negative',
        toolName: 'edit_file',
        params: { path: '/repo/src/payments.ts' },
        expectedDecision: 'block',
        ruleContext: {
          version: 2,
          history: {
            status: 'available', truncated: false,
            calls: [{
              sequenceId: 1, toolName: 'edit_file', canonicalKind: 'write',
              normalizedPath: '/repo/src/payments.ts', paramsSummary: {},
              outcome: 'failure', targetEvidence: 'structured_path', callIdentityRelation: 'distinct_from_current',
            }],
          },
          facts: { ...baseFacts, readCount: 0, writeCount: 1, uniqueWritePathCount: 1 },
        },
      },
      {
        caseId: 'positive-unrelated-target',
        kind: 'positive',
        toolName: 'edit_file',
        params: { path: '/repo/src/README.md' },
        expectedDecision: 'allow',
        ruleContext: {
          version: 2,
          history: { status: 'available', truncated: false, calls: [] },
          facts: baseFacts,
        },
      },
    ],
  };
}

function makeRawPathArtifact(): PIArtifactSnapshot {
  return createRuleArtifact({
    artifactId: 'e2e-raw-path-art',
    sourceTaskId: 'task-e2e-raw',
    sourceRuleId: 'rule-e2e-raw',
    sourcePrincipleId: RULE_PRINCIPLE_ID,
    contentJson: JSON.stringify({
      ruleId: 'rule-e2e-raw',
      implementationCode: RAW_PATH_CODE,
      goldenTrace: {
        traceId: 'gt-pri1326-raw',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        cases: [
          {
            caseId: 'negative-raw-secrets',
            kind: 'negative',
            toolName: 'edit_file',
            params: { path: '/repo/secrets.env' },
            expectedDecision: 'block',
          },
          {
            caseId: 'positive-raw-other',
            kind: 'positive',
            toolName: 'edit_file',
            params: { path: '/repo/src/README.md' },
            expectedDecision: 'allow',
          },
        ],
      },
      ruleHostGateDecision: 'accepted_shadow',
      affectedTools: ['edit_file'],
    }),
  });
}

function makeEvidenceAwareV2Artifact(): PIArtifactSnapshot {
  return createRuleArtifact({
    artifactId: 'e2e-evidence-art',
    sourceTaskId: 'task-e2e-evidence',
    sourceRuleId: 'rule-e2e-evidence',
    sourcePrincipleId: RULE_PRINCIPLE_ID,
    contentJson: JSON.stringify({
      ruleId: 'rule-e2e-evidence',
      implementationCode: EVIDENCE_AWARE_CODE,
      goldenTrace: evidenceAwareGoldenTrace(),
      ruleHostGateDecision: 'accepted_shadow',
      affectedTools: ['edit_file'],
      requiresContextVersion: 2,
      evidenceRefs: ['pain:e2e', 'tool_call:e2e'],
    }),
  });
}

describe('PRI-1326 evidence-compatibility end-to-end (real stores, real gate)', () => {
  it('refuses the incompatible artifact and classifies it in the read model (AC-05 + AC-06)', async () => {
    const ws = createWorkspace();
    try {
      const rawArtifact = makeRawPathArtifact();
      seedArtifactToDb(ws, rawArtifact);
      const db = ws.connection.getDb();
      db.prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
        VALUES ('act-e2e-raw', 'idem-e2e-raw', 'e2e-raw-path-art', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://raw', ?, NULL, NULL)
      `).run(new Date().toISOString());

      const writer = new RuleHostWriter({ gateDeps: createProductionGateDeps() });
      const gate = await writer.canActivate(rawArtifact);
      expect(gate.ok).toBe(false);
      expect(gate.reason).toContain('evidence_semantics_incompatible:raw_normalized_path_comparison');
      expect(gate.riskLevel).toBe('high');

      const scan = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(scan.status).toBe('clean');
      expect(scan.evidenceCompatibility.status).toBe('evidence_incompatible');
      expect(scan.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(scan.evidenceCompatibility.findings[0]).toMatchObject({
        artifactId: 'e2e-raw-path-art',
        activationId: 'act-e2e-raw',
        defectClass: 'raw_normalized_path_comparison',
      });
    } finally {
      ws.cleanup();
    }
  });

  it('admits the evidence-aware v2 rule through the REAL sandbox gate (AC-13 positive path)', async () => {
    const ws = createWorkspace();
    try {
      const artifact = makeEvidenceAwareV2Artifact();
      const writer = new RuleHostWriter({
        gateDeps: createProductionGateDeps(),
        featureFlagProbe: (flagId) => flagId === 'rulecode_context_v2',
      });
      const gate = await writer.canActivate(artifact);
      expect(gate.ok).toBe(true);
      // edit_file carries the destructive 'edit' prefix → critical (existing
      // risk taxonomy, unchanged by PRI-1326).
      expect(gate.riskLevel).toBe('critical');
    } finally {
      ws.cleanup();
    }
  });

  it('keeps the evidence section at incomplete (never clean) when an artifact is unreadable (AC-11)', async () => {
    const ws = createWorkspace();
    try {
      seedArtifactToDb(ws, makeEvidenceAwareV2Artifact());
      const broken = createRuleArtifact({
        artifactId: 'e2e-broken-art',
        sourceTaskId: 'task-e2e-broken',
        sourceRuleId: 'rule-e2e-broken',
        sourcePrincipleId: RULE_PRINCIPLE_ID,
        contentJson: '{not json',
      });
      seedArtifactToDb(ws, broken);
      const scan = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(scan.evidenceCompatibility.status).toBe('incomplete');
      expect(scan.evidenceCompatibility.findings).toEqual([]);
      expect(scan.evidenceCompatibility.skipped).toEqual([
        { reason: 'artifact_invalid_content_json', count: 1, sampleArtifactIds: ['e2e-broken-art'] },
      ]);
    } finally {
      ws.cleanup();
    }
  });

  it('findings dominate skips in the evidence section (evidence_incompatible despite skips)', async () => {
    const ws = createWorkspace();
    try {
      seedArtifactToDb(ws, makeRawPathArtifact());
      const broken = createRuleArtifact({
        artifactId: 'e2e-broken-art-2',
        sourceTaskId: 'task-e2e-broken-2',
        sourceRuleId: 'rule-e2e-broken-2',
        sourcePrincipleId: RULE_PRINCIPLE_ID,
        contentJson: '{not json',
      });
      seedArtifactToDb(ws, broken);
      const scan = new ActivationCompatibilityReadModel({ workspaceDir: ws.workspaceDir }).scan();
      expect(scan.evidenceCompatibility.status).toBe('evidence_incompatible');
      expect(scan.evidenceCompatibility.scannedArtifacts).toBe(1);
      expect(scan.evidenceCompatibility.skipped).toHaveLength(1);
    } finally {
      ws.cleanup();
    }
  });
});
