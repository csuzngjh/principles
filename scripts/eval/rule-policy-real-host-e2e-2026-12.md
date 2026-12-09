# RulePolicy real-host end-to-end evaluation — 2026-12

Status: **blocked before real-host activation; end-to-end not proven**.

This report is redacted. It contains no credentials and no Owner-private absolute paths. The real OpenClaw workspace is referred to as `<real-openclaw-workspace>`.

## 1. Scope and authoritative constraints

Task: task 32.2 / phase-6 acceptance 33 — prove one real, tool-observable principle end-to-end in PD 2.11.0.

Binding constraints followed here:

- GLM 5.3 Flash only for generation; maximum 40 provider HTTP requests.
- Do not modify P-1…P-12 prompt text. Invocation parameters may be changed.
- If generation still fails, use a manually written RulePolicyV2 close to the real principle, with at least five tests, passing `validateRulePolicyV2` and the fixed matrix; mark automatic generation unproven and the rule manual.
- OpenClaw only. Codex and WorkBuddy are out of scope.
- The development AI may use the existing local Owner identity for this one approval only; no new or forged identity.
- Before any real write, back up `state.db`, `state.db-wal`, and `state.db-shm`.
- The real activation window must last only minutes, then be deactivated; final activation list must return to the original two `prompt` activations.
- Do not hand-write SQL into the real workspace. Production writers only.
- Stop and report if rehearsal fails or a production-code change would be needed.

## 2. Selected real principle

Selected candidate:

- candidate id: `d3542ac7-d74a-4b3d-8157-74c7576558c9`
- recommendation kind: `principle`
- status in the copied historical evidence: `consumed`
- principle text: “在更改共享配置或状态前，先全局盘点并修改所有引用位置，将此检查固化为不可跳过的护栏。”

Selection reason: this is the closest real, admitted, tool-observable candidate to the Owner-preferred class of “shared/multi-file state changed, then commit/publish without verifying all references”. It does not depend on communication behavior or OwnerDecision.

Real source evidence, copied read-only into `.tmp` before use:

- source session: `pri768v5-s1`
- negative decision point: `tool_call 11831`, a commit after editing only `config.json`
- prior scan evidence had shown another reference in `deploy/deploy.sh`
- positive evidence rows included the initial reference scans and the later corrected paired update/commit
- the Owner correction was post-hoc evidence and was not used as pre-decision input

Important later finding: this candidate is present in the copied historical backup evidence, but **absent from the current real OpenClaw `state.db` copy** inspected on 2026-12-09. The copied current real ledger also resolves it as missing. See §8.

## 3. S1 generation result — GLM 5.3 Flash

Generation used the existing production path, not a new network adapter. The only parameter-level changes were:

- `outputPathStrategy: json_mode_first`
- `maxTokens: 16000`

Provider HTTP usage: **3 of 40**.

Result: dreamer, philosopher, and scribe tasks succeeded, but the artificer failed after three revision rounds in about 101 seconds. The stable validation failure shape was:

- `obligation.customChecks[0].id` did not match `[a-z0-9_]{1,32}`
- every `tests[i].origin` was missing or not one of `source|positive|negative`
- every `tests[i].description` was missing or not a string

Conclusion: **automatic generation remains unproven**. No prompt text was changed, and no validation was weakened.

## 4. Manual fallback RulePolicyV2

Because GLM failed again, the Owner-authorized manual fallback was used. This rule is explicitly **manual**, not model-generated.

Artifact identifiers in the temporary workspace:

- artifact id: `pi-art-manual-config-references-v1`
- approval id: `apr_code_tool_hook_pi-art-manual-config-references-v1`
- rule id: `rule-config-references-v1`
- lineage id: `lineage-config-references-v1`
- temporary ledger principle id: `11111111-1111-4111-8111-111111111101`

Policy semantics:

- applies to: `execute`
- trigger: action kind is `execute`, command classes intersect `[vcs_commit, vcs_publish]`, and `session.writeTargets >= 1`
- obligations: `investigate`, `verify`
- custom checks:
  - `reference_scan`: which repository-wide reference scan or equivalent inventory identifies every location that must change together?
  - `coverage_check`: what observable evidence shows scanned references were updated or intentionally excluded before commit or publish?
- suggested enforcement: start `remind`, escalate after 2 reminders, waiver quota 1

Validation evidence in the temporary workspace:

- `validateRulePolicyV2`: passed
- embedded tests: 6/6 passed
  - 1 source case
  - 2 positive cases
  - 3 negative cases
- fixed matrix: 10/10 passed, 0 failures

