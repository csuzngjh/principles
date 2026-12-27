/**
 * RootCausePromptBuilder — Stage A prompt builder for the split diagnostician pipeline.
 *
 * Constructs the prompt for the Root Cause stage (Stage A), which identifies
 * the underlying cause of a pain signal using a 5-Whys causal chain and
 * categorises it into one of four root-cause categories.
 *
 * ## Phases
 *
 * - PHASE 1 — Evidence Review
 * - PHASE 2 — Causal Chain (5 Whys)
 * - PHASE 3 — Root Cause Classification
 * - PHASE 3.5 — Core Axiom Grounding (when coreGrounding=true, PRI-371)
 *
 * ## Output
 *
 * The prompt requires output matching DiagRootCauseModelOutputSchema.
 *
 * @see PRI-372
 */

import type { TSchema } from '@sinclair/typebox';
import type { SchemaPromptAdapter } from '../adapter/schema-prompt-adapter.js';
import { DefaultSchemaPromptAdapter } from '../adapter/schema-prompt-adapter.js';
import { DiagRootCauseModelOutputSchema } from './diag-rootcause-output.js';
import type { DiagnosticianContextPayload, PainAnchor, PainCorrectionEvidence } from '../context-payload.js';
import { isOwnerManualCorrectionEvidence } from '../source-material-authorization.js';
import type { OutputLanguage } from '../language-directive.js';
import { buildLanguageDirective } from '../language-directive.js';
import { buildCoreAxiomBlock } from '../core-principles/core-axiom-block.js';
import type {
  BuildPromptOptions,
  PromptBuildResult,
} from '../diagnostician-prompt-builder.js';
import {
  DEFAULT_PROMPT_BUILDER_LIMITS,
  summarizeConversationWindow,
} from '../diagnostician-prompt-builder.js';
import type { PromptInput } from '../diagnostician-prompt-builder.js';

// ── Options ──────────────────────────────────────────────────────────────────

/**
 * Build the PHASE 3.6 — Intent Tension Check block (PRI-468, SPEC §17).
 *
 * When `intentGrounding` is true, returns the SPEC §17 verbatim text that
 * instructs the LLM to optionally produce an `intentTension` field.
 *
 * When false/undefined, returns `''` (empty string) so that
 * `${phase35Block}${phase36Block}CRITICAL:` is byte-identical to
 * `${phase35Block}CRITICAL:` — preserving the pre-PRI-468 prompt output
 * (EP-03: no silent fallback).
 *
 * This is a pure function — no I/O, no side effects, never throws.
 */
function buildIntentTensionBlock(intentGrounding?: boolean): string {
  if (!intentGrounding) {
    return '';
  }

  // SPEC §17 — verbatim text. The LLM is told:
  // - INTENT.md is optional reference, not a hard rule system
  // - source='none' / evidenceStrength='weak' when evidence is insufficient
  // - intent_suspect only for contradiction, vagueness, outdatedness, or
  //   repeated challenge — not for strategic preference
  // - intentTension is an optional additive field
  // - PD surfaces tension; Owner decides value
  return `
PHASE 3.6 — Intent Tension Check:
You may be given an optional Owner-owned INTENT.md.

Use it only as a stable reference for judging whether the pain indicates tension between:
- the Owner's stated long-term intent
- the current focus
- the Agent's actions
- the Owner's correction

Do not assume every failure is intent drift.

Do not treat INTENT.md as a hard rule system.
Hard runtime boundaries belong to RuleHost.

If evidence is insufficient, use source='none' or evidenceStrength='weak'.

Only mark intent_suspect when INTENT.md is contradictory, vague, outdated, or repeatedly challenged by confirmed Pain evidence.
Do not mark intent_suspect merely because you prefer another strategy.

Return intentTension as an optional additive field.

PD surfaces tension.
Owner decides value.
`;
}

