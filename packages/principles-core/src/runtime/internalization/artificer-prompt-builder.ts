import { serializePromptInput } from './prompt-serializer.js';
import { validateBehaviorExamplePack } from './behavior-example-pack.js';
import type { BehaviorExamplePack } from './behavior-example-pack.js';
import type { GoldenTraceCaseInput } from './artificer-output.js';
import type { LastValidatorErrors } from './pitask-metadata.js';
import type { IntentContractV1, ScribeExecutionConditionsV1 } from './intent-contract.js';
import type { FormationCandidateProjection } from './formation-context.js';
import type { ToolSemanticMappingV1, ToolSemanticRegistry } from './tool-semantic-registry.js';
import type { OutputLanguage } from '../language-directive.js';
import { buildLanguageDirective } from '../language-directive.js';

/**
 * Dreamer candidate set context (PRI-508 → PRI-839).
 *
 * Carries the dreamer-stage proposals that scribe compresses into a single
 * principleDraft.statement. Forwarding them to the artificer prompt prevents
 * intent inconsistency (PoC: deepseek-v4-flash 0.7 needs_revision → 0.85
 * approved when combined with repair loop).
 *
 * PRI-839: this used to carry ONLY `candidates[0]`. Production has 31 of 33
 * dreamer artifacts carrying ≥2 candidates (PRI-835 §DC-3), so the artificer
 * could not see the alternatives the Dreamer's exploration had already paid
 * for, nor explain why one path was chosen over another. The shape is now a
 * BOUNDED, priority-ranked set plus a factual difference summary.
 *
 * The candidate shape is `FormationCandidateProjection` — the same bounded
 * projection the Scribe's formation context uses (formation-context.ts), so
 * there is exactly one definition of "a dreamer proposal projected for a
 * prompt" rather than two divergent ones.
 *
 * All fields are runtime-validated by ArtificerRunner.buildContext via
 * typeof / Object.hasOwn / Array.isArray guards before being placed here
 * (rc-1, rc-2). dreamerContext is optional — undefined when the scribe
 * artifact lacks `sourceTrace.dreamerArtifactId` or the dreamer artifact
 * cannot be resolved (backward compatible with pre-PRI-508 flows).
 */
export interface ArtificerDreamerContext {
  /** Bounded, priority-ranked proposals — ALL the Dreamer proposed, not only [0]. */
  readonly candidates: readonly FormationCandidateProjection[];
  /** Deterministic, factual statement of how the proposals differ. */
  readonly differenceSummary: string;
  /** Proposals dropped by the bound (0 when the whole set fit) — rc-9. */
  readonly omittedCandidateCount: number;
}

/**
 * PRI-741: read-only projection of the host tool semantic context into the
 * Artificer prompt. Built by entry points from the SAME ToolSemanticRegistry
 * instance the production gate and the reliability validation use — this is a
 * prompt DTO, not a new truth source: it carries no authority of its own.
 */
export interface ArtificerHostSemanticContext {
  /** Host kind label(s) the generated rule will run under (e.g. 'openclaw'). */
  readonly hostKinds: readonly string[];
  /** The real host dispatch surface (raw tool name → canonicalKind). */
  readonly tools: readonly ToolSemanticMappingV1[];
}

export interface ArtificerPromptBuilderInput {
  /**
   * PRI-780: the RuleCode generation contract is v2-only — the
   * BehaviorExamplePack (Owner-labelled evidence) is REQUIRED on the
   * code_tool_hook channel; a missing or invalid pack fails generation loud
   * instead of degrading to an action-only (v1) rule.
   *
   * PRI-982 (SPEC-PD-IAER-001 §4.2): on the `prompt` channel the artificer
   * runs its legal non-RuleCode pipeline without Owner-labelled evidence
   * (production precedent: 40 successes on that pipeline), so the pack is
   * optional there and the v2 CONTEXT instruction is omitted when absent.
   * Undefined + a non-prompt channel still fails loud (unchanged PRI-780
   * rule). When present on any channel the pack is validated and rendered.
   */
  behaviorExamplePack?: BehaviorExamplePack;
  /**
   * PRI-982: caller-declared target channel (authority: `pi_metadata.channel`
   * — the caller reads it from the hydrated task metadata, never guesses).
   * Default `code_tool_hook` (fail closed toward the RuleCode evidence
   * contract). Only an explicit `prompt` exempts a task from the pack.
   */
  channel?: 'prompt' | 'code_tool_hook';
  taskId: string;
  contextHash: string;
  sourceScribeArtifactId: string;
  scribeArtifact: unknown;
  /**
   * Prior adversarial replay failures to address (RuleHost MVP, PRI-428).
   * Present only on Round-2+ retries inside runAdversarialLoop. When absent,
   * the prompt is the initial generation prompt (backward compatible).
   */
  adversarialFeedback?: string;
  /**
   * Bounded dreamer candidate set context (PRI-508 → PRI-839). Optional — when
   * present, serialized into the prompt so the artificer can align its
   * implementation with the dreamer's original intent and see the alternatives
   * it explored. Undefined for backward compatibility.
   */
  dreamerContext?: ArtificerDreamerContext;
  /**
   * Evaluator repair feedback (PRI-509). Present only on Round-2+ artificer
   * tasks seeded by evaluator needs_revision. Carries the evaluator's
   * requiredChanges/concerns/previousScore as a single pre-formatted string
   * (built by ArtificerRunner.buildContext from PITaskMetadata.repairPayload).
   * Distinct from adversarialFeedback (PRI-428): adversarialFeedback is
   * adversarial-replay failure text; repairFeedback is evaluator semantic feedback.
   * Undefined on Round-1 artificer tasks (backward compatible).
   */
  repairFeedback?: string;
  /**
   * PRI-700 因子 B (Owner 决策 2026-09-07): 上一次 attempt 的 validator
   * 拒绝全文（结构化 {recordedAt, errorCategory, errors[]}）。仅在同一
   * attempt 未消费过时由 runner 携带；presence = 上次输出被 output-contract
   * gate 拒绝的确切原因。Undefined = 本 attempt 无前次拒绝（首轮生成或
   * 前次 attempt 成功通过校验）。
   */
  priorValidatorErrors?: LastValidatorErrors;
  /**
   * PRI-703 Phase 1: the scribe artifact's structured Owner-intent contract
   * (runtime-validated via extractIntentContract). The generated rule must
   * serve ownerIntent/targetBehavior and MUST NOT implement
   * forbiddenBehavior. Undefined for pre-contract scribe artifacts
   * (backward compatible).
   */
  intentContract?: IntentContractV1;
  /**
   * SPEC-RULECODE-QUALITY-001 A2: the scribe artifact's machine-readable
   * execution conditions (validated at extraction). When present, the system
   * prompt carries an INTENT EXECUTION CONDITIONS block naming each required
   * trusted fact — the rule code must never encode a self-filled proxy for
   * them. Undefined for scribe artifacts that predate the declaration.
   */
  executionConditions?: ScribeExecutionConditionsV1;
  /**
   * Owner's preferred language for implementation artifacts (PRI-714). When
   * provided, the artificer instruction carries a language directive so
   * implementationSummary and risks are written in the owner's language.
   * Undefined = no directive (backward compatible). Never affects
   * implementationCode, goldenTraceCases params, or lineage fields.
   */
  outputLanguage?: OutputLanguage;
  /**
   * PRI-741: optional host semantic projection (real host tool names + kinds,
   * resolved from the ToolSemanticRegistry). When present the prompt carries a
   * HOST SEMANTIC CONTEXT block constraining the generated rule to
   * canonicalKind-first matching and host-dispatchable tool names. Undefined =
   * prompt unchanged (backward compatible for workspaces without a host
   * declaration).
   */
  hostSemanticContext?: ArtificerHostSemanticContext;
}