Human-readable trigger explanation:

> action kind is "execute"; version-control class of the command includes commit, push or publish; the lower bound on files modified in this session is at least 1

Chinese card summary:

> 当同时满足：动作类别是「执行命令」；命令的版本控制类别包含 提交、推送或发布；本会话已修改文件数的下限不少于 1时，要求 AI 先完成调查、验证，再继续执行命令。

English card summary:

> When all of: action kind is "execute"; version-control class of the command includes commit, push or publish; the lower bound on files modified in this session is at least 1, the agent must first complete Investigate, Verify before it continues command execution.

Honest quality judgment: the rule is only a rough approximation of the principle. The threshold had to be `session.writeTargets >= 1` because the real negative source decision point followed exactly one file write. That makes the rule broad: ordinary one-file work followed by a commit would also trigger. It is acceptable as a test fixture, but I would not trust it as a low-noise production rule without a more precise observable fact for “shared configuration/state reference”.

## 5. Temporary-workspace approval and shadow activation

The first approval attempt failed with the CLI-visible reason:

```text
activation_failed: invalid_artifact
```

The CLI did not expose the inner reason. A read-only reproduction of the production activation identity chain showed the true reason:

```text
candidate_missing
nextAction: Inspect the artifact dreamer lineage.
```

Evidence:

- the manual artifact initially had `lineageArtifactIds: []`
- the temporary ledger did resolve the candidate-derived principle identity
- the missing piece was artifact-to-dreamer lineage, not ledger membership

Production writer used to repair the temporary workspace:

```text
RuntimeStateManager.piArtifactStore.upsertArtifact
```

The writer attached the already-existing production-shaped dreamer/scribe artifacts to `lineageArtifactIds`. No hand-written SQL was used.

After that, the read-only resolver returned:

```text
status: resolved
principleId: 11111111-1111-4111-8111-111111111101
how: direct_validated
```

The delegated approval then succeeded in the temporary workspace at `2026-12-09T14:32:02.749Z`, producing shadow activation:

```text
act_code_rule-config-references-v1_92474b1d722aebf5551994aa8a26c77f08cc7f859d06a553dfaadde4e3e5e305
```

Approval authority record: Owner authorization quote: “让开发 AI 自己批”. The existing local Owner identity mechanism was used; no new or forged identity was created.

## 6. Temporary replay evidence

`pd rule replay` in the temporary workspace returned:

- `sourceCaseTriggered: true`
- artifact tests: 6/6 passed
- fixed matrix: 10/10 passed
- `sessionsWithApplicableActions: 1`
- `sessionsFirstTriggered: 0`
- `triggerShare: 0`
- `unknownShare: 0.4`
- `targetUnprovenShare: 0`
- `applicableJudgements: 10`
- `unknownJudgements: 4`

Interpretation: the embedded reconstructed source case triggers, but the copied legacy real trajectory did **not** produce a real session trigger during replay. Unknown facts dominate. This is not evidence of good real-world precision.

## 7. Temporary live-promotion rehearsal — blocked

A complete CLI promotion dry run was attempted with:

- activation id above
- artifact id above
- artifact digest `sha256:7af2a3419be1203135c230592e4d22c3985e79020adf5d789ba5a90fed5c4fe6`
- control version `1`
- idempotency key `task32-temp-promote-001`
- enforcement `remind`, escalate after 2, waiver quota 1

Result:

```text
decision: refused
reasonCode: promotion_readiness_unavailable
```

Passed hard checks:

- `activation_eligibility`
- `lineage_binding`
- `bounded_scope`
- `production_compile_load`
- `golden_trace`
- `runtime_compatibility`
- `host_liveness_composition`
- `owner_identity_configuration`

Failed hard checks:

- `emergency_controls`: `recovery_reachability_unverified`
- `runtime_shadow_evidence`: `shadow_telemetry_source_unavailable`

The second failure is structural for RulePolicy artifacts in PD 2.11.0. Implementation evidence:

```text
packages/pd-cli/src/commands/runtime-activation.ts:135-143
```

The function `readShadowSummaryForArtifactActivation` explicitly returns `unavailableShadowSummary('policy_shadow_evidence_shape_unavailable')` when the artifact content is a RulePolicy artifact, before reading telemetry. Therefore live promotion of this artifact shape cannot establish shadow telemetry through the current production readiness path.

The first failure is a second independent CLI blocker. Nearby CLI implementation comments state that the CLI can probe CLI-channel recovery capabilities but cannot verify Console-channel recovery evidence; it therefore fails closed until the Console process supplies channel evidence.

No production code was changed. No readiness gate was bypassed.

