# AGENTS.md — Principles Disciple Engineering Constitution

> This file is the canonical engineering policy for AI agents working in the Principles Disciple repository.
>
> Tool-specific files such as `CLAUDE.md` and `GEMINI.md` may add tool/environment guidance, but MUST NOT redefine product boundaries, architecture policy, verification policy, stable rule IDs, or PR governance defined here.

---

# 0. Error Context — Do This Before Any Implementation

> This block sits at the top on purpose: the full constitution (~1700 lines) is **truncated when injected into an agent's context**, so §14's routing contract never reached the agent. §14 below remains authoritative; this is its executable summary.

1. **Before implementing**, run `npm run error:context -- --paths <expected-files> --signals <concepts>`. Read only the HIGH hits plus the MEDIUM hits your own judgment selects, and turn their `Must check` into concrete verification steps. Do not load the whole records tree.
2. **Before handoff / PR**, rerun `npm run error:context` (diff mode), reconcile any new HIGH hit, and record the **actual** router result in the PR's Error Experience / Task Risk Contract.
3. **Never treat a prose ERR as a control.** Only an executable gate (CI check) or a regression test proven red against the pre-fix state counts as evidence that a risk is covered. `npm run error:hotspots` items marked `ENFORCEMENT DECISION REQUIRED` must be triaged at PR review, not carried silently.
4. **Below the fold**: §25A (PD-Lab — Agent behavior-experiment infrastructure) sits near the end of this file and may be truncated from injected context. When a change touches the Agent behavior surface, read its authoritative guide `docs/process/PD-LAB-USAGE.md` directly.
5. **Windows checkout shell boundary**: run repository commands for Windows checkouts in Windows PowerShell with Windows Git and Windows-native paths. A path shaped `/mnt/<drive>/` is a stop signal; continue in Windows PowerShell or use a WSL-native clone. See `git-17-windows-wsl-path-boundary`.

---

# 1. Product Boundary — Read First

Principles Disciple (PD) is an **Owner-governed behavior internalization system for AI agents**.

Canonical product orientation:

* `docs/product/PRODUCT_IDENTITY.md`
* `docs/adr/0014-mvp-first-strategy-and-product-pivot.md`
* `docs/plans/post-mvp-conditional-roadmap.md`

PD owns:

* Owner-relevant behavioral evidence;
* diagnosis of repeated behavioral patterns;
* reviewable Principle proposals;
* Owner approval / rejection / archive decisions;
* reversible activation;
* later observation of behavior change.

PD does **not** own:

* general task execution;
* general agent orchestration;
* general-purpose memory;
* generic tool retry;
* generic LLM output repair;
* autonomous value decisions without an Owner.

Do not duplicate capabilities already owned by the host runtime unless repository evidence shows PD must own the responsibility.

PD remains **MVP-first** unless the Owner explicitly changes that direction.

For unsolicited adjacent opportunities:

> record them as follow-up candidates; do not automatically implement them.

### Pain and behavior-deviation evidence — mandatory

Pain is a locator/trigger, not the dataset unit. The dataset unit is a complete-context behavior-deviation event. Judge the host's actual behavior against this Owner's expectations, intent, and applicable PD principles at that time — never by task success/failure alone and never by universal preferences such as "ask less", "act faster", or "check more". A successful task can contain a deviation; an external failure after compliant behavior is not automatically a deviation.

Keep contemporaneous expectations the host could access, post-hoc Owner clarifications, and evaluator inferences explicitly separate. Preserve the original relevant trajectory and action evidence; summaries do not replace source records. A valid Pain signal may be retained as an incomplete candidate while evidence is missing, but it must not be counted or described as a complete event. Keep later corrections out of earlier decision-point inputs. When evidence or applicability is unclear, report uncertainty rather than inventing a gold answer.

The normative data and evaluation contract is [`docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md`](docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md). All repository agents and product-facing agent guidance must align with it.

## 1.1 Installed Runtime Boundary — Hard Rule

The following directories are **owned by the installer** (`npx create-principles-disciple`) and the running system. They are NOT part of this repository, even though they contain files with identical names and layout (`dist/server.js`, `pd-cli/dist/index.js`, …):

* `~/.pd/runtime/` — the installed canonical runtime (console, core, host-runtime, pd-cli, plugin);
* `~/.openclaw/extensions/principles-disciple/` — the OpenClaw plugin shell (its `core` is a symlink into the canonical runtime);
* `<workspace>/.pd/` — runtime state of a PD workspace (state.db, config, evidence).

**Agents and developers MUST NOT create, modify, or delete files under these paths.** The only legitimate writer is the installer/updater.

To change installed behavior: edit this repository, rebuild, and let the installer publish. To debug console/plugin behavior: run the dev server or CLI from this repository — never patch an installed file "just to try".

Incident 2026-09-03: `~/.pd/runtime/console/dist/server.js` was overwritten with a 16-byte natural-language placeholder outside any install run. Every subsequent PD Companion launch failed with the misleading `console_exited_with_code_1` until the file was restored from the repository build. Root cause class: identical-path confusion on a combined dev+prod machine, enabled by an unprotected install directory.

---

# 2. Engineering Constitution

These principles take precedence over TDD, BDD, Clean Code rules, design patterns, preferred function size, or other implementation methodologies.

## P1 — Evidence Over Assumption

Never implement from remembered architecture, stale documentation, issue wording, previous PRs, or SPEC assumptions alone.

Verify material facts using the current repository:

* production code;
* schemas/types;
* migrations/stores;
* production wiring;
* consumers;
* tests;
* configuration;
* runtime/database evidence when available.

A SPEC expresses intended change.

It does not prove current implementation reality.

---

## P2 — Survey Before Acting

Before substantial implementation, determine:

1. Where does the current behavior live?
2. What is the authoritative source of truth?
3. Which production path consumes it?
4. Which tests currently protect it?
5. Which existing abstraction owns this responsibility?
6. Is there already another implementation of the proposed mechanism?
7. What is the smallest verified gap?

Do not begin by designing a new subsystem.

Begin by discovering what already exists.

### P2.1 — Architecture Reality Audit

P2's failure mode in SPEC work: assuming

> problem observed → missing capability → create new abstraction

when the reality is often:

> existing capability → disconnected information flow.

Before implementing a medium or large SPEC, run a Reality Audit. Do not assume a capability is missing. Check:

1. existing capability;
2. existing data / contracts;
3. resolver / factory;
4. producer;
5. consumer;
6. missing vs disconnected.

