# 4. Stable MVP Contract IDs

The following IDs are repository-stable interfaces and may be referenced by PR templates, ADRs, SPECs and historical decisions.

Do not casually rename or remove them.

## `mvp-q-1-what-if-skip`

What happens if we do not do this?

For new product scope or a non-listed MVP addition, explain the actual consequence of skipping it.

If there is no concrete consequence or evidence of need, do not implement it.

## `mvp-q-2-how-observed`

How will the Owner or operator observe that it works?

Examples:

* UI behavior;
* CLI result;
* persisted fact;
* runtime event;
* testable externally visible behavior.

A feature with no meaningful observation path is incomplete.

## `mvp-q-3-how-disabled`

What is the rollback, disable or recovery strategy?

A new feature flag is **not automatically required**.

Prefer:

1. existing controlling mechanism;
2. existing feature flag;
3. reversible state/deactivation;
4. backward-compatible rollback — during Clean-Slate, reversible deactivation/rollback of currently active, Owner-approved principles, not historical-schema compatibility code;
5. new feature flag only when independent runtime disablement adds meaningful risk control.

Do not create feature flags merely because “we may want to turn this off later”.

## `mvp-q-4-emotional-value`

For Owner-facing product behavior, explain:

* what negative emotion is reduced;
* what positive feeling is created.

Use the emotional-value guide in the private docs:

`$PD_PRIVATE_DOCS_DIR/product/emotional-value.md`

(see §26 Private Docs Access)

For internal engineering work, state:

`N/A — no direct Owner-facing behavior.`

Do not generate ceremonial emotional-value prose.

---

# 5. MVP Scope Triage

Existing subsystems may still use:

* MVP-Core
* MVP-Quiet
* MVP-Gone

according to ADR-0014 and current feature-flag policy.

Adding a capability to MVP-Core requires explicit Owner/maintainer approval.

Important:

> Unsolicited new functionality is not automatically implemented as MVP-Quiet.

If the task does not require it, record it as a follow-up rather than adding more dormant code.

---

# 6. Anti-pattern Stable IDs

These IDs remain stable stop/review signals.

They are not lexical bans; they identify reasoning patterns requiring scrutiny.

## `antipattern-future-extensibility`

“For future extensibility.”

Require evidence of a real current variation axis.

## `antipattern-completeness`

“For completeness.”

Completeness without present product value is not sufficient justification.

## `antipattern-new-research`

“New research suggests we should add X.”

Research may inform design but does not establish current PD product need.

## `antipattern-adr-accepted`

“The ADR was Accepted.”

Accepted historical text may have been amended or superseded.

Verify current applicability.

## `antipattern-review-missing`

“During review I noticed X is missing.”

A review observation is not automatically current-task scope.

## `antipattern-prep-next-phase`

“Prepare for the next Phase.”

Do not implement future-phase infrastructure before restart criteria are met.

## `antipattern-core-io`

“Add unregistered or misowned I/O to principles-core.”

Core I/O is not absolutely forbidden, but must belong to an explicitly registered architectural seam.

See:

`packages/principles-core/io-seam-registry.json`

---

# 16. Feature Flags and Rollback

Feature flags are governance assets with lifecycle cost.

New independently switchable runtime behavior needs an explicit rollback strategy.

Prefer:

1. existing owning flag/configuration;
2. existing deactivation/state mechanism;
3. backward-compatible rollback — during Clean-Slate, reversible deactivation/rollback of currently active, Owner-approved principles, not historical-schema compatibility code;
4. new feature flag only when independent runtime disablement adds meaningful risk control.

Do not create a flag for every bug fix, refactor, reader or helper.

When a new feature flag is legitimately required:

* use the current feature-flag SSoT;
* obey category/default rules;
* update required lifecycle metadata for quiet flags;
* verify the production loader actually consumes the flag;
* test flag-off behavior when relevant.

---

# 17. Owner-facing Emotional Value

For:

* Console/UI workflows;
* governance interactions;
* approvals;
* onboarding;
* surfaced product capabilities;
* Owner-facing information architecture;

read the emotional-value guide in the private docs:

`$PD_PRIVATE_DOCS_DIR/product/emotional-value.md`

(see §26 Private Docs Access)

Assess:

* uncertainty reduction;
* cognitive-load reduction;
* sense of control;
* clarity of cause/effect;
* interruption cost;
* trust.

For internal engineering work:

`Emotional value: N/A — no direct Owner-facing behavior.`

---
