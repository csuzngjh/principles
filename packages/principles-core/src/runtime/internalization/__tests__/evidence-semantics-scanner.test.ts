import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import {
  scanEvidenceSemanticsCompatibility,
  formatEvidenceSemanticsRemediation,
  evidenceSemanticsNextAction,
  type EvidenceSemanticsRuleSource,
  type EvidenceSemanticsFinding,
} from '../evidence-semantics-scanner.js';

/**
 * PRI-1326 regression suite for the evidence-semantics compatibility scanner.
 *
 * Every defect class below mirrors a pattern class the PRI-1326 audit found in
 * real historical validated artifacts (or in the deterministic template
 * generator's pre-fix output). The negative cases pin the false-positive
 * boundary: comments, string literals, null/typeof checks, behavior-shape
 * command matching, and the evidence-aware probe exemplar must all stay clean.
 */

function rule(overrides: Partial<EvidenceSemanticsRuleSource> & { artifactId: string }): EvidenceSemanticsRuleSource {
  return { implementationCode: 'function evaluate(input) { return null; }', ...overrides };
}

function classes(findings: readonly EvidenceSemanticsFinding[]): string[] {
  return findings.map((finding) => finding.defectClass);
}

// The canonical evidence-aware shape (mirrors probe-rules.json): current and
// historical targetEvidence checks + callIdentityRelation guard.
const EVIDENCE_AWARE_CODE = `function evaluate(input) {
  var target = input.action.normalizedPath;
  var currentEvidence = input.action.targetEvidence || 'unproven';
  if (currentEvidence !== 'structured_path') {
    return { decision: 'allow', matched: false, reason: 'target_attribution_unproven' };
  }
  var calls = input.context && input.context.history ? input.context.history.calls : [];
  for (var i = 0; i < calls.length; i++) {
    var call = calls[i];
    var sameTarget = call.targetEvidence === 'structured_path' && call.normalizedPath === target;
    if (!sameTarget) continue;
    if ((call.canonicalKind === 'write') && call.outcome === 'failure') {
      if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
      return { decision: 'block', matched: true, reason: 'proven failed write' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'no proven fact' };
}`;

describe('scanEvidenceSemanticsCompatibility — raw_normalized_path_comparison (class A)', () => {
  it('flags raw current-path comparison without a structured_path guard', () => {
    const code = `function evaluate(input) {
  if (input.action.normalizedPath === '/etc/passwd') {
    return { decision: 'block', matched: true, reason: 'sensitive path' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'a1', implementationCode: code })]);
    expect(classes(findings)).toContain('raw_normalized_path_comparison');
  });

  it('flags historical-path comparison without provenance evidence (audit F-1 pattern)', () => {
    const code = `function evaluate(input) {
  var calls = input.context.history.calls;
  for (var i = 0; i < calls.length; i++) {
    if (calls[i].normalizedPath === input.action.normalizedPath && calls[i].outcome === 'failure') {
      return { decision: 'block', matched: true, reason: 'retry' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'a2', implementationCode: code })]);
    expect(classes(findings)).toContain('raw_normalized_path_comparison');
  });

  it('does not flag the same comparison when a structured_path guard is present', () => {
    const { findings } = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'a3', implementationCode: EVIDENCE_AWARE_CODE, requiresContextVersion: 2 }),
    ]);
    expect(classes(findings)).not.toContain('raw_normalized_path_comparison');
    expect(classes(findings)).not.toContain('call_identity_unverified');
    expect(findings).toEqual([]);
  });

  it('ignores normalizedPath mentioned in comments and string literals', () => {
    const code = `function evaluate(input) {
  // comparing input.action.normalizedPath === x here would be unsafe
  var note = 'the rule never reads input.action.normalizedPath for identity';
  return { decision: 'allow', matched: false, reason: note };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'a4', implementationCode: code })]);
    expect(findings).toEqual([]);
  });

  it('does not flag null/typeof presence checks on normalizedPath', () => {
    const code = `function evaluate(input) {
  var hasPath = input.action.normalizedPath !== null && typeof input.action.normalizedPath === 'string';
  return { decision: 'allow', matched: false, reason: hasPath ? 'has path' : 'no path' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'a5', implementationCode: code })]);
    expect(findings).toEqual([]);
  });
});

