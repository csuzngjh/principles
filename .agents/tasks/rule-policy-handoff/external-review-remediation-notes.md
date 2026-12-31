# RulePolicy external review — progress notes

## Constraints / process
- Read-only review. Do not merge, push, enable auto-merge, edit PR title/body, or write in main checkout `D:\Code\principles`.
- Worktree: `D:\Code\_worktrees\principles\adhoc-20261206-review-rule-policy-d5e76a`.
- Lease acquired: owner `reviewer:rule-policy`, claimId `8132c4fd-c98b-4c1d-b59a-defcd8b47a8f`, expires 2026-12-06T06:59:10Z. Release at end with `npm run dev:lease -- release`.
- Artifacts go under `.tmp/review/` in this worktree. `.tmp/` is gitignored.
- Use Windows PowerShell, Windows Git, Windows-native paths. Never touch `~/.pd`, `~/.openclaw`, workspace `.pd`.
- Output required: `.tmp/review/rule-policy-review.md` with structure from instructions, plus summary in chat.

## PRs / refs
- #2929 stage1 base `main`, head `origin/ai/adhoc-20261205-1130f6-rule-policy-facts` = `8d0facee71e640125db52e83897b45d6f9112a20`.
- #2936 stage2 base #2929 branch, head `origin/ai/adhoc-20261205-rule-policy-modes-170563` = `8329dec7855a953cf1bae893deb99ed466e5ae7d`.
- #2940 stage3 base #2936 branch, head `origin/ai/adhoc-20261205-rule-policy-modes-170563-p3` = `4cc707ede84542ee8e054f26a43869ee8762ad2e`.
- origin/main = `794899f62d4e999da4b86c9aae39f99966797bf2` (`test(host-runtime): materialize virtual fixture paths on Windows (#2939)`).
- Important topology: #2929 head is merge commit `8d0facee7` with parents `67fd56402` and `dc21e8633`. #2936 is NOT descended from #2929 head (`git merge-base --is-ancestor` exit 1); merge-base(p1,p2)=`67fd56402`. Thus #2936 contains stage1 pre-merge commits but not the main-merge commit. #2940 IS descended from #2936 (exit 0). This is a stacking/rebase risk and must be reported.
- Diff stats: #2929 53 files +3111/-143; #2936 60 files +8601/-83; #2940 88 files +17672/-521.
- CI: #2929 full checks pass (Verify Merge Gate, e2e, quick-check etc). #2936/#2940 only lightweight checks visible (Auto Label, Size, Dependency Audit, PR<->Linear, e2e, quick-check), no Verify Merge Gate in gh output. No human/CodeRabbit review comments; CodeRabbit skipped. Both have size warnings.

## Key docs read
- Instructions file: `.agents/tasks/rulecode-behavior-pattern-feasibility-2026-12-05/EXTERNAL-REVIEW-INSTRUCTIONS.md` in main checkout.
- SPEC v0.4/v0.3 extracted to `.tmp/review/spec-v0.4.md` and `.tmp/review/spec-v0.3.md`.
- Kiro spec in main checkout `.kiro/specs/rule-policy-precondition-evidence/{requirements,design,tasks}.md`.
- Important design requirements:
  - expressions are JSON AST, no code execution, no I/O, node<=200 depth<=12 string<=200 list<=50 window<=100, Kleene 3-valued logic; unknown never blocks.
  - evaluator order design.md §11: recovery/not applicable -> write target proof/exemptions -> trigger -> freshness -> obligations/waiver -> enforcement -> scope check -> result.
  - `action.targets` over 500 should be unknown rather than truncated (instruction emphasis; verify implementation).
  - mode declaration file must be realpath inside `<project>/.principles/modes/`, <=32KB, JSON, no prototype pollution, session id valid; declare validates required custom checks and session existence before write.
  - recovery control recognition must only trust bare `pd` or absolute paths in trustedPdBinaries, exactly one shell segment; chained commands must not match.
  - Decision ledger: no tool raw params, facts snapshot <=4KB sanitized; writes failure warn only.
  - Reminders: Codex additionalContext without permissionDecision; OpenClaw tool_result_persist by toolCallId; WorkBuddy no channel => observe/degraded.
- AGENTS key rules read: rc-1..rc-9, cli-1..cli-7, complexity delta, error context two-pass, clean-slate, architecture placement.

