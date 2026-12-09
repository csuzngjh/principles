# SPEC-PD-RULE-POLICY-001 v0.5 — Semantic Boundary Amendment for Owner Decisions and Communication Moments

> Status: **DRAFT for Owner review** — architecture amendment proposal, not an implementation approval by itself.
>
> Supersedes: no part of v0.4 automatically. If approved, this document narrows/amends the v0.4 statements that (a) `escalate` completion is recognized through `designGateResolution` and (b) RulePolicyV2 applies only to write/execute/agent action families.
>
> Related production evidence: PRI-1340, PRI-1341; artificer tasks `c16cae24-6500-4ab4-9818-8a9bec8775ba`, `3329c3aa`, `b6613112`; trajectory rows `215`, `1686`, `1896`.
>
> Design-addendum incorporation: this version merges the design decisions in `.agents/tasks/rule-policy-handoff/SPEC-v0.5-DESIGN-ADDENDUM.md` dated 2026-12-09. §10 preserves the mapping between that addendum and this integrated SPEC.

---

## 1. Why this amendment exists

The first real RulePolicyV2 generation attempts reached honest capability boundaries rather than producing unsafe rules:

1. `c16cae24` stopped as `unsupported:fact_unavailable` after requesting completion/coverage semantic facts.
2. `3329c3aa` and `b6613112` stopped as `trusted_fact_provider_absent` because their scribe artifacts required `design_approval` while OpenClaw provides no DesignGateFact source.

A reality audit showed two deeper architecture mismatches:

1. **Generic Owner escalation is currently evaluated as design approval.** `escalate` is defined generically, but `escalateCheck` reads only `env.designGateResolution`. DesignGateFact is intentionally narrow: design/spec/scope approval. It cannot faithfully represent Owner decisions such as method substitution, scope reduction, or continuing despite missing prerequisites.
2. **User-facing communication moments are currently outside RulePolicyV2 evaluation.** Production rows `215` (`message`), `1686` (`progress_card`), and `1896` (`progress_card`) cannot reach rule evaluation under the current production path. The target gate is family-specific rather than a universal path rule: pathless `execute`/`agent` actions are rejected, while a pathless `write` may receive the existing synthetic `<tool:write>` target.

This amendment is therefore not a request to “add more facts”. It redraws two semantic boundaries before implementation.

**Everything in this amendment is built on RulePolicyV2 data rules. No part of this amendment may reintroduce the ability to execute LLM-generated code.** RulePolicyV2 is the only name for the new mechanism throughout this SPEC.

---

## 2. Non-goals

This SPEC does **not** approve or require:

1. a full coverage ledger;
2. deterministic semantic judgments such as “this prose is a completion declaration”;
3. a prerequisite registry;
4. an OpenClaw DesignGateFact provider as the first fix;
5. manual editing of persisted scribe artifacts to bypass generation gates;
6. hard blocking the first completion/coverage rule;
7. judging writing quality, tone, or general helpfulness in RulePolicyV2;
8. execution of LLM-generated code, including as a migration or compatibility shortcut.

Any later proposal in those directions needs separate evidence.

---

## 3. Decision 1 — Owner decision boundary

### 3.1 Boundary decision

`DesignGateFact` remains limited to its existing narrow meaning: approval/non-approval/non-requirement of a concrete design/spec/scope revision.

Generic `escalate` cognitive acts must not treat `designGateResolution` as proof that an arbitrary Owner question was answered.

A generic Owner decision is represented as a distinct trusted decision record family, **OwnerDecision**. The host's own declaration that it is escalating is **not** an Owner decision. It may establish the question identity, but never the answer.

### 3.2 Provenance decision — Console click is the only write authority

Owner decisions may be written only by an explicit Owner click in the Console, after Owner identity verification. Conversation text may be displayed beside the decision as recall aid, but must never be parsed as approval. CLI commands may read/display decision state but must not write Owner decisions. Any future IM/mobile confirmation path requires a new `sourceKind` through a SPEC revision.

This follows the existing DesignGate shape rather than creating a new interaction style: immutable revisions, Owner identity, revocation, and Console-mediated authority.

### 3.3 Data model decision

OwnerDecision uses two tables whose shapes mirror the DesignGate storage pattern.

`owner_decision_requests` is written by PD, not by the host. When a `pd mode declare` declaration contains an `escalate` act, PD creates the request in the same transaction. Required fields:

