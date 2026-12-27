# 13. Complexity Delta Gate

For non-trivial implementation, report these fields once in the handoff or PR. Reuse the assessment across checkpoints unless the scope changes:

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

**Product semantics acceptance (risk-based).** For user-visible workflows, pipeline authority, persisted evidence, temporal/bounded reads, or host integration changes, apply the relevant checks below. Record the evidence and any inapplicable/blocked reason in existing Verification Evidence / Production-path evidence; this is not a mandate to add tests to unrelated or cosmetic changes.

- Establish the Owner-approved observable outcome and authoritative source before changing tests. Existing green assertions do not prove that the expected behavior is right; mark deliberate product-contract changes.
- For a claimed bug, run the same representative ordinary scenario through the pre-fix and final production paths: wrong before, correct after. Distinguish a user incident, reproduced defect, design improvement and unverified hypothesis.
- For a pipeline, check consistency between Owner intent, declared commitment, actual host action, durable outcome/readback and the consumer; accurately surface disagreements and missing evidence. Preserve model semantic judgment and independent anti-hallucination evidence; derive program-owned deterministic IDs, time and data from their authority.
- For changed limits, temporal reads or replay, verify meaningful N−1/N/N+1 boundaries and replay after relevant facts change. Report partial evidence honestly; historical receipts must retain the persisted facts.
- For host-facing changes, exercise an actual normal invocation through the changed production seam and downstream readback where applicable. Tool listing, adapter, mock and offline tests prove only their respective boundaries; disclose any real-host gap rather than calling it live acceptance.
- For substantial or high-risk work, obtain independent review of the consumer path and before/after evidence on the exact final HEAD. Re-review changed portions; do not reuse a stale GO or treat green CI as product acceptance.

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