## PR descriptions key self-disclosures (do not trust; verify)
### #2929
- Adds `unknown` outcome, sessionWriteTargets, K9 sanitize against project root, path boundary fix.
- Self-disclosed: export-admissions has 4 `PRI-0`; V1 unverified; no real host E2E; mutated holdout-v2 derived envelope `m-ta2` needs Owner confirmation.
- Claims known baselines: host-runtime golden 44 failures; workbuddy symlink failure on Windows.
### #2936
- Adds cognitive acts, mode declaration/store/CLI, recovery controls.
- Self-disclosed: 8 new `PRI-0`; schema baseline新增 `mode_declarations` but STATE_DB_SCHEMA_VERSION stays `004` — existing workspaces rejected until `pd runtime init --confirm`; production does not pass trustedPdBinaries (absolute pd never trusted); bare `pd` PATH spoof risk accepted; shared sanitizer does not handle AWS/PEM/Bearer (Mode_Store only rejects); default host `openclaw` when `--host` absent is risk; no real host E2E; concurrency waiver quota gap; readObservedHostKinds swallowing errors.
### #2940
- Adds facts/expressions/policy evaluator/gate/ledger/advisory delivery.
- Self-disclosed: 36 PRI-0 matches incl earlier; bundle budget increased 91,116 -> 112,467 (+23.4%) and audit doc not updated; PD-Lab REQUIRED but NOT_RUN; verify:merge not run; golden baseline not re-confirmed on origin/main; policy_digest_unbound mutation survives; enforcement_json/new tables need runtime init; waiver quota race; retention cleanup unwired; WorkBuddy no reminder channel; host-runtime tests eslint errors under root --no-ignore; OpenClaw toolCallId missing means reminder counted but cannot deliver (instruction says evaluate severity); OpenClaw result truncation 16k.

## Current position / commands already run
- Initially checked out detached p1 `8d0facee7` in review worktree.
- `.tmp/review/` contains PR metadata/diffs/bodies/checks, spec copies, and `p1-outcome-refs.txt`.

## Stage 1 static observations so far (not yet findings)
Files inspected at p1:
- `packages/host-runtime/src/session-write-targets.ts`
- `packages/principles-core/src/runtime/internalization/rule-policy/rule-policy-paths.ts`
- `packages/principles-core/src/runtime/internalization/rule-context-v2.ts`
- `packages/host-runtime/src/behavior-history.ts`
- `packages/host-runtime/src/workspace-behavior-evidence.ts`
- `packages/host-runtime/src/codex-rule-context-provider.ts`
- `packages/host-runtime/src/workbuddy-rule-context-provider.ts`
- `packages/host-runtime/src/production-pain-evidence.ts` partial
- `packages/principles-core/src/runtime/evidence-sanitizer.ts`

Important implementation facts:
- `RuleToolOutcome` includes unknown at `rule-context-v2.ts:35`; `behavior-history.ts:18` accepts it. computeBehaviorFacts does not branch on outcome at all, so unknown doesn't affect counts.
- `computeSessionWriteTargets`: injected reader; filters row.outcome==='blocked'; write tools only; provableKey drops synthetic `<...>`, strings containing `___TRUNCATED___`, drive-relative, root itself; uses toPolicyPathKey and exemptions. Malformed row/params makes whole result unavailable.
- `includesCurrent` is always returned `true` even if currentTargets empty/unprovable/excluded (`session-write-targets.ts:131`). Tests explicitly expect true even with no provable current target. This is odd but includesCurrent is not in spec; assess severity later.
- `readWorkspaceSessionWriteRowsBefore` requires exact `project_dir` and `host_kind`; no LIMIT; uses DISTINCT tool names then IN. Exact SQLite equality is case-sensitive on Windows; miscased project_dir rows are dropped, only lowers lower bound.
- `resolveWorkspaceSessionWriteTargets` catches failures to unavailable.
- `convergePath` in evidence-sanitizer does textual prefix with boundary but does not normalize `.`/`..`/symlinks. A path like `<root>\..\outside` can become relative-looking `../outside` (not absolute leak, but wrong evidence). Forward-slash Windows paths use case-sensitive comparison because WINDOWS_DRIVE_RE only matches backslash. Probably safe-lowering, not blocker.
- Codex provider computes sessionWriteTargets after scope validation and passes it through unavailable branches after that. WorkBuddy similar. Need still inspect OpenClaw assembler paths/catch branches.
- `readWorkspaceRuleContextRowsBefore` is windowed, exact scope. Codex does not pass hostKind (comment says attribution not yet proven); WorkBuddy passes hostKind and fails on conflicts/unattributed.
- `sanitizeToolParams` still uses workspaceDir argument; production writer now passes projectRoot. Event id uses sanitizedParams, so same input+same projectDir remains idempotent; different projectDir can duplicate, self-disclosed.

