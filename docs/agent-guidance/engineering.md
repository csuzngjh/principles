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

For changes to the constitution, follow the [Owner approval rule](../../AGENTS.md#constitution-change-rule).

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

# 7. Repository Discovery

Do not rely on a hard-coded package inventory in this file.

Before changes or reviews, check the working tree with `git status` and inspect enough relevant history to establish the baseline. For read-only questions, consult Git history when the answer depends on it. Apply §23A to all writes.

Inspect the relevant:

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

# 11. Engineering Skill Routing

Use engineering skills when their trigger applies. Current explicit user instructions take precedence over optional skill workflows. Preserve safety, authorization and project governance requirements.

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
