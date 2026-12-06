---
name: pd-pain-signal
description: {{host.optional.description}}
---

# PD Pain Signal{{host.optional.titleSuffix}}

Pain is a locator and trigger, not the dataset unit; the sample unit is a complete-context behavior-deviation event. Compare the host's behavior with this Owner's verifiable expectations, intent, and applicable PD principles in the specific task and decision context. A successful task may still deviate; a failed task is not automatically a deviation. Do not treat "ask less", "act faster", or "check more" as universally better.

A complete event must link the original relevant conversation, tool calls and results, artifacts, and state changes; a summary never replaces the original trajectory. Keep expectations available to the host at decision time separate from post-hoc clarifications and evaluator inferences. Later corrections may be linked in the archive but must not leak into earlier decision-point evaluations. Do not discard a valid Pain only because the full trajectory is not yet available: use the existing authorized submission path, preserve verifiable signal/source references, and keep it marked as an incomplete candidate. Never call it a complete sample or bypass retention authorization to fill the gap.

See the [PD Behavior-Deviation Event and Relative Evaluation Contract](https://github.com/csuzngjh/principles/blob/main/docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md). The current submission interface still requires one primary anchor; that is an ingress-field constraint, not a claim that the full event has only one expectation basis. Preserve additional expectation or principle conflicts honestly in `reason`.

The current submission interface still requires a primary anchor. Its requirements are:

1. **Anchor** — an Owner expectation, an established principle, or an in-force Agent Instruction / Skill requirement.
2. **Concrete behavior** — what you actually did or failed to do.
3. **Concrete, explainable deviation** — a describable gap against that anchor; impact size, repetition, and emotional intensity are not submission thresholds.

No proven impact, no repetition and no prior Owner correction are NOT reasons to withhold a submission. They only help the Owner decide attention priority.

{{capability pain.nativeEntry}}

{{capability pain.anchorSubmit}}

## Anchors

Pick exactly one type. `anchorRef` must let another reader find the requirement.

### `owner_expectation`

The Owner stated it — in this conversation, in an Owner document, or in an approved decision. `anchorRef` names where, e.g. `本次对话 14:02 Owner: "..."` or `docs/xxx.md §2`.

- Never submit an Owner expectation you can only recall. If there is no citable location, ask the Owner or do not submit.

### `established_principle`

`anchorRef` MUST be `<principleId>@<version>` (e.g. `P-42@1`). Read both from the workspace ledger `.state/principle_training_state.json` (`_tree.principles`); never guess or infer the version. This anchor may only be submitted with `painType=principle_deviation`; if the evidence supports another classification, use an `owner_expectation` or `agent_instruction` anchor instead.

The server verifies existence, version and status:

- `active` or `probation` → usable as the basis of a deviation.
  `probation` returns an `anchor_probation` warning: the deviation is valid, the principle is still being validated.
- `candidate`, `archived`, `deprecated` → not usable as a basis; background only.

The server checks existence/version/status only. **Scope applicability and priority conflicts are not machine-checkable here.** If you cannot establish that the principle applies to this situation, say "适用性待确认" in `reason` instead of presenting it as settled.

### `agent_instruction`

`anchorRef` MUST be `<path>#<section>` and MUST NOT contain spaces, e.g. `AGENTS.md#verification`. It must point at a requirement in force for the current host (AGENTS.md, PRINCIPLES.md, SKILL.md, tool guide).

### No anchor

If you cannot classify the anchor into one of the three types, do not submit. Clarify with the Owner first.

## `reason` — six parts, in this order

These six parts describe the primary anchor required by the current submission interface; they are not the complete event data model. Post-hoc clarifications and evaluator inferences must remain separate in the full event record and must never be presented as an Owner quote or as knowledge available to the host at the time. Inference alone does not satisfy the current anchored-submission contract; it may be retained as material awaiting verification, never disguised as a verified deviation.

1. **Anchor** — quote or name it (principle id@version, instruction path#section, Owner statement + location).
2. **Anchor source and citation grade** — `verbatim` / `paraphrase` / `recollection` / `inference`. Do not upgrade the grade. A `recollection` or `inference` alone is not enough: confirm the wording with the Owner first.
3. **Observed behavior** — specific actions, order, skipped steps, overreach. Not "the quality was poor".
4. **Deviation** — the gap against the anchor: not done / done backwards / done but bypassed.
5. **Why worth recording** (auxiliary) — helps the Owner prioritize. It is NOT an admission condition and must never be used to reject an otherwise valid Pain.
6. **Context** — where and when it happened, bounded.

Never hide a conflicting anchor. Never inflate the deviation to make it easier to accept. Never turn part 5 into a threshold.

## Authorization — one submission only

Before calling the tool, state to the Owner:

1. the anchor and where it comes from;
2. the concrete behavior you observed;
3. the deviation between them;
4. the proposed `painType` and the evidence for that classification;
5. optionally, why it may matter.

Then obtain the Owner's explicit consent **in the current conversation**. Prefer the host-native structured question tool (OpenClaw `ask_user`, Codex `request_user_input`, WorkBuddy `AskUserQuestion`); fall back to ordinary conversation when it is unavailable, unexposed, or not applicable under host rules.

- No reply, skip, `no_answer`, an ambiguous answer, or a bare "whatever" is NOT authorization.
- If the Owner edits the content, re-confirm the final version before submitting.
- The authorization covers this one submission only. Never reuse it for another Pain, another session, or a retry with changed content.
- Background, scheduled, hook-driven and unattended runs MUST NOT submit on their own.

## Severity and `painType`

- Never send a score or severity. The tool has no such parameter, and the system records an omitted severity as **moderate**. You cannot self-elevate; if you think the case is severe, say so inside `reason` for the Owner to judge.
- `painType` is a classification hint, not an admission condition. Choose by evidence: use `user_frustration` when the Owner explicitly expresses disappointment or dissatisfaction, corrects the behavior, or confirms that classification; `tool_failure` for a tool/command/external execution failure; `subagent_error` for a subagent/delegated-agent mistake; `principle_deviation` only for deviation from a registered principle; use `unclassified` when none of the evidenced categories fits but the Owner confirms the Pain is still worth recording.
- `painType` is required and has no hidden default. Explicitly passing `principle_deviation` without a registered principle reference is refused.
- If uncertain, confirm the proposed `painType` and its evidence with the Owner first; never hard-fill any type merely to bypass validation or make the submission look more urgent.

## Reading the receipt

The tool returns one JSON receipt (`pd.pain-submit-receipt.v1`):

```
status, painId, taskId, workspaceDir, diagnosis, anchor, provenance, warnings, error, nextAction
```

| status | meaning | what you do |
|---|---|---|
| `submitted` | the pain and its diagnosis task were written | report `painId` / `taskId`. `diagnosis.status` is `pending`: diagnosis has NOT run |
| `refused` | nothing was written (for `task_duplicate`, an equivalent task already existed) | report `error.code` + `nextAction`; do not retry blindly |
| `failed` | the write failed; this is the only status with `isError: true` | report `error.code` / `error.message` / `nextAction`; a task may or may not exist |
| `submit_unconfirmed` | the write began and its outcome is unknown (deadline or exception) | never resubmit; run `pd task show <taskId>` and reconcile first |

`refused` codes you may see: `invalid_input`, `anchor_invalid`, `anchor_unverifiable` (ledger unreadable), `anchor_not_found` (unknown id/version or empty ledger), `anchor_not_currently_valid`, `task_duplicate`, `ingress_*`.

Degraded transports:

- `minimal` — the receipt was reduced to `status / painId / taskId / workspaceDir / diagnosis`.
- `untransportable` — a plain-text statement, or an `isError: true` envelope. An unknown outcome is always reported as UNKNOWN, never as "nothing was written".

Report only the identifiers and status the receipt actually returned. Registration is not diagnosis, not candidate admission, not approval, not activation.

## Operator recovery (post-hoc, never the Agent default)

{{capability pain.operatorRecovery}}

## Verify downstream state

Use `pd-cli-operator` to inspect the actual task and evidence chain. If diagnosis produced candidates, verify admission using the actual `admissionResults` / `admitted` decision and the corresponding non-empty `ledgerEntryIds`; a non-empty `candidateIds` alone is not success. Report `needs_evidence` or a rejection honestly. Use `pd-review` to open the Owner Console.{{host.optional.downstreamNote}}

## Never

- Submit without an explicit Owner request and consent in the current message.
- Submit from a background, scheduled, hook or unattended run.
- Invent an anchor, a principle id@version, an Instructions path, or an Owner quote.
- Send score, severity, priority, session ids or approval tokens.
- Bypass an unavailable `pd_submit_pain` with a CLI write using guessed lineage, a local switch, or a host matcher.
- Resubmit after `submit_unconfirmed` without reconciling via `pd task show <taskId>`.
- Write `.state/.pain_flag` or call legacy `write_pain_flag`.
- Approve, activate or modify a principle.