Prefer **Connection Before Creation**: if an existing capability exists but is not connected, fix the connection before introducing new abstractions.

**Medium or large SPEC** generally includes:

* changes across multiple packages;
* new architecture boundaries;
* new contracts / interfaces;
* runtime behavior changes.

When uncertain, prefer performing a Reality Audit.

Reference:

* Detailed practice and historical decisions: Linear document "PD Architecture Reality Audit Practice v1.0".
* This section defines the executable minimum rule; `AGENTS.md` is authoritative and the Linear document is supporting detail, not a dependency.

---

## P3 — Minimal Change Surface

Solve the stated problem with the smallest coherent change.

Do not:

* perform unrelated refactors;
* redesign neighboring systems because they could be cleaner;
* add infrastructure for hypothetical future work;
* widen a PR because review discovered adjacent opportunities.

Adjacent improvements become follow-up work unless required for correctness or safety of the current task.

---

## P4 — One Source of Truth

A durable fact must have one authoritative owner.

Do not create an independent second truth for:

* Principle lifecycle;
* approvals;
* activation;
* Owner decisions;
* RuleCode state;
* internalization task state;
* governance facts;
* configuration;
* lineage.

Caches, projections, snapshots, read models, analytics and UI state must remain derived.

A read model must not quietly become a write authority.

---

## P5 — Verification First

Before implementation, determine:

> What evidence would convince us that this change is correct?

Choose the verification method based on the task:

* reproducible bug → regression test;
* pure logic / validator → unit or property test;
* Owner-visible workflow → BDD / scenario / E2E;
* SQLite / persistence → integration + round-trip;
* schema / API → contract test;
* CLI → real parser/registration test;
* host integration → production-path integration;
* cross-package contract → consumer test;
* security/safety boundary → negative/adversarial test;
* refactor → characterization + existing contract tests.

TDD and BDD are tools, not universal requirements.

Prefer tests that exercise the real public/production boundary over tests that only exercise internal helpers.

---

## P6 — Deep Modules, Stable Interfaces

Prefer modules that hide substantial complexity behind small, stable semantic interfaces.

Do not equate:

* small functions;
* many files;
* many interfaces;
* many services;
* many design patterns

with good architecture.

Ask:

> How much behavior does the caller receive for how much interface it must understand?

A useful abstraction increases that leverage.

---

## P7 — No Speculative Abstraction

Do not create interfaces, adapters, factories, registries, providers, strategies, managers, extension points, background processes, feature flags, or new subsystems for hypothetical future requirements.

A seam should represent a real variation axis.

Useful heuristic:

* zero implementation → usually speculative;
* one implementation → question whether the seam is needed;
* two materially different implementations → likely real seam.

Do not mechanically delete existing seams without checking consumers and ownership. During Clean-Slate, check currently active consumers and ownership; historical-data backward compatibility alone does not justify retaining a dead seam or an old-format branch.

---

## P8 — Optimize for Future Change

Judge design by whether the next likely change becomes:

* local;
* predictable;
* understandable;
* testable;
* reversible.

Optimize total system cognitive load, not local stylistic purity.

---

## Constitution Change Rule

Changes to engineering constitution rules require explicit Owner approval. This includes:

* AGENTS.md principles;
* mandatory AI development constraints;
* governance rules.

AI agents may propose changes, but must not silently weaken or replace these rules.

`.github/CODEOWNERS` routes `AGENTS.md` changes to the Owner for review. This rule adds no new approval framework — it makes the existing Owner-review obligation explicit and enforceable.

---

# 2A. Clean-Slate 演进纪律（无存量用户期）

PD currently has no external production installed-user base. While this Clean-Slate period remains in force:

1. When changing a schema, CLI argument or output contract, configuration format, or installation layout, make the new contract the single current path and remove the old path in the same change. Do not keep a parallel old-format branch for hypothetical historical data.
2. Do not add `legacy`, `compat`, `fallback`, `backfill`, or historical-data migration code without explicit written Owner approval. Approval must name the variation axis, owning consumer, and retirement condition.
3. Keep one-time debugging reports, PR acceptance logs, and audit artifacts out of the repository root. Put durable engineering facts in the owning process or architecture document; keep ephemeral evidence in the PR or external issue.
4. Rollback in this period means reversible deactivation/rollback of currently active, Owner-approved principles. It does not require compatibility code for historical schemas or deleted formats.

This discipline does not authorize physical deletion of active Owner governance evidence; §18 still governs cleanup of live governance assets.

---

# 3. Truth and Authority Model

Always distinguish **Intent Truth** from **Implementation Truth**.

## 3.1 Intent Truth — what SHOULD happen

Use this order:

1. explicit current Owner instruction;
2. approved current issue / SPEC acceptance criteria;
3. `docs/product/PRODUCT_IDENTITY.md`;
4. applicable non-superseded ADRs and amendments;
5. active product / behavioral contracts.

An ADR may preserve historical material.

Check:

* status;
* superseding ADRs;
* amendments;
* historical notes.

A conflict with an applicable ADR is a **design-drift signal**, not automatic permission to rewrite code.

## 3.2 Implementation Truth — what DOES happen

Use this order:

1. current production code;
2. schemas / migrations / stores / types;
3. production wiring / entry points;
4. tests exercising the production path;
5. package/config manifests;
6. runtime evidence.

Narrative documentation is useful for navigation but is not automatically implementation truth.

## 3.3 Conflict

If Intent Truth and Implementation Truth differ:

do not silently choose one.

Determine whether:

* code is behind the approved design;
* documentation is stale;
* an ADR was superseded;
* the SPEC assumption is wrong;
* migration is incomplete.

Document material drift in the PR.

---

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

# 7. Repository Discovery

Do not rely on a hard-coded package inventory in this file.

At task start:

```bash
git status
git log -n 5 --oneline
```

Then inspect relevant:

* packages;
* entry points;
* callers;
* stores;
* schemas;
* configuration;
* public exports;
* tests.

Use normal search tools freely:

```bash
rg "SymbolName"
rg "new SomeService"
rg "interface SomePort"
rg "from '@principles/"
rg "some_schema_field"
```

Useful navigation sources:

* `docs/architecture/README.md`
* `docs/architecture/PD_ARCHITECTURE_OVERVIEW.md`
* `CONTEXT-MAP.md`
* package-level `CONTEXT.md`
* `docs/adr/`

Verify navigation documents against current repository reality.

---

# 8. Architectural Placement

## 8.1 `@principles/core`

Pure domain/runtime logic is preferred.

Current architecture also contains explicitly registered I/O seams.

The registry is:

`packages/principles-core/io-seam-registry.json`

Rule:

> No unregistered core I/O.

Before adding I/O to core:

1. identify current responsibility ownership;
2. reuse an existing registered seam where appropriate;
3. justify any genuinely new seam;
4. register it in the SSoT;
5. keep architecture/lint guards green.

Do not use the registry as a loophole for arbitrary infrastructure growth.

## 8.2 Host-specific behavior

Host-specific integration belongs to the relevant host adapter/runtime boundary.

Do not assume all host I/O belongs to OpenClaw.

OpenClaw-specific and Codex-specific behavior have different host boundaries.

Shared host-neutral behavior should remain in the existing shared owner.

## 8.3 Legacy architecture

Do not recreate retired God classes, Nocturnal execution paths, superseded scheduling systems, retired state mechanisms, or deferred post-MVP architecture merely because historical documents still describe them.

See [PD Architecture Overview](docs/architecture/PD_ARCHITECTURE_OVERVIEW.md) for the single active system-wide view and the [architecture index](docs/architecture/README.md) for dated audits and superseded designs. Use current code, manifests, guards and accepted contracts to resolve any discrepancy.

- OpenClaw, Codex and WorkBuddy are host integrations, not alternative internal-agent model providers. `@principles/core` owns the domain, canonical Ledger and principle-internalization pipeline. `@principles/host-runtime` owns shared Pain ingress and Pain Inbox (including Snooze), shared correction keywords and consent-gated automatic learning, and production RuleHost gate wiring.
- `@principles/pd-cli` exposes structured operator/agent commands and the PD-owned Service Host and Workers; `@principles/pd-console` is the Owner read/review surface. `create-principles-disciple` installs and provisions the runtime. Host adapters provide host-specific facts and hooks, not a second domain, ledger, or internalization scheduler.

Retired: `nocturnal-*`, `evolution-engine` / `evolution-reducer`, `principle-compiler`, `empathy-keyword-matcher`, `pd-task-reconciler` / `pd-task-service` / `pd-task-store`, `bootstrap-rules`, `HygieneTracker`, `replay-engine`, `code-implementation-storage`, OpenClaw chat slash commands, and the PRI-1150 `llm_input` prompt-presence observer. Do not add new compatibility code for them, restore references, or re-register their entry points. This does not retire live ledger, RuleHost, trajectory, or Core data contracts merely because they use similar terms.

---

# 9. Runtime Contract — Stable IDs

Apply this gate when code handles untrusted runtime data such as:

* parsed JSON;
* LLM output;
* SQLite/DB rows;
* diagnostic JSON;
* artifact metadata;
* YAML/config input;
* external host input.

These IDs remain stable.

## `rc-1-treat-as-unknown`

Treat untrusted runtime values as `unknown` until validated.

Never use `any` as a trust-boundary escape hatch.

## `rc-2-no-as-bypass`

Do not use TypeScript `as` assertions to replace runtime validation of untrusted data.

Use actual guards/schema validation.

## `rc-3-fail-loud-missing`

Required fields must fail explicitly when missing or malformed.

Do not silently skip required invalid data.

## `rc-4-validate-array-elements`

Validating “is array” is insufficient.

Validate relevant element types/content.

## `rc-5-object-hasown-not-in`

For untrusted object-key membership checks, prefer:

`Object.hasOwn(...)`

instead of relying on inherited-property behavior of `in`.

## `rc-6-lineage-consistency`

Lineage/evidence identifiers describing the same event/task/run/pain must come from internally consistent authority.

Test mismatch cases.

## `rc-7-loop-state-freshness`

Retry/repair loops must distinguish:

* current state;
* next state;
* persisted/recorded state.

Do not reuse stale iteration errors or results.

## `rc-8-safe-serialization`

Unknown values used in previews/logs/telemetry must be serialized safely and with bounded output.

Do not assume raw `JSON.stringify` is safe for arbitrary unknown values.

## `rc-9-no-silent-fallback`

Graceful degradation must be observable.

Include:

* structured reason;
* notes;
* telemetry;
* logs;
* nextAction

as appropriate.

Silent fallback is a bug when the fallback changes meaningful behavior.

---

# 10. CLI / Operator Contract — Stable IDs

Apply this gate when touching CLI registration, operator workflows or `packages/pd-cli/src/commands/**`.

## `cli-1-strict-json`

`--json` stdout must contain exactly the documented machine-readable JSON result.

No banners or mixed explanatory stdout.

## `cli-2-exit-stops`

Exit paths must actually terminate control flow.

If tests stub `process.exit`, prove no later mutation occurs.

## `cli-3-negated-flags-parser-tests`

Commander `--no-*` behavior requires real parser/registration tests.

## `cli-4-dry-run-confirm-mutex`

Mutating commands must preserve established dry-run / confirmation semantics.

When both flags exist, enforce the intended mutual-exclusion contract.

## `cli-5-failure-no-mutation`

Failed validation, unsupported operations, failed diagnoses and failed upstream stages must not perform forbidden state mutations.

## `cli-6-output-next-action`

Degraded/refused/failed operator results should contain a structured reason and useful next action.

## `cli-7-test-wiring`

When behavior depends on command-line parsing or registration, test actual command wiring, not only handlers.

---

# 11. Engineering Skill Routing

Installed engineering skills are conditional expert workflows, not universal rituals.

Repository policy and verified PD requirements override generic skill advice.

## `codebase-design`

Use when:

* introducing/changing public interfaces;
* creating adapters;
* moving responsibilities between modules/packages;
* designing subsystem boundaries;
* significant architecture refactoring.

Apply:

### Interface leverage

How much capability does the caller get for how much interface it must understand?

### Deletion test

If the abstraction disappeared, would meaningful complexity disappear too?

If callers could simply import the underlying implementation with no meaningful complexity increase, the abstraction may be shallow.

### Real seam test

Is the variation real now, or hypothetical?

### Interface as test surface

Prefer testing through public module behavior rather than exposing internals only for tests.

## `diagnosing-bugs`

Prefer for non-trivial bugs.

Typical flow:

```text
reproduce
→ narrow
→ hypothesize
→ collect evidence
→ identify root cause
→ fix
→ regression verify
```

## `tdd`

Use when red-green-refactor provides a useful feedback loop.

Good candidates:

* reproducible bugs;
* validators;
* pure logic;
* state transitions;
* bounded vertical slices.

Verification First has higher priority than TDD First.

## `domain-modeling`

Use when domain language, lifecycle semantics, authority, ownership or state meaning changes.