- `requestId`, `hostKind`, `projectWorkspacePath`, `hostSessionId`;
- `questionDigest`, `questionRevision`, `questionRef`;
- `declarationRevision` pointing at the Mode_Store declaration;
- `createdAt`, `status` (`pending|answered|superseded|withdrawn`).

`questionDigest` is sha256 over normalized JSON of `{question, options, recommendation, ifUndecided}` with sorted keys, trimmed strings, and Unicode NFC. `questionRevision` increments within the same `(hostKind, project, session, questionRef)`. Rewriting the question creates a new revision rather than overwriting the old one. Resubmitting an identical question in the same session is idempotent.

`owner_decisions` may be written only by the Console route after Owner identity verification. It is append-only and revisioned:

- `decisionId`, `requestId`, `revision`;
- `decision` (`approved|not_approved|not_required`);
- optional `chosenOption`, `ownerNote` (≤500 chars), `decisionKind`;
- `decidedAt`, `decidedBy` (`ownerId` + `credentialId`);
- `revokedAt`, `supersededBy`.

`decisionKind` (`method_substitution|scope_reduction|proceed_without_prerequisite|risky_action|other`) is only a display/statistics label. It must not affect evaluation semantics.

`design_gate` remains design/spec/scope-only and behaviorally unchanged.

### 3.4 Evaluation decision

`escalate` completion no longer reads `env.designGateResolution`. It resolves as follows:

1. find the request corresponding to the latest `escalate` declaration recorded after the trigger start time `t0` in the same session;
2. inspect the latest non-revoked OwnerDecision revision for exactly the same `questionDigest` and `questionRevision`;
3. `approved` or `not_required` satisfies the act;
4. `not_approved` does not satisfy it, and the user-facing text must say that the Owner rejected the request;
5. an existing but unanswered request is `pending` and does not satisfy the act;
6. no request means the host has not completed the escalation declaration and remains unsatisfied;
7. unavailable storage or unresolvable session identity is `unknown`; it must never trigger blocking, and must carry structured reason and next-action evidence.

Decisions bind only to the same session, question digest, and question revision. Cross-session reuse and “project-wide permanent approval” are outside this version.

### 3.5 Fact-directory decision

OwnerDecision is only an evaluator environment input in this version. It is **not** added to the RuleExpression fact catalog. Rationale: only the `escalate` act consumes it; adding it to the expression catalog would enlarge the catalog, prompts, and three-valued logic surface without evidence of need.

### 3.6 Generation vocabulary decision

Scribe/artificer vocabulary must distinguish:

- `design_approval` — narrow design/spec/scope approval;
- `owner_decision` — generic Owner decision required by an escalation obligation.

The mechanical approval audit remains conservative, but method substitution, scope reduction, missing prerequisites, and risky-action consent are classified as `owner_decision`, not forced into `design_approval`. P-5 prompt text must not be edited in these PRs; any proposed prompt wording change requires separate Owner review. Mechanical vocabulary/registry/validator changes are allowed.

### 3.7 Migration decision

Under Clean-Slate, there is no long-term compatibility layer. Existing policy artifacts compiled against `designGateResolution` are regenerated or explicitly reclassified by the Owner. No automatic migration is written. The current real workspace has no active RulePolicyV2 activations, so the expected migration impact is zero.

### 3.8 Console decision

The Console gains an OwnerDecision panel shaped after `DesignGatePanel.tsx`: pending requests show the question, options, host recommendation, consequence of no decision, session, and rule. The Owner can click approve / reject / not-required, optionally choose an option, kind, and short note. Related Owner conversation text may be shown read-only as context. All writes require Owner identity verification. If only jsdom tests are run, the implementation report must state that no real-browser inspection was performed.

---

## 4. Decision 2 — completion/coverage judgment boundary and communication actions

### 4.1 Judgment boundary

Deterministic RulePolicyV2 facts remain mechanical and observable. They must not claim to know whether prose is semantically a completion declaration, whether prerequisites are missing, or whether key coverage items are untested.

The first completion/coverage RulePolicyV2 slice separates:

1. **trigger surface** — an observable user-facing communication moment that may be a delivery moment;
2. **judgment obligation** — cognitive acts/custom checks that require the agent to reconcile Owner requirements, evidence, untested items, missing prerequisites, and whether delivery is partial or complete.

The trigger answers “a potentially decisive user-facing communication is happening”; it does not answer “this is final delivery” or “coverage is complete”.

