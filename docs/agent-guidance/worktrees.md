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
