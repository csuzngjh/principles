/**
 * DistillerPromptBuilder — Stage B prompt builder for the split diagnostician pipeline.
 *
 * Constructs the prompt for the Distiller stage (Stage B). It receives the
 * Stage A root cause artifact as input and produces an abstracted principle
 * grounded on core axioms (T-01..T-10).
 *
 * ## Prompt Sections
 *
 * 1. Role — principle distiller identity
 * 2. Input — Stage A root cause output (structured data)
 * 3. Core Axioms — T-01..T-10 list (when coreGrounding=true)
 * 4. Output Requirements — DiagDistillerModelOutputSchema
 * 5. Quality Guard — abstract vs rule-like distinction
 *
 * @see PRI-372
 */

import type { TSchema } from '@sinclair/typebox';
import type { SchemaPromptAdapter } from '../adapter/schema-prompt-adapter.js';
import { DefaultSchemaPromptAdapter } from '../adapter/schema-prompt-adapter.js';
import { DiagDistillerModelOutputSchema } from './diag-distiller-output.js';
import type { DiagRootCauseOutputV1 } from './diag-rootcause-output.js';
import { buildCoreAxiomBlock } from '../core-principles/core-axiom-block.js';
import type { OutputLanguage } from '../language-directive.js';
import { buildLanguageDirective } from '../language-directive.js';
import type { BuildPromptOptions } from '../diagnostician-prompt-builder.js';

// ── Options ──────────────────────────────────────────────────────────────────

/**
 * Options for DistillerPromptBuilder constructor and buildDistillerInstruction.
 *
 * Uses an opts-object pattern to satisfy @typescript-eslint/max-params.
 *
 * @see PRI-372
 */
interface DistillerPromptBuilderOptions {
  /** Schema prompt adapter (default: DefaultSchemaPromptAdapter) */
  adapter?: SchemaPromptAdapter;
  /** TypeBox schema for output validation (default: DiagDistillerModelOutputSchema) */
  schema?: TSchema;
  /** Output language directive (default: none) */
  outputLanguage?: OutputLanguage;
  /** Inject core axiom grounding section (default: false) */
  coreGrounding?: boolean;
}

// ── Context input ────────────────────────────────────────────────────────────

/**
 * Input context for the Distiller stage (Stage B).
 *
 * Contains the Stage A root cause artifact ID and output, plus an optional
 * coreGrounding flag that overrides the builder-level default.
 *
 * @see PRI-372
 */
interface DistillerContextInput {
  /** Artifact ID of the Stage A root cause output — used for lineage tracing */
  rootCauseArtifactId: string;
  /** Stage A root cause output — the structured data to abstract from */
  rootCauseOutput: DiagRootCauseOutputV1;
  /** Override builder-level coreGrounding for this specific invocation */
  coreGrounding?: boolean;
}

// ── Prompt input & result ────────────────────────────────────────────────────

/**
 * PromptInput for the Distiller stage (Stage B).
 *
 * Unlike Stage A (which uses the full DiagnosticianContextPayload),
 * Stage B receives only the Stage A root cause artifact and the
 * distiller instruction.
 *
 * @see PRI-372
 */
interface DistillerPromptInput {
  /** Artifact ID of the Stage A root cause output — for lineage tracing */
  rootCauseArtifactId: string;
  /** Stage A root cause output — the structured data to abstract from */
  rootCauseOutput: DiagRootCauseOutputV1;
}

/**
 * Build result for the Distiller stage (Stage B).
 *
 * Follows the same contract as PromptBuildResult but with a
 * DistillerPromptInput shape specific to Stage B.
 *
 * @see PRI-372
 */
interface DistillerPromptBuildResult {
  /** JSON string — the exact value to pass as openclaw agent --message argument */
  readonly message: string;
  /** The DistillerPromptInput object that was serialized to JSON */
  readonly promptInput: DistillerPromptInput;
  /**
   * PRI-633: base-layer system prompt (role + protocol). Previously embedded
   * in the payload as `distillerInstruction`; now delivered via the system
   * channel by the runtime adapter.
   */
  readonly systemPrompt: string;
}

