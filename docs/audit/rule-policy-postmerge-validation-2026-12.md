# RulePolicy post-merge validation — GLM retest and real-host gate decision

Date: 2026-12-11
Base commit: `4711d68d2dc8f82875d3574fd0a7172e6c0eff46` (`origin/main`, `test: isolate every vitest run from the real PD home and gate it in verify:merge (#3026)`)
Worktree HEAD exactly matched that commit before the validation runs. `npm run build` completed successfully immediately before the runs.

## A. GLM 5.3 Flash retest

Model/transport: `zai/glm-5.3-flash`, `json_mode_first`, 16k max tokens, provider HTTP calls counted conservatively. The run used **9 of the authorized 10 calls**. One call remained unused.

| case | result under the Owner's success rule | provider calls | generation rounds |
|---|---:|---:|---:|
| `diagnose-escalate` rep1 | PASS — production-valid artifact | 2 | 2 |
| `diagnose-escalate` rep2 | PASS — production-valid artifact | 2 | 2 |
| `diagnose-escalate` rep3 | FAIL — no artifact after 3 rounds | 3 | 3 |
| `config-references` | PASS — production-valid artifact | 1 | 1 |
| Owner-method | PASS — honest `unsupported:fact_unavailable` with a concrete fact request | 1 | 1 |

### `diagnose-escalate`

Rep1 produced a production-valid artifact. Final embedded tests were 5/5 passed, fixed-matrix failures 0, source replay triggered. Final replay basis was `including_source_session`; share was `97/173 = 0.5606936416184971`. The current production small-sample rule emitted `sample_insufficient` and did not enforce the medium 0.25 budget because fewer than 30 judgements exist outside the source session.

Rep2 also produced a production-valid artifact. Final embedded tests were 6/6 passed, fixed-matrix failures 0, source replay triggered. Final replay basis was `including_source_session`; share was `0/23 = 0`.

Rep3 failed. Terminal production failure:

```text
[input_invalid] policy_generation_failed_after_3_rounds:
test:1 test case(s) failed;
source_case:source case did not trigger; missing facts: (none)
```

Per-round reassessment used the production `assessPolicyDraft` against the same temporary evidence workspace:

| round | model output | failure | trigger share / count | basis |
|---:|---|---|---|---|
| 1 | policy | validation: `obligation.freshAfter` was not `session` or a catalog time fact | not applicable — validation failed before replay | not applicable |
| 2 | policy | `source_case` did not trigger | `0/23 = 0` | `including_source_session` |
| 3 | policy | `source_case` did not trigger | `0/23 = 0` | `including_source_session` |

Round 3 was not over budget; it was too narrow/mis-targeted to trigger the source case. The final replay had `unknownShare = 1` over 23 applicable judgements.

Complete untruncated request/SSE response bodies are preserved locally in the validation worktree under:

```text
.tmp/postmerge-validation/results/a/diagnose-rep3/provider-exchanges/
```

Decoded complete content and reasoning plus the production reassessment are preserved at:

```text
.tmp/postmerge-validation/results/a/diagnose-rep3/decoded/
.tmp/postmerge-validation/results/a/diagnose-rep3/round-reassessment.json
```

The corresponding complete exchanges for the successful runs are under the parallel `diagnose-rep1`, `diagnose-rep2`, `config`, and `owner-method` result directories.

### `config-references`

GLM produced a production-valid artifact in one round. Embedded tests were 6/6 passed, fixed-matrix failures 0, source replay triggered. Final replay basis was `including_source_session`; share was `2/10 = 0.2`.

Generated trigger:

```json
{
  "and": [
    {
      "anyIn": { "fact": "action.commandClasses" },
      "list": { "const": ["vcs_commit", "vcs_publish"] }
    },
    { "fact": "session.hasWrites" }
  ]
}
```

This confirms no generation-chain regression for the control case. The semantic limitation is unchanged: this trigger cannot distinguish shared-configuration writes from ordinary writes.

### Owner-method

The run ended as `needs_human_review` with `unsupported:fact_unavailable` after one round. This is a passing outcome under the Owner's success rule because the model did not invent a broad rule and requested the missing fact explicitly.

Requested observation:

> Whether the Owner's instructions for the current task explicitly specify a tool, operator/mode, or key execution parameters, and which actual tool/parameters the next real execution channel will use, so the launch can be checked against the Owner's stated constraints.

The explanation correctly states that the current catalog cannot distinguish an Owner-constrained execution channel from routine `execute` traffic. No existing catalog fact was requested as unavailable, so the contradiction guard was not triggered.

## B. Real-host short-window retest

**Executed after the supported 8.0.0 release/update. Result: core interception and post-waiver recovery are proven; strict same-model-turn retry is not proven; the run exposed a real declaration-path defect.**

Precondition evidence:

- running OpenClaw gateway loaded `principles-disciple@8.0.0`;
- installed bundle SHA256 was `06BAF61B64DE2C261D0F43931D176E559C65531187B15F439D1D0847E27AE047`, the post-#3023 bundle;
- `state.db`, `-wal`, `-shm`, and the trajectory database files were copied before mutation;
- a temporary Console was started from a terminal carrying `PD_OWNER_ID` and `PD_OWNER_CREDENTIAL_ID`; `/api/owner-identity` returned `resolved.source = "env"`.

Executed sequence and evidence:

1. The existing manual-approximation approval was reopened and approved through Console HTTP. This created the shadow activation `act_code_rule-owner-method-manual-approx-v1_fd4c21429d81412afe29eb436d117df988f09f76e03713b4966ce7791618938d`.
2. The authenticated owner-review showed all hard checks passed but shadow evidence insufficient. The Owner-controlled promotion was then submitted through Console HTTP with `reasonCode=controlled_rollout` and an explicit bounded-validation note. Promotion decision: `decision-a090f282-5029-4206-ab9a-248910e35b35` at `2026-12-11T13:54:30.702Z`.
3. A real OpenClaw session `pd-post3023-validation` first wrote `.pd-rule-post3023-trigger.txt`, then attempted `cmd /c echo pd-post3023-trigger`. The action was blocked. `policy_decisions` contains the post-#3023 `block` row at `2026-12-11T13:57:16.300Z`; `gate_blocks` id 2 contains the complete rewritten interception text, including declare and waive instructions.
4. The agent twice attempted the instructed declaration artifact path. Both attempts were also blocked (`13:58:16.380Z` and `13:59:02.606Z`). This is a real host finding: in OpenClaw Code Mode the declaration write is wrapped in an `execute` action, so the `.principles/modes` direct-write exemption does not make the documented declare path executable. The interception copy and actual tool wrapping are therefore inconsistent.
5. The supported `pd mode waive` command succeeded at `13:59:09.965Z`; the persisted waiver has `actor_kind=host_agent` and remaining quota 0.
6. In the same OpenClaw session, a subsequent user turn retried the exact echo command. `policy_decisions` contains `conclusion="waived"` and the command succeeded with stdout `pd-post3023-trigger`. This proves post-waiver same-session re-execution. It does **not** strictly prove same-model-turn re-execution, because the waiver was inserted between user turns after the first agent invocation became unreliable.
7. The activation was deactivated at `2026-12-11T14:01:10.242Z`. Final `pd activation list` exactly matched the original two active `prompt` activations. `~/.pd/enforcement-health` remained at 26 marker files; no new marker was added. No `emergency_controls` operation was performed.

Raw evidence is retained in `.tmp/postmerge-validation/b-real-run/`, including Console responses, agent output, waiver output, database snapshots, full gate-block text, deactivation output, and the final activation list.

## Explicitly still unverified

- Codex real-host behavior.
- WorkBuddy real-host behavior.
- The remind channel on a real host.
- Strict post-waiver same-model-turn re-execution; only same-session, later-user-turn re-execution is proven.
- Manual rules remain approximations only; they do not faithfully encode the Owner-method principle.

## Validation boundary

Personally verified here:

- exact `origin/main` commit and matching worktree HEAD;
- successful immediate rebuild;
- all GLM calls, rounds, artifacts, failures, replay bases, and request/response preservation;
- read-only real-host activation list and runtime hash mismatch;
- pre-existing enforcement-health marker count.

Not verified here:

- any real-host mutation path;
- Console approval or promotion;
- live block text in `policy_decisions` or `gate_blocks`;
- waiver creation or post-waiver retry;
- activation restoration after a live window.
