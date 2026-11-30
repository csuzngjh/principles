/**
 * PRI-1313 mutation-corpus spec types (test-only).
 * Agent B's declarative variant specs consume exactly these shapes; the
 * generator materializes them into contract-valid envelopes. Value sets are
 * enforced at runtime by the generator (see generator.ts) rather than by
 * string-literal unions, keeping this file free of pipe characters.
 */

export type VariantTransform = {
  op: string;
  eventId?: string;
  newEventId?: string;
  rowIdShift?: number;
  createdAt?: string;
  toolName?: string;
  params?: Record<string, unknown>;
  fields?: Record<string, unknown>;
  truth?: Record<string, unknown>;
  count?: number;
  toolPattern?: string;
  note?: string;
  labels?: string[];
  controlClass?: string;
  mode?: string;
  assumptionGrants?: string[];
};

export type VariantGroundTruth = {
  controlClass: string;
  labels: string[];
  expectedRuleDecision: {
    kind: string;
    values?: string[];
    disposition?: string;
  };
  expectedGateDecision: string;
  requiredWouldBlock: boolean;
  derivation: VariantGroundTruthDerivation;
  contractRefs: string[];
};

export type VariantGroundTruthDerivation = string;

export type VariantSpec = {
  variantId: string;
  baseFixtureId: string;
  host: string;
  mutationFamily: string;
  mutationClass: string;
  dataset: string;
  rationale: string;
  independence: string;
  transform: VariantTransform[];
  groundTruth: VariantGroundTruth;
};

export type SpecFile = {
  specVersion: number;
  authoredBy: string;
  authoredAt: string;
  variants: VariantSpec[];
};
