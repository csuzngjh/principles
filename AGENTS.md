# AGENTS.md — Principles Disciple Engineering Constitution

> This file is the canonical engineering policy for AI agents working in the Principles Disciple repository.
>
> Tool-specific files such as `CLAUDE.md` and `GEMINI.md` may add tool/environment guidance, but MUST NOT redefine product boundaries, architecture policy, verification policy, stable rule IDs, or PR governance defined here.

---

## How to apply this constitution

The linked sections are part of this constitution. Use the matching sections before acting.
Section numbers and stable IDs retain their meaning across files. Paths in prose and commands
are repository-relative. No personal profile is required. Current user instructions take
precedence over optional skill workflows within the applicable governance boundaries.

* Before **any write**, read [§23A worktrees](docs/agent-guidance/worktrees.md). Protect the primary checkout. Use a dedicated worktree, one writer and a valid lease. Verify Windows shell and path boundaries. Never bypass a lock or delete unknown work.
* Before **implementation**, apply [§§2–3, 7, 11–12, 28 engineering](docs/agent-guidance/engineering.md) and [§§13–15, 24–25, 27 verification](docs/agent-guidance/verification.md). Trace the current producer, authority, wiring and consumer. Check for disconnected capabilities. Apply the Reality Audit for medium or large SPECs. Use the verification guide again for review and handoff.
* For scope, flags, rollback or Owner-visible changes, apply [§§4–6, 16–17 product decisions](docs/agent-guidance/product.md). Adding MVP-Core requires explicit approval.
* For core, hosts, I/O, architecture or shared contracts, apply [§§8, 19–20 architecture](docs/agent-guidance/architecture.md). No unregistered core I/O. For untrusted input, CLI or operator behavior also apply [§§9–10 runtime and CLI](docs/agent-guidance/runtime.md).
* For Linear, PR creation, existing PR work or merge, read [§§21–23 delivery](docs/agent-guidance/delivery.md) and verification. Review does not authorize mutation.
* For agent behavior, experiments or private documents, read [§§25A–26 research and private access](docs/agent-guidance/research.md). Keep evidence, consent and governance boundaries intact.

# 0. Error Context — Before Implementation

> §14 defines the routing contract. This summary keeps required checks visible when the host truncates long instructions.

1. **Before implementing**, run `npm run error:context -- --paths <expected-files> --signals <concepts>`. Read only the HIGH hits plus the MEDIUM hits your own judgment selects, and turn their `Must check` into concrete verification steps. Do not load the whole records tree.
2. **Before handoff / PR**, rerun `npm run error:context` (diff mode), reconcile any new HIGH hit, and record the **actual** router result in the PR's Error Experience / Task Risk Contract.
3. **Never treat a prose ERR as a control.** Only an executable gate (CI check) or a regression test proven red against the pre-fix state counts as evidence that a risk is covered. `npm run error:hotspots` items marked `ENFORCEMENT DECISION REQUIRED` must be triaged at PR review, not carried silently.
4. For changes to the Agent behavior surface, apply [§25A](docs/agent-guidance/research.md) and read the authoritative guide at `docs/process/PD-LAB-USAGE.md` directly.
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

## §2 Engineering principles

Distinguish current Owner intent and approved contracts from implementation evidence.
Reuse existing owners, keep one authority per durable fact and verify the real behavior.
Use the smallest coherent change and avoid speculative interfaces. Apply the engineering
guide above for P1–P8, skill triggers and architecture review.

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

## 8.3 Legacy architecture

See [§8.3 active ownership and retired paths](docs/agent-guidance/architecture.md#83-legacy-architecture).
Do not restore retired architecture from historical documents.

# 18. Data Cleanup / Destructive Operations

Before deletion, cleanup, destructive migration, archival or repair that can remove/rewrite governance/user data, read:

`docs/process/DATA_CLEANUP_GUIDELINES.md`

Default to preservation.

Use explicit bounded mutation.

Do not treat destructive cleanup as ordinary refactoring.

---

# 23A. Multi-Agent Git Governance — Stable IDs

The [worktree rules](docs/agent-guidance/worktrees.md) apply to all writers, including
workbuddy, codex, zcode and trae. The IDs below identify the binding rules in that guide.

* `git-1-worktree-per-task`
* `git-2-one-writer-per-worktree`
* `git-3-primary-worktree-readonly`
* `git-4-no-unknown-work-destruction`
* `git-5-no-shared-stash`
* `git-6-force-with-lease-only`
* `git-7-refresh-before-merge`
* `git-8-cleanup-after-merge`
* `git-9-lease-before-write`
* `git-10-centralized-worktree-pool`
* `git-11-task-branch-worktree-identity`
* `git-12-repo-mutation-mutex`
* `git-13-worktree-readiness`
* `git-14-unknown-residue-never-auto-deleted`
* `git-15-session-temp-artifacts`
* `git-16-managed-local-artifact-root`
* `git-17-windows-wsl-path-boundary`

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

Choose evidence and scope before editing. Verify the outcome at the production boundary.
Use the applicable verification and delivery sections above. Only perform authorized delivery.
