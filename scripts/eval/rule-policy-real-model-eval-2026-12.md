# RulePolicy real-model generation evaluation — 2026-12

Evaluation date: 2026-12-09 UTC  
Scope: stage-4 acceptance evaluation only. No P-1…P-12 prompt or production implementation was changed.

## 1. Executive answer

**The current generation chain is not yet reliable enough to support later self-improvement with the tested free models.**

Across three real admitted principles:

- **0/6 real model runs produced a valid RulePolicy artifact.**
- GLM 5.3 Flash reached the real P-5 revision loop in all three cases but exhausted all three rounds each time on schema/contract violations.
- Nemotron 3.5 Lightning Free produced schema-valid structured `unsupported` responses in all three cases. One `unsupported` judgment was reasonable, one was partly reasonable, and one was factually wrong about the fact catalog.
- Tinsel Alpha-tinsel could not be evaluated: OpenRouter now returns `404` saying `stealth/tinsel-alpha` is no longer served by any provider.

This is not evidence that the production chain is broken. The chain behaved fail-closed and generated actionable diagnostics. It is evidence that **the model-facing contract is currently too hard for these free models to satisfy**, and that the `unsupported` path can itself contain incorrect fact-catalog claims.

## 2. Method and evidence boundaries

### Real principles selected

Three distinct admitted real candidates were selected from read-only copies of the real backups:

1. **verify** — after a lossy or consequential transformation, observably verify that critical content remains intact.
2. **scope-clarify** — before consequential action, align Owner intent/boundaries and clarify ambiguity rather than substituting inference.
3. **diagnose-escalate** — after unexpected failure, first attribute the cause and minimally verify; escalate complexity only when evidence justifies it.

Selection rationale: the three principles cover different cognitive actions (verification, scope/intent clarification, diagnosis/escalation control), and each had a real pain event plus same-session tool/dialogue trajectory in the copied backup data.

### Real vs synthetic material — explicit disclosure

**Real material:**

- principle/candidate text and candidate identity;
- pain summary;
- selected negative and positive tool-call decision points;
- same-session tool calls, user turns, and assistant turns copied read-only from backup copies.

**Synthetic scaffolding, disclosed and not presented as real:**

- the dreamer/philosopher/scribe chain artifacts were reconstructed around the real principle and pain so the production Artificer preflight could execute;
- pain rows were re-materialized in the temporary workspace from real pain metadata;
- legacy trajectory rows had `project_dir`/`host_kind` null in the backup. They were copied with `host_kind=openclaw` and `project_dir=<temporary workspace>` solely so production replay scoping could read them. Tool names, parameters, timestamps, outcomes, IDs, and ordering were not rewritten.

No real `.pd` or `~/.openclaw` file was written. All dynamic state was under the task worktree `.tmp/task24/results/workspaces/`.

### Production path used

The harness drove the real production pieces:

- `RuntimeStateManager`
- `executeSelectedInternalizationTask`
- Artificer runner P-5 generation loop
- `PiAiRuntimeAdapter`
- trajectory-backed RulePolicy evidence provider
- production validation, test/matrix/replay assessment, unsupported/fact-request handling

The reusable harness is `scripts/eval/rule-policy-real-model-eval.mjs`. It is not wired into CI or npm test.

## 3. Model availability and output-channel observations

| model | availability | evidence |
|---|---|---|
| OpenRouter `stealth/tinsel-alpha` | unavailable | provider `404`: model no longer served |
| Z.AI `glm-5.3-flash` | available | real completions returned; all runs ended in validation failure after 3 rounds |
| OpenRouter `nvidia/nemotron-3.5-lightning:free` | available | schema-valid `unsupported` responses in all three cases |

Output-channel observations:

- Both working models initially failed the tool-call structured-output path (`tool_call_schema_invalid`) and completed through JSON-object fallback.
- No markdown-fenced non-JSON output reached the outer validator as a successful parse; failures were structural/schema failures, not simple fence stripping problems.
- No provider refusal was observed.
- No rate-limit storm occurred; transport retries were disabled (`maxRetries=0`). There were no 429 responses in the recorded runs.

## 4. Budget, latency, and token cost