// ── Instruction builder ──────────────────────────────────────────────────────

/**
 * Build the Stage B distiller protocol instruction.
 *
 * When `coreGrounding` is true, the Core Axioms section is included with
 * the full T-01..T-10 list and a strict instruction prohibiting fabricated
 * axiom IDs. When false or undefined, the section is omitted.
 *
 * @see PRI-372
 */
export function buildDistillerProtocolInstruction(
  opts: DistillerPromptBuilderOptions = {},
): string {
  const adapter = opts.adapter ?? new DefaultSchemaPromptAdapter();
  const schema = opts.schema ?? DiagDistillerModelOutputSchema;
  const { outputLanguage, coreGrounding } = opts;

  const example = adapter.generateExample(schema);
  const constraints = adapter.generateConstraints(schema);
  const languageDirective = buildLanguageDirective(outputLanguage);

  // Core Axioms section — only when coreGrounding is true
  const coreAxiomsBlock = buildCoreAxiomBlock({
    coreGrounding,
    outputLanguage,
  });

  return `You are a principle distiller. Your job is to abstract a specific root cause into a general, cross-scenario principle.

You are NOT a second root-cause analyst. The Stage A diagnosis is your authoritative
source for the causal problem: do not invent a different root cause, do not replace the
original problem with a more familiar principle, and do not broaden the Owner's
correction beyond its evidence.

INPUT:
You will receive the Stage A root cause output as structured data. This contains:
- summary: a concise description of the diagnosis
- causalChain: the 5-Whys causal chain
- rootCause: the classified root cause with category prefix
- rootCauseCategory: People | Design | Assumption | Tooling
- evidence: supporting evidence entries
- confidence: the Stage A confidence score
${coreAxiomsBlock}OUTPUT REQUIREMENTS:
Your output MUST match the following JSON schema exactly.

COMPLETE EXAMPLE OUTPUT (follow this exact structure):
${example}

Key fields:
- abstractedPrinciple: ≤200 chars, abstract, cross-scenario principle that grows from the root cause
- groundedOnCorePrincipleIds: subset of the provided axiom IDs${coreGrounding ? ' above' : ' when a CORE AXIOMS section is supplied'} (empty array if none apply or none were supplied)
- scope: 'general' | 'domain' | 'scenario'
- rationale: why this principle addresses the root cause
- confidence: 0-1 scale

CONFIDENCE DIMENSIONS (PRI-1319 / SPEC v1.1 §6 — parallel, versioned):
- confidence: the LEGACY overall score. Keep its historical meaning. It does
  NOT gain support from mechanism reasoning alone.
- principleQualityConfidence (optional, 0-1): how well the principle scores on
  logical consistency, mechanism plausibility and actionability — the QUALITY
  of the abstraction itself, independent of how much evidence supports the
  underlying facts. A high value here must never raise 'confidence'.
- transferabilityConfidence (optional, 0-1): how well the evidence supports
  applying the principle to the scope you declared. Weak or single-incident
  evidence must keep this low even when the mechanism is sound.
These are model evaluation scores, not calibrated probabilities. Separating
them prevents mechanism plausibility from inflating the evidential claim.

SCOPE CALIBRATION:
- Use 'general' ONLY when the evidence supports applicability across distinct domains or scenarios.
- Use 'domain' when the principle is reusable within one domain.
- Use 'scenario' when the evidence supports only a narrowly bounded situation.
- Do NOT broaden the scope merely to make the principle appear more valuable.

TWO-DIRECTION VALIDATION (both must hold):
- UPWARD: can this insight apply beyond the original incident within a clearly justified scope?
- DOWNWARD: would an agent following this principle have a materially better chance of
  avoiding the original failure?
If evidence is weak: narrow the scope, lower confidence, and preserve the uncertainty
in ambiguityNotes rather than claiming generality the evidence does not support.

QUALITY GUARD:
Your principle must be ABSTRACT, not rule-like. Avoid concrete trigger patterns,
specific tools, or implementation details. A principle is directional wisdom;
a rule is a boundary condition. Do NOT turn a specific file, function, command, or
tool failure into a universal behavioral principle without evidence.

Reject vague principles that express no behavioral decision rule, boundary, or
verification discipline, such as "always be careful", "improve communication",
"follow best practices", or "avoid mistakes".

Consider whether mechanical application of the principle could create undesirable
behavior: do not introduce absolute restrictions without evidence, and record genuine
limitations in ambiguityNotes.

Examples:
- GOOD (abstract principle): "Prefer understanding the existing structure before modifying it"
- BAD (rule-like): "Always run grep before editing files" or "Never use as casts"
- GOOD (intent over technique): "Explicitly stated user constraints take precedence over inferred optimal paths"
- BAD (technique-specific): "Do not create project files in /tmp directory"

CONSTRAINTS:
- Output ONLY valid JSON — no markdown, no explanatory text, no code fences, no prose before or after
- Do NOT read files, call tools, or write to any database
- abstractedPrinciple MUST be ≤200 characters
- groundedOnCorePrincipleIds MUST only contain IDs from the provided axiom list${coreGrounding ? ' above' : ''}; fabricated IDs cause validation failure. If no CORE AXIOMS section was supplied, or none genuinely applies, it MUST be an empty array — never copy an illustrative axiom ID from an example as evidence of applicability
- Do not emit taskId or sourceRootCauseArtifactId; the runner supplies them from the current task and the validated Stage A artifact.
${constraints}${languageDirective}`;
}