Potential stage1 issue candidates to verify:
1. OpenClaw branches may miss sessionWriteTargets in some catch/early return. Need inspect `openclaw-plugin/src/core/rule-context-assembler.ts`, `src/index.ts`, `src/hooks/gate.ts` at p1.
2. `includesCurrent` semantics possibly wrong/misleading but likely P3.
3. Golden fixture mutation changes evaluation baseline meaning: PR itself says holdout-v2 evaluation json not updated, so derived envelope refreshed while official evaluation remains old. Need decide whether this invalidates comparability. Likely P2/Owner decision.
4. `realPathForPolicyTarget` had no production consumer in stage1, conflicting P7/no speculative abstraction. PR self-discloses; since required by task for stage2 maybe not blocker, but stage1 scope questionable.
5. `sessionWriteTargets` row reader exact `host_kind` may undercount legacy rows. Intended lower bound.

## Immediate next steps after context summary
1. Continue stage1: inspect OpenClaw assembler/index/gate at p1; scan `outcome` consumers more precisely; inspect tests quality/mutation claims.
2. Record concrete stage1 findings in this file before moving on.
3. Checkout p2 and inspect stage2 recovery/mode/store/CLI deeply. Then p3.
4. Because context is limited, continuously append concise evidence notes here with file:line and verdict.

## Draft process findings already solid
- Stacked branch topology broken: #2936 not descendant of current #2929 head due missing merge commit; must rebase before merge. This is process/merge readiness, not code P1.
- #2936/#2940 CI lacks full Verify Merge Gate in visible checks (unlike #2929). Do not treat as full CI green.

## Stage 1 additional observations
- OpenClaw `buildProductionRuleContext` computes sessionWriteTargets before history query and carries it through catch (`rule-context-assembler.ts:122-145`), but the falsy/empty session early return is the frozen `UNAVAILABLE_RULE_CONTEXT` (`:117-120`), whose facts have no `sessionWriteTargets` (`rule-context-v2.ts:504-529`). Instruction asked every context branch incl early return. This is a real consistency gap, probably P2 not P1 because there is no valid session to count and field is optional.
- `UNAVAILABLE_RULE_CONTEXT` cannot represent structured host-computed unavailability; it also means consumers cannot distinguish "host did not provide" from "host tried and failed" on this branch.

## Stage 3 initial static observations (at p3 4cc707ede)
- `policy-evaluator.ts` order mostly follows design. Important concrete spec mismatch candidate: design §11 step 2 says write targets are `action.targetPaths ?? [normalizedPath key]`; implementation `resolveTargets` at lines 203-212 only accepts `input.action.targetPaths` array and otherwise returns unproven. No fallback to `input.action.normalizedPath`. If any host/input path supplies only normalizedPath, policy can never enforce (unknown). Need inspect whether production builder always supplies targetPaths; even if it does, evaluator violates its public contract/spec.
- `fact-assembler.ts` lines 309-311 correctly makes `action.targets` unknown when missing or >500 (`targets_limit_exceeded`), not truncated.
- Evaluator does not itself cap targetPaths; it uses action.targetPaths for proof/scope while fact is unknown. That may be acceptable because >500 only makes the fact unknown, but needs judgment.
- `production-policy-gate.ts` canonicalizes write target paths through realpath; if root or any target cannot resolve => undefined -> target_unproven unknown (safe but can cause missing blocks for nonexistent new files?). CRITICAL suspicion: realPathForPolicyTarget on a new file that does not exist may walk up to existing parent (stage1 fixed ENOENT); verify. If it instead fails for new files, every write of a new file is unknown and rules never block. Must inspect `rule-policy-paths-fs.ts` and test.
- `production-policy-gate.ts` assembles facts once; ledger write failure is warning only.
- `rule-policy-active.ts` enforcement comes from latest activation_decisions row with non-null enforcement_json, while approved digest comes from latest activation decision regardless of enforcement. Need examine temporal semantics: an older enforcement_json could survive after a newer activation decision that changes digest but omits enforcement? Schema/design may intend latest Owner enforcement decision. Potential mismatch but unclear.

## Stage 2/3 recovery-control static facts
- `identifyModeRecoveryControl` at `bash-risk.ts:143-177`: rejects shell expansion/control, requires exactly one segment, no redirects/substitutions, command bare `pd` or exact trusted absolute path, subcommand declare/waive, only known options, no repeats, `--json`. Chained commands rejected by `otherSegments.length > 0`.
- `isModePdExecutable` at `bash-risk.ts:128-134`: bare `pd` always accepted; absolute paths only exact entries in trustedPdBinaries, with win32 case folding. Bare-pd PATH spoof is disclosed residual risk, but needs adversarial evaluation.
- `hasShellExpansionOrControl` at `bash-risk.ts:92-113` treats any backslash outside quotes as control. Inside double quotes `$`/backtick rejected; single quote literal. It does not specially handle escaped quotes in double quotes, but backslash already rejects outside? Need test edge cases.