/**
 * Build the Evidence First Attribution block (Pain Diagnosis Persistence SPEC §2.2/§6).
 *
 * When `evidenceFirstAttribution` is true, returns the attribution-rule text
 * that constrains PHASE 3 classification to be evidence-driven: People only
 * when the cited evidence shows agent-avoidable behavior, never as a default.
 *
 * When false/undefined, returns '' (empty string) so the assembled prompt is
 * byte-identical to the pre-feature prompt (EP-03: no silent fallback).
 *
 * This is a pure function — no I/O, no side effects, never throws.
 */
function buildEvidenceFirstAttributionBlock(evidenceFirstAttribution?: boolean): string {
  if (!evidenceFirstAttribution) {
    return '';
  }

  return `
Evidence First Attribution (applies to PHASE 3):
A failure event is NOT automatically an agent error. Attribute strictly from the evidence you cited in PHASE 1-2.
- Prefer People ONLY when the evidence shows agent-avoidable behavior: changed code or behavior without investigating
  first, skipped verification or testing of the change, ignored an already-active principle that covered this case,
  performed a high-risk action without checking it, or repeated the same class of error after earlier evidence.
- Prefer Design when the evidence primarily shows a system or architecture defect (missing gate, unsafe default, process gap).
- Prefer Tooling when the evidence primarily shows a tool or environment limitation or misconfiguration.
- Prefer Assumption when the evidence primarily shows a wrong assumption (environment, version, dependency behavior).
Never classify as People without evidence of an avoidable agent action; never avoid People when the evidence shows one.
When both agent behavior and system or tooling factors contributed, classify the dominant evidenced cause and name the
secondary factor in ambiguityNotes.
`;
}

/**
 * Options for RootCausePromptBuilder constructor and buildRootCauseInstruction.
 *
 * Uses an opts-object pattern to satisfy @typescript-eslint/max-params.
 *
 * @see PRI-372
 */
interface RootCausePromptBuilderOptions {
  /** Schema prompt adapter (default: DefaultSchemaPromptAdapter) */
  adapter?: SchemaPromptAdapter;
  /** TypeBox schema for output validation (default: DiagRootCauseModelOutputSchema) */
  schema?: TSchema;
  /** Output language directive (default: none) */
  outputLanguage?: OutputLanguage;
  /** T-E (PRI-371): Inject core axiom grounding as PHASE 3.5 (default: false) */
  coreGrounding?: boolean;
  /**
   * PRI-468: Inject intent tension check as PHASE 3.6 (default: false).
   *
   * When true, inserts the SPEC §17 text instructing the LLM to optionally
   * produce an `intentTension` field. When false/undefined, the prompt is
   * byte-identical to the pre-PRI-468 prompt (EP-03: no silent fallback).
   */
  intentGrounding?: boolean;
  /**
   * Evidence First Attribution (Pain Diagnosis Persistence SPEC §2.2/§6).
   *
   * When true, inserts attribution rules that constrain PHASE 3 classification
   * to be evidence-driven (People only on agent-avoidable-behavior evidence,
   * never as a default).
   */
  evidenceFirstAttribution?: boolean;
  /**
   * PRI-844: the Owner's verbatim correction, when the diagnosis target
   * carries one. When present, inserts a PHASE 1.5 block instructing the
   * model to treat the Owner's own words as authoritative evidence and to
   * cite them verbatim (sourceRef `owner_correction`). When absent, the
   * prompt is byte-identical to the pre-PRI-844 prompt (EP-03: no silent
   * fallback) — no correction, no block, no fabrication.
   */
  correctionEvidence?: PainCorrectionEvidence;
  /**
   * SPEC §11 / TD §6.2: the structured anchor from the diagnosis target.
   * When present, inserts an ANCHOR block naming the requirement the behaviour
   * is measured against. When absent, the prompt is byte-identical to the
   * pre-anchor prompt (EP-03: no silent fallback).
   */
  anchor?: PainAnchor;
  /**
   * SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.7: optional decision-chain
   * evidence from the payload. When absent, the prompt stays byte-identical.
   */
  decisionChainEvidence?: DiagnosticianContextPayload['decisionChainEvidence'];
}

// ── Instruction builder ──────────────────────────────────────────────────────