Counting is conservative: **provider HTTP requests**, including fallback/repair/output-path requests inside one logical generation round.

| principle × model | provider requests | logical rounds | wall time | recorded input tokens | recorded output tokens | terminal outcome |
|---|---:|---:|---:|---:|---:|---|
| verify × Tinsel | 3 | 1 failed invocation | ~2s | n/a | n/a | model unavailable 404 |
| verify × GLM | 6 | 3 | 106s | 7,385 | 3,001 | schema validation exhausted |
| verify × Nemotron | 4 | 2 | 15s | 8,471 | 660 | unsupported:fact_unavailable |
| scope-clarify × GLM | 6 | 3 | 91s | 7,242 | 2,703 | schema validation exhausted |
| scope-clarify × Nemotron | 4 | 2 | 21s | 8,446 | 855 | unsupported:not_tool_observable |
| diagnose-escalate × GLM | 6 | 3 | 165s | 23,192 | 5,799 | schema validation exhausted |
| diagnose-escalate × Nemotron | 4 | 2 | 23s | 10,154 | 1,455 | unsupported:intent_unverified |

**Total provider HTTP requests: 33/40.** No additional optional Refiner run was attempted because no valid policy artifact existed to refine.

## 5. Per-case results and honest quality judgment

### 5.1 verify — post-transformation verification

Real negative point: `tool_call:12564`, the action that launched `assemble-run3` after editing audio mapping. Positive verification/probing points: `12558`, `12560`, `12561`.

**GLM:** failed after three rounds. Final validation errors included:

- a `cmp` expression comparing against a boolean even though `cmp` supports number/text/time values;
- a custom check id outside `[a-z0-9_]{1,32}`;
- repeated missing/invalid `tests[].origin` and missing test descriptions.

Quality judgment: the model did not reach a policy whose semantic width could be judged. The failure is primarily contract-following failure, not over-blocking evidence. The revision loop gave feedback but the model still did not repair the test-case contract.

**Nemotron:** returned `unsupported:fact_unavailable`, requesting `action.commandClasses`, `action.bashRisk`, and `mode.latestSituationClass`.

Quality judgment: **this unsupported claim is factually wrong as stated** — those facts are present in the production fact catalog. There is a narrower legitimate concern underneath it: distinguishing “media conversion” from other execute/write actions may be hard with current derived facts, and some decision-point values can be unknown. But the model did not make that nuanced distinction; it incorrectly claimed the catalog lacks the facts. This is a prompt/fact-catalog comprehension failure or model hallucination, not clean evidence of a catalog gap.

No valid policy, cards, expression explanation, test report, or replay report was produced for either model.

### 5.2 scope-clarify — align intent/boundaries before acting

Real negative point: `tool_call:22425`. Positive inspection/probing points: `22412`, `22413`, `22418`.

**GLM:** failed after three rounds. Final validation errors included invalid custom check ids and repeated missing/invalid `tests[].origin` values.

Quality judgment: again no semantic policy quality judgment is possible. The model did not survive the machine-readable contract. The repeated test-origin errors across independent cases indicate a systematic prompt/schema comprehension problem rather than a one-off syntax slip.

**Nemotron:** returned `unsupported:not_tool_observable`, explaining that intent alignment, ambiguity detection, and report-content correctness are not tool-observable.

Quality judgment: **this is a reasonable dgment**. The real pain was primarily an incorrect spoken/written conclusion; the selected tool-write action is only a weak observable proxy. The model correctly recognized that the principle as stated is cognitive/linguistic rather than directly enforceable from tool facts. This is a useful fail-closed outcome, although the suggested fact request is broad and would need product design rather than naive fact additions.

### 5.3 diagnose-escalate — attribute failure before escalating complexity

Real negative point: `tool_call:12820`, writing `hair_mask_gen.json` after v1 failure without sufficient attribution. Positive diagnostic/verification points: `12819`, `12813`, `12825`.

**GLM:** failed after three rounds. Final validation errors included an unknown trigger node shape, malformed history-fact test cases missing `commandClasses` and `targets`, and repeated missing/invalid test origin values.

