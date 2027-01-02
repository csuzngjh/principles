# @principles/codex-adapter

## 0.20.4

### Patch Changes

- 46799df: Use the same bounded correction observer deadline on all supported hosts, honor shorter parent/caller budgets, and distinguish verified model timeouts from invalid or explicitly truncated outputs. Also recognize API keys saved in the PD Console through the same credential resolver used at model dispatch, without exposing key values.
- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.
- Updated dependencies [46799df]
- Updated dependencies [e3516cc]
  - @principles/core@15.0.1
  - @principles/host-runtime@6.10.4

## 0.20.3

### Patch Changes

- d266d1f: Converge the three-host intervention evidence recorders (OpenClaw, Codex, WorkBuddy) onto a shared `host-evidence-recorder` core in `@principles/host-runtime` while preserving each host's probe-verified capability declarations and honesty boundaries.
- 549a53d: Converge shared pain-receipt fallback pure primitives (`normalizeHostEventId`, `normalizeReceiptWorkspaceDir`, `readHostTargetTurnEvidence`) into `@principles/host-runtime` while preserving each host adapter's probe-verified tool-name gate, envelope parser, turn-id contract, prebound short-circuit policy, and diagnostic format.
- 68204e4: Converge shared workspace worker tail steps (`runWorkerStage2CorrectionStep`, `runWorkerIdleTurnAuditStep`, and `runWorkerCorrectionObserverTail`) into `@principles/host-runtime` and delegate from the Codex, WorkBuddy, and OpenClaw workers.
- 99fe057: Keep authored INTENT on each user turn across hosts with a shared UTF-8 delivery budget and current-turn section receipts.
- 4dd229d: Replayed Codex transcript evidence rows no longer pass replay time off as event time: when a transcript record proves its own timestamp, a verified-outcome row inserted by a from-zero ingestion is stamped with that recorded event time (untrustworthy or absent timestamps keep the documented write-time stamp). Catch-up results now flag a from-zero live-root ingestion (`initial` plus the stable `transcript_initial_ingest` warning), so a re-read stays observable on the success path instead of being indistinguishable from live activity. (PRI-1378)
  
  Normalize credible recorded times to fixed UTC millisecond precision, fall back to write time when future/invalid, and expose successful initial catch-up counts in CLI, service status, and the existing bounded Console ingestion-health window without classifying success as a degradation.
- Updated dependencies [704e06b]
- Updated dependencies [d266d1f]
- Updated dependencies [549a53d]
- Updated dependencies [39eed02]
- Updated dependencies [68204e4]
- Updated dependencies [c37583f]
- Updated dependencies [99fe057]
- Updated dependencies [e40a8ea]
- Updated dependencies [0a7a022]
- Updated dependencies [4dd229d]
- Updated dependencies [6461341]
- Updated dependencies [b71e106]
  - @principles/host-runtime@6.10.3
  - @principles/core@15.0.0

## 0.20.2

### Patch Changes

- 2839525: Route Codex deferred adaptive selection through the same shared scorer arbitration. An already-selected whole-prompt scorer prevents a separate background gap job for that turn, including replays.
- 93a83c6: Keep Codex transcript ingestion moving when a turn holds several user messages or Codex archived an old rollout. A follow-up the user sends while a turn is still running is stored as an additional message of the turn instead of holding the checkpoint forever; a lineage conflict now names the exact record to quarantine; a rollout Codex compressed to `.jsonl.zst` is a closed transcript, no longer a permanent worker degradation.
- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.
- Updated dependencies [2839525]
- Updated dependencies [93a83c6]
- Updated dependencies [b2843d1]
- Updated dependencies [2b5e5a9]
- Updated dependencies [a164bdb]
- Updated dependencies [33b45ac]
  - @principles/host-runtime@6.10.2
  - @principles/core@14.9.2

## 0.20.1

### Patch Changes

- ebec7a1: Settle worker liveness for its own invocation, even when a cycle throws or the supervisor confirms termination. Do not clear a later cycle.
- b84e238: Give bounded Codex catch-up both checkpoint and live-root opportunities across worker restarts; report verified ingestion failures separately from ordinary lag.
- 01145e4: Group repeated Codex catch-up warnings from bounded workspace logs and retire alerts only after verified checkpoint advancement.
- 250b3eb: Bind intent drift assessments to complete delivered sections and current workspace/language/version, and preserve exact rule-assessment task lineage and explicit manual submission.
- fa698d0: Keep idle audit preparation, unique observation reservation, daily budget, transport attempts, verified results, and completion uncertainty distinct. All three hosts use the same bounded selection, dispatch deadline and authoritative read report. No new audit retry loop, model substitution, or permission layer.
- 496a60e: <!-- coderabbit-ai-generated:v1 -->
  
  <!-- coderabbit-ai-generated-section:v1:fbace3bceae75c173af7d386ee04b49f6b6b7f37f1242828de8f3a20558085f2 -->
  
  Show Companion notices by default. First live blocks and host restrictions include the rule name and approval time. Workspace evaluation failures show a failure title without an approval time and open the enforcement status panel. Cite a unique native `tool_call:<id>` in diagnosis prompts, keep the host source on stall inbox admissions, keep Codex plugin bindings out of the trusted bundle, and refresh an existing OpenClaw plugin when the workspace schema upgrades.
  
  <!-- /coderabbit-ai-generated:v1 -->
- 5c0e654: Allow all three hosts to prepare source-linked rule review drafts through the ordinary authorized native replay path, without a pilot-only permit or fixed reviewed phrase. Preserve independently verified pilot reviews, exact source and approval checks, and shadow-before-enforcement.
- 56d9e0d: Keep Codex and WorkBuddy Stage-2 correction candidates pending during explicitly reported classifier service outages, matching OpenClaw batch confirmation. Retain existing semantic retry and expiry boundaries and resume the same candidate when service recovers.
- d74aed9: Preserve the configured profile adapter's confirmed pre-response network and endpoint availability reasons in the shared signal classifier. All three hosts can distinguish exhausted authorized routes from semantic classifier failure without guessing provider messages or changing fallback policy.
- Updated dependencies [ebec7a1]
- Updated dependencies [b84e238]
- Updated dependencies [828fa0b]
- Updated dependencies [01145e4]
- Updated dependencies [5d1218b]
- Updated dependencies [250b3eb]
- Updated dependencies [fa698d0]
- Updated dependencies [95556da]
- Updated dependencies [d0615be]
- Updated dependencies [496a60e]
- Updated dependencies [5c0e654]
- Updated dependencies [f1bcde7]
- Updated dependencies [71650ef]
- Updated dependencies [56d9e0d]
- Updated dependencies [d74aed9]
  - @principles/host-runtime@6.10.1
  - @principles/core@14.9.1

## 0.20.0

### Minor Changes

- 94cf544: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.

### Patch Changes

- 9cd86fe: Recognize the probed Codex CLI 0.180.0 transcript format without extending the supported version range.
- 1e3e9f4: 修复 Codex 首次停止前的会话补采、桌面消息识别和 WorkBuddy 用户证据过早过期，收紧纠正匹配与 Reviewer 输出校验并提供脱敏错误定位。
- Updated dependencies [441b369]
- Updated dependencies [21d5896]
- Updated dependencies [94cf544]
- Updated dependencies [29d2662]
- Updated dependencies [3832b66]
- Updated dependencies [1e3e9f4]
- Updated dependencies [3dc9c63]
- Updated dependencies [87518a1]
- Updated dependencies [3e9210a]
- Updated dependencies [029f64a]
- Updated dependencies [8babe4e]
- Updated dependencies [c4b9375]
  - @principles/core@14.9.0
  - @principles/host-runtime@6.10.0

## 0.19.2

### Patch Changes

- a2aa433: 改善宿主管道健康重试与状态诊断：读取失败后可再次展开重试，成功仍按需读取；区分状态库缺失、不可读和缺表，不再把已有数据库误报为未初始化。补同一原则停用后批准新版本的 SQLite 投递回归验证；修正 Codex 原生时间证据归属，避免旧观测误留在后续时间窗口。
- 2f2c8e9: Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.
  
  `pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
  
  Independent-review fixes on the same surfaces. `pd service status` no longer drops why a Worker cycle was degraded (the executed row keeps a bounded reason and next action), prints each target's listing sources and, for a target that cannot be served, its reason and recovery; a manifest that cannot be read is a degraded witness and is printed as NOT SAMPLED. Evidence waits are attributed to their host: `pd health codex` reports the host split of the waits and counts the waits that ran out in the last 7 days (evidence never arrived — not recorded as pain), `pd health workbuddy` reports only WorkBuddy's own waits and expiries. A WorkBuddy catch-up whose wait list cannot be read still walks its checkpointed rollouts and reports the failure; the Stop-hook wake-up prefix closes the session element so one session no longer wakes the waits of a session whose id merely starts with its own.
- Updated dependencies [60d659e]
- Updated dependencies [b598594]
- Updated dependencies [645a9ea]
- Updated dependencies [a2aa433]
- Updated dependencies [09d431e]
- Updated dependencies [fd9ef9e]
- Updated dependencies [d672aa9]
- Updated dependencies [09d431e]
- Updated dependencies [09d431e]
- Updated dependencies [e346a84]
- Updated dependencies [09d431e]
- Updated dependencies [2f2c8e9]
- Updated dependencies [09d431e]
  - @principles/core@14.8.0
  - @principles/install-layout@0.13.0
  - @principles/host-runtime@6.9.0

## 0.19.1

### Patch Changes

- 21b773a: Reconcile Codex command results using the native completion ID rather than unrelated model-call order. Preserve verified shell exit codes and omit unproven model-parent attribution, while leaving unverified outcomes unknown.
- bc8d52c: Keep registration guidance conditional on tool availability, bind retries to host attestations, retain original receipts and report incomplete evidence without claiming compliance. OpenClaw now registers a single native tool bound to the executing session instead of relying on MCP transport metadata.
- Updated dependencies [bc8d52c]
- Updated dependencies [446dcb2]
- Updated dependencies [d5fead9]
- Updated dependencies [c978695]
- Updated dependencies [15789f5]
- Updated dependencies [b01965e]
  - @principles/core@14.7.2
  - @principles/host-runtime@6.8.1

## 0.19.0

### Minor Changes

- 07416a9: Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.

### Patch Changes

- 4f558fd: Read saved diagnosis and reuse decisions without invoking the model again. A finished reuse no longer reports a missing new principle, and rereading does not consume a candidate. `pd pain retry`, the OpenClaw pain hook and the Codex worker recognise a candidate that waits on the Owner for any recorded reason (not only a reuse park) and show its own guidance instead of a bare degraded status.
- Updated dependencies [01b3be2]
- Updated dependencies [9a94204]
- Updated dependencies [4a70fe6]
- Updated dependencies [5285f04]
- Updated dependencies [3d38a45]
- Updated dependencies [a145833]
- Updated dependencies [48b4253]
- Updated dependencies [685a048]
- Updated dependencies [3e57433]
- Updated dependencies [1d71c6d]
- Updated dependencies [07326b7]
- Updated dependencies [ae9047c]
- Updated dependencies [07416a9]
- Updated dependencies [f817260]
- Updated dependencies [bbd2596]
- Updated dependencies [c010e0e]
- Updated dependencies [53c5ace]
- Updated dependencies [4f558fd]
- Updated dependencies [e843034]
- Updated dependencies [3466c3a]
- Updated dependencies [6a1fe3d]
- Updated dependencies [4a46995]
- Updated dependencies [dbb5245]
- Updated dependencies [76e55b2]
- Updated dependencies [07326b7]
- Updated dependencies [195eb63]
- Updated dependencies [31ff643]
  - @principles/core@14.7.0
  - @principles/host-runtime@6.8.0

## 0.18.2

### Patch Changes

- 09a2528: Apply Codex conversation rollbacks at the recorded transcript position so catching up or retrying a read preserves replacement turns.
- Updated dependencies [09a2528]
- Updated dependencies [41f8a92]
- Updated dependencies [6f7c878]
- Updated dependencies [da80fd8]
- Updated dependencies [b101210]
- Updated dependencies [b2005d1]
- Updated dependencies [e45acc7]
- Updated dependencies [270e4fc]
- Updated dependencies [8c76b4d]
  - @principles/host-runtime@6.7.1
  - @principles/core@14.6.1

## 0.18.1

### Patch Changes

- dd294f7: Bound Codex session-selection background scoring by the existing synchronous hook deadline, counting wrapper startup and preserving the Native response when a scoring wave cannot finish in time.
- Updated dependencies [dd294f7]
- Updated dependencies [d0087de]
- Updated dependencies [d0087de]
- Updated dependencies [ea26272]
- Updated dependencies [d0087de]
- Updated dependencies [afbc79b]
- Updated dependencies [2bb76b8]
  - @principles/host-runtime@6.7.0
  - @principles/core@14.6.0

## 0.18.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.

### Patch Changes

- 6285b07: Keep the Codex catch-up and worker entry points loadable with an older Host Runtime so the existing update-required message can run before ingesting any transcripts. Current runtimes keep reporting catch-up admission warnings.
- 7b6363e: Keep valid Codex transcript corrections eligible for review when a later record is malformed or the process exits, by recording the existing admission checkpoint with the observations.
- a6f08be: Enable host Adaptive Activation feature flags (`host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, `host.workbuddy.adaptive_activation`) by default and make Adaptive Activation work out of the box with zero-config credential auto-discovery, multi-provider catalog presets, inline API key setup, OpenClaw Console support, project-context toggle, and human-readable awakened principle summaries.
- f450050: Record a pathless Codex Stop event through the shared ingestion pipeline so the missing-transcript reason is logged durably, without creating a checkpoint or substituting another session.
- 590594c: Rotate a Codex catch-up checkpoint that cannot be read to the back of the retry queue without advancing its byte offset or ordinal, so a missing or truncated transcript no longer starves valid sessions behind it.
- 81208c3: Resume the durable candidate processing left by already-successful diagnoses on OpenClaw and WorkBuddy, using the same bounded continuation as Codex. No new diagnosis run is needed, and each candidate keeps its own saved retry deadline.
- Updated dependencies [62b4674]
- Updated dependencies [57e0295]
- Updated dependencies [7b6363e]
- Updated dependencies [a6f08be]
- Updated dependencies [7e95112]
- Updated dependencies [1938fe0]
- Updated dependencies [0348d80]
- Updated dependencies [cc8e0f5]
- Updated dependencies [4104f74]
- Updated dependencies [06f929e]
- Updated dependencies [0485ae0]
- Updated dependencies [bf25e7a]
- Updated dependencies [dba229b]
- Updated dependencies [2716eee]
- Updated dependencies [f347293]
- Updated dependencies [42c445f]
- Updated dependencies [fbae4d4]
- Updated dependencies [f80b2ef]
- Updated dependencies [2fea609]
- Updated dependencies [5e147de]
- Updated dependencies [81208c3]
- Updated dependencies [30f8c49]
- Updated dependencies [4ae009c]
  - @principles/core@14.4.0
  - @principles/host-runtime@6.5.0

## 0.17.15

### Patch Changes

- 197d380: Verify supported Codex desktop builds and bind shell outcomes by native tool identity.
- Updated dependencies [3093b4d]
- Updated dependencies [c4d290d]
- Updated dependencies [2222a49]
- Updated dependencies [2fb11b5]
- Updated dependencies [36c15a5]
- Updated dependencies [8c38d21]
  - @principles/core@14.3.0
  - @principles/host-runtime@6.4.2

## 0.17.14

### Patch Changes

- 7074ced: Guard PD-Lab generation requests at the CLI adapter boundary and refuse malformed revocation records.
  
  Bind authorized forward observations to clean Git revisions and native OpenClaw model evidence when available.
  
  Verify the Codex rollout version and expose a pre-gate observation boundary for authorized Lab snapshots.