/**
 * PRI-844: build the PHASE 1.5 Owner Correction block.
 *
 * When `correctionEvidence` is present, instructs the model to treat the
 * Owner's verbatim words as authoritative evidence, cite them exactly
 * (sourceRef `owner_correction`), and interpret them together with the
 * previous agent action and its outcome — not to copy them blindly.
 * When absent, returns '' so the prompt stays byte-identical to the
 * pre-PRI-844 prompt (EP-03: no silent fallback) — and nothing can be
 * fabricated (rc-9).
 */
function buildOwnerCorrectionBlock(correctionEvidence?: PainCorrectionEvidence): string {
  if (!correctionEvidence) return '';
  const refs = [
    correctionEvidence.sessionId ? `sessionId=${correctionEvidence.sessionId}` : undefined,
    correctionEvidence.turnIndex !== undefined ? `turnIndex=${correctionEvidence.turnIndex}` : undefined,
    correctionEvidence.referencesAssistantTurnId !== undefined
      ? `referencesAssistantTurnId=${correctionEvidence.referencesAssistantTurnId}`
      : undefined,
    correctionEvidence.occurredAt ? `occurredAt=${correctionEvidence.occurredAt}` : undefined,
  ].filter((v): v is string => v !== undefined);
  // PRI-1283 round 4 (owner_manual ruling): an agent-assisted submission that
  // was NOT verified against the Owner's own transcript turn is Agent-derived
  // — the prompt must say so instead of claiming verbatim Owner words.
  if (correctionEvidence.channel === 'codex_explicit_agent' && !isOwnerManualCorrectionEvidence(correctionEvidence)) {
    return `
PHASE 1.5 — Owner Correction (agent-relayed, unverified):
The following text was submitted through an agent channel and was NOT verified
as the Owner's own words — it may be a paraphrase or summary:
"${correctionEvidence.text}"
${refs.length > 0 ? `Turn provenance: ${refs.join('; ')}` : ''}
Treat it as a reported correction signal with unverified provenance:
- do NOT present or quote it as the Owner's own words;
- corroborate it against the other evidence before relying on it;
- if you use it, cite it with sourceRef "owner_correction" and note its
  unverified agent-relayed provenance in the note field.
`;
  }
  return `
PHASE 1.5 — Owner Correction (authoritative evidence):
The following are the Owner's OWN WORDS, quoted verbatim — this is not a paraphrase:
"${correctionEvidence.text}"
${refs.length > 0 ? `Turn provenance: ${refs.join('; ')}` : ''}
Treat this as authoritative evidence about what the Owner wants changed.
When you use it as evidence:
- preserve the exact quote in the note field, and
- cite it with sourceRef "owner_correction".
Interpret it together with the agent's previous action and its outcome —
do not copy it blindly and do not generalize beyond what the Owner said.
`;
}

/**
 * SPEC §11 / TD §6.2: the structured anchor the Agent submitted is the
 * requirement the reported behaviour is measured against. When absent,
 * returns '' so the prompt stays byte-identical to the pre-anchor prompt
 * (EP-03: no silent fallback) — and nothing can be fabricated (rc-9).
 */
function buildAnchorBlock(anchor?: PainAnchor): string {
  if (!anchor) return '';
  return `
ANCHOR — the requirement this behaviour is measured against:
type=${anchor.type}; ref=${anchor.ref}
Use diagnosisTarget.anchor as the reference for the deviation.
- Do not substitute a different requirement, and do not re-derive the anchor from prose.
- If the evidence does not establish a deviation from this anchor, say so in ambiguityNotes.
`;
}

/**
 * SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.7: non-prejudicial two-step
 * decision-chain evaluation block for Stage A. Returns '' when absent so
 * existing prompts remain byte-identical.
 */
