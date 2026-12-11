# Rule Policy — Phase 6 Checkpoint (spec task 33)

Spec: `rule-policy-precondition-evidence`, task 33 "Checkpoint — 阶段 6 验收".
Tree: `origin/main` @ `59a53c955` (contains #3022 and #3023). Date: 2026-12-11.
Evidence logs were written to the worktree `.tmp/` (not committed).

## 1. Suites run

| Suite | Command (from package dir) | Result |
| --- | --- | --- |
| build | `npm run build` | exit 0, 11 workspaces built |
| principles-core | `npx vitest run` | 559 files passed, 5 skipped; 10404 tests passed, 2 skipped, 3 todo |
| host-runtime | `npx vitest run` | 135 files passed; 1533 tests passed, 1 skipped |
| pd-cli | `npx vitest run --maxWorkers=2` | 212 files passed; 3025 tests passed, 9 skipped |
| pd-console | `npx vitest run --maxWorkers=2` | 232 files passed; 3647 tests passed, 1 expected fail |
| openclaw-plugin | `npx vitest run` | 171 files passed; 1895 tests passed, 9 skipped |
| verify:merge | `npm run verify:merge` | all stages passed (pre-build 13/13, build 1/1, post-build-light 7/7, post-build-heavy 8/8) |
| export-surface guard | `node scripts/check-core-export-surface.mjs` | 33 entry points, 0 added, 0 removed vs origin/main |
| error handbook | `npm run check:error-handbook` | OK: 185 active patterns, 41 archived, 447 occurrences (242 structured), 14 routing cards |

Flaky or pre-existing failures: **none observed.** Every suite passed on its first run, so no isolated reruns were needed.
Side effect: running the suites modified four `*.snap` files (CRLF noise only). They were restored with `git checkout --` and are not in this PR.

## 2. Hotspot decisions (`npm run error:hotspots`)

The command ended with: "No hotspot currently requires an enforcement decision." The output contains 0 items marked `ENFORCEMENT DECISION REQUIRED`.

| Item | Decision |
| --- | --- |
| Any `ENFORCEMENT DECISION REQUIRED` hotspot | None exist. Nothing promoted, nothing deferred. No guard PR and no `error:record` call. |

Hotspots that list a current guard (for example EP-12 `spawned-server-inherits-host-global-state`, guard: isolation startup smoke) are unchanged and need no decision.

### Owner question (new finding, not recorded as an ERR)

**Test runs write degraded-enforcement markers into the real `~/.pd/enforcement-health/`.**

- 26 `degraded-*.json` files exist there. All 26 `workspaceDir` values are test temp workspaces (`D:\Code\.pd-tmp\principles\test-runs\vitest-*\pd-*` or `%TEMP%\tmp.*`). None refer to `D:\.openclaw\workspace`.
- Three of them (13:04 local time, `pd-gate-ctx-v2-*`, `pd-rulehost-faults-*`, `pd-openclaw-forward-pre-*`) were written by this checkpoint's own host-runtime run. The rest date from earlier sessions today and yesterday.
- Cause: `markerDir()` in `packages/host-runtime/src/degraded-enforcement-marker.ts` resolves the real PD home, and the vitest temp-lifecycle setup redirects `TMPDIR` and `PD_EXPERIMENT_ROOT` only. It does not redirect the PD home. I did not find a `PD_HOME` override in the test setup.
- Effect: `pd health` on the Owner's real machine can show a degraded marker caused by test workspaces only if the workspace matches, so the Owner's real workspace is not affected today. The directory is polluted and the "0 markers" sanity check can no longer be used as a clean-state signal.
- Not fixed here: the task forbids writing under `~/.pd`, and a vitest setup change is outside a docs-only PR. I did not delete the files.
- Recommendation (Owner decides): (a) one small follow-up PR that points the PD home at the per-run temp root in the shared vitest setup, with a regression test showing a marker write no longer reaches the real home (red before the fix); (b) the Owner removes the 26 test markers by hand. Admission rule: record an ERR only together with that guard.

## 3. Pass 2 `npm run error:context` (diff vs origin/main)

Actual output on the checkpoint tree before the report commit (empty diff):

```
Error Context
Basis: diff origin/main...HEAD (committed + staged + unstaged)
No automatic routing match; manual Pattern Index review is still required.
Read docs/process/error-management/ERROR_PATTERN_INDEX.md before implementing.
```

Rerun after committing this report (diff = this one document): one hit, `EP-02` MEDIUM (score 2), matched only on the diff words "new" and "resolve" in the report prose. No HIGH hits. Exclusion reason: EP-02 requires production-path evidence for a changed mechanism, and this diff changes no mechanism. The code changes of phases 1 to 6 were routed in their own PRs.

### Task Risk Contract (this PR)

- Scope: one new audit document. No code, schema, CLI, or flag change.
- Router result: empty diff, no match; after commit, EP-02 MEDIUM lexical hit, excluded with reason (above).
- Manual Pattern Index review: no pattern applies to a docs-only change.
- Complexity Delta: all eight items NO.
- Emotional value: N/A, no direct Owner-facing behavior.
- Rollback: revert the commit.

## 4. Real-state sanity (read-only)

- `pd activation list --workspace D:\.openclaw\workspace --json` (run from this worktree's build): `status: ok`, exactly 2 activations, both `channel: prompt`, `action: prompt_activate`, `status: active`, activated 2026-12-07 (principles `8352bbaa-…` and `69ed8780-…`). Unchanged.
- `~/.pd/enforcement-health`: **26 markers, not 0.** All are test-workspace markers; see the Owner question in section 2. No marker belongs to the real workspace.
- Nothing was written to `~/.pd`, `~/.openclaw`, or `D:\.openclaw\workspace`.

## 5. Known unverified items

- Codex host: rule-policy gate and remind channel not exercised on a real Codex host.
- WorkBuddy host: same, not exercised on a real host.
- Remind channel on real hosts (OpenClaw included) is covered only by integration tests.
- Waive-then-retry in the same turn: not verified end to end on a real host.
- The manual rule only approximates the Owner-method principle; it does not capture it fully.
- GLM live generation results (from earlier checkpoints, not re-run here):
  - config-references: reliable.
  - Owner-method: honestly unsupported (the generator says it cannot encode it).
  - diagnose-escalate: recovered 3/3 before #3021/#3022; awaiting a retest on the current tree.