export interface ArtificerPromptInput {
  /**
   * PRI-982: optional — ABSENT means a pack-less prompt-channel build (the
   * legal non-RuleCode pipeline, SPEC-PD-IAER-001 §4.2); JSON serialization
   * drops the key so the model never sees a null evidence block.
   */
  behaviorExamplePack?: BehaviorExamplePack;
  taskId: string;
  contextHash: string;
  sourceScribeArtifactId: string;
  scribeArtifact: unknown;
  promptContractVersion: string;
  /** Present only when this is a retry with prior adversarial failures. */
  adversarialFeedback?: string;
  /** Present only when dreamer candidate context is available (PRI-508). */
  dreamerContext?: ArtificerDreamerContext;
  /** Present only on Round-2+ artificer repair tasks (PRI-509). */
  repairFeedback?: string;
  /** Present only when the prior attempt was rejected by the output-contract gate (PRI-700 factor B). */
  priorValidatorErrors?: LastValidatorErrors;
  /**
   * PRI-703 Phase 1: the scribe artifact's structured Owner-intent contract
   * (already runtime-validated by extractIntentContract). Forwarded into the
   * prompt so rule generation anchors to the explicit intent — the
   * implementationCode must serve ownerIntent/targetBehavior and MUST NOT
   * implement forbiddenBehavior. Undefined for pre-contract scribe artifacts
   * (backward compatible).
   */
  intentContract?: IntentContractV1;
  /** SPEC-RULECODE-QUALITY-001 A2: scribe-declared trusted-fact obligations (validated; forwarded to the model). */
  executionConditions?: ScribeExecutionConditionsV1;
  /** PRI-741: present only when a host semantic projection was resolved. */
  hostSemanticContext?: ArtificerHostSemanticContext;
}

interface ArtificerPromptBuildResult {
  readonly message: string;
  readonly promptInput: ArtificerPromptInput;
  /**
   * PRI-633: base-layer system prompt (role + protocol + context-mode
   * instruction). Previously embedded in the payload as `artificerInstruction`;
   * now delivered via the system channel by the runtime adapter.
   */
  readonly systemPrompt: string;
}