- 8ab3080: Enable the shared Stage-2 context deferral in the Codex workspace worker only when Codex conversation ingestion is enabled, so a pending correction waits for transient transcript ordering instead of classifying without context; with ingestion off `source_order` can never arrive, so the worker keeps the previous no-context path (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up).
- Updated dependencies [9412fcd]
- Updated dependencies [51e91b7]
- Updated dependencies [7074ced]
- Updated dependencies [42f11c4]
- Updated dependencies [68e7b4e]
- Updated dependencies [fe9261f]
- Updated dependencies [b3f4580]
- Updated dependencies [0a1bf5f]
- Updated dependencies [8f29ca6]
- Updated dependencies [0dcd56c]
- Updated dependencies [acdf565]
- Updated dependencies [acdf565]
- Updated dependencies [b2b5fab]
- Updated dependencies [b2b5fab]
- Updated dependencies [698d15f]
- Updated dependencies [8ab3080]
  - @principles/core@14.2.0
  - @principles/host-runtime@6.4.1

## 0.17.13

### Patch Changes

- 713147a: Extract shared worker liveness and lifecycle helpers (`worker-liveness`) into `@principles/host-runtime` and migrate `principles-disciple` (OpenClaw worker), `@principles/codex-adapter`, and `@principles/workbuddy-adapter` to reuse the single authoritative implementation (W2-5).
- Updated dependencies [125cf4b]
- Updated dependencies [957b4e5]
- Updated dependencies [ac04466]
- Updated dependencies [e62275b]
- Updated dependencies [713147a]
  - @principles/host-runtime@6.4.0
  - @principles/core@14.1.1

## 0.17.12

### Patch Changes

- 67bdbed: Keep the reported behavior separate from the submission receipt across hosts. Preserve confirmed late receipt observations without reopening completed reports or using unverified evidence.
- 689ef88: Allow compatible registered Codex installations to resume an interrupted Pain submission using its original receipt, without recording it twice or reusing a revoked authorization. Leave unregistered installations on their existing delivery path.
- c267115: Clarify that a first transcript rejected as unsupported will not be retried in the background; a later authenticated Codex event is processed as a fresh event when its format is supported.
- Updated dependencies [11f122a]
- Updated dependencies [67bdbed]
- Updated dependencies [689ef88]
- Updated dependencies [f12e3ef]
- Updated dependencies [4d14cd3]
- Updated dependencies [6274301]
- Updated dependencies [aeb1ed8]
- Updated dependencies [70c0940]
- Updated dependencies [8d48082]
- Updated dependencies [95c7ebf]
- Updated dependencies [c625e7e]
- Updated dependencies [de3674f]
- Updated dependencies [ec12857]
- Updated dependencies [047b2ff]
- Updated dependencies [7cc0754]
- Updated dependencies [e69de05]
  - @principles/core@14.1.0
  - @principles/host-runtime@6.3.0
  - @principles/install-layout@0.12.2

## 0.17.11

### Patch Changes

- Updated dependencies [13502e0]
- Updated dependencies [209f40e]
- Updated dependencies [5914421]
- Updated dependencies [7fa9b0e]
  - @principles/core@14.0.0
  - @principles/host-runtime@6.2.1

## 0.17.10

### Patch Changes

- Updated dependencies [0353dcb]
- Updated dependencies [59a53c9]
  - @principles/core@13.0.0
  - @principles/host-runtime@6.0.0

## 0.17.9

### Patch Changes