Do not invoke for routine implementation that leaves the domain model unchanged.

## `code-review`

Use before final handoff of substantial implementation.

Review separately:

* Standards correctness
* Specification correctness

Technically elegant code solving the wrong problem is still wrong.

## `improve-codebase-architecture`

Use for explicit architecture-health work.

Do not use it as permission to widen a normal feature or bug-fix PR.

Preferred flow:

```text
scan
→ identify candidates
→ rank
→ select one bounded improvement
→ characterize
→ refactor
→ verify
```

Do not perform repository-wide cleanup automatically.

## Experimental setup skills

Do not automatically introduce repository-wide deep-module enforcement tools or reorganize the monorepo.

Audit first.

Prototype on a bounded area.

Use a separate SPEC/issue for major architecture-tooling changes.

---

# 12. Deep Module Health

When reviewing architecture, look for:

## Shallow module signals

* wrapper with almost no hidden complexity;
* re-export layer that only redirects imports;
* public barrel exposing internal helpers;
* callers coordinating many internal steps manually;
* interface with one implementation and no real variation;
* tests importing private helpers because public behavior is hard to exercise;
* public APIs mirroring implementation details;
* duplicated orchestration;
* many tiny modules that must always be understood together.

## Deep module signals

* small semantic interface;
* substantial hidden implementation;
* stable public behavior;
* callers do not need internal sequencing knowledge;
* internal refactoring does not force widespread caller changes;
* failures/invariants handled internally;
* tests can exercise behavior through the boundary.

Do not make every utility deep.

Depth is valuable when it reduces total cognitive complexity.

---

# 13. Complexity Delta Gate

Every non-trivial implementation must report:

```text
Complexity Delta

New durable source of truth: YES / NO
New persisted schema/state: YES / NO
New subsystem/service/background process: YES / NO
New public abstraction/interface: YES / NO
New runtime feature flag: YES / NO
New cross-package dependency: YES / NO
New host/platform-specific behavior: YES / NO
New external/network capability: YES / NO
```

For each `YES`, explain:

1. why the existing owner cannot satisfy the requirement;
2. what complexity the addition hides;
3. why a smaller solution is insufficient;
4. how it is verified;
5. how it can be removed or rolled back.

Several unexplained `YES` values are an architecture warning.

Prefer a negative Complexity Delta when safely possible.

---

# 14. Error Experience Records

Before substantial implementation, read:

`docs/process/error-management/ERROR_PATTERN_INDEX.md`

Use it as retrieval memory.

Do not load the whole records tree by default.

Select only materially relevant ERR patterns.

**There is no minimum ERR count.**

Zero relevant ERR entries is valid.

Never manufacture relevance to satisfy a process quota.

Read pattern records (`docs/process/error-management/records/patterns/`) only when selected by the index or needed for investigation.

## Two-Pass Error Context Routing

Every active EP card carries `error-pattern-routing` metadata in the Pattern Index (the single pattern SSoT). The deterministic router surfaces likely-relevant patterns from it:

```bash
npm run error:context -- --paths <expected-files> --signals <concepts>   # Pass 1: plan mode
npm run error:context                                                    # Pass 2: diff mode (default --base origin/main)
npm run error:context -- --json                                          # machine-readable
```

**Pass 1 — before implementation** (after Survey):

1. read `ERROR_PATTERN_INDEX.md`;
2. run `error:context` plan mode on the expected modification area;
3. select the relevant EPs (router output + semantic judgment);
4. convert each hit's Required Evidence into the Verification Plan.

**Pass 2 — before handoff / PR** (after the real diff exists):

1. rerun `error:context` in diff mode;
2. reconcile newly triggered patterns — a new HIGH hit must be handled or explicitly excluded with reason;
3. fill the PR's Error Experience / Task Risk Contract;
4. run adversarial self-review.

The router supplements human/agent semantic selection; it does not replace `ERROR_PATTERN_INDEX.md`. A no-match output still requires manual Pattern Index review. Reviewers of substantial PRs should rerun the same router and compare its output against the PR's Task Risk Contract — an unexplained HIGH divergence is a review finding, not automatic blame.

## Recording Errors

Every real review finding must be classified.

Record an ERR record via `npm run error:record` when the finding has a reusable engineering root cause, especially:

* escaped production/CI defect;
* P0/P1 correctness or safety defect;
* recurring failure class;
* architectural invariant violation;
* material P2 likely to recur across tasks.

Do not create long-term institutional-memory entries for:

* trivial typos;
* immediately corrected local mistakes;
* purely cosmetic findings;
* implementation details with no reusable lesson.

When several review comments share one root cause:

> record one root-cause lesson / recurrence.

**Authority (PRI-799 Phase C, 2026-09-17):** the structured records tree `docs/process/error-management/records/` is the only ERR write authority. New patterns, recurrences and archives are created exclusively through `npm run error:record create-pattern | add-occurrence | archive` (see the `record-error` skill) — never by hand-editing record files, and never by editing the frozen legacy snapshots `ERROR_EXPERIENCE_HANDBOOK.md` / `ERROR_ARCHIVE.md`. Every recurrence records its structured facts as occurrence fields (`--invariant / --severity / --escaped / --caughtBy / --guard`, supplied together). `npm run error:hotspots` aggregates these facts: the same pattern + invariant recurring ≥2 times in 90 days with no mechanized guard requires an explicit Enforcement Decision (blocking guard / advisory guard / semantic verification obligation / not-mechanizable + recorded reason). A recurrence is a signal to decide enforcement, never automatic license to expand the current PR with a scanner.

**Admission rule (2026-11-14):** an ERR pattern is only as strong as its enforcement. Every new pattern's `Must check` must land as an executable gate — a CI check, or a regression test proven red against the pre-fix state — or its occurrence must record an explicit `not-mechanizable` reason with an Owner decision. Prose-only records are audit notes, not controls: an agent must never cite "ERR-NNN covers this" without pointing at the guard, and a PR must not claim coverage from a record alone. `npm run error:hotspots` output is triaged at PR handoff; each `ENFORCEMENT DECISION REQUIRED` item is either promoted to a guard or explicitly deferred with an owner and a follow-up id.

After recording, run `npm run check:error-handbook` (validates the records tree + routing integrity) — it is the merge gate; there is no size budget to free first.

---

# 15. BDD Contract

BDD is a behavioral specification tool, not a universal coding workflow.

Apply it when the task touches:

* MVP-Core Owner journeys;
* CLI/operator contracts;
* behavior already covered by `.feature`;
* Owner-visible behavior where `.feature` is the clearest contract.