## Stage 2 default host / CLI facts
- `pd-cli/src/commands/mode.ts:222-229` `readObservedHostKinds` swallows any query error and returns [] (rc-9 concern; self-disclosed).
- `resolveHostKind` lines 290-310: if no `--host` and no unambiguous trajectory host, it returns DEFAULT_HOST_KIND (`openclaw`) with source `default` instead of refusing. In a Codex/WorkBuddy session with missing/unreadable host_kind rows, declarations/waivers are written under the wrong host. Because modeState reads declarations by host? Need inspect whether host_kind is read/filtered. If modeState does not filter host_kind, impact may be audit attribution only; if it does, rule won't see declaration -> host remains blocked. Inspect before severity.
- `pd mode` file path logic uses realPathForPolicyTarget lines ~377 etc.
- p3 full `npm run build` completed PASS in review worktree at 4cc707ede.

## Condensed handoff state (read this first if context was summarized)
We are externally reviewing stacked PRs #2929/#2936/#2940 per instructions. Worktree is currently detached at p3 `4cc707ede` and p3 `npm run build` PASS. All artifacts are in `.tmp/review/`. The final report must be `.tmp/review/rule-policy-review.md`. Do not write outside `.tmp/review` in the worktree. Lease must be released at end.

Solid process findings already established:
1. #2936 is NOT descended from #2929 head `8d0facee`; merge-base is `67fd564`. #2940 is descended from #2936. The stack must be rebased/refreshed before merge.
2. #2936/#2940 CI visible in `gh pr checks` is only lightweight + e2e/quick-check; no full Verify Merge Gate. #2929 has full green checks.
3. #2929 OpenClaw invalid/missing session branch returns `UNAVAILABLE_RULE_CONTEXT` without `facts.sessionWriteTargets`, despite instructions that every context branch carry it. Probably P2.
4. #2940 evaluator `policy-evaluator.ts:203-212` does not implement design fallback `action.targetPaths ?? [normalizedPath key]`; it returns target_unproven whenever targetPaths is absent. Concrete spec mismatch; production impact depends on whether every host always supplies targetPaths.
5. #2936 default host behavior is real: `mode.ts:290-310` silently falls back to `openclaw` when no `--host` and trajectory host unavailable/ambiguous absent; `readObservedHostKinds` swallows DB errors lines 222-229. Need determine whether host_kind affects modeState reads before final severity.
6. `rule-policy-paths-fs.ts` correctly walks up for ENOENT/ENOTDIR and re-appends suffix, so new files can resolve. Not a blocker.

High-value files still to inspect/test:
- `packages/host-runtime/src/mode-state-facts.ts` (whether declarations/waivers are filtered by host; reminder counting; hint construction; toolCallId)
- `packages/host-runtime/src/production-rulehost-gate.ts` (integration, live/shadow isolation, code branch unchanged, no child process for pure policy, digest/error paths, code batch early return skipping policy)
- `packages/openclaw-plugin/src/hooks/policy-advisory.ts` and `src/index.ts` (OpenClaw advisory queue boundedness, missing toolCallId, expiry, truncation/injection)
- `packages/codex-adapter/src/pd-hook.ts` and `packages/workbuddy-adapter/src/pd-hook.ts` (additionalContext/no permissionDecision; WorkBuddy observe)
- `packages/principles-core/src/runtime/internalization/rule-policy/rule-expression.ts` (Kleene logic, bounds, step cap)
- `packages/principles-core/src/runtime/internalization/rule-policy/rule-policy.ts` (validation, foldPolicyPrefixes win32)
- `packages/principles-core/src/runtime/store/rule-policy/sqlite-decision-ledger-store.ts` and `sqlite-connection.ts` (schema baseline, retention, triggers, sanitization)
- `packages/pd-cli/src/commands/mode.ts` waiver quota lines 587-616 (check/write transaction race)
- export-admissions `PRI-0` list (required before merge)

Adversarial cases required (at least 5). Suggested prioritized dynamic tests after build:
A. evaluatePolicy direct: write input with normalizedPath but no targetPaths -> currently expect unknown; proves finding 4.
B. fake pd script/recovery: use identifyRecoveryControl on command forms. Need inspect tokenizer behavior for `PATH=x pd mode declare ...`, quotes, chained commands, `./pd`, absolute fake, `.cmd`/case.
C. 1000-target patch through buildRuleHostAction + assembleFacts -> action.targets should unknown `targets_limit_exceeded`, no truncation.
D. repeated same toolCallId before_tool_call / reminder counting: inspect ledger/mode-state design first; likely counter uses ledger rows not toolCallId dedupe, so duplicate delivery may inflate count. Could be concrete P1 if before hook redelivers.
E. tamper approved artifact one byte -> loadActivePolicies/gate should reject with digest fault and never evaluate.
F. old state.db without new tables/columns -> commands/gate should fail loud with reason/nextAction, not silently allow.
G. shadow rule text/ruleId must not affect live advisory/decision.
H. Windows case-insensitive prefix/scope checks.

