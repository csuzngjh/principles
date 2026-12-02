import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const CLI = path.resolve(REPO_ROOT, 'scripts/dev/pd-lab/verify-r4-t7b-dataset-expansion-plan.mjs');
const PLAN = path.resolve(REPO_ROOT, 'docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.json');
const CONTROLLED_INPUTS = [
  'D:/PD-Controlled/PRI-1328/probe-final/admission-report.json',
  'D:/PD-Controlled/PRI-1328/authorizations.json',
  'D:/PD-Controlled/PRI-1328/d6-decision.json',
];
const CONTROLLED_AVAILABLE = CONTROLLED_INPUTS.every((file) => existsSync(file));
const CONTROLLED_CHECK_STATUS = CONTROLLED_AVAILABLE ? 'PASS' : 'SKIP';

type VerificationResult = {
  ok: boolean;
  checks: Array<{ id: string; status: string; error?: string; nextAction?: string }>;
};

function runVerifier(planPath = PLAN, extraArgs: string[] = ['--allow-incomplete-controlled-evidence']): { status: number | null; result: VerificationResult } {
  const run = spawnSync(process.execPath, [CLI, '--json', '--plan', planPath, ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  expect(run.error).toBeUndefined();
  return { status: run.status, result: JSON.parse(run.stdout) as VerificationResult };
}

function writeMutatedPlan(mutate: (plan: any) => void): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'r4-t7b-plan-verify-'));
  const plan = JSON.parse(readFileSync(PLAN, 'utf8'));
  mutate(plan);
  const file = path.join(dir, 'plan.json');
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