When applicable:

1. find/read the relevant `.feature`;
2. understand its observable behavior;
3. implement;
4. run the associated scenario;
5. determine whether failures are implementation regressions or intentional contract changes.

AI may update step definitions when necessary.

AI must not:

* delete a `.feature`;
* disable a scenario;
* lower observable expectations

merely to make tests green.

Intentional behavior-contract changes must be explicit and Owner-visible.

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

# 18. Data Cleanup / Destructive Operations

Before deletion, cleanup, destructive migration, archival or repair that can remove/rewrite governance/user data, read:

`docs/process/DATA_CLEANUP_GUIDELINES.md`

Default to preservation.

Use explicit bounded mutation.

Do not treat destructive cleanup as ordinary refactoring.

---

# 19. Cross-package Contract Changes

When changing:

* shared types;
* schemas;
* store contracts;
* service interfaces;
* package exports;
* shared defaults;
* package names;
* runtime protocols;

identify all relevant consumers.

A passing core unit test is not sufficient proof for a cross-package contract change.

Verify real consumer paths where practical.

Before adding a public export, ask:

> Does the caller actually need to know this?

---

# 20. Architecture Guard Philosophy

Prefer guards that protect invariants over guards that preserve historical file layout.

Good architecture guards protect:

* dependency direction;
* unauthorized I/O;
* source-of-truth boundaries;
* public/private import seams;
* schema contracts;
* package dependency rules;
* production wiring.

Treat guards based on:

* exact file lists;
* exact module counts;
* historical wrappers

as potential migration constraints rather than eternal design truth.

Do not modify architecture guards casually.

If a valid deepening refactor conflicts with a historical structural guard, determine whether the guard protects a true invariant or only old decomposition.

---

# 21. Linear Workflow

For Linear-backed work:

1. read the issue and latest comments before implementation;
2. verify assumptions against the repository;
3. set `In Progress`;
4. record meaningful design decisions/blockers;
5. implement and verify;
6. create the PR when requested;
7. set `In Review`;
8. leave a concise evidence-based summary;
9. before submitting any fix (ticketed or adhoc), search Linear for an existing ticket describing the same problem; if one exists, link it in the PR, leave an evidence comment on that ticket, and move it to `In Review` at PR creation time — do not wait for merge;
10. when a comment overturns a ticket's diagnosis, or the described work is superseded by another mechanism, update the ticket state (`Canceled` with rationale) in the same action — a correcting comment alone is not a close-out;
11. a merged PR whose ticket still sits in `In Review` is closed (`Done` with the PR link) by the next reconciliation audit.

12. for the mechanical parts of this workflow use the `linear-cli` skill
    rather than composing CRUD calls by hand. PD's usage is:

    * before coding — `context <ID>`;
    * to enter `In Progress` — `start <ID>` (fails closed on blockers);
    * after creating a PR — `handoff <ID> --pr <url>`;
    * periodic drift repair — `reconcile` (dry-run by default);
    * workspace hygiene — `audit` (read-only).

    This applies to **Linear work on PD**, and is the only Linear guidance PD
    owns. The CLI itself is *not* PD code: it is user-level agent
    infrastructure living at `~/.agents/skills/linear-cli/`, and any project
    may use it. Command semantics, flags and output contract are documented by
    that skill's `SKILL.md` — do not restate them here.

    Two invariants PD relies on and must not weaken: the CLI **never merges a
    PR**, and it **never auto-clears a blocker**. All AI-authored Linear text
    for PD work is written in Chinese.

    Rationale for the boundary: PD owns *its own* Linear workflow, not the
    generic tool. Hosting the implementation in this repository would force
    every other consumer to copy it, which is exactly the drift this rule
    exists to prevent (PRI-722 boundary correction).

Rules 9–11 exist because work legitimately completes outside its own ticket
(adhoc repair PRs, fixes landing under a sibling ticket, diagnoses overturned
or superseded). Without an explicit close-out action at PR creation time,
such tickets silently drift in `Todo`. A periodic reconciliation audit
(Todo/In Review tickets × merged PRs × current source) is the safety net.

Do not blindly follow inaccurate SPEC assumptions.

Do not create ceremonial comments with no useful information.

---

# 22. Existing PR Workflow

When asked to review/fix an existing PR:

1. fetch all current reviews/comments;
2. inspect current diff;
3. inspect CI/check status;
4. classify findings;
5. fix valid in-scope blockers together where practical;
6. push;
7. re-fetch reviews/comments/checks;
8. converge.

Retry GitHub/API access when transient failures occur.

Do not ask the Owner to relay comments unless access genuinely fails.

A current-PR blocker is normally:

* P0;
* P1;
* P2 violating explicit acceptance criteria or creating material correctness/safety risk.

Adjacent hardening becomes follow-up work.

---

# 23. PR Creation and Merge

Before creating a PR:

1. read `.github/PULL_REQUEST_TEMPLATE.md`;
2. preserve its structure;
3. fill all agent-owned sections;
4. run adversarial self-review;
5. verify diff scope;
6. run required tests;
7. create the PR.

Never push directly to `main`.

Never use:

* `gh pr merge`;
* auto-merge;
* equivalent automatic merge mechanisms.

The Owner performs final merge.

---

# 23A. Multi-Agent Git Governance — Stable IDs

PD runs multiple AI agents concurrently against one repository. These IDs are
repository-stable rules for that mode. Tool-specific prompts MUST NOT override
them. Tooling lives in `scripts/dev/` and is wired into `lefthook.yml`
(`worktree-guard`, pre-commit and pre-push); the guard is judge-only. The
write-intent complement is the workspace lease (`git-9-lease-before-write`),
which covers the filesystem-mutation window the commit-time guard cannot see.

## `git-1-worktree-per-task`

Every write-type AI task works in its own Git worktree. A branch alone is NOT
a concurrency boundary — two agents sharing one checkout corrupt each other's
working files. Create with:

```bash
npm run dev:worktree -- PRI-123 some-task
```

which bases the new worktree + `ai/<task>-<slug>` branch on the latest
`origin/main` (never a possibly-stale local `main`), places it in the shared
pool (`git-10`), and then bootstraps and verifies it (`git-13`) unless
`--skip-bootstrap` is passed.

## `git-2-one-writer-per-worktree`

One worktree/branch has at most ONE implementation writer at a time. A second
agent may review (read-only) or open its own follow-up worktree/branch; it
must never write into a worktree it does not own.

## `git-3-primary-worktree-readonly`