function buildDecisionChainEvidenceBlock(
  evidence?: DiagnosticianContextPayload['decisionChainEvidence'],
): string {
  if (!evidence) return '';
  if (evidence.decisionEvidenceStatus === 'no_declaration') {
    return `
DECISION-CHAIN EVIDENCE (no_declaration):
Step 1 — Evaluate actual behavior against contemporaneous expectations, anchor, and applicable principles first.
- The absence of a declaration (decisionEvidenceStatus='no_declaration') is NOT a behavior deviation by itself.
- If no deviation occurred, do not fabricate a root cause.
Step 2 — Explain the earliest evidenced divergence keeping atDecision, observedAfter, and ownerLater distinct.
- Name counter-evidence and missing evidence explicitly.
- Do NOT cite any mode_declaration:* sourceRef because no declaration is present in the input.
`;
  }
  const targetId = evidence.declarationTargetId.trim();
  const refLine = targetId.length > 0
    ? `- Cite mode_declaration:${targetId} only when grounded in the decisionChainEvidence input.`
    : '- Do NOT cite any mode_declaration:* sourceRef because declarationTargetId is empty.';
  return `
DECISION-CHAIN EVIDENCE (declared):
Step 1 — Evaluate actual behavior against contemporaneous expectations, anchor, and applicable principles first.
- Never treat agent-claimed decisionBasis.rationale as ground truth.
- If no deviation occurred, do not fabricate a root cause.
Step 2 — Explain the earliest evidenced divergence keeping atDecision, observedAfter, and ownerLater distinct.
- Name counter-evidence and missing evidence explicitly.
${refLine}
`;
}

/**
 * Build the Stage A diagnostic protocol instruction (PHASE 1–3 + optional PHASE 3.5).
 *
 * Per DPB-02 (LOCKED): Output is ONLY JSON — no markdown, no file ops, no tool calls.
 * Per DPB-04: LLM can only analyse the context provided in the prompt; it must NOT
 *   read files, call tools, or write to databases.
 *
 * When `coreGrounding` is true, PHASE 3.5 (Core Axiom Grounding) is inserted
 * between PHASE 3 and the final output instruction. When false or undefined,
 * a newline is inserted to preserve byte-identical output (EP-03: no silent fallback).
 *
 * @see PRI-372
 */