describe('pd R4/T7b dataset expansion plan verifier', () => {
  it('passes the committed plan against the authoritative lineage audit inputs', () => {
    const { status, result } = runVerifier();
    expect(status).toBe(0);
    expect(result.ok).toBe(true);
    for (const required of [
      'lineage_input_sha256',
      'pain_inventory_input_sha256',
      'historical_row_count',
      'all_rows_traceable_to_lineage_audit',
      'inventory_derived_row_fields_match',
      'classification_counts_65_30_8_3',
      'source_group_count',
      'remediation_queue_count',
      'queue_priority_counts_flags_and_actions_match_groups',
      'novel_group_independence_accounting',
      'frozen_and_enrichment_group_accounting',
      'strict_complete_events_zero',
      'r4_t7b_authorization_never_granted',
      'historical_audit_authorization_scope',
      'controlled_probe_contents_match_plan',
      'row_evidence_gap_taxonomy_derived',
      'gap_count_ledgers_match_rows',
      'sentinel_rows_have_no_actionable_supplementability',
      'group_queue_historical_coverage_not_groupwide_authorization',
      'host_crosscheck_requires_incremental_d6',
      'rq028_rq029_host_crosscheck_incremental_d6_pinned',
      'non_sentinel_remediation_requires_incremental_d6',
      'historical_evidence_basis_matches_audit',
      'markdown_contains_core_facts',
      'partial_evidence_group_semantics',
      'missing_evidence_group_semantics',
      'identifier_minimization',
    ]) {
      const controlledDependent = new Set(['historical_audit_authorization_scope', 'controlled_probe_contents_match_plan', 'row_evidence_gap_taxonomy_derived']);
      expect(result.checks.find((check) => check.id === required)?.status, required).toBe(controlledDependent.has(required) ? CONTROLLED_CHECK_STATUS : 'PASS');
    }
  });

  it('fails closed by default when controlled evidence is unavailable', () => {
    const missing = path.join(tmpdir(), 'missing-controlled-pri1328.json');
    const run = spawnSync(process.execPath, [CLI, '--json', '--plan', PLAN, '--probe', missing, '--authorizations', missing, '--d6', missing], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const result = JSON.parse(run.stdout) as VerificationResult & { verificationCompleteness?: string };
    expect(run.status).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.verificationCompleteness).toBe('INCOMPLETE_CONTROLLED_INPUTS_UNAVAILABLE');
  });

  it('fails closed if a row is incorrectly marked as R4/T7b authorized', () => {
    const mutated = writeMutatedPlan((plan) => {
      plan.historicalCandidateClassification.candidateRows[0].r4T7bExpansionAuthorizationStatus = 'GRANTED';
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    const failedCheck = result.checks.find((check) => check.id === 'r4_t7b_authorization_never_granted');
    expect(failedCheck?.status).toBe('FAIL');
    expect(failedCheck?.nextAction).toContain('Do not use the expansion plan');
  });

  it('fails closed if host-native cross-check is allowed without incremental D6', () => {
    const mutated = writeMutatedPlan((plan) => {
      const item = plan.routeAHistoricalRepair.remediationQueue.find((entry: any) => entry.queueId === 'RQ-028');
      expect(item.requiresHostNativeCrossCheck).toBe(true);
      item.requiresIncrementalD6 = false;
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'host_crosscheck_requires_incremental_d6')?.status).toBe('FAIL');
  });

  it('fails closed against a coordinated attempt to hide RQ-028 host cross-check requirement', () => {
    const mutated = writeMutatedPlan((plan) => {
      const item = plan.routeAHistoricalRepair.remediationQueue.find((entry: any) => entry.queueId === 'RQ-028');
      const group = plan.historicalCandidateClassification.sourceGroups.find((entry: any) => entry.sourceGroupId === item.sourceGroupId);
      item.requiresHostNativeCrossCheck = false;
      group.requiresHostNativeCrossCheck = false;
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'rq028_rq029_host_crosscheck_incremental_d6_pinned')?.status).toBe('FAIL');
  });

  it('fails closed if sentinel rows regain actionable supplementability', () => {
    const mutated = writeMutatedPlan((plan) => {
      const row = plan.historicalCandidateClassification.candidateRows.find((entry: any) => entry.painEventId === 1);
      row.potentiallySupplementableGaps.push('SOURCE_GAP_MAY_BE_CROSS_CHECKED_IN_HOST_NATIVE_RECORDS');
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'sentinel_rows_have_no_actionable_supplementability')?.status).toBe('FAIL');
  });

  it('fails closed if strict evidence is inflated without changing the summary flag', () => {
    const mutated = writeMutatedPlan((plan) => {
      const row = plan.historicalCandidateClassification.candidateRows.find((entry: any) => entry.painEventId === 102);
      row.strictEvidence.strictCompleteEvent = true;
      row.strictEvidence.digestValidatedEnvironmentEvidence = true;
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'all_rows_traceable_to_lineage_audit')?.status).toBe('FAIL');
  });

  it('fails closed if a frozen sample id is remapped to the wrong pain row', () => {
    const mutated = writeMutatedPlan((plan) => {
      const row = plan.historicalCandidateClassification.candidateRows.find((entry: any) => entry.painEventId === 1);
      expect(row.frozenSampleId).toBe('S01');
      row.frozenSampleId = 'S02';
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'all_rows_traceable_to_lineage_audit')?.status).toBe('FAIL');
  });

  it.skipIf(!CONTROLLED_AVAILABLE)('fails closed if a copied probe outcome is inflated', () => {
    const mutated = writeMutatedPlan((plan) => {
      const row = plan.historicalCandidateClassification.candidateRows.find((entry: any) => entry.frozenSampleId === 'S07');
      expect(row.probe.pathReadiness.EXPECTATION_LABELING).toBe('READY');
      row.probe.pathReadiness.BEHAVIOR_BRANCH = 'READY';
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'controlled_probe_contents_match_plan')?.status).toBe('FAIL');
  });

  it('fails closed if group coverage is rewritten as group-wide authorization', () => {
    const mutated = writeMutatedPlan((plan) => {
      plan.historicalCandidateClassification.sourceGroups[0].historicalAuditAuthorizationStatus = 'GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY';
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'group_queue_historical_coverage_not_groupwide_authorization')?.status).toBe('FAIL');
  });

  it('fails closed if raw session identifiers are reintroduced into the public plan', () => {
    const mutated = writeMutatedPlan((plan) => {
      plan.historicalCandidateClassification.candidateRows[0].sessionId = 'raw-session-id';
    });
    const { status, result } = runVerifier(mutated);
    expect(status).toBe(1);
    expect(result.checks.find((check) => check.id === 'identifier_minimization')?.status).toBe('FAIL');
  });
});