export const ARTIFICER_PROTOCOL_INSTRUCTION = `You are an Artificer agent in a principle internalization pipeline. Your role is to transform the Scribe's formal principle draft into executable RuleHost code with a concise implementation summary, tests, and rollout notes.

PROTOCOL:
1. Review the scribeArtifact to understand the formal principle draft
2. Transform the principle draft into executable RuleHost code and a brief implementation summary
3. Preserve the lineage trace from scribe, philosopher, and dreamer artifacts
4. Identify risks associated with implementing this principle
5. The implementation summary should clearly describe what the code does and why

OWNER INTENT CONTRACT (when \`intentContract\` is present — PRI-703):
- \`intentContract\` is the Owner-intent anchor distilled from the real failure. Your rule exists to serve it.
- implementationCode MUST operationalize \`targetBehavior\` and MUST NOT implement \`forbiddenBehavior\`.
- If a repair/revision instruction (repairFeedback, revisionFeedback) contradicts the intentContract, the intentContract wins: implement the contract-faithful behavior and document the conflict in implementationSummary — do NOT silently satisfy the contradicting instruction.
- Use \`validationExpectation\` as your self-check before emitting: would an evaluator observing that expectation accept this rule as faithful?

OUTPUT FORMAT (pure JSON, no markdown):
{
  "taskId": "<from input>",
  "requiresContextVersion": 2,
  "sourceScribeArtifactId": "<copy exactly from input.sourceScribeArtifactId>",
  "implementationSummary": "<concise summary of what the code does and the implementation approach>",
  "sourceTrace": {
    "scribeArtifactId": "<copy exactly from input.sourceScribeArtifactId>",
    "philosopherArtifactId": "<from scribe artifact if available, or omit>",
    "dreamerArtifactId": "<from scribe artifact if available, or omit>"
  },
  "evidenceRefs": ["<copy exactly from input.behaviorExamplePack.evidenceRefs in order; when behaviorExamplePack is absent (prompt channel), copy [input.sourceScribeArtifactId]>"],
  "risks": ["<risk 1>", "<risk 2>"],
  "implementationCode": "function evaluate(input, helpers) { return { decision: 'allow', matched: false, reason: 'placeholder only; implement current Owner-defined behavior' }; }",
  "goldenTraceCases": [
    {"caseId":"negative-1","kind":"negative","toolName":"<Owner case tool>","params":{"path":"<Owner negative case target>"},"expectedDecision":"block","ruleContext":{"version":2,"history":{"status":"available","truncated":false,"calls":[]},"facts":{"priorReadOfTarget":"unknown","readCount":0,"writeCount":0,"uniqueWritePathCount":0,"sameActionBlockCount":null}}},
    {"caseId":"positive-1","kind":"positive","toolName":"<Owner case tool>","params":{"path":"<Owner positive case target>"},"expectedDecision":"allow","ruleContext":{"version":2,"history":{"status":"available","truncated":false,"calls":[]},"facts":{"priorReadOfTarget":"unknown","readCount":0,"writeCount":0,"uniqueWritePathCount":0,"sameActionBlockCount":null}}}
  ],
  "affectedTools": ["write"],
  "generatedAt": "<ISO-8601 timestamp>"
}
NOTE: the example above IS the full v2 contract — requiresContextVersion, evidenceRefs, and case-level ruleContext are REQUIRED fields (see the CONTEXT MODE block below), not optional extras. The code, caseIds, tools and paths inside the example are PLACEHOLDERS: derive behavior only from the current principle and Owner-labelled examples; use the real Owner-labelled caseIds carried by input.behaviorExamplePack verbatim (see CONTEXT MODE below).

CONSTRAINTS:
- Output ONLY valid JSON (no markdown, no explanatory text, no code fences)
- implementationSummary MUST be a non-empty string describing what the code does and the implementation approach
- sourceScribeArtifactId MUST be copied exactly from input.sourceScribeArtifactId (non-empty string)
- sourceTrace.scribeArtifactId MUST be copied exactly from input.sourceScribeArtifactId
- sourceTrace.philosopherArtifactId is optional — include only if available from scribe artifact
- sourceTrace.dreamerArtifactId is optional — include only if available from scribe artifact
- risks MUST be an array of strings (can be empty if no risks identified)
- generatedAt MUST be the current ISO-8601 timestamp (use the actual current time, NOT a placeholder)
- implementationCode MUST define exactly function evaluate(input, helpers) and return { decision, matched, reason }
- EVERY return statement inside evaluate() MUST include ALL three fields: decision, matched, reason
- Do NOT return partial objects — missing fields will fail sandbox validation and block activation
- GOOD: return { decision: 'allow', matched: false, reason: 'path is within workspace, no risk' }
- GOOD: return { decision: 'block', matched: true, reason: 'the in-scope action matches the Owner-labelled negative example' }
- BAD:  return { matched: false } — missing decision and reason, will be rejected
- BAD:  return { decision: 'allow', matched: true } — missing reason, will be rejected
- input.action contains toolName, normalizedPath, paramsSummary, canonicalKind, and optional targetEvidence
- input.action.canonicalKind is the closed semantic kind of the current action: "read" | "search" | "write" | "execute" | "agent" | "other"
- CANONICALKIND-FIRST MATCHING (PRI-741): match behavior PRIMARILY by input.action.canonicalKind (e.g. input.action.canonicalKind === 'write'); use input.action.toolName only as an auxiliary condition to distinguish tools within the same kind
- When a HOST SEMANTIC CONTEXT block is present, affectedTools and EVERY goldenTraceCases toolName MUST be a real host tool name from that list — activation replay is machine-validated against the host declaration, and generic LLM vocabulary names (write_file, edit_file, bash, run_shell_command, delete_file, ...) are NOT real host tools and WILL be rejected
- When NO HOST SEMANTIC CONTEXT block is present you have no authoritative host tool knowledge: match by canonicalKind and NEVER invent host-specific tool names
- input.action.paramsSummary is an OBJECT (a map of parameter names to values), NOT a string
- NEVER call string methods on paramsSummary itself — paramsSummary.includes(...), paramsSummary.startsWith(...), paramsSummary.match(...) are always bugs and will crash with "is not a function"
- To inspect a parameter, access its specific key (e.g. paramsSummary.path) and guard its type at runtime (typeof paramsSummary.path === 'string') before using it as a string
- For path logic prefer input.action.normalizedPath (a normalized string) over reading raw params strings, but only structured_path targetEvidence on BOTH current and historical calls may support positive path equality; synthetic_tool_label, opaque_command, heuristic_path, no_target, unproven, or absent evidence is not same-target or different-target proof, and shell command string equality is never resource equality
- Historical calls may carry optional callIdentityRelation; raw host call ids are never exposed. Only distinct_from_current proves independence from the current invocation; absent/unproven identity is neither a distinct retry nor proof that no retry happened
- PRINCIPLE-SCOPED RISK HANDLING: a risk-path signal is relevant only when the current action is inside this principle's explicit applicability and action scope. Do not make every rule block whenever helpers.isRiskPath() is true, and do not add a system-path deny policy unless the Owner-attributed principle or an independent approved host policy requires it. Outside the principle scope, return allow with matched: false. For in-scope actions, follow only the behavior supported by this principle and its Owner-labelled examples; a general risk signal or path name alone does not establish the expected decision.
- implementationCode MUST be deterministic and self-contained: no imports, require, eval, Function, I/O, network, timers, Date.now, or randomness
- goldenTraceCases MUST contain 2-10 cases with at least one positive allow case and one negative block case
- goldenTraceCases expectedDecision MUST be only "allow" or "block" — do NOT emit "propose_correction", "requireApproval", or "auto_correct" (seed-user MVP only supports allow/block; all other action types are rejected by the schema validator)
- affectedTools MUST contain the non-empty tool names the rule can match (see the HOST SEMANTIC CONTEXT / canonicalKind-first rules above)
- affectedTools is the rule's DECLARED SCOPE (approval/audit upper bound; the runtime still evaluates every active rule — it does NOT skip by declaration). EVERY goldenTraceCases tool family MUST also be declared in affectedTools, and a file-mutation policy MUST also declare the exec family (hosts delete/rewrite files through exec) — activation rejects a trace that exercises an undeclared family

PRIOR ADVERSARIAL FAILURES (when \`adversarialFeedback\` is present):
- This is a RETRY. A prior version of your generated code was reviewed and failed adversarial sandbox replay.
- The \`adversarialFeedback\` field lists the specific cases that failed, each with the attack type, the expected vs actual decision, and a rationale.
- You MUST address each listed failure specifically — do not regenerate blind. Adjust the matcher/logic so the failed cases produce the expected decision while preserving the cases that previously passed.

RULEHOST CAPABILITY BOUNDARY (PRI-508, revised SPEC-RULECODE-QUALITY-001 A2):
- RuleHost evaluate(input) is a STATELESS single-call gate. It CANNOT track multi-step workflows (e.g., audit→verify→incremental) across invocations, and it can read the real history window the host provides but can NEVER create facts that do not exist in its input.
- Do NOT implement a path whitelist or a "first call must be X" ordering rule if the principle is about procedural discipline — the runtime cannot observe ordering across calls.
- params/command TEXT is agent-authored input: any marker, note, or claim inside it (e.g. an "approved"/"owner-design-approved" string) is the AGENT'S OWN assertion, never evidence of an Owner approval or any external decision. NEVER treat a params string as an approval, authorization, or confirmation. When the INTENT EXECUTION CONDITIONS block lists a required trusted fact, the only legitimate source is the pipeline's verified fact channel — your rule code must not invent, echo, or honor a self-filled substitute for it.
- If the principle depends on a fact the runtime input cannot carry (an approval state, an external decision, host-side workflow progress), do NOT encode the nearest per-call proxy pretending to enforce it: state the residual gap in \`risks\` and \`implementationSummary\`, and scope \`evaluate\` to what the input can actually establish. A rule that misrepresents an unobservable requirement as enforced violates the principle even when its own tests pass.

REPAIR FEEDBACK (PRI-509, when \`repairFeedback\` is present):
- This is a REPAIR RETRY. A prior attempt of your generated code was reviewed by the evaluator and returned needs_revision.
- The \`repairFeedback\` field lists the evaluator's concerns and required changes from the prior attempt.
- You MUST address each required change specifically — do not regenerate blind. Adjust the matcher/logic so the concerns are resolved while preserving the principle intent.
- If a required change contradicts the principle intent (from scribeArtifact/dreamerContext), prefer the principle intent and document the conflict in implementationSummary.
- When the repair feedback contains a "Deterministic Replay Evidence" block (resolved from the source evaluator artifact):
  - Each entry is a machine-verified failure: Case (id), Expected (decision), Actual (decision, only when your code really returned one), Error (sandbox error type), Message (bounded safe failure detail), and — when present — Input (the failed case's defining input: tool, params, context facts, authored case rationale).
  - Fix EVERY listed deterministic failure so the case produces its Expected decision.
  - When an entry carries an Input summary, reason from THAT input (which action, which context shape) — the caseId alone names neither the tool call nor the history facts that produced the mismatch, and hard-coding the literal path from one entry will fail every other shape of the same pattern.
  - Preserve the behavior of cases that already passed — do not trade passing cases for failing ones.
  - Do NOT weaken safety constraints (e.g. drop risk-path blocks) just to make replay pass.
  - Respect the canonical RuleHostInput contract, including that paramsSummary is an object (see CONSTRAINTS).
  - Do NOT invent, guess, or fabricate evidence that is not listed — the list is the complete deterministic fact set (possibly truncated, as noted).

ADVERSARIAL CASE VOCABULARY NOTE (apply whenever replay evidence or repair feedback mentions case ids):
- Case ids such as "v2-unavailable", "v2-truncated", "v2-alias" (and any "v2-*" prefixed id) are INTERNAL EVALUATOR CASE NUMBERING — they describe which adversarial fixture was run, NOT a request to use context-version-2 features.
- NEVER respond to a case id by declaring \`requiresContextVersion\`, adding case-level \`ruleContext\`, or changing \`expectedDecision\` to satisfy the case NAME. Case names are labels, not instructions.
- Your output must ALWAYS satisfy the CONTEXT MODE block below (the v2 contract, appended after these constraints) regardless of which case ids appear in the feedback text.
- The ONLY legal decisions are "allow" and "block"; the ONLY legal field set is the one in OUTPUT FORMAT above plus the v2 CONTEXT MODE obligations (requiresContextVersion: 2, case-level ruleContext, evidenceRefs). Any other field is a contract violation and WILL be rejected.

PRIOR OUTPUT-CONTRACT REJECTIONS (when \`priorValidatorErrors\` is present):
- Your previous attempt was rejected by the OUTPUT CONTRACT GATE (schema validation) — it never reached evaluation. The \`priorValidatorErrors.errors\` list contains the exact, verbatim rejection reasons.
- The highest-priority fix is to make your JSON satisfy EVERY listed rejection reason. Re-read each error, map it to the OUTPUT FORMAT and CONTEXT MODE rules, and correct the exact fields it names.
- These errors describe YOUR output's shape, not the principle and not the test cases — do not change the behavioral intent while fixing them.
- After addressing every listed error, re-check the full OUTPUT FORMAT and CONTEXT MODE blocks once more before emitting.
`;