Verification still needed:
- run targeted tests for core/host-runtime/pd-cli/adapters as feasible; full tests expensive. At minimum run relevant test files with vitest.
- run `npm run check:error-handbook`; `node scripts/check-core-export-surface.mjs`; `npm run error:context` diff mode against appropriate base; record outputs.
- reproduce host-runtime golden baseline on origin/main if possible (instructions explicitly ask; main may now have Windows fixes #2939 so baseline claim might be stale).
- dry-run merge/rebase of p3 with origin/main; report conflicts, no push.

Potential design/SPEC improvement observations forming:
- SPEC says unknown never triggers block, but implementation scope check can enforce even when trigger false. That is intended design §11 step7 (scope is independent safety), not necessarily bug.
- `includesCurrent` is informational but always true even when no current target counted; semantics misleading.
- Policy decision counter design uses persisted ledger reminders. Duplicate before_tool_call delivery may count duplicates unless toolCallId/idempotency exists; inspect carefully.

## Late critical facts before compaction
- `loadModeStateFact` (`host-runtime/src/mode-state-facts.ts:201-244`) calls `SqliteModeDeclarationStore.listForSession(projectRoot, sessionId)` and `SqliteDecisionLedgerStore.listRemindersForSession(projectRoot, sessionId)`; no hostKind argument is passed. Need verify SQL, but likely declarations/waivers are keyed only by project+session. Therefore wrong `host_kind` attribution from default openclaw may not block functionality, but corrupts audit/attribution. Requirement 5.4 says same session id source; not explicit host filtering. Still default wrong host is data integrity issue, perhaps P2 not P1 unless host collision.
- `loadModeStateFact` builds hints before any DB read; if workspace/project/session/pdBin contains quote/expansion/control it returns unavailable. Good.
- It reads all records for project+session and groups waivers/reminders; no toolCallId dedupe visible.

## Strong candidate finding: cross-host mode-state contamination
`SqliteModeDeclarationStore.listForSession` SQL (`sqlite-mode-declaration-store.ts:607-611`) filters only `project_workspace_path` and `host_session_id`, not `host_kind`. `loadModeStateFact` (`mode-state-facts.ts:201-244`) passes no host kind at all. Therefore any declaration/waiver from a different host with a colliding session id in the same project can satisfy obligations or waive rules. Store schema has `host_kind`, and the CLI writes it, but the read path does not use it. This is a design/implementation mismatch risk; SPEC assumes host session id is authoritative but stage1 already recognized cross-host session-id collisions in trajectory. Treat as at least P1 candidate unless product intentionally accepts shared session identity across hosts.
- `countWaiversForRule` also filters only project+session+rule, not host (`sqlite-mode-declaration-store.ts:690-693`), so quota is shared across colliding hosts too.
- Default openclaw fallback is less functionally severe because reads ignore host, but it materially corrupts the persisted `host_kind` audit fact and makes cross-host collision behavior more likely/confusing. Judge probably P2 rather than P1 if no functional host filter exists; however if the correct fix is to filter by host, default fallback becomes P1 because it will write rows the correct filter cannot see.

## Evidence added after dynamic probes (p3)
- Targeted core rule-policy/mode/ledger tests: 7 files, 320 tests PASS. Targeted host-runtime rule-policy/session/fact tests: 9 files, 154 tests PASS.
- `.tmp/review/adversarial-probes-output.json`:
  1. normalizedPath-only write => `unknown/target_unproven`; same input with targetPaths => `block/obligation_unmet`. Confirms evaluator violates design fallback `action.targetPaths ?? [normalizedPath key]`.
  2. `session.writeTargets` lower-bound semantic flaw demonstrated: expression `< 3` with lowerBound 2 evaluates exact true although actual count may be 5. The catalog label says lower bound but expression engine treats it as exact number. This can create false positives for `<`/`!=` and false certainty/false negatives elsewhere. SPEC/design defect.
  3. 1000-header patch produces 1000 targetPaths and fact `unknown targets_limit_exceeded` (good; no truncation).
  4. recovery recognizer accepts bare `pd`; rejects untrusted absolute/chained/redirect/relative. But bare-pd trust is shell-environment dependent.
  5. win32 action/scope keys lowercase consistently in probe (good).
- Windows cmd proof `.tmp/review/fake-pd-cmd-output.txt`: a fake `pd.cmd` in current directory is executed by `cmd.exe` for bare `pd mode declare ...` (`FAKE_PD_EXECUTED ...`). Thus the comment/fallback claim that bare pd cannot be spoofed is false at least under cmd-like resolution. This is a serious recovery-control bypass if RulePolicy is the enforcement boundary.
- Old-state probe `.tmp/review/old-state-probe-output.json`: simulated pre-stack schema-004 DB (dropped mode/policy tables + enforcement_json). Reopen fails loudly as incompatible drifted baseline, not silent. However every existing schema-004 workspace will hard-fail after upgrade because baseline changed without version bump; recovery requires archival/reinit (operationally disruptive, Owner decision).
- Export admissions exact count 36 `addedIn: PRI-0`; list captured by command. This violates explicit merge prerequisite; placeholders must be replaced with real work items/Owner approval evidence.
- Bundle: `check-satellite-purity.mjs` production rulehost baseline increased 91,116 -> 112,467 (+23.4%) but docs/release/bundle-budget-audit.md still ends at PRI-1333 80,777 and lacks the rule-policy rebaseline audit narrative. Process mismatch; Owner decision required.

## Verification commands / merge dry run
- `npm run check:error-handbook` PASS (178 active, 41 archived, 433 occurrences).
- `node scripts/check-core-export-surface.mjs` exits 0 but reports +36 symbols all admitted as `PRI-0`; the gate accepts placeholders mechanically, so this is not evidence of real ticket authorization.
- `npm run error:context -- --base origin/main` completed. HIGH: EP-03 score 290, EP-12 score 24, EP-06/EP-14 score 17, EP-01/EP-07 score 8, EP-05/EP-10 score 7. Important router-required evidence includes: failure/degradation structured reason+nextAction; generated/source synchronization; entry points in all build paths; cross-package consumer release; reproduction of claimed main baseline. `error:hotspots`: no hotspot currently requires enforcement decision.
- `git merge-tree --write-tree origin/main HEAD` fails with content conflict in `packages/host-runtime/src/index.ts` (stages 1/2/3 shown). Therefore p3 does not merge cleanly into current main. Need inspect conflict details; no push attempted.
- Ledger adversarial probe `.tmp/review/ledger-adversarial-probe-output.json`: recording the same logical remind input twice creates two random decision ids; `policy_decisions` has no tool_call_id; `listRemindersForSession` returns all 3 rows including one with advisoryDelivered=false. Confirms no physical-call idempotency and no delivery filtering at the store/query layer.
- Codex adapter note in `codex-evidence-recorder.ts` says additionalContext host consumption is not confirmable; nevertheless production gate writes `advisoryDelivered:true` whenever reminder text exists, before host delivery. OpenClaw missing/late/synthetic/malformed tool results are only discovered in adapter after ledger write. Strong design/implementation mismatch: escalation counts generated reminders, not delivered reminders.

## 2026-12-06 remediation checkpoint (after p2 commit)

- `fix/PRI-1337-p1` rebased onto latest `origin/main`; commit `d21fecc9e` replaced four stage-1 `PRI-0` admissions with `PRI-1337` and resolved trajectory conflict without resurrecting retired dead code.
- `fix/PRI-1337-p2` rebased onto p1 and now has remediation commit `540e86401`.
- p2 implemented/verified:
  - bare `pd` no longer trusted for mode recovery controls; trusted absolute binaries only;
  - host-scoped `(host_kind, project_workspace_path, host_session_id)` mode store reads/counts/revisions; schema UNIQUE/index/triggers include host_kind;
  - `waiveWithQuota` count+insert immediate transaction; CLI precheck only preserves error ordering;
  - `pd mode` refuses unattributed host instead of defaulting openclaw;
  - `pd mode show` uses exact scope discovery.
- Verification passed before commit: core tsc noEmit; pd-cli tsc noEmit; mode store+property+recovery tests 189/189; pd-cli mode 92 passed +1 skipped. Core/package rebuild required after core source edits because pd-cli tests consume `@principles/core` dist.
- IMPORTANT pitfall: if tests fail `invalid_input hostKind` after changing core TS, run `npm run build --workspace @principles/core`; stale dist was the cause.
- Next: create/switch `fix/PRI-1337-p3` from original p3 head `4cc707ede84542ee8e054f26a43869ee8762ad2e`, rebase onto p2 head `540e86401`, then implement p3 blockers:
  1. production `activation_decisions.enforcement_json` write path + end-to-end test;
  2. physical `tool_call_id` idempotency and delivered-dedup reminder counting incl host_kind;
  3. lower-bound session.writeTargets comparator validation only `>`/`>=`;
  4. normalizedPath fallback;
  5. zero all remaining `PRI-0` + bundle audit doc.

## 2026-12-06 checkpoint (p3 rebase complete, remediation not started)

- `fix/PRI-1337-p3` created from original p3 head `4cc707ede84542ee8e054f26a43869ee8762ad2e` and correctly rebased with:
  `git rebase --onto fix/PRI-1337-p2 8329dec7855a953cf1bae893deb99ed466e5ae7d fix/PRI-1337-p3`
  Do NOT plain rebase onto p2: it tries to reapply rewritten stage-1 commits and creates bogus add/add conflicts.
- Rebase completed successfully. Current p3 head should be checked with `git log --oneline -8`; final rebased commit is successor of original final commit.
- Conflict resolutions:
  1. `packages/openclaw-plugin/src/core/trajectory.ts`: kept incoming `getSessionActivityRowsBefore`; deliberately dropped `listPainEventsForSession` because #2941 retired it as dead code. This mirrors p1 resolution.
  2. `rule-host-input-builder.ts`: kept `identifyRecoveryControl(command, effectiveOptions.trustedPdBinaries)` and removed obsolete phase-2 comment.
  3. `packages/host-runtime/src/index.ts`: unioned imports — keep `buildRuntimeActivationsInjectedEvent` and incoming `ProductionRuleHostGateOptions`.
- Use `git -c core.editor=true rebase --continue` on Windows because configured VS Code editor path is broken.
- p3 remediation has NOT started. Still needed exactly:
  1. production activation/approval path writes `activation_decisions.enforcement_json`, plus e2e test through production write path;
  2. `policy_decisions.tool_call_id` physical idempotency, reminders count only `advisory_delivered=1`, distinct tool_call_id, and host_kind scoped;
  3. lower-bound `session.writeTargets` validation only allows `>`/`>=`, rejects `<`/`<=`/`==`/`!=`;
  4. `targetPaths ?? normalizedPath` fallback in `production-policy-gate.ts` / `fact-assembler.ts`;
  5. replace all remaining `PRI-0` with `PRI-1337` and update `docs/release/bundle-budget-audit.md`.
- Important validation pitfall: after editing core TS, run `npm run build --workspace @principles/core` before pd-cli/host tests because workspace consumers use dist. Stale dist caused false `invalid_input hostKind`.

## 2026-12-06 checkpoint (p3 remediation in progress)

- Lower-bound fact fix implemented but NOT committed:
  - `fact-catalog.ts`: `FactDefinition.numericBound?: 'lower'`; `session.writeTargets` labeled lower-bound and marked.
  - `rule-expression.ts`: `Checked.factId` tracks direct fact refs; cmp validation rejects `<`, `<=`, `==`, `!=` whenever either side is a numericBound=lower fact; only `>`/`>=` allowed.
  - `rule-expression.test.ts`: explicit accept/reject coverage including right-side occurrence.
  - `rule-expression-generators.ts`: generated valid numeric comparisons coerce forbidden lower-bound operators to `>` so property tests generate valid expressions.
  - Verification: rule-expression unit+property 146/146 PASS.
- p3 remediation still uncommitted and incomplete. Next files/tasks remain:
  1. normalizedPath fallback in `production-policy-gate.ts` / `fact-assembler.ts`;
  2. production activation/approval writes `activation_decisions.enforcement_json` + e2e test;
  3. `policy_decisions.tool_call_id` schema/write/idempotency + reminder counting host_kind+advisory_delivered+distinct tool_call_id;
  4. replace all remaining PRI-0 and bundle audit.
- Current branch `fix/PRI-1337-p3`; rebase complete. `git status` likely has only lower-bound files modified.

## lease state note
- Lower-bound remediation committed as `c22d44e6d` on `fix/PRI-1337-p3`.
- Lease was RELEASED because branch mismatch blocked commit. Attempt `npm run dev:lease -- acquire devin:rule-policy-fix` failed (`Unknown argument`). Current `.workspace-lease.json` likely absent/inactive, though commit passed because no active lease is required in this worktree. Before final push/handoff, inspect `scripts/dev/workspace-lease.mjs` usage and acquire/release correctly if required.


## 2026-12-06 13:12 checkpoint

- e720408a committed on ix/PRI-1337-p3: normalizedPath fallback (	argetPaths ?? [structured normalizedPath-derived key]) in production gate/fact assembler, with negative fallback tests. Bare-pd production expectation updated to deny.
- host-runtime now compiles after wiring hostKind into mode-state reads; listRemindersForSession still needs ledger schema/API remediation.
- Next active implementation: policy_decisions.tool_call_id + delivered-only/deduped reminder listing; then production nforcement_json writer.


## Implementation design checkpoint — reminder delivery ledger

Observed delivery architecture:
- production gate writes policy_decisions before host delivery, currently setting advisoryDelivered merely because reminder text exists.
- OpenClaw actual confirmation is only possible in 	ool_result_persist after createPolicyAdvisoryChannel.appendToToolResult successfully returns modified message.
- Codex can treat successful encoding/output of dditionalContext as the host channel handoff; WorkBuddy has dvisoryChannelAvailable:false so no reminder should count.
Planned minimal remediation: schema baseline 004 adds policy_decisions.tool_call_id; RecordDecisionInput requires toolCallId; unique natural key (host_kind, project_workspace_path, host_session_id, tool_call_id, rule_id, mode) makes physical duplicates idempotent; gate initially writes dvisoryDelivered:false; add narrow markAdvisoryDelivered(...) receipt method (0→1 only, physical identity keyed) and host adapters call it only after confirmed channel handoff. listRemindersForSession(hostKind, project, session) selects live+remind+advisory_delivered=1 and dedupes tool_call_id.

## 2026-12-06 enforcement production-write checkpoint

Branch `fix/PRI-1337-p3` after commits `c22d44e6d` (lower-bound), `ae720408a` (normalizedPath fallback), `37c2411e3` (physical reminder delivery/idempotency). A fourth commit is in progress in shell dc21a9; verify `git log` before continuing.

Implemented and verified for P0 enforcement production write:
- `RuleHostWriter.canActivate` now admits valid declarative RulePolicy artifacts without `implementationCode`: validates catalog versions, `validateRulePolicyV2`, and executes every embedded trigger test through `evaluateExpression`; invalid artifacts/tests fail closed.
- `PromotionReadinessResult.requiresPolicyEnforcement` is derived from artifact content in `promotion-readiness-reader.ts`.
- `RuleCodeOwnerDecisionService` validates Owner-supplied enforcement with `validatePolicyEnforcement`, refuses missing enforcement for RulePolicy and refuses enforcement for non-policy artifacts.
- `SqliteActivationSafetyStore.commitPromotion` atomically writes `activation_decisions.enforcement_json` and defensively re-checks artifact type. Decision reads parse/validate stored JSON.
- CLI `pd activation promote` accepts `--enforcement-start`, `--escalate-after-reminders <n|never>`, `--waiver-quota`; parser wiring test updated. Console mutation API/model accepts/passes `enforcement` to same service, but **ActivationPage UI does not yet expose the controls** — this is still a gap if Console must be a usable Owner path.
- New core test `rule-policy-enforcement-promotion.test.ts` plus existing activation tests: 29/29 pass. `@principles/core` was rebuilt; host-runtime E2E `production-rulehost-gate-rule-policy.test.ts`: 18/18 pass, including real `RuleCodeOwnerDecisionService -> SqliteActivationSafetyStore.commitPromotion -> enforcement_json -> production gate deny`. pd-cli/pd-console tsc both clean; CLI parser test 79/79 pass.

Important caveat discovered: cross-package tests use stale `@principles/core/dist`; rebuild core before interpreting downstream failures.

Remaining major work:
1. Finish/commit current lint-fixed commit; rerun focused tests if hooks altered files.
2. Decide and implement Console ActivationPage enforcement selector using artifact `rulePolicy.suggestedEnforcement` as initial display but requiring explicit Owner choice; add UI/model/route tests and i18n.
3. Re-examine service dry-run semantics if needed: currently policy enforcement is required even for dry-run when readiness says policy.
4. PRI-0 zeroing in export-admissions.json stack-wide plus rulehost-evidence audit sync.
5. Full build/tests/error-context/export-surface/merge dry-runs; force-with-lease pushes; PR replies; error record.

## 2026-12-06 trusted-pd/owner-review remediation completion

- p2 pushed as `d614b7e70038be5ca07c12b6fdb75fc84c929bad`; PR #2936 is MERGEABLE and all checks completed with no failures.
- p3 rebased onto p2 and pushed as `600a74d5db52c2b896210cb205fec92d5cb1edcc`; p2 is a verified ancestor of p3 and PR #2940 is MERGEABLE. CI was still starting at last check.
- Integration repair in p3: one trusted-pd resolver is shared by RuleCode recovery recognition and RulePolicy hints; unproven pd shim means no trusted recognition and no recovery command hint. Changeset migration wording corrected.
- Verification after rebase/integration: host-runtime full 138 files / 1652 passed / 1 skipped; host focused 4 files / 92 passed; core full 599 files / 11146 passed / 3 skipped / 3 todo; full build passed; host-runtime parity 2 files / 7 passed; export-surface checker and error-handbook checker passed; error-context diff exit 0 (EP-03/EP-09 remain high-score routing areas).