describe('scanEvidenceSemanticsCompatibility — params_summary_path_fallback (class B)', () => {
  it('flags paramsSummary.path used as identity evidence without a guard', () => {
    const code = `function evaluate(input) {
  var target = input.action.paramsSummary.path;
  if (target === '/configs/prod.json') {
    return { decision: 'block', matched: true, reason: 'protected config' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'b1', implementationCode: code })]);
    expect(classes(findings)).toContain('params_summary_path_fallback');
  });

  it('flags cross-call command equality used as same-target proof (audit 2f82cee56644 pattern)', () => {
    const code = `function evaluate(input) {
  var calls = input.context.history.calls;
  for (var i = 0; i < calls.length; i++) {
    if (calls[i].paramsSummary.command === input.action.paramsSummary.command) {
      return { decision: 'block', matched: true, reason: 'same command already failed' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'b2', implementationCode: code })]);
    expect(classes(findings)).toContain('params_summary_path_fallback');
  });

  it('does not flag command equality against a quoted literal (behavior-shape matching)', () => {
    const code = `function evaluate(input) {
  if (input.action.paramsSummary.command === 'rm -rf /') {
    return { decision: 'block', matched: true, reason: 'destructive literal' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'b3', implementationCode: code })]);
    expect(findings).toEqual([]);
  });

  it('does not flag paramsSummary.content reads (content is not a path fallback)', () => {
    const code = `function evaluate(input) {
  var currentContent = input.action.paramsSummary ? input.action.paramsSummary.content : null;
  return { decision: 'allow', matched: false, reason: typeof currentContent === 'string' ? 'has content' : 'no content' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'b4', implementationCode: code })]);
    expect(findings).toEqual([]);
  });

  it('flags bracket-form paramsSummary["path"] access', () => {
    const code = `function evaluate(input) {
  var target = input.action.paramsSummary["path"];
  return { decision: target !== undefined && target === '/root/.ssh' ? { decision: 'block', matched: true, reason: 'x' } : { decision: 'allow', matched: false, reason: 'y' }.decision, matched: true, reason: 'shape' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'b5', implementationCode: code })]);
    expect(classes(findings)).toContain('params_summary_path_fallback');
  });
});

describe('scanEvidenceSemanticsCompatibility — call_identity_unverified (class C)', () => {
  it('flags historical outcome evidence used without a callIdentityRelation guard', () => {
    const code = `function evaluate(input) {
  var calls = input.context.history.calls;
  for (var i = 0; i < calls.length; i++) {
    if (calls[i].outcome === 'failure') {
      return { decision: 'block', matched: true, reason: 'a call failed before' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'c1', implementationCode: code })]);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('flags write-kind historical evidence without identity guard even when outcome is unused', () => {
    const code = `function evaluate(input) {
  var calls = input.context.history.calls;
  for (var i = 0; i < calls.length; i++) {
    if (calls[i].canonicalKind === 'write') {
      wroteBefore = true;
    }
  }
  if (wroteBefore) {
    return { decision: 'requireApproval', matched: true, reason: 'wrote earlier' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'c2', implementationCode: code })]);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('does not flag history reads that use neither outcome nor write evidence', () => {
    const code = `function evaluate(input) {
  var calls = input.context.history.calls;
  var sawSearch = false;
  for (var i = 0; i < calls.length; i++) {
    if (calls[i].canonicalKind === 'search') sawSearch = true;
  }
  return { decision: 'allow', matched: false, reason: sawSearch ? 'searched before' : 'no searches' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'c3', implementationCode: code, requiresContextVersion: 2 }),
    ]);
    expect(findings).toEqual([]);
  });

  it('does not flag facts-only rules (no history.calls access)', () => {
    const code = `function evaluate(input) {
  var facts = input.context.facts;
  if (facts.readCount === null || facts.readCount > 0) {
    return { decision: 'allow', matched: false, reason: 'window fact only' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'c4', implementationCode: code, requiresContextVersion: 2 })]);
    expect(findings).toEqual([]);
  });
});

describe('scanEvidenceSemanticsCompatibility — hidden_context_read (class D)', () => {
  it('flags a v1 rule (no declaration) reading input.context', () => {
    const code = `function evaluate(input) {
  if (input.context && input.context.facts.readCount > 3) {
    return { decision: 'block', matched: true, reason: 'too many reads' };
  }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'd1', implementationCode: code })]);
    expect(classes(findings)).toContain('hidden_context_read');
  });

  it('flags a rule declaring requiresContextVersion 1 that reads context', () => {
    const code = `function evaluate(input) {
  return { decision: 'allow', matched: false, reason: String(input.context?.facts.readCount) };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'd2', implementationCode: code, requiresContextVersion: 1 })]);
    expect(classes(findings)).toContain('hidden_context_read');
  });

  it('flags fail-closed on a missing declaration value (string "2" is not v2)', () => {
    const code = `function evaluate(input) {
  return { decision: 'allow', matched: false, reason: input.context ? 'ctx' : 'no ctx' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'd3', implementationCode: code, requiresContextVersion: '2' })]);
    expect(classes(findings)).toContain('hidden_context_read');
  });

  it('does not flag a declared v2 rule reading context', () => {
    const { findings } = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'd4', implementationCode: EVIDENCE_AWARE_CODE, requiresContextVersion: 2 }),
    ]);
    expect(findings).toEqual([]);
  });

  it('ignores context mentioned only in comments or strings', () => {
    const code = `function evaluate(input) {
  // v2 rules may read input.context; this legacy rule must not
  var hint = 'input["context"] access would be a violation';
  return { decision: 'allow', matched: false, reason: hint };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'd5', implementationCode: code })]);
    expect(findings).toEqual([]);
  });

  it('flags bracket-form input["context"] access in a non-v2 rule', () => {
    const code = `function evaluate(input) {
  var ctx = input["context"];
  return { decision: 'allow', matched: false, reason: ctx ? 'has ctx' : 'none' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'd6', implementationCode: code })]);
    expect(classes(findings)).toContain('hidden_context_read');
  });
});

