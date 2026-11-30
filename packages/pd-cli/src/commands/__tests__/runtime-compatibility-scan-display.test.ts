/**
 * PRI-1326 — display contract for the evidence-semantics section of
 * `pd runtime compatibility-scan` (AC-10/AC-11).
 *
 * The activation gate enforces compatibility; this command is the operator's
 * read-only audit surface. The display must:
 *   - list findings with defect class + ACTIVE attribution,
 *   - never word an incomplete evidence scan as clean,
 *   - keep the retired-contract section wording unchanged.
 * (cli-6: degraded/refused output carries a reason + nextAction.)
 */
import { describe, it, expect } from 'vitest';
import { formatTextOutput } from '../runtime-compatibility-scan.js';
import type { ActivationCompatibilityScanResult, EvidenceCompatibilityReport } from '@principles/core/runtime';

function makeEvidenceReport(overrides: Partial<EvidenceCompatibilityReport> = {}): EvidenceCompatibilityReport {
  return {
    status: 'clean',
    scannedArtifacts: 0,
    findings: [],
    skipped: [],
    ...overrides,
  };
}

function makeResult(overrides: Partial<ActivationCompatibilityScanResult> = {}): ActivationCompatibilityScanResult {
  return {
    ok: true,
    workspaceDir: '/ws',
    status: 'clean',
    findings: [],
    scannedActivations: 0,
    skipped: [],
    evidenceCompatibility: makeEvidenceReport(),
    ...overrides,
  };
}

describe('runtime-compatibility-scan display — PRI-1326 evidence section', () => {
  it('lists evidence findings with defect class and ACTIVE attribution', () => {
    const text = formatTextOutput(makeResult({
      evidenceCompatibility: makeEvidenceReport({
        status: 'evidence_incompatible',
        scannedArtifacts: 2,
        findings: [{
          artifactId: 'art-1',
          ruleId: 'rule-1',
          activationId: 'act-1',
          defectClass: 'raw_normalized_path_comparison',
          channel: 'code_tool_hook',
        }],
        remediation: 'One or more rules contradict the PRI-1324 evidence semantics.',
        nextAction: 'Regenerate or migrate the listed rules through the activation gate, or deactivate them.',
      }),
    }));
    expect(text).toContain('evidence compatibility: evidence_incompatible (scannedArtifacts: 2)');
    expect(text).toContain('rule-1 (activation act-1, ACTIVE): raw_normalized_path_comparison');
    expect(text).toContain('One or more rules contradict the PRI-1324 evidence semantics.');
    expect(text).toContain('evidence nextAction: Regenerate or migrate');
  });

  it('never words an incomplete evidence scan as clean (AC-11)', () => {
    const text = formatTextOutput(makeResult({
      evidenceCompatibility: makeEvidenceReport({
        status: 'incomplete',
        skipped: [{ reason: 'artifact_invalid_content_json', count: 1, sampleArtifactIds: ['art-bad'] }],
        nextAction: 'Some validated rule artifacts could not be evidence-classified.',
      }),
    }));
    expect(text).toContain('evidence compatibility: incomplete');
    expect(text).toContain('Evidence classification is INCOMPLETE');
    expect(text).toContain('artifact_invalid_content_json=1 (sample: art-bad)');
    expect(text).not.toContain('comply with the PRI-1324 evidence semantics');
  });

  it('keeps the historical-artifact finding WITHOUT activation attribution (not worded as ACTIVE)', () => {
    const text = formatTextOutput(makeResult({
      evidenceCompatibility: makeEvidenceReport({
        status: 'evidence_incompatible',
        scannedArtifacts: 1,
        findings: [{
          artifactId: 'art-hist',
          defectClass: 'call_identity_unverified',
          channel: 'code_tool_hook',
        }],
      }),
    }));
    expect(text).toContain('art-hist: call_identity_unverified');
    expect(text).not.toContain(', ACTIVE)');
  });

  it('states clean evidence classification only when artifacts were actually scanned', () => {
    const text = formatTextOutput(makeResult({
      status: 'clean',
      evidenceCompatibility: makeEvidenceReport({ status: 'clean', scannedArtifacts: 3 }),
    }));
    expect(text).toContain('All validated rule artifacts comply with the PRI-1324 evidence semantics.');
  });

  it('stays silent about evidence compliance when the whole scan failed (no false clean claim)', () => {
    const text = formatTextOutput(makeResult({
      ok: false,
      status: 'scan_failed',
      evidenceCompatibility: makeEvidenceReport({
        status: 'incomplete',
        reason: 'evidence classification not performed: state.db scan failed: boom',
        nextAction: 'Resolve the workspace database access issue, then retry the compatibility scan.',
      }),
    }));
    expect(text).toContain('evidence compatibility: incomplete');
    expect(text).not.toContain('comply with the PRI-1324 evidence semantics');
    expect(text).toContain('evidence classification not performed');
  });
});
