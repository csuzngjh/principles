/**
 * Assemble the final V2 from the validated Stage A/B authority and an untrusted
 * router decision. Both the production runner and the quality evaluation use
 * this exact transform; neither asks the router to retype upstream facts.
 * The caller must still perform the final V2 and semantic validation.
 */
import type { DiagRootCauseOutputV1 } from './diag-rootcause-output.js';
import type { DiagDistillerOutputV1 } from './diag-distiller-output.js';
import { PDRuntimeError } from '../error-categories.js';

interface RouterUpstreamFacts {
  rootCauseOutput: DiagRootCauseOutputV1;
  distillerOutput: DiagDistillerOutputV1;
  distillerArtifactId: string;
}

interface AssemblyOptions {
  taskId: string;
  onOverride?: (details: { field: string; reason: string }) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Mutates the same untrusted JSON object as the runner's existing transform. */
export function applyRouterUpstreamFacts(untrustedOutput: unknown, context: RouterUpstreamFacts, options: AssemblyOptions): void {
  const { taskId, onOverride } = options;
  // PRI-1146: the legacy "re-inject taskId if stripped" shim is REMOVED.
  // The V2 root is closed (`additionalProperties: false`) and has no
  // taskId field — lineage is owned by the runner/TaskRecord and no
  // production consumer reads it from the diagnostician output. Injecting
  // it would fail V2 schema validation for every run.

  // P0: Inject invariant fields from upstream artifacts
  if (isRecord(untrustedOutput)) {
    const output = untrustedOutput;

    // The diagnosis identity already exists on the validated Stage A artifact.
    // Its persisted id must not depend on the router repeating a string.
    const stageADiagnosisId = context.rootCauseOutput.diagnosisId;
    if (output.diagnosisId !== undefined && output.diagnosisId !== stageADiagnosisId) {
      onOverride?.({
        field: 'diagnosisId',
        reason: 'LLM output did not match Stage A diagnosisId — overridden with upstream value',
      });
    }
    output.diagnosisId = stageADiagnosisId;

    // rootCause ← Stage A (EP-07: must come from rootCauseOutput, not LLM)
    const stageARootCause = context.rootCauseOutput.rootCause;
    if (stageARootCause !== undefined) {
      if (output.rootCause !== stageARootCause && output.rootCause !== undefined) {
        // P2: LLM generated a different rootCause — override and emit telemetry
        onOverride?.({
          field: 'rootCause',
          reason: 'LLM output did not match Stage A rootCause — overridden with upstream value',
        });
      }
      output.rootCause = stageARootCause;
    }

    // evidence ← Stage A
    const stageAEvidence = context.rootCauseOutput.evidence;
    if (stageAEvidence !== undefined) {
      if (output.evidence !== stageAEvidence && output.evidence !== undefined) {
        onOverride?.({
          field: 'evidence',
          reason: 'LLM output did not match Stage A evidence — overridden with upstream value',
        });
      }
      output.evidence = stageAEvidence;
    }

    // confidence ← Stage B (EP-07: must come from distillerOutput, not LLM)
    const stageBConfidence = context.distillerOutput.confidence;
    if (stageBConfidence !== undefined) {
      if (output.confidence !== stageBConfidence && output.confidence !== undefined) {
        onOverride?.({
          field: 'confidence',
          reason: 'LLM output did not match Stage B confidence — overridden with upstream value',
        });
      }
      output.confidence = stageBConfidence;
    }

    // PRI-1319 (SPEC v1.1 §6): preserve Stage B's parallel confidence vector
    // verbatim — additive passthrough, no mixing into the legacy confidence.
    // The vector exists only when Stage B produced it; Stage C neither
    // invents nor re-evaluates it.
    if (context.distillerOutput.principleQualityConfidence !== undefined) {
      output.principleQualityConfidence = context.distillerOutput.principleQualityConfidence;
    }
    if (context.distillerOutput.transferabilityConfidence !== undefined) {
      output.transferabilityConfidence = context.distillerOutput.transferabilityConfidence;
    }

    // abstractedPrinciple ← Stage B (P1-3).
    //
    // Authority: the abstracted principle is Stage B's artifact — deterministic
    // system data. Stage C selects the recommendation KIND and scope; it must
    // not be asked to re-derive the principle text, and a model that omits it
    // must not fail the round (the adapter's structural Value.Check runs
    // BEFORE this transform, so the field is schema-optional on purpose).
    // Fill it here, before validation; DefaultDiagnosticianValidator then
    // enforces the final non-empty gate.
    //
    // Two upstream/model conditions fail loudly instead of degrading (SPEC §4.3/§4.5):
    //   - Stage B carries no usable principle → the value cannot be inherited,
    //     and substituting model text would fabricate system knowledge. This is
    //     `input_invalid` (upstream data), which this runner treats as
    //     permanent — no pointless retry against deterministic data (SPEC §6.1).
    //   - the model returned more than one `kind: "principle"` entry → one
    //     upstream principle has no unique target, so copying it to every entry
    //     would be a blind duplicate (explicitly forbidden). That is a MODEL
    //     output violation, reported later by validateOutput as `output_invalid`
    //     so it stays retryable with fresh validation feedback.
    const stageBAbstractedPrinciple = context.distillerOutput.abstractedPrinciple;
    const { recommendations } = output;
    const principleEntries: Record<string, unknown>[] = [];
    if (Array.isArray(recommendations)) {
      for (const recommendation of recommendations) {
        if (!isRecord(recommendation)) continue;
        const entry = recommendation;
        if (entry.kind === 'principle') principleEntries.push(entry);
      }
    }

    if (principleEntries.length > 0) {
      if (typeof stageBAbstractedPrinciple !== 'string' || stageBAbstractedPrinciple.trim() === '') {
        throw new PDRuntimeError(
          'input_invalid',
          `Stage B distiller artifact ${context.distillerArtifactId} produced no usable abstractedPrinciple for DiagRouter task ${taskId}; the principle cannot be inherited deterministically. Repair the Stage B distiller artifact and re-run the diagnosis.`,
        );
      }
      if (principleEntries.length > 1) {
        // Model-output contract violation, not missing input: leave the entries
        // untouched and let validateOutput report it as `output_invalid`, so the
        // failure is retryable and validationFeedback reaches the next attempt.
        return;
      }
      const [principleEntry] = principleEntries;
      if (!principleEntry) {
        // Unreachable after the length checks above; fail loudly instead of
        // silently returning an unfilled principle (EP-03: no hidden no-op).
        throw new PDRuntimeError(
          'input_invalid',
          `DiagRouter output for task ${taskId} lost its kind:"principle" entry while inheriting the Stage B principle; refusing to return an unfilled recommendation.`,
        );
      }
      if (principleEntry.abstractedPrinciple !== stageBAbstractedPrinciple && principleEntry.abstractedPrinciple !== undefined) {
        onOverride?.({
          field: 'abstractedPrinciple',
          reason: 'LLM output did not match Stage B abstractedPrinciple — overridden with upstream value',
        });
      }
      principleEntry.abstractedPrinciple = stageBAbstractedPrinciple;
    }

    // PRI-468: intentTension ← Stage A (additive passthrough, SPEC §18)
    //
    // Stage C MUST NOT generate intentTension when Stage A omitted it
    // (SPEC §18.2). Only copy it through when Stage A actually produced a
    // defined value. If Stage A did not produce one (absent or
    // undefined), strip any LLM-hallucinated intentTension.
    const stageAIntentTension = context.rootCauseOutput.intentTension;
    if (stageAIntentTension !== undefined) {
      // Passthrough: copy Stage A intentTension to Stage C output.
      // If LLM also produced one, override with Stage A (source of truth).
      if (output.intentTension !== undefined) {
        onOverride?.({
          field: 'intentTension',
          reason: 'LLM output had intentTension — overridden with Stage A passthrough value (SPEC §18.1)',
        });
      }
      output.intentTension = stageAIntentTension;
    }
    // When Stage A did NOT produce intentTension, we do NOT add one.
    // If LLM hallucinated one, strip it to enforce SPEC §18.2.
    else if (output.intentTension !== undefined) {
      onOverride?.({
        field: 'intentTension',
        reason: 'LLM output had intentTension but Stage A did not produce one — stripped (SPEC §18.2: additive only, never generates)',
      });
      delete output.intentTension;
    }
  }
}
