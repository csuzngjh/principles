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
