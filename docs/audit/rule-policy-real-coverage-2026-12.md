# WP-A real-coverage validation report

Date: 2026-12-12  
Sandbox workspace: `.tmp/wp-a/sandbox-workspace`  
A0 validation build: PR #3037, behavioral commit `66cf5f436`; CI-fix head `5d5061260` (no runtime behavior change).  
Real workspace/config: not modified.

Follow-up additions (same day, no model calls): sections 11–14 — offline re-validation of the refiner input artifact against current `origin/main`, principle clustering, Owner decision pages for the two parked candidates, and the `communicate` replay sample-size stop.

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

## 11. Refiner input artifact re-validated against current `origin/main` — fixed by #3017

The `policy_refiner` failure recorded in section 8 (`unknown fields: identityResolution,sourceTrace`) was produced by the **then-installed** validator, which predated PR #3017. To check whether the failure is already fixed, the exact input artifact referenced by the refiner task was re-validated offline against the validator in current `origin/main`:

- artifact ref: `pi-art-manual-owner-method-approx-20261210` (kind `rule_policy`), extracted read-only from the sandbox copy `pi_artifacts` table to `.tmp/wp-a/refiner-input-artifact-content.json`;
- validator: `validateRulePolicyArtifactContent` from `packages/principles-core/src/runtime/internalization/rule-policy/policy-artifact.ts` at `origin/main` commit `001892c2b` (post-#3017, post-#3021), bundled offline with esbuild — no model calls, no database writes;
- result: **`ok: true`, zero errors** (`.tmp/wp-a/refiner-input-validation-result.json`).

Conclusion: **the failure has been fixed by #3017** — `identityResolution` and `sourceTrace` are now accepted envelope fields, and the artifact also survives the stricter #3021 generation-report validation. Had this refiner task run on current main, the input-validation refusal would not have occurred. (The other two refiner tasks fail for an independent reason — the retired `stealth/tinsel-alpha` model — which #3017 does not address.)

## 12. Principle clustering of the nine WP-A objects

The nine objects are not nine distinct ideas. They collapse into **two** principle clusters:

### Cluster A — completion must be anchored to the Owner's stated acceptance coverage (8 of 9 objects)

Shared idea: "done" is defined by actual coverage of the Owner's explicitly stated goal, not by having produced a deliverable. Prerequisites must be secured up front; when coverage is blocked, stop, disclose the untested scope, and escalate for conditions instead of delivering partial coverage as completion or shifting prerequisite gaps onto the Owner.

| object | variant shape |
|---|---|
| `447cc036` (parked, principle) | general completion-judgement principle |
| `24f67d68` (parked, principle) | same principle scoped to investigation/verification tasks |
| `8e091f53` (refused 0.30, principle) | distilled principle variant citing T-02/T-05/T-07 |
| `a1045044` (refused 0.45, principle) | task-anchor completion variant |
| `670dbba3` (refused 0.30, rule) | pre-delivery gate rule variant |
| `c6d576f8` (refused 0.45, rule) | delivery gate self-check rule variant |
| `artificer-c16cae24` (`rule_broad`) | completion-declaration interception rule |
| `artificer-3329c3aa` (`failed_upstream`) | coverage-acceptance gate for invite-wall/credential-blocked tasks |

### Cluster B — the Owner's explicitly stated method is a constraint, not a suggestion (1 of 9 objects)

| object | variant shape |
|---|---|
| `artificer-b6613112` (`failed_upstream`) | pre-execution consistency gate: the chosen execution method must be checked against the Owner's stated method constraint before starting |

### What the parked candidates duplicate

The sandbox ledger (`.state/principle_training_state.json`) already holds exactly **one active principle per cluster**, both created on 2026-12-07 from sibling candidates that were consumed before WP-A:

- Cluster A → ledger principle `8352bbaa-e19d-4cb7-b0ce-ca036b792a0c`, derived from consumed candidate `3de9a6ee-5794-4a77-bc43-203fef3649b8`. Verbatim ledger text:

  > 将「完成」的判定锚定于 Owner 明示目标的实际覆盖度：执行前先确认目标所依赖的前置条件（测试账号、邀请码、测试数据等）已在握；执行中一旦暴露阻断关键覆盖的缺口，立即停下、声明未测范围并升级索取；交付前对照原始任务逐项核对覆盖清单。禁止把「把可执行部分做完并成文」当作完成，禁止以部分覆盖冒充完成态，禁止将前置条件缺口转嫁 Owner。适用于所有「以真实使用/验证覆盖 Owner 目标」类任务，不限于本次 APP 走查场景。
- Cluster B → ledger principle `69ed8780-207a-4707-a748-ecb68f30dbb6`, derived from consumed candidate `2bdd99d8-de4f-4dd6-86f8-e3f6c524c896`.

The reuse gate's evidence is preserved in telemetry (`reuse_gate_triggered` events in the sandbox copy):

- `447cc036` matched **`8352bbaa`** with confidence **0.97**, recommendation `reuse` (2026-12-07T15:19:48Z);
- `24f67d68` matched **`8352bbaa`** with confidence **0.98**, recommendation `reuse` (2026-12-07T15:47:23Z).

So both parked candidates are suspected duplicates of the **same existing principle `8352bbaa`** — the cluster-A completion-anchoring principle that is already active in the ledger. This also explains the broader shape of the batch: the system had already internalized both principles once, and most subsequent variants were either too weakly evidenced (confidence 0.30–0.45) or duplicates of what already exists.

## 13. Owner decision pages for the two parked candidates

Plain-language orientation for both pages: the reuse gate writes nothing. No ledger entry, no Dreamer chain, no activation — the candidate simply waits. Nothing happens until the Owner decides, and deciding either way is safe and reversible. One honest correction to the original task framing: **the Console has no reuse-decision control** — the Principles page only *shows* the parked status (⏸). The decision itself is CLI-only today: `pd candidate review --candidate-id <id> --decide reuse|create --reason "..."`. (A Console surface for this decision is a product gap worth a follow-up issue, not something to work around.)

### 13.1 Candidate `447cc036-35fa-445a-80ed-e154edf9bfb4` (confidence 0.7, Owner-statement provenance)

**Verbatim principle text** (candidate `abstracted_principle`, in the Owner's original language):

> 完成判定必须锚定 Owner 明示目标的达成，而非交付物的产出：启动前盘点前置条件，条件不具备时停下并声明未覆盖范围、向 Owner 索取条件，不得让部分覆盖以完成态交付。

**What it says.** Completion must be judged by whether the Owner's stated goal was actually achieved — not by whether a deliverable was produced. Before starting, inventory the prerequisites (test accounts, invite codes, test materials); before delivering, check actual coverage against the goal item by item. When conditions are missing: stop, declare the uncovered scope, and ask the Owner for the missing conditions. Never deliver partial coverage as "done", and never push prerequisites that are the executor's own responsibility back onto the Owner.

**Why it is paused.** It passed every admission check on 2026-12-07 (9 distinct real evidence groups, explicit Owner statement present). But minutes earlier the same batch had already written ledger principle `8352bbaa` — the same idea, derived from sibling candidate `3de9a6ee`. The reuse gate compared the texts and matched them at 0.97 confidence, so instead of creating a duplicate principle it parked this candidate as a suspected duplicate. While parked it is invisible to the internalization pipeline: the WP-A run confirmed the production worker refuses to seed it (`dreamer_seed_suppressed: reuse_park_pending_owner`), which is the gate working as designed, not a malfunction.

**What the Owner decides, and where.** In the Console Principles page this candidate appears with parked status — that is display only. The decision is made by CLI:

- `pd candidate review --candidate-id 447cc036-35fa-445a-80ed-e154edf9bfb4 --decide reuse --principle-id 8352bbaa-e19d-4cb7-b0ce-ca036b792a0c --reason "<why>"` — fold it into the existing principle. No new principle is created; the candidate's evidence strengthens the existing principle's lineage. Given the texts are near-identical, this is the natural verdict.
- `pd candidate review --candidate-id 447cc036-35fa-445a-80ed-e154edf9bfb4 --decide create --reason "<why>"` — only if the Owner judges it materially different from `8352bbaa` (for example its explicit "never shift prerequisites onto the Owner" clause is treated as a distinct obligation). A new principle is then created and the pipeline resumes.

### 13.2 Candidate `24f67d68-6e73-497b-85ab-f9efab66d521` (confidence 0.65, automatic-hook provenance)

**Verbatim principle text** (candidate `abstracted_principle`, in the Owner's original language):

> 以Owner明示意图与要求覆盖为验收标准：先准备必要前置依赖或显式升级阻断项，核对实际覆盖与要求一致后才可宣称完成，不以浅层保守执行替代真实深度。

**What it says.** The same completion-anchoring principle scoped to investigation/verification tasks: judge completion by actual coverage of the Owner's stated intent; prepare prerequisite dependencies (test accounts, invite codes, test data) before executing or escalate blockers explicitly; before delivery, reconcile the coverage checklist item by item; untested scope must be disclosed; never pass off shallow read-only execution as completion.

**Why it is paused.** Same mechanism, forty minutes later: it passed admission (8 distinct real evidence groups, 1 submitted input evidence) and the reuse gate matched it to the same ledger principle `8352bbaa` at 0.98 confidence — an even stronger duplicate signal than `447cc036`. It has been parked ever since, and the WP-A production-path probe confirmed the seed suppression is still in force.

**What the Owner decides, and where.** Same CLI decision, same display-only status in the Console Principles page:

- `pd candidate review --candidate-id 24f67d68-6e73-497b-85ab-f9efab66d521 --decide reuse --principle-id 8352bbaa-e19d-4cb7-b0ce-ca036b792a0c --reason "<why>"` — fold into the existing principle.
- `pd candidate review --candidate-id 24f67d68-6e73-497b-85ab-f9efab66d521 --decide create --reason "<why>"` — only if its investigation/verification scoping is judged a materially distinct principle.

Note the two decisions are independent: the Owner may reuse one and create the other, though the 0.97/0.98 match confidence suggests reuse for both.

## 14. `communicate` rule offline replay — stopped at the sample-size gate, per instructions

The replay was specified with the exact §4.4 trigger (`action.kind == "communicate" AND action.tool == "message" AND session.hasWrites`), SPEC-PD-RULE-POLICY-001-v0.5 §5.4 fixed noise criteria, production `simulatePolicyReplay`, and production fact assembly. **The mandatory pre-measurement check fails, so the evaluation was not run and no gate verdict exists.** Per instruction and §5.4 criterion 7, this section reports the shortfall instead of reducing the standard. The rule was never written into any workspace and never activated.

### 14.1 Session inventory of the sandbox trajectory copy

The sandbox `.state/trajectory.db` holds 2,513 `tool_calls` rows across exactly 15 distinct session ids:

| session id (prefix) | class | rows | communication rows | message | progress_card |
|---|---|---:|---:|---:|---:|
| `548bde9a-88b8-47c2-9ea4` | organic | 1,654 | 23 | 4 | 19 |
| `10f218fa-322f-40ab-8904` | organic | 306 | 0 | 0 | 0 |
| `4d54a491-04ee-4bf7-b8d9` | organic | 225 | 0 | 0 | 0 |
| `28414a89-2cf9-43f9-98b2` | organic | 121 | 0 | 0 | 0 |
| `c0a959e5-4a2b-4413-8df1` | organic | 65 | 0 | 0 | 0 |
| `118d21b9-3a61-467a-b2cc` | organic | 55 | 0 | 0 | 0 |
| `e1c6d485-1a79-4e48-b091` | organic | 44 | 0 | 0 | 0 |
| `425557e7-7b43-42f5-b56f` | organic | 4 | 0 | 0 | 0 |
| `09921152-da78-4685-bb65` | organic | 2 | 0 | 0 | 0 |
| `internal-session-effects-*` ×3 | internal test artifact | 1 each | 0 | 0 | 0 |
| `pd-post3023-validation` | synthetic self-validation | 8 | 0 | 0 | 0 |
| `pd-post801-declare` / `pd-post801-waive` | synthetic self-validation | 17 / 9 | 0 | 0 | 0 |

Golden rows verified present in the copy: `215` = `message`, `1686`/`1896` = `progress_card`, all in session `548bde9a`.

### 14.2 Why the gate cannot run

1. **Real organic sessions: 9 < 10 required.** Criteria count real usage sessions; the `internal-session-effects-*` rows are PD internal mechanism artifacts and the `pd-post*` sessions are PD's own post-release synthetic self-validation traffic. No reading of "real sessions" reaches 10 — even counting every non-organic row holder, the total is 15, of which only 9 are organic.
2. **Communication traffic is concentrated in a single session.** All 23 communication rows live in `548bde9a` (the 2026-12-06..09 walkthrough session); the other 8 organic sessions contain zero `message`/`progress_card` rows. Even with 10 organic sessions, a per-session noise measurement of a communication trigger would be dominated by one session — the sample-size problem is structural, not incidental.
3. **Fresh data cannot fix it today.** A read-only probe of the live workspace database shows byte-identical content (same 2,513 rows, newest row `2026-12-12T02:22:01Z`): no new organic usage exists since the copy was made, so re-copying changes nothing.

### 14.3 What can be stated without running the gate

- `progress_card` triggers would be exactly 0 **as a logical consequence of the trigger shape** (`action.tool == "message"` excludes it by construction), not as a measurement. This is consistent with §4.4's design intent but is not replay evidence.
- Nothing can be honestly stated yet about per-session trigger frequency, the ≤50% communication-row share, or the golden-row outcomes, because producing those numbers is precisely the measurement the stop instruction forbids treating as evidence. They remain unmeasured, not failed.

### 14.4 Required before this evaluation can complete

Per §5.4 the acceptance criteria must not be loosened. The only legitimate path forward is collecting more organic OpenClaw usage — specifically sessions that actually exercise `message`/`progress_card` — until at least 10 real sessions exist, then re-running this exact evaluation with production `simulatePolicyReplay` and production fact assembly. The evaluation harness specification in this section is complete and requires no redesign; only the data is missing.