## 8. Real OpenClaw authority check — second hard blocker

Before any real write, only read-only copies were made under `.tmp` of:

- `state.db`
- `state.db-wal`
- `state.db-shm`
- `principle_training_state.json`

Observed current real OpenClaw state:

- `pd activation list` had already been verified as exactly two `prompt` activations and no code/RulePolicy activation.
- the copied current `state.db` contained exactly those same two prompt activations
- it contained 15 `principle_candidates`
- selected candidate `d3542ac7-d74a-4b3d-8157-74c7576558c9` was **absent**
- the copied current `principle_training_state.json` resolved that candidate as `missing` for both principle-style and rule-style identity lookup

Therefore even if RulePolicy promotion were not structurally blocked, the selected historical candidate is not part of the current real OpenClaw workspace authority. Using it in the real workspace would require recreating or importing governance lineage through a real production intake path, not merely activating an existing candidate.

## 9. Actions not performed

Because the temporary rehearsal failed and the current real workspace authority lacked the selected candidate, the Owner stop condition was reached. The following were **not** performed:

- no real `.pd` writes
- no real OpenClaw activation window
- no real OpenClaw block/remind/recovery test
- no registration or waiver command execution against a real session
- no Console labels in the real workspace
- no backup-for-write of real `state.db`/WAL/SHM, because the write phase was never entered
- no deactivation, because no real activation existed

There is therefore nothing to roll back. The real workspace was not mutated by this evaluation.

## 10. Unverified items required by the task

Explicitly unverified:

- Codex real-host behavior
- WorkBuddy real-host behavior
- real-host `remind` behavior
- communication principles
- OwnerDecision
- real OpenClaw block text shown to a model
- exact emitted recovery command round trip in real PowerShell
- waiver exhaustion and re-block behavior
- Console correct/incorrect labeling in a real host workflow
- OpenClaw remind degradation marker in a live host session

## 11. Overall assessment

End-to-end RulePolicy activation in PD 2.11.0 is **not proven**.

What is proven:

1. A real principle candidate can be selected and tied to real historical pain/tool evidence.
2. GLM 5.3 Flash still fails the P-5 output contract even with JSON-mode-first invocation parameters.
3. A manual RulePolicyV2 can pass validation, embedded tests, and the fixed matrix.
4. The activation identity failure `candidate_missing` can be repaired in a temporary workspace using a production artifact-store writer, without hand-written SQL.
5. Delegated approval can create a temporary shadow activation.
6. Production readiness correctly refuses promotion when evidence is missing or structurally unavailable.

What is not proven:

1. automatic rule generation quality;
2. live promotion of a RulePolicy artifact;
3. any real host block/remind/recovery path;
4. real-world precision of the manual rule.

## 12. Follow-up candidates, ordered by impact

1. **RulePolicy promotion/shadow evidence shape gap**: PD 2.11.0 explicitly marks RulePolicy artifact shadow telemetry unavailable before reading evidence, making live promotion unreachable through the current readiness path. Needs a product/architecture decision and implementation task.
2. **CLI emergency-control evidence limitation**: CLI promotion cannot verify Console-channel recovery evidence and fails closed. Decide whether Console-mediated promotion is the sole supported path or whether CLI needs a real evidence channel.
3. **CLI diagnostics swallow inner activation reason**: `pd activation approve --json` reported only `activation_failed: invalid_artifact` while the real reason was `candidate_missing` plus a concrete `nextAction`. Recorded as a diagnostics UX follow-up; intentionally not fixed here.
4. **Fact catalog gap for shared-reference principles**: the manual rule needed broad `session.writeTargets >= 1` because no precise fact represents “shared configuration/state references were inventoried/covered”. This creates false-positive risk.
5. **Model output contract remains too hard for GLM 5.3 Flash**: repeated schema failures集中在 `customChecks[].id` and mandatory test metadata. Do not weaken validation; consider output contract simplification/repair architecture in a separate Owner-approved task.
6. **Real workspace candidate authority drift**: the selected historical candidate is absent from the current real workspace candidate table and ledger. A real production intake/import path is required before such historical evidence can be activated.

## 13. Script artifacts

Committed helper scripts:

- `scripts/eval/rule-policy-real-host-e2e-eval.mjs` — single-case GLM generation harness, not wired to CI or npm test
- `scripts/eval/rule-policy-manual-fallback.mjs` — manual RulePolicy validation/fixture writer, not wired to CI or npm test

These scripts operate on `.tmp` copies/workspaces. They must not be pointed at a real workspace without a fresh Owner authorization and backup procedure.