- cf64c5c: RulePolicy audit fix (R3, audit P0 #6, Owner decision 2026-12-08): OpenClaw is treated as a NO-advisory-channel host.
  
  The OpenClaw `tool_result_persist` reminder delivery only rewrote the persisted session JSONL — the in-memory `state.context.messages` of the same turn never saw the staged reminder, while PD still counted `advisory_delivered` and escalated live `remind` rules to hard `block` (verified against the real OpenClaw host source: agent-loop pushes the unmodified toolResult into the model context; `session-tool-result-guard` only persists the rewritten message). Until OpenClaw provides a truly model-visible non-blocking channel, OpenClaw behaves like WorkBuddy: a live `remind` rule is judged `observe` with the structured `advisory_channel_unavailable` degradation (reason + nextAction), reminders are never counted toward escalation, and `block` enforcement is unaffected. Restore condition: an OpenClaw hook that reaches the model's in-turn context, verified against host source.
  
  The retired delivery path (`policy-advisory` channel, the `tool_result_persist` hook registration, its SDK types and the plugin-surface registry entry) is removed; `rulePolicyHostCapabilities('openclaw').hasAdvisoryChannel` is now `false` so generated rule cards, situation guidance and Console copy state the limitation. Test infrastructure gained a repo-wide `PD_EXPERIMENT_ROOT` injection (shared vitest setup) so no test run can write the real user `~/.pd` (audit finding: an unisolated gate run wrote a degraded-enforcement marker into the real install).
- Updated dependencies [f5005ad]
- Updated dependencies [b38b782]
- Updated dependencies [6a719c5]
- Updated dependencies [cf64c5c]
  - @principles/core@12.3.0
  - @principles/host-runtime@5.7.0

## 0.17.8

### Patch Changes

- f0a3baa: SPEC-PD-RULE-POLICY-001 tasks 23.2–23.4 (PRI-1338): situation self-assessment prompt injection in all three hosts and OpenClaw block-copy routing.
  
  - 23.3: while at least one RulePolicyV2 rule is live, every host injects the verbatim core-rendered P-1 guidance plus one card line per live rule; shadow-only or empty rule sets inject nothing. The text is rendered solely by core's `renderSituationGuidance` / `renderRulePolicyCard` through the new shared host-runtime assembly `buildSituationGuidanceInjection` — no host defines a word of its own.
  - 23.4: an OpenClaw block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered text verbatim as `blockReason`; non-policy blocks keep the existing copy. Codex and WorkBuddy verbatim passthrough of policy block text is locked with real-entry tests.
  - 23.2: Property 17 (rule card determinism and completeness) covered by a fast-check property test, mutation-verified.
- Updated dependencies [5654091]
- Updated dependencies [bddc08f]
- Updated dependencies [847b5c7]
- Updated dependencies [6d27a95]
- Updated dependencies [f0a3baa]
  - @principles/core@12.0.1
  - @principles/host-runtime@5.5.0

## 0.17.7

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.
- Updated dependencies [5b9f568]
- Updated dependencies [dd67588]
- Updated dependencies [4b71d93]
- Updated dependencies [360b662]
- Updated dependencies [12c0476]
- Updated dependencies [24eabf1]
  - @principles/core@12.0.0
  - @principles/host-runtime@5.4.0

## 0.17.6

### Patch Changes

- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 463b762: SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.
- Updated dependencies [f92d717]
- Updated dependencies [c84698e]
- Updated dependencies [9c727c7]
- Updated dependencies [d60bd6b]
- Updated dependencies [181442e]
- Updated dependencies [81a107d]
- Updated dependencies [463b762]
  - @principles/core@11.1.2
  - @principles/host-runtime@5.3.1

## 0.17.5

### Patch Changes

- cafca15: Add the SPEC-PD-RULE-POLICY-001 phase 3 gate enforcement. `@principles/core` gains the RulePolicyV2 artifact and validator, the rule expression language with three-valued evaluation, the fact catalog and command classifier, the policy evaluator (obligations, enforcement levels, escalation from reminder to block, waivers), the policy message renderers, and an append-only decision ledger (`policy_decisions`, `policy_session_counters`, label tables) in the `state.db` baseline, plus the `rule-policy-facts` and `rule-policy-gate` subpaths. `RuleHostInput` carries `action.targetPaths` and `action.commandClasses`. `@principles/host-runtime` evaluates an Owner-activated RulePolicyV2 inside the production RuleHost gate in-process (no RuleCode subprocess), reads the enforcement from the activation decision (`enforcement_json`), verifies the approved artifact digest, keeps shadow and challenger policies out of the live decision, and writes one ledger row per judgment; it adds the fact assembler, mode-state facts and advisory delivery. `@principles/pd-cli` enforces the Owner-decided waiver quota in `pd mode waive`. Codex delivers reminders as PreToolUse `additionalContext`, OpenClaw through `tool_result_persist`; WorkBuddy has no advisory channel yet and degrades a reminder to observe with a recorded reason. The `openclaw-plugin` `rulehost-evidence` satellite size budget is rebaselined. Existing workspaces whose `004` database predates these tables fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which recreates the current baseline and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- Updated dependencies [7ffd381]
- Updated dependencies [ba9ef1a]
- Updated dependencies [7ff2841]
- Updated dependencies [02baced]
- Updated dependencies [03c0c59]
- Updated dependencies [9ea1cb1]
- Updated dependencies [617e12f]
- Updated dependencies [191e788]
- Updated dependencies [aa5b53f]
- Updated dependencies [eabffb3]
- Updated dependencies [cafca15]
- Updated dependencies [ef18c06]
- Updated dependencies [7ebeff1]
- Updated dependencies [dc21e86]
  - @principles/core@11.1.0
  - @principles/host-runtime@5.3.0
  - @principles/install-layout@0.12.1

## 0.17.4

### Patch Changes

- Updated dependencies [9ec6c8a]
- Updated dependencies [ca7f260]
  - @principles/host-runtime@5.2.0
  - @principles/core@11.0.0

## 0.17.3

### Patch Changes

- ae8729b: Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.
  
  Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.
  
  Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.
- Updated dependencies [ae8729b]
- Updated dependencies [ed9a1d6]
  - @principles/core@10.0.1
  - @principles/host-runtime@5.1.0

## 0.17.2

### Patch Changes

- 95edc68: Preserve the evaluated Pain Inbox provenance when creating diagnosis tasks. The worker can process approved stall and idle-audit signals without weakening consent or the automatic submission gate.
  
  Background workers recover matching queued Inbox tasks from the old writer using a fenced update. Repaired tasks retain their original IDs, evidence, and authorization requirements.
- Updated dependencies [7652549]
- Updated dependencies [48d9593]
- Updated dependencies [a9e77ec]
- Updated dependencies [a8d4d29]
- Updated dependencies [95edc68]
  - @principles/core@10.0.0
  - @principles/host-runtime@5.0.0

## 0.17.1

### Patch Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.
- Updated dependencies [6fa3e0f]
  - @principles/core@9.1.0
  - @principles/host-runtime@4.12.0

## 0.17.0

### Minor Changes

- bf11432: feat(pain-detection): implement R5 idle-turn lightweight audit (W6 OpenClaw agent_end hook, Stop turn-end tracking, real injection event + immutable artifact version + lifecycle overwrite INCONCLUSIVE degradation, and BEGIN IMMEDIATE daily budgets)

### Patch Changes

- Updated dependencies [d0d5fc2]
- Updated dependencies [0e015f6]
- Updated dependencies [94b14d8]
- Updated dependencies [ee7602f]
- Updated dependencies [7e61ea5]
- Updated dependencies [bf11432]
  - @principles/core@9.0.0
  - @principles/host-runtime@4.11.0

## 0.16.2

### Patch Changes

- 0cb8775: Wire the existing forward environment snapshot capture through the real OpenClaw, Codex, and WorkBuddy tool-call lifecycles, including host-supplied turn/call identity where available.
- Updated dependencies [7f84ede]
- Updated dependencies [0cb8775]
- Updated dependencies [7d0ff42]
- Updated dependencies [196396c]
  - @principles/core@8.7.0
  - @principles/host-runtime@4.10.0

## 0.16.1

### Patch Changes

- 49ca316: Propagate the Clean-Slate Phase 3A retirement semantics through host installers, runtime workers, health commands, and successor enqueueing.
- 1830115: Close the Codex worker's remaining implicit state.db bootstrap path so missing runtime databases fail closed with explicit initialization guidance.
- Updated dependencies [49ca316]
- Updated dependencies [49ca316]
- Updated dependencies [49ca316]
- Updated dependencies [dd3e3cd]
  - @principles/core@8.6.0
  - @principles/host-runtime@4.9.4

## 0.16.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- Updated dependencies [2a5d707]
- Updated dependencies [e3ddf90]
- Updated dependencies [012adba]
- Updated dependencies [a7a3479]
  - @principles/core@8.4.0
  - @principles/install-layout@0.12.0
  - @principles/host-runtime@4.8.0

## 0.15.1

### Patch Changes

- b7134ff: The Intent chain can no longer degrade to `not_configured` without leaving a
  reason. Stage A already emitted `intent_doc_template_only`, but the event rode
  the process-wide `storeEmitter` (no production subscriber) and was absent from
  the workspace critical-event allowlist, so an emitted degradation and a silent
  one were indistinguishable afterwards — the shape that hid a whole broken chain
  during the 2026-11-22 intent ON/OFF pilot.
  
  The degradation record now carries a structured reason and an actionable
  nextAction: `no_parsed_section` (canonical headings were never recognised — the
  PRI-1284 class, where the Owner did write content) versus `placeholder_only`
  (sections parsed but still carry template/TODO text). Telling an Owner who
  already wrote five sections to "fill in a section" is no longer the only
  available message.
  
  The same event types are now allowlisted into
  `<workspace>/.pd/telemetry/critical-events.jsonl`, and the L3 automatic
  diagnosis path binds the workspace-scoped sink instead of the bare singleton, so
  the record survives the process on the path automatic Pain actually takes.
  Normal (authored) INTENT.md behaviour is unchanged and produces no record.
  
  
  Review follow-ups in the same bounded contract: mixed localized/canonical
  headings now tell the Owner that only recognised sections are template-only and
  point them at the supported headings; a fresh-read truncation that hides an
  authored answer behind earlier TODO material is reported as a truncation
  recovery problem rather than as a document with no answer; missing-file recovery
  guidance now includes the CLI's required `--confirm` write acknowledgement; and
  the Codex/WorkBuddy worker Stage A entry points bind the same durable critical
  telemetry sink as the L3 automatic path.
  
  The recovery text keeps the workspace path separate from the copyable POSIX
  command instead of emitting a shell-quoted path that can be expanded
  incorrectly, and truncation analysis remains internal: degradation telemetry
  never carries the untruncated INTENT.md section bodies it inspects.
- ce6049a: Pipeline Spine Phase 2A (PRI-1292): ONE assembly point for the workspace pipeline host collaborators and ONE cache-free diagnostician runner assembly. `resolveWorkspacePipelineHostDeps` (@principles/host-runtime, new export) returns the five required collaborators (intentDocReader / trajectoryTurnReader / sourceMaterialAuthorization / telemetrySink / isAutoPainSubmissionAuthorized) with the default trajectory reader bound to the SAME consent-ledger authorization instance the gate consumers receive — removing the double-authorization-instance defect where diagnostician-auto-run, both codex worker sites and the workbuddy worker built two independent consent ports per call. All eight production assembly points migrate: pd pain record, the OpenClaw hook and /pd pain command (via the new shared plugin factory `createPluginPainToPrincipleService`, which passes the Gateway's in-process trajectory as an authorization-wrapped reader override — explicit OpenClaw `allowConversationAccess=false` revokes even previously collected rows immediately — and the entry's effectiveConfig as the intent flag authority per SPEC §13.1), diagnostician-auto-run, both codex worker sites, the workbuddy worker, and `pd diagnose run` + `pd pain retry`. `createDiagnosticianRunnerBundle` (@principles/core/runtime, new export, admitted) extracts in place the Diag*Runner + SplitDiagnosticianRunner assembly from the cached-bridge factory so the factory, diagnose and pain-retry share one construction sequence; it never touches bridgeCache, derives the same timing contract both CLIs relied on (stage = input, parent = 3×, lease 120s / heartbeat 40s), and with an externally provided stateManager reuses its connection and never closes it — dispose() is idempotent and closes only a factory-created manager. The bundle also refuses a stateManager whose canonical workspace differs from the bundle workspace, preventing cross-workspace task/consent/Intent/telemetry mixing. CLI contracts unchanged: --no-intake, --runtime test-double, ERR-067 retry loop, dead-letter replay and task-rerun semantics, JSON output shapes and exit codes are pinned by the existing suites plus new ownership/isolation tests.
  
  Round-2 hardening: the OpenClaw read gate now resolves the host-effective config through the shared install-layout authority (`OPENCLAW_CONFIG_PATH` > `OPENCLAW_STATE_DIR` > default home) and fails closed when that config is missing, unreadable, malformed, or indeterminate. Normal executable runner construction now requires Intent, trajectory, and source-material authorization collaborators at the type level; constructBridge owns its StateManager until bridge construction succeeds and closes it exactly once on adapter/bundle/bridge construction failure. `pd diagnose run` uses the single host-deps telemetry sink rather than constructing a second workspace sink.
  
  
  Round-3 hardening: OpenClaw effective-config compatibility now mirrors 2026.11.5 host behavior: JSON5 fallback parsing, bounded read-only `$include` resolution (nested/multiple includes, host merge order, cycle/escape/missing-file fail-closed), and complete path resolution for OPENCLAW_HOME, valid non-default OPENCLAW_PROFILE, OPENCLAW_CONFIG_PATH, OPENCLAW_STATE_DIR, `~` expansion and host relative-path semantics. Explicit Owner `allowConversationAccess=false` remains authoritative through includes; startup repair never flattens include-backed ownership or writes when the effective config is indeterminate. No new cross-package public API is added. Follow-up hardening preserves the original config file mode across atomic repair, mirrors OpenClaw’s independent lexical/real include-root checks for allowed cross-root symlinks, limits include-managed write refusal to the actual permission parent chain, and keeps json5 as a runtime dependency in the root lockfile, and refuses startup auto-repair through a symlinked main config rather than replacing the link with a detached copy. Include file reads now enforce resolved-path length, descriptor-based regular-file/no-hardlink/2MiB validation, open-time root revalidation, and bounded reads; JSON5-only main configs are not auto-rewritten because rewriting would discard Owner comments, while strict-JSON repair creates its temporary file with the original mode from the first open. Health guidance no longer suggests deleting an explicit deny as a universal recovery path and directs Owners to edit the original config file directly so JSON5 comments are preserved; the CLI rewrite path is explicitly described as comment-losing.
- 528d7a5: PRI-1296 — target-turn evidence admission during receipt recovery
  
  Receipt recovery no longer treats a legacy boolean target-text probe or malformed persisted evidence as proof of evidence completeness. Core validates persisted entries and replaces invalid legacy evidence only from a validated exact-target read, rechecks source-material authorization immediately before the write, and persists identity, evidence, evidenceClass, and recovery disposition through the existing single CAS contract. OpenClaw receipt recovery joins before_prompt_build and after_tool_call only through the same host runId and the exact persisted user-turn identity; if that bounded correlation or original-message verification is unavailable, target-dependent tasks remain unbound in waiting_for_receipt rather than becoming session-only READY. The candidate picker and manual diagnosis entry point both block that state until a target-bearing retry recovers the original task. WorkBuddy and OpenClaw worker cycles reconcile waiting target-evidence tasks before diagnostician candidate selection/execution, using the same host readers and consent-ledger authorization ports as their receipt fallbacks.
- Updated dependencies [e4f4337]
- Updated dependencies [b7134ff]
- Updated dependencies [ce6049a]
- Updated dependencies [528d7a5]
  - @principles/core@8.3.0
  - @principles/host-runtime@4.7.1
  - @principles/install-layout@0.11.1

## 0.15.0

### Minor Changes

- d738de4: PRI-1273 (A2): automatic evidence backfill when a known target turn's body arrives late
  
  - The Codex worker's waiting-task reconcile now BACKFILLS the arrived target-turn evidence in the SAME expected-value CAS that flips `waiting_for_target_evidence` → `ready_for_diagnosis`: the original task's top-level `evidence` array and its versioned `painIngress.evidenceClass` (`available`/`entryCount`) are persisted together with the disposition, so the real array and count stay consistent for the read-back validator — exactly like a submission whose target text existed up front (SPEC-PD-FEEDBACK-RESILIENCE-001 TD §3 step 6). An already non-empty evidence array is preserved untouched (only the disposition flips). The flip's CAS preconditions now also carry lease generation + attempt count (P1-4 parity with the receipt recovery).
  - A source-material consent denial is no longer mixed into the waiting set: when the consent-ledger decision denies the read (missing / revoked / not granted / unreadable), the reconcile reclassifies the task to `blocked_by_source_material_consent` with the reason code `target_turn_source_material_<reason>` — no evidence is persisted from a denied source, the diagnosis gates keep refusing it, and only a newly authorized target turn may unblock it.
  - New shared `TargetTurnEvidenceRead` vocabulary (Core export): the structured exact-turn read (`available` entries / `not_found` / `blocked_by_consent` / `read_failed`) that the submit path's opportunistic enrichment and the worker reconcile's backfill now share — one authority for the entries shape both paths persist. `pd-mcp-server` imports the shared type (its local duplicate removed).
  - New `listGovernanceConversationTextsForHostTurn` (host-runtime, devin BUG_0002): the ONE SQL selection rule for an exact target turn's readable text — host/session/turn + conversational kind + retained readable text filtered inside the query, keeping the turn's LAST N rows (reversed to capture order) so a final answer sitting behind dozens of tool/reasoning observations still surfaces. The worker backfill reader, the diagnosis-time exact-turn reader and the submit path's enrichment all consume it; the old generic early-window (`ORDER BY id LIMIT`) reads are gone from all three.
  - New `readCodexTargetTurnEvidence` (codex-adapter): the consent-gated EXACT (rollout identity, host turn id) governance-store read behind the reconcile — the source-material ledger is consulted BEFORE any store query (PRI-1283 R2 parity with the submit path), rows keep the same retention/excerpt contract as submit-time enrichment (user/assistant turns, `operational`/`promoted` retention, `governance_observation:<logicalKey>` sourceRef, bounded note, last 12), and another session's rows, another host's same-key rows and retention-expired rows never qualify. `codexTargetTurnTextAvailable` becomes its `available` projection.
  - Read failures surface as bounded per-task errors (`target_evidence_read_failed`) instead of a silent false; malformed entries from the reader are rejected element-wise (rc-4), never partially persisted.
  - E2E acceptance (real hook ingestion → real dist MCP server submit over stdio → transcript growth → real worker cycle with catch-up → backfill → real split-pipeline diagnosis with the deterministic LLM boundary → candidate admission): same painId/taskId, evidence exactly the target turn's rows, evidenceClass consistent, the model call contains the target turn and never turns 11/12, repeated cycles are no-ops, and consent revocation between submit and arrival blocks instead of diagnosing. An oversized record and an incomplete JSONL tail around the arrival converge without corrupting or duplicating the backfill.

### Patch Changes

- b99dc3d: Pipeline Spine Phase 1 (PRI-1291): fix the three verified pipeline breaks. D1 — `PainToPrincipleServiceOptions` is now a discriminated union on `asyncMode` (sync mode requires `sourceMaterialAuthorization` + `trajectoryTurnReader`), the sync bridge call forwards the authorization, and the three sync entry points (pd pain record --wait, OpenClaw hook, OpenClaw /pd-pain command) wire the workspace consent-ledger authorization and trajectory reader. D2 — `deviationAnchorToPainAnchor` single-tracks the anchor: the ingress/bridge write side derives the canonical `anchor`, the assembler recovers historical `deviationAnchor` rows and surfaces malformed ones in ambiguityNotes. D4 — `pd candidate internalize` gains the authority gate (dedup-first ordering, raw-kind validation, admission-document fail-closed, seed suppression, rule seeding window preserved) and both automatic seed entries (`diagnose`, PainSignalBridge) refuse invalid RAW kinds with zero seeding; `validateRecommendationKind` is exported from the runtime barrel with admission records.
  
  Owner recovery and bridge lifecycle: preserve persisted Owner parks during failed automatic retries, and give each production bridge acquisition an explicit release scope. Workspace retirement drains active borrowers and pending constructors before closing SQLite resources.
- Updated dependencies [d738de4]
- Updated dependencies [2b8ac42]
- Updated dependencies [49a7713]
- Updated dependencies [b99dc3d]
- Updated dependencies [db6fb22]
- Updated dependencies [c895c64]
  - @principles/core@8.2.0
  - @principles/host-runtime@4.7.0
  - @principles/install-layout@0.11.0

## 0.14.0

### Minor Changes

- d2799f4: PRI-1274 (B1): host identity prebind and structured-receipt fallback for `pd_submit_pain`
  
  - New unified `HostSubmissionContext` (Core): normalizes host-injected MCP `tools/call` `_meta` (Codex native `threadId`/`sessionId` + optional `x-codex-turn-metadata.turn_id`; namespaced `pd.host-context.v1` for other hosts) with sentinel/shape validation and a fail-closed conflict rule against model-supplied `hostSession` claims. Review round 2: a present-but-invalid `threadId` (sentinel/oversized) is its own `invalid` verdict — never a silent fallback to `sessionId` — and a claim with ANY foreign identifier conflicts even when a second identifier agrees.
  - `pd_submit_pain` main path: a trusted `_meta` context pre-binds the submission session at the ORIGINAL Pain/Task write. Session binding no longer requires the target turn text (`codex_target_evidence_unavailable` coupling removed); a missing `submissionTurnId` never negates the session. Target-evidence reads use the assembly's own validated host kind (never a fixed `codex`) and an unreadable optional store degrades to no enrichment instead of aborting the submission.
  - New quiet flag `host_identity_minimal_metadata` (default off): the one-time Workspace-level minimal identity-metadata authorization, separate from `codex_conversation_ingestion` and `automatic_pain_submission`. Flag off keeps submissions legally unbound with `blocked_by_consent` and persists ZERO identity metadata from the fallback (no `receiptRef`/`toolCallId`).
  - Codex PostToolUse fallback (B1): the gate now parses the REAL namespaced Codex tool name (`mcp__pd_recall__pd_submit_pain`; server `pd-recall` and its identifier-sanitized spelling — verified against the installed codex-cli 0.171.0 binary and the Gate 2 runtime capture) — bare names and same-named tools on other MCP servers never enter. The envelope decode rejects multi-block content as ambiguous, normalizes workspace spellings before validation, and applies the unified format/sentinel check to event identity fields. Recovery restores the SAME original task via the existing expected-value CAS — now with full status/lease preconditions closing the read→write race against a concurrent worker (P1-4), plus original-task hostKind/workspace verification (P1-2). The receipt's `sessionAssociation` is the security boundary: ONLY `codex_host_metadata_missing` is recoverable; `host_context_conflict`, `host_context_invalid:*`, `blocked_by_consent` and `codex_target_turn_invalid` refusals can never be overturned by the fallback. `submit_unconfirmed` requires an exact-ID read-back; same-call replay is idempotent; different `toolCallId` is ambiguous; terminal/leased/foreign/conflicting tasks are never mutated; no transcript reads, no free-text recovery. No automatic retry of receipt recovery exists (P1-5 option B): the hook's stderr states per-outcome truth instead of a false next-cycle promise.
  - Target turns now participate in diagnosis admission (P1-3): `submissionTurnId` and `targetTurnId` are distinct fields end-to-end. A session-bound submission that names a target turn whose text is not yet collectable is created `waiting_for_target_evidence` (same versioned `recovery` block, no new TaskStatus) unless it carries an explicit Owner statement; the candidate picker excludes waiting tasks inside the store query (SQL WHERE before ORDER BY/LIMIT, memory-store parity); a bounded worker-cycle reconcile flips them once the exact (host, session, turn) text exists; the context assembler reads EXACTLY the named turn — the session's other turns never substitute it — and never infers a target when none was named.
  - `painIngress.verifiedHostSession` now validates `submissionTurnId` and `targetTurnId` independently (historical both-or-neither rows parse unchanged).
- 9eaa8a3: PD Service Host Phase 2 (PRI-1280, SPEC-PD-SERVICE-HOST-001 §11 Phase 2 +
  Gate 0 准入边界 / ADR-0020 §11.6): `pd service run-once --shadow --workspace
  <dir> [--host codex|workbuddy] [--timeout-ms <n>] [--json]` — an explicit,
  manual, bounded REAL Worker Cycle per explicitly-selected legacy-owned
  workspace, default-off and never scheduled. The unified Worker Adapter
  contract (TD §2.3: `pd.worker-adapter.v1` — hostKind / adapterVersion /
  supports(binding evidence only: validated claim or host-tool declaration,
  never feature flags / cwd / env) / executeOnce / cycleOutcome / reason /
  nextAction / lastProgressAt / health) wraps the EXISTING
  `pd codex|workbuddy worker --once --json --workspace` entries of the
  active-release install as bounded subprocesses (SIGTERM→grace→SIGKILL
  ladder, per-workspace isolation, AbortSignal cancellation; task recovery
  stays with the existing Lease TTL / Recovery Sweep). Worker child env is
  BUILT from an allowlist (TD §5.2): identity/host-root pointers
  (PD_EXPERIMENT_ROOT, PD_WORKSPACE_DIR, OPENCLAW_*, PD_COMPANION_WORKER_IPC,
  HOME/USERPROFILE, CODEX_HOME/WORKBUDDY_CONFIG_DIR) are dropped or pinned
  from the trusted install identity, `PD_INVOCATION_SOURCE=service_host` is
  set, credentials ride the existing getEnvVar chain via a name-pattern
  allowlist (values never logged). `lastProgressAt` reflects real persisted
  progress only (task status transitions diffed read-only pre/post cycle;
  empty cycles keep the previous value — never a completion timestamp);
  unreadable evidence degrades (rc-9). Status stays
  `pd.service-run-status.v1`, extended additively with a `shadow` section
  (per-workspace admission + execution records; `dryRun:false`). Shadow
  refuses non-legacy `backgroundExecutions` owners, never modifies the owner
  marker, registers no OS scheduler, and keeps Companion supervision /
  OpenClaw AutoConsumer untouched. Phase 1 `--dry-run` is unchanged; the two
  modes are mutually exclusive (default-off refused without either).
  
  codex-adapter (minor): `lastCycleDriver` gains the `service_host` identity
  (three-way companion/service_host/manual, TD §5.2) so `pd codex worker
  --status` stall attribution names the shadow driver instead of misreporting
  `manual`.
  
  workbuddy-adapter (minor): NEW cycle-level liveness record
  (`.state/workbuddy-worker-liveness.json`, same shape and atomic-write
  discipline as Codex): cycle start/stage deadlines/completion/duration/mode/
  degradation reason plus the same three-way `lastCycleDriver` — FR-10 health
  was previously undecidable for WorkBuddy. Known parity gap recorded (NOT
  fixed here): the local pending-first candidate pick can starve retry_wait
  under sustained pressure; Codex/WorkBuddy parity stays partial until the
  core fair-share selector is adopted (follow-up on PRI-1280).
  
  Package extraction decision (task §11): the Service Host stays INSIDE
  pd-cli (`src/services/service-host/`) — extraction into a separate
  workspace package would re-enter the ERR-196 release-asset risk class
  (bundle staging, staged manifest rewrite, REQUIRED_COMPONENTS, packaged
  smoke, release-locks regeneration) that cannot be fully exercised outside
  the release pipeline, and Phase 2 adds no consumer that needs the split.
  
  Review round (2026-11-21, 13 findings, all verified real and fixed):
  shadow host roots resolve from the trusted home ONLY
  (`canonicalHostRootsOnly` — forged OPENCLAW_*/CODEX_HOME/
  WORKBUDDY_CONFIG_DIR overrides can no longer steer discovery nor the
  child env pins; ignored inputs recorded rc-9); host-tool declarations
  are VALIDATED via the existing `loadHostToolDeclarations` authority
  before they count as binding evidence; worker stderr/reason strings are
  sanitized (path redaction → `<path>`, control chars stripped) before
  persistence; credential NAMES from the workspace's effective `apiKeyEnv`
  join the child env allowlist so custom-named env credentials keep
  working; Codex catch-up progress counts only ACTUAL persisted rows
  (`inserted>0`, not re-checked sessions) and downstream evidence requires
  `runStatus==='succeeded'`; a cross-run progress projection
  (`service/shadow-progress.json`) keeps `lastProgressAt` across A→B→A and
  dry-run interleaving; degraded cycles with confirmed task-state changes
  now record the evidenced progress timestamp; `--timeout-ms` is validated
  as a full integer BEFORE any real cycle (no more `5m`→1s clamps or
  `five`→silent default); both workers settle the liveness record on early
  returns (no stale mid-stage `runningStage` after a pause/degradation);
  the coordinator passes its invocation id to the Worker
  (`PD_INVOCATION_ID`, TD §5.2) and both workers record it in liveness for
  correlation; the concurrency acceptance proves executability first and
  asserts at-most-once claims exactly.

### Patch Changes

- 652409b: PRI-1283 R2/R3 (SPEC-PD-FEEDBACK-RESILIENCE-001 TECH §2.2): sourceRef
  revocation safety gate and persisted excerpt cleanup.
  
  R2 — unified latest-consent read gate over the conversation-ingestion consent
  ledger v3 (the single authority): a new `SourceMaterialAuthorizationPort`
  (core) with the ledger-backed implementation
  `createConsentLedgerSourceMaterialAuthorization` (host-runtime), consulted
  PER CALL (no cache) at every consumption entry point — diagnosis context
  assembly (evidence entries, correction evidence, promoted evidence window,
  governance turn reader, payload sourceRefs), all three split-pipeline model
  invocation boundaries (`source_authorization_revoked` blocks the run), the
  shared admission re-verification (`evaluateAndPersistAdmissionForWrite` /
  internalization orchestrator / consumer cycle), `pd pain recall`, the Console
  evidence-chain read model, and the MCP submit assembly (target-turn evidence
  and session-verification probes refuse on blocked consent). Unwired ports
  fail CLOSED for governance-sourced material; `owner_reported:` / `candidate:`
  / openclaw inline evidence is not consent-governed and unaffected.
  `ensureGovernanceContinuation` / `reconcileGovernanceContinuation` now AND the
  caller flag with a live ledger read instead of trusting the flag alone.
  
  R3 — `runSourceRevocationSweep` (host-runtime): idempotent, visible,
  retryable purge of persisted excerpts for every host whose recorded consent
  decision is not granted — governance_observations text/tool facts NULLed and
  retention-class expired (the store's no-regain guard makes re-granting NOT
  resurrect old excerpts), admission marker payloads redacted (including the
  independent `reason` column and pending-review termination), pain_events
  text/reason NULLed for automatic pains (the Pain row and its identity
  survive), task diagnostic_json evidence entries removed with a truthful
  `painIngress.evidenceClass` (`source_revoked` added to the v1 reason enum)
  and a non-sensitive `sourceRevocation` audit block, pain_diagnoses,
  diagnostician artifacts, runs.output_payload and pi_artifacts evidence
  filtered via row CAS. Wired into `pd codex setup --decline` / `pd workbuddy
  setup --decline` (immediate sweep) and exposed as `pd consent sweep-revoked
  [--apply] [--json]` (default dry run — truly read-only connections, no schema
  init, no WAL/journal writes); audit trail at
  `.state/source-revocation-sweep.jsonl` carries metadata only. Ledger-missing
  workspaces are not swept (not a revocation) while R2 gates keep blocking; an
  unreadable ledger fails the sweep loudly.
  
  Review round 2 hardening (directives A–F): pending Stage-2 reviews of a
  revoked host are terminated `abandoned('source_revoked')` by both the sweep
  and the claim path (claim-time consent re-validation; pre-classifier claim
  verification blocks new model requests after a revocation; in-flight results
  are fenced by the decision+claimToken CAS); explicit Owner statements
  (`PD记录痛苦：` / `pd pain explicit` / WorkBuddy explicit intake) are
  classified by their own provenance and survive the revocation on every read
  path (sweep / recall / context assembler / console) and in the intake
  re-verification (a historical `admitted` verdict is re-verified against the
  latest source authorization before internalization may reuse it); dry runs
  are read-only per table with counted-from-write purges and reported audit
  failures; the core barrel surface carries only cross-package production
  consumers (9 admitted symbols).
  
  Review round 3 (owner_manual classification ruling): an explicit Owner
  statement is owner_manual only when its text is credibly Owner-authored —
  a direct Owner channel (`codex_explicit_prefix` / `workbuddy_explicit_prefix`
  / `cli_owner_statement` / `openclaw_manual_pain`), or an agent-assisted
  `codex_explicit_agent` submission carrying a bound Owner confirmation record
  (`ownerConfirmation.kind = owner_verbatim_turn_match` written by the
  registration path after verifying the statement VERBATIM against the current
  turn's host transcript, fingerprint-bound to the persisted text). A
  self-declared `owner_statement` classification or a forged/mismatched
  confirmation never exempts: unverified agent submissions persist as
  Agent-derived and are governed by the consent ledger on every entry point
  (sweep / recall / context assembler / console / admission), consistent under
  one shared `isOwnerManualCorrectionEvidence` judgment.
  
  Round 4 hardening (review threads #14/#19/#20/#21): the console evidence-chain redaction now judges STRUCTURED correction evidence via `isOwnerManualCorrectionEvidence` instead of the spoofable summary reason marker; verbatim confirmation additionally requires an authorized source-material ledger for that host; the admission validator accepts legacy unconfirmed `codex_explicit_agent` payloads (empty evidence array tolerated) as Agent-derived so task reconciliation cannot starve on them; and the sweep task probe also matches rows carrying `correctionEvidence` so statement-only governed tasks are evaluated, with the evidenceClass rewrite made rerun-idempotent.
  Diagnostician PHASE 1.5 now labels an unverified `codex_explicit_agent` correction as agent-relayed/unverified instead of claiming verbatim Owner words (review thread on the prompt builder).
- Updated dependencies [00ec958]
- Updated dependencies [d2799f4]
- Updated dependencies [652409b]
- Updated dependencies [3a3b142]
  - @principles/core@8.1.0
  - @principles/host-runtime@4.6.0
  - @principles/install-layout@0.10.0

## 0.13.1

### Patch Changes

- 2e91fdf: P0: enforce `automatic_pain_submission` authorization BEFORE the Pain
  submission chain — `PainSignalBridge.onPainDetected` refuses
  `automatic_hook` right after provenance resolution (ahead of
  capabilityDisabled ensure and every existing-task path), and
  `PainToPrincipleService.recordPain` / `admitGovernanceSignals` apply the
  same lazy probe so unauthorized signals never create, reset, re-execute
  or mutate a diagnosis task (observation-only stays the only record).
  The `authorizedEvidence` evidence-emptiness mechanism is removed.
  
  P1: fix the Companion restart-timer race — entering
  `handover_preparing`/`rollback_pending`/`service_host_owned` now retires
  entries without a live child (stopped + drain/restart handles cleared),
  and `spawnFor` re-verifies stopped state, the ownershipBlocked set, and
  registry entry identity at the final launch point so a stale crash
  restart can never resurrect a legacy worker mid-transition.
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [5e30d93]
  - @principles/core@8.0.1
  - @principles/host-runtime@4.5.1
  - @principles/install-layout@0.9.1

## 0.13.0

### Minor Changes

- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。

### Patch Changes

- 85ec815: 宿主反馈证据链四项修复：`pd_submit_pain` 接受宿主会话声明并按本工作区授权轨迹校验（PRI-1260，verified 才写 sessionIdHint 与回执关联，未验明保留 unbound 合同并回报具体原因）；Codex live/catch-up 采集复用正式 v3 授权判定，缺失/撤回/失败记录在读转录前拒绝（PRI-1262）；超限完整 JSONL 记录由 pipeline 扫描跳过并留可追踪处置，检查点前进、与未完成尾部区分（PRI-1261，Codex+WorkBuddy 生产边界）；授权轨迹读取器接入 pd diagnose/pain retry 与 Codex/WorkBuddy worker/auto-run（PRI-1265，会话两种拼写匹配、过期档不可见）。
  
  评审轮整改（2026-11-18）：live 采集路径同样先过正式授权判定（撤回/缺失不再落 prompt）；超限跳过路径对 `compacted` 控制记录有界提取并应用 compaction（无法安全解析则不越过该记录）；轨迹读取只服务 `retention_class IN (operational, promoted)`、返回最新 N 条、精确 rollout_identity 优先（子代理原文不再混入父会话）、可选 host 隔离；会话校验排除 sentinel 值；过期行重放不再复活正文。
- 8afad8f: 宿主运行与诊断记录三项：父诊断运行记录实际执行 runtime 而非硬编码 openclaw（PRI-1266，历史行读取不变）；worker liveness 记录 lastCycleDriver，`pd codex worker --status` 区分 companion/manual 停滞原因并给出下一步，Companion 停滞转 Owner 通知+托盘，采集降级不阻塞领取钉为回归（PRI-1264）；`pd mcp probe` 对不可验证的同名注册不再拒绝握手（与 PR#2697 安装器姿态对齐，proven foreign 仍拒，PRI-1249 验收补口）。
  
  评审轮整改（2026-11-18）：不可验证注册降级为独立 warning、不再以 first-error 遮蔽后续层（版本不匹配等仍拒绝 probe 放行）；配置性暂停（host.codex 关闭）写入新鲜 paused 心跳，Companion 与 `pd codex worker --status` 不再将有意暂停误报为停滞；托盘新增"worker 周期停滞"持久分区（不复用重启耗尽文案，与 registry 降级去重）。
- 5f2378d: Principle Context Batch 1（PRI-1269，Owner 2026-11-17 授权）：CURRENT_FOCUS 由 Agent 工作记忆文件转型为 Owner 手动维护的 Principle Context 来源文件（只读）。退役 prompt 路径的自动恢复/自动压缩/历史版本注入/工作记忆注入与 compaction 工作记忆写入；`/pd-focus compress` 退役，`status` 改为文件事实（存在性/大小/行数/更新时间），`rollback` 改为原始字节恢复（先备份当前原始字节，不改写换行/BOM、不追加版本或状态文本）；`/pd-init` 改为访谈并输出三节草案（不写文件）；普通 OpenClaw Prompt 启动不再创建 CURRENT_FOCUS.md（模板移除）；`projectFocus` 旧配置保留加载兼容但不再产生任何读取或注入行为（标记 deprecated）。
  
  **Breaking（@principles/core）**：`@principles/core` 根导出与 `@principles/core/prompt-builder` 子路径移除已退役的工作记忆/压缩符号（`compressFocusContent`、`parseWorkingMemorySection`、`workingMemoryToInjection`、`mergeWorkingMemory`、`extractSummary`、`extractMilestones`、`validateCurrentFocus`、`cleanupStaleInfoPure`、`DEFAULT_FOCUS_COMPRESSION_OPTIONS`、`extractDescription`、`extractProblems`、`extractNextActions`、`deduplicateArtifacts` 及类型 `FileArtifact` / `WorkingMemorySnapshot` / `FocusCompressionOptions` / `FocusCompressionResult`）；仅保留 `extractVersion` / `extractDate` 两个展示辅助函数。这些符号随其唯一生产消费者（openclaw-plugin focus 链路）一并退役，无内部调用者残留。
- Updated dependencies [bf0aa6c]
- Updated dependencies [9b63a24]
- Updated dependencies [09cba00]
- Updated dependencies [85ec815]
- Updated dependencies [8afad8f]
- Updated dependencies [5f2378d]
- Updated dependencies [9b63a24]
- Updated dependencies [0d9a7e1]
  - @principles/core@8.0.0
  - @principles/install-layout@0.9.0
  - @principles/host-runtime@4.5.0

## 0.12.1

### Patch Changes

- 8389a54: Intent 生产入口 Reader 接入 + Intent Console 产品体验（SPEC-PD-INTENT-UNIFICATION-001 v2.0 B/C 阶段，PRI-1229~1239）。
  
  - **B1 中立 Host IntentDocReader（PRI-1229）**：`@principles/host-runtime` 新增 `createHostIntentDocReader` / `resolveHostIntentLang` —— 实现 Core `IntentDocReader` Port 的最薄宿主读取适配（flag-first、32KB 上限按实际读取字节在单一 fd 上判定无 TOCTOU、TTL+mtime 缓存、结构化 not_found/oversized/read_error 降级、绝不抛出）。全部业务语义（flag 谓词、章节分类、模板识别、Hash）复用 Core 纯函数，未复制任何判定逻辑；Core 新导出 `isIntentAnchoringEnabled` 与意图分类函数。不共享 openclaw-plugin 实现的原因：插件是宿主专属交付单元，CLI/宿主运行时反向依赖会颠倒依赖方向（SPEC §9.3 规则 4）。
  - **B2-B4 CLI 三个生产入口接入（PRI-1230~1232）**：`pd pain record` / `pd diagnose` / `pd pain retry` 构造 Service/Runner 时传入中立 Reader（绑定入口 effectiveConfig，语言惰性解析）。重试一致性由 Stage A 既有快照语义保证（同一任务复用已持久化快照，绝不重读最新 INTENT.md；损坏快照 fail-loud；flag-off 零文件访问且历史快照保留）。
  - **B5 宿主侧接入（PRI-1233）**：governance admission 的 `ensureGovernanceDiagnosticianTask`、L3 自动诊断 `runPendingDiagnosticianOnce`、codex/workbuddy workspace worker 的诊断执行全部传入 Reader —— 准入链路上 Stage A 真正执行的所有位置现在都能捕获快照。
  - **缓存键修复**：`createPainSignalBridge` 的缓存键纳入 intent 锚定开关状态（与 persistence/pipeline/reuse 同一纪律）——长寿命宿主在 Owner 关闭开关后不再复用按旧开关构建的 bridge/reader（否则开关形同虚设）。
  - **C1 Summary 内容状态（PRI-1234）**：`GET /api/intent` 返回 `contentReadiness`（template_only/incomplete/configured）、`usableSectionCount`、`totalSectionCount=5` 与逐章节 `sectionStates`（authored/placeholder/missing），全部由 Core 共享确定性分类投影；UI 校验器同步收紧（非法枚举、计数与状态不一致、不可读内容声称可用章节一律拒绝）。不新增任何存储。
  - **C2/C3 Intent 页面（PRI-1235/1236）**：首屏六状态（Disabled/Error/Missing/Template Only/Incomplete/Configured，严格优先级，Missing/Error 绝不显示成 Template Only）+ 章节状态徽标 + `N / 5` 计数 + 使用说明（明确 INTENT.md 不是 RuleCode、不是宿主执行权限）；功能开关支持双向切换——关闭前八项影响逐条确认（停止读取/注入/快照/张力；不删除文档/版本/历史快照/历史决策、不取消已有 Approval Gate），取消零变更，成功后按持久化配置刷新；保留既有编辑、Decision Summary、Version History、双语隔离与 32KB 限制。
  - **C4 Onboarding 逐章跳过（PRI-1237）**：每章可跳过、可部分完成、可返回再编辑；完成页汇总五章填写状态并明确未填写章节不会作为战略依据；全空完成产生诚实的 Template Only，不伪造作者内容。
  - **C6 审批冲突目标准确化（PRI-1238）**：审批卡对不可豁免冲突（不可妥协项/止损升级 → `owner_boundary_conflict`；核心原则 → `core_principle_conflict`）逐条展示具体冲突对象（意图章节名或已注册原则 id）并明示 confirm_drift 不能解除；UI 校验器补齐这两个服务端真实存在的阻断码（此前会被静默丢弃，卡片显示可批准而服务端必拒）。
  
  无新 Feature Flag、无新数据库表、无新 Service；`pd intent show` flag-off 不触盘、`pd intent init` flag-off 可用、run-once 消费既有上游产物等既有语义全部保留。
- Updated dependencies [9259474]
- Updated dependencies [8389a54]
  - @principles/install-layout@0.8.3
  - @principles/core@7.10.1
  - @principles/host-runtime@4.4.0

## 0.12.0

### Minor Changes

- 2225759: Codex 桌面普通聊天：自适应原则注入新增「后台选择」时机（PRI-1196）。
  
  - `adaptiveActivation.timing`: `sync | background`（缺省即 `sync`，已有工作区行为不变）。`background` 下首请求只发 Native，决策在独立后台进程进行；仅当同一轮的合格只读工具返回后、结果已就绪且仍能赶上时，才在下一次模型请求追加一条原则。
  - 后台选择复用既有候选读取、跳过判定、决策协议、授权复验、容量计量与运行事件；不新建调度平台，最多一次评分请求，无可追加候选/无可信轮次/命中既有跳过条件时零评分。
  - 同轮、及时、只送一次：结果绑定工作区 + Session + `turn_id` + 激活身份；`renameSync` 原子领取保证重放/并发最多送达一次；首个动作是变更、并行工具含变更或顺序不可证、结果迟到、跨轮/跨会话、授权或版本变化、预算不足、关闭与 Stop 一律回到 Native。
  - 追加保持 Native 原项与顺序；`replaceableActivationIds` 非空时拒绝后台模式（追加专用）。
  - 设置页「自适应原则注入」新增「同步选择 / 后台选择」时机选择，与原开关、服务配置、上一次结果区共用；`selected:background_ready`（后台选中）与 `selected:background_appended`（最终追加）分开记录，运行记录不含原始正文、凭据或完整模型响应。

### Patch Changes

- Updated dependencies [94591ce]
- Updated dependencies [2225759]
  - @principles/core@7.9.0
  - @principles/host-runtime@4.3.0

## 0.11.0

### Minor Changes

- fac2efd: Console → Settings 新增「自适应原则注入」工作区入口（Codex 桌面普通聊天，首版只追加）。
  
  - `runtime_v2_prompt_activations_injected` 事件新增可选 `adaptive` 事实：`resultCode`、`scored`，以及只在最终装配真的包含该 id 时才出现的 `appendedActivationId`（以最终装配为准，不以“模型选中”为准）。
  - host-runtime 诊断行新增 `targetActivationId`，并新增只读的 `readAdaptiveInjectionRecords`（严格 unknown 解析、按工作区过滤、最新在前）。
  - Codex pd-hook 在不改变 Native 路径的前提下记录该事实；`needs_setup` 记为 0 次评分请求。
  - 设置页新增工作区入口：当前工作区、开关、最需要处理的一件事（零原则 / 读取告警阻断 / 既有替换配置 / 已开启待机会）、固定服务组合、发送数据说明、「已保存」与「已观察到宿主调用」分离、上一次结果与静态前后示例。保存配置零评分请求。
  - 追加模式边界：`replaceableActivationIds` 非空时拒绝开启与改写服务配置（仍可关闭），通用开关写入同样受该边界约束。

### Patch Changes

- Updated dependencies [fac2efd]
- Updated dependencies [5bd8613]
- Updated dependencies [f671c65]
- Updated dependencies [7163c3b]
- Updated dependencies [b0c5aad]
- Updated dependencies [3e31f77]
- Updated dependencies [cda7c2f]
  - @principles/core@7.7.0
  - @principles/host-runtime@4.2.0

## 0.10.1

### Patch Changes

- f62d43a: OG-4：为 **Codex / OpenClaw / WorkBuddy 三宿主全部部署**在生产 MCP 入口注册 `pd_submit_pain`（Owner 2026-11-13 授权，记录见 `docs/implementation-reports/PD-MCP-GATE3-OWNER-DECISION-CARD.md` §〇 r5 + r6；r6 把 r5 的 WorkBuddy 单宿主范围扩展为三宿主）。
  
  - **接线**：`pd-mcp-server/src/index.ts` 在装配层对任一**已知** `PD_MCP_HOST`（codex / openclaw / workbuddy）显式传入 `enableSubmitTool: true` 与 `callSubmitCapability`；host 标记**缺失**时保持 recall-only，**存在但未知**时启动失败（`host_invalid`，exit 1）。`server.ts` 的默认 gate 保持 `false`，不引入 env var / feature flag，OG-4 安全边界未降级。
  - **config 绑定**：新增 `src/submit-assembly.ts`，复用 `host-runtime/pd-config` 的 `loadPdConfigForPlugin` 把 Core `submitPainCapability` 绑定到有效 `.pd/config.yaml`，并按启动绑定传入 `hostKind` 使各宿主记录可归因；config 校验失败时该宿主降级为 recall-only，日志只记固定原因码（`errors[].reason` 可能含绝对路径或 YAML 片段，禁止入日志），**绝不回落** `.state/workflows.yaml`（PRI-393）。`host-runtime` 新增 `./pd-config` 公共子路径导出，`pd-mcp-server` 新增 `@principles/host-runtime` 依赖；`bundle-plugin.mjs` 的 MCP staged 清单同步把该依赖改写为 `file:../host-runtime`，否则自包含发布构建会回退到 registry 解析。
  - **治理**：Codex PreToolUse matcher 扩展为 `Bash|apply_patch|pd_submit_pain`（事件可被观察到）；**tool-semantics 分类有意不登记**，三宿主均解析为 `other`。理由：`CanonicalKind` 是文件变更轴，`write` 会进入 `computeBehaviorFacts.writeCount` 并关闭 `other ⇒ facts incomplete` 的保守闸门，而该工具写账本、payload 无目标路径；OpenClaw `hooks/gate.ts:363-366` 只路由 write/bash/agent 三族，登记会造出 `hasHostTool` 为真却永不触发的假声明（PRI-741）。解析为 `other` 时 rule-context provider 挂起而非断言事实。待 `CanonicalKind` 支持非文件变更或实机取证后补登记。
  - **文档**：决策卡 r5 + r6 授权记录、SPEC §7.7 / TD §5.1.1 状态同步、`pd-mcp-server/README.md`、`2026-11-11-pain-submit-limited-rollout.md` 标记 SUPERSEDED。
  - **回归**：真实 stdio 进程用例断言三宿主 `tools/list` 均为 2 工具（`readOnlyHint:false`）、host 缺失时仍 1 工具；pd-mcp-server 全套、3 份 tool-semantics 契约、Codex hook matcher 契约、G4-1～G4-7 架构守卫全绿；eslint / tsc 0 错误。
  - **发布**：改动涉及 installer 分发的 runtime，installer 必须随版本列车发版，否则已安装机器拿不到新 MCP Server。生效还需重启各宿主会话（或 `/reload-plugins`）。
  - **已知既有红灯**：`mcp-binding-contract-parity.test.ts` 在 origin/main 上因 `758dd2f51 (#2614)` 新增 5 个 `experiment_*` launcher reason code 未同步契约声明而失败；该失败在主树旧基线复跑 40/40 通过，非本变更引入。
- Updated dependencies [f62d43a]
- Updated dependencies [fb2bcb1]
- Updated dependencies [93eaa26]
  - @principles/host-runtime@4.1.2
  - @principles/core@7.6.2

## 0.10.0

### Minor Changes

- 738f41b: Fix the Codex transcript ingestion envelope and make refused ingests attributable.
  
  - `host-runtime`: every `degraded` exit of `runConversationIngestion` now appends one
    `conversation_ingestion` / `degraded` line to the existing workspace
    `.state/logs/events_<date>.jsonl` channel (bounded reason + nextAction, no new
    table, no schema change, no flag). A failed write stays observable as a
    `degradation_event_log_failed:*` warning instead of throwing.
  - `codex-adapter`: `CODEX_INGESTION_VERIFIED_VERSION` 0.162.1 → 0.167.0 and the
    version parser now accepts prerelease/build suffixes, comparing only the core
    triplet. Verified on a real on-device 0.167.0-alpha.4.1 capture (real 4.4 MB
    rollout transcript decoded with assistant turns; sanitized fixture
    `v0.167.0-alpha.4.1-tool-final-turn.jsonl` added). Above-ceiling and malformed
    versions still degrade with `codex_version_unverified`.

### Patch Changes

- a35c3a3: Score a replaceable Adaptive Activation with two independent judgments in the same single Decisions request: whether the incoming principle directly helps the user's next required step, and whether this turn can drop the Owner-listed outgoing principle while keeping the constraints the task still needs. PD selects only candidates that clear the existing `0.70` line on both, keeps the append question unchanged, and reports `replacement_unsafe` separately from "candidate not applicable". Protocol version moves to `v3-20261112` so old and new evidence cannot be mixed.
- Updated dependencies [a35c3a3]
- Updated dependencies [738f41b]
- Updated dependencies [6f1b469]
- Updated dependencies [3433a54]
- Updated dependencies [5126555]
- Updated dependencies [531d336]
- Updated dependencies [baea50e]
  - @principles/host-runtime@4.1.0
  - @principles/core@7.6.0

## 0.9.0

### Minor Changes

- 2a49e33: PRI-1179：把 full 层文本策略接到生产路径，并保存 Codex reasoning 的可读摘要。
  
  `@principles/core` — `sanitizeString` 增加可选 `maxChars` 内容上限（默认 200 行为不变；截断后仍追加 `___TRUNCATED___`，与旧的 200→215 形状一致）。
  
  `@principles/host-runtime` — `ingestGovernanceObservations` 接受 `maxVisibleTextChars`，insert / user-turn 冲突比较 / fill 三条 `visible_text` 路径共用同一上限（避免 full 层行在 replay 被误判为 lineage conflict）；`runConversationIngestion` 接受 `textPolicy` 并透传。默认值不变，既有 bounded 路径与宿主观感不变。Codex 披露升版：`CODEX_INGESTION_DISCLOSURE_VERSION` 由 `g2a-2026-08-28` 改为 `g2b-2026-11-12`，中英文本写明「保存模型写出的思考摘要，加密正文既不读取也不保存」——按旧披露授予的同意因此回落到 bounded，直到重新同意。
  
  `@principles/codex-adapter` — 新增 `resolveCodexTextPolicy`：读真实 v3 同意台账，仅当 `granted` 且 `disclosureVersion >= CODEX_INGESTION_DISCLOSURE_VERSION` 时使用 full 层 20,000 上限；台账缺失/不可读/已撤销/旧披露一律 bounded（只会收窄）。decoder 开始投影 reasoning 的明文 `summary`（没有 summary 则不写，`encrypted_content` 永不读取），此前 reasoning 记录被整体丢弃。WorkBuddy 侧的 full 层接线未包含在本批（其披露版本常量归属 `pd-cli`）。

### Patch Changes

- Updated dependencies [9bb9127]
- Updated dependencies [3e1c29d]
- Updated dependencies [422f4e2]
- Updated dependencies [759be56]
- Updated dependencies [f504a7c]
- Updated dependencies [a3b6155]
- Updated dependencies [40a8181]
- Updated dependencies [4881436]
- Updated dependencies [c61f388]
- Updated dependencies [2ceca52]
- Updated dependencies [2a49e33]
- Updated dependencies [35fc780]
  - @principles/host-runtime@4.0.0
  - @principles/core@7.5.0

## 0.8.12

### Patch Changes

- e872dbf: Score only authorized principles missing from the current Native prompt. Codex and WorkBuddy use the shared scorer. OpenClaw can use it when its host supplies the current admitted message and ID. Each host has an independent opt-in; legacy OpenClaw mappings keep precedence.
- 9c425d8: Use a shared two-second Codex Adaptive scoring window from send to a validated response, capped by the existing host deadline. Waiting for headers no longer has an independent 500 ms cutoff. Timeouts still cancel the request and fall back to Native; Adaptive remains opt-in.
- b7b1efd: 宿主工具语义声明升级到 v2，并补上写入载荷格式的单一真源（ADR-0030）。
  
  - `@principles/core`（minor）：新增对外能力——`WritePayloadFormat` 类型、`WRITE_PAYLOAD_FORMAT_VALUES`、`isWritePayloadFormat()`，`ToolSemanticMappingV1` 增加可选 `writePayloadFormat`，`ToolSemanticRegistry` 增加 `resolveWritePayloadFormat()`。只新增公开成员，既有 `lookup` / `resolve` / `hasHostTool` 与 `canonicalKind` 判定不变，属向后兼容的能力扩展。
  - `@principles/host-runtime`（minor）：声明契约版本 1 → 2，新增持久化字段 `writePayloadFormat`；工作区多宿主声明合并对该字段严格比对——相同则合并，一方缺省视为「声明为普通 content」并与 `file-header-patch` 冲突（fail loud，不静默择一）；v1 声明降级读取为缺省语义并返回 `warnings`，不再拒绝加载。`HostToolDeclaration.version` 扩为 `1 | 2`，解析/解析器结果类型新增 `warnings`；v1 读取路径保持可用。
  - `@principles/codex-adapter` / `@principles/workbuddy-adapter`（patch）：适配既有 v2 契约——`apply_patch` 继续声明 `file-header-patch`，声明写入改用 `HOST_TOOL_DECLARATION_VERSION`，并把降级 warning 透出到 stderr；无新增宿主可见能力。
  - `principles-disciple`（patch）：修复「Codex 与 OpenClaw 同工作区时声明合并失败」——OpenClaw 的 `apply_patch` 也声明 `file-header-patch`；写入风险家族按载荷编码拆分为普通 content 与 patch 两组，`LOW_RISK_WRITE_TOOL_NAMES` 集合内容不变，本包内暂无该字段的消费方，故按行为修复记 patch。
  - `@principles/pd-cli`（patch）：调试种子脚本跟随 v2 声明接口（版本常量替换），无 CLI 输出契约变化。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；安装器侧无逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：`@principles/core` 与 `@principles/host-runtime` 增加了对外公开的类型、方法与持久化 schema 字段（向后兼容），属于 semver 的 minor 能力扩展；其余包只是跟随该契约或修复既有合并失败，无新增宿主可见能力，按 patch 记录。
- d46ab03: Adaptive activation now asks ONE Decisions request for independent per-candidate applicability conditions plus an "insufficient context" condition, validates the response model against an exact allowlist, and adjudicates locally into `selected` / `none_applicable` / `uncertain`. The Codex hook enforces a 1 s envelope from the actual send to a fully validated answer table (earlier of that envelope and the host window minus the assembly/output reserve), cancels the body when it is crossed, and reports bounded per-case scores on its diagnostic. Selection still reuses the revalidated candidate snapshot, `additiveOnly` packing and the Native fallback; the default-off switch is unchanged.
- 8a5c1e8: WorkBuddy 对话采集端到端接通（PRI-1171 P2 工单④–⑥，本 PR 同时包含编码/解码、Owner 原话投影与运行时接线）。新增 `ingestion/` 模块：`encodeWorkbuddyCwd`（按盘上取证样本锁定的目录编码契约）、确定性转录定位/校验（hint 优先 + `<projects>/<encodeCwd(cwd)>/<sessionId>.jsonl` 推导，含穿越/包含/主会话形状/会话身份一致性校验）、六记录类型宽容解码（message/function_call/function_call_result/reasoning/file-history-snapshot/ai-title，另容忍 session-meta/fork/未知类型——跳过全部计数告警，不静默）、callId 工具配对（配对缺失侧 partial）、reasoning parentId 链归属（失败=partial+unattributed，不猜）、压缩标记只告警不传墓碑、checkpoint 种子合成序数、50MB 单会话告警。host-runtime：`GovernanceObservationKind` 联合增 `reasoning`；工具调用与结果共用 `call:<callId>` logical key，跨窗口完成时可合并工具事实（不再产生两条永不修复的 partial）；写入事务改用 `BEGIN IMMEDIATE`，并容忍并发 hook 争抢 journal_mode 切换。变体基线固化 fixtures + 契约/集成/E2E 测试。
  
  真实载荷保护（PR #2534 评审批次 A P0 修复）：WorkBuddy 的 `message/user` 记录在真实盘上是约 15KB 宿主 `<system-reminder>` 上下文 + 尾部 `<user_query>` 中的 Owner 原话。解码器改为 **fail-closed**：只从 `<user_query>` 结构化边界投影 Owner 原话，并过滤落在 `<system-reminder>` 区间内的伪造标签；无法确认边界时落 `partial` + `wb_user_context_unconfirmed` 告警且不写 `visibleText`——绝不把 AGENTS/身份文件/工具说明当 Owner 证据入库，也不存在"换个标签就整段放行"的 fail-open 通道。新增标签变体、上下文内伪造 `<user_query>`、纯上下文、未闭合等回归；裸明文被显式测试钉为 partial（契约变更，见测试内注释）。
  
  工单⑤⑥接线：新增 `workbuddy_conversation_ingestion`（quiet，默认关）与 lifecycle census 条目；`pd workbuddy setup` 是该开关 + v3 同意记录的**受支持入口**（约定，非强制边界：consent API 公开导出、ledger/config 均为普通文件）。`--accept` 在执行前展示披露（`--json` 时写 stderr 以保持 cli-1 严格 JSON）；先开 flag、成功后写 granted，失败时用**写入前捕获的原始字节**经 tmp+rename **原子回滚**（undo 路径同样原子）。运行时**真实读取** v3 consent ledger（Codex 路径仍硬编码 granted），撤销即时生效。WorkBuddy 插件注册 `Stop`（30s）→ decoder 映射 `turn_complete`（Stop 无 cwd，不伪造）→ `ingestWorkbuddyConversation` 把 snake_case `transcript_path` / `agent_transcript_path` 桥接到 `HookHints`；Stop 解码接受二者至少其一（官方 hooks reference 只列 `transcript_path`，仓库 capability matrix 写 `agent_transcript_path`，两者冲突且**尚无真实 Stop payload 取证（NOT_RUN）**，因此在拿到真实载荷前接受并集）。worker 增加按 durable checkpoint 精确 sessionId 定位的有界 catch-up，并打印 catch-up 行；reconcile 的 promotion recovery 参数按宿主绑定为 `codexConversationIngestionEnabled`，WorkBuddy worker 固定传 `false`——WorkBuddy 的同意绝不释放 Codex 证据。三层门（host.workbuddy + ingestion flag + consent=granted）任一关闭均零转录读取。
  
  真实回滚面：本 PR 不是"单 PR revert 即恢复原状"。仓库代码回退后，已安装插件清单里的 `Stop` 注册仍会存在，直到用户更新/卸载插件；workspace 中已写入的 `workbuddy_conversation_ingestion` flag 与 consent ledger 也是持久事实（回退后无读取方，属安全残留）。运行期关闭应按顺序使用 `pd workbuddy setup --decline`（撤销同意 + 关 flag）；恢复默认态需同时更新已安装插件。
- Updated dependencies [6000713]
- Updated dependencies [e872dbf]
- Updated dependencies [9c425d8]
- Updated dependencies [cb987f8]
- Updated dependencies [b7b1efd]
- Updated dependencies [d46ab03]
- Updated dependencies [028c0c5]
- Updated dependencies [8a5c1e8]
- Updated dependencies [27ba1b9]
- Updated dependencies [054aca8]
- Updated dependencies [b0e601f]
- Updated dependencies [3c430fc]
  - @principles/host-runtime@3.5.0
  - @principles/core@7.4.0
  - @principles/install-layout@0.8.0

## 0.8.11

### Patch Changes

- ecd68fa: Adaptive activation now skips selection deterministically before the candidate read: missing host-bound turn identity, a blank prompt, an exhausted hook budget, and pure social acknowledgements return the Native body with zero model requests. Substantive prompts and task continuations keep the existing single-send fast path; the default-off switch and Native fallback are unchanged.
- ce31128: PRI-1171 P1（工单①+②，行为零变化提取）：host-runtime 新增 `conversation-ingestion` seam——统一宿主轨迹摄取的唯一中立入口（`TranscriptSourceAdapter` 契约 + `runConversationIngestion` 五段管线 + 同意台账 v3 + 同意分层文本策略）；Codex 摄取管线平移接入（解码器/版本守卫/路径授权留 codex-adapter，旧导出名兼容 re-export 一个版本周期）。同意台账权威迁至 `<workspace>/.state/conversation-ingestion-consent.json`（按宿主分键），旧 `.pd/codex-ingestion-consent.json` 首读单向迁移并改名 `.superseded`（保留审计）；新增 `owner_directive` 决定通道（须带 evidenceRef）。行为锁定：codex-adapter 全量 379/379 通过（真实 fixtures 走迁移后生产路径）；seam 新增 37 测试（flag-off 零读/consent 门/守卫拒绝不落库/preIngest 失败保水位/malformed 提交后降级/incomplete-tail/TOCTOU/水位回缩/consent 迁移矩阵）。
- Updated dependencies [8de5b0a]
- Updated dependencies [ecd68fa]
- Updated dependencies [ce31128]
- Updated dependencies [ce31128]
  - @principles/core@7.3.2
  - @principles/host-runtime@3.4.0

## 0.8.10

### Patch Changes

- 030d003: 把 Codex `UserPromptSubmit` 宿主的 5 秒 hook 窗口接到 Adaptive 有效截止上。
  
  此前 Codex hook 只按 `10s 首字节 + 10s 生成` 计时，宿主会在 5 秒到点时直接终止子进程并丢弃输出；
  实测中自适应选择跨过宿主截止（5060 ms），Native 正文与诊断一起被截断，传输也没有收到中止。
  
  现在 hook 按 `5000 − 800 ms` 从进程启动起算建立绝对截止，并复用既有 `AbortSignal` 贯通准入、生成、
  授权重验与装配：截止到达即取消传输、忽略迟到结果、保留 Native 正文；诊断新增
  `TURN_DEADLINE_EXCEEDED`，与生成超时 `SELECTION_EXPIRED`、正常弃选 `no_increment` 区分。
  未提供外层截止的既有调用方（OpenClaw）行为不变。
- 746e55d: B3：hook 与 replay 共用同一个工具语义解析入口。`resolveHostToolSemanticsForHook()` 以“workspace 持久化声明 → 宿主静态声明 → baseline”为优先级解析 `canonicalKind`：声明中出现的原始工具名以声明为准（与 replay/证据/Console 读取的是同一份 `.pd/host-tool-semantics/*.json`），声明未覆盖的静态名继续补齐，避免陈旧声明截断宿主当前工具面。声明损坏或跨宿主冲突时返回带 reason/nextAction 的类型化失败，绝不静默回退成空 registry；消费方（OpenClaw gate、Codex/WorkBuddy pd-hook）保留可用性——退回宿主静态声明并在 stderr / logger 留下可观察诊断（rc-9）。
  
  修复前：同一 workspace 中若持久化声明把 `exec` 记为 `write`（或声明了静态表没有的工具名），OpenClaw gate 仍按静态表判为 `execute`，生产侧提取出 `out.txt`，而 replay 得到 `<tool:exec>`，同一条路径规则在回放命中、在生产不命中。现在两端一致。
  
  OpenClaw 的接入模块刻意放在 `hooks/hook-tool-semantics.ts` 而非 `constants/tool-semantics.ts`：后者位于 `rulehost-evidence` 卫星包路径上，引入 host-runtime barrel 会把整条 LLM 依赖图拉进卫星包（satellite-purity / OPT-002）。
- Updated dependencies [c8b984f]
- Updated dependencies [030e0cf]
- Updated dependencies [2efe4a0]
- Updated dependencies [030d003]
- Updated dependencies [389477a]
- Updated dependencies [746e55d]
  - @principles/core@7.3.1
  - @principles/host-runtime@3.3.1

## 0.8.9

### Patch Changes

- 0afc6b3: SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8：Agent 痛点入口四阶段落地。
  
  - 阶段 1：Core Pain Submit Capability、anchor 校验、统一 Origin/Provenance；`evaluatePainIngress()` 增加 MCP 专用分支并排在通用 Unbound 分支之前。
  - 阶段 2：MCP `pd_submit_pain` 契约面；超时返回 `submit_unconfirmed`，并以 `taskId = diagnosis_<painId>` 做限时只读回查（found/not_found/read_error），不取消写入、不自动重投。
  - 阶段 3：四类写入点统一 `DEFAULT_PAIN_SCORE = 40`（`moderate`）；MCP 路径恢复 Observability，`pain_events` 可见。
  - 阶段 4：Console L2/L2b；OpenClaw tick 增加 L3 自动诊断（每轮最多 1 个，失败保留 pending，flag `openclaw_diagnostician_consumer` 可关）；安装器废弃旧 `pd-record-pain` skill（仅重命名字节命中已发布载荷的副本，用户修改副本保留并告警）。
  
  MCP 写能力仍受 OG-4 门禁约束：生产入口不开启，`tools/list` 不含 `pd_submit_pain`。
- 9ae1936: PRI-1170: 修复 Adaptive Activation 的选择协议并接入真实 Codex `exec` hook（默认关闭）。
  
  - 候选负载改为 `{ref, text, digest}`，`digest = sha256(实际下发正文)`，模型只原样复制引用与摘要；PD 用本轮冻结候选表核对，并独立重验正文、修订与授权。
  - 截止拆成「首字节 10 秒 + 生成阶段独立 10 秒」；保持每轮最多一次实际发送、零重试、零 repair、零 provider fallback，迟到结果不应用。
  - 新增 `@principles/host-runtime` 的选择协议与 priority provider 模块；`codex-adapter` 在 `before_prompt_build` 分支按 `host.codex.adaptive_activation`（quiet，默认 `false`）装配，关闭时 Native 输出逐字节一致且零模型请求。
  - 每次请求输出一行有界结构化诊断（阶段、首字节/生成结束/取消时点、引用与摘要校验结果、`finish_reason`），不保存原始会话、完整响应或凭据。
- Updated dependencies [0afc6b3]
- Updated dependencies [9ae1936]
- Updated dependencies [f1cf77b]
- Updated dependencies [f1cf77b]
- Updated dependencies [09a1205]
  - @principles/core@7.3.0
  - @principles/host-runtime@3.3.0

## 0.8.8

### Patch Changes

- Updated dependencies [3f6ab0d]
- Updated dependencies [1042164]
  - @principles/core@7.2.0
  - @principles/install-layout@0.7.0
  - @principles/host-runtime@3.2.2

## 0.8.7

### Patch Changes

- Updated dependencies [93288c7]
  - @principles/install-layout@0.6.0
  - @principles/host-runtime@3.2.1

## 0.8.6

### Patch Changes

- Updated dependencies [ddbd1cf]
  - @principles/core@7.0.0
  - @principles/host-runtime@3.2.0

## 0.8.5

### Patch Changes

- Updated dependencies [8da2cdc]
- Updated dependencies [30ccf33]
  - @principles/core@6.0.0
  - @principles/host-runtime@3.1.0

## 0.8.4

### Patch Changes

- Updated dependencies [20719c6]
- Updated dependencies [bbdcb50]
  - @principles/core@5.2.0
  - @principles/install-layout@0.5.0
  - @principles/host-runtime@3.0.4

## 0.8.3

### Patch Changes

- Updated dependencies [6278ec3]
  - @principles/core@5.1.0
  - @principles/host-runtime@3.0.0

## 0.8.2

### Patch Changes

- d36724c: core: the `runtime-v2` generation name is gone from the code surface (PRI-1136). The directory `src/runtime-v2/` is now `src/runtime/`, the `@principles/core/runtime-v2` subpath (and its 17 sub-subpaths) is now `@principles/core/runtime`, and the TypeScript identifiers that spelled the generation were renamed (`RUNTIME_V2_PRINCIPLE_BUDGET` → `RUNTIME_PRINCIPLE_BUDGET`, `RuntimeV2SchemaVersionSchema` → `RuntimeSchemaVersionSchema`, `recordRuntimeV2ActivationsInjected` → `recordRuntimeActivationsInjected`, …).
  
  This is a **breaking** subpath change for any package that imports `@principles/core/runtime-v2`: the old specifier no longer resolves. Every in-repo consumer moves in the same commit; the OpenClaw plugin bundles core through esbuild, so installed plugin builds are unaffected.
  
  Frozen wire values did **not** change: `runtime_v2_prompt_activations_injected`, `source: 'pd-runtime-v2'`, `pd-runtime-v2-diagnosis` and the other §4 literals keep their exact bytes. The prompt header `Runtime V2 activated principles:` is also unchanged — the golden characterization tests still pass byte-for-byte.
  
  host-runtime: import paths follow the rename; no behavior change. The exported constant `RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS` was renamed to `RUNTIME_EVENT_LOG_CANDIDATE_DIRS`, but the old name stays as a `@deprecated` alias of the same frozen array so `^2.2.0` consumers do not break on a patch release.
  
  pd-cli / pd-mcp-server / codex-adapter / workbuddy-adapter: their compiled output imports the core subpath, so they must be republished in the same version pass — otherwise an installed copy keeps resolving the removed `@principles/core/runtime-v2` specifier. Package-level public API is unchanged; patch only. **Observable CLI contract:** `pd demo story-a --json` adds the generation-neutral `isRuntimeExclusive` field and retains `isRuntimeV2Exclusive` as a deprecated compatibility alias for existing consumers.
  
  principles-disciple: the two shipped payload scripts accept both core subpath generations (`@principles/core/runtime` for Core 5.x, `@principles/core/runtime-v2` for the currently pinned Core 4.1.0), so the plugin keeps working before and after the pin move. Payload changed, so the host cache version is bumped.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.
- Updated dependencies [d36724c]
  - @principles/core@5.0.0
  - @principles/host-runtime@2.2.3

## 0.8.1

### Patch Changes

- Updated dependencies [46cbdab]
  - @principles/core@4.0.0
  - @principles/host-runtime@2.0.0

## 0.8.0

### Minor Changes

- dc1addd: **BREAKING CHANGE** — Pain Phase A: Legacy Retirement (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3, Phase A).
  
  A technical tool failure is now trajectory and health evidence only. It can no longer become an Owner behavioral-deviation Pain on its own; the only automatic admission left is Phase B shared correction detection, and explicit Owner manual Pain is unchanged.
  
  Retired automatic Pain entry points:
  
  - OpenClaw legacy `after_tool_call` admission/emit (`handleAfterToolCall` Stage 5/6, `evaluatePainAdmissionForToolCall`, `emitPainIfAdmitted`) and the shared-host `onAfterToolResult` / `handleSharedPainEvidenceResult` path.
  - Shared Production Pain Evidence tool-failure Pain writing and diagnosis admission; the writer now records verified `tool_calls` (outcome, exit code, raw trajectory) only.
  - Codex live/transcript tool-call admission (`buildLiveToolCandidate` and the `tool_call` branch of `buildTranscriptCandidates`).
  - Repeated-failure escalation (`REPEATED_FAILURE_THRESHOLD` / `consecutiveErrors >= 4` upgrade rules). No replacement error-count escalation was introduced; host error counters stay untouched.
  - RuleHost block automatic Pain (`gate-block-helper.ts` Step 5). The block itself, `gate_blocks`, EventLog, blocked-attempt health counting and the Owner correction entry are unchanged.
  - WorkBuddy `admitBareHostPains` sweep, its worker call, its `admission` report field and the bare-pain `painEnrichmentProvider` sourceRef synthesis. WorkBuddy automatic correction stays fail-closed/observation_only; no `pain_event:<canonicalPainId>` synthetic evidence, no PainIngress bypass, no restored compensation.
  
  Removed public exports:
  
  - `@principles/core/runtime-v2`: `RISKY_HIGH_SCORE_THRESHOLD`, `REPEATED_FAILURE_THRESHOLD` (the upgrade rules they gated are gone; descriptor evaluation is terminal).
  - `@principles/host-runtime`: `admitBareHostPains`, `AdmitBareHostPainsInput`, `AdmitBareHostPainsResult`, `GovernanceToolFailureCandidate` (and the tool-failure variant of `GovernanceSignalCandidate`), `PRODUCTION_WRITE_TOOLS`, `PainEvidenceEntry`, `ProductionToolEventFields`, `DerivedToolPainIdentity`, `deriveProductionToolPainIdentity`, `resetProductionPainCooldownForTest`, `productionPainCooldownEntryCountForTest`.
  
  Retained on purpose: Owner manual `/pd-pain` and the explicit Pain tool (`buildManualPainObservation` → `evaluateEvidenceTriage` → `evaluateTriggerController`), `TriggerController`, `admission-gate.ts`, canonical Pain identity, idempotency/cooldown semantics, `correctionEvidence`/lineage, Diagnostician task creation, and the whole Phase C GFI surface (`hooks/llm.ts` health branch, `/pd-pain` GFI line, Console GFI health, `pd runtime gfi`, `tool_calls.gfi_before/gfi_after`, Session Tracker and receipt chain). No new tables, migrations, feature flags, workers or queues; historical `pain_events` rows remain readable.

### Patch Changes

- Updated dependencies [dc1addd]
  - @principles/core@3.0.0
  - @principles/host-runtime@1.0.0

## 0.7.0

### Minor Changes

- 4257de8: Phase B — Shared Correction Detection (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 / v0.3.1).
  
  Behavior contract changes (intentional, per the v0.3 spec):
  
  - Stage 1 (P-1): matched keywords inside paired quotes no longer constitute STRONG; third-person reported and negated contexts — and the downgraded colloquial terms `我说的是` / `都说了` — are Stage-2 candidates only. `他说这是错的` can no longer reach STRONG through the Codex bare-substring path.
  - P-2 (D5 reversal): LLM-learned keywords never earn `high` precision from TP/FP history; they only enter Stage 2. Owner-promoted and seed terms keep the weight-based rule.
  - P-3: a shared confidence gate (`evaluateStage2ConfidenceGate`) distinguishes CORRECTION / NONE / pending; low confidence and LLM errors are never a terminal NONE. Constants: 0.7 / 0.7, MAX_ATTEMPTS=5, TTL=72h.
  - Pending candidates: ambiguous Codex/WorkBuddy Stage-1 candidates are now persisted as `pending_llm_review` rows in the existing `governance_signal_admissions` table (zero DDL) instead of being silently dropped. New terminal decisions `resolved_none` / `abandoned`; `admitOne` returns the pending/terminal semantic instead of an empty `already_admitted` id. CAS claim/complete/settle, idempotent transitions, crash recovery, aggregate 60s / ≤2 candidates per worker cycle.
  - PainIngress: `ensureGovernanceDiagnosticianTask` derives provenance from `evaluatePainIngress` instead of hardcoding `host_context_bound`; `PainIngressCorrelationV1` gains a `workbuddy` variant; the diagnostician context assembler no longer drops `hostKind='workbuddy'`.
  
  Stage-2 classification is now constructed by one shared host-runtime factory (`createSignalClassifierForWorkspace` / `createSignalLlmClassifier`), used by both workers and the OpenClaw plugin; no second model runtime was added. `EARNED_PRECISION_MIN_TP` remains exported as a deprecated compatibility constant (no admission code consults it — D5 removed earned precision without breaking the public root export).

### Patch Changes

- Updated dependencies [4257de8]
  - @principles/core@2.1.0
  - @principles/host-runtime@0.15.0

## 0.6.3

### Patch Changes

- Updated dependencies [5fa6fc9]
  - @principles/core@2.0.0
  - @principles/host-runtime@0.14.5

## 0.6.2

### Patch Changes

- b8ec104: Replace dot-path flag instructions ("Set features.host.workbuddy.enabled=true")
  with a single-line flow mapping the Owner adds to the EXISTING `features:`
  block (`host.workbuddy: {enabled: true}`), plus an explicit statement that the
  dotted id is ONE flat key — a nested host:→workbuddy: write is silently a
  different key.
  
  Two constraints shaped the copy (both verified against the real code, not
  assumed): hook diagnostics collapse every whitespace run, so a multi-line YAML
  block reached users flattened into one unparseable line; and every real
  config.yaml already has a top-level `features:` key, so pasting a second one
  fails with "duplicated mapping key" — which the loader turns into a
  `malformed` config and a full fallback to defaults.
  
  Fixed across ALL hosts: workbuddy hook/worker/installer copy, codex hook
  (host gate + conversation ingestion), catch-up nextAction, worker paused
  status, and the openclaw observer-config loader (which also contrasts the
  genuinely-nested internalAgents path). (PRI-1063)
- Updated dependencies [b8ec104]
  - @principles/host-runtime@0.14.3

## 0.6.1

### Patch Changes

- 5349930: RuleCode host promotion loop (SPEC-RULECODE-HOST-PROMOTION-001 v0.1, A→B→C):
  
  - Host resolution: replace the "anything not Codex is OpenClaw" fork with an
    explicit openclaw/codex/workbuddy/unknown/multi-host routing. The OpenClaw
    historical default now applies ONLY to workspaces with no non-OpenClaw
    declaration or evidence — a WorkBuddy-only workspace can no longer inherit
    the OpenClaw capability claim (H02), and durable non-OpenClaw evidence
    whose declaration is missing fails closed for every known host, not just
    Codex.
  - Per-host capability contracts: Codex (`codex-v2@1`) and WorkBuddy
    (`workbuddy-v1@1`) contracts join the existing OpenClaw authority, with
    tool aliases taken from each host's real, evidence-locked vocabulary. The
    promotion shape validator binds to the resolver's contract version — a
    wrong-host contract fails `runtime_compatibility` instead of passing.
  - Shadow attribution (B3): `rulehost_evaluated` events carry `hostKind`;
    promotion shadow summaries count only the resolved promotion host's
    samples. Another host's samples and pre-attribution legacy rows count
    toward no host's threshold (H05). OpenClaw plugin rows are stamped too.
  - WorkBuddy V2 rule context: a provider over WorkBuddy's OWN trajectory
    (same-session tool_calls rows) replaces the blanket "no provider"
    boundary. WorkBuddy supplies no designGate fact (no attestation entry
    point exists there) and unavailable history degrades through the shared
    suspension contract with precise reasons. The V2 qualification gate now
    applies symmetrically: a Codex-stamped artifact never auto-executes on
    WorkBuddy and vice versa (SPEC §11.3/H13). pd-console rides inside the
    create-principles-disciple artifact.
  
    Review fixes (round 2, findings 1-3):
    - R1: `emergency_controls` no longer passes on contract shape + flag
      alone. A core-owned recovery-control registry (verified against the
      real pd CLI registrations and the Console emergency-pause route by
      cross-package contract tests) gates every probe; the fabricated
      `pd status` / `pd activation emergency-pause` commands were removed
      (they never existed), the global pause is honestly declared through
      its real Console surface, OpenClaw probes use the real `exec` tool,
      and a rule combination that blocks the recovery probes fails the
      check.
    - R2: tool_calls rows now carry producer host attribution
      (`host_kind`, stamped by every writer; legacy rows stay NULL and are
      never backfilled). The WorkBuddy provider consumes ONLY rows proven
      to be WorkBuddy's — a colliding Codex session can no longer lend its
      reads to a WorkBuddy read-before-write rule (precise
      unavailable reasons instead). The WorkBuddy PostToolUse channel
      contract classifies string responses as completed successes (the
      failure channel is a separate registration).
    - R3: `rulehost_unhealthy` events pass the same host-attribution
      filter as every other shadow event — a foreign host's anomaly can no
      longer fail (or gate) the target host's readiness.
  
    Review fixes (round 3, findings 1-2):
    - R3/P1: readiness now separates four evidence layers. Composition
      verification executes through the production boundary (every rule of
      candidate+live compiled by the production hardened evaluator, merged by
      the gate's mergeDecisions — a requireApproval escalation fails too);
      console-channel controls carry NO rule probe (their path never passes
      the gate; isolated tests prove the real pause route changes gate
      behavior); emergency_controls additionally requires per-evaluation
      TARGET-ENVIRONMENT reachability evidence — the CLI readiness spawns the
      real `pd activation list --json` subprocess against the target
      workspace (the expected activation must appear in its listing), the
      console proves the pause substrate readable. Absent/failed/mismatched
      evidence fails with `recovery_reachability_unverified`; nothing is
      cached, so no install inherits another's "verified" state.
    - R3/P2: host attribution now runs through DEDUP and FACT UPGRADE. All
      tool_calls dedup/upgrade queries (recordVerifiedToolOutcomes, the live
      PostToolUse path, governance admission) are host-scoped for known
      hosts: a colliding row from another host is a different record (no
      swallowing), a legacy NULL row is never implicitly claimed (a new
      attributed row lands beside it), same-host re-delivery stays
      idempotent, and unknown→final upgrades only same-host rows.
  
    Review fixes (round 4, findings 1-2):
    - R4/P1: recovery reachability is PER-CAPABILITY. The evidence type gains
      a capabilities matrix; emergency_controls requires every registry
      capability (pd_status, rulecode_deactivate, rulecode_global_pause,
      owner_review_access) to carry its own current, channel-matched,
      workspace-matched entry — missing, duplicate, unknown, channel-mismatched
      or failed entries fail closed with stable reason codes. The shared
      host-runtime probe module executes the REAL pd CLI subprocesses: the
      status listing (pd_status) and a new non-destructive
      `pd activation deactivate --dry-run` validation path (rulecode_deactivate
      — real parsing, workspace binding, and target resolution, returning
      BEFORE any governance audit write or store mutation). Console readiness
      assembles its own evidence: the same CLI subprocess probes, a
      transaction-rollback write probe for the pause substrate (table asserted
      unchanged after rollback), and a route-served signal for owner_review
      (real authenticated Console HTTP entry observed in the same evaluation).
      CLI-process promotion honestly reports console-channel entries as NOT
      verified and refuses (fail closed); commit-failure semantics stay
      covered at the service level.
    - R4/P2: real-SQLite dedup coverage extended beyond one helper: the
      production pain-evidence handler (both dedup routes), the governance
      admission entry (both dedup queries), and the Codex ingestion chain each
      get cross-host collision, legacy-NULL, same-host idempotency, and
      terminal-protection regressions against real production entries.
  
  Round 5: verify recovery controls under actionable V2 facts and history,
  normalize probe paths in linear time, and compile RuleCode separately from
  its fixed VM JSON bridge without weakening sandbox limits.
- Updated dependencies [5349930]
  - @principles/core@1.297.5
  - @principles/host-runtime@0.14.2

## 0.6.0

### Minor Changes

- 44a9d3d: Codex agent-assisted explicit pain registration (no prefix).
  
  When the Owner's current message explicitly asks to create a pain signal and provides the feedback, the agent can now complete the registration itself instead of demanding a `PD记录痛苦：` resend:
  
  - The Codex hook publishes the CURRENT turn's host-verified identity (ids/paths only, never prompt text) to a session-hash-partitioned file under `<workspace>/.state/` on every UserPromptSubmit and withdraws only that session's matching turn on Stop (or that session on SessionStart). `pd pain explicit` selects the file using the host-bound `CODEX_SESSION_ID` and rejects conflicting `CODEX_THREAD_ID`; missing identity fails closed.
  - New `pd pain explicit --statement "<Owner 原文>" [--workspace] [--json]` registers through the SAME admission chain as the prefix entry (governance admission marker, explicit 5/hour bucket, diagnostician task ensure, idempotent same-turn convergence). The command takes no lineage flags — lineage comes exclusively from the host-written turn context and is re-validated at registration time.
  - Provenance is auditable: agent-assisted registrations carry `channel: codex_explicit_agent` and an "agent-assisted, no prefix" pain reason, distinct from the hook-read `codex_explicit_prefix` channel (additive literal in the shared PainCorrectionEvidence schema; prefix behavior byte-identical).
  - The `pd-pain-signal` skill now mandates agent-assisted registration for explicit no-prefix requests (verbatim Owner words only, receipt-idempotency check first, honest failure reporting); the "ask the Owner to resubmit" absolute rule is retired, and `pd pain record` remains the post-hoc operator recovery path.

### Patch Changes

- cd773b5: Codex explicit pain statement: fix evidence-promotion ordering.
  
  - Run the live observation ingestion BEFORE the explicit registration in
    pd-hook, so the FIRST `PD记录痛苦：` submission of a rollout promotes its
    evidence window instead of degrading with rollout_not_found /
    trigger_not_found (the trigger observation used to be written only by the
    ingestion pass that ran after the registration).
  - Promote evidence BEFORE enqueuing the Diagnostician task, closing the
    window where a fast worker could start the first diagnosis before the
    available evidence window was promoted.
  - With codex_conversation_ingestion disabled, skip promotion and disclose
    `conversation_ingestion_disabled` in the receipt (no transcript read, no
    session observation, no misleading missing-substrate reason).
  - Reconciliation now requires the current ingestion consent explicitly:
    flag-off recovers tasks and links without reading or promoting old session
    observations; enabled reconciliation promotes before making tasks runnable.
  - ensureGovernanceDiagnosticianTask: a concurrent ensure racing on the same
    deterministic task id now converges on the existing task instead of
    reporting task_submit_failed:UNIQUE while the task actually exists.
- Updated dependencies [44a9d3d]
- Updated dependencies [cd773b5]
  - @principles/core@1.297.3
  - @principles/host-runtime@0.14.0

## 0.5.14

### Patch Changes

- 4fefb36: Codex explicit pain statement: fix evidence-promotion ordering.
  
  - Run the live observation ingestion BEFORE the explicit registration in
    pd-hook, so the FIRST `PD记录痛苦：` submission of a rollout promotes its
    evidence window instead of degrading with rollout_not_found /
    trigger_not_found (the trigger observation used to be written only by the
    ingestion pass that ran after the registration).
  - Promote evidence BEFORE enqueuing the Diagnostician task, closing the
    window where a fast worker could start the first diagnosis before the
    available evidence window was promoted.
  - With codex_conversation_ingestion disabled, skip promotion and disclose
    `conversation_ingestion_disabled` in the receipt (no transcript read, no
    session observation, no misleading missing-substrate reason).
  - Reconciliation now requires the current ingestion consent explicitly:
    flag-off recovers tasks and links without reading or promoting old session
    observations; enabled reconciliation promotes before making tasks runnable.
  - ensureGovernanceDiagnosticianTask: a concurrent ensure racing on the same
    deterministic task id now converges on the existing task instead of
    reporting task_submit_failed:UNIQUE while the task actually exists.
- Updated dependencies [4fefb36]
  - @principles/host-runtime@0.13.5

## 0.5.13

### Patch Changes

- 1b13597: SPEC-PD-PAIN-RECALL-CLI-001: new read-only `pd pain recall` command — recalls the historical pains a principle verifiably derives from, so a host Agent can check a principle's origin, trigger boundary, or current-situation fit on demand. Only two authoritative association edges are honored (`reuseEvidence[].painId`; `derivedFromPainIds` resolved through its production contract as candidate ids via `tasks.input_ref`), results dedup by real pain id while keeping every evidence ref, `--context` re-ranks deterministically without any model/network call, and per-source availability separates `not_recorded` from `unreadable` (`source_missing`/`source_unreadable` never masquerade as `no_matches`). All three hosts' `pd-cli-operator` skills (Codex plugin, OpenClaw en/zh templates, WorkBuddy adapter) now document when to call it, how to read the JSON contract, and the diagnosis-is-not-owner-statement rule.

## 0.5.12

### Patch Changes

- Updated dependencies [0f2d1fb]
  - @principles/core@1.296.0
  - @principles/host-runtime@0.13.0

## 0.5.11

### Patch Changes

- 4256244: PRI-1019：为 Codex RuleCode 接通经 Owner 认证的设计事实声明、生成能力检查和逐次运行时事实；缺失或失效事实会暂停依赖规则并显示原因。Console 提供范围登记与撤回入口；保留真实原则审批与逐工件激活流程。
- Updated dependencies [4256244]
  - @principles/core@1.295.3
  - @principles/host-runtime@0.12.2

## 0.5.10

### Patch Changes

- Updated dependencies [48df168]
  - @principles/host-runtime@0.12.0

## 0.5.9

### Patch Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.
- Updated dependencies [d3796e4]
  - @principles/core@1.295.0
  - @principles/host-runtime@0.11.0

## 0.5.8

### Patch Changes

- 1a127e2: 修复 RuleCode 新生成契约与路径事实，统一原则范围内的语义验收，并为经过逐规则复验的 Codex V2 规则接通运行上下文。
- Updated dependencies [1a127e2]
  - @principles/core@1.293.5
  - @principles/host-runtime@0.10.3

## 0.5.7

### Patch Changes

- b02ebb5: Connect WorkBuddy current-user explicit Owner pain submissions to existing governance admission and diagnostic task creation. Preserve native session/turn identity, unverified Owner evidence, bounded input rejection and model-visible receipts; retain Codex prefix behavior through the shared parser.
- Updated dependencies [b02ebb5]
  - @principles/core@1.293.4
  - @principles/host-runtime@0.10.2

## 0.5.6

### Patch Changes

- 06152af: Connect Codex Owner-labelled behavior evidence to the shared internalization preflight. Reuse one validated assembler across OpenClaw, Codex and evidence attach/resume; read trajectory data without creating or migrating it and preserve host-specific semantics. Missing labels reach Owner review without model calls or attempts; missing/corrupt sources remain observable source faults.
- Updated dependencies [fec1306]
- Updated dependencies [574954a]
- Updated dependencies [06152af]
  - @principles/install-layout@0.4.0
  - @principles/core@1.293.0
  - @principles/host-runtime@0.10.0

## 0.5.5

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.
- Updated dependencies [ccc04eb]
  - @principles/core@1.292.1
  - @principles/host-runtime@0.9.1
  - @principles/install-layout@0.3.1

## 0.5.4

### Patch Changes

- 5e794be: WorkBuddy remediation: pass through the existing toolUseId into tool-failure admission candidates (optional, default-off behavior unchanged) so per-call identity survives the admission boundary.
- 6e60d84: SPEC-CODEX-PAIN-CLOSURE-001: Codex 痛苦反馈闭环修复。
  
  - CR-01（PRI-960）：工具执行结果三值契约（success/failure/unknown）——缺失退出码不再伪造为 0，snake_case/camelCase 退出码全位置读取；tool_calls 增补 tool_use_id 连接列；consent 门控的 transcript 事实路径把文本型 live 观测升级为宿主核实的最终结果。
  - CR-02/CR-03（PRI-958/959）：明确 Owner 陈述（--owner-statement / PD记录痛苦：前缀，≤500 字拒绝不截断）仅满足空输入证据准入条件；候选行新增 admission_json——不可变评估历史 + 当前指针 + 独立处理进度域；CLI intake 写入许可以持久化完整门禁为准（部分检查仅作快速预拒）。
  - CR-05：诊断成功后的准入/收编/seed 断点由 worker 有界续接（不重跑诊断 LLM，最多 3 次自动尝试，终态可读）。
  - CR-06：pd pain retry 支持 --owner-statement/--dry-run/--confirm 的授权恢复语义。
  - CR-07：Codex 用户消息 `PD记录痛苦：<反馈>` 前缀入口（UserPromptSubmit Hook，登记→任务→回执，无 LLM，幂等）；插件交付 pd-record-pain skill。
  - CR-08：worker 周期活性事实持久化（readiness ≠ liveness）；pd codex worker --status 与 Companion 分开报告活性。
- 54d1380: PRI-953 (R1 F1/F2): extend the verified Codex ingestion envelope to 0.162.1 and make stale installs / unverified CLI versions visible.
  
  - codex-adapter: `CODEX_INGESTION_VERIFIED_VERSION` 0.150.1 → 0.162.1, backed by an on-device contract probe against real codex-cli 0.162.1 (125/125 captured hook payloads decode; 8/8 real rollout transcripts ingest with only designed unknown-record-type skips) and sanitized G1 fixtures (`hook-payloads/v0.162.1/`, `transcripts/v0.162.1-tool-final-turn.jsonl`) with end-to-end ingestion + replay-idempotency tests.
  - pd-cli: `pd health --host codex` now reports the runtime actually installed for hooks (PLUGIN_DATA) vs the marketplace-cache pin (`install.staleInstall` + blocker when it diverges with ingestion enabled), the canonical `~/.pd/runtime` adapter version, and the Codex CLI version observed in the newest rollout (`install.latestObservedCliVersion` + `cliStatus`); an unverified CLI with ingestion enabled is a §15 ready blocker with a nextAction — version or install incompatibility is no longer silent.
- Updated dependencies [6e60d84]
- Updated dependencies [0f94f8c]
- Updated dependencies [4ba83b7]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
  - @principles/core@1.292.0
  - @principles/host-runtime@0.9.0
  - @principles/install-layout@0.3.0

## 0.5.3

### Patch Changes

- 6317a63: Keep unresolved content references unresolved across evidence replays (Phase 1 closeout review P2-2). The evidence producers treated the STORED contentRef as an opaque truthy object when rebuilding an observation for a replayed source event: an already-stored `revision_reference_unresolved` reference (no payloadDigest — e.g. an activation whose artifact is missing) was re-emitted as `resolution: 'resolved'` without a digest. The normalizer rejects `resolved`-without-digest before the store's idempotent dedup branch runs, so replaying the SAME source event failed with `observation_contentRef_resolved_requires_payloadDigest` instead of landing as an idempotent duplicate — "record count unchanged" was the result of rejection, not idempotency (the real 2026-10-11 replay probe hit exactly this). Resolution is now upgraded to `resolved` only when a payloadDigest is actually present; digest-carrying (resolved) replays keep their digest and dedup as before. Fixed at all four producer sites (Codex prompt delivery + Codex deny chain, OpenClaw prompt delivery + gate enforcement chain); validator, oracle, and store semantics unchanged. `create-principles-disciple` rides along because the installer bundles the plugin. Regression tests drive the real recorder → ingress → store boundary on both hosts: unresolved first-record + replay lands as `duplicateCount: 1` with the original resolution preserved, and a new ingress boundary test pins digest-less-batch replay as an idempotent duplicate plus same-key-different-content as a reported conflict.

## 0.5.2

### Patch Changes

- 4b84634: Advance the Marketplace runtime pin to the already-published npm versions that carry the Phase 1 intervention-evidence face: codex-adapter 0.5.1 (codex-evidence-recorder), host-runtime 0.8.1 (intervention-evidence-ingress), core 1.291.2 (published by the 2026-10-11T03:51Z release train, carries the #1982 evaluator template-pairing fix). Verified by `npm run check:runtime-pin` (packaged capability probe S1–S5 PASS against npm-installed bytes) plus tarball content inspection of all three evidence modules (re-run against 1.291.2 after the train published it). The previous pin (0.4.7 / 0.7.11 / 1.287.6) predates the Phase 1 evidence recorder, so officially installed Codex hosts had no intervention-evidence surface (acceptance 2026-10-10 §7.2 G-Codex-1).
- Updated dependencies [4b84634]
- Updated dependencies [4b84634]
- Updated dependencies [4b84634]
  - @principles/core@1.291.3
  - @principles/host-runtime@0.8.2

## 0.5.1

### Patch Changes

- c20aef0: PRI-943: the pd-hook process boundary is now fail-open by construction, not by convention. The hook promises Codex `exitCode 0` (unconditional) plus exactly one JSON object on stdout whenever stdout stays writable, but three terminal paths could still abort the process with exit 1: the write-out tail (`stderr` loop, `stdout` JSON, `process.exitCode`) sat outside `main()`'s try, EPIPE from a host that closed the pipe arrives as an **async `'error'` event** no try/catch can reach (node then dies with "Unhandled 'error' event"), and `void main()` had no rejection handler. Each is now belted on its own — per-write guards, a guarded stdout serialization that falls back to `{}` (`hook_stdout_serialize_failed`, rc-8), persistent `'error'` listeners armed only on the entry path, and a last-resort entry `catch` that still emits `{}` when nothing reached stdout (best effort: if stdout itself is the failed stream, the object may not survive the dead pipe) — with a single bounded `hook_stream_failed` / `hook_fatal` diagnostic on stderr, never in the machine channel.

## 0.5.0

### Minor Changes

- d5732f8: PD v2 Phase 1 Evidence Foundation (ADR-0027): normalized intervention evidence ledger.
  
  - core: intervention evidence contract + deterministic normalizer (rc-1..rc-5 trust boundary, anti-forgery cross-field rules), append-only SQLite ledger tables inside the existing state.db (idempotent same-source replay, reported source conflicts, immutable records, activation occurrence snapshots), busyTimeoutMs connection option, and the four-query audit read contract.
  - host-runtime: shared intervention evidence ingress — the single validated entry every host source uses; never throws, never waits on locks (busyTimeoutMs 0), degrades with structured reason + nextAction.
  - openclaw-plugin (principles-disciple): evidence wiring on both legacy and shared routes — prompt delivery attempts (submitted/attempted, host consumption never claimed), enforcement chains on gate block/auto-correct (runtime_loaded delivery, runtime_verified application with explicit proof boundary, episode, effect), agent_claimed self-report mirroring; gated by the existing principle_receipt_ledger flag.
  - codex-adapter: evidence adapter on the shared ingress — UserPromptSubmit delivery attempts after the durable event-log line, deny chains recorded only after successful stdout encoding; honest capability matrix (self_report Unsupported, enforcement Unknown per PRI-780).
  - create-principles-disciple (ships pd-console): four read-only evidence-audit queries under /api/v1/receipts/evidence-audit plus the authenticated Owner outcome input POST /api/v1/evidence/outcomes (closed body contract, server-derived actor), and an evidence-audit section on the principle detail page.
  
  No effectiveness scoring, ranking, or automatic governance action anywhere (Phase 1 records facts only).

### Patch Changes

- Updated dependencies [d5732f8]
- Updated dependencies [0b981bb]
  - @principles/core@1.290.0
  - @principles/host-runtime@0.8.0

## 0.4.8

### Patch Changes

- cee2304: Use the Codex user governance workspace across projects while resolving tool paths from the active project. Register Marketplace setup with the existing canonical installation so Companion can discover its Codex worker.
- df9e555: PRI-917 v0.3.3 (OD-PRI917-05): Reuse Review Gate — automatic candidate intake now consults the semantic reuse evaluation capability before creating a Principle.
  
  A `reuse` recommendation parks the candidate (`refused/reuse_pending_owner`): no Principle is written, no evidence is appended, the candidate stays pending for the Owner, and the bridge emits an observable `reuse_gate_triggered` event plus a `reuse_review_required` outcome pointing at `pd candidate review --decide reuse|create`. `create`/`uncertain` recommendations and every evaluation failure degrade to normal creation (learning never blocks). `reuseEvaluation.enabled=false` restores the exact pre-v0.3.3 behavior.
  
  Also fixes the R5 "two-heads-block" defect: `pd candidate review --decide reuse` no longer lets the PRI-442 admission pre-check reject low-confidence candidates — a reuse verdict creates nothing, so the ledger-quality gate does not apply (the `--decide create` pre-check is unchanged).
  
  PR review fixes (4×P2, PRI-938): the bridge cache key now folds in the reuse-gate switch so a long-lived host picks up `reuseEvaluation.enabled` toggles in both directions (T11 rollback without a restart); mixed batches and replays keep parked candidates visible (`reuse_review_required` degraded outcome, Codex worker `reuseReviewRequiredCandidateIds`, OpenClaw `PAIN_SERVICE_REUSE_REVIEW_REQUIRED` log gated on the park disposition); `pd diagnose` / `pd pain-retry` render parked candidates with review guidance and exclude them from `internalize` next-action lists.
  
  Follow-up review fixes: evaluation profile and timeout changes invalidate the cached reuse hook. Replay verifies the original diagnosis admission and performs a read-only reuse check before reporting a parked candidate, preserving failed-intake and gate-disabled behavior without additional persisted state.
  
  Owner-approved configuration hardening: constructing CandidateIntakeService with both reuseRecommendation and reuseDecision now fails explicitly before either callback or any candidate mutation, instead of silently prioritizing the decision channel.
- Updated dependencies [cee2304]
- Updated dependencies [df9e555]
  - @principles/host-runtime@0.7.13
  - @principles/core@1.289.0

## 0.4.7

### Patch Changes

- 84c7074: PRI-892: fixed the silent no-op of `npx create-principles-disciple` on Windows. Node resolves the main module through symlinks/junctions while `process.argv[1]` keeps the unresolved link path handed over by npm/npx `.bin` shims, so the raw `pathToFileURL(argv[1]) === import.meta.url` entry guard never matched and the CLI exited 0 with zero output (install / repair-update-chain / uninstall all dead). The guard now canonicalizes argv[1] with `realpathSync` before comparing (fail-safe: an unreadable entry is simply not the main module), keeps the cli-7 import-safety semantics (importing the module still never parses argv), and adds an rc-9 observable fallback: when the entry path unambiguously names this package's `dist/index.js` but canonicalization still misses, the CLI warns on stderr instead of saying nothing. The identical guard in the Codex `pd-hook` entry is fixed the same way (linked installs previously skipped `main()` silently). Regression tests spawn the built CLI and hook through a junction path and assert real output (red before the fix: empty stdout, exit 0).
- 1ac725c: PRI-892 follow-up (last open review finding of the merged PR #1833): the Codex `pd-hook` entry guard could still reproduce the silent no-op it was introduced to remove, because it compared `argv[1]` only after `realpathSync` and answered a failed lookup with `return false`. A legitimate direct invocation whose realpath lookup threw (EPERM, an antivirus-held path, an exotic mount) therefore skipped `main()` and the hook emitted nothing. The guard now decides in three layers: the raw `pathToFileURL(argv[1]) === import.meta.url` comparison runs first, so an ordinary `node dist/pd-hook.js` never depends on a filesystem lookup succeeding; realpath canonicalization still covers the npm/npx `.bin` shim and junctioned-install case; and when realpath itself throws while `argv[1]` still names this file, the guard writes a bounded rc-9 diagnostic (`reason=entry_identity_unverified … nextAction=…`) and runs `main()`, preserving the hook contract of exactly one JSON object on stdout. cli-7 import-safety is unchanged, and the installer needed no edit because its `looksLikeOwnDistEntry()` fallback already resolves without realpath. Regression tests pin all three layers by spawning the built hook through a real path, a junction path and an unresolvable path, plus the negative control that an unresolvable entry naming a different file stays silent.
- Updated dependencies [c7453ea]
- Updated dependencies [99e6a8c]
- Updated dependencies [edbbcd9]
- Updated dependencies [8b7b775]
- Updated dependencies [9d98f89]
- Updated dependencies [92074a0]
  - @principles/host-runtime@0.7.8
  - @principles/core@1.287.2
  - @principles/install-layout@0.2.7

## 0.4.6

### Patch Changes

- 8ae91f4: Re-cut of @principles/codex-adapter. The 0.4.5 tarball on npm was published by a legacy release run carrying stale internal dependency ranges (@principles/core ^1.74.1, @principles/host-runtime ^0.1.0), so an install resolving to 0.4.5 pulls inconsistent dependency copies. npm tarballs are immutable and cannot be corrected in place, so this publishes a fresh 0.4.6 from the current aligned tree (@principles/core ^1.287.0, @principles/host-runtime ^0.7.7, @principles/install-layout ^0.2.0). Version re-cut only; no source change.
- Updated dependencies [75b4ac4]
  - @principles/core@1.287.1

## 0.4.5

### Patch Changes

- 8424d60: Baseline-cutover dependency-contract fix: the @principles/host-runtime range now matches the aligned version (^0.7.7) so workspace resolution stays single-copy after version alignment (ERR-131).
- Updated dependencies [8424d60]
  - @principles/core@1.287.0