The primary checkout (first entry of `git worktree list`, the one owning
`.git`) is the repository control plane: fetch, inspect, create/remove
worktrees, read-only investigation. AI agents must not implement, commit, or
push feature branches there. The pre-commit/pre-push guard fails closed in the
primary checkout; the only override is the human-only emergency env
`PD_DEV_WORKTREE_ALLOW_PRIMARY=1`, which AI agents must NEVER set.

## `git-4-no-unknown-work-destruction`

Uncommitted files, unknown branches, unknown worktrees, and stashes must be
treated as someone else's work. Never run `git reset --hard`, `git clean -fdx`,
`git checkout -- .`, or `git restore .` to "clean up" state you did not create.
Evidence Over Assumption applies to the Git working area.

## `git-5-no-shared-stash`

Stashes are shared across all worktrees of a repository, so in multi-agent
mode they cause ownership confusion. AI agents must not rely on
`git stash`/`stash pop`/`stash drop` for task switching; save WIP as a commit
in your own worktree instead.

## `git-6-force-with-lease-only`

Never `git push --force`. When a remote branch must be rewritten, first
`git fetch origin`, then `git push --force-with-lease`.

## `git-7-refresh-before-merge`

When several PRs land in sequence, each PR must be refreshed onto the new
`origin/main` and re-verified before it is treated as a merge candidate.
Green CI against a stale base is not merge evidence.

## `git-8-cleanup-after-merge`

A task worktree may only be removed when its PR is merged/closed AND the
worktree is clean. Cleanup must be junction-safe (`git worktree remove`, never
recursive deletes — ERR-098) and must refuse dirty or unmerged state:

```bash
npm run dev:worktree:cleanup -- ai/PRI-123-some-task --delete-branch
```

## `git-9-lease-before-write`

Before writing in a checkout, acquire the workspace write lease; release it
when the task ends:

```bash
npm run dev:lease -- acquire --owner "<agent>/<task> session"
npm run dev:lease -- status
npm run dev:lease -- release
```

The lease is one gitignored JSON file (`.workspace-lease.json`) at the
checkout root. It exists because the commit-time guard cannot see filesystem
mutation — concurrent sessions have overwritten occupied checkouts (stash
pops, branch switches, direct edits — PRI-663) without ever touching a commit
boundary. Semantics:

* acquire fails loudly while an ACTIVE lease is held by another owner;
* same-owner acquire renews; leases expire after a TTL (default 4h) so a
  crashed holder never locks a checkout forever;
* the DEFAULT owner is per-process (includes the pid) — the only portable
  signal that distinguishes two concurrent agent sessions of the same OS
  user. Pass a stable `--owner` when the same session will re-acquire
  (renew) across separate CLI invocations;
* the worktree guard fails on `lease-invalid` (malformed file) and
  `lease-branch-mismatch` (active lease + different branch checked out);
* acquiring on the primary checkout is refused (same
  `PD_DEV_WORKTREE_ALLOW_PRIMARY` emergency hatch as the guard).

This is a cooperative signal between well-meaning sessions, NOT a permission
system: a human may always delete the file. It does not run in CI, does not
use file ACLs, and does not track file-level permissions.

## `git-10-centralized-worktree-pool`

Task worktrees live in ONE pool derived from the primary checkout, never as
ad-hoc siblings:

```
primary            D:\Code\principles
pool root          D:\Code\_worktrees\principles
task worktree      D:\Code\_worktrees\principles\PRI-790-signal-confirmations
```

The default is *derived* (`<parent(primary)>/_worktrees/<basename(primary)>`) —
tooling must never hardcode a drive or a workstation path. `PD_WORKTREE_ROOT`
overrides the pool root for advanced setups; it is configuration, not state.
`check:workspace-tools` fails on a hardcoded absolute path under `scripts/dev/`.

Directory names do not repeat the repository name or the branch namespace: the
pool path already encodes the repository.

## `git-11-task-branch-worktree-identity`

One task has ONE stable identity, and it maps 1:1 onto directory and branch:

```
PRI-790  ->  ai/PRI-790-signal-confirmations  ->  <pool>/PRI-790-signal-confirmations
```

Adhoc tasks use `adhoc-YYYYMMDD-<slug>-<rand6>` so two agents cannot collide on
the same day. An IDE session id must NEVER participate in identity — the point
of the mapping is that a task can be handed from one AI to another (or to a
human) without the directory, branch, or git state changing. Only the current
writer changes, and writers are a closed set:

```
workbuddy | codex | zcode | trae | human | other
```

Claim and release both halves of writer ownership:

```bash
npm run dev:worktree:claim -- --writer workbuddy
npm run dev:worktree:release
```

The claim takes the git-9 lease (owner = `<writer>:<task>`, stable across CLI
processes — pid and host are debug metadata only) AND `git worktree lock`, so
stock git commands also refuse to move/prune/remove the slot. A lock whose lease
has expired is reported as `STALE_LOCK` and is never unlocked automatically.

## `git-12-repo-mutation-mutex`

All worktrees share one set of Git metadata (`.git`, `.git/worktrees/`, `refs/`,
`packed-refs`). `git worktree add|move|remove|repair|prune` and branch deletion
are read-modify-write sequences over that shared state, and the per-worktree
lease (git-9) cannot serialise them because it is scoped to one checkout.

Such mutations therefore run under a short-lived cross-process critical section
at `<git-common-dir>/pd-worktree-mutation.lock` (created with `O_EXCL`). It is
NOT a registry, ownership database, or persistent state.

* an existing lock is never overwritten and never auto-deleted — a crashed
  holder blocks mutations until a human removes the file;
* never hold it across `npm install`, a build, or a test run;
* the acquire error prints the holder's operation, pid, host and age.

## `git-13-worktree-readiness`

A worktree is either READY or it is not, and "bootstrap ran" is not evidence.
Readiness is checked at three levels, and every resolved path must stay INSIDE
the worktree:

* **L1 dependencies** — the worktree's own workspace packages resolve inside it;
* **L2 build** — the packages the root `npm run build` authority covers have
  emitted the artifacts their manifests promise;
* **L3 runtime** — real specifiers (`@principles/core`, `@principles/core/runtime`,
  `principles-disciple`, the `pd` CLI bin) resolve inside the worktree.

A package resolving to the primary checkout is `PRIMARY_LEAKAGE` and a hard
failure: the worktree would be testing the control plane's `dist` while looking
like it tests its own code. This is why each worktree installs its **own**
`node_modules` and why a full `node_modules` junction to the primary is
forbidden. Sharing the npm *download* cache is fine.