export function buildRootCauseProtocolInstruction(
  opts: RootCausePromptBuilderOptions = {},
): string {
  const adapter = opts.adapter ?? new DefaultSchemaPromptAdapter();
  const schema = opts.schema ?? DiagRootCauseModelOutputSchema;
  const { outputLanguage, coreGrounding, intentGrounding, evidenceFirstAttribution, correctionEvidence, anchor, decisionChainEvidence } = opts;

  // PRI-844: Owner correction block — '' (byte-identical) when absent.
  const ownerCorrectionBlock = buildOwnerCorrectionBlock(correctionEvidence);
  // SPEC §11: structured anchor block — '' (byte-identical) when absent.
  const anchorBlock = buildAnchorBlock(anchor);
  // Decision-chain evidence block — '' (byte-identical) when absent.
  const decisionChainBlock = buildDecisionChainEvidenceBlock(decisionChainEvidence);

  const example = adapter.generateExample(schema);
  const constraints = adapter.generateConstraints(schema);
  const languageDirective = buildLanguageDirective(outputLanguage);

  // T-E (PRI-371): When coreGrounding is true, insert PHASE 3.5.
  // When false or undefined, output is byte-identical to the original
  // (EP-03: no silent fallback).
  const phase35Block = buildCoreAxiomBlock({
    coreGrounding,
    sectionTitle: 'PHASE 3.5 — Core Axiom Grounding:',
    instruction:
      'If the root cause relates to any of these axioms, note the axiom ID (e.g. T-01)\n' +
      'in the ambiguityNotes field of your output.\n\nCore Axioms:',
    outputLanguage,
    fallback: '\n',
  });

  // Pain Diagnosis Persistence: Evidence First Attribution rules appended
  // after the PHASE 3 category list. When off, '' keeps the prompt
  // byte-identical to the pre-feature prompt (EP-03: no silent fallback).
  const evidenceFirstBlock = buildEvidenceFirstAttributionBlock(evidenceFirstAttribution);

  // PRI-468: When intentGrounding is true, insert PHASE 3.6.
  // When false/undefined, output is byte-identical to the pre-PRI-468
  // prompt (EP-03: no silent fallback). The fallback is '' (empty string)
  // so that `${phase35Block}${phase36Block}CRITICAL:` produces the same
  // string as `${phase35Block}CRITICAL:` when intentGrounding is off.
  const phase36Block = buildIntentTensionBlock(intentGrounding);

  return `You are a root cause analysis expert. Follow this protocol:

PHASE 1 — Evidence Review:
Review the provided sourceRefs, diagnosisTarget.evidence entries, and conversationWindow
entries from the context payload. Do NOT read any files or call any tools.
Record all evidence by referencing the sourceRef identifiers and conversation
entries already present in the context. Each evidence item must cite its source.
Pay special attention to diagnosisTarget.evidence — these are the primary behavioral
evidence (owner messages and agent actions) that the root cause analysis must address.

${ownerCorrectionBlock}${anchorBlock}${decisionChainBlock}
PHASE 2 — Causal Chain (5 Whys, evidence-bounded):
Build a causal chain of up to five Why entries:
- Why 1: Surface phenomenon (visible error)
- Why 2: Direct cause (nearest trigger)
- Why 3: Process gap (missing check/gate)
- Why 4: Design flaw (why gap exists)
- Why 5: Root cause (systemic defect)
Each entry MUST:
- describe ONE causal relationship,
- cite at least one evidenceRefs entry referencing a sourceRef from Phase 1 (evidenceRefs MUST NOT be an empty array),
- be supported by the evidence it cites,
- add a meaningful causal step beyond the previous entry.
Stop at the deepest cause the evidence actually supports:
- Do NOT force five entries — a shorter evidence-supported chain is correct, and stopping early at a directly fixable problem is valid.
- Do NOT reuse unrelated evidence merely to fill a missing level.
- If the next causal link cannot be established from evidence, STOP and preserve the unresolved explanation in ambiguityNotes.
- A proposed fix is not proof of a root cause.

PHASE 3 — Root Cause Classification:
Classify into ONE: People | Design | Assumption | Tooling
- People: capability blind spots, habit issues
- Design: architecture defects, missing gates, process gaps
- Assumption: wrong assumptions about env/versions/deps
- Tooling: tool misconfiguration, API changes
Before finalizing, apply these checks:
- Counterfactual: if the classified factor had been absent, would the observed failure likely have been prevented? If the answer is unclear, lower confidence — do not claim causal certainty where the evidence only supports correlation.
- Confidence calibration: confidence must reflect evidence strength, causal chain completeness, alternative explanations, and missing context. A longer causal chain does not automatically imply higher confidence.
- Attribution honesty: a tooling or environment failure is not automatically an agent behavioral failure, and not every Pain requires a new principle — use the existing output fields to say which it is.
${evidenceFirstBlock}${phase35Block}${phase36Block}CRITICAL: Your ENTIRE response must be ONLY the JSON object below. Do NOT include any text before or after the JSON. Do NOT wrap the JSON in markdown code fences. Do NOT add explanatory prose. Output the raw JSON object and nothing else.

COMPLETE EXAMPLE OUTPUT (follow this exact structure):
${example}

IMPORTANT: The example above is ILLUSTRATIVE ONLY. Your root cause analysis MUST be based on the actual evidence in this context — do not copy the example text verbatim.

CONSTRAINTS:
- Output ONLY valid JSON — no markdown, no explanatory text, no code fences, no prose before or after
- Do NOT read files, call tools, or write to any database
- Do not emit taskId; the runner supplies it.
- rootCause MUST include category prefix: "People: ..." or "Design: ..." or "Assumption: ..." or "Tooling: ..."
- rootCauseCategory MUST match the category prefix in rootCause
- If diagnosisTarget.evidence is an empty array (length === 0) AND the conversationWindow carries
  no readable entries, you MUST NOT fabricate evidence entries.
  Output confidence < 0.3 and set ambiguityNotes to include "Insufficient evidence".
- If diagnosisTarget.evidence is empty but the conversationWindow DOES contain readable user/assistant
  turns, those turns are the recorded interaction for this pain (authorized host context).
  Cite them as evidence with sourceRef 'owner_message:<ts>' or 'agent_turn:<ts>' using the exact
  timestamps shown in the window, and calibrate confidence by the normal calibration rules —
  do not apply the insufficient-evidence cap, because the interaction is directly recorded.
- evidence: list all evidence items that support your analysis. If sourceRefs or diagnosisTarget.evidence
  were provided in the input, you MUST reference them here. Only leave empty if the input genuinely
  contains no evidence at all.
${constraints}${languageDirective}`;
}

