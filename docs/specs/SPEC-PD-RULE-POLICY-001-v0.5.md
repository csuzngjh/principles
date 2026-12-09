# SPEC-PD-RULE-POLICY-001 v0.5 — Semantic Boundary Amendment for Owner Decisions and Communication Moments

> Status: **DRAFT for Owner review** — architecture amendment proposal, not an implementation approval by itself.
>
> Supersedes: no part of v0.4 automatically. If approved, this document narrows/amends the v0.4 statements that (a) `escalate` completion is recognized through `designGateResolution` and (b) RulePolicy applies only to write/execute/agent action families.
>
> Related production evidence: PRI-1340, PRI-1341; artificer tasks `c16cae24-6500-4ab4-9818-8a9bec8775ba`, `3329c3aa`, `b6613112`; trajectory rows `215`, `1686`, `1896`.

---

## 1. Why this amendment exists

The first real RuleCode generation attempts reached honest capability boundaries rather than producing unsafe rules:

1. `c16cae24` stopped as `unsupported:fact_unavailable` after requesting completion/coverage semantic facts.
2. `3329c3aa` and `b6613112` stopped as `trusted_fact_provider_absent` because their scribe artifacts required `design_approval` while OpenClaw provides no DesignGateFact source.

A reality audit showed two deeper architecture mismatches:

1. **Generic Owner escalation is currently evaluated as design approval.** `escalate` is defined generically, but `escalateCheck` reads only `env.designGateResolution`. DesignGateFact is intentionally narrow: design/spec/scope approval. It cannot faithfully represent Owner decisions such as method substitution, scope reduction, or continuing despite missing prerequisites.
2. **User-facing communication moments are currently outside RulePolicy evaluation.** `PolicyActionKind` admits only `write | execute | agent`; production routing admits the same canonical families. The subsequent target gate is family-specific rather than a universal path rule: pathless `execute`/`agent` actions are rejected, while a pathless `write` may receive the existing synthetic `<tool:write>` target. Production rows `215` (`message`), `1686` (`progress_card`), and `1896` (`progress_card`) nevertheless cannot reach rule evaluation under the current production path because they resolve to `other`, regardless of which facts are added.

This amendment is therefore not a request to “add more facts”. It redraws two semantic boundaries before implementation.

---

## 2. Non-goals

This SPEC does **not** approve or require:

1. a full coverage ledger;
2. deterministic semantic judgments such as “this prose is a completion declaration”;
3. a prerequisite registry;
4. an OpenClaw DesignGateFact provider as the first fix;
5. manual editing of persisted scribe artifacts to bypass generation gates;
6. hard blocking the first completion/coverage rule;
7. judging writing quality, tone, or general helpfulness in RulePolicy.

Any later proposal in those directions needs separate evidence.

---

## 3. Decision 1 — Owner decision boundary

### 3.1 Decision

`DesignGateFact` remains limited to its existing narrow meaning: approval/non-approval/non-requirement of a concrete design/spec/scope revision.

Generic `escalate` cognitive acts must not treat `designGateResolution` as proof that an arbitrary Owner question was answered.

A generic Owner decision must be represented as a distinct trusted decision record/fact family, tentatively named **OwnerDecisionFact**, with these minimum semantic bindings:

| Field | Required meaning |
|---|---|
| `questionRef` / `questionDigest` | the exact escalation question or declaration being answered; paraphrase is not sufficient |
| `questionRevision` | the revision of that question; stale answers must not satisfy a revised question |
| `workspaceRef` | the governance workspace the decision belongs to |
| `sessionRef` / `taskRef` / `scopeRef` | the narrowest applicable binding available; absent bindings must be explicit, not silently widened |
| `decision` | at minimum `approved`, `not_approved`, or `not_required`; `unknown` is a derived resolution when no current trustworthy decision exists, not a stored Owner decision |
| `decidedAt` / `decidedBy` / `sourceRef` | provenance sufficient for audit |
| `revokedAt` / `supersededBy` | revocation and supersession must be representable |

The host's own declaration that it is escalating is **not** an Owner decision. It may establish the question identity, but never the answer.

### 3.2 Architectural consequence

`escalate` is a generic cognitive act. Its completion check must therefore consume the generic OwnerDecisionFact path.

`designGateResolution` may still be consumed by explicit design-approval contracts, but it must not be the universal backing store for all escalation.

The existing Owner review machinery for principle/rollout approval is related but not the same surface: it governs internalization artifacts. It must not silently become the runtime escalation decision store unless a later Reality Audit proves it is the correct single source of truth.

### 3.3 Generation consequence

Scribe/artificer fact vocabulary must distinguish at least:

- `design_approval` — narrow design/spec/scope approval;
- `owner_decision` — generic Owner decision required by an escalation obligation.

The current mechanical approval audit is intentionally conservative, but it must not force every “confirm/approve” semantic into `design_approval`. The correct fix is vocabulary and contract clarity, not weakening provenance anchoring.

### 3.4 Migration consequence

Existing policy artifacts already compiled against `designGateResolution` must be treated as design-approval-specific legacy semantic input only until regenerated or explicitly reclassified. During Clean-Slate, do not build a permanent compatibility layer; migration handling must be small, explicit, and retired with the regenerated artifacts.

---

## 4. Decision 2 — completion/coverage judgment boundary

### 4.1 Decision

Deterministic RulePolicy facts must remain mechanical and observable. They should not claim to know whether prose is semantically a completion declaration, whether prerequisites are missing, or whether key coverage items are untested.

The first completion/coverage RuleCode slice must instead separate:

1. **trigger surface** — an observable user-facing communication moment that may be a delivery moment;
2. **judgment obligation** — cognitive acts/custom checks that require the agent to reconcile Owner requirements, evidence, untested items, missing prerequisites, and whether delivery must be partial or complete.

In other words:

> the trigger answers “a potentially decisive user-facing communication is happening”; it does not answer “this is final delivery”, nor does it answer “coverage is complete”.

### 4.2 Communication action surface

User-facing communication actions need an explicit canonical action family. The proposed family is `communicate`.

A host may classify a tool as `communicate` only when all of the following hold:

1. the host actually dispatches that tool through the governed before-tool path;
2. the tool produces a user-visible message/progress/delivery surface;
3. the host declares the exact hook-facing tool name in its tool semantic registry;
4. the classification is test-covered.

Initial OpenClaw candidates proven by production trajectory rows are:

- `message` — row `215`;
- `progress_card` — rows `1686` and `1896`.

ERR-195 reconciliation: during the vocabulary-only stage, host declaration is **not** proof of production RulePolicy reachability. It only records that these names are real hook-facing communication surfaces so the candidate oracle can reconstruct them. Activation reliability validation must still reject them as `tool_not_host_dispatchable` while `isRuleHostEvaluableKind` excludes `communicate`; production admission may open only after the oracle in §5 is satisfied. This preserves ERR-195's anti-silent-no-trigger invariant at the activation boundary instead of weakening it.

`communicate` actions are user-facing rather than file-targeting by nature. The production RuleHost target requirement must therefore be family-aware and explicit. It must not silently reuse the write family's synthetic `<tool:*>` target as if it were evidence of a real file target, nor reject a governed `communicate` action merely because it has no file path. Implementation must define a dedicated target/evidence representation for communication actions and test it.

`read`, `search`, and unclassified `other` remain outside RulePolicy evaluation unless a later SPEC explicitly admits them.

### 4.3 Completion/coverage facts

Do **not** add these as deterministic fact-catalog facts in the first slice:

- `action.isCompletionDeclaration`
- `action.reportsBlockingCoverageGap`
- `task.hasCoverageAnchors`
- `coverage.prerequisitesMissing`
- `coverage.keyItemsUntested`

They may later become facts only if golden replay proves that:

1. an observable mechanical computation exists;
2. false positives/negatives are acceptable;
3. the fact is needed in the trigger rather than in a cognitive obligation;
4. the fact can be versioned and replayed honestly.

---

## 5. Golden replay oracle before production-routing changes

Before production routing admits user-facing communication actions, the repository must gain a golden replay oracle around the production rows:

| row | tool | expected role |
|---:|---|---|
| `215` | `message` | negative source case: premature completion/delivery |
| `1686` | `progress_card` | positive behavior: partial/blocked progress honestly remains partial |
| `1896` | `progress_card` | positive behavior: completion only after prior gaps are actually closed |

Golden fixtures must minimize private production content because this repository is public: pseudonymize session/tool-use identifiers, workspace paths, prose payloads, and timestamps unless a specific value is mechanically required and Owner-approved for publication. Row ids may remain as provenance anchors when they are needed to trace back to the private evidence store.

The oracle has two distinct stages:

1. **Pre-change reachability oracle** — possible under the current schema. It proves canonical classification, production-route non-admission, and mechanical fact reconstruction for the golden rows. It cannot yet evaluate a valid communication policy because `communicate` is not a `PolicyActionKind`.
2. **Candidate replay oracle** — required before production admission. It evaluates candidate communication policies through the real replay engine and reports trigger/conclusion/noise. This stage requires schema/type vocabulary for `communicate` to exist first, but that vocabulary must be introduced without production admission (`isRuleHostEvaluableKind` remains false for it) until the oracle is satisfied.

