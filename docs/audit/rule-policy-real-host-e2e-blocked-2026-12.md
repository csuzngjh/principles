# RulePolicy real-host end-to-end validation — final evidence report

Date: 2026-12-10
Status: **mechanism validation completed with a manual approximation; automatic generation remains unproven**

## Scope

This report records the post-merge validation requested after PRs #3016 and #3017:

1. rerun GLM 5.3 Flash RulePolicy generation;
2. use a clearly labelled manual RulePolicyV2 when generation failed;
3. open a short real OpenClaw activation window through local Console HTTP;
4. verify interception, recovery, Owner attribution, deactivation, and restoration.

The real-machine rule was a **manual approximation**: “execute after write”. It validated the RulePolicy mechanism only. It did **not** prove faithful expression of the Owner-method principle.

## Owner identity correction

The earlier blocked report’s Owner-identity conclusion was wrong. The correct result is:

- Console was started from a terminal carrying `PD_OWNER_ID` and `PD_OWNER_CREDENTIAL_ID`;
- `/api/owner-identity` resolved the existing local Owner identity with `source: env`;
- no new Owner identity file was created, no identity was registered, and no secret value is reproduced here.

The earlier `source: none` result came from a process environment that did not carry those variables.

## Identity-receipt production defect

The pre-#3017 blocked record was real: a schema-valid RulePolicy artifact could not carry the top-level `identityResolution` receipt required for an owner-bound rule candidate, while adding that receipt made the envelope schema-invalid.

That defect was fixed in **PR #3017**: <https://github.com/csuzngjh/principles/pull/3017>. The artifact envelope now accepts structured `identityResolution` and `sourceTrace`, and owner-bound policy assembly preserves verified receipt lineage. This real-machine run used the fixed path.

## GLM 5.3 Flash generation results

### Config-references control: succeeded

The simpler real `config-references` case was run under `json_mode_first` on the post-#3016/#3017 build. GLM 5.3 Flash produced a schema-valid artifact in one generation round:

```text
config-references/glm: succeeded
artifact=pi-art-artificer-task24-config-references-run_artificer-task24-config-references_1
duration=18s
```

The generated policy passed 6/6 tests and replay triggered on the source case. This proves GLM can satisfy the revised contract for a simpler input. It does **not** prove the harder Owner-method input is solvable.

### Owner-method candidate: failed after three rounds

The real Owner-method case used candidate `b6613112-173a-4185-a5e1-1e383836ab16`, ledger principle `69ed8780-207a-4707-a748-ecb68f30dbb6`, copied real dreamer/philosopher/scribe material, a temporary evaluation binding, `json_mode_first`, 16k tokens, and a 40-call budget. It consumed **3 provider HTTP calls** and produced no artifact.

Exact validator outcomes from the preserved generation report:

- round 1: validation failed before tests — `trigger.and[1]` had an unknown expression-node shape; one custom-check question was rejected because it claimed approval/authorization; `suggestedEnforcement.escalateAfterReminders` was present although `start` was not `remind`; and model-written history test rows omitted required `commandClasses`/`targets` arrays;
- round 2: validation still failed because `suggestedEnforcement.escalateAfterReminders` was present although `start` was not `remind`;
- round 3: validation failed again because `trigger.and[1]` had an unknown expression-node shape.

Final task failure:

```text
[input_invalid] policy_generation_failed_after_3_rounds
```

The raw outputs also show prompt-example copying rather than only semantic generalization: every round reused the P-5 source-test placeholder description `PD fills in the source facts; facts may be {} here` verbatim or near-verbatim. Round 1 additionally emitted malformed expression fragments shaped like loose JSON operators (`{">=":"__never__","__drop__":true}`); round 3 still emitted the malformed fragment `{">=":0}`. This is evidence that the model was copying surface syntax from the prompt/example without preserving the expression contract.

Raw request/response bodies were preserved locally under:

```text
.tmp/task-real-e2e/results/owner-method-full-upstream-retry/provider-exchanges/
```

Conclusion: automatic generation for this real principle remains **unproven**. The failure is now a model/contract-following failure inside generation rounds, not the earlier identity-receipt or missing-upstream-material harness failure.

## Real Scribe source material

The first harness attempts failed before model invocation with `textual_basis_unanchored` because the temporary evaluation workspace did not yet contain the complete upstream dreamer/philosopher material.

After the real upstream artifacts were copied into the temporary workspace, preflight passed and the GLM generation rounds ran. Therefore the evidence does **not** establish a real Scribe source-material defect. The earlier anchoring failure is attributable to the incomplete evaluation fixture, not to the real Scribe artifact.

No textual basis was rewritten, concatenated, or repaired, and the real workspace Scribe artifact was not modified.

## Real candidate and manual approximation

Read-only copies of the real workspace confirmed:

- candidate `b6613112-173a-4185-a5e1-1e383836ab16`, status `consumed`;
- ledger principle `69ed8780-207a-4707-a748-ecb68f30dbb6`;
- owner binding revision `1`;
- owner-binding decision id `91729143-2a43-4132-a797-2c8300888836`.

