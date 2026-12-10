import type { RulePolicyArtifactContent } from '@principles/core/runtime/internalization/rule-policy-gate';

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function rulePolicyGenerationWarningsFromArtifact(content: RulePolicyArtifactContent): readonly string[] {
  const report = content.generationReport as unknown as { readonly warnings?: unknown };
  if (!Array.isArray(report.warnings)) return [];
  return report.warnings.flatMap((warning: unknown) => record(warning) && warning.kind === 'sample_insufficient' && typeof warning.summary === 'string' ? [warning.summary] : []);
}