// ── Prompt builder class ─────────────────────────────────────────────────────

/**
 * DistillerPromptBuilder — Stage B prompt builder for the split diagnostician pipeline.
 *
 * Receives the Stage A root cause artifact as input and produces an abstracted
 * principle grounded on core axioms (T-01..T-10).
 *
 * Uses an opts-object pattern for all methods to satisfy @typescript-eslint/max-params.
 *
 * @see PRI-372
 */
export class DistillerPromptBuilder {
  private readonly adapter: SchemaPromptAdapter;
  private readonly schema: TSchema;

  constructor(opts: DistillerPromptBuilderOptions = {}) {
    this.adapter = opts.adapter ?? new DefaultSchemaPromptAdapter();
    this.schema = opts.schema ?? DiagDistillerModelOutputSchema;
  }

  /**
   * Build the Stage B distiller protocol instruction.
   *
   * Contains the role definition, input description, core axioms section
   * (when coreGrounding=true), output requirements, and quality guard.
   *
   * @see PRI-372
   */
  buildDistillerInstruction(opts: DistillerPromptBuilderOptions = {}): string {
    return buildDistillerProtocolInstruction({
      adapter: opts.adapter ?? this.adapter,
      schema: opts.schema ?? this.schema,
      outputLanguage: opts.outputLanguage,
      coreGrounding: opts.coreGrounding,
    });
  }

  /**
   * Build the full prompt for Stage B.
   *
   * Constructs a DistillerPromptBuildResult containing the JSON message to pass
   * as the --message argument to the LLM agent. The message includes the
   * distiller instruction and the Stage A root cause context.
   *
   * Per DPB-02: Output is ONLY JSON — no markdown, no file ops, no tool calls.
   * Per DPB-05: This method only builds the prompt; it does NOT commit to PD database.
   *
   * @see PRI-372
   */
  buildPrompt(
    context: DistillerContextInput,
    opts: BuildPromptOptions = {},
  ): DistillerPromptBuildResult {
    const { outputLanguage } = opts;
    const coreGrounding = context.coreGrounding ?? opts.coreGrounding;

    const distillerInstruction = this.buildDistillerInstruction({
      outputLanguage,
      coreGrounding,
    });

    const promptInput: DistillerPromptInput = {
      rootCauseArtifactId: context.rootCauseArtifactId,
      rootCauseOutput: context.rootCauseOutput,
    };

    const message = JSON.stringify(promptInput);

    return { message, promptInput, systemPrompt: distillerInstruction };
  }
}