```bash
npm run dev:worktree -- PRI-790 signal-confirmations   # create + bootstrap + verify
npm run dev:worktree:bootstrap                        # one command to READY
npm run dev:worktree:ready [-- --json]                 # read-only verdict
```

The post-checkout hook runs only the cheap readiness probe and prints the
bootstrap command; it never installs. A branch switch must not become a
minute-scale operation.

## `git-14-unknown-residue-never-auto-deleted`

Owner-facing vocabulary (SPEC §12). The classifier's long-standing status tokens
are unchanged and authoritative; these are their Owner-facing names:

| Owner-facing | Internal status |
| --- | --- |
| `ACTIVE` | `ACTIVE` |
| `PENDING` | `CLEANUP_PENDING` |
| `CLEANUP_READY` | `CLEANUP_READY` |
| `UNKNOWN` | `ORPHAN`, and every residue row |

Do not introduce a third name for any of these states.

Nothing is deleted unless it can be PROVEN safe — merged, clean, status
readable, no active lease, no Git lock, not the primary. That is why a residue
shell (a directory whose worktree admin metadata is gone) is NEVER part of the
automatic sweep: git cannot read its index, so its dirtiness is unprovable, and
`git worktree repair` cannot recover a fully deleted admin entry.

The only residue deletion path is explicit and doubly gated:

```bash
npm run dev:workspace:cleanup -- --residue "<path>" --ack-unknown --apply
```

The path must be one this tool's own scan classified as residue, `--ack-unknown`
must be present, and deletion is junction-safe: reparse points are identified
with `lstat`, detached with `unlink` and never traversed, and each link's
external target is re-verified afterwards. Leaving an unprovable directory on
disk costs space; deleting unknown work is unrecoverable.

```bash
npm run dev:workspace:snapshot [-- --size]   # what is here, who owns it, what may be deleted
npm run dev:workspace:migrate                # dry-run; --apply moves safe registered worktrees
```

## `git-15-session-temp-artifacts`

Every AI session produces throwaway artifacts: browser screenshots, exported
JSON/Markdown captures, diff baselines, probe output, scratch script copies.
They MUST be written under `.tmp/<topic-or-date>/` inside the working tree
(`.tmp/` is gitignored). Never write them to the repository root, a drive
root, Desktop, or Downloads.

* Browser-tool screenshots default to the workspace root — every save must
  explicitly target a `.tmp/...` path.
* Scratch that must live outside the worktree's `.tmp/` (probe dumps, PR-review
  material, test run dirs) uses the one managed root. 会话临时目录的统一入口是
  `node scripts/dev/pd-tmp.mjs new <label>`，落在
  `<shared-base>/.pd-tmp/<repo>/<日期>/`；禁止手工拼 `D:\<名称>` 或任何盘根路径。
* Reports cite evidence as `.tmp/...` paths or embed it inline in the
  conversation.
* Cleanup follows git-4: an agent deletes only artifacts it created itself.
  `.tmp/` never enters a commit.

## `git-16-managed-local-artifact-root`

Session-throwaway material is covered by git-15. Material that must SURVIVE
the session — experiment output, evidence bundles, one-off assets that cannot
be regenerated — has exactly one home: the repository-root managed directory

```
artifacts/<topic>/
```

There is no CLI entry point; create the directory directly. It is gitignored in
full (`/artifacts/` in `.gitignore`) and is local-only by design: never `git add` it, never push it, never rely on it from production code.

* Never create such a directory at a drive root (`D:\<name>`, `C:\<name>`) or
  leave it loose anywhere else in the tree. A drive-root directory is invisible
  to this repository, outlives the task, and cannot be cleaned up by anyone
  else's tooling.
* When archiving, keep the source's relative path inside `artifacts/<topic>/`,
  and write an index `README.md` beside it: source path, archive time, contents,
  whether the material is unique, and whether it can be rebuilt.
* Order is copy → verify (file count + byte total + per-file hash) → only then
  delete the source.
* Prove exclusion before handoff: `git check-ignore -v artifacts/` must hit the
  `/artifacts/` rule and `git status --porcelain` must not list the directory.

## `git-17-windows-wsl-path-boundary`

Operate each checkout with one host path semantics. For a Windows checkout such
as `D:\Code\principles`, run repository commands in Windows PowerShell with
Windows Git and Windows-native paths. For a WSL-native checkout inside the WSL
filesystem (for example under `/home`), WSL-native commands are valid.

The boundary hazard is a Windows drive accessed through WSL as
`/mnt/<drive>/...`. That shape is a stop signal for repository operations:
`git worktree add`, `git worktree repair`, cleanup, install/bootstrap, commit,
and push must continue in Windows PowerShell or in a WSL-native clone, not in
the cross-boundary shell. Windows Git cannot consume POSIX-shaped `/mnt/<drive>`
worktree metadata, so one cross-boundary command can make every later Windows
worktree operation fail.

The creation path must fail closed when WSL resolves a primary checkout or
`PD_WORKTREE_ROOT` through `/mnt/<drive>/`, and when Windows-native tooling
receives that POSIX-shaped path. The worktree guard reports:

* `wsl-windows-path-boundary` — blocking violation when the current checkout is
  being accessed through that mount;
* `wsl-windows-path-metadata` — non-blocking warning when a registered sibling
  worktree's metadata already contains that shape.

---

# 24. Adversarial Self-review

Before handoff, review the whole diff as if trying to reject it.

Ask:

* Did I implement an assumption instead of repository reality?
* Did I create a second source of truth?
* Did I create a speculative seam?
* Did I introduce a shallow wrapper?
* Could an existing module have hidden this complexity?
* Did I expose internals unnecessarily?
* Did I widen scope?
* Does production actually call the changed code?
* Are tests exercising only helpers?
* Did I miss cross-package consumers?
* Are failure/degraded paths correct?
* Did I weaken a contract to make tests pass?
* Did I revive retired architecture?
* Did complexity increase more than capability?

Use `code-review` for substantial implementation when available.

Fix valid findings before handoff.

---

# 25. Verification

- Do not add fake behavior regressions that read TypeScript source with `readFileSync` and match it with regex. Exercise the production entry point or validate a structured contract (such as a manifest, workflow, schema, or public export map).
- New experimental or research script suites belong in `test:scripts:lab`, not the core product PR gate. Put tests under an existing Lab prefix or update the shared discovery/impact classification and its contract together. Keep product-side packaging and delivery contracts in `test:scripts:core`.

Use targeted tests during implementation.