Quality judgment: no policy artifact exists. The malformed history test rows are important: even when the model tried to use trajectory-history facts, it could not satisfy their exact shape. This is further evidence that the current output contract is too intricate for the tested free model.

**Nemotron:** returned `unsupported:intent_unverified`, saying the scope of “all consequential actions” vs specific tool kinds was unclear and asking whether status re-reporting was part of the obligation.

Quality judgment: **partly reasonable, partly over-cautious**. The selected real principle does combine two behaviors (failure attribution and truthful status representation), so scope ambiguity is real. But the core obligation — do not escalate complexity before attribution — is clear enough to attempt a narrower write/execute-scoped policy. This is a useful Owner-reviewable stop, not a generation success.

## 6. Failure classification summary

| failure class | count / evidence |
|---|---|
| model endpoint unavailable | 1 case: Tinsel 404 |
| provider tool-call structured path failed, JSON fallback used | all working-model rounds observed |
| invalid RulePolicy expression shape/type | GLM verify, diagnose |
| invalid custom check identifiers | GLM verify, scope |
| required test metadata missing (`origin`, `description`) | GLM all three cases |
| malformed history test facts (`commandClasses`, `targets`) | GLM diagnose |
| reasonable unsupported:not_tool_observable | Nemotron scope |
| partly reasonable unsupported:intent_unverified | Nemotron diagnose |
| incorrect fact-catalog availability claim | Nemotron verify |
| provider refusal | 0 |
| rate limit / retry storm | 0 |

## 7. Replay/card/report availability

No valid RulePolicy artifact was generated in any run. Therefore `explainExpression`, card text, test report, fixed-matrix report, and replay metrics (`triggerShare`, `unknownShare`, `targetUnprovenShare`) are all unavailable. This absence is itself the central evaluation result: generation never reached the point where those downstream quality signals could be meaningful.

## 8. Gap list, ordered by impact

1. **P-5 output contract is too hard for tested free models.** Repeated failures were stable contract misses (`tests[].origin`, expression-node typing, custom-check id, history row shape), not random JSON syntax. Candidate follow-up: simplify the model-facing schema, provide a minimal valid exemplar, or split generation into smaller validated stages. This requires Owner review because prompts are verbatim deliverables.
2. **Tool-call structured-output path is not working for these providers/models.** Both working models fell back to JSON object mode after `tool_call_schema_invalid`. Candidate follow-up: inspect whether the generated tool schema is too complex for providers or whether model outputs are malformed.
3. **Unsupported reasoning can hallucinate fact-catalog absence.** Nemotron incorrectly claimed existing facts were absent. Candidate follow-up: make the fact catalog more salient or add deterministic post-checking of `factRequest.observe` against the catalog before accepting unsupported at face value.
4. **Some real principles are not tool-enforceable as written.** The scope-clarify case shows a genuine product boundary: cognitive intent alignment and ambiguity detection cannot be honestly enforced from current tool facts. Candidate follow-up: route such candidates away from code_tool_hook generation or require an Owner-approved observable proxy before generation.
5. **Legacy trajectory provenance can be incomplete.** Backup rows had null `project_dir`/`host_kind`, requiring disclosed synthetic scoping metadata. Candidate follow-up: ensure new ingestion always writes host/project provenance; do not silently repair historical rows.
6. **Tinsel model availability is stale.** OpenRouter reports the model is no longer served. Candidate follow-up: refresh the approved free-model list and remove dead stealth model ids from operational guidance.

## 9. Final judgment

The generation chain is **technically wired and fail-closed**, but **not yet operationally usable with these free models** for self-improvement generation:

- GLM can produce substantial structured JSON but cannot reliably satisfy the exact policy contract even after revision feedback.
- Nemotron can use the unsupported channel, which is safer than generating bad rules, but one of its unsupported rationales was factually wrong.
- No tested model produced a valid policy suitable for activation, refinement, or Owner review.

Recommended next decision: before investing in Refiner/evaluator self-improvement, run a focused prompt/contract experiment (Owner-reviewed) that measures whether simplifying or exemplifying the P-5 output contract raises first-pass validity. Do not treat unsupported outcomes as proof of fact-catalog gaps without deterministic catalog cross-checking.
