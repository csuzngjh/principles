import { describe, it, expect } from 'vitest';
import {
  evidenceSemanticsNextAction,
  formatEvidenceSemanticsRemediation,
  scanEvidenceSemanticsCompatibility,
  type EvidenceSemanticsFinding,
  type EvidenceSemanticsRuleSource,
} from '../evidence-semantics-scanner.js';

function scan(code: string, requiresContextVersion: unknown = 2): EvidenceSemanticsFinding[] {
  const rule: EvidenceSemanticsRuleSource = { artifactId: 'ast-test', implementationCode: code, requiresContextVersion };
  return scanEvidenceSemanticsCompatibility([rule]).findings;
}

function classes(findings: readonly EvidenceSemanticsFinding[]): string[] {
  return findings.map((finding) => finding.defectClass);
}

const ALLOW = `{ decision: 'allow', matched: false, reason: 'allow' }`;
const BLOCK = `{ decision: 'block', matched: true, reason: 'block' }`;

describe('evidence semantics AST scanner — structured_path guard semantics', () => {
  it('rejects a raw normalizedPath comparison with no structured_path protection', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.normalizedPath === '/etc/passwd') return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(classes(findings)).toEqual(['raw_normalized_path_comparison']);
  });

  it('rejects when structured_path appears only in an empty or dead branch', () => {
    for (const code of [
      `function evaluate(input) {
        if (input.action.targetEvidence === 'structured_path') { }
        if (input.action.normalizedPath === '/etc/passwd') return ${BLOCK};
        return ${ALLOW};
      }`,
      `function evaluate(input) {
        if (false) {
          if (input.action.targetEvidence !== 'structured_path') return ${ALLOW};
        }
        if (input.action.normalizedPath === '/etc/passwd') return ${BLOCK};
        return ${ALLOW};
      }`,
    ]) {
      expect(classes(scan(code))).toContain('raw_normalized_path_comparison');
    }
  });

  it('rejects when the guard text appears only in comments, strings, or template text', () => {
    const findings = scan(`function evaluate(input) {
      // input.action.targetEvidence === 'structured_path'
      var note = "input.action.targetEvidence === 'structured_path'";
      var templateNote = \`input.action.targetEvidence === "structured_path"\`;
      if (input.action.normalizedPath === '/etc/passwd') return ${BLOCK};
      return { decision: 'allow', matched: false, reason: note + templateNote };
    }`);
    expect(classes(findings)).toEqual(['raw_normalized_path_comparison']);
  });

  it('accepts the canonical current-evidence early return before equality and startsWith matching', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.targetEvidence !== 'structured_path') return ${ALLOW};
      if (input.action.normalizedPath === '/etc/passwd') return ${BLOCK};
      if (input.action.normalizedPath.startsWith('/etc/')) return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts guard conjunctions, aliases, optional chaining, and String/nullish wrappers', () => {
    const findings = scan(`function evaluate(input) {
      var action = input.action;
      var p = String(action?.normalizedPath ?? '');
      if (action?.targetEvidence === 'structured_path' && p.startsWith('/etc/')) return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts the deterministic template-generator RegExp shape', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.toolName === 'edit_file' && input.action.targetEvidence === 'structured_path' && new RegExp('secrets/.*\\\\.env').test(input.action.normalizedPath || '')) {
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('does not treat normalizedPath read for reason text near a toolName comparison as a path comparison', () => {
    const findings = scan(`function evaluate(input) {
      var p = input.action.normalizedPath;
      if (input.action.toolName === 'write_file') {
        return { decision: 'allow', matched: false, reason: 'diagnostic path ' + p };
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('does not treat normalizedPath.length presence/size checks as target-identity comparisons', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.normalizedPath.length === 0) return ${ALLOW};
      if (input.action.normalizedPath.length > 10) return ${ALLOW};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('analyzes multiple comparisons rather than stopping at the first guarded one', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.targetEvidence === 'structured_path' && input.action.normalizedPath === '/first') return ${BLOCK};
      if (input.action.normalizedPath === '/second') return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(classes(findings)).toEqual(['raw_normalized_path_comparison']);
  });

  it('keeps provenance requirements attached to both sides of a current/historical sameTarget conjunction', () => {
    const findings = scan(`function evaluate(input) {
      if (input.action.targetEvidence !== 'structured_path') return ${ALLOW};
      var calls = input.context && input.context.history ? input.context.history.calls : [];
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        var sameTarget = call.targetEvidence === 'structured_path' && call.normalizedPath === input.action.normalizedPath;
        if (sameTarget) return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });
});

describe('evidence semantics AST scanner — call identity decision evidence', () => {
  it('rejects historical outcome use when callIdentityRelation is merely read', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        var relation = call.callIdentityRelation;
        if (call.outcome === 'failure') return { decision: 'block', matched: true, reason: 'failed ' + relation };
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('accepts a defaulted distinct_from_current early-exit guard before outcome evidence', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        if (call.outcome === 'failure') return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts outcome evidence in the same pure conjunction as a distinct-call guard', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if ((call.callIdentityRelation || 'unproven') === 'distinct_from_current' && call.outcome === 'failure') return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts direct indexed-call evidence when the same indexed row is identity-guarded', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        if ((calls[i].callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        if (calls[i].outcome === 'failure') return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts the canonical outcome gate followed by a same-call identity early exit', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.canonicalKind === 'write' && call.outcome === 'failure') {
          if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') {
            return ${ALLOW};
          }
          return ${BLOCK};
        }
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('rejects missing/unproven identity when outcome evidence is used before the guard', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome === 'failure') return ${BLOCK};
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('tracks outcome evidence through boolean aliases into an enforcement decision', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        var failed = call.outcome === 'failure';
        if (failed) return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('accepts outcome evidence through a boolean alias when identity dominates the comparison', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        var failed = call.outcome === 'failure';
        if (failed) return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('tracks write-kind evidence through a branch-assigned boolean into an enforcement decision', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        var wroteBefore = false;
        if (call.canonicalKind === 'write') wroteBefore = true;
        if (wroteBefore) return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('tracks outcome evidence controlling a while-loop enforcement branch', () => {
    const findings = scan(`function evaluate(input) {
      var call = input.context.history.calls[0];
      while (call.outcome === 'failure') {
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('treats switch/case as an implicit comparison for path and outcome evidence', () => {
    const pathFindings = scan(`function evaluate(input) {
      switch (input.action.normalizedPath) {
        case '/etc/passwd': return ${BLOCK};
        default: return ${ALLOW};
      }
    }`);
    expect(classes(pathFindings)).toContain('raw_normalized_path_comparison');

    const outcomeFindings = scan(`function evaluate(input) {
      var call = input.context.history.calls[0];
      switch (call.outcome) {
        case 'failure': return ${BLOCK};
        default: return ${ALLOW};
      }
    }`);
    expect(classes(outcomeFindings)).toContain('call_identity_unverified');
  });

  it('tracks outcome control through a decision-object member mutation', () => {
    const findings = scan(`function evaluate(input) {
      var call = input.context.history.calls[0];
      var result = { decision: 'allow', matched: false, reason: 'none' };
      if (call.outcome === 'failure') {
        result.decision = 'block';
        result.matched = true;
      }
      return result;
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('fails closed for unguarded outcome evidence returned from an expression-bodied callback', () => {
    const findings = scan(`function evaluate(input) {
      var failed = input.context.history.calls.some((call) => call.outcome === 'failure');
      if (failed) return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('does not treat diagnostic-only outcome interpolation as decision evidence', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        return { decision: 'allow', matched: false, reason: 'diagnostic outcome ' + call.outcome };
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });
});

describe('evidence semantics AST scanner — sequential guard ordering (PRI-1326-R3)', () => {
  // An early-exit identity guard dominates every LATER use on the continuing
  // path regardless of whether the outcome comparison was analyzed before it:
  // rows that fail the identity proof never reach the enforcement return.
  it('accepts outcome-first continue guard followed by identity continue guard before enforcement', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts the mirror ordering (identity continue guard first, outcome continue guard second)', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        if (call.outcome !== 'failure') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts a write-kind outcome-first ordering when identity dominates enforcement', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.canonicalKind !== 'write') continue;
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('still rejects when the identity proof covers a DIFFERENT row than the outcome subject', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        if ((calls[0].callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('still rejects the outcome-first ordering when identity is never proven', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('still rejects when the identity guard sits on a non-dominating branch only', () => {
    const findings = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        if (call.normalizedPath) {
          if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        }
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });
});

describe('evidence semantics AST scanner — destructured evaluate input (PRI-1326-R3)', () => {
  it('treats a destructured action parameter as the CURRENT action, not historical evidence', () => {
    const findings = scan(`function evaluate({ action }) {
      if (action.targetEvidence !== 'structured_path') return ${ALLOW};
      if (action.canonicalKind === 'write' && action.normalizedPath === '/etc/passwd') return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('roots destructured target evidence at input.action through aliases', () => {
    const findings = scan(`function evaluate({ action }) {
      var path = action.normalizedPath;
      if ((action.targetEvidence || 'unproven') !== 'structured_path') return ${ALLOW};
      if (path === '/etc/passwd') return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('still rejects destructured-input rules using history outcome evidence without identity proof', () => {
    const findings = scan(`function evaluate({ action, context }) {
      var calls = context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(findings)).toContain('call_identity_unverified');
  });

  it('accepts destructured-input rules using history outcome evidence with a dominating identity guard', () => {
    const findings = scan(`function evaluate({ action, context }) {
      var calls = context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        var call = calls[i];
        if (call.outcome !== 'failure') continue;
        if ((call.callIdentityRelation || 'unproven') !== 'distinct_from_current') continue;
        return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });
});

describe('evidence semantics AST scanner — context, comments, and paramsSummary boundaries', () => {
  it('detects an input.context read after a URL string without being confused by the string', () => {
    const findings = scan(`function evaluate(input) {
      var url = 'https://example.com/input.context/facts';
      var count = input.context.facts.readCount;
      return { decision: 'allow', matched: false, reason: url + count };
    }`, 1);
    expect(classes(findings)).toEqual(['hidden_context_read']);
  });

  it('does not treat an unrelated object context property as hidden input.context', () => {
    const findings = scan(`function evaluate(input) {
      var other = { context: { local: true } };
      return { decision: 'allow', matched: false, reason: other.context.local ? 'local' : 'none' };
    }`, 1);
    expect(findings).toEqual([]);
  });

  it('detects hidden context through input aliases and destructuring in non-v2 rules', () => {
    const findings = scan(`function evaluate(input) {
      var source = input;
      var { context: ctx } = source;
      return { decision: 'allow', matched: false, reason: ctx ? 'ctx' : 'none' };
    }`, 1);
    expect(classes(findings)).toEqual(['hidden_context_read']);
  });

  it('does not create hidden-context reads or evidence guards from escaped quotes, comments, or template text', () => {
    const escapedSingleQuote = `${String.fromCharCode(92)}'`;
    const findings = scan(`function evaluate(input) {
      var quote = 'it${escapedSingleQuote}s input.context and input.action.targetEvidence === ${escapedSingleQuote}structured_path${escapedSingleQuote}';
      var template = \`text ${'input.context targetEvidence structured_path'}\`;
      /* input.context history input.action.targetEvidence === 'structured_path' */
      if (input.action.normalizedPath === '/x') return { decision: 'block', matched: true, reason: quote + template };
      return ${ALLOW};
    }`, undefined);
    expect(classes(findings)).toEqual(['raw_normalized_path_comparison']);
  });

  it('flags paramsSummary path aliases used in target matching', () => {
    const findings = scan(`function evaluate(input) {
      var params = input.action.paramsSummary;
      var target = params.filePath;
      if (target === '/root/.ssh') return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(classes(findings)).toEqual(['params_summary_path_fallback']);
  });

  it('accepts literal command behavior-shape equality, including a literal resolved through an alias', () => {
    const findings = scan(`function evaluate(input) {
      var destructive = 'rm -rf /';
      if (input.action.paramsSummary.command === destructive) return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(findings).toEqual([]);
  });

  it('accepts current-command regex shape matching while still rejecting cross-row command equality', () => {
    const legal = scan(`function evaluate(input) {
      if (new RegExp('rm\\\\s+-rf').test(input.action.paramsSummary.command || '')) return ${BLOCK};
      return ${ALLOW};
    }`);
    expect(legal).toEqual([]);

    const crossRow = scan(`function evaluate(input) {
      var calls = input.context.history.calls;
      for (var i = 0; i < calls.length; i++) {
        if (calls[i].paramsSummary.command === input.action.paramsSummary.command) return ${BLOCK};
      }
      return ${ALLOW};
    }`);
    expect(classes(crossRow)).toContain('params_summary_path_fallback');
  });
});

describe('evidence semantics remediation formatting — class-specific next actions', () => {
  it('uses the hidden-context nextAction for hidden-context-only findings, not the raw-path action', () => {
    const text = formatEvidenceSemanticsRemediation([
      { artifactId: 'h1', ruleId: 'hidden-rule', defectClass: 'hidden_context_read', channel: 'code_tool_hook' },
    ]);
    expect(text).toContain(`hidden_context_read: ${evidenceSemanticsNextAction('hidden_context_read')}`);
    expect(text).not.toContain(evidenceSemanticsNextAction('raw_normalized_path_comparison'));
  });

  it('deduplicates defect classes across multi-class and multi-rule findings', () => {
    const text = formatEvidenceSemanticsRemediation([
      { artifactId: 'm1', ruleId: 'one', defectClass: 'raw_normalized_path_comparison', channel: 'code_tool_hook' },
      { artifactId: 'm1', ruleId: 'one', defectClass: 'hidden_context_read', channel: 'code_tool_hook' },
      { artifactId: 'm2', ruleId: 'two', defectClass: 'raw_normalized_path_comparison', channel: 'code_tool_hook' },
    ]);
    const rawAction = evidenceSemanticsNextAction('raw_normalized_path_comparison');
    const hiddenAction = evidenceSemanticsNextAction('hidden_context_read');
    expect(text.split(rawAction)).toHaveLength(2);
    expect(text.split(hiddenAction)).toHaveLength(2);
    expect(text).toContain('raw_normalized_path_comparison:');
    expect(text).toContain('hidden_context_read:');
  });
});