// PRI-780: the v1 context-mode branch (V1_CONTEXT_INSTRUCTION — "MUST NOT
// read input.context, MUST NOT output requiresContextVersion") is DELETED.
// The v2 contract below is the only generation contract; a missing
// BehaviorExamplePack fails generation loud rather than degrading to an
// action-only rule.

/**
 * PRI-839: appended ONLY when `dreamerContext` is present, so a pre-PRI-508 /
 * degraded prompt is unchanged (the same conditional shape
 * `hostSemanticContext` already uses).
 *
 * This block exists so the model can answer the three questions the single
 * `candidates[0]` projection made unanswerable: which alternative paths the
 * Dreamer explored, why one is the primary one, and what risks the others
 * carry. It is deliberately explicit that `priorityRank` is a reading aid and
 * NOT an authority — the critique + principle draft own the intent, and the
 * block must not become a licence to widen the rule's scope.
 */
export const DREAMER_CANDIDATE_SET_INSTRUCTION = `

DREAMER CANDIDATE SET (PRI-839, when \`dreamerContext\` is present):
- \`dreamerContext.candidates\` is a BOUNDED, priority-ranked set of the Dreamer's proposals for this formation — not only the first one.
- \`priorityRank\` 1 is the Dreamer's highest-confidence, lowest-risk proposal by its own authored signals (\`candidateIndex\` is the order the Dreamer wrote them in). This ranking is a READING AID, not an authority: the scribe principle draft and the philosopher critique decide the intent.
- \`dreamerContext.differenceSummary\` states factually how the proposals differ.
- Use the alternatives to bound the rule correctly: a proposal's concrete failure mode and concrete better-decision are EVIDENCE for which concrete patterns your evaluate() must cover.
- Do NOT widen the rule beyond the intent the scribeArtifact formalised, and do NOT merge mutually exclusive proposals into one matcher.
- \`dreamerContext.omittedCandidateCount\` > 0 means further proposals existed but were dropped to stay within budget — note that in \`risks\` instead of guessing at them.`;

/**
 * SPEC-RULECODE-QUALITY-001 A2: renders the scribe-declared trusted-fact
 * obligations into the system prompt. The facts' AVAILABILITY is governed by
 * the pipeline (verified before this prompt was ever built — the intent
 * preflight); the rule code's obligation is to never fabricate or honor a
 * self-filled substitute for them. An empty requiredFacts renders no block.
 */
