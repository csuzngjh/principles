# WP-A real-coverage validation report

Date: 2026-12-12  
Sandbox workspace: `.tmp/wp-a/sandbox-workspace`  
A0 validation build: PR #3037, behavioral commit `66cf5f436`; CI-fix head `5d5061260` (no runtime behavior change).  
Real workspace/config: not modified.

## 1. PR #3037 status

PR #3037 is open and unmerged: https://github.com/csuzngjh/principles/pull/3037

Final head: `5d5061260 fix(config): admit output path exports and release intent`.

CI is green: 24 passing checks, 0 failing, 0 pending. The two earlier failures were fixed in the same PR:

- Verify Merge Gate: removed private `@principles/pd-console` from the changeset while keeping publishable package patches and `create-principles-disciple: patch`.
- Export Surface Gate: admitted `PiAiOutputPathStrategy` and `VALID_PI_AI_OUTPUT_PATH_STRATEGIES`, with the production consumer being pd-console config writeback validation; regenerated the export baseline.

Local `npm run verify:merge` also passed after the fix.

## 2. Runtime configuration used

Only the sandbox copy was changed. `pd.default` was:

```yaml
type: pi-ai
provider: zai
model: glm-5.3-flash
apiKeyEnv: ZAI_API_KEY
baseUrl: https://open.bigmodel.cn/api/coding/paas/v4
timeoutMs: 600000
maxTokens: 16384
outputPathStrategy: json_mode_first
```

The production entry chain was the requested one:

`pd service run-once / pd openclaw worker --once -> runOpenClawWorkspaceWorkerCycle -> runInternalizationConsumerCycle -> executeSelectedInternalizationTask`

Service-Host ownership was satisfied only inside the isolated `PD_EXPERIMENT_ROOT`; real `~/.pd` was not written.

## 3. Object-level classification

| object | classification | evidence |
|---|---|---|
| `artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook` | `rule_broad` (initial judgement) | produced legal rule `policy_4209a7902e1566b7`; source case triggered; 6/6 tests passed; replay was not over budget. However the trigger is only `action.kind == communicate` plus `session.hasWrites`, both generic facts, so it is broad by the WP-A definition. |
| `artificer-3329c3aa-813c-46b6-9fd1-3d260b7f5812-code_tool_hook` | `failed_upstream` | deterministic intent-basis preflight: `trusted_fact_provider_absent`; required fact `design_approval`; no model call. |
| `artificer-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook` | `failed_upstream` | same preflight failure: `trusted_fact_provider_absent` / `design_approval`; no model call. |
| `8e091f53-58ce-4079-a5d3-9db54bd9cae6` | `failed_upstream` | production `pd candidate internalize` refused before Dreamer seeding: `confidence_below_threshold:0.30<0.5`. |
| `670dbba3-c2c7-4b3b-b0ed-9c7a347974c2` | `failed_upstream` | same production refusal: `confidence_below_threshold:0.30<0.5`. |
| `a1045044-6af6-4a31-9c8f-24f57f16ea00` | `failed_upstream` | same production refusal: `confidence_below_threshold:0.45<0.5`. |
| `c6d576f8-f69d-4d75-993c-6d3a50681ec3` | `failed_upstream` | same production refusal: `confidence_below_threshold:0.45<0.5`. |
| `447cc036-35fa-445a-80ed-e154edf9bfb4` | `failed_upstream` | internalize reached route `principle-ledger` but Dreamer seed was suppressed: `reuse_park_pending_owner`. |
| `24f67d68-6e73-497b-85ab-f9efab66d521` | `failed_upstream` | same suppression: `reuse_park_pending_owner`. |

No object was classified as `rule_specific`, `unsupported_honest`, `unsupported_wrong`, or `failed_generation` in this run.

Important interpretation: the six pending candidates did not fail because GLM or Artificer failed. They never entered the model pipeline. The production admission/reuse gates stopped them before Dreamer creation. I did not bypass those gates.

## 4. c16 artifact and run record

Full artifacts were extracted to:

- `.tmp/wp-a/c16-artificer-artifact-full.json`
- `.tmp/wp-a/c16-evaluator-artifact-full.json`
- run/task extract: `.tmp/wp-a/c16-extract.txt`

Successful Artificer run:

- run id: `run_artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook_4`
- started `2026-12-12T05:15:38.262Z`, ended `2026-12-12T05:16:00.144Z`
- status `succeeded`
- artifact id: `pi-art-artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook-run_artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook_4`
- rule id: `policy_4209a7902e1566b7`
- generation rounds: 1
- strictness: medium
- final tests: 6 total / 6 passed
- replay: `sourceCaseTriggered=true`; `judgementTriggerBasis=excluding_source_session`; applicable judgements 86, triggered 0; trigger share 0; `unknownShare=targetUnprovenShare≈0.044534`; 247 applicable judgements overall, 11 unknown/target-unproven.
- source evidence refs: `pain:1`, `tool_call:215`, `tool_call:1686`, `tool_call:1896`.

Rule summary: on a communicate action in a session with writes, perform verification checks for prerequisite inventory, claim-to-evidence coverage, and explicit untested-scope declaration before declaring completion.

Evaluator run:

- run id: `run_evaluator-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook_1`
- status `succeeded`
- decision `needs_revision`, score 0.62.
- required changes: do not overstate the verify-only obligation as behavior blocking; narrow the broad communicate+writes proxy if host facts permit; do not use `freshAfter=session` if every delivery-class completion claim must be rechecked.

## 5. Why `tool_call_first` fallback did not rescue the probe

The fallback did trigger. It was not absent.

