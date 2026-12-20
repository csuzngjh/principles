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

See [PD Architecture Overview](../../docs/architecture/PD_ARCHITECTURE_OVERVIEW.md) for the single active system-wide view and the [architecture index](../../docs/architecture/README.md) for dated audits and superseded designs. Use current code, manifests, guards and accepted contracts to resolve any discrepancy.

- OpenClaw, Codex and WorkBuddy are host integrations, not alternative internal-agent model providers. `@principles/core` owns the domain, canonical Ledger and principle-internalization pipeline. `@principles/host-runtime` owns shared Pain ingress and Pain Inbox (including Snooze), shared correction keywords and consent-gated automatic learning, and production RuleHost gate wiring.
- `@principles/pd-cli` exposes structured operator/agent commands and the PD-owned Service Host and Workers; `@principles/pd-console` is the Owner read/review surface. `create-principles-disciple` installs and provisions the runtime. Host adapters provide host-specific facts and hooks, not a second domain, ledger, or internalization scheduler.

Retired: `nocturnal-*`, `evolution-engine` / `evolution-reducer`, `principle-compiler`, `empathy-keyword-matcher`, `pd-task-reconciler` / `pd-task-service` / `pd-task-store`, `bootstrap-rules`, `HygieneTracker`, `replay-engine`, `code-implementation-storage`, OpenClaw chat slash commands, and the PRI-1150 `llm_input` prompt-presence observer. Do not add new compatibility code for them, restore references, or re-register their entry points. This does not retire live ledger, RuleHost, trajectory, or Core data contracts merely because they use similar terms.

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