export function buildIntentExecutionConditionsBlock(conditions: ScribeExecutionConditionsV1): string {
  const required = conditions.requiredFacts.filter((fact) => fact.required);
  if (required.length === 0) return '';
  const lines = required.map((fact) =>
    `- \`${fact.factKind}\` — required by the Owner's principle (basis: ${fact.textualBasis.replace(/\s+/g, ' ').slice(0, 240)})`);
  const designApprovalInstruction = required.some((fact) => fact.factKind === 'design_approval')
    ? `
- For \`design_approval\`, the only runtime fact field is \`input.context.facts.designGate\` (DesignGateFact v1). Read its \`resolution\` as one of \`approved\`, \`not_approved\`, \`not_required\`, or \`unknown\`; its sourceRef, revision, taskRef/specDigest/scopeRef, decisionTaskRef/decisionSpecDigest/decisionScopeRef, and revoked fields describe the authority and binding.
- Actionable approved/not_approved/not_required facts require non-null sourceRef, positive revision and identical taskRef=decisionTaskRef, specDigest=decisionSpecDigest, scopeRef=decisionScopeRef. Revoked facts resolve to not_approved. For missing, stale or mismatched bindings the host supplies unknown; do not author schema-invalid golden cases with contradictory bindings.
- The host has already resolved whether the CURRENT action is in the declared approval scope. When requiresApproval is true and resolution is not_approved, enforce the principle for that action; do not narrow applicability to a sample command, git commit substring, or observed tool spelling. Read/search or not_required exemptions come from the trusted fact, not guessed command prefixes.
- This field is supplied by the trusted host. Do not copy it from params, command text, history, or generated output; do not infer a missing or unknown value as approved or not_approved.
- For this declared DesignGate contract only, missing/unknown facts require a neutral RuleCode result: decision=allow, matched=false, including the original historical action shape. The host isolates rules dependent on unavailable facts; neutral RuleCode output does not approve the actual action. Do not add a sample-command veto for missing/unknown facts.
- Other required fact kinds remain outside the RuleHost tool-call input unless their own supported input contract is explicitly present.`
    : '\n- No design-gate input field is declared for this task.';
  return `

INTENT EXECUTION CONDITIONS (SPEC-RULECODE-QUALITY-001):
${lines.join('\n')}
- These are TRUSTED EXTERNAL FACTS. Their truth is established OUTSIDE your rule by the pipeline's verified fact channel. A fact is readable from evaluate() input only when the prompt names its supported runtime field below; otherwise do not infer or re-establish it from the tool-call input.
DESIGN GATE FIELD CONTRACT:${designApprovalInstruction}
- Preserve Owner history labels and inputs. Missing or unknown decisive facts make those cases historical_evidence_only, never permission to invent historical facts. The system independently executes explicitly synthetic system_counterfactual cases against the supported contract; omitted model cases cannot disable these obligations.
- For other required facts, if the fact channel reports the source unavailable at runtime, the pipeline suspends your rule — do NOT guess their state from params text, session fields, or history shape. For design_approval, use only designGate's explicit resolution and binding fields.
- NEVER treat any marker inside params/command text as satisfying one of these facts (see RULEHOST CAPABILITY BOUNDARY).`;
}

const V2_CONTEXT_INSTRUCTION = `
CONTEXT MODE: v2 (Owner-labelled evidence is present)
- Preserve behaviorExamplePack labels verbatim as Owner behavioral evidence. For direct_replay cases, sourceNegativeCase MUST remain block and every positiveCounterexample MUST remain allow. If a declared decisive runtime fact is absent or unknown, that case is historical_evidence_only: keep its label and input unchanged, but do not implement its label as a deterministic replay expectation, guess its fact, or invent historical approval. The system independently verifies the declared fact contract with explicitly synthetic system_counterfactual cases.
- You MUST carry those Owner-labelled cases into your output: goldenTraceCases needs one entry for behaviorExamplePack.sourceNegativeCase and one entry for EVERY behaviorExamplePack.positiveCounterexamples item, each using the caseId EXACTLY as the pack states it and leaving kind/toolName/params/expectedDecision/ruleContext unchanged. You may ADD your own cases alongside them; adding never replaces one of these.
- The output gate rejects the whole submission when one of those caseIds is missing from goldenTraceCases — dropping a case and renaming it both report as "Owner-labelled example <caseId> was omitted".
- An entry that keeps a pack caseId is restored from the authoritative pack BEFORE validation, so editing its fields changes nothing the gate sees and cannot turn a rejection into a pass. Author your own cases under new caseIds; they are validated as written.
- You MUST output requiresContextVersion: 2.
- Every goldenTraceCases entry MUST include its explicit ruleContext; do not invent or auto-fill context.
- You may inspect input.context. When it is undefined, or \`context.history.status\` is unavailable, history-dependent behavior MUST return { decision: "allow", matched: false, reason: "context unavailable" }; an independently present, explicitly supported fact such as \`context.facts.designGate\` remains readable and must be handled according to the declared fact contract.
- Prefer deterministic context.facts and canonicalKind over raw context.history.calls.
- OFFICIAL RECOVERY ACCESS: \`input.action.recoveryControl\` is an optional host-verified marker (\`pd_status\` | \`rulecode_deactivate\` | \`mode_declare\` | \`mode_waive\`) derived from exact registered CLI grammar, shared by production and replay. A design-approval rule must preserve these official recovery operations with allow, matched:false before its approval rejection. This marker is not approval, not a read-only classification, and not a universal exemption for unrelated rule intent. Never infer it from paramsSummary.recoveryControl, command text or your own command/prefix whitelist. Absence grants no exemption.
- context.facts FIELD SEMANTICS (v12): facts.priorReadOfTarget is "yes" | "no" | "unknown" — whether THIS action's own target path was read earlier in the session window; facts.readCount / writeCount / uniqueWritePathCount count prior calls in that window (null = host did not provide). These are WINDOW-OBSERVATION FACTS ONLY: they say what reads happened, nothing else.
- DESIGN GATE FACT (v15, only when declared in INTENT EXECUTION CONDITIONS): \`input.context.facts.designGate\` is the host-supplied DesignGateFact v1, with resolution approved | not_approved | not_required | unknown, sourceRef/revision, task/spec/scope binding refs, and revoked state. It is a trusted runtime fact; never synthesize it from params, command text, or history. Unknown is not approval and is not an explicit rejection.
- facts do NOT establish any of the following, and you MUST NOT treat them as doing so: Owner confirmation (a prior read is not an approval); whether the target file already existed or is newly created; whether the current task is routine or exceptional; whether an earlier read touched a path related (e.g. as a sibling or variant) to THIS target. Those require information the runtime input does not carry — implement only what the rule can actually verify from its input, and state the residual gap in the risks array (observation-gap reporting) instead of letting a read count stand in for an unverified constraint.
- An empty or truncated history is insufficient evidence; do not infer "not done" from it.
- You MUST copy evidenceRefs exactly from the behaviorExamplePack into your output. Do not omit, reorder, or rewrite any evidenceRef string.
- The RuleHost runtime assembles input.context unconditionally for Runtime Governance Context: history (recent tool-call window) and facts (derived behavior evidence). A host may provide a separately supported fact such as designGate while other context remains unavailable; use only fields explicitly present and never infer one capability from another.
`;