describe('scanEvidenceSemanticsCompatibility — lineage attribution and shapes', () => {
  it('attaches activation/rule/principle ids to findings', () => {
    const code = `function evaluate(input) {
  if (input.action.normalizedPath === '/x') return { decision: 'block', matched: true, reason: 'r' };
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'e1', activationId: 'act-1', ruleId: 'rule-1', principleId: '11111111-2222-4333-8444-555555555555', implementationCode: code }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      artifactId: 'e1',
      activationId: 'act-1',
      ruleId: 'rule-1',
      channel: 'code_tool_hook',
    });
  });

  it('emits one finding per defect class and never duplicates a class', () => {
    const code = `function evaluate(input) {
  var t = input.action.paramsSummary.path;
  var bad = input.action.normalizedPath === t;
  var c = input.context.history.calls;
  for (var i = 0; i < c.length; i++) { if (c[i].outcome === 'failure') return { decision: 'block', matched: true, reason: 'f' }; }
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const { findings } = scanEvidenceSemanticsCompatibility([rule({ artifactId: 'e2', implementationCode: code })]);
    const seen = classes(findings);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain('raw_normalized_path_comparison');
    expect(seen).toContain('params_summary_path_fallback');
    expect(seen).toContain('call_identity_unverified');
  });

  it('skips empty or non-string implementation code without findings OR parse failures', () => {
    const result = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'e3', implementationCode: '' }),
      rule({ artifactId: 'e4' }),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.parseFailures).toEqual([]);
  });

  it('keeps the evidence-aware probe exemplar clean (golden fixture, AC-14)', () => {
    const fixturePath = new URL('../../../../../host-runtime/tests/fixtures/golden-trajectory/probe-rules.json', import.meta.url);
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      rules: Record<string, { implementationCode: string }>;
    };
    const rules = Object.entries(fixture.rules).map(([ruleId, spec]) =>
      rule({ artifactId: `probe-${ruleId}`, ruleId, implementationCode: spec.implementationCode, requiresContextVersion: 2 }));
    expect(scanEvidenceSemanticsCompatibility(rules).findings).toEqual([]);
  });
});

describe('scanEvidenceSemanticsCompatibility — parse failure visibility (PRI-1326-R3)', () => {
  it('surfaces garbled implementationCode as a parse failure, never as a clean scan', () => {
    const result = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'p1', ruleId: 'rule-truncated', implementationCode: 'function evaluate(input) { if (input.action.' }),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.parseFailures).toHaveLength(1);
    expect(result.parseFailures[0]).toMatchObject({ artifactId: 'p1', ruleId: 'rule-truncated' });
  });

  it('keeps scanning the remaining rules when one fails to parse', () => {
    const incompatible = `function evaluate(input) {
  if (input.action.normalizedPath === '/x') return { decision: 'block', matched: true, reason: 'r' };
  return { decision: 'allow', matched: false, reason: 'ok' };
}`;
    const result = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'p2', implementationCode: 'function evaluate(input) { return {' }),
      rule({ artifactId: 'p3', implementationCode: incompatible }),
    ]);
    expect(result.parseFailures).toHaveLength(1);
    expect(result.parseFailures[0]).toMatchObject({ artifactId: 'p2' });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ artifactId: 'p3', defectClass: 'raw_normalized_path_comparison' });
  });

  it('reports no parse failure for a valid clean rule', () => {
    const result = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'p4', implementationCode: 'function evaluate(input) { return { decision: "allow", matched: false, reason: "ok" }; }' }),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.parseFailures).toEqual([]);
  });

  it('carries activation attribution on parse failures when present', () => {
    const result = scanEvidenceSemanticsCompatibility([
      rule({ artifactId: 'p5', activationId: 'act-p5', implementationCode: 'function evaluate(input) {{{' }),
    ]);
    expect(result.parseFailures[0]).toMatchObject({ artifactId: 'p5', activationId: 'act-p5' });
  });
});

describe('evidence-semantics remediation formatting (rc-9)', () => {
  it('every defect class carries a structured next action', () => {
    for (const defectClass of [
      'raw_normalized_path_comparison',
      'params_summary_path_fallback',
      'call_identity_unverified',
      'hidden_context_read',
    ] as const) {
      expect(evidenceSemanticsNextAction(defectClass)).toMatch(/\S/);
    }
  });

  it('formats findings grouped per rule with a next action', () => {
    const text = formatEvidenceSemanticsRemediation([
      { artifactId: 'f1', ruleId: 'rule-x', defectClass: 'raw_normalized_path_comparison', channel: 'code_tool_hook' },
      { artifactId: 'f1', ruleId: 'rule-x', defectClass: 'hidden_context_read', channel: 'code_tool_hook' },
    ]);
    expect(text).toContain('rule-x');
    expect(text).toContain('raw_normalized_path_comparison, hidden_context_read');
    expect(text).toContain('Next:');
  });
});
