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