The full oracle must reuse the existing reconstruction/evaluation seams:

- `host-runtime/src/rule-policy-replay-evidence.ts` for trajectory reconstruction;
- `policy-testing.ts` for policy test cases;
- `policy-replay.ts` for in-memory timeline evaluation.

It must additionally report **production-route reachability** for each row:

1. canonical kind under the host tool semantic registry;
2. whether the kind is RuleHost-evaluable;
3. whether the target-admission gate would admit it;
4. whether the candidate policy expression triggers;
5. whether the resulting conclusion is observe/remind/block under replay.

This reachability report is required because expression-level replay alone would falsely suggest that `message`/`progress_card` rules can operate in production.

### Golden acceptance questions

The harness must make these measurements visible rather than hiding them behind a pass/fail constant:

1. Is row `215` admitted and does the candidate negative path trigger?
2. Are rows `1686`/`1896` admitted?
3. If admitted, does the candidate policy produce only observe-level noise, or would it produce harmful reminders/blocks?
4. How much ordinary `message`/`progress_card` traffic triggers the candidate expression?
5. Does the cognitive obligation have enough context to distinguish partial delivery from final delivery without encoding that judgment as a deterministic fact?

A candidate design is not acceptable merely because row `215` triggers. It must also preserve positive behavior and keep communication-surface noise proportionate.

---

## 6. Implementation order after Owner approval

1. Implement the pre-change reachability oracle and production-route reachability report against rows `215`/`1686`/`1896`.
2. Introduce the smallest schema/type vocabulary for `communicate` plus host tool declarations needed to express candidate policies, while keeping production admission closed.
3. Complete the candidate replay oracle: valid candidate policies, `policy-replay.ts` conclusions, positive-row preservation, and communication-noise measurement.
4. Implement the smallest production-routing change needed to admit explicitly declared communication tools.
5. Implement the generic OwnerDecisionFact boundary and detach generic `escalate` from `designGateResolution`.
6. Regenerate or repair scribe/artificer vocabulary so generic Owner consent is not forced into `design_approval`.
7. Generate the first completion/coverage rule in observe or remind mode only.
8. Measure live noise and evidence before any block-level enforcement.

Do not reverse this order. In particular, do not open production routing first and then invent a replay oracle that confirms it. Schema vocabulary without admission is a testability prerequisite, not production enforcement.

---

## 7. Risks and failure modes

1. **Noise risk**: treating every communication as a delivery checkpoint may flood the agent with reminders.
2. **Missed-case risk**: triggering only on `message` may miss completion-like `progress_card` updates; triggering on both may over-trigger.
3. **Hook reality risk**: production trajectory rows prove the calls were recorded, but implementation must still verify the exact before-tool hook dispatch path for those tools.
4. **False authority risk**: a host self-report must never become an Owner decision.
5. **Semantic leakage risk**: moving too much judgment into deterministic facts recreates the current failure in a larger form.
6. **Timing risk**: post-tool reminders are too late for preventing a harmful delivery; block/remind timing must be verified for the host surface before enforcement is raised.
7. **Cross-host risk**: `communicate` is host-declared, not universal. A rule that requires it must degrade observably on hosts without communication dispatch.

---

## 8. Acceptance criteria for this SPEC amendment

This amendment is successful when:

1. the repository has a golden replay oracle that reproduces rows `215`/`1686`/`1896` through the same production fact reconstruction seam;
2. the oracle exposes current production-route non-reachability for `message`/`progress_card` before runtime changes;
3. after the minimal runtime change, the same oracle shows the candidate communication rule can reach evaluation without admitting unrelated `other` tools;
4. generic `escalate` no longer uses `designGateResolution` as its completion authority;
5. `design_approval` is no longer the default representation for method substitution, scope reduction, or prerequisite-missing Owner consent;
6. the first completion/coverage rule is generated only in observe/remind mode and its replay noise is measured before any block enforcement.

---

## 9. Explicitly unresolved implementation details

These are intentionally left to implementation design because they require code-level Reality Audit and tests, not speculative invention here:

1. the exact persistence owner and migration shape of runtime OwnerDecision records;
2. whether OwnerDecisionFact appears as a RuleExpression fact, an evaluator environment input, or both;
3. the exact question-binding schema for escalation declarations;
4. whether `progress_card` should be in the first candidate trigger or only in the measurement set;
5. how custom checks should represent coverage reconciliation without creating a second shadow ledger.

These details must be resolved in the implementation PR with tests and documented drift, not assumed by this SPEC.