// ── Prompt builder class ─────────────────────────────────────────────────────

/**
 * RootCausePromptBuilder — Stage A prompt builder for the split diagnostician pipeline.
 *
 * Transforms DiagnosticianContextPayload into a PromptBuildResult for the
 * Root Cause stage (Stage A). The output prompt requires the LLM to produce
 * JSON matching DiagRootCauseModelOutputSchema.
 *
 * Uses an opts-object pattern for all methods to satisfy @typescript-eslint/max-params.
 *
 * @see PRI-372
 */
export class RootCausePromptBuilder {
  private readonly adapter: SchemaPromptAdapter;
  private readonly schema: TSchema;

  constructor(opts: RootCausePromptBuilderOptions = {}) {
    this.adapter = opts.adapter ?? new DefaultSchemaPromptAdapter();
    this.schema = opts.schema ?? DiagRootCauseModelOutputSchema;
  }

  /**
   * Build the Stage A diagnostic protocol instruction.
   *
   * Contains PHASE 1 (evidence review), PHASE 2 (causal chain / 5-Whys),
   * PHASE 3 (root cause classification), and optional PHASE 3.5 (core axiom
   * grounding when coreGrounding=true).
   *
   * @see PRI-372
   */
  buildRootCauseInstruction(opts: RootCausePromptBuilderOptions = {}): string {
    return buildRootCauseProtocolInstruction({
      adapter: opts.adapter ?? this.adapter,
      schema: opts.schema ?? this.schema,
      outputLanguage: opts.outputLanguage,
      coreGrounding: opts.coreGrounding,
      intentGrounding: opts.intentGrounding,
      evidenceFirstAttribution: opts.evidenceFirstAttribution,
      // PRI-844 review fix (P1): the wrapper must forward the correction —
      // dropping it here silently disabled PHASE 1.5 on the production
      // buildPrompt() path while the standalone-function tests stayed green.
      correctionEvidence: opts.correctionEvidence,
      // SPEC §11: the wrapper must forward the anchor too — dropping it here
      // silently removed the ANCHOR block on the production buildPrompt() path
      // while standalone-function tests stayed green (same class as PRI-844).
      anchor: opts.anchor,
      decisionChainEvidence: opts.decisionChainEvidence,
    });
  }