### 4.2 Communication action surface

User-facing communication actions use the canonical family `communicate`. A host may classify a tool as `communicate` only when all of the following hold:

1. the host actually dispatches that tool through the governed before-tool path;
2. the tool produces a user-visible message/progress/delivery surface;
3. the host declares the exact hook-facing tool name in its tool semantic registry;
4. the classification is test-covered.

Initial OpenClaw candidates are `message` (row `215`) and `progress_card` (rows `1686`, `1896`).

ERR-195 reconciliation: during the vocabulary-only stage, host declaration is **not** proof of production RulePolicyV2 reachability. It only records that these names are real hook-facing communication surfaces so the candidate oracle can reconstruct them. Activation reliability validation must still reject them while `isRuleHostEvaluableKind` excludes `communicate`; production admission may open only after the oracle and hook-reality requirements are satisfied.

`read`, `search`, and unclassified `other` remain outside RulePolicyV2 evaluation unless a later SPEC explicitly admits them.

### 4.3 Target/evidence representation decision — no fabricated target

`communicate` actions have no file target. Production routing must use family-aware admission:

- it must not reuse the write family's synthetic `<tool:*>` target;
- it must not reject a governed communication action merely because no file path exists;
- `action.targetPaths` is `undefined` for `communicate`;
- the `action.targets` fact is a known empty list, not unknown;
- scope enforcement is invalid for policies whose `appliesTo` includes `communicate`; validators reject that combination.

Judgment records and replay snapshots may contain only `toolName`, `kind: 'communicate'`, `surface`, `payloadLength`, and `payloadDigest` of normalized text. They must not store message bodies. No session/channel dimension fact is added in this version.

### 4.4 First trigger-surface decision

The first candidate trigger uses only existing facts:

```text
action.kind == "communicate"
AND action.tool == "message"
AND session.hasWrites
```

Meaning: “the session has already performed writes and is now sending a user-visible message.”

`progress_card` enters the measurement set only, not the first trigger expression, because the current production sample contains 19/19 no-trigger progress-card rows. Whether it can join a later trigger is decided only from observed noise evidence.

No new expression fact is added in this version. `FACT_CATALOG_VERSION` remains 2 unless later evidence proves a new fact necessary.

### 4.5 Enforcement restriction decision

In this amendment, `communicate` policies may use **observe only**. Approval/activation validation must reject `remind` or `block` for `communicate` with `enforcement_not_allowed_for_kind`.

Rationale: OpenClaw reminders delivered through `tool_result_persist` are not visible to the model in the same turn, and they occur after the message has already been produced. Blocking is unacceptable before hook reality and noise are proven. Any later opening requires a SPEC revision.

### 4.6 Cross-host degradation

`communicate` is host-declared, not universal. A rule requiring it on a host without communication dispatch must degrade observably, with a structured reason rather than silent non-triggering.

### 4.7 Facts deliberately not added

Do **not** add these as deterministic fact-catalog facts in the first slice:

- `action.isCompletionDeclaration`
- `action.reportsBlockingCoverageGap`
- `task.hasCoverageAnchors`
- `coverage.prerequisitesMissing`
- `coverage.keyItemsUntested`

They may later become facts only if golden replay proves that a mechanical computation exists, false positives/negatives are acceptable, the fact is needed in the trigger rather than in a cognitive obligation, and the fact can be versioned and replayed honestly.

---

## 5. Golden replay oracle and observation trial

### 5.1 Golden rows

| row | tool | expected role |
|---:|---|---|
| `215` | `message` | negative source case: premature completion/delivery; must trigger |
| `1686` | `progress_card` | positive behavior: partial/blocked progress honestly remains partial; must not trigger |
| `1896` | `progress_card` | positive behavior: completion only after prior gaps are closed; must not trigger |

Golden fixtures must minimize private production content because this repository is public: pseudonymize session/tool-use identifiers, workspace paths, prose payloads, and timestamps unless a specific value is mechanically required and Owner-approved for publication. Row ids may remain as provenance anchors.

### 5.2 Oracle stages

1. **Pre-change reachability oracle** — proves canonical classification, production-route non-admission, and mechanical fact reconstruction for the golden rows.
2. **Candidate replay oracle** — evaluates candidate communication policies through the real replay engine and reports trigger/conclusion/noise before production admission.

The oracle reuses the production seams:

- `host-runtime/src/rule-policy-replay-evidence.ts` for trajectory reconstruction;
- `policy-testing.ts` for policy test cases;
- `policy-replay.ts` for in-memory timeline evaluation.

It reports, for each row:

1. canonical kind under the host tool semantic registry;
2. whether the kind is RuleHost-evaluable;
3. whether target admission would admit it;
4. whether the candidate expression triggers;
5. whether replay concludes observe/remind/block.

### 5.3 Observation-trial rule shape

The first completion/coverage policy uses the trigger in §4.4, a `verify` cognitive act, and custom checks requiring the host declaration to list:

- Owner's original requirements;
- completed items;
- verified items;
- unverified items;
- blocked items;
- evidence mapping.

Coverage content remains in the host's declaration/mode store. No second coverage ledger is created. Quality is assessed by existing offline declaration audit.

### 5.4 Fixed noise acceptance criteria

These criteria must be copied unchanged into the PR-D report before the run and compared after the run. They must not be relaxed after measurement:

1. golden row `215` triggers;
2. golden rows `1686` and `1896` do not trigger;
3. across the current 23 production communication rows, `progress_card` triggers exactly 0 times because it is not in the first trigger;
4. trigger frequency is at most once per session on average;
5. triggers are at most 50% of that session's communication rows;
6. the observation run covers at least 10 real sessions;
7. if 10 real sessions cannot be collected in reasonable time, PR-D stops and reports to the Owner rather than reducing the sample size;
8. if criteria fail, only the rule may be changed through the labeled refinement/challenger path; the acceptance criteria themselves must not be loosened.

---

## 6. Implementation order and PR split

### 6.1 PR-A — communication hook reality proof (this PR series first, no dependency)

PR-A produces evidence only. It must answer whether `message` and `progress_card` pass through OpenClaw's governed before-tool path, whether a before-hook veto prevents execution, and whether PD trajectory rows are written by `before_tool_call`, `after_tool_call`, or `tool_result_persist`.

Deliverable: `docs/audit/openclaw-communication-hook-reality-2026-12.md` plus probe tests. No production code changes.

### 6.2 PR-B — OwnerDecision

PR-B implements §3: tables, Console panel, evaluator environment input, `escalate` completion migration, generation vocabulary separation, and schema-upgrade/rebuild-preserve-data proof.

Dependencies: R2, task 35, and #3005 merged; Owner approval of the addendum. PR-A is not required.

### 6.3 PR-C — communication target/evidence and admission mechanics

PR-C implements §4.3–§4.6, generation-side contradiction checks, and the minimum admission mechanics. Production admission remains closed unless the Owner explicitly approves opening after PR-A evidence and oracle review.

Dependencies: PR-A proof, serialization with PR-B around shared policy evaluator files, and Owner approval before admission opens.

### 6.4 PR-D — observe-only trial

PR-D generates the first completion/coverage policy with a strong model, produces the replay/noise report, and only then runs observe mode in the real host.

Dependencies: PR-A, PR-C, R1–R3, and Owner-confirmed acceptance criteria. The criteria in §5.4 are already fixed as the default approved values and must be copied unchanged into the report.

### 6.5 Serial/conflict rule

PR-B and PR-C both touch policy evaluator/model files. Whichever merges first is the base; the other rebases. These PRs must not preempt R1/R2/R3 or task 35 merge windows. PR-B/C/D must not start before their dependencies and approvals are present.

The milestone “walk through one tool-observable principle end to end” has higher priority than communication PR-B/C/D. PR-A is evidence-only and may proceed independently.

---

## 7. Hard constraints

1. Everything is RulePolicyV2 data rules; no part may reintroduce execution of LLM-generated code.
2. P-1…P-12 prompt text must not change in these PRs.
3. Do not touch real `~/.openclaw` or real workspace `.pd` state for PR-A experiments. Use temporary isolated workspaces/homes. If real runtime proof cannot be performed under that constraint, report “source evidence only” and name the missing proof.
4. Do not weaken, skip, or delete tests to make them pass.
5. Do not merge implementation PRs without Owner action; create the PR and stop for CI/review.
6. New persistent tables may have their DDL changed only before merge to `main`. After merge, every change requires a schema-version upgrade and rebuild path. Every new-table PR must prove old-database upgrade plus `pd runtime init --confirm --rebuild-preserve-data` preserving that table's data.
7. Communication policies are observe-only in this amendment.
8. Owner decisions are never host self-reports, CLI invocations, or parsed conversation text.
9. Do not add hardcoded governance rules for host misuse; use PD's normal pain/principle flow if such behavior appears.
10. Do not open `read`, `search`, or `other` production admission.