Evidence preserved in `.tmp/wp-a/provider-exchanges-archive/artificer-c16cae24-tool-call-first-probe/`:

1. Request 001 contained tools and `tool_choice:"required"`. Response 001 finished `stop`, had no `tool_calls`, and returned ordinary JSON text. This made the tool-call path fail.
2. Request 002 had no tools but did contain JSON-mode `response_format`; this proves the cascade advanced to JSON-mode fallback.
3. Response 002 was syntactically valid outer Artificer JSON with `kind:"policy"`, but the embedded RulePolicy was invalid. Visible violation: `appliesTo` duplicated `execute` despite the schema requiring unique items.
4. Request 003 had neither tools nor response format, consistent with the free-form repair stage.
5. Response 003 was also outer-valid JSON but visibly used `appliesTo:["communicate"]`; RulePolicy `appliesTo` only allows write/execute/agent.
6. The run row then failed as `[output_invalid] LLM output does not match artificer-policy-output schema` (`run_artificer-c16..._3`).

Therefore the probe failure was not “fallback never happened”; it was “fallback happened, but fallback-produced JSON failed downstream RulePolicy schema validation.”

## 6. Provider capture and call-count reconciliation

This is the main evidence limitation.

Known calls before A0 validation: 4/30.

- 1 initial c16 GLM call produced a legal `unsupported` but was not captured because the first preload patched the wrong `undici` copy.
- 3 probe calls were captured completely under `tool_call_first`.

A0 validation:

- successful c16 Artificer generation has `generationReport.rounds=1`, supporting one model generation round, but raw request/response was not captured because the preload still hardcoded the real-coverage worktree rather than the A0 worktree.
- evaluator execution used the runtime adapter and produced a fresh evaluator artifact, but the capture count remained 0. A direct non-model self-test through `getPiAiFetch()` after repairing the preload did capture a Z.AI HTTP request/response correctly, so the capture mechanism works for the direct core transport path. The evaluator mismatch remains unresolved; it may indicate another transport/module-resolution path or a runner-specific path not yet isolated. I did not hide this gap and did not run further model-bearing candidates after discovering it.

The six pending candidates required zero provider calls because all were refused upstream before Dreamer seeding.

Conservative budget accounting: because the two A0-era LLM executions lack complete raw capture, exact provider invocation count cannot be proven from HTTP evidence. Using the durable artifact evidence, c16 Artificer was one generation round and evaluator was one successful execution. That gives at least 6/30 total calls used. If evaluator transport retries are conservatively treated as possible hidden calls, the safe upper bound is 8/30. Thus remaining budget is between 22 and 24, but no further calls were made.

Captured raw evidence directories were preserved without overwriting the original probe:

- original probe archive: `.tmp/wp-a/provider-exchanges-archive/artificer-c16cae24-tool-call-first-probe/`
- A0 capture directory: `.tmp/wp-a/provider-exchanges/artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook/json-mode-first/`
- capture self-test: `.tmp/wp-a/capture-selftest/` (unauthenticated 401 transport self-test, not counted as a model call)

## 7. Upstream failure reason distribution

Across the 9 validation objects (3 existing Artificer objects + 6 pending candidates):

- `trusted_fact_provider_absent`: 2/9 (22.2%), both because `design_approval` was required but the host injects no trusted-facts provider.
- candidate admission confidence refusal: 4/9 (44.4%).
- Dreamer seed suppressed by reuse/parked-owner decision: 2/9 (22.2%).
- model-pipeline rule produced but broad: 1/9 (11.1%).

## 8. `policy_refiner` failure diagnosis

Three durable failed tasks exist, covering two root causes:

1. `policy-refiner-567496c231779e1926666992`
   - `input_invalid`
   - exact error: `policy_refiner_input_unavailable: policy_refiner_artifact_invalid:unknown fields: identityResolution,sourceTrace`
   - interpretation: input artifact/schema mismatch; the refiner rejected the referenced artifact before any model execution.

2. `policy-refiner-4a7d766c46ec7af52cd1e4ff` and `policy-refiner-df337621e5b93253ad172d5c`
   - `execution_failed`
   - repeated OpenRouter 404: `stealth/tinsel-alpha is no longer available on OpenRouter`
   - pi-ai transport retries exhausted; `httpStatus=404`, `finalFailureReason=pi_ai_retries_exhausted`.
   - interpretation: not a RulePolicy semantic failure; the configured model is retired/decommissioned.

## 9. Enforcement health and workspace safety

`enforcement-health` file count was 26 before and 26 after:

- before: `.tmp/wp-a/enforcement-health-before.json`
- after: `.tmp/wp-a/enforcement-health-after.json`

No new enforcement-health files were created. Real workspace config and real `~/.pd` were not modified.

## 10. Operational conclusion and required Owner action before real use

A0 works for the intended narrow purpose: `outputPathStrategy: json_mode_first` allowed GLM 5.3 Flash to produce a schema-valid RulePolicy through the production worker path where `tool_call_first` had failed.

However the resulting c16 rule is only `rule_broad` by the WP-A rubric and evaluator says `needs_revision`; it is not evidence of a good final rule. The broader validation did not measure six fresh end-to-end candidates because production upstream gates correctly refused or parked all six before any model use.

Before real use, the Owner must update the real configuration in two ways together:

1. replace retired `stealth/tinsel-alpha` with an available model; and
2. set an appropriate `outputPathStrategy` — for GLM 5.3 Flash, `json_mode_first`, because the probe shows `tool_call_first` does not reliably obtain tool calls from this provider/model.

Do not treat this WP-A result as approval to activate the generated c16 rule; it is coverage evidence and a product-path validation result, not a RulePolicy quality approval.
