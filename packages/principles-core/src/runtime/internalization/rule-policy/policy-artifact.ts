/** Shared RulePolicy artifact envelope contract (Requirement 15.6; design.md §16.5). */
import { COGNITIVE_ACT_REGISTRY_VERSION } from './cognitive-acts.js';
import { FACT_CATALOG_VERSION } from './fact-catalog.js';
import { validateRulePolicyV2, type RulePolicyV2 } from './rule-policy.js';

export interface PolicyArtifactGenerationReport {
  readonly rounds: number;
  readonly strictness?: string;
  readonly triggerBudget?: number;
  readonly attempts?: readonly unknown[];
  readonly final?: unknown;
}

export interface RulePolicyArtifactContent {
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly rulePolicy: RulePolicyV2;
  readonly factCatalogVersion: number;
  readonly actRegistryVersion: number;
  readonly meta: {
    readonly ruleId: string;
    readonly versionSequence: number;
    readonly ruleLineageId: string;
  };
  readonly inputContract: unknown;
  readonly generationReport: PolicyArtifactGenerationReport;
}

function rec(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function positiveInt(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1; }

/** Validate the durable policy artifact envelope at evaluator/activation/consumer boundaries. */
export function validateRulePolicyArtifactContent(value: unknown):
  | { readonly ok: true; readonly content: RulePolicyArtifactContent }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!rec(value)) return { ok: false, errors: ['artifact content must be an object'] };
  const errors: string[] = [];
  const allowed = new Set(['ruleId', 'ruleLineageId', 'rulePolicy', 'factCatalogVersion', 'actRegistryVersion', 'meta', 'inputContract', 'generationReport']);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) errors.push(`unknown fields: ${unknown.join(',')}`);
  if (!text(value.ruleId)) errors.push('ruleId must be a non-empty string');
  if (!text(value.ruleLineageId)) errors.push('ruleLineageId must be a non-empty string');
  if (!positiveInt(value.factCatalogVersion)) errors.push('factCatalogVersion must be a positive integer');
  if (!positiveInt(value.actRegistryVersion)) errors.push('actRegistryVersion must be a positive integer');
  if (positiveInt(value.factCatalogVersion) && value.factCatalogVersion > FACT_CATALOG_VERSION) errors.push(`factCatalogVersion ${value.factCatalogVersion} is newer than supported ${FACT_CATALOG_VERSION}`);
  if (positiveInt(value.actRegistryVersion) && value.actRegistryVersion > COGNITIVE_ACT_REGISTRY_VERSION) errors.push(`actRegistryVersion ${value.actRegistryVersion} is newer than supported ${COGNITIVE_ACT_REGISTRY_VERSION}`);
  const policy = validateRulePolicyV2(value.rulePolicy);
  if (!policy.ok) errors.push(...policy.errors.map((error) => `rulePolicy.${error.path}: ${error.message}`));
  if (!rec(value.meta)) {
    errors.push('meta must be an object');
  } else {
    if (value.meta.ruleId !== value.ruleId) errors.push('meta.ruleId must echo ruleId');
    if (value.meta.ruleLineageId !== value.ruleLineageId) errors.push('meta.ruleLineageId must echo ruleLineageId');
    if (!positiveInt(value.meta.versionSequence)) errors.push('meta.versionSequence must be a positive integer');
  }
  if (!rec(value.generationReport)) {
    errors.push('generationReport must be an object');
  } else if (!positiveInt(value.generationReport.rounds)) {
    errors.push('generationReport.rounds must be a positive integer');
  }
  if (errors.length > 0 || !policy.ok || !rec(value.meta) || !rec(value.generationReport)) return { ok: false, errors };
  return {
    ok: true,
    content: {
      ruleId: value.ruleId as string,
      ruleLineageId: value.ruleLineageId as string,
      rulePolicy: policy.policy,
      factCatalogVersion: value.factCatalogVersion as number,
      actRegistryVersion: value.actRegistryVersion as number,
      meta: {
        ruleId: value.ruleId as string,
        versionSequence: value.meta.versionSequence as number,
        ruleLineageId: value.ruleLineageId as string,
      },
      inputContract: value.inputContract,
      generationReport: {
        rounds: value.generationReport.rounds as number,
        ...(typeof value.generationReport.strictness === 'string' ? { strictness: value.generationReport.strictness } : {}),
        ...(typeof value.generationReport.triggerBudget === 'number' ? { triggerBudget: value.generationReport.triggerBudget } : {}),
        ...(Array.isArray(value.generationReport.attempts) ? { attempts: value.generationReport.attempts } : {}),
        ...(value.generationReport.final !== undefined ? { final: value.generationReport.final } : {}),
      },
    },
  };
}

/** Type guard used by pipeline stages that must choose code vs policy without executing either. */
export function isRulePolicyArtifactContent(value: unknown): boolean {
  return rec(value) && rec(value.rulePolicy) && value.rulePolicy.version === 2;
}