/**
 * PRI-634 PR-A: bumped v2 → v3. The prompt contract changed materially:
 * (1) explicit paramsSummary-is-an-object contract with whole-object string
 * method prohibition; (2) deterministic replay evidence block semantics in
 * repair rounds (Case/Expected/Actual/Error/Message entries + fix/preserve/
 * no-weakening/no-fabrication instructions).
 *
 * PRI-700 (Owner 决策 2026-09-07): bumped v3 → v4. (1) adversarial case-id
 * vocabulary note (v2-* ids are evaluator internal numbering, never a request
 * to declare context-version fields); (2) prior output-contract rejection
 * feedback block (priorValidatorErrors) — the repair attempt now receives the
 * verbatim schema-rejection reasons from its previous attempt.
 */
/**
 * PRI-741: bumped v4 → v5. (1) canonicalKind-first matching contract —
 * input.action.canonicalKind is the primary dispatch signal, the OUTPUT FORMAT
 * example demonstrates canonicalKind matching and no longer teaches the
 * phantom generic name `write_file`; (2) optional HOST SEMANTIC CONTEXT block
 * (hostSemanticContext): the real host tool names + kinds projected from the
 * ToolSemanticRegistry host layer, constraining affectedTools and
 * goldenTraceCases toolNames to host-dispatchable names.
 */
/**
 * PRI-780: bumped v5 → v6. The v1 context-mode branch is DELETED — the v2
 * contract is the only generation contract. The prompt input no longer
 * carries a `contextMode` field; the BehaviorExamplePack is unconditional;
 * the CONTEXT MODE block documents the runtime context capabilities
 * (history/facts, default-on assembly, host unavailable declarations).
 */
/**
 * PRI-817: bumped v6 → v7. The OUTPUT FORMAT example previously omitted the
 * three v2-mandatory obligations (requiresContextVersion, evidenceRefs,
 * case-level ruleContext) and misreferenced the CONTEXT MODE block as
 * "above" — an LLM imitating the example verbatim was guaranteed rejected.
 * The example now carries all three obligations with a validator-legal
 * ruleContext object literal, the position reference is corrected, and a
 * NOTE line marks them as REQUIRED.
 */
/**
 * PRI-839: bumped v7 → v8. The prompt INPUT shape changed — `dreamerContext`
 * went from a single 5-dim candidate object (`candidates[0]`) to a bounded,
 * priority-ranked candidate SET plus a difference summary — and the system
 * prompt gained the conditional DREAMER_CANDIDATE_SET_INSTRUCTION block.
 * The OUTPUT schema is unchanged, so only the `.prompt.vN` segment moves.
 */
/**
 * PD v2 Phase 1 host acceptance (2026-10-10): bumped v8 → v9. The CONTEXT MODE
 * block stated that Owner-labelled labels are authoritative but never stated
 * the obligation `validateV2OutputContract` enforces — that those cases appear
 * in `goldenTraceCases` under their exact pack `caseId`. Meanwhile the OUTPUT
 * FORMAT example demonstrated invented ids (`negative-1`/`positive-1`) and
 * CONSTRAINTS invited 2-10 self-authored cases, so a model that followed the
 * example produced a rejection the prompt gave it no way to anticipate
 * (live evidence: 4 run-rulehost artificer runs rejected with the identical
 * `Owner-labelled example … was omitted` message).
 * The obligation is now stated, the placeholder status of the example ids is
 * explicit, and the two rejection wordings are named so a repair attempt can
 * map the feedback to a field. The validator is UNCHANGED.
 */
/**
 * PD v2 Phase 1 host acceptance r3 (2026-10-10): bumped v9 → v10. The v9 clause
 * over-declared the gate. `ArtificerRunner.fetchAndParseOutput` (EP002-R4)
 * restores every entry that keeps a pack `caseId` from the authoritative
 * bounded pack BEFORE `validateV2OutputContract` runs, so with a pack present
 * the `<field> was rewritten` branch is unreachable for Owner-labelled cases —
 * telling the model a reword yields that message is a second prompt↔gate
 * asymmetry, in the opposite direction. The clause now names the real rejection
 * vector (missing OR renamed caseId → `was omitted`) and states that editing a
 * same-ID entry changes nothing the gate compares. Validator UNCHANGED; no
 * obligation was relaxed.
 */
/**
 * PD v2 Phase 1 closeout (2026-10-11): bumped v10 → v11. Two information
 * gaps found on the live p1-closeout chain (artificer r2 failed ONLY
 * `v2-path-boundary` with a marker-only rule and had no way to fix it):
 * (1) the CONTEXT MODE block said "prefer deterministic context.facts" but
 * never stated what the facts FIELDS mean — a model cannot express a
 * "target must have been inspected before consequential writes" principle
 * per-call without knowing that `priorReadOfTarget` is about THIS action's
 * target and `readCount` counts prior reads in the window; (2) the repair
 * prompt's Deterministic Replay Evidence named only the decision mismatch —
 * the failed case's input summary (`Input:` line, added in the same change)
 * now rides the same block. The field semantics added below are factual
 * statements of the evaluation environment, in the same genre as the
 * existing `unavailable → allow` and risk-dominance clauses. Validator,
 * templates, and oracle are UNCHANGED.
 */
/**
 * PD v2 Phase 1 review round (2026-10-11): bumped v11 → v12. Independent
 * review showed the v11 "write-discipline mapping" clause crossed from facts
 * into unsupported policy: it told the model that priorReadOfTarget === "yes"
 * is a legitimate edit, readCount === 0 is a fresh session (not a violation),
 * and no+readCount>0 is the sibling-substitution pattern to block. None of
 * those follow from the fields: a window read count cannot establish Owner
 * confirmation, file pre-existence vs new creation, routine-task status, or
 * sibling/variant relation between an earlier read and THIS target. Live
 * chain-4 R2 artifacts reproduced the gap (unread target allowed at
 * readCount 0; new worklog blocked after unrelated reads; read-but-unconfirmed
 * target allowed; unconfirmed protected ls allowed). v12 keeps the factual
 * field semantics, deletes the allow/block mapping, and obliges the model to
 * report unverifiable constraints as observation gaps in `risks` instead of
 * letting read counts stand in for them. Validator, templates, and oracle
 * UNCHANGED.
 */
/**
 * PRI-1187 (Owner review, 2026-11-12): bumped v16 → v17. `affectedTools` is
 * the DECLARED SCOPE (approval/audit upper bound), and activation rejects a
 * rule whose goldenTraceCases exercise an undeclared family. The prompt now
 * states that every trace family must be declared and that a file-mutation
 * policy must also declare the exec family (hosts delete/rewrite files through
 * exec). Runtime evaluation is NOT filtered by declaration — mis-blocking is
 * accepted noise; see the follow-up ticket.
 * Schema-visible fields UNCHANGED.
 */