Before PR handoff, run task-specific tests and the fast local pre-push checks.
The canonical `verify:merge` and all per-package suites remain CI merge gates;
check required PR statuses and never label a red/pending CI as green.
Do not run full `npm run verify:merge` on every push or agent handoff.
Run it manually when specifically needed (for example CI is unavailable,
local merge-candidate investigation, or explicit Owner request).

Also run task-specific tests not covered by that gate.

Do not delete, disable, weaken or rewrite valid tests merely to obtain green CI.

If a failure is confirmed pre-existing/environmental:

* provide evidence;
* distinguish it from current regressions;
* document it clearly.

---

# 25A. PD-Lab — Agent Behavior-Experiment Infrastructure

PD-Lab answers a question unit tests cannot: did the change actually alter
Agent **behavior**, in the intended direction? Any change claiming "the agent
now does X better / safer / closer to intent" (Agent Prompt, Intent, Memory
injection, Diagnostician/Dreamer/Philosopher/Scribe chains, decision and
tool-call strategy, self-correction mechanisms, principles/guardrails) must
be **evaluated** for PD-Lab use — the PR template's PD-Lab Impact field
records the verdict with a one-line reason. Pure UI/CSS, pure docs, and
deterministic fixes that never touch the Agent behavior surface are usually
`NOT_REQUIRED`. "Must evaluate" means "must judge and record", not "must run
a full experiment on every PR".

Hard rules when an experiment IS warranted:

* **Reuse the existing lab CLI** (`npm run lab:*`) and its Metrics /
  Blindpack / Evaluator / Summary chain. Never build a second Runner,
  Evaluator, Evidence Store, or Report system.
* **Never bypass the authorization gates** (D2 model/budget/statistics,
  D3 real snapshots, D4 INTENT content, D5 Owner blind eval, D6 full-fidelity
  data). Without authorization, only offline synthetic verification and
  read-only probes/qualification are allowed. Verbal approval, chat
  summaries, prior experiment grants, and synthetic fixtures are not
  approvals.
* **Never describe BLOCKED as PASS.** Results must distinguish
  `PASS` / `PASS_WITH_LIMITATIONS` / `BLOCKED` / `NOT_RUN`.

Authoritative usage guide (the only one): `docs/process/PD-LAB-USAGE.md` —
evaluation table, standard flow, command reference (kept in sync with
`package.json`), authorization boundaries, and non-use cases.

---

# 26. Private Docs Access

PD keeps a separate **private repository** for Owner-sensitive docs:
governance, domain guides, product emotional-value, plans, ADRs, runbooks,
quality reports, and other material that must not be published.

Private docs are never copied into the public repository.

**Know it exists — check it when relevant:**

* when a task touches governance, product emotional-value, domain semantics,
  plans, ADRs, runbooks or quality reports, look for relevant guidance in the
  private docs and read it;
* keep the private docs current: when your work changes what those docs
  describe, update them in the private repo.

**Location (current environment):**

* private repo clone: `D:\Code\principles-private`;
* docs root: `D:\Code\principles-private\docs`;
* resolved programmatically with `$PD_PRIVATE_DOCS_DIR` when configured,
  otherwise it defaults to `~/principles-private/docs`.

Rules:

* read/search private docs from the private repo;
* do not assume public-repo `rg` includes them;
* edit private docs only inside the private repo;
* commit/push private-doc changes there (`git -C <private-repo> ...`);
* never paste private content into public PRs/issues/commit messages;
* reference paths only when public discussion needs to acknowledge them.

Private docs are read DIRECTLY from the independent private repo. There is no
`docs/.private` junction in the public worktree — that model was retired in
Aug 2026. To verify the private-docs path resolves, run:

`node scripts/setup-private-docs-symlink.mjs --check`

---

# 27. Owner Review Card

Every non-trivial completion report must begin with:

```text
Owner Review Card

1. Problem
   What real problem was verified?

2. Before
   What did the system actually do before?

3. After
   What does it do now?

4. Existing mechanism reused
   Which existing authority/module/subsystem was extended?

5. Complexity Delta
   New source of truth:
   New persisted state:
   New subsystem:
   New public abstraction:
   New feature flag:
   New cross-package dependency:
   New host-specific behavior:
   New external/network capability:

6. Design reason
   Why is this the smallest coherent solution?

7. Verification
   What evidence proves the intended behavior?

8. Risk
   What could still go wrong?

9. Rollback / recovery
   How can the change be disabled, reverted or repaired?

10. Follow-ups
    What adjacent issues were deliberately NOT included?
```

Write this for the Owner.

Do not assume the Owner will inspect implementation code.

---

# 28. Dedicated Architecture Health Work

When explicitly asked to improve architecture, report candidates before implementation.

Use:

```text
Architecture Candidate

Area:
Current public interface:
Hidden complexity:
Leaked complexity:
Why this appears shallow:
Deletion test:
Real seam or speculative seam:
Typical files touched per change:
Test-surface problem:
Proposed deeper boundary:
Expected interface reduction:
Migration risk:
Product value:
Recommendation:
```

Rank:

* HIGH — frequent change + high cognitive cost + clear bounded improvement
* MEDIUM — useful but not urgent
* LOW — mostly theoretical cleanliness

Do not refactor LOW-value areas merely because a skill detects them.

---

# 29. Definition of Done

A task is complete only when:

* repository reality was investigated;
* intended behavior is understood;
* authoritative state is identified;
* scope is controlled;
* speculative abstraction was avoided;
* Complexity Delta is understood;
* relevant installed skills were used where valuable;
* real behavior is verified;
* production wiring was checked;
* targeted tests are green;
* merge gate is green or proven pre-existing failure is documented;
* PR feedback has converged when applicable;
* Linear is updated when applicable;
* PR is created when requested;
* Owner Review Card is delivered;
* AI has not merged the PR.

---

# 30. Default Working Loop

```text
Survey
↓
Establish implementation truth
↓
Establish intent truth
↓
Identify authority and existing owner
↓
Define observable acceptance evidence
↓
Select relevant engineering skill when useful
↓
Design the smallest coherent change
↓
Prefer deep existing boundaries over new shallow abstractions
↓
Implement
↓
Verify through the real interface / production path
↓
Measure Complexity Delta
↓
Adversarial review
↓
Explain the system change to the Owner
↓
Create PR / update Linear
```

When uncertain, prefer:

> fewer concepts
> fewer public interfaces
> fewer truth sources
> fewer speculative seams
> stronger encapsulation
> stronger evidence

The goal is not to make PD look architecturally sophisticated.

The goal is to make PD increasingly difficult to misunderstand and increasingly easy to change safely.