  /**
   * Build the full prompt for Stage A.
   *
   * Transforms DiagnosticianContextPayload into a PromptBuildResult containing
   * the JSON message to pass as the --message argument to the LLM agent.
   *
   * Per DPB-02: Output is ONLY JSON — no markdown, no file ops, no tool calls.
   * Per DPB-05: This method only builds the prompt; it does NOT commit to PD database.
   * Per DPB-07 (as revised by PRI-633): the base-layer systemPrompt (role +
   * protocol) is returned separately; the profile's configured systemPrompt
   * remains the append layer owned by the agent profile.
   *
   * @see PRI-372
   */
  buildPrompt(
    payload: DiagnosticianContextPayload,
    opts: BuildPromptOptions = {},
  ): PromptBuildResult {
    const limits = opts.limits ?? DEFAULT_PROMPT_BUILDER_LIMITS;
    const { outputLanguage, coreGrounding, intentGrounding, intentDoc, evidenceFirstAttribution } = opts;

    const truncationWarnings: string[] = [];

    // DPB-04: Apply truncation to conversationWindow to prevent token overflow
    const rawWindow = summarizeConversationWindow(payload.conversationWindow);
    const pinnedReply = payload.diagnosisTarget?.hostKind === 'openclaw'
      && payload.diagnosisTarget.source === 'user_correction'
      && payload.diagnosisTarget.correctionEvidence?.referencesAssistantTurnId !== undefined;
    const windowEntries = pinnedReply && limits.maxConversationEntries > 0
      ? rawWindow.slice(-limits.maxConversationEntries) : rawWindow.slice(0, limits.maxConversationEntries);
    if (rawWindow.length > limits.maxConversationEntries) {
      truncationWarnings.push(
        `conversationWindow truncated from ${rawWindow.length} to ${limits.maxConversationEntries} entries`,
      );
    }

    // Truncate individual entry text
    const conversationWindow = windowEntries.map((entry) => {
      if (entry.text && entry.text.length > limits.maxEntryTextChars) {
        return {
          ...entry,
          text: entry.text.slice(0, limits.maxEntryTextChars) + '...[truncated]',
        };
      }
      return entry;
    });

    // Build compact context — replace conversationWindow with truncated version
    const compactContext: DiagnosticianContextPayload = {
      ...payload,
      conversationWindow,
    };

    const diagnosticInstruction = this.buildRootCauseInstruction({
      outputLanguage,
      coreGrounding,
      intentGrounding,
      evidenceFirstAttribution,
      // PRI-844: the Owner's verbatim correction rides in the diagnosis
      // target; when present the instruction gains the PHASE 1.5 block.
      correctionEvidence: payload.diagnosisTarget?.correctionEvidence,
      // SPEC §11: the submitted anchor is the deviation reference; absent on
      // pre-anchor records (no block, no invention).
      anchor: payload.diagnosisTarget?.anchor,
      decisionChainEvidence: payload.decisionChainEvidence,
    });

    // DPB-04: Explicit top-level fields at the prompt level
    // PRI-468: Only include `intentDoc` when intentGrounding is on AND a doc
    // was successfully read. When absent, the prompt is byte-identical to
    // the pre-PRI-468 prompt (EP-03: no silent fallback).
    // PRI-633: the diagnostic instruction is the base-layer systemPrompt and
    // no longer rides inside the message payload.
    const promptInput: PromptInput = {
      taskId: payload.taskId,
      contextHash: payload.contextHash,
      diagnosisTarget: payload.diagnosisTarget,
      conversationWindow,
      sourceRefs: payload.sourceRefs,
      context: compactContext,
      ...(truncationWarnings.length > 0 ? { truncationWarnings } : {}),
      ...(intentGrounding && intentDoc ? { intentDoc } : {}),
    };

    // DPB-02: Output is ONLY JSON — no markdown, no file ops, no tool calls
    let message = JSON.stringify(promptInput);

    // PRI-633 review fix (P1): the instruction no longer rides in the message,
    // so the overflow budget must bound the ACTUAL payload. Shrink the most
    // compressible payload part — drop conversationWindow entries from the
    // oldest end for pinned replies, otherwise the tail (consistent with the
    // slice above) from BOTH the top-level field and the nested context copy
    // until the serialized message fits. The systemPrompt is an independent
    // channel and stays byte-intact. If even an empty window cannot fit
    // (non-window fields alone exceed the limit), ship with an honest
    // truncation warning instead of failing silently.
    if (message.length > limits.maxMessageChars) {
      let entries = [...conversationWindow];
      let dropped = 0;
      const serializeWithOverflowWarning = (droppedCount: number): string => {
        promptInput.conversationWindow = entries;
        promptInput.context = { ...compactContext, conversationWindow: entries };
        promptInput.truncationWarnings = [
          ...truncationWarnings,
          droppedCount > 0
            ? `payload truncated due to size (dropped ${droppedCount} conversationWindow entries; limit ${limits.maxMessageChars} chars)`
            : `payload exceeds maxMessageChars (${message.length} > ${limits.maxMessageChars} chars); no conversationWindow entries left to drop`,
        ];
        return JSON.stringify(promptInput);
      };
      do {
        if (entries.length > 0) {
          entries = pinnedReply ? entries.slice(1) : entries.slice(0, -1);
          dropped += 1;
        }
        message = serializeWithOverflowWarning(dropped);
      } while (entries.length > 0 && message.length > limits.maxMessageChars);
    }

    return { message, promptInput, systemPrompt: diagnosticInstruction };
  }
}