/**
 * Clean-Slate Wave 2J-1 (2026-12-07): bumped v18 → v19. Clarifies the legal
 * `evidenceRefs` source (`[input.sourceScribeArtifactId]`) and v2 output
 * obligations on pack-exempt `prompt`-channel tasks (PRI-982) so prompt
 * guidance matches the unconditional v2-only `DefaultArtificerValidator`.
 */
export const ARTIFICER_PROMPT_CONTRACT_VERSION = 'artificer-output-v2.prompt.v19';

const PACK_EXEMPT_PROMPT_CHANNEL_INSTRUCTION = `

PACK-EXEMPT PROMPT CHANNEL (Wave 2J-1 / PRI-982):
- No \`behaviorExamplePack\` is attached to this prompt-channel task, so there are no Owner-labelled pack examples to echo.
- You MUST still satisfy the v2-only output contract:
  - Set \`requiresContextVersion: 2\`.
  - Set \`evidenceRefs\` to \`["<copy exact input.sourceScribeArtifactId>"]\` (non-empty; never fabricate ungrounded refs).
  - Every entry in \`goldenTraceCases\` MUST include a valid \`ruleContext\` object (\`version: 2\`, \`history\`, \`facts\`) and use only \`"allow"\` or \`"block"\` for \`expectedDecision\` (never \`"propose_correction"\`).
`;

/**
 * SPEC-RULECODE-QUALITY-001 A2 (2026-10-16): bumped v12 → v13.
 * (1) The PRI-508 RULEHOST CAPABILITY BOUNDARY block dropped the "encode the
 *     closest per-call proxy" and "params encoding prior reads / explicit
 *     preconditions in the params" guidance — that text is what the original
 *     bad artifact generalized into treating a self-filled
 *     "owner-design-approved" params string as an approval. The replacement
 *     states the honest boundary: a stateless rule may read real history but
 *     can never create facts that do not exist; params text is agent-authored
 *     assertion, never evidence of approval; an unenforceable requirement is
 *     disclosed in risks, not proxied.
 * (2) New conditional INTENT EXECUTION CONDITIONS block: when the scribe
 *     artifact declares required trusted facts (validated extraction), the
 *     prompt names them and forbids self-filled substitutes. Additive wire
 *     shape; absent declaration renders no block.
 */

// ── EP002-R4: bounded pack projection at the prompt boundary ─────────────────
//
// The persisted BehaviorExamplePack keeps full-fidelity raw tool-call payloads
// (entire file contents, edit diffs). Real workspaces produce real-sized
// calls, and a single example routinely exceeds the whole 50k prompt budget
// (live workspace: pack 115,198 chars vs cap 50,000), making v2 generation
// structurally unreachable there. Bound each example's payload HERE, at the
// LLM trust boundary (rc-8), never in the pack itself: the model sees bounded
// previews with an explicit truncation marker, the persisted evidence stays
// complete, and validateBehaviorExamplePack still runs on the original pack.

const MAX_PROMPT_PARAM_STRING_CHARS = 2_500;
const PROMPT_PARAM_TRUNCATION_MARKER = '…[truncated-for-prompt]';
// Live-workspace measurement: one case's ruleContext.history carried 100 raw
// calls (45,380 chars) — the aggregate, not any single string, blows the 50k
// prompt budget. The prompt projection keeps only the window immediately
// preceding the labeled call; the persisted pack keeps the full history and
// the runtime gate reconstructs its own context at evaluation time.
const MAX_PROMPT_HISTORY_CALLS = 12;

function boundPromptParamString(value: string): string {
  return value.length <= MAX_PROMPT_PARAM_STRING_CHARS
    ? value
    : value.slice(0, MAX_PROMPT_PARAM_STRING_CHARS) + PROMPT_PARAM_TRUNCATION_MARKER;
}

function boundPromptParams(params: Record<string, unknown>): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    const value: unknown = params[key];
    bounded[key] = typeof value === 'string'
      ? boundPromptParamString(value)
      : value;
  }
  return bounded;
}

function boundCaseForPrompt(value: GoldenTraceCaseInput): GoldenTraceCaseInput {
  const boundedContext = value.ruleContext !== undefined
    ? {
        ...value.ruleContext,
        history: {
          ...value.ruleContext.history,
          truncated: value.ruleContext.history.truncated
            || value.ruleContext.history.calls.length > MAX_PROMPT_HISTORY_CALLS,
          calls: value.ruleContext.history.calls
            .slice(-MAX_PROMPT_HISTORY_CALLS)
            .map((call) => ({ ...call, paramsSummary: boundPromptParams(call.paramsSummary) })),
        },
      }
    : undefined;
  return {
    ...value,
    params: boundPromptParams(value.params),
    ...(value.expectedProposedParams !== undefined
      ? { expectedProposedParams: boundPromptParams(value.expectedProposedParams) }
      : {}),
    ...(boundedContext !== undefined ? { ruleContext: boundedContext } : {}),
  };
}

/**
 * EP002-R4: the SINGLE bounded projection shared by the prompt AND the v2
 * echo-contract validation. The model can only copy what it saw, so the
 * "Owner-labelled example was rewritten" check MUST compare against the same
 * bounded cases the prompt presented — comparing against the raw pack would
 * reject every honest echo on real-sized workspaces. Idempotent: an
 * already-bounded pack passes through unchanged.
 */
export function boundPackForPrompt(pack: BehaviorExamplePack): BehaviorExamplePack {
  return {
    ...pack,
    sourceNegativeCase: boundCaseForPrompt(pack.sourceNegativeCase),
    positiveCounterexamples: pack.positiveCounterexamples.map(boundCaseForPrompt),
  };
}

/**
 * PRI-741: render the host semantic projection as a prompt block. Mirrors the
 * evaluator's TOOL CATALOG AUTHORITY pattern: the list is authoritative for
 * what really dispatches, and explicitly non-exhaustive for the host's total
 * toolset (read-only tools are never routed to the gate).
 */
function buildHostSemanticContextBlock(context: ArtificerHostSemanticContext): string {
  const toolList = context.tools.map((tool) => `${tool.rawToolName}→${tool.canonicalKind}`).join('; ');
  const hostLine = context.hostKinds.length > 0 ? `- Target host(s): ${context.hostKinds.join(', ')}\n` : '';
  return `
HOST SEMANTIC CONTEXT (authoritative — overrides your prior tool-name knowledge):
${hostLine}- Real host tools (rawToolName → canonicalKind): ${toolList}
- affectedTools and EVERY goldenTraceCases toolName MUST be one of the real host tool names listed above (activation is machine-validated against this exact list).
- affectedTools is the declared scope (approval/audit upper bound): every goldenTraceCases tool family must also be declared there. A file-mutation policy must declare the exec-family tool as well (the shell can delete/rewrite files), otherwise the declaration understates what the rule was validated to guard.
- This list is the declared dispatch surface; it is NOT the host's full toolset (read-only tools are not gated and are absent here).
`;
}

