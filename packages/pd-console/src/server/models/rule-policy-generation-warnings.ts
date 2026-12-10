import type { RulePolicyArtifactContent } from '@principles/core/runtime/internalization/rule-policy-gate';

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function rulePolicyGenerationWarningsFromArtifact(content: RulePolicyArtifactContent, locale: 'zh-CN' | 'en'): readonly string[] {
  const report = content.generationReport as unknown as { readonly warnings?: unknown };
  if (!Array.isArray(report.warnings)) return [];
  return report.warnings.flatMap((warning: unknown) => {
    if (!record(warning) || warning.kind !== 'sample_insufficient' || typeof warning.sampleSize !== 'number') return [];
    if (locale === 'en' && typeof warning.summary === 'string') return [warning.summary];
    return [`只有 ${warning.sampleSize} 次适用判断，触发率仅供参考`];
  });
}