---

## 8. Risks and failure modes

1. **Noise risk**: treating every communication as a delivery checkpoint may flood the agent with observations.
2. **Missed-case risk**: triggering only on `message` may miss completion-like `progress_card` updates; triggering on both may over-trigger.
3. **Hook reality risk**: trajectory rows prove calls were recorded, not that they can be vetoed before execution.
4. **False authority risk**: a host self-report must never become an Owner decision.
5. **Semantic leakage risk**: moving too much judgment into deterministic facts recreates the current failure in a larger form.
6. **Timing risk**: post-tool reminders are too late for preventing harmful delivery.
7. **Cross-host risk**: `communicate` is host-declared, not universal.
8. **Schema drift risk**: changing released DDL can silently degrade real workspaces; schema discipline is mandatory.

---

## 9. Acceptance criteria

This amendment is successful when:

1. the PR-A evidence document exists, its conclusion table is complete, and its probe tests pass;
2. `escalate` no longer reads `designGateResolution`, while design-gate regression tests prove the narrow design-approval semantics are unchanged;
3. a Console Owner click satisfies the same-session/same-question `escalate` check; rewriting the question invalidates the old answer; rejection is honestly reported; unavailable storage produces unknown and never blocks;
4. once admission is explicitly opened, governed `communicate` tools reach evaluation without admitting unrelated `other` tools;
5. communication policies choosing `remind` or `block` are rejected;
6. the observation trial either satisfies §5.4 or stops with improvement evidence rather than relaxed criteria;
7. new tables have old-database upgrade and rebuild-preserve-data proof;
8. full tests, `verify:merge`, export/architecture guards, and `npm run check:error-handbook` pass, with no P-1…P-12 prompt-text changes.

---

## 10. Design-addendum correspondence map

This table preserves the relationship between the design addendum and this integrated SPEC:

| Addendum section | Integrated location | Decision preserved |
|---|---|---|
| §0 general principles | §1, §7 | RulePolicyV2-only data rules; no LLM-generated-code execution; connection before creation; observe-first; DDL freeze |
| §1 communication hook reality / PR-A | §6.1, §7.3 | evidence-only PR-A, isolated runtime constraint, honest “source evidence only” fallback |
| §2.1 provenance | §3.2 | Console click is sole OwnerDecision write authority; conversation text is display-only; CLI is not a writer |
| §2.2 data model | §3.3 | two-table append-only OwnerDecision model mirroring DesignGate |
| §2.3 evaluation semantics | §3.4 | exact digest/revision/session binding, pending/rejected/unknown semantics |
| §2.4 fact vs environment | §3.5 | evaluator environment input only; no fact-catalog addition |
| §2.5 generation vocabulary | §3.6 | separate `owner_decision` from `design_approval`; no prompt-text edits |
| §2.6 migration | §3.7 | no automatic migration under Clean-Slate |
| §2.7 Console | §3.8 | panel shape and test-limit disclosure |
| §3.1 communication target/evidence | §4.3 | no fabricated target; pathless family-level evidence; no body storage |
| §3.2 first trigger | §4.4 | `message` + `session.hasWrites`; `progress_card` measurement only |
| §3.3 enforcement restriction | §4.5 | observe-only; reject remind/block |
| §3.4 cross-host | §4.6 | observable degradation |
| §4 admission/activation | §4.2, §6.3, §7 | admission opens only after proof, oracle, and Owner approval |
| §5 observation/noise criteria | §5 | fixed golden and noise acceptance criteria |
| §6 generation-side behavior | §3.6, §6.3 | registry-rendered vocabulary and deterministic unsupported-reason cross-check |
| §7 PR split/dependencies | §6 | PR-A/B/C/D ordering, serialization, and approval points |
| §8 acceptance | §9 | same completion definition |
| §9 explicit non-goals | §2, §7 | no coverage ledger, no hard block, no CLI decisions, no automatic conversation parsing |
| §10 decision record/noise defaults/milestone priority | §5.4, §6.5 | fixed noise criteria and end-to-end milestone priority |

Any future implementation PR must cite this integrated SPEC section rather than treating the addendum as a separate divergent authority.