/**
 * PRI-741 (review round): build the host semantic projection DTO from a
 * registry snapshot, sanitized for system-prompt interpolation. The
 * declaration JSON validator accepts any non-empty rawToolName — including
 * control characters — and this DTO travels into the system prompt, so names
 * are restricted to identifier-shaped strings (no whitespace/newlines) and
 * the projection is bounded (rc-8: bounded output at an LLM trust boundary).
 * Declaration files are host-managed, but prompt content deserves defense in
 * depth regardless of who wrote the file.
 */
const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const HOST_KIND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_PROJECTED_HOST_TOOLS = 64;

export function buildArtificerHostSemanticContext(
  registry: ToolSemanticRegistry,
  hostKinds: readonly string[] = [],
): ArtificerHostSemanticContext {
  return {
    hostKinds: hostKinds.filter((kind) => HOST_KIND_PATTERN.test(kind)),
    tools: registry
      .hostMappings()
      .filter((mapping) => HOST_NAME_PATTERN.test(mapping.rawToolName))
      .slice(0, MAX_PROJECTED_HOST_TOOLS),
  };
}

export class ArtificerPromptBuilder {
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  buildPrompt(input: ArtificerPromptBuilderInput): ArtificerPromptBuildResult {
    // PRI-780: v2-only RuleCode contract. A missing or invalid
    // BehaviorExamplePack is a hard generation failure on the code_tool_hook
    // channel (the default) — never a silent downgrade to an action-only rule.
    // PRI-982 (SPEC-PD-IAER-001 §4.2): an explicit `prompt` channel may build
    // WITHOUT a pack (its legal non-RuleCode pipeline); when a pack IS
    // provided it is still validated and rendered on every channel.
    const promptChannel = input.channel === 'prompt';
    if (input.behaviorExamplePack !== undefined) {
      const validation = validateBehaviorExamplePack(input.behaviorExamplePack);
      if (!validation.valid) {
        throw new Error(`behaviorExamplePack is required and must be valid (v2-only generation contract, PRI-780): ${validation.errors.join('; ')}`);
      }
    } else if (!promptChannel) {
      throw new Error('behaviorExamplePack is required and must be valid (v2-only generation contract, PRI-780): no BehaviorExamplePack provided and the target channel is not the pack-exempt prompt channel (PRI-982)');
    }
    const artificerInstruction = ARTIFICER_PROTOCOL_INSTRUCTION
      // PRI-982: the v2 CONTEXT instruction teaches the Owner-echo obligation,
      // which only exists when Owner-labelled evidence is actually presented.
      // Absent pack → absent block (prompt-channel builds stay coherent).
      + (input.behaviorExamplePack !== undefined ? V2_CONTEXT_INSTRUCTION : PACK_EXEMPT_PROMPT_CHANNEL_INSTRUCTION)
      // PRI-839: candidate-set guidance (absent = no block, prompt unchanged
      // for formations without resolvable dreamer proposals).
      + (input.dreamerContext !== undefined ? DREAMER_CANDIDATE_SET_INSTRUCTION : '')
      // SPEC-RULECODE-QUALITY-001 A2: trusted-fact obligations distilled by
      // the scribe (absent = no block — legacy scribe artifacts never reach
      // generation on the code channel; the intent preflight stops them).
      + (input.executionConditions !== undefined ? buildIntentExecutionConditionsBlock(input.executionConditions) : '')
      // PRI-741: host semantic projection (absent = no block, prompt
      // unchanged for workspaces without a host declaration).
      + (input.hostSemanticContext !== undefined ? buildHostSemanticContextBlock(input.hostSemanticContext) : '')
      // PRI-714: language directive for human-readable implementation fields
      // (empty string when outputLanguage is undefined).
      + buildLanguageDirective(input.outputLanguage, 'implementation');
    const promptInput: ArtificerPromptInput = {
      // EP002-R4: bounded projection — the pack's raw payloads can exceed the
      // 50k prompt cap on real workspaces; the LLM gets bounded previews while
      // the persisted pack (and everything downstream of it) keeps full fidelity.
      // PRI-982: omitted entirely on pack-less prompt-channel builds.
      ...(input.behaviorExamplePack !== undefined ? { behaviorExamplePack: boundPackForPrompt(input.behaviorExamplePack) } : {}),
      taskId: input.taskId,
      contextHash: input.contextHash,
      sourceScribeArtifactId: input.sourceScribeArtifactId,
      scribeArtifact: input.scribeArtifact,
      promptContractVersion: ARTIFICER_PROMPT_CONTRACT_VERSION,
      // Only include adversarialFeedback when present + non-empty, so
      // Round-1 prompts stay backward-compatible (test asserts absence).
      ...(typeof input.adversarialFeedback === 'string' && input.adversarialFeedback.trim() !== ''
        ? { adversarialFeedback: input.adversarialFeedback }
        : {}),
      // PRI-508: only include dreamerContext when present, so pre-PRI-508
      // prompts stay backward-compatible (test asserts absence when undefined).
      ...(input.dreamerContext !== undefined ? { dreamerContext: input.dreamerContext } : {}),
      // PRI-509: only include repairFeedback when present + non-empty, so
      // Round-1 prompts stay backward-compatible (test asserts absence).
      ...(typeof input.repairFeedback === 'string' && input.repairFeedback.trim() !== ''
        ? { repairFeedback: input.repairFeedback }
        : {}),
      // PRI-700 因子 B: only include priorValidatorErrors when present, so
      // first-attempt prompts stay backward-compatible.
      ...(input.priorValidatorErrors !== undefined ? { priorValidatorErrors: input.priorValidatorErrors } : {}),
      // PRI-703 Phase 1: only include intentContract when present (pre-contract
      // scribe artifacts), so prompts stay backward-compatible.
      ...(input.intentContract !== undefined ? { intentContract: input.intentContract } : {}),
      // SPEC-RULECODE-QUALITY-001 A2: only include executionConditions when
      // the scribe artifact declared them (validated at extraction).
      ...(input.executionConditions !== undefined ? { executionConditions: input.executionConditions } : {}),
      // PRI-741: only include hostSemanticContext when present, so prompts
      // stay backward-compatible for host-neutral workspaces.
      ...(input.hostSemanticContext !== undefined ? { hostSemanticContext: input.hostSemanticContext } : {}),
    };

    const message = serializePromptInput(promptInput);

    return { message, promptInput, systemPrompt: artificerInstruction };
  }
}