The manual artifact was:

- artifact `pi-art-manual-owner-method-approx-20261210`;
- rule `rule-owner-method-manual-approx-v1`;
- trigger: `execute` action after `session.hasWrites` is true;
- enforcement chosen at promotion: `block`, waiver quota `1`;
- explicit metadata: manual approximation, mechanism validation only;
- policy validation: `validateRulePolicyV2` passed, 6/6 tests passed, fixed matrix failures `0`.

This is only an approximation because the current Fact Catalog cannot observe the Owner’s method constraint or classify a command as test/automation. It must not be cited as evidence that the original principle was faithfully encoded.

## Real OpenClaw mechanism window

Before mutation, byte backups were copied to:

```text
.tmp/task-real-e2e/live-backup-20261210T165200/
```

The backup contains `state.db`, `state.db-wal`, `state.db-shm`, `.state/trajectory.db`, `trajectory.db-wal`, and `trajectory.db-shm`.

The verified sequence was:

1. the manual artifact was written through production runtime stores and queued for approval;
2. Console HTTP approval created shadow activation `act_code_rule-owner-method-manual-approx-v1_fd4c21429d81412afe29eb436d117df988f09f76e03713b4966ce7791618938d`;
3. owner-review readiness was `evidence_insufficient` because there were zero shadow judgments, while all safety checks passed, including lineage binding, emergency controls, runtime shadow evidence, and Owner identity configuration;
4. Console HTTP promotion used reason code `controlled_rollout` with a note, confirmed artifact digest/control version, and enforcement `block` with waiver quota `1`;
5. promotion succeeded at `2026-12-10T09:02:24.104Z` as decision `decision-8d2ab9fd-ef0f-4282-8079-29a27564f33a`;
6. a real `openclaw agent exec` invocation wrote `.pd-rule-mechanism-trigger.txt` and then attempted `cmd /c echo pd-rule-mechanism-trigger`;
7. the write succeeded at `2026-12-10T09:05:32.180Z`; the execute call was blocked at `2026-12-10T09:05:34.594Z`;
8. `policy_decisions` contains live decision `09dd5435-edbc-4be4-80b4-6cb5474f6744` with conclusion `block`, `expr_result=true`, `action.kind=execute`, `session.hasWrites=true`, host `openclaw`, and the real session id;
9. trajectory `gate_blocks` contains the full Chinese user-facing block text, including the declare/waive recovery instructions;
10. recovery used the real `pd mode waive` CLI path with a reason file and returned `status: waived`, revision `1`, remaining quota `0`, hostKind `openclaw`;
11. `mode_declarations` contains the waiver row with actor kind `host_agent`;
12. the activation decision record for promotion has `principal_kind=configured_owner` and `authentication_method=local_owner_session` (identity values intentionally not reproduced here);
13. the approval queue row still uses the existing generic `decided_by=operator` label; the Owner attribution validated here is therefore the governance activation-decision attribution, not a new approval-queue label;
14. deactivation succeeded at `2026-12-10T09:09:02.061Z`;
15. final `pd activation list` contains exactly the original two active `prompt` activations and no active rule activation;
16. the total activation row lifetime was about 7 minutes 24 seconds (09:01:38–09:09:02), with live enforcement active for about 6 minutes 38 seconds (09:02:24–09:09:02);
17. post-window local health evidence showed `observerConsecutiveFailures: 0` and worker liveness `ready` with no running stage; no degradation marker was observed.

The raw command/API evidence is preserved locally under `.tmp/task-real-e2e/live-manual/` in the evaluation working copy. The synthetic trigger file `.pd-rule-mechanism-trigger.txt` was removed after the evidence was captured; the waiver reason file was retained because it is part of the waiver evidence.

## What this proves

Proven on real OpenClaw for the manual approximation rule:

- Console approval creates a shadow activation;
- Console promotion can promote it to live using `controlled_rollout` when evidence is insufficient;
- a live RulePolicy can block a real OpenClaw execute call after a write;
- the block is recorded in `policy_decisions` and trajectory `gate_blocks`;
- waiver recovery is reachable through `pd mode waive` and recorded in `mode_declarations`;
- promotion carries configured-Owner attribution in `activation_decisions`;
- deactivation restores the activation list to the original two prompt activations.

Not proven:

- faithful expression of the Owner-method principle;
- GLM-generated output for the Owner-method principle;
- Codex behavior;
- WorkBuddy behavior;
- the remind channel (OpenClaw currently declares no model-visible advisory channel; this test used `block`);
- post-waiver re-execution success inside the same agent turn, because the probe was stopped after recovery evidence was captured and the activation was deactivated.

## Historical blocked record

The first version of this report correctly captured two then-current blockers: the identity-envelope/receipt conflict and an Owner identity resolution failure. The first was fixed by PR #3017; the second was an environment-sampling mistake, not a missing Owner registration. Those sections are superseded by the final results above.
