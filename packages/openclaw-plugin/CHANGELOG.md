# principles-disciple

## 8.5.4

### Patch Changes

- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.

## 8.5.3

### Patch Changes

- d266d1f: Converge the three-host intervention evidence recorders (OpenClaw, Codex, WorkBuddy) onto a shared `host-evidence-recorder` core in `@principles/host-runtime` while preserving each host's probe-verified capability declarations and honesty boundaries.
- 549a53d: Converge shared pain-receipt fallback pure primitives (`normalizeHostEventId`, `normalizeReceiptWorkspaceDir`, `readHostTargetTurnEvidence`) into `@principles/host-runtime` while preserving each host adapter's probe-verified tool-name gate, envelope parser, turn-id contract, prebound short-circuit policy, and diagnostic format.
- 68204e4: Converge shared workspace worker tail steps (`runWorkerStage2CorrectionStep`, `runWorkerIdleTurnAuditStep`, and `runWorkerCorrectionObserverTail`) into `@principles/host-runtime` and delegate from the Codex, WorkBuddy, and OpenClaw workers.

## 8.5.2

### Patch Changes

- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.
- 33b45ac: Apply the same authorized ordinary low-risk directive replacement policy to all host adapters when they supply a trusted rotation round. Never inherit another host’s feature grant, and retain exact final revalidation.

## 8.5.1

### Patch Changes

- ebec7a1: Settle worker liveness for its own invocation, even when a cycle throws or the supervisor confirms termination. Do not clear a later cycle.
- 250b3eb: Bind intent drift assessments to complete delivered sections and current workspace/language/version, and preserve exact rule-assessment task lineage and explicit manual submission.
- fa698d0: Keep idle audit preparation, unique observation reservation, daily budget, transport attempts, verified results, and completion uncertainty distinct. All three hosts use the same bounded selection, dispatch deadline and authoritative read report. No new audit retry loop, model substitution, or permission layer.
- 5c0e654: Allow all three hosts to prepare source-linked rule review drafts through the ordinary authorized native replay path, without a pilot-only permit or fixed reviewed phrase. Preserve independently verified pilot reviews, exact source and approval checks, and shadow-before-enforcement.
- d74aed9: Preserve the configured profile adapter's confirmed pre-response network and endpoint availability reasons in the shared signal classifier. All three hosts can distinguish exhausted authorized routes from semantic classifier failure without guessing provider messages or changing fallback policy.

## 8.5.0

### Minor Changes

- 94cf544: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.
- 29d2662: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2: add `intentFocusBoost` re-ranking in `local_symbolic` (preserving `relevanceThreshold` and idle-turn silence), dual-channel conversational intent proposals with 4 anti-whiplash guardrails (`intent_proposal_observations` & `intent_proposals` in `trajectory.db`, TTL/FIFO bounds, `source-revocation-sweep` purge), draft-assisted authoring (`POST /api/intent/draft` with consent gate, 429 concurrency guard, and deterministic fallback), 3-card primary + 2-card collapsed editor hierarchy, version rollback, pairwise 7-day Slow-Layer cooldown friction, and governed assessment of intent drift for hard-rule suitability (`POST /api/intent/escalate-rulehost` + Today page surface).
  
  Review repair: reuse canonical pending-Pain writes and projections, preserve source authorization when drafting, and do not persist transient host input as Owner intent.
  
  The Owner may request a hard-rule assessment, view its actual diagnosis outcome in the evidence chain, and only mechanically supported rule recommendations can continue to the existing approval process.
- 87518a1: Enable OpenClaw dual-slot `appendContext` per-turn principle injection by default (`contextInjection.dualSlotAppendContext: 'on'`), keeping `alwaysOn` principles in `prependSystemContext` for KV-cache prefix stability while routing dynamic principles to `appendContext` under 4-slot `SIZE GUARD` budget control.

### Patch Changes

- 68c706f: 接入 OpenClaw agent_end 的原生 runId 到既有正向观察结束边界。仅记录候选结束证据，不从缺失或冲突的身份猜测，不宣称没有痛苦信号，不回填旧数据。
- 029f64a: 诊断 Stage A 由程序为实际输入的对话证据提供可直接引用的标识，取消模型侧重复上下文，保持严格证据绑定和原有事实摘要口径。
- 8babe4e: Implement SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2 (multi-candidate Occam's Razor Pareto frontier selection in `PolicyRefinerRunner` and implicit weak positive/negative sample derivation for cold-start refinement) and Phase 3 (zero-network `local_symbolic` principle scorer driven by offline PySR JSON parameters and `idle_audit_principle_verdicts` adoption/ignore stats).
- 1933f41: Recover a genuine current WebChat instruction for OpenClaw adaptive decisions when the native inbound message and prompt run identities match. Preserve native/local-only selection when that linkage is absent.

## 8.4.2

### Patch Changes

- d672aa9: Support deterministic local principle selection, workspace-scoped always-on pins, and recoverable trigger-pattern backfill.
- 2f2c8e9: Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.
  
  `pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
  
  Independent-review fixes on the same surfaces. `pd service status` no longer drops why a Worker cycle was degraded (the executed row keeps a bounded reason and next action), prints each target's listing sources and, for a target that cannot be served, its reason and recovery; a manifest that cannot be read is a degraded witness and is printed as NOT SAMPLED. Evidence waits are attributed to their host: `pd health codex` reports the host split of the waits and counts the waits that ran out in the last 7 days (evidence never arrived — not recorded as pain), `pd health workbuddy` reports only WorkBuddy's own waits and expiries. A WorkBuddy catch-up whose wait list cannot be read still walks its checkpointed rollouts and reports the failure; the Stop-hook wake-up prefix closes the session element so one session no longer wakes the waits of a session whose id merely starts with its own.

## 8.4.1

### Patch Changes

- bc8d52c: Keep registration guidance conditional on tool availability, bind retries to host attestations, retain original receipts and report incomplete evidence without claiming compliance. OpenClaw now registers a single native tool bound to the executing session instead of relying on MCP transport metadata.

## 8.4.0

### Minor Changes

- 07416a9: Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.

### Patch Changes

- a8985b4: Make every silent exit of the OpenClaw adaptive native-gap wrapper observable: each skipped turn now logs one bounded line (input-classifier unavailability carries a closed-set reason enum, invalid workspace config carries a fixed safe category and nextAction, placeholder session ids are named, and a wrapper exception carries a fixed safe category and an explicit degraded-to-Native note (no raw validator or exception text)). The flag-disabled state stays silent by design, mirroring the factory's existing 'disabled' readiness silence. Injection behavior is unchanged: every exit still returns undefined and the Native assembly continues.
- 01b3be2: Let genuine current instructions without a native turn ID receive per-callback Adaptive advice on OpenClaw and WorkBuddy without manufacturing an admission identity. OpenClaw prepared context uses only local bounded applicability matching over authorized appendable Native gaps, never replacing an existing directive and falling back to Native when uncertain. Protect mixed and unidentified input from session score caching and remote background scoring while retaining Always-On tiers.
- 5285f04: Use event-bound SQLite feedback as the sole correction-learning evidence and project current cue counts only within the authorized host scope. Retire the old per-term JSON TP/FP writer methods and the OpenClaw legacy recorder, including real-time and queued paths. Missing statistics are unavailable, not zero. Existing static cue weights and valid historical fields remain untouched; automatic UPDATE/REMOVE and capacity eviction stop, while ADD with room and explicit manual changes remain supported. Preserve true late-rowid verdicts only for the same authorized occurrence. Observer semantically evaluates existing input and proposes ADD; event-level Observer handles and validation-driven retirement remain separate work.
- ae9047c: Keep ordinary OpenClaw Pain Inbox dispositions out of correction feedback statistics. Recover real classifier verdicts as before, and withdraw only an attested Inbox operation's previously misprojected batch contribution without changing independent or explicit Owner verdicts.
  
  The authorized OpenClaw correction cycle also repairs historical labels in bounded batches; scoped statistics stay unavailable while proven mislabels remain.
- c010e0e: Prune 14 zero-caller dead exports from `@principles/core/principle-tree-ledger` (and their re-exports in `openclaw-plugin`) as Track P4-3a of `PLAN-PD-ARCH-SLIMDOWN-001`.
- 4f558fd: Read saved diagnosis and reuse decisions without invoking the model again. A finished reuse no longer reports a missing new principle, and rereading does not consume a candidate. `pd pain retry`, the OpenClaw pain hook and the Codex worker recognise a candidate that waits on the Owner for any recorded reason (not only a reuse park) and show its own guidance instead of a bare degraded status.
- dbb5245: Add a read-only, host-authorized feedback statistics projection for active cue identities. Use the same OpenClaw batch evidence reference for immediate delivery and crash recovery, reconciling the old alias only when the original durable confirmation proves the binding. Existing learning policy and pain routing are unchanged.
- 31ff643: Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.
  
  Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.
  
  For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.

## 8.3.1

### Patch Changes

- b2961cc: Do not attribute OpenClaw gate effects to a particular tool call when the host supplies only a run ID. Gate decisions and their ordinary receipts are unchanged.

## 8.3.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.
- bf25e7a: With OpenClaw adaptive activation enabled, a full rotation can exchange one low-risk Owner directive when both decisions pass. Explicit replacement lists remain restrictive. Close scores preserve the original prompt, and oversized requests retain complete candidate plans within the existing budget. A failed approval lookup keeps the automatic grant off and says so; a lost low-risk approval is its own refusal reason, and the delivery outcome names whether the displaced directive was explicitly listed or automatically granted.
  
  On an explicit continuation, OpenClaw can resend one previously validated user task to the same decision service within five minutes. The task is kept only in memory for that session.
- f347293: Batch confirmation now pauses without charging candidates when the Stage-2 classifier is unavailable, and records the outage reason. The shared classifier also recognizes connection failures when the provider SDK hides the socket error in `details.providerEvidence` or reports a generic "Connection error."

### Patch Changes

- a6f08be: Enable host Adaptive Activation feature flags (`host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, `host.workbuddy.adaptive_activation`) by default and make Adaptive Activation work out of the box with zero-config credential auto-discovery, multi-provider catalog presets, inline API key setup, OpenClaw Console support, project-context toggle, and human-readable awakened principle summaries.
- 4104f74: Pain Inbox feedback for OpenClaw now strips only the attachment envelopes the host actually emits (`[media attached: …]` / `[media attached: N files]` / `[media attached i/N: …]`, leading or trailing), instead of two envelope shapes that do not exist in OpenClaw. Batch confirmation recovers the real Owner turn text before classifying a legacy queue row, and a candidate whose feedback text cannot be recovered is never classified or rejected as a false positive: it is retried a bounded number of times and then abandoned with a visible reason. Console inbox items distinguish an explicitly referenced AI reply from an inferred (related) reply.
- dba229b: Attribute OpenClaw self-reports to the exact prompt submission for their native run. A delayed callback after a principle revision can no longer borrow the newer prompt's activation. The lookup plans through the unique receipt index (single session, not the principle's full history) and no longer matches submissions past their 7-day raw-source retention. On hosts without a native run id, or on a mixed install whose core lacks the new reader, capture skips with a stable, once-per-process observability event instead of failing silently.
- 81208c3: Resume the durable candidate processing left by already-successful diagnoses on OpenClaw and WorkBuddy, using the same bounded continuation as Codex. No new diagnosis run is needed, and each candidate keeps its own saved retry deadline.

## 8.2.4

### Patch Changes

- 2222a49: Clicking "Continue observing" on a RulePolicy shadow activation no longer silently stops the rule. The Console request carries no enforcement, so the decision row was written with a NULL `enforcement_json`. That newer row shadowed the earlier approval, the gate and `pd activation list` read it as `enforcement_missing`, and the rule stopped judging write-class calls with no signal to the Owner. `recordOwnerDecision` now writes the explicit enforcement when the request has a valid one, otherwise the latest non-null Owner enforcement of that activation, read inside the same write transaction (`selectInheritableEnforcementJson`, which `recoverToShadow` now reuses). An invalid explicit enforcement is rejected with a validation error (Console HTTP 400 `validation_error`), and a missing enforcement with none to inherit is rejected with `enforcement_unavailable` (Console HTTP 409) and a next action; neither writes a row. `recoverToShadow` also writes the bound enforcement on its source row. The "latest Owner decision" selection lives in one leaf module (`rule-decision-selector.ts`) shared by the gate, `evaluateRuleActivation` and the active-policy loader. The pd-console Activation page now shows when an active rule is not running ("not running" / "cannot confirm it is running") with the reason and next step; pd-console is private and ships inside `create-principles-disciple`. Decision tables are append-only, so a rule already affected stays stopped until the Owner clicks "Continue observing" on it once after upgrading. No schema, public export or feature flag changes.

## 8.2.3

### Patch Changes

- 9412fcd: Add the shared cue-feedback write path of SPEC-PD-ADAPTIVE-CUE-ENGINE-001 (phase 2B): one contribution per workspace, domain, target and original detection in `trajectory.db` (`governance_cue_feedback`), idempotent redelivery, same-source replacement, exclusion of unresolved classifier conflicts, precedence of an explicit Owner semantic answer, no revival of inactive targets, and derived per-cue TP / FP / exposure statistics plus bounded MISS references. Stores identifiers, verdicts and offsets only; does not touch admission, Pain or the legacy `correction_keywords.json` store. Also splits the admission rule version (`SHARED_CORRECTION_RULE_VERSION`, unchanged value 2) from the lexicon snapshot revision (`storeRevision`), so lexicon changes no longer re-key the STRONG rate-limit bucket. Stage-2 verdicts of the shared (Codex / WorkBuddy) path and of the OpenClaw realtime path are recorded as contributions bound to the original detection; a verdict without a recorded detection is skipped. core: `UnifiedKeyword` gains an optional `cueId` (stable cue identity carried by a lexicon owner; the store key remains the identity when absent) and the matcher reports it in attributed matches. Cue identities are persisted (`governance_cue_state`) and carried by the shared keyword snapshot (delete + re-add of a term is a new instance), and OpenClaw batch confirmation records the facts of the original scan when a candidate is queued so its later verdict can be bound to them. The legacy per-term counting and `correction_keywords.json` are untouched.
- 51e91b7: Implement the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 admission switch (phase 2C, Owner-approved 2026-12-19): every keyword hit is now a confirmation candidate. The high-precision direct STRONG channel and the P-1 grammar downgrades (third person / negation / hypothetical) are retired — with the direct channel gone, those contexts are judged by the confirmation path instead of the matcher — and lexicon `precision` becomes metadata that no longer routes anything. Quote protection stays in force: a hit that exists only inside paired quotes is still not a candidate. core: `scanKeywords`/`collectSync` now have a single candidate-only routing shape (matched terms listed in store-key order, precision uniformly `ambiguous`, confirmation required); `mapLlmResultToOutput` is unchanged, so an LLM-confirmed correction remains the only source of a Stage-1 STRONG-shaped output. Shared admission (host-runtime) keeps the explicit Owner-statement ingress (CR-07) as the only inline admit path; the WorkBuddy Stage-1 kind loses `strong` and the `assessWorkbuddyLiveKeyword` boolean view is removed. OpenClaw Stage-1 drops the direct STRONG branch and the `stage1Strong` health counter (the field stays in the persisted shape, always 0); confirmed STRONG now arrives only through the Stage-2 / batch-confirmation verdict, which still consumes the per-session STRONG rate-limit bucket and records keyword TP/FP feedback. The legacy high-precision overlay lists are kept as seed vocabulary (deleting terms would regress recall), the `correction_keywords.json` store and its writers are untouched, and the zero-hit discovery path is unchanged. Frozen-lexicon A/B suites re-pin the two projections to identical post-switch behaviour; the pre-switch comparison history lives in PR #3158. Real-model verdict evidence (§6.2.5) remains BLOCKED while the local model endpoint is unavailable.
- 7074ced: Guard PD-Lab generation requests at the CLI adapter boundary and refuse malformed revocation records.
  
  Bind authorized forward observations to clean Git revisions and native OpenClaw model evidence when available.
  
  Verify the Codex rollout version and expose a pre-gate observation boundary for authorized Lab snapshots.
- aa7621a: Align the OpenClaw `signal_confirmations` durable confirmation queue with the shared Stage-2 candidate TTL (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5): pending rows older than 72h are now terminated as `abandoned(ttl_expired)` before the next confirmation batch, with no model call and no attempts consumed, so stale candidates cannot wait forever when no model is configured and never occupy batch slots. Adds `TrajectoryDatabase.expireStaleSignalConfirmations`, invokes it at the start of `batchConfirmPendingSignals`, logs `SIGNAL_CONFIRMATION_TTL_EXPIRED`, and leaves fresh, Pain-Inbox-routed and terminal rows untouched.
- 0a1bf5f: Complete monorepo-wide SQLite connection consolidation across `@principles/core`, `@principles/pd-cli`, `@principles/pd-console`, and `principles-disciple` (39 raw call sites consolidated to canonical factories + permanent monorepo zero-raw guard test, PRI-1360 P3-3).
- 8ab3080: Fix Stage-2 context-unavailable handling so missing/backfillable host context neither burns model attempts nor stalls classification (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up):
  
  - `stage2-context-hydrator`: add `hydrateStage2ContextWithStatus()` with explicit reasons (`source_order_unproven` / `source_order_mixed` / `read_error` retryable; missing anchor/table/db and consent denial non-retryable) and restrict anchor lookup to real observation kinds; keep `hydrateStage2ContextForCandidate()` as the context view.
  - Shared Stage-2 pending lifecycle (`governance_signal_admissions` payload): optional `review.contextDeferral` state; `claimPendingCorrectionCandidates` skips rows until `nextRetryAt` and scans past deferred rows; new `deferPendingCorrectionForContext()` CAS-records a deferral without incrementing `attempts` and releases the claim; `recordPendingCorrectionReview` preserves the accumulated deferral budget across retry attempts. `runStage2CorrectionCycle` defers only transient ordering/read waits with bounded backoff/max deferrals/deadline, emits `SIGNAL_STAGE2_CONTEXT_DEFERRED`, falls back to the normal no-context classification after the bounded wait with `SIGNAL_STAGE2_CONTEXT_FALLBACK`, and reports `contextDeferred`.
  - OpenClaw queue (`signal_confirmations`): `TrajectoryDatabase.getAssistantTurnContextBeforeUserTurn()` reconstructs bounded facts only from assistant turns before the original user turn (never later replies); `updateSignalConfirmationContext()` backfills unknown snapshots only; `batchConfirmPendingSignals` backfills unknown/legacy rows before classification and logs `SIGNAL_CONFIRMATION_CONTEXT_BACKFILLED` / `..._UNAVAILABLE`.

## 8.2.2

### Patch Changes

- 50620a5: Remove the dead `packages/openclaw-plugin/src/config/` directory (`errors.ts`, `defaults/runtime.ts`, `index.ts`) by inlining the 3 live runtime constants (`TWO_HOURS_MS`, `TRAJECTORY_GATE_BLOCK_RETRY_DELAY_MS`, `TRAJECTORY_GATE_BLOCK_MAX_RETRIES`) and a minimal `PathResolutionError` directly into their sole consumers, and normalize the remaining 5 Windows raw workspace/stateDir path-key caches (`_processedSignalRunKeys`, `_signalCollectorHosts`, `signalClassifierWarnedWorkspaces`, `startedWorkspaces`, `recordedRuleHostFaultKeys`) with `normalizeWorkspaceKey`.

## 8.2.1

### Patch Changes

- 0f32c4b: Harden `@principles/openclaw-plugin` runtime invariants (Batch 1): canonicalize workspace singleton map keys and `PathResolver` suffix stripping across Windows path variants, close ledger/receipt SQLite connections in `WorkspaceContext.dispose()`, bound in-memory session and cooldown maps with clock-rollback resilience, enforce multi-workspace isolation across session/cooldown/retention-sweep state, and replace the unbounded `listToolCallsForSession` hot-path call in `before_prompt_build` with a bounded projection query.
- b617e4e: Slim `packages/openclaw-plugin` (Batch 2 cleanup, A1–A7): remove unreachable dead files and pass-through re-export shims, strip dead `EventLog` stats/recording methods and dead `session-tracker` disk persistence, remove retired slash-command workspace resolvers and env-help helpers, narrow top-level public exports in `src/index.ts` and `src/openclaw-worker.ts`, and remove unused runtime npm dependencies (`commander`, `micromatch`; move test-only `@sinclair/typebox` and `js-yaml` to `devDependencies`). `create-principles-disciple` is included to keep the bundled plugin release cohort aligned.
- 957b4e5: Consolidate OpenClaw plugin Phase 2 Batch 3 internals (B1–B3):
  - B1: Migrate file locking (`config-health.ts`, `trajectory.ts`) to `@principles/core/principle-tree-ledger`'s `withLock` (`Atomics.wait` + PID-liveness-only eviction), remove duplicate `src/utils/file-lock.ts`, and mark `@principles/core` `"sideEffects": false` so satellite bundles (`rulehost-evidence.js`, `governance-audit.js`) tree-shake unused ledger exports instead of inflating.
  - B2: Consolidate `src/core/path-resolver.ts` into `src/utils/workspace-resolver.ts` as the single authoritative workspace/path resolver and remove `src/core/path-resolver.ts`.
  - B3: Streamline `src/core/intent-doc-reader.ts` by reusing shared types from `@principles/core/runtime` and directly re-exporting `resetHostIntentDocCacheForTest` as `resetIntentDocCacheForTest`.
- 7e429f5: Preserve turn provenance on realtime Stage-2 STRONG routing, re-check live capture and auto-pain authorization after async LLM awaits (and fail closed on batch confirmation with host `pluginEntry` threaded from `CorrectionObserverService`), guard all `signal_confirmations` observer/host mutators against overwriting `inbox_*` or terminal rows with runtime row validation, and stop wall-clock rollbacks from suppressing orphan blob pruning.
- ea8814c: Eliminate hot-path duplicate locking, duplicate prompt-hook work, and unnecessary synchronous Stage-2 context reads in `@principles/openclaw-plugin` (W2-2). Skip duplicate `recordSession`, `resolveSessionCorrectionAnchor`, `isConversationCaptureAuthorized`, and `resolveCurrentUserMessage` in `handleBeforePromptBuild` when `prepareOpenClawPromptRound` actually invoked `detectSync()`, while preserving session recording on early-return turns. Switch `TrajectoryDatabase.recordToolCall` and `recordPainEvent` to `upsertSessionUnlocked` inside a single `withWrite` lock and move schema convergence off the per-call hot path. Skip `buildStage2Context` synchronously when no LLM call will run and the candidate will not be queued for batch confirmation.
- 363a0bf: Consolidate duplicate `isRecord*` guards into `src/utils/io.ts`, reuse `getOwnValue` in `src/index.ts`, deduplicate run tracking and zero-signal helpers in `signal-collector-host.ts`, switch `writeConsumedAdmission` to `atomicWriteFileSync`, and remove unused C5 re-exports (`loadFeatureFlagFromWorkspace`, `isRecord`, `PrincipleTreeLedgerAdapter`, `loadContextInjectionConfig`).
- 713147a: Extract shared worker liveness and lifecycle helpers (`worker-liveness`) into `@principles/host-runtime` and migrate `principles-disciple` (OpenClaw worker), `@principles/codex-adapter`, and `@principles/workbuddy-adapter` to reuse the single authoritative implementation (W2-5).

## 8.2.0

### Minor Changes

- ec12857: Wire opt-in session-level async Decisions principle selection into `buildActivePrinciplePromptContext` / `createProductionHostRuntime` with `tieredSelection` receipts, export `selectPromptDirectivesByTier` from `@principles/core/runtime`, and add OpenClaw `before_prompt_build` `promptContent`/`turnId` forwarding parity.

### Patch Changes

- 67bdbed: Keep the reported behavior separate from the submission receipt across hosts. Preserve confirmed late receipt observations without reopening completed reports or using unverified evidence.
- 689ef88: Allow compatible registered Codex installations to resume an interrupted Pain submission using its original receipt, without recording it twice or reusing a revoked authorization. Leave unregistered installations on their existing delivery path.
- 15a23db: Preserve the startup error message when the MCP launcher refuses an invalid experiment workspace. Access and launch rules are unchanged.
- 7cc0754: Enforce declarative activation transition guards and atomic write-boundary checks across SQLite and Memory stores and the OpenClaw safety circuit (SPEC-PD-FORMAL-VERIFICATION-003 PR B).
- 8c1c6f8: Close the SQLite connection reliably when the RuleCode safety circuit exits early before invoking safety isolation.

## 8.1.6

### Patch Changes

- 13502e0: Fix RulePolicy evaluator prompt construction for production-sized generated policies. Valid RulePolicy artifact envelopes no longer duplicate their complete `rulePolicy` and `generationReport` payloads inside the evaluator prompt when the same authoritative evidence is already carried by the `policyReview` projection. The compaction is prompt-only and lossless-reconstructible: stored artifacts, deterministic replay, evaluator output shape, and Owner approval semantics are unchanged. This prevents otherwise valid generated rules from exhausting every evaluator attempt with `prompt input exceeds 50000 characters` solely because a real source-case history and bounded generation evidence were carried twice.
- 209f40e: SPEC-PD-FORMAL-VERIFICATION-002 PR B: the internalization task status machine is now enforced at the SQLite write boundary. Every task status UPDATE carries an atomic transition-legality predicate inside the same UPDATE statement (no read-then-write window — Companion and CLI are separate processes). Normal forward edges from the census-verified table need no authority; exceptional edges (failed → pending recovery, needs_human_review → pending owner retry, revision reopens, diagnostician pipeline cache invalidation, owner-attention parking, pain re-trigger) may only be performed through their named sanctioned entry points, which declare a transition authority at the write call. Illegal transitions throw input_invalid instead of silently writing. The legacy canTransitionTo table — which diverged from reality — now delegates to the same census-verified edge table, so documentation and enforcement share one source (OD-3). Raw-SQL writers were audited and hardened: diagnostician family reopen and approved-rule revision reopen assert their edges inside their immediate transactions, and lease force-expire paths now refuse to move non-leased rows. MemoryTaskStore has parity enforcement. The operator integrity-repair requeue (`pd runtime internalization-integrity-repair`) now routes through a new integrity_remediation authority and targets pending instead of retry_wait: the repair opens a fresh attempt epoch (zero budget consumed, no transient failure), and retry_wait asserts a backoff that never happened — no spec, doc, or CLI contract promised the old target. Test blast radius was repaired by fidelity class: production-path writes declare their real authority, fixture-only impossible-state arrangements use explicit SQL marked as fixture setup, and runner harnesses now model the lease flip that production performs.
- 5914421: SPEC-PD-FORMAL-VERIFICATION-002 PR D (OD-2-A, PRI-1351): remove six internalization guard functions from the `@principles/core` public runtime surface that the M0 census proved have zero production callers, plus three orphan types consumed only by them. Removed from `./runtime`: `validateTaskTransition`, `decideArtifactRejectionFeedback`, `areDependenciesMet`, `isResultRefImmutable`, `canUpdateLastError`, `recordRejection`, and the types `TransitionValidation`, `RejectionFeedbackResult`, `RejectionFeedbackAction`. These guards were declared-but-never-invoked copies of logic the live write path either inlines with richer semantics (dependency gating inside `validateInternalizationTaskReady`) or no longer needs after the SQLite write-boundary enforcement landed in PR B. No runtime behavior changes: the deleted symbols had no callers by construction, verified by full-tree grep across all packages and by typecheck. `canTransitionTo` is retained as the normal-edge predicate delegating to the census-verified edge table (OD-3).
- 7fa9b0e: Replace the unfounded fixed 50,000-character evaluator prompt cap with a capacity derived from the model window. The prompt serializer keeps only a 200,000-character runaway guard (`PROMPT_RUNAWAY_CEILING_CHARS`); exceeding it now throws a permanent `input_invalid` `PDRuntimeError` with `finalFailureReason: 'prompt_too_large'`, `actualChars`, `limitChars`, `capSource` and a `nextAction`, so the evaluator task ends after one attempt with zero model calls instead of a plain `RangeError` retried as `execution_failed`. `resolveEffectivePromptCap` derives the effective cap from `getModelInfo()` through the existing `resolveContextBudget` and the pi-ai token estimator; with an unknown window it falls back to the ceiling and says so (`capSource: 'runaway_ceiling'`). The evaluator prompt carries a compact attempts digest instead of the discarded drafts' failure details (prompt contract v15; stored artifacts are unchanged). The Artificer revision loop rejects drafts whose `rulePolicy` exceeds a budget derived from the same cap (`rule_policy_too_large`), so a rule that passes generation fits an evaluator prompt sized by the Artificer's own adapter model window. The size gate derives its budget from that window only; an Evaluator bound to a smaller, separately configured window is outside this guarantee. The evaluator emits an `evaluator_prompt_size` event (persisted to `critical-events.jsonl` by the host-runtime allowlist), and the Console failed-tasks page shows prompt-size and model-capacity failures with their sizes. No schema, persisted artifact shape or feature flag changes.

## 8.1.5

### Patch Changes

- 4449096: Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
- a24e401: Fix the three pain-pipeline silence defects behind the 2026-12-15 stuck pain signal. (1) Detection: machine-generated pseudo-user turns (`[System] …` notices, `Exec completed` notifications, gateway continuation injections) no longer consume the per-session zero-hit discovery budget that exists for Owner speech, and the correction keyword seeds gain the interrogative/comprehension phrasings two real Owner corrections used (`为什么你`, `看不懂`, `you didn't`, …) — as ambiguous candidates that still require LLM confirmation, never direct STRONG. (2) Binding: the embedded-runtime run→turn correlation registration is decoupled from the byte-exact body proof — the exact-by-construction `user-turn-row:<rowid>` fallback is now always registered, so MCP-submitted pains can bind without guessing. (3) Recovery: `waiting_for_receipt` gains an exact exit — the submission run id joins to the transcript's own `<runId>:user` admission key and the admitted text is byte-matched against PD's user_turns (unique match only), flipping the task to `ready_for_diagnosis`; the evidence-recovery patrol no longer skips still-waiting tasks whose evidence merely classifies complete, and the run id is never written into target-turn identity fields. Observability: the console ingestion flow-status surface now lists diagnostician tasks pending beyond 30 minutes with their recovery state, so a stuck pain is never invisible again.
- 9f1f7d6: Isolate live policy evaluation from oversized and excess shadow rules. Record applicable decisions and counters atomically, deduplicate delivery retries and use explicit neutral observations for first promotion. Challenger trials retain their own time and judgment limits.
  
  Let Owners review authorized behavior examples and resume a blocked task in Console. Surface evidence gaps, reminder settlements and disputed comparisons, and avoid rescheduling the same failed refinement solely because the day changed. Existing Owner approvals and promotion thresholds remain in force.

## 8.1.4

### Patch Changes

- c4c22a5: Pain evidence recovery: pains detected by the host hook or approved from the Pain Inbox (no `submit_pain` tool row) were refused on their first patrol attempt and parked unrecoverable. They now recover through the session PD's own capture bound them to; transcript reading admits every Owner turn of a long session; backfill recovers an Owner turn missed in the middle of a session and a message the host recorded twice; assistant chunks already contained in a captured reply are no longer re-inserted as new evidence (which re-opened completed diagnosis families). `pd pain recover-evidence` and the worker event report the recovered Owner turns.
  
  Review hardening of the same paths: a long captured message is matched by its full text (the reader returns every message live capture could have inlined uncut) and is no longer re-inserted as a copy; an assistant chunk counts as present only inside the reply of its own host run, so an independent reply — a later one, or one that merely repeats earlier text — keeps its own row and point in time; session turn lists present a recovered mid-session turn in event order; an unreadable store is retried on the next patrol cycle instead of being parked as a permanent verdict; and recovery no longer writes evidence behind a running diagnosis — it is deferred to the next cycle, and when a diagnosis wins the race for the family after evidence landed, a durable reopen request makes the next patrol cycle re-open the family over the recovered evidence. The patrol serves pending requests before every other pain, and recovery honors such a request before it resolves the session binding — a binding that has become unreadable on a later cycle no longer ends the request unfulfilled, and a request whose family is still in flight waits instead of being refused. The recovery ledger itself is written under the same cross-process lock the Principle Ledger uses, so a patrol bookkeeping write can no longer lose a reopen request the CLI just wrote. A message event without a timestamp of its own takes its time from the row (epoch milliseconds), so a recovered mid-session turn keeps its place in the evidence timeline; and with several agent stores the completeness probe asks every store for the session instead of taking the first store's zero for an answer.

## 8.1.3

### Patch Changes

- 913094e: Wire OpenClaw turn_end policy evaluation and pushback delivery, including structured Code Mode write recognition, activation admission for turn-end-capable host contracts, ledgered shadow/live outcomes, dedupe and daily caps.

## 8.1.2

### Patch Changes

- 66cf5f4: Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.

## 8.1.1

### Patch Changes

- f8a0cc1: Classify a conservatively proven OpenClaw Code Mode single-write helper program as the write it performs so `.principles/modes/` declaration and waiver-reason writes can use the existing policy exemption. Also let one literal Code Mode exec helper call carry an installer-trusted `pd mode declare`/`pd mode waive` command into the existing recovery-control recognition. Unrecognized wrappers remain execute actions, aliases, dynamic commands, composite writes and shell structure are not exempted, and recognized targets still pass through canonical policy-path validation.

## 8.1.0

### Minor Changes

- 7876f35: Add bounded real forward-observation authorization. Real pilot authorization is workspace- and host-scoped, time-bound, withdrawable, and fail-closed when missing, copied, expired, withdrawn, or mismatched; synthetic fixture authorization remains isolated behind its fixture nonce.

## 8.0.0

### Major Changes

- 59a53c9: Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.

## 7.2.0

### Minor Changes

- 6a719c5: Introduce the `communicate` RulePolicy/canonical-kind vocabulary without opening production RuleHost admission, declare OpenClaw `message`/`progress_card` as communication surfaces, and complete the golden candidate replay oracle with production communication-noise measurement. Activation reliability validation now distinguishes host declaration from current production evaluability so communication-surface rules remain rejected until the oracle-approved routing step opens them.
- cf64c5c: RulePolicy audit fix (R3, audit P0 #6, Owner decision 2026-12-08): OpenClaw is treated as a NO-advisory-channel host.
  
  The OpenClaw `tool_result_persist` reminder delivery only rewrote the persisted session JSONL — the in-memory `state.context.messages` of the same turn never saw the staged reminder, while PD still counted `advisory_delivered` and escalated live `remind` rules to hard `block` (verified against the real OpenClaw host source: agent-loop pushes the unmodified toolResult into the model context; `session-tool-result-guard` only persists the rewritten message). Until OpenClaw provides a truly model-visible non-blocking channel, OpenClaw behaves like WorkBuddy: a live `remind` rule is judged `observe` with the structured `advisory_channel_unavailable` degradation (reason + nextAction), reminders are never counted toward escalation, and `block` enforcement is unaffected. Restore condition: an OpenClaw hook that reaches the model's in-turn context, verified against host source.
  
  The retired delivery path (`policy-advisory` channel, the `tool_result_persist` hook registration, its SDK types and the plugin-surface registry entry) is removed; `rulePolicyHostCapabilities('openclaw').hasAdvisoryChannel` is now `false` so generated rule cards, situation guidance and Console copy state the limitation. Test infrastructure gained a repo-wide `PD_EXPERIMENT_ROOT` injection (shared vitest setup) so no test run can write the real user `~/.pd` (audit finding: an unisolated gate run wrote a degraded-enforcement marker into the real install).

## 7.1.0

### Minor Changes

- 6d27a95: SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001: worker-automatic pain evidence recovery (Owner directive 2026-12-07 — automation is the product; CLI is for host agents; pains never suspend). The OpenClaw worker cycle now patrols recent pipeline pains BEFORE the target-evidence reconcile: evidence incompleteness is detected from existing data (censored skeleton rows, unbound-but-correlatable submissions), at most one recovery executes per cycle through the single shared recovery authority (extracted into host-runtime `runPainEvidenceRecovery`; the CLI is now a thin wrapper), consent is re-read per attempt (fail-closed), retry budgets persist across worker restarts, and unrecoverable pains go to honest terminal states with structured reasons instead of silent limbo. Capture-blocked writes now emit bounded deduped observability events instead of returning silently.

### Patch Changes

- f0a3baa: SPEC-PD-RULE-POLICY-001 tasks 23.2–23.4 (PRI-1338): situation self-assessment prompt injection in all three hosts and OpenClaw block-copy routing.
  
  - 23.3: while at least one RulePolicyV2 rule is live, every host injects the verbatim core-rendered P-1 guidance plus one card line per live rule; shadow-only or empty rule sets inject nothing. The text is rendered solely by core's `renderSituationGuidance` / `renderRulePolicyCard` through the new shared host-runtime assembly `buildSituationGuidanceInjection` — no host defines a word of its own.
  - 23.4: an OpenClaw block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered text verbatim as `blockReason`; non-policy blocks keep the existing copy. Codex and WorkBuddy verbatim passthrough of policy block text is locked with real-entry tests.
  - 23.2: Property 17 (rule card determinism and completeness) covered by a fast-check property test, mutation-verified.

## 7.0.4

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.

## 7.0.3

### Patch Changes

- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 463b762: SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.

## 7.0.2

### Patch Changes

- 7604e23: Clean-Slate Wave 2D: retire the graduated `principle_receipt_block_copy` and `diagnostician_llm_degradation` feature flags (graduated default-on since PRI-571 / 2026-08-24). OpenClaw RuleHost gate blocks now unconditionally render enriched principle-attribution receipt copy (falling back to generic copy with an rc-9 warning only when metadata is unresolved), and `BasePeerRunner` unconditionally applies ADR-0019 rate-limit graceful degradation when `effectiveConfig` is provided.

## 7.0.1

### Patch Changes

- 7ffd381: Clean-Slate Wave 1A dead code and overdue compatibility cleanup:
  
  - Align `PD_ARCHITECTURE_OVERVIEW.md` §6.5 and `VERSIONING_AND_COMPATIBILITY.md` with `AGENTS.md` §2A Clean-Slate (marking post-GA compatibility/deprecation cycles suspended during Clean-Slate and updating stale `RUNTIME_V2_SCHEMA_VERSION` references).
  - Re-point live RuleCode sandbox security and replay/live parity guards (`sandbox-escape-regression.test.ts`, `rulecode-replay-live-parity.test.ts`, `architecture-regression.test.ts`, `child-process-windows-hide.test.ts`) onto `@principles/host-runtime/src/rule-implementation-runtime.ts`, and delete the dead OpenClaw plugin copy (`rule-implementation-runtime.ts` + `node-vm-polyfill.ts`).
  - Delete the obsolete zero-reference `runtime-barrel-surface.json` fixture.
  - Remove the overdue Core 4.x `@principles/core/runtime-v2` fallbacks in the Codex plugin payload (`pd-setup.cjs`, `verify-pinned-runtime-capability.cjs`, with `.codex-plugin/plugin.json` bumped to `0.3.71`), retire deprecated zero-consumer compatibility aliases (`RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS`, `isRuntimeV2Exclusive` in `pd demo story-a --json`, `DEFAULT_CAS_LOCK_STALE_MS` / ignored `staleMs` on CAS transition options, and `getLedgerFilePath` in `openclaw-plugin`), and tighten `io-seam-registry.json` (`namingPolicy.exemptFiles` and `allowedIdentifiers`).
- 03c0c59: Require explicit Owner-confirmed Pain classifications at the MCP submission boundary, add the honest `unclassified` fallback across the shared Pain contract, and preserve principle-deviation anchors during dead-letter replay. Empty diagnostician run stubs no longer by themselves trigger governed-host source-material denial for unbound Pain diagnosis.
- 9ea1cb1: Retire PD 1.0 dead code from the OpenClaw trajectory store (legacy file importers, legacy trust/principle-event writers, unused export/stats reporting methods, and zero-caller query duplicates) without touching the SQLite schema, and unify correction-signal infrastructure across hosts: OpenClaw's default keyword store now delegates to the shared 32-term seed store from `@principles/host-runtime`, and Stage-2 classifier credential resolution is unified so `.pd/credentials.yaml` file credentials enable OpenClaw Stage 2 exactly as they do for Codex/WorkBuddy (the temporary env-only `requireEnvCredential` branch is removed).
- 617e12f: Retire OpenClaw-only legacy static prompt injection. The prompt hook now injects only validated Runtime behavior directives, plus INTENT.md when Intent Engineering is explicitly enabled; HEARTBEAT.md, THINKING_OS.md, the fixed governance header, and static core-principle blocks no longer enter the host prompt. Deprecated workspace config keys remain parseable for compatibility, fresh installs no longer ship the retired templates, and installer workspace detection now treats PRINCIPLES.md as the current principles marker while retaining the read-only legacy THINKING_OS.md probe. The @principles/core patch carries only source-comment/test-description corrections around the frozen core-principle registry; it does not change exports, registry data, or runtime semantics.
- 191e788: Keep RuleContextV2 history available when a Codex or WorkBuddy row has outcome `unknown`, and add a session-wide lower bound of distinct written project paths (`facts.sessionWriteTargets`) to the Codex, WorkBuddy and OpenClaw rule contexts. Tool-call parameters are now converged against the host project directory, so new trajectory rows store project-internal targets as project-relative paths instead of `<path:basename>`. Adds the `@principles/core/runtime/internalization/rule-policy-paths` subpath and the host-runtime `session-write-targets` and `rule-policy-host-defaults` subpaths. No schema change and no backfill of existing rows.
- cafca15: Add the SPEC-PD-RULE-POLICY-001 phase 3 gate enforcement. `@principles/core` gains the RulePolicyV2 artifact and validator, the rule expression language with three-valued evaluation, the fact catalog and command classifier, the policy evaluator (obligations, enforcement levels, escalation from reminder to block, waivers), the policy message renderers, and an append-only decision ledger (`policy_decisions`, `policy_session_counters`, label tables) in the `state.db` baseline, plus the `rule-policy-facts` and `rule-policy-gate` subpaths. `RuleHostInput` carries `action.targetPaths` and `action.commandClasses`. `@principles/host-runtime` evaluates an Owner-activated RulePolicyV2 inside the production RuleHost gate in-process (no RuleCode subprocess), reads the enforcement from the activation decision (`enforcement_json`), verifies the approved artifact digest, keeps shadow and challenger policies out of the live decision, and writes one ledger row per judgment; it adds the fact assembler, mode-state facts and advisory delivery. `@principles/pd-cli` enforces the Owner-decided waiver quota in `pd mode waive`. Codex delivers reminders as PreToolUse `additionalContext`, OpenClaw through `tool_result_persist`; WorkBuddy has no advisory channel yet and degrades a reminder to observe with a recorded reason. The `openclaw-plugin` `rulehost-evidence` satellite size budget is rebaselined. Existing workspaces whose `004` database predates these tables fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which recreates the current baseline and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- ef18c06: Add the SPEC-PD-RULE-POLICY-001 phase 2 mode surface. `@principles/core` gains the cognitive-act registry with verbatim prompts and output validators, mode declaration validators, and an append-only `mode_declarations` table in the `state.db` baseline and the new `@principles/core/runtime/internalization/rule-policy-modes` subpath. `@principles/host-runtime` gains the `rule-policy-paths-fs` subpath. `@principles/pd-cli` gains `pd mode declare|waive|show`. `mode_declare` and `mode_waive` become registered recovery control surfaces; the `pd` command recognizer accepts only an absolute executable path supplied through `trustedPdBinaries` (bare `pd` is not trusted), and the host-runtime recovery probe reports the two new capabilities, and the console activations model (shipped inside create-principles-disciple) lists them. The built-in exemption for rule-policy write targets moves to `.principles/modes/`. Existing `004` workspaces are not migrated automatically: they fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which archives the old database, recreates the current baseline, and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- 7ebeff1: Unify Runtime prompt-injection event construction through `@principles/host-runtime` and split the OpenClaw prompt hook's evidence-commit and adaptive-delivery responsibilities into internal modules. This is a behavior-preserving refactor: prompt content, event fields, fail-open semantics, journal records, selection metadata, and exported hook symbols remain unchanged.
- dc21e86: Share the OpenClaw signal rate-limit and discovery-budget state machine through `@principles/host-runtime` and route OpenClaw Stage-2 classifier construction through the shared host-runtime factory without changing plugin behavior.

## 7.0.0

### Major Changes

- fcf2e12: OpenClaw now reads tool-observation risk paths from the workspace's `.pd/config.yaml` (`profile.risk_paths`). The plugin and installer no longer ship or initialize `.principles/PROFILE.json` or its schema. If you want to keep settings from that legacy file, migrate the supported settings manually. `pd config doctor` detects the old file and shows the migration step without editing or deleting it.
- d631b67: Retire the OpenClaw-only `.state/pain_settings.json` config and template. Trajectory storage uses the runtime defaults, and the session loop detector uses an 8,000-token input threshold (the retired template used 4,000). No YAML keys are added for these internal values. `pd config doctor` reports an existing legacy file without modifying it; no migration is required.

### Patch Changes

- 10f729f: Stop shipping retired OpenClaw dictionary, workboard, decision-policy, archived thinking and OKR templates. Keep the active principle and thinking scaffolds and localized host templates, without changing existing workspace files.

## 6.1.2

### Patch Changes

- ca7f260: Retire the deprecated workflow funnel loader, its runtime resolver exports, and the hidden pd runtime flow show command. Configure diagnostician runtime profiles in .pd/config.yaml; Doctor continues to flag the old file without loading it. Stop decoding retired OpenClaw assistant-output empathy markers without changing trajectory schema, consent checks, evidence sanitization, or signal collection.

## 6.1.1

### Patch Changes

- ae8729b: Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.
  
  Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.
  
  Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.
- ed9a1d6: Share correction keyword learning, health tracking, and the observer optimization cycle while preserving OpenClaw's existing schedule, configuration, and workspace data.

## 6.1.0

### Minor Changes

- f6f8f14: Retire the remaining OpenClaw chat slash commands and their aliases, the unused legacy storage and pain dictionary, and the experimental PRI-1150 post-assembly observer. The live prompt, rule, and pain paths are unchanged. Use the PD Console or CLI for operator workflows, and the `pd-pain-signal` skill with the configured MCP tool for authorized in-chat corrections.

## 6.0.1

### Patch Changes

- f0ff30f: Remove the unused OpenClaw training-state adapter. Keep the core-principle seed on the canonical ledger; opening or seeding a workspace with existing principles does not rewrite historical training records.
- 325a9b1: Retire the unused Phase 15 OpenClaw lifecycle adapter and stop exporting the write-only workspace hygiene statistics. Existing files are not migrated or wiped. Tool-call evidence, manual Pain, trajectory persistence, and shared lifecycle and observability contracts are unchanged.
- 58776b1: Retire the PD 1.0 OpenClaw reducer, legacy compile command, compiler and reflection collector. Keep manual Pain evidence, the current diagnostic service, and RuleHost and prompt activation on their existing paths. Migrate the developer harness and pipeline checks to the current authority.

## 6.0.0

### Major Changes

- a2c9a29: Remove eleven legacy OpenClaw slash commands. Use `pd health --json` for health checks, `pd console open` for governance and evidence review, and the session-bound `pd_submit_pain` MCP tool (with explicit Owner authorization) to record a correction. OpenClaw's init, bootstrap, research and help commands and their aliases remain available. Refresh the OpenClaw operator skills bundled by the installer.

### Patch Changes

- b119a3f: Retire the unpublished Phase 17 maintainer bootstrap script and the default-off OpenClaw Cron reconciler with no built-in task declarations. Existing Cron jobs and hygiene tracking remain untouched.

## 5.1.0

### Minor Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.

## 5.0.0

### Major Changes

- d0d5fc2: Retire dead V1 empathy keyword matcher (`empathy-keyword-matching`, `empathy-types`, `empathy-keyword-matcher`), stop initializing unused `empathy_keywords.json`, and remove the retired `/pd-rollback` command, `/pd-status empathy` legacy inspection surface, hidden natural-language empathy rollback control path, and dead empathy event stats/types. Automatic pain/correction perception across all three hosts continues to run on the unified `SignalCollector` / `CorrectionKeywordStore` / Stage-2 classifier pipeline.

### Minor Changes

- ee7602f: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R2: add `inbox_candidate` verdict to Stage-2 confidence gate (`[0.45, required)`), route OpenClaw (`signal_confirmations`) and Codex/WorkBuddy (`governance_signal_admissions`) mid-confidence candidates into the unified Pain Inbox service with W3 CAS approval state machine and OpenClaw GSA marker bridge, enforce W4 explicit `source_revoked` terminal sweep, and expose `/api/pain-inbox` Console APIs.
- bf11432: feat(pain-detection): implement R5 idle-turn lightweight audit (W6 OpenClaw agent_end hook, Stop turn-end tracking, real injection event + immutable artifact version + lifecycle overwrite INCONCLUSIVE degradation, and BEGIN IMMEDIATE daily budgets)

### Patch Changes

- e10536e: Retire disconnected or superseded internals across the OpenClaw plugin, the packaged installer update seam, and pd-cli: the plugin-local prompt activation reader duplicate and one-off measurement harness, the orphaned Console update-pipeline protectors, and four never-wired SPEC update decision modules superseded by the ADR-0024 journal-truth architecture. `pd version` now derives the last update transaction from the ReleaseManager transaction journals instead of a stream no production path ever wrote. Registered host hooks, Console APIs, CLI surfaces, installer runtime behavior, and data schemas are unchanged.
- 94b14d8: Fix post-R2 CI regressions: correct inline Pain Inbox queue-row marking, classify intentional inbox-candidate harness outcomes, and close the CodeQL regex/stack-exposure findings.
- 3c9b301: Remove two unreferenced OpenClaw internals: the old keyword-based pain value tracker and a standalone retry helper. Registered Pain commands, hooks, and runtime retry behavior are unchanged.
- 60d145f: Remove disconnected OpenClaw and packaged Console internals. The registered host hooks, CLI and Console interfaces, durable enforcement diagnostics, and data schemas are unchanged.

## 4.7.0

### Minor Changes

- 7f84ede: Pipeline convergence connection fixes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Steps 1–3):
  
  - Focus Dreamer exploration on the seeded candidate's persisted `sourceRecommendation` with observable degradation when absent.
  - Surface read-only shadow association suggestions (`diagnostician-association-shadow.ts`, `authorizesGeneration: false`) in PD Console rule-binding review without automatic writes.
  - Wire model-boundary source-material authorization re-verification (`assertArtifactEvidenceAuthorized`) into Dreamer, Philosopher, and Scribe runners and extend `formation-context.ts` + collection layer with deterministic `decisionBoundaryAt` / `visible_at_decision_time` / `post_hoc_owner_clarification` separation.
  - Review remediation (PRI-1332): the Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged or corrupt; the decision boundary is derived only from authenticated host-trajectory sources (never the diagnostician's own run records); only a credibly Owner-authored correction is a post-hoc Owner clarification; evidence time is never guessed from an identifier and stays unknown without a server-recorded classification.

### Patch Changes

- 0cb8775: Wire the existing forward environment snapshot capture through the real OpenClaw, Codex, and WorkBuddy tool-call lifecycles, including host-supplied turn/call identity where available.

## 4.6.4

### Patch Changes

- 3d0034c: Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
- 3e69d97: PRI-1326 RuleCode evidence-compatibility remediation: fail-closed activation admission gate for the PRI-1324 evidence semantics (raw normalizedPath identity, paramsSummary fallback target proof, unverified call identity, hidden context reads), read-only evidence classification of validated rule artifacts in the compatibility read model (active AND historical; incomplete never masks as clean), operator-facing evidence section in `pd runtime compatibility-scan` and the console activation page, evidence-aware target-evidence adversarial replay matrix, and deterministic template path matching now gated on structured_path targetEvidence. Activation/promotion flow unchanged otherwise; no migration, no approval rewrite, no Shadow/Live expansion.

## 4.6.3

### Patch Changes

- 4204758: Fix OpenClaw fresh-install Service Host provisioning so missing plugin config is initialized, host-tool declarations are written before readiness validation, and DeepSeek defaults resolve to a catalog-supported model.

## 4.6.2

### Patch Changes

- 5f4952c: Update archived documentation references embedded in source comments, test fixtures, feature-flag descriptions, and operator-facing next-action text after legacy specs and fix reports moved under docs/archive.
- 0906c31: Keep malformed direct-path fallbacks reachable and align recovery composition probes with conservative history-completeness facts.

## 4.6.1

### Patch Changes

- 316a743: Preserve unproven call-identity and target-attribution evidence in RuleContext v2 instead of collapsing it into unsafe deterministic retry/target decisions.

## 4.6.0

### Minor Changes

- 67a1779: PRI-1319 evidence integrity hardening (SPEC v1.1): claim-aware admission gate with full check trail (additive optional admission_json fields; legacy confidence semantics and the 0.5 threshold unchanged; synthetic-only and lineage-only material now refused with dedicated reasons); OpenClaw session-binding claim verification and the governance trajectory reader can read the plugin's own user_turns/assistant_turns tables under the same consent gate (audit B-1/B-2); Stage A/B model inputs are persisted to runs.input_payload and the distiller/router outputs may carry optional parallel confidence dimensions; candidate internalize resolves split-pipeline lineage via the diag_router-<parent> fallback (real-pipeline defect: every MCP candidate was refused internalization).

### Patch Changes

- c748a69: PD Phase 1.5 evidence-infrastructure remediation (SPEC PD_PHASE_1_5 v1.0, 2026-11-29). Core: trajectory.db gains an additive `tool_calls.turn_id` column (the host's own turn identity — the same value as assistant_turns.run_id — giving an exact Turn→ToolCall join; legacy rows stay NULL and are never backfilled) and an immutable `environment_snapshots` table with an allow-listed writer `recordEnvironmentSnapshot` (secrets excluded by construction, payload bound by sha256, captureSchemaVersion pin). Host runtime: the shared after-tool-call handler persists turn_id from the host event context, captures one environment row per session via the new `afterToolCallEnvironment` option, converges the forward-evidence schema on every raw open path (production handler, governance admission), and exposes the capture facts to adapters. OpenClaw plugin: recordToolCall carries the event runId as turnId with a local additive-column guard. PD-Lab: the admission probe now declares the snapshot fidelity contract (pd-lab-snapshot.v1 manifest with FULL_FIDELITY/DB_ONLY modes, component digest binding, state.db verification, FULL_FIDELITY blob payload verification with honest integrity downgrade instead of silent pass), computes the report state model (executionStatus/admissionStatus/integrityStatus/authorizationStatus/redactionStatus/pathResults) with `ok` as an honest admission aggregate instead of a hardcoded true, verifies D6 decisions as structured owner-decision records (decisionId/purpose/validity window/approvalEvidence + git-protected revocation registry) with per-case grants bound to the dataset-level decision, recursively scans every dataset string leaf for redaction markers, reports a missing sessions row as a structured SOURCE_GAP instead of a silent skip, refuses a non-redacted dataset with neither --d6-decision nor --fixture at the entry, and discloses PIPELINE_REPLAY-READY-with-preview-only-outputs as a limitation; snapshot-and-discover emits the snapshot manifest at capture time and the A/B arm materializer initializes BOTH databases from the same controlled snapshot (HISTORICAL_REPLAY) instead of leaving state.db empty.
- 1b50814: P0 consent re-audit remediation (Fix-A..H, 2026-11-29). OpenClaw: conversation body capture now requires BOTH the host flag (exactly true) and a granted consent ledger record through one fail-closed authority; the import-time allowConversationAccess auto-grant is removed. pd-cli gains `pd openclaw setup` (--accept/--decline/--show-disclosure) to record/revoke the OpenClaw consent ledger, and decline triggers the immediate source-revocation sweep, whose report now covers the newly swept trajectory turn rows, blob files, signal_confirmations excerpts, and per-host skipped steps (host-runtime Fix-E r2: file-first blob deletion, containment-checked refs, NOT NULL-safe assistant purge). Installer: legacy-worker process scan retries three times with a 60s PowerShell timeout, tokenizes command lines per Windows argv quoting rules before the bounded-marker check, recognizes --once/--status/--readiness as bounded invocations, persists scan evidence on pending provisioning records, and keeps an injected process-table failure fail-closed. Diagnostician pipeline (core): the one-shot stage budget is clamped to the remaining parent budget, and the router stage receives its own 1.5× budget with the parent budget re-derived as the sum of stage needs — fixing the deterministic router under-timeout observed in the 2026-11-29 real-pipeline acceptance.

## 4.5.1

### Patch Changes

- e302023: PRI-1299 Phase 1: unify evaluator repair task creation behind the core `createRepairTask` authority. host-runtime and pd-cli repair seeders now share the same RepairSuccessorIdentity adjudication, exact payload/channel checks, lineage proof, CAS backfill, atomic insert, and UNIQUE-race re-arbitration instead of maintaining parallel creation implementations. R1/R2 identities remain distinct, same-identity repairs are adopted only when their complete persisted identity matches, malformed or conflicting repairs fail closed, and `repairTaskRole: repair_artificer` records the OD-8 dual-role transition durably rather than relying on implicit `taskKind` inference.

## 4.5.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- 012adba: Repair task lineage validation + CAS backfill uplifted into `@principles/core` (PRI-1300). The new `validateAndBackfillRepairLineage` (@principles/core `./runtime` export, admitted) is the ONE write-side implementation of repair-lineage verification + missing parent/correlation backfill: it composes the existing `verifyRepairTaskIdentity` read-only authority with the six-precondition snapshot CAS (diagnosticJson + status/attemptCount/maxAttempts/leaseOwner/leaseExpiresAt/leaseGeneration) and returns a structured discriminated union instead of throwing host-shaped errors. The two evaluator repair seeders (host-runtime consumer governance + pd-cli rulehost pipeline runner) and the orchestrator `REOPEN_SOURCE_EVALUATOR` completion branch now share this single implementation — the per-host copies of hydrate + mergePITaskMetadata + full-snapshot CAS that drifted in parallel are deleted. The enumerated external contract is unchanged: host error string literals, throw/return shapes, terminal-status reuse refusal, telemetry/log lines, the CAS precondition set, and the zero-partial-write guarantee on concurrent modification are all preserved and pinned by the existing host/orchestrator suites plus new real-sqlite core tests. One deliberate hardening is review-visible: lineage backfill now replaces only the `pi_metadata` envelope and preserves unrelated root diagnostic keys (for example runner retry/validator evidence) instead of rebuilding the whole `diagnosticJson` document and silently dropping those keys.
- a7a3479: PRI-1301 (SPEC-PD-PIPELINE-SPINE-001 follow-through): executor module separation + rollout revision-target dedup — pure move + deduplication, zero behavior change.
  
  A — `executeSelectedInternalizationTask` and its typed input/output union move verbatim from `internalization-consumer-cycle.ts` into the new host-runtime module `internalization-task-executor.ts`. The consumer cycle keeps task selection/scheduling/per-kind runtime-profile resolution/adapter-L2 routing/preflight/input assembly/successor commit/recovery sweep/reconciliation; the six Peer Runner constructions now live in the executor module alone. The package public API is symbol-for-symbol unchanged — the executor entries re-export from the new module while cycle entries stay sourced from the cycle module (verified: identical export symbol set in dist/index.d.ts; only the internal re-export paths differ). The SPEC §3.5.2 construction-point whitelist guard tracks the new module (sole-constructor pin moved with equal strength, plus a zero-construction contract on the cycle file by non-whitelisting).
  
  B — the rollout reviewer's private `resolveRevisionTarget` copy is deleted; `handleRevisionRouting` now calls the shared `resolveRolloutRevisionTarget` (revision-reopen.ts) through the bound `stateManager.getTask` — the same single source the Owner revise_once route already consumes (owner-resolution-service). The two implementations were verified line-by-line equivalent before removal. Review evidence showed the private runner copy's optional `viaArtifactId` annotation was dead speculative API: git history proves no implementation has assigned it since its introduction (c41e91032), no `viaArtifactId:` object literal exists in any commit, and no production consumer reads the persisted payload field back into routing. The field is therefore not widened into the public shared `RolloutRevisionTarget` contract; the runner now records/passes the rollout task id directly, exactly as the fallback always evaluated. Regression tests pin the observable status quo (`rollout-revision-routing-convergence.test.ts`: exact two-field resolution results; persisted rolloutRevisionPayload.sourceArtifactId === rollout taskId; exact `rollout_revision_routed` telemetry payload; exact `rollout_revision_target_unresolved` payload; cross-route same-target parity) plus a new Owner-route end-to-end revise_once test on a rollout task. Error strings, telemetry events and routing semantics are unchanged; any future correction of the misleading persisted `sourceArtifactId` semantics must update those pins explicitly, never silently.

## 4.4.1

### Patch Changes

- a0a390e: Pipeline Spine Phase 2B/3 (PRI-1293): ONE single-step runner executor and ONE authoritative PeerRunnerKind correlation lineage. `executeSelectedInternalizationTask` (@principles/host-runtime, SPEC-authorized new export, re-exported by the existing consumer-cycle barrel star) extracts in place the six Peer Runner constructions from the consumer cycle and collapses the six hand-rolled branches in `pd runtime internalization run-once`; hosts keep their own entry facts (adapter/L2 routing, Owner-evidence preflight, workspace-scoped evaluator telemetry, gateDeps provenance) as typed discriminated-union inputs, and the scribe/artificer/evaluator ledger identity wiring is assembled once from (workspaceDir, stateManager) instead of three inline copies per entry. `rulehost-pipeline-runner` stays an independent synchronous adversarial operator (whitelisted). Four construction-point whitelists (diagnostician runners, internalization peer runners, PainSignalBridge, PainToPrincipleService) land in architecture-regression with multiline-tolerant scans, positive non-vacuity pins and file:line violation messages.
  
  Phase 3 fail-closes PeerRunnerKind lineage: `resolveAuthoritativeCorrelationId` (core-internal `correlation-lineage.ts`, reached cross-package only through a read-only static on `InternalizationOrchestrator`) walks parentTaskId only (10-edge bound, visited-set cycle detection, dangling-parent refusal), requires chain-wide trimmed correlationId consistency, cross-checks the root dreamer's two independent persisted identities (taskId-derived vs seed candidateId — A/A passes, A/B refuses `conflicting_root_identity_sources`, single-side adopts, both-blind refuses), and never accepts a descendant claim without root-side corroboration. The gate is wired at the single write authorities: commitNextTaskProposal ADVANCE (new structured `lineage_refused` decision — zero successor creation), the reopen core shared by Owner revise_once / rollout needs_revision / repair-complete reopen / revision cascade (structured `lineage_refused:<reason>` refusal before any mutation, historical chains safely backfill the recovered id into the same atomic write), the source-correction CAS reopen, and both evaluator repair seeders (host-runtime governance + pd-cli rulehost), which now persist correlationId + parentTaskId=sourceEvaluatorTaskId on repair tasks so repair chains prove back to their root dreamer and the next evaluator inherits the same id through the existing metadata machinery. DiagnosticianStageKind subtasks keep their parentTaskId + dependencyTaskIds semantics — no correlationId gate. Diagnostician chain behaviors, MVP core-loop invariants, deterministic repair ids, causeId idempotency and lease/recovery mechanics are unchanged and pinned by the existing suites plus new unit/integration/parity tests (12 mandated lineage cases through real stores).

## 4.4.0

### Minor Changes

- e4f4337: PRI-1276 (B2) — OpenClaw 正常入口身份与回执兜底
  
  - Core：`recoverTaskIdentityFromReceipt` 的 `hostKind` 联合类型纳入 `'openclaw'`（共享 CAS 恢复权威，OpenClaw 指定回执领地 `host_session_claim_empty` 已在既有白名单）。
  - openclaw-plugin：新增 `after_tool_call` 结构化回执兜底（`hooks/pain-receipt-fallback.ts`）。真实探针确认的 OpenClaw 自有 envelope（单层编码 + `details.mcpServer` 交叉验证 + 精确工具名门 `pd-recall__pd_submit_pain`），身份取事件 ctx `sessionId` 与执行上下文 `toolCallId`；按事件重读 `host_identity_minimal_metadata` 授权；fail-open + 单行 ids-only 结构化诊断；经 Core CAS 恢复原 Task，不产生第二条 Pain/Task。
  - `PluginHookAfterToolCallEvent` 本地镜像补齐宿主真实字段（`params`/`runId`/`toolCallId`）。
  - pd-mcp-server：MCP 写入超时的 reconciled/submitted 与 `submit_unconfirmed` 回执保留原请求已判定的 `sessionAssociation`；缺失 association 的回执仍 fail-closed，`submit_unconfirmed` 仍需精确 ID 读回。
  - 真实隔离安装 E2E（OpenClaw 2026.11.5）：场景 B（缺失 `_meta` → 合法 unbound → 事件回执 → CAS 恢复原 Task，SQLite 读回证据）与场景 D（授权关闭 → 零身份持久化 + blocked_by_consent 处置）PASS。安装版 runtime materializer 尚无 `_meta` 生产者（无插件可达扩展点），宿主级主路径标注不支持；上游补丁卡见 `docs/reports/PRI1276_OPENCLAW_HOST_IDENTITY_AUDIT_20261125.md` §10。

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

## 4.3.1

### Patch Changes

- c7b2856: On Windows, an update no longer opens a trail of terminal windows. The update
  runs in the bootstrap executor, which is started detached and therefore has no
  console; every console program it started without `windowsHide: true` got a
  new, visible terminal window. The installer now hides the console of every
  child process it starts (tar, `cmd /c npm`, the `pd` verification probes, the
  console probe, the environment probes), and `pd console open` hides the console
  of the Console server and of the stale-console probes it runs — that server
  window used to stay open until the server was killed. An interactive
  `pd console open` in a terminal is unchanged: the server still shares that
  terminal.
  
  The OpenClaw plugin's tool probes (`pd capabilities`: rg, sg, fd, qmd,
  ast-grep, shellcheck) hide their console for the same reason — the host process
  they run in has no console on Windows.
  
  A fail-closed source guard (`scripts/lib/child-process-window-scan.mjs`) now
  runs in the test suites of the installer, the CLI, the plugin, the Console
  server and the Companion: a child_process call that does not hide its console,
  or that the scan cannot attribute, fails the suite.
- b99dc3d: Pipeline Spine Phase 1 (PRI-1291): fix the three verified pipeline breaks. D1 — `PainToPrincipleServiceOptions` is now a discriminated union on `asyncMode` (sync mode requires `sourceMaterialAuthorization` + `trajectoryTurnReader`), the sync bridge call forwards the authorization, and the three sync entry points (pd pain record --wait, OpenClaw hook, OpenClaw /pd-pain command) wire the workspace consent-ledger authorization and trajectory reader. D2 — `deviationAnchorToPainAnchor` single-tracks the anchor: the ingress/bridge write side derives the canonical `anchor`, the assembler recovers historical `deviationAnchor` rows and surfaces malformed ones in ambiguityNotes. D4 — `pd candidate internalize` gains the authority gate (dedup-first ordering, raw-kind validation, admission-document fail-closed, seed suppression, rule seeding window preserved) and both automatic seed entries (`diagnose`, PainSignalBridge) refuse invalid RAW kinds with zero seeding; `validateRecommendationKind` is exported from the runtime barrel with admission records.
  
  Owner recovery and bridge lifecycle: preserve persisted Owner parks during failed automatic retries, and give each production bridge acquisition an explicit release scope. Workspace retirement drains active borrowers and pending constructors before closing SQLite resources.

## 4.3.0

### Minor Changes

- 3a3b142: PD Service Host Phase 4 (PRI-1282, SPEC-PD-SERVICE-HOST-001 §11 Phase 4 /
  §8.4 / §4): OpenClaw decoupling — the standalone OpenClaw worker, the
  Gateway ownership gate + quiesce protocol, and the §8.4 CAS transition
  primitive (phase attribution corrected: Phase 4 lands the minimal
  reusable primitive, Phase 5 reuses it for Codex/WorkBuddy).
  
  @principles/install-layout (minor) — the §8.4 state-machine WRITE half the
  schema deferred: `transitionWorkspaceBackgroundExecution` (six legal
  transitions: begin/abort/complete_handover, begin/complete/abort_rollback)
  under a cross-process directory lock (O_EXCL + owner metadata + TTL
  quarantine reclaim) with in-lock monotonic-generation fencing,
  operationId idempotency (same-op replay no-op, foreign-op
  `operation_in_progress`), atomic rename landing, unknown top-level field
  preservation, and legacy single-key migration in the same write;
  `readWorkspaceBackgroundOwnership` — the single fail-closed read
  projection shared by the Gateway gate, the openclaw worker gate and the
  handover/rollback commands; `withInstallManifestWriteLock` for whole-file
  writers (ERR-168).
  
  principles-disciple (minor) — new `./openclaw-worker` subpath export: the
  bounded OpenClaw workspace worker cycle reusing the SHARED consumer cycle
  + diagnostician with the SAME OpenClaw host facts the Gateway injects
  (catalog/semantics/hostKinds pinned by a runtime parity test; the only
  intentional difference is attribution `service-host-worker`), worker
  liveness evidence (`.state/openclaw-worker-liveness.json`, codex pattern),
  PD_INVOCATION_SOURCE/PD_INVOCATION_ID attribution, declaration
  refresh+validation, the §8.4 ownership gate (only `service_host_owned` is
  consumable; unreadable marker fails closed — manual invocation can never
  double-consume a Gateway-owned workspace) and the no-consume readiness
  self-check. Gateway InternalizationAutoConsumerService: §8.4 marker gate
  at service-start, per-tick AND post-cycle (a handover opened mid-cycle is
  observed the moment the cycle ends); quiesce protocol with the persisted
  `pd.gateway-quiesce.v1` acknowledgment (bound to operationId+generation,
  bounded in-flight wait, honest `in_flight_timeout`); the parked timer slot
  degrades into a slow ownership watch that re-arms consumption when the
  marker returns to legacy_owned — rollback needs no Gateway restart.
  
  @principles/host-runtime (minor) — `collectWorkspaceCredentialEnvNames`:
  one collector for the credential env NAMES a workspace's runtime profiles
  reference (Service Host allowlist since Phase 2; OpenClaw worker readiness
  now) — names only, values never pass through.
  
  @principles/pd-cli (minor) — `pd openclaw worker --once|--readiness
  --json --workspace <dir>` (lazy plugin-subpath import; NO continuous mode
  — the OS scheduler owns triggering); `pd service handover|rollback` §8.4
  orchestration (openclaw binding verification → atomic begin_handover with
  workspace registration → active-release readiness probe → gateway
  quiesce-ack wait bound to operationId+generation → single CAS flip →
  first real worker cycle → write-once operationId-keyed evidence; verify-
  only crash continuation; `--abort`/`--resume`); managed dispatch host set
  adds openclaw (`MANAGED_WORKER_HOST_KINDS`) while Phase 2 shadow stays
  codex|workbuddy (`--shadow --host openclaw` still refused); managed
  status record `hostKind` widens additively (still `pd.service-run-status.v1`).
  
  create-principles-disciple (minor) — install.json writers join the
  ownership CAS lock discipline (ERR-168): the installer's
  `writeInstallManifest` and the update side's `writeInstallConfig` /
  `mergeIntoInstallJson` run their read-modify-save under the same physical
  lock as the §8.4 transition primitive, failing loud instead of silently
  clobbering `backgroundExecutions` records. Against an older registry-
  resolved @principles/install-layout (the pre-cohort release window) the
  lock export is feature-detected and the pre-PR unlocked write behavior is
  kept for that window only.
  
  Adaptive timer decision: V1 fixed 120s OS period (no persisted Gateway
  counters, no timer service) — quantified comparison and disclosed
  semantic changes in
  `docs/reports/PD_SERVICE_HOST_PHASE4_SCHEDULING_COMPARISON.md` (normal and
  sparse loads comparable; burst drain ~2x slower, bounded; zero lost
  tasks; failure-backoff ladder semantics disclosed). manifest
  `workspaceBindings` is NOT implemented — host-binding authority stays
  with the existing dual sources (manifest + validated claims); handover
  registers the workspace through the existing atomic merge path.

## 4.2.1

### Patch Changes

- 2e91fdf: B-class automatic Pain submission authorization + Service Host handover safety (Pain Ingress SPEC §9.6 / Service Host SPEC §8.4).
  
  - New quiet flag `automatic_pain_submission` (default off, per-Workspace `.pd/config.yaml` `features:`) is the independent Owner authorization for automatic_hook Pain submissions — deliberately distinct from `signal_collector` and `internalization_auto_consumer`.
  - Gates: SignalCollectorHost suppresses STRONG routing, Stage-2 LLM enqueue/invocation and batch confirmation while unauthorized; `emitPainDetectedEvent` degrades unauthorized automatic submissions to observation-only; `runPendingDiagnosticianOnce` skips persisted `automatic_hook` candidates; `pd pain retry` refuses `automatic_hook` dead-letter replays.
  - Companion Supervisor reads manifest `backgroundExecutions`: `handover_preparing`/`rollback_pending`/`service_host_owned` forbid legacy worker start/restart (running workers drain+stop; restarts cannot resurrect); stable `legacy_owned` re-allows.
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
- 2e91fdf: Workspace 归属发现补齐 OpenClaw 自身持久化绑定：`collectHostWorkspaceClaims` 现在同样读取 `<openclawHome>/extensions/principles-disciple/mcp-binding.json`，且只有经 `validateMcpBinding` 全量校验（host/schemaVersion/workspaceDir/runtimeDir/canonical serverEntry）的 binding 才能形成 workspace claim；launcher.cjs 同步同一严格规则与新增 OpenClaw 绑定源。install manifest 新增可选 `backgroundExecution` 所有权记录（state/effectiveOwner/generation/operationId/previousOwner/targetOwner/updatedAt），解析 fail-closed，为 SPEC-PD-SERVICE-HOST-001 §8.4 CAS 所有权契约的 schema 支撑。
- 2e91fdf: Workspace 所有权记录升级为逐 Workspace 独立表达：`InstallManifest.backgroundExecutions` 为以 canonical workspaceDir 为 key 的 `BackgroundExecutionRecord` 映射（替换单数 `backgroundExecution`），含 per-state 语义校验（handover_preparing/rollback_pending 必须 operationId+正确的 previous/target、generation ≥ 1；legacy_owned/service_host_owned 禁止携带交接字段）；旧单记录仅在 `workspaces.length === 1` 时迁移，多 Workspace 歧义 fail-closed；新增 `setInstallManifestBackgroundExecution` 单键写入器。Pain Ingress 收紧 `automatic_hook` 信任边界：已绑定宿主报告的来源必须落在宿主来源词汇表（codex: `codex:*`；workbuddy: `workbuddy:*`；openclaw: `after_tool_call`），不可信来源降级 `observation_only`（`untrusted_automatic_source`），不再产生 LLM/Task。

## 4.2.0

### Minor Changes

- 5f2378d: Principle Context Batch 1（PRI-1269，Owner 2026-11-17 授权）：CURRENT_FOCUS 由 Agent 工作记忆文件转型为 Owner 手动维护的 Principle Context 来源文件（只读）。退役 prompt 路径的自动恢复/自动压缩/历史版本注入/工作记忆注入与 compaction 工作记忆写入；`/pd-focus compress` 退役，`status` 改为文件事实（存在性/大小/行数/更新时间），`rollback` 改为原始字节恢复（先备份当前原始字节，不改写换行/BOM、不追加版本或状态文本）；`/pd-init` 改为访谈并输出三节草案（不写文件）；普通 OpenClaw Prompt 启动不再创建 CURRENT_FOCUS.md（模板移除）；`projectFocus` 旧配置保留加载兼容但不再产生任何读取或注入行为（标记 deprecated）。
  
  **Breaking（@principles/core）**：`@principles/core` 根导出与 `@principles/core/prompt-builder` 子路径移除已退役的工作记忆/压缩符号（`compressFocusContent`、`parseWorkingMemorySection`、`workingMemoryToInjection`、`mergeWorkingMemory`、`extractSummary`、`extractMilestones`、`validateCurrentFocus`、`cleanupStaleInfoPure`、`DEFAULT_FOCUS_COMPRESSION_OPTIONS`、`extractDescription`、`extractProblems`、`extractNextActions`、`deduplicateArtifacts` 及类型 `FileArtifact` / `WorkingMemorySnapshot` / `FocusCompressionOptions` / `FocusCompressionResult`）；仅保留 `extractVersion` / `extractDate` 两个展示辅助函数。这些符号随其唯一生产消费者（openclaw-plugin focus 链路）一并退役，无内部调用者残留。

### Patch Changes

- d3f3dbb: OKR 旧功能残留清理（与 PR#2698 Principle Context Batch 1+2 零冲突）：删除 openclaw-plugin 的 OKR 周任务死模板种子 `templates/workspace/okr/WEEK_TASKS.json` 与 `TASK_CHANGES.jsonl`（全仓库无任何代码读写，仅 2026-W11 陈旧种子）；删除 `PD_FILES.WEEK_STATE` / path-resolver pathMap `WEEK_STATE` 死标识符（零消费者）；删除 2026-03 OKR 历史测试归档脚本 4 个（docs/archive/tests-2026-03/scripts）；修正架构文档过期 OKR 行（`/pd-manage-okr` 幽灵命令行、"OKR context" 注入描述、tests README 旧话术）。`memory/okr/` 目录名与 `CURRENT_FOCUS.md`（Principle Context 规范载体）不受影响，由 PRI-1269（PR#2698）管辖。
- 95086f9: fix(openclaw-plugin): RuleCode evaluation child now hands its vm context only a JSON string and builds the call input and helpers inside the context, so rule code can no longer reach the child's `process` through `helpers.constructor.constructor`.
- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。
- 09cba00: workspace 归属判定纳入宿主正式声明与 payload 绑定（PRI-1247 复验重开）：默认目录之外，`~/.openclaw/principles-disciple.json` 声明的非默认工作区、Codex PLUGIN_DATA 与 WorkBuddy marketplace 的 mcp-binding.json 绑定同样构成归属；launcher/pd-setup/安装器健康检查/`pd health`/Codex 工作区解析复用同一判定（按最终目录身份比较 junction/大小写），错绑在工具可用前被拒，修复 Codex 安装时不再选中他宿主声明的工作区（launcher 三副本随发）。同批：`pd candidate internalize` 写入口复用准入写门并在领取（wakeOnce）拦截未准入旧任务（PRI-1267）；入队写失败返回单一结构化 JSON 回执（PRI-1268）；链路追踪区分候选被拒/待审/已准入/真实存储失败，拒绝场景不再建议注定被拒的 internalize 命令（PRI-1263）。
  
  评审轮整改（2026-11-18）：跨宿主显式安装重定向到 Codex 自有默认工作区时先创建该目录（原先仅 `--host all` 非显式路径创建，重定向写出指向缺失目录的绑定后被自身健康检查判失败）；internalize 准入门自身写失败同样返回结构化 write_failed；`--dry-run` 预览以同一评估语义计算结论但不落盘（预览零写入，cli-4）；复用待审（admitted+awaiting_owner）在链路追踪中优先呈现为待 Owner 审查而非误报账目写失败。
  
  评审二轮整改（2026-11-18）：工作区声明改从宿主实际配置根读取——共享收集器、安装器 fallback 与 pd-setup 归属检查统一改用 `openclawHome`（即 launcher 依 `OPENCLAW_STATE_DIR`/`OPENCLAW_HOME` 解析的同一根），默认根声明在实际根被覆盖时不再被误用，消除"安装器放行、launcher 拒绝"的两侧分歧；Codex 工作区物化限定在本次安装目标或刷新目标含 Codex 的运行，物化失败归入 Codex 自身的安装/刷新结果而不再越过宿主错误隔离中止整体安装（仅安装 OpenClaw 且 Codex 目录不可写的形态已回归覆盖）。

## 4.1.8

### Patch Changes

- 9259474: Fix two Codex MCP binding defects:
  
  - PRI-1247: Codex install/update/repair now defaults to Codex's own workspace instead of the OpenClaw-oriented detection result (an explicit `--workspace` still wins). A binding that points at another PD host's owned default workspace is treated as a cross-host misbinding by the launcher, the installer health check and `pd health`; `pd mcp probe` now reports the workspace the binding actually serves and refuses an explicit target the binding does not serve.
  - PRI-1248: the launcher binding is also written to the host-persistent PLUGIN_DATA location, which the launcher and health checks read first. A same-version cache rebuild, a version upgrade through the supported update chain, or a cold start no longer loses the binding; the payload-local copy remains as the legacy fallback (PRI-1183 repair path preserved).

## 4.1.7

### Patch Changes

- 11b6859: Dependency bump: commander 12.1.0 -> 15.1.0 in `packages/openclaw-plugin` (declared runtime dependency; the plugin source never imports it, so no commander API is used and no 12.x -> 15.x code migration applies). The root lockfile is synced to the new range. `create-principles-disciple` is declared because the installer must ship in the same cohort as a `principles-disciple` release (C4).

## 4.1.6

### Patch Changes

- 592f50b: Ledger 写入安全与候选生命周期整改（PRI-1243，修复 2026-11-11 生产重复原则族的根因：park 不持久化 + 写层零查重 + create 裁决零审计）。
  
  - **B1 Ledger 精确查重**：`addPrincipleToLedger` 在写入锁内做确定性查重（NFKC 等价折叠 + 空白折叠 + 标点保留 + 不折叠大小写；SHA-256 首比 + 规范化文本复比；仅对 candidate/probation/active）。命中不建新条目、返回既有原则；intake 将候选解析到既有原则并在锁外经 `appendReuseEvidence` 审计（`ai_owner/exact-dedupe-guard`），审计失败则整个 intake 失败（候选保持 pending）。并发写同一文本恰注册一条（跨进程测试）。
  - **P2-01 并发查重自我证据区分**：适配器在锁内以存活原则的 `derivedFromPainIds` 判定归属（`exactDedupResolution.survivorAlreadyDerivedFromThisCandidate`）——同一候选的并发/重试写落到自己的原则上是幂等重放（绝不给自己追加 reuseEvidence），不同候选命中才是需要审计的复用；跨进程子进程 + 起跑栅栏验证。
  - **B2 持久化 Reuse Park + 自动幂等 + Owner 解除审计**：自动路径的 reuse park 统一由 intake service 持久化到候选 admission processing（`awaiting_owner/reuse_pending_owner`，唯一业务真源，telemetry 仅观察）。自动 intake 对已 park 候选直接重放既有 park（不重评 LLM、不写 Ledger、不改状态；同进程/重启/门禁关闭后均生效）。
  - **P1-01 可恢复 Owner 决策生命周期**：`pd candidate review --decide` 改为三阶段——Phase A 持久化类型化决策意图（admission `ownerDecisions`，`executionStatus: pending`，稳定 decisionId，park 不清除；同一裁决重跑=resume，不同裁决仅在旧意图可证未执行时允许 supersede）；Phase B 经 intake 的持久化决策执行通道执行（锁内复验记录、INV-R08 对当前提案复验、appendReuseEvidence 幂等且携带 decisionId）；Phase C 单事务写齐 applied + 解除审计（`reuse-park-release@1`）+ processing complete。每个崩溃窗口（意图后/证据后/Ledger 后/完成响应丢失）重跑同一裁决即恢复，Owner 无需重新选择；自动路径遇 pending 决策一律拒绝（`owner_decision_pending`，不覆盖）。
  - **P1-02 候选级跨进程协调锁**：锁原语抽为 core 内部模块 `ledger-file-lock.ts`（公共导出面不变）；文件适配器提供 `withCandidateCoordination`（`<stateDir>/candidate-coordination/` 按候选隔离，O_EXCL + PID 存活清理，候选锁→Ledger 锁固定顺序，锁内禁 LLM/网络）。intake 的 re-check→write 竞态窗口（含 park 创建）全部收进锁内闭合：并发双 intake 恰一写入、评估期间对方 park 则锁内拒绝、死持有者可回收、活持有者 fail-loud 不绕过。
  - **P1-03 Park 优先级与通道收紧**：裸 `reuseDecision` 回调不再豁免 park（注入回调≠Owner 授权，仅持久化 pending 决策可跨 park）；Bridge 全分支复核——pending 决策候选不消费、不种子、不 complete，经 reuseReviewRequired 通道上报并给出 resume nextAction；种子抑制守卫新增 `owner_decision_pending` 维度。
  - **B2.5 已解析候选种子拦截**：`reuse_selected`、`deduplicatedAgainst`、已 park、pending 决策候选不再创建独立 Dreamer 学习链（diagnose 种子循环、Bridge 种子循环、review --decide create 种子、backfill 任务创建统一共享守卫，基于持久化事实判定；读失败按 Rule 4 姿态 fail-open 且可观察）。正常新原则照常种子（负控制）。
  - **P2-02 Bootstrap 迁移使用存活 ID**：T-NN 迁移改用 `addPrincipleToLedger` 返回的存活者——命中同文本既有原则时训练行按 legacy 形态要求（key===principleId）重键到 canonical id 并保留全部训练数据（多重汇聚显式合并计数并告警，绝不静默丢行），选择按 canonical 去重；重跑幂等；不再出现 `Principle T-NN not found in ledger tree`。
  - **B1 审计 painId 回退**：pain 诊断持久化是开关量（`pain_diagnosis_persistence`），关闭的工作区里查重审计原本必然失败——Bridge 现将其权威 pain 上下文作为 `painIdHint` 回退传入（存储行优先），修复了 codex-adapter workspace-worker 积压测试所确定性复现的整周期退化。
  
  Rule 2（uncertain→create）与 Rule 4（unavailable→create）策略未改；无新数据库、无新 Schema、无新 Feature Flag；存量 admission 文档零迁移（`ownerDecisions` 为可选字段，旧文档照常解析）。

## 4.1.5

### Patch Changes

- 94591ce: Intent 有效章节可信边界：模板/空章节不再作为战略证据，`confirm_drift` 只能解决普通战略取舍
  
  - `intent-doc` / `intent-snapshot` 新增确定性章节分类（`authored` / `placeholder` / `missing`），历史快照按同一规则重新识别；`filterIntentSnapshotSections` 不再在“声明全部无效”时回退完整快照。
  - Stage A 只保留 authored 章节支撑的 `intentTension`；无快照（flag 关闭或模板-only）时清除模型自报的 `intentSnapshot` 与 `intentTension`，模板-only 归类为 `not_configured` 且不持久化快照。
  - `intent_engineering` 关闭时不再注入历史快照，已持久化记录保留，重新开启后同一任务复用原快照；Dreamer / Philosopher / Scribe 三个 Runner 各自剥离战略字段（`runtime-internalization run-once` 同步传入 effective config）。
  - 审批门禁按冲突类型判定：`why` / `desired_outcome` / `current_strategic_focus` 可由有效 `confirm_drift` 覆盖；`non_negotiables` / `stop_escalation` / Core Principle 冲突一律阻断。决策章节优先读取 `related_intent_fields_snapshot`。
  - 持久化 V2 必须先自证一致才进入状态判定：以 `maxConflictStatus(conflicts)` 为唯一聚合口径，`conflictStatus` 与其冲突清单不一致（含 `confirmed` 但无冲突元素、`potential` 但清单为空、`none` 却列出冲突）一律阻断为 `conflict_status_mismatch`；冲突目标必须可定位（`owner_intent` → 五个 INTENT 章节之一，`core_principle` → 已注册原则 id），否则阻断为 `unlocatable_conflict`。这两类都不能用 `confirm_drift` 修复。
  - Prompt Hook 只注入 Owner 撰写章节；`strategicPerspective` 明确为 advisory；Evaluator 继续只消费 IntentContract V1。

## 4.1.4

### Patch Changes

- f671c65: 让「哪些 pd 命令真的在被使用」第一次可以被回答，并堵住技能文档与真实命令树的漂移。
  
  - 记录：`pd` 进程入口新增一次调用记录（`cli_invocation`），写入 `<workspace>/.pd/telemetry/critical-events.jsonl` —— 该 sink 不轮转；`.pd/logs/events_*.jsonl` 7 天即删，无法承载趋势。记录失败被完全吞掉，绝不改变命令退出码；退出码无法确定时写 `UNKNOWN` 而不是 `0`。
  - 只读不破约：记录器只追加到 `pd runtime init` 已引导的 sink，绝不创建目录或文件 —— **未初始化**的工作区里，`pd pain recall` 这类只读命令仍让工作区逐字节不变。sink 已存在时会追加一行 `cli_invocation`（这是记录功能本身；命令 stdout 与退出码不受影响）。pain-recall golden 契约比较的是其 fixture 内既有文件的哈希与该 fixture 不新增文件/目录，而 fixture **不含 sink**，所以该契约不覆盖「已有 sink」的情形；另在 `cli-invocation-recording.production.test.ts` 增加了该情形的独立 characterization 测试，未放宽 golden 断言。
  - 来源：`PD_INVOCATION_SOURCE` 只在真实 spawn 点设置（console / companion / installer / plugin-script），缺省为 `human`。技能侧目前没有包装器会 spawn `pd`，因此没有 `agent-skill` 采集点 —— 不为打点改造调用协议。
  - 读取：新增只读命令 `pd runtime usage report --days N`，按命令 × 来源输出计数与退出码分布，并把无法解析的行、窗口外记录、缺失字段分别计入 coverage 与 `UNKNOWN` 桶（不静默丢弃、不当成 0）。
  - 漂移：用 `buildPdProgram()` 解析真实命令树，递归扫描全部语言模板 / pd-skills 单一源 / codex / workbuddy 技能树中的 `pd ...` 引用。首次全量扫描（24 个文档、114 处引用）发现 6 个投递文件与 core 三处 `nextAction` 引导了一个从未注册的命令 `pd principle list`。修法为改文档与引导（改为从工作区账本 `.state/principle_training_state.json` 的 `_tree.principles` 读取），不新增对外命令面。
  - CI：技能投递文件变更此前只触发 installer scope，契约测试不会运行；现在同时激活 `cli` scope，模板改动即触发该守卫。
- b0c5aad: Improve pipeline lease ownership, retry safety, and runtime observability.

## 4.1.3

### Patch Changes

- 523871d: Stage-2 纠正分类补必要行为事实（PD-BEHAVIOR-FIDELITY-001 Gate 3，PRI-1212）。
  
  - **上下文**：`buildLlmPrompt` 新增可选 `Stage2ConversationContext`（本会话前置 assistant 回合数、最近回合有界摘要、anchor 指向），由 OpenClaw 宿主从既有 Trajectory 读取；读不到时明确标注"不可用"，绝不当成"没有"。日志区分 `no_trajectory_writer`、`no_assistant_turn_context_reader` 与读取异常，线上可分辨"宿主没有轨迹"和"正常首条消息"。未新增语义分类服务，未使用关键词黑名单。
  - **有界读取**：OpenClaw 侧新增 `TrajectoryDatabase.getAssistantTurnContext`（count + 最近 N 条 sanitized 摘要 + 可选 anchor，走既有 `session_id` 索引），不再在 `before_prompt_build` 同步栈上为每条候选消息读取整个会话（含 `raw_text`）的 assistant 回合。
  - **判定纪律**：correction 必须能指认具体前置 AI 行为；本会话无前置行为时，只有消息本身明确回指此前 AI 行为（跨会话延续）才可判 correction；执行指令/授权/压制确认本身不是纠正；用户撤回自己的要求不是纠正；confidence 必须反映证据强度。
  - **置信度门**：宿主确认本会话无前置 assistant 行为时，correction 需 ≥ 0.9，否则保持 `pending_low_confidence`；未知（null）路径维持原契约，避免影响 Codex/WorkBuddy 等无会话快照的调用方。
  - **pending 不丢弃**：LLM 已表态（低置信度、结果不可用、分类器抛错）的零关键词 discovery 候选现在也进入既有 `signal_confirmations` 批量确认队列——它们已经消费过 discovery 配额，丢弃等于把"保持 pending"变成"删除真纠正"。没有 LLM 的降级路径仍维持原过滤，且所有未入队分支写 `SIGNAL_CONFIRMATION_NOT_QUEUED` 与具体原因，不再出现"日志说已入队、实际被丢弃"。
  - **已知残余（未在本轮关闭）**：批量确认路径不携带入队时的 `priorAssistantTurnCount`，仍使用 0.7 门槛。因此会话首条消息若命中歧义词入队，下一周期仍可能以 0.85 被批量准入。关闭它需要把会话事实持久化进 `signal_confirmations`（schema 变更），不在本次 patch 范围内。
  - **实测**（zai/glm-5.3-flash，R3 原样本 ×5）：修复前 2/5 语义误判为 correction、1/5 真正被准入；修复后 0/5 误判、0 准入。七类反例矩阵见实验报告。

## 4.1.2

### Patch Changes

- b0e1b0c: E2E Closure Round 3：实验隔离与归因缺陷收口（P0 安全 + P1 可运行性）。
  
  - **实验工作区隔离（P0）**：`CorrectionObserverService` / `TrajectoryService` / `PDTaskService` 在 `start()` 最前置 `assertExperimentWorkspaceIsolation`，拒绝即 return（日志带 `reason=`）。新增 `declaredExperimentWorkspace()`：除"位于实验根内"外，还必须与显式声明的 canonical 工作区一致；新增 `workspace_missing` 与非存在目录、junction/realpath 越界的拒绝。生产模式（无 `PD_EXPERIMENT_ROOT`）行为不变。
  - **安装布局（P1）**：实验 canonical 布局复用既有 `collectLabModuleClosure` 从本轮源码物化 `console/lab`，修复 Examiner `503 examiner_lab_unavailable`；verify 阶段断言 payload 存在。
  - **CLI 健康（P1）**：`pd health` 新增 `resolveHealthHome()`：实验模式下无法解析 PD home 时改用空哨兵并在 MCP 段显式写入 `experiment_home_unresolved:*`；**生产模式保持历史 home 不变**，解析失败只补 `production_home_unresolved:*` 说明，不再让"MCP 未安装"顶替"home 解析失败"。
  - **跨轮纠正归因（P1）**：新增 `correction-anchor.ts`，纠正消息带回指时锚到最近一个"带写类工具调用"的 assistant turn；任一候选缺 `createdAt` 或无法确定时返回结构化 `unresolved`，不再默认最近一轮，也不会把缺时间戳的轮次当成执行轮。
  - **回归**：`experiment-workspace-isolation`、`correction-anchor`、`health`/`health-mcp`、`experiment-install-layout` 定向测试全绿；真实 launcher MCP 越界 exit 1；实验环境 `pd health` 输出 0 条生产路径。
- f62d43a: OG-4：为 **Codex / OpenClaw / WorkBuddy 三宿主全部部署**在生产 MCP 入口注册 `pd_submit_pain`（Owner 2026-11-13 授权，记录见 `docs/implementation-reports/PD-MCP-GATE3-OWNER-DECISION-CARD.md` §〇 r5 + r6；r6 把 r5 的 WorkBuddy 单宿主范围扩展为三宿主）。
  
  - **接线**：`pd-mcp-server/src/index.ts` 在装配层对任一**已知** `PD_MCP_HOST`（codex / openclaw / workbuddy）显式传入 `enableSubmitTool: true` 与 `callSubmitCapability`；host 标记**缺失**时保持 recall-only，**存在但未知**时启动失败（`host_invalid`，exit 1）。`server.ts` 的默认 gate 保持 `false`，不引入 env var / feature flag，OG-4 安全边界未降级。
  - **config 绑定**：新增 `src/submit-assembly.ts`，复用 `host-runtime/pd-config` 的 `loadPdConfigForPlugin` 把 Core `submitPainCapability` 绑定到有效 `.pd/config.yaml`，并按启动绑定传入 `hostKind` 使各宿主记录可归因；config 校验失败时该宿主降级为 recall-only，日志只记固定原因码（`errors[].reason` 可能含绝对路径或 YAML 片段，禁止入日志），**绝不回落** `.state/workflows.yaml`（PRI-393）。`host-runtime` 新增 `./pd-config` 公共子路径导出，`pd-mcp-server` 新增 `@principles/host-runtime` 依赖；`bundle-plugin.mjs` 的 MCP staged 清单同步把该依赖改写为 `file:../host-runtime`，否则自包含发布构建会回退到 registry 解析。
  - **治理**：Codex PreToolUse matcher 扩展为 `Bash|apply_patch|pd_submit_pain`（事件可被观察到）；**tool-semantics 分类有意不登记**，三宿主均解析为 `other`。理由：`CanonicalKind` 是文件变更轴，`write` 会进入 `computeBehaviorFacts.writeCount` 并关闭 `other ⇒ facts incomplete` 的保守闸门，而该工具写账本、payload 无目标路径；OpenClaw `hooks/gate.ts:363-366` 只路由 write/bash/agent 三族，登记会造出 `hasHostTool` 为真却永不触发的假声明（PRI-741）。解析为 `other` 时 rule-context provider 挂起而非断言事实。待 `CanonicalKind` 支持非文件变更或实机取证后补登记。
  - **文档**：决策卡 r5 + r6 授权记录、SPEC §7.7 / TD §5.1.1 状态同步、`pd-mcp-server/README.md`、`2026-11-11-pain-submit-limited-rollout.md` 标记 SUPERSEDED。
  - **回归**：真实 stdio 进程用例断言三宿主 `tools/list` 均为 2 工具（`readOnlyHint:false`）、host 缺失时仍 1 工具；pd-mcp-server 全套、3 份 tool-semantics 契约、Codex hook matcher 契约、G4-1～G4-7 架构守卫全绿；eslint / tsc 0 错误。
  - **发布**：改动涉及 installer 分发的 runtime，installer 必须随版本列车发版，否则已安装机器拿不到新 MCP Server。生效还需重启各宿主会话（或 `/reload-plugins`）。
  - **已知既有红灯**：`mcp-binding-contract-parity.test.ts` 在 origin/main 上因 `758dd2f51 (#2614)` 新增 5 个 `experiment_*` launcher reason code 未同步契约声明而失败；该失败在主树旧基线复跑 40/40 通过，非本变更引入。
- fb2bcb1: RuleHost 决策内核收敛（PRI-1208）：共享门新增结构化 `evaluationFaults` 与 `evaluationStatus`，OpenClaw 适配层据此写入 `rulehost_unhealthy` / `rulehost_skipped` / `evaluation_failed`（此前这些事件在生产中没有产出）；删除无生产接线的 legacy RuleHost 路径与 `getRuleHost`。

## 4.1.1

### Patch Changes

- 758dd2f: Experiment isolation hardening for the real OpenClaw host E2E:
  
  - the MCP launcher refuses an experiment (`PD_EXPERIMENT_ROOT`) whose `PD_MCP_LOG_DIR` is missing or outside the root, and refuses a binding whose workspace is outside the root;
  - the experiment launcher pins `PD_MCP_LOG_DIR`, validates the OpenClaw profile's per-agent workspaces, and materializes a canonical `.pd/install.json` runtime layout under the experiment root (removing the `pd_cli_entry_missing` root cause);
  - the launcher's path canonicalization now handles not-yet-created directories (8.3 vs long path forms) instead of misclassifying them as outside the root;
  - prompt activation identity now requires the formal ledger UUID: the `principleDraft.title` fallback is gone, activation/artifact UUID mismatches refuse injection, and legacy title activations keep working as an explicitly marked `legacy_title` identity without creating new title-keyed receipts;
  - prompt/implementation/defer candidates are reported as `candidate_kind_not_ledger_eligible` (a type boundary), not `candidate_kind_invalid`, and Owner correction phrases from the real-host regression are ambiguous candidate discovery terms.

## 4.1.0

### Minor Changes

- a35c3a3: Score a replaceable Adaptive Activation with two independent judgments in the same single Decisions request: whether the incoming principle directly helps the user's next required step, and whether this turn can drop the Owner-listed outgoing principle while keeping the constraints the task still needs. PD selects only candidates that clear the existing `0.70` line on both, keeps the append question unchanged, and reports `replacement_unsafe` separately from "candidate not applicable". Protocol version moves to `v3-20261112` so old and new evidence cannot be mixed.

## 4.0.0

### Major Changes

- 3e1c29d: Allow one budget-safe Adaptive Activation replacement when the workspace explicitly lists the outgoing Owner-approved activation in `adaptiveActivation.replaceableActivationIds`. The selector compares the incoming and outgoing directives for the current task; missing permission, protected directives, or stale authorization preserve the Native prompt.
  
  **BREAKING — `@principles/host-runtime` (major).** The exported `AdaptivePriorityProvider` keeps its arity but not its third parameter type: `excludedByBudget: boolean` became `AdaptiveGapOptions` (`excludedByBudget` plus `replacementByActivationId`). The `selectNativeGap` callback of `buildActivePrinciplePromptContext` changed the same way, and `AdaptiveGapOptions` is a new barrel export. A boolean-typed implementation now receives an object at runtime — it type-checks as broken, and a silently accepted boolean would disable the replacement plan. Every in-repo host adapter (Codex, WorkBuddy, OpenClaw) moves in this PR; any external host integration that implements or calls the provider must adopt the object form. Semver: breaking public signature change → major (`docs/architecture/VERSIONING_AND_COMPATIBILITY.md` §2.2).
  
  **BREAKING — `principles-disciple` (major).** The exported `resolveOpenClawNativeGap(...)` helper forwards `AdaptiveGapOptions` as its third host-runtime argument instead of the former boolean. Plugin hooks (`before_prompt_build`) and every frozen wire literal are unchanged.
  
  Level rationale for the remaining packages: `@principles/core` is minor because it only adds the backward-compatible optional config field `adaptiveActivation.replaceableActivationIds` (an additive config schema extension); `create-principles-disciple` is patch because it only bundles the plugin payload and follows the same version pass (C4 assembly edge).

### Patch Changes

- 9bb9127: Adaptive Activation scores only missing principles that fit alongside the Native context. Select the strongest applicable candidate without a preset score gap, preserve Native order, and explain when no candidate fits or revalidation prevents assembly.
- 40a8181: 实验实例隔离与证据可信度整改：
  
  - P0-1 实验环境隔离改为 fail-fast：启动器显式覆盖继承的 `PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `OPENCLAW_WORKSPACE_DIR` 并固定 `OPENCLAW_STATE_DIR`、`OPENCLAW_CONFIG_PATH`、`OPENCLAW_PROFILE`、`XDG_CACHE_HOME`、`PD_EXPERIMENT_ROOT`；workspace 越出实验根或落在生产目录时拒绝启动。`PD_EXPERIMENT_ROOT` 存在时 hook / command resolver 与 AutoConsumer 对越界 workspace 直接失败，不再只记 warning 后写入生产 `state.db` / `trajectory.db`。生产实例行为不变。
  - P0-2 实验模式 owner identity 落在 `<PD_EXPERIMENT_ROOT>/.pd/owner.json`；环境变量身份生效时不再读取生产 `owner.json`。
  - P1-1 / P1-2 证据链不再把 task-only 记录硬编码为 `manual`，`#/pain` 展示真实来源、原始纠正文本与逐字 Assistant 输出。
  - P1-3 diag_router 重试回喂上一次校验错误（按尝试新鲜度门控），Console 失败任务展示失败阶段、错误类型、最近错误、尝试次数、重试预算与下一步建议。
  - P1-3 终态保留：预算耗尽不再用 `max_attempts_exceeded` 覆盖真实分类错误（如 `output_invalid`），终态原因单独记录在 `diagnosticJson.terminal_failure`；每次尝试的校验错误按尝试累积到 `validator_error_history`；父任务投影失败子任务的 `taskKind` / `errorCategory` / 最近校验错误。
  - P1-3 契约纠正：`abstractedPrinciple` 保持结构可选（值来自 Stage B distiller，由 `DiagRouterRunner.postFetchTransform` 确定性注入），`DefaultDiagnosticianValidator` 仍作为非空最后一道闸；adapter 的语义化 union 报错会点名缺失字段。
- 755dd8f: Parse OpenClaw prompt metadata fences with bounded string scans instead of backtracking regexes. Preserve the existing extraction and malformed-input fallback.

## 3.3.0

### Minor Changes

- 3c430fc: 轨迹库有界保留与在线瘦身（SPEC-PD-TR-001）：
  
  - 新增 `trajectoryRetention` 配置（默认 `enabled: true`，90 天 / 6 小时 / 每批 2000 行 / 单轮 3000 ms），按批删除严格早于 cutoff 的行，每批独立提交。
  - cutoff 每轮最多前进 7 天；marker 缺失或损坏时以库内最早记录为基线；**窗口外的 `lastCutoff`（未来时间或比当前窗口更靠近 now）一律归一化为 `null`**，不会删掉保留窗口内的数据。
  - 每批删除前把拟删集合写入 `.state/exports/trajectory-retention-<date>.jsonl`；写失败则该批不删（fail closed）。
  - 常规轮次只做只读索引存在性检查，缺索引时记录 `index_missing` 并去重告警；`CREATE INDEX` 只在显式的 `pd trajectory vacuum --yes` 执行，不再让 DDL 卡住宿主。
  - 新增 CLI：`pd trajectory maintain | retention status | vacuum`；`maintain` 仅在"该删而没删"时返回非 0。
  - `sessions` 本版不删除，只保留 50,000 行 tripwire。

### Patch Changes

- e872dbf: Score only authorized principles missing from the current Native prompt. Codex and WorkBuddy use the shared scorer. OpenClaw can use it when its host supplies the current admitted message and ID. Each host has an independent opt-in; legacy OpenClaw mappings keep precedence.
- b7b1efd: 宿主工具语义声明升级到 v2，并补上写入载荷格式的单一真源（ADR-0030）。
  
  - `@principles/core`（minor）：新增对外能力——`WritePayloadFormat` 类型、`WRITE_PAYLOAD_FORMAT_VALUES`、`isWritePayloadFormat()`，`ToolSemanticMappingV1` 增加可选 `writePayloadFormat`，`ToolSemanticRegistry` 增加 `resolveWritePayloadFormat()`。只新增公开成员，既有 `lookup` / `resolve` / `hasHostTool` 与 `canonicalKind` 判定不变，属向后兼容的能力扩展。
  - `@principles/host-runtime`（minor）：声明契约版本 1 → 2，新增持久化字段 `writePayloadFormat`；工作区多宿主声明合并对该字段严格比对——相同则合并，一方缺省视为「声明为普通 content」并与 `file-header-patch` 冲突（fail loud，不静默择一）；v1 声明降级读取为缺省语义并返回 `warnings`，不再拒绝加载。`HostToolDeclaration.version` 扩为 `1 | 2`，解析/解析器结果类型新增 `warnings`；v1 读取路径保持可用。
  - `@principles/codex-adapter` / `@principles/workbuddy-adapter`（patch）：适配既有 v2 契约——`apply_patch` 继续声明 `file-header-patch`，声明写入改用 `HOST_TOOL_DECLARATION_VERSION`，并把降级 warning 透出到 stderr；无新增宿主可见能力。
  - `principles-disciple`（patch）：修复「Codex 与 OpenClaw 同工作区时声明合并失败」——OpenClaw 的 `apply_patch` 也声明 `file-header-patch`；写入风险家族按载荷编码拆分为普通 content 与 patch 两组，`LOW_RISK_WRITE_TOOL_NAMES` 集合内容不变，本包内暂无该字段的消费方，故按行为修复记 patch。
  - `@principles/pd-cli`（patch）：调试种子脚本跟随 v2 声明接口（版本常量替换），无 CLI 输出契约变化。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；安装器侧无逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：`@principles/core` 与 `@principles/host-runtime` 增加了对外公开的类型、方法与持久化 schema 字段（向后兼容），属于 semver 的 minor 能力扩展；其余包只是跟随该契约或修复既有合并失败，无新增宿主可见能力，按 patch 记录。
- 31590c3: OpenClaw 的 `pd-pain-signal` Skill 与另两个宿主对齐到 Pain Ingress v0.8：
  
  - 新增锚点式入口 `pd_submit_pain`（`reason` / `anchorType` / `anchorRef` / 可选 `painType`），与 `/pd-pain` 原生入口并列；工具不可用时明确要求停下并如实告知 Owner，不得伪造或绕门禁。
  - 补齐锚点三源与格式要求（`<principleId>@<version>`、`<path>#<section>`）、`painType` 默认值只在原则锚点下成立的限制、严重度不可自提（默认中等）、仅本次授权、后台/定时/无人值守禁止提交。
  - 补齐四状态回执（`submitted` / `refused` / `failed` / `submit_unconfirmed`）的阅读方式，并保留既有的会话绑定与准入核验约束（`pd pain record` 必须带 `--session`，下游看 `admissionResults` / `ledgerEntryIds`）。
  - 契约测试在原断言之上新增 v0.8 断言，未放宽或删除任何既有断言。
- 27ba1b9: 风险行数估算改为从 `ToolSemanticRegistry` 派生：`estimateLineChanges` 不再维护第二份 raw tool 名单，凡声明为 `write` 的工具都自动纳入估算，载荷形状按参数键判断；无载荷的写入按删除量级处理。共享 RuleHost 门与 OpenClaw 插件 hook 同步改用同一权威，`check-tool-semantics-authority` 对该文件的 7 条 allowlist 例外全部删除。
- 054aca8: RuleHost 门恢复入口路由契约：只有 `write` / `execute` / `agent` 家族、且能提取到非空目标路径的调用才进入规则评估；`read` / `search` 及其它类型、以及无路径调用直接放行，RuleCode 引擎零调用。
  
  同时修掉 `normalizedPath === null` 永远不成立的死分支——无路径时 `normalizePathPure` 返回 `""`，此前被当成"有路径"进入评估。
- b18b10f: 恢复共享门拒绝路径上的原则回执文案（PRI-1184 / F4）。
  
  - `principles-disciple`（patch）：共享生产门（`accountSharedDeny`）现在返回与 legacy hook 路径相同的 owner-facing block 结果，`principle_receipt_block_copy` 在共享路径重新有真实生产者；OpenClaw 适配层对 deny 保留插件返回的阻断结果（返回非 block 值时不会把 deny 降级为放行）。仅恢复既有回执文案，不新增判定分支、不改变 `allow` / `deny` 语义，故为 patch。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；无安装器侧逻辑改动，仅随载荷刷新版本。

## 3.2.2

### Patch Changes

- 96d8a69: 收敛 OpenClaw 对同一 tool call 的二次评估，行为对齐共享门。
  
  - `@principles/host-runtime`（patch）：共享门对非阻断判决（`auto_correct` / `requireApproval` / 普通放行）在 `metadata` 中补齐 `matched` / `ruleId` / `principleId` / `ruleReason` / `correctionProposal`。适配器据此可直接记录并应用共享门已经得出的判决，无需为同一 tool call 再评估一次。全部为新增可选字段，未消费这些键的适配器行为不变；`allow` / `deny` 的最终判定口径未改。
  - `principles-disciple`（patch）：OpenClaw 适配层在共享门给出 `auto_correct` / `requireApproval` 后不再回落到 legacy `handleBeforeToolCall` 重新评估同一 tool call，非阻断判决的记录与应用改由共享 handler 使用上述元数据完成。这是同一输入的内部一致性修正（消除重复评估及其潜在的观测差异），不新增对外接口，也不改变阻断/放行的判定语义。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边），插件行为修正需要随安装器一起发布；无安装器侧逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：三处改动都不新增宿主可见能力、不改变 `HostEventResult.decision` 的语义、不新增配置或开关；只消除同一 tool call 的第二次评估并把既有判决事实透出给适配器。`create-principles-disciple` 的 patch 由仓库 C4 装配规则要求（`principles-disciple` release 必须同时 release 安装器），不是额外功能。按仓库 changeset 约定均属内部行为修正，故为 patch。若评审认为 `host-runtime` 的 metadata 增量应被视为对外契约扩展，可上调为 minor——本次按 patch 记录，理由如上。

## 3.2.1

### Patch Changes

- 389477a: B2：工具语义的 `canonicalKind` 成为提取提示的唯一权威。`buildRuleHostAction()` 此前在同时收到显式 `isBashTool`/`isWriteTool`（宿主粗筛 Set）与 registry 解析出的 `canonicalKind` 时，显式提示优先——一旦两者对同一原始工具名给出不同分类，生产侧提取的 `normalizedPath` 会与 replay（只读 registry）不同，路径规则因此在回放中命中、在生产中不命中。现在只要提供 `canonicalKind`，提取提示一律由它派生；宿主 Set 只保留“是否进入 gate”的粗筛作用。OpenClaw hook 两处调用同步移除重复的提示参数。默认行为不变：现有三宿主声明与 `constants/tools.ts` 同源，当前工具名下新旧结论一致。
- 746e55d: B3：hook 与 replay 共用同一个工具语义解析入口。`resolveHostToolSemanticsForHook()` 以“workspace 持久化声明 → 宿主静态声明 → baseline”为优先级解析 `canonicalKind`：声明中出现的原始工具名以声明为准（与 replay/证据/Console 读取的是同一份 `.pd/host-tool-semantics/*.json`），声明未覆盖的静态名继续补齐，避免陈旧声明截断宿主当前工具面。声明损坏或跨宿主冲突时返回带 reason/nextAction 的类型化失败，绝不静默回退成空 registry；消费方（OpenClaw gate、Codex/WorkBuddy pd-hook）保留可用性——退回宿主静态声明并在 stderr / logger 留下可观察诊断（rc-9）。
  
  修复前：同一 workspace 中若持久化声明把 `exec` 记为 `write`（或声明了静态表没有的工具名），OpenClaw gate 仍按静态表判为 `execute`，生产侧提取出 `out.txt`，而 replay 得到 `<tool:exec>`，同一条路径规则在回放命中、在生产不命中。现在两端一致。
  
  OpenClaw 的接入模块刻意放在 `hooks/hook-tool-semantics.ts` 而非 `constants/tool-semantics.ts`：后者位于 `rulehost-evidence` 卫星包路径上，引入 host-runtime barrel 会把整条 LLM 依赖图拉进卫星包（satellite-purity / OPT-002）。

## 3.2.0

### Minor Changes

- 0afc6b3: SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8：Agent 痛点入口四阶段落地。
  
  - 阶段 1：Core Pain Submit Capability、anchor 校验、统一 Origin/Provenance；`evaluatePainIngress()` 增加 MCP 专用分支并排在通用 Unbound 分支之前。
  - 阶段 2：MCP `pd_submit_pain` 契约面；超时返回 `submit_unconfirmed`，并以 `taskId = diagnosis_<painId>` 做限时只读回查（found/not_found/read_error），不取消写入、不自动重投。
  - 阶段 3：四类写入点统一 `DEFAULT_PAIN_SCORE = 40`（`moderate`）；MCP 路径恢复 Observability，`pain_events` 可见。
  - 阶段 4：Console L2/L2b；OpenClaw tick 增加 L3 自动诊断（每轮最多 1 个，失败保留 pending，flag `openclaw_diagnostician_consumer` 可关）；安装器废弃旧 `pd-record-pain` skill（仅重命名字节命中已发布载荷的副本，用户修改副本保留并告警）。
  
  MCP 写能力仍受 OG-4 门禁约束：生产入口不开启，`tools/list` 不含 `pd_submit_pain`。

### Patch Changes

- 09a1205: B1：非法的 RuleHostResult 统一 fail-closed 归一化。新增可选 `degraded` 标记与 `normalizeRuleHostResult()`：无法读取的规则输出不再被静默丢弃（此前 production gate 记 warning 后 continue，可能被其它规则的 allow 覆盖），而是归一化为带 `degraded.reasonCode='invalid_result'` 的 `requireApproval`，继续保持脱敏可见（warning / unhealthy 证据）。`matched=false` 仍表示“无意见”，由归一化函数单点应用既有 PRI-439 语义。合法结果原样透传，默认行为与阈值不变。注意：本次只到共享门 / legacy 评估器的裁决契约层；宿主是否会因此拦截调用仍取决于宿主能力（OpenClaw 目前只记录 `requireApproval` 事件，Codex 只读取 `metadata.ruleDecision`），本变更不新增宿主拦截。

## 3.1.5

### Patch Changes

- dfa6736: fix(rulehost): surface ACTIVE activations whose `pi_artifacts` row is missing
  
  Both the host-runtime production gate and the OpenClaw `RuleHost` load candidates with `JOIN pi_artifacts`, so an armed activation whose artifact row was deleted vanished from the candidate set and enforcement degraded to `no_rules_armed` with no warning, marker or log (PRI-1044: 8+ hours of silent non-enforcement). The two load paths now detect the dangling reference and emit a structured `activation_artifact_missing` warning with a nextAction plus the existing `~/.pd/enforcement-health/` degraded marker. Decisions are unchanged (still fail-open, the orphaned rule does not run) and healthy sibling rules keep enforcing.
  
  RuleHost review follow-up: log suppression is keyed on the dangling descriptor set instead of a one-shot latch, so the marker keeps refreshing `occurrences`/`lastSeenAt` while the gap persists and a later recurrence warns again.
- dfa6736: fix(rulehost): resolve native Codex `apply_patch` targets so managed writes are actually armed
  
  A real `codex exec` session sends the patch body under `tool_input.command`
  (`{"command":"*** Begin Patch ... *** End Patch"}`), but the Codex rule-context
  provider only read `params.patch` / `params.input`. Target resolution therefore
  returned `undefined`, `targetPaths` stayed empty, the `design_approval` fact
  degraded to `unknown`, no live candidate was produced and every managed file
  write bypassed PD as `no_rules_armed` (`Bash` writes were still gated, which hid
  the gap). `patchTargets` now accepts the `command` carrier as well; the three
  carriers share the same `*** <op> File:` headers, so no header parsing changed.
  
  Verified on a real Codex host with `gpt-5.6-luna`: the same payload is blocked
  (`decision=block`, file not created) while the declaration is `not_approved`,
  and allowed (`decision=allow`, file written) once it is `approved`.
  Regression: `packages/host-runtime/tests/production-design-gate-pretool.test.ts`
  ("blocks a native Codex apply_patch payload whose patch body is under
  tool_input.command").

## 3.1.4

### Patch Changes

- 698de3f: feat(principles-core): PRI-1161 hoist the per-block directive boilerplate into the shared header
  
  The shared directive renderer (`renderPrinciplesToDirectives`) no longer repeats "Apply this as an active behavior constraint. Do not treat this as background context." inside every directive block; the instruction is stated once in the shared header ("These directives are mandatory active behavior constraints for this session, not background context, unless they conflict with safety, security, or higher-priority system policy."). Per-principle body, directive id, authority attribute, escaping and the `<directive>` slice boundaries are unchanged; budget arithmetic stays exact because `measureSharedDirectiveBlockChars` / `sharedDirectiveBaseChars` derive from the same builders (header +53, each block −86). Selection/refill changes under tight budgets are explained by the unchanged packing rule. Goldens and tuned fixtures updated to the new renderer bytes.

## 3.1.3

### Patch Changes

- 6b5a4cc: Adaptive Activation config compat: declare the `principleId` mapping identity in the plugin manifest `configSchema` (`adaptiveActivation.properties`, `additionalProperties: false` retained). The #2436 runtime reader already accepted this key, but the undeclared key made any principleId config fail the host's load-time plugin-config validation and take down the entire plugin (PRI-1119 PR #2448 blocker 2). Legacy pinned `(artifactId, activationId)` configs are unaffected: identical keywords, identity arbitration stays at the runtime reader (mixed/partial/blank-identity configs keep failing closed to Native at runtime, not at load). The installer bundles the plugin, so it ships the corrected manifest in the same release.

## 3.1.2

### Patch Changes

- 517e338: feat(openclaw-plugin,host-runtime): revision-resilient adaptive delivery mapping via current principle identity (PRI-1140)
  
  The `adaptiveActivation` mapping may now name a `principleId` instead of a pinned `(artifactId, activationId)`. On a delivery-signal round the provider resolves it to the at-most-one currently authorized prompt activation (`resolveCurrentAuthorizedActivationByPrincipleId`, read-only), so an Owner prompt revision no longer silently kills the intervention until the plugin config is edited by hand. The principle path packs additively (`additiveOnly`): it never squeezes out content the native assembly already holds — such a placement keeps the native assembly and records `would_displace_native_assembly`. The pinned mapping and the controlled-admission path are unchanged; a config without `principleId` behaves byte-identically.

## 3.1.1

### Patch Changes

- 498016c: Write the post-assembly presence observation to the event log when it is recorded, so a one-shot host that exits on its own no longer loses it (PRI-1152).

## 3.1.0

### Minor Changes

- 8da2cdc: refactor(core,host-runtime,pd-console): PRI-1139 B-class canonical contract write-side cutover (PRI-1104 PR-6)
  
  - **core (major)**: the output-schema registry keys become version-neutral
    canonical keys (13 refs drop their `-v1/-v2` suffix); the pre-cutover
    spellings still resolve through the PRI-1104 alias table. The public
    barrel loses the retired zero-consumer helpers `schemaRef()`,
    `RUNTIME_SCHEMA_VERSION`, `SchemaVersionRefSchema` and
    `RuntimeSchemaVersionSchema`, replaced by the single
    `RUNTIME_CONTRACT_SCHEMA_VERSION = 'current'` token (plus the legacy
    `'1'` token and a dual-read union schema). Governance/approval/owner-
    decision contracts now accept both `'current'` and legacy `'1'`
    schemaVersion values; the approval review guard accepts both
    `approval-review` and legacy `approval-review-v1`.
  - **host-runtime (minor)**: the prompt budget policy id switches from
    `model_aware_v2` to `model_aware` (formula unchanged; both event
    spellings remain readable and revert-safe); the Stage-2 classifier
    requests the canonical `signal-classification-output` ref.
  - **principles-disciple / create-principles-disciple (minor)**: the
    console client calls canonical `/api` paths (server keeps the
    deprecated `/api/v1` alias — external integrations unaffected);
    TrajectoryDatabase no longer reads the schema_version epoch (single
    DDL-owner writer only).

### Patch Changes

- 30ccf33: Write the post-assembly presence observation to the event log when it is recorded, so a one-shot host that exits on its own no longer loses it (PRI-1152).
- 30ccf33: Classify `hook:llm_input_presence` as a default-on core surface. The PRI-1150 presence observation was registered through `guardHook` without a registry entry, so the guard installed a no-op and the observation never ran (PRI-1152 B2). Workspace resolution, the session-access requirement, the fact-only event shape and every resource bound are unchanged.

## 3.0.2

### Patch Changes

- f7cdc5a: feat(openclaw-plugin,host-runtime): PD-self assembly presence observation via official llm_input (PRI-1150, Path A)
  
  - host-runtime: `buildActivePrinciplePromptContext` freezes per-principle
    presence expectations same-source with `additionalContext` (bounded at 64,
    overflow fact, bodyComplete containment); PD-internal contract. Core gains
    the `PromptPresenceObservedEventData` event contract (union + schema).
  - openclaw-plugin: bounded in-memory assembly snapshot registry keyed by
    runId+sessionId (global key/snapshot/body-byte caps + TTL, sticky history
    loss), minimal single-string containment checker (three-value outcomes),
    official llm_input registration, and a PD-owned forensic event
    `runtime_v2_prompt_presence_observed` (boundary
    post_assembly_system_prompt_via_llm_input; containment facts only, no body
    text; unique binding requires complete candidate history, everything else
    degrades to unknown:ambiguous_binding / history_incomplete / expired).
  - Not dependent on hook-result fields the official host drops. Fact-only: no
    D/confirmed/timely, no delivery/adherence claims. Existing llm_output
    behavior unchanged.

## 3.0.1

### Patch Changes

- 97a50b9: feat(openclaw-plugin): freeze prompt presence expectations in before_prompt_build (PRI-1119)
  
  The hook now returns `injectedExpectations` — the per-activation frozen body
  texts (post size guard) injected into `prependSystemContext`, with
  `bodyComplete` marking truncated fragments. Memory-only; consumed by the host
  wire checkpoint (prompt presence check). Requires the host-side carrier support
  (openclaw ai/prompt-presence-check branch) to take effect; older hosts ignore
  the field.

## 3.0.0

### Major Changes

- 6278ec3: core: `abstraction_layer_v1` is retired to a `gone` tombstone (PRI-1137). The flag ID stays in the contract, but a stale `enabled: true` in user config can no longer re-enable the legacy prompt route — it yields the existing "cannot be re-enabled" warning instead. No config migration is shipped and user `.pd/config.yaml` is never rewritten.
  
  host-runtime: **major** — the published barrel (`export *`) removes public API: `shouldUseSharedHostRuntime`-era helpers are gone from the plugin surface and the rotation signal changed shape (`productionRotates: boolean` → `productionRotation: 'rotates' | 'does_not_rotate' | 'unknown'`, `productionRouteRotates()` → `productionRouteRotationState()` / `hostRotationCapability()`), because a boolean could not express "no single host is bound" without lying that every host is FIFO. OpenClaw gains a single shared prompt route with an optional `roundKeyProvider` (PRI-1137); only OpenClaw injects a real session-turn ordinal and Codex/WorkBuddy remain FIFO without round authority. A round key is issued ONLY for a persisted user turn of this invocation (heartbeat/empty-message/resolution-failure/write-failure all degrade to `legacy_fifo_prefix_v1` observably); run retries replay their own persisted ordinal. The shared packer decides by exact additive arithmetic over per-block measurements (one render per pack instead of O(N²)) — output byte-identical. `checkPromptArtifactDeliverability` accepts an `authority` override (approve-time prechecks bill the `owner` annotation they stamp) and refuses `unconfirmed` when the authority join read breaks.
  
  pd-cli: `prompt-capacity-measurement.mjs` measures the same single production route; the per-budget oversized statistic now covers the whole corpus (FIFO's early stop hid later oversized candidates).
  
  principles-disciple: **major** — the plugin's public module surface removes the deleted route-gate exports (`shouldUseSharedHostRuntime`, `runtimeGateCache`, `runtimeGateFor`). The three prompt hooks no longer branch between plugin-local and shared rendering; every standard host goes through the shared runtime. Signal collection, adaptive activation, controlled admission, manual owner pain, prompt enrichment, receipts and delivery evidence are retained. Frozen wire literals (`legacy_fifo_prefix_v1`, `fair_rotation_v1`, `runtime_v2_prompt_activations_injected`, …) are unchanged. The after_tool_call adapter now forwards `toolArgs` (the SDK's after-event field) to the shared evidence kernel and surfaces its degradation (`trajectory_db_not_found` etc.) in logs and hook-execution records instead of recording a blind success.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 2.7.1

### Patch Changes

- d36724c: core: the `runtime-v2` generation name is gone from the code surface (PRI-1136). The directory `src/runtime-v2/` is now `src/runtime/`, the `@principles/core/runtime-v2` subpath (and its 17 sub-subpaths) is now `@principles/core/runtime`, and the TypeScript identifiers that spelled the generation were renamed (`RUNTIME_V2_PRINCIPLE_BUDGET` → `RUNTIME_PRINCIPLE_BUDGET`, `RuntimeV2SchemaVersionSchema` → `RuntimeSchemaVersionSchema`, `recordRuntimeV2ActivationsInjected` → `recordRuntimeActivationsInjected`, …).
  
  This is a **breaking** subpath change for any package that imports `@principles/core/runtime-v2`: the old specifier no longer resolves. Every in-repo consumer moves in the same commit; the OpenClaw plugin bundles core through esbuild, so installed plugin builds are unaffected.
  
  Frozen wire values did **not** change: `runtime_v2_prompt_activations_injected`, `source: 'pd-runtime-v2'`, `pd-runtime-v2-diagnosis` and the other §4 literals keep their exact bytes. The prompt header `Runtime V2 activated principles:` is also unchanged — the golden characterization tests still pass byte-for-byte.
  
  host-runtime: import paths follow the rename; no behavior change. The exported constant `RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS` was renamed to `RUNTIME_EVENT_LOG_CANDIDATE_DIRS`, but the old name stays as a `@deprecated` alias of the same frozen array so `^2.2.0` consumers do not break on a patch release.
  
  pd-cli / pd-mcp-server / codex-adapter / workbuddy-adapter: their compiled output imports the core subpath, so they must be republished in the same version pass — otherwise an installed copy keeps resolving the removed `@principles/core/runtime-v2` specifier. Package-level public API is unchanged; patch only. **Observable CLI contract:** `pd demo story-a --json` adds the generation-neutral `isRuntimeExclusive` field and retains `isRuntimeV2Exclusive` as a deprecated compatibility alias for existing consumers.
  
  principles-disciple: the two shipped payload scripts accept both core subpath generations (`@principles/core/runtime` for Core 5.x, `@principles/core/runtime-v2` for the currently pinned Core 4.1.0), so the plugin keeps working before and after the pin move. Payload changed, so the host cache version is bumped.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 2.7.0

### Minor Changes

- 0508343: Add a default-off controlled-admission path for adaptive principle prompts.
  
  When no operator admission is configured the runtime behaves exactly as before. When an admission document is supplied through `PD_AA_ADMISSION_FILE`, a single request may be admitted: the shared `adaptivePriorityProvider` entry claims the admission and hands it to `before_prompt_build` for the same request, replay attempts are rejected, and `consumedAt`/`consumedBy` are written atomically under an exclusive lock. `@principles/core` additionally exports `validateControlledAdmissionBinding` and `canonicalAdaptiveMappingSha256` for the host adapters that bind an admission to a request.

## 2.6.5

### Patch Changes

- a902255: core: add `TRAJECTORY_REQUIRED_COLUMNS` and `convergeTrajectorySchemaVersion` — one declaration of the columns trajectory.db must carry and one writer of its `schema_version` row (PRI-1135). Both are module-level exports of `runtime-v2/trajectory-schema`; the runtime-v2 barrel surface is unchanged.
  
  host-runtime: drop the duplicate hand-maintained column list and import the core constant instead. Because host-runtime now names an export that this core release introduces, both packages must ship in the same version pass — a host-runtime-only release would resolve `@principles/core@4.1.x` and fail at module link time.
  
  principles-disciple: the bundled OpenClaw plugin's trajectory lifecycle now delegates the `schema_version` row to core instead of writing it inline; no user-visible behavior change.
  
  create-principles-disciple: the installer bundles the plugin, so it follows the principles-disciple patch above (same version pass).

## 2.6.4

### Patch Changes

- fbe9d79: PRI-1110 follow-up (P2): the executing-manifest walk now keeps the real read
  failure (for example `manifest_too_large`) instead of letting a shallower
  directory without a `package.json` replace it with `manifest_ENOENT`. Evidence
  notes therefore name the actual reason the plugin version is `unknown`. The
  bounded-read and module-load-binding tests now assert the exact byte count,
  degradation result and reason code.

## 2.6.3

### Patch Changes

- 440aa63: PRI-1110: AA invocation journal now records the minimal effective configuration
  identity for each invocation (host, runtime mode, executing plugin version,
  confirmed hook-set fingerprint, evidence coverage). Fields the running host
  cannot prove stay `unknown`; one frozen snapshot is taken when the invocation
  opens and is reused by its terminal record, so a mid-invocation environment
  change cannot rewrite already-recorded evidence.

## 2.6.2

### Patch Changes

- 485894e: Connect bounded Adaptive Activation to OpenClaw prompt builds with explicit
  core exports, final authorization checks, invocation journals and safe Native
  fallbacks. Keep independent AA lab tools outside the historical EXM v4 module
  scan; preserve the original frozen assets and Owner review provenance.

## 2.6.1

### Patch Changes

- a710e8a: PD MCP now writes durable, sanitized JSONL evidence by default to `~/.pd/logs/mcp`
  (one file per process, 2 MiB/file, 64 MiB/directory, 14 days). Set `PD_MCP_LOG=0`
  to disable it with zero writes.
  
  Events: `launcher_start`, `startup`, `initialize`, `tools_list`, `tool_call`,
  `shutdown` and `startup_failure` (a pre-handshake exit now leaves PD-side
  evidence). Logging failures are swallowed: tool results, stdout protocol purity,
  the 32 KiB budget and the 10 s deadline are unchanged.
  
  New export command: `pd mcp logs export [--days 7] [--out <zip|dir>]` bundles the
  recent logs plus a README/manifest into one zip ≤20 MiB for offline analysis.

## 2.6.0

### Minor Changes

- 46cbdab: Remove the Global Friction Index (GFI) mechanism end to end (SPEC `GFI_COMPLETE_REMOVAL_SPEC`).
  
  - BREAKING: friction scoring, mental mode / fatigue state, `GFI_SLICE_RESET` and the `tool_calls.gfi_before` / `gfi_after` columns are gone. `trajectory.db` is migrated when PD opens it: the two legacy columns are dropped and pending empathy confirmations are closed as `abandoned` / `gfi_removal`. A database whose legacy columns cannot be dropped now fails loudly (`trajectory_migration_failed:<reason>`) instead of being silently treated as canonical.
  - BREAKING: Rule Host input no longer carries `session.currentGfi`; `evolution.epTier` and `derived.bashRisk` enrichment are unchanged.
  - Owner-visible GFI surfaces are removed: `/pd-status reset`, `pd runtime health gfi`, the Console GFI health check and GFI status rows. Existing workspaces keep working after the automatic schema migration.

## 2.5.0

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

## 2.4.0

### Minor Changes

- b37c67f: Gate 4-D/F (PRI-1071): the OpenClaw plugin now ships the read-only `pd-recall` MCP server via its manifest `mcpServers` entry and writes the PD-owned launcher binding (`mcp-binding.json`) beside its payload during the startup health check — from the SAME resolved workspace the hooks use, idempotently, degrading to a structured warning when the installed PD runtime predates the MCP component. Hook/CLI/governance behavior is unchanged; the MCP server is fail-closed (refuses to start without a valid binding) and its unavailability never blocks other PD functions.

### Patch Changes

- d825694: Gate 4 (PRI-1071) third remediation round — context isolation, real rollback acceptance, and registration-conflict safety:
  
  - OpenClaw: the host-wide `mcp-binding.json` is written only from an explicitly declared PD workspace (`PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `principles-disciple.json`). Without one, the stale binding is removed and `pd-recall` fails closed (`binding_missing`) instead of binding the `main` agent's workspace for every agent. Per-agent hooks keep their existing workspace resolution.
  - WorkBuddy installer: unchanged transaction semantics, now proven by a real fault injection — a read-only `installed_plugins.json` fails the registration commit after the cache swap, and the previous cache/binding/settings/registry are restored byte-for-byte, after which the real launcher still completes initialize / tools/list / tools/call.
  - All three hosts: a same-name MCP registration owned by another server stops the install/setup BEFORE any config, binding, or cache write; a PD-owned same-name entry is reused idempotently; different names coexist; malformed or unattributable configs fail closed. `pd health` reports `CONFIG_DRIFT` with `mcp_same_name_conflict` / `mcp_registration_unverifiable`.
  - `pd-mcp-server` startup logs a workspace fingerprint (SHA-256 prefix, never the path) so operators and acceptance runs can prove which workspace a process bound.

## 2.3.0

### Minor Changes

- 4257de8: Phase B — Shared Correction Detection (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 / v0.3.1).
  
  Behavior contract changes (intentional, per the v0.3 spec):
  
  - Stage 1 (P-1): matched keywords inside paired quotes no longer constitute STRONG; third-person reported and negated contexts — and the downgraded colloquial terms `我说的是` / `都说了` — are Stage-2 candidates only. `他说这是错的` can no longer reach STRONG through the Codex bare-substring path.
  - P-2 (D5 reversal): LLM-learned keywords never earn `high` precision from TP/FP history; they only enter Stage 2. Owner-promoted and seed terms keep the weight-based rule.
  - P-3: a shared confidence gate (`evaluateStage2ConfidenceGate`) distinguishes CORRECTION / NONE / pending; low confidence and LLM errors are never a terminal NONE. Constants: 0.7 / 0.7, MAX_ATTEMPTS=5, TTL=72h.
  - Pending candidates: ambiguous Codex/WorkBuddy Stage-1 candidates are now persisted as `pending_llm_review` rows in the existing `governance_signal_admissions` table (zero DDL) instead of being silently dropped. New terminal decisions `resolved_none` / `abandoned`; `admitOne` returns the pending/terminal semantic instead of an empty `already_admitted` id. CAS claim/complete/settle, idempotent transitions, crash recovery, aggregate 60s / ≤2 candidates per worker cycle.
  - PainIngress: `ensureGovernanceDiagnosticianTask` derives provenance from `evaluatePainIngress` instead of hardcoding `host_context_bound`; `PainIngressCorrelationV1` gains a `workbuddy` variant; the diagnostician context assembler no longer drops `hostKind='workbuddy'`.
  
  Stage-2 classification is now constructed by one shared host-runtime factory (`createSignalClassifierForWorkspace` / `createSignalLlmClassifier`), used by both workers and the OpenClaw plugin; no second model runtime was added. `EARNED_PRECISION_MIN_TP` remains exported as a deprecated compatibility constant (no admission code consults it — D5 removed earned precision without breaking the public root export).

## 2.2.13

### Patch Changes

- 5fa6fc9: **BREAKING CHANGE** — Pain Phase 0 safe cleanup (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 §6/§9, Phase 0). `@principles/core/runtime-v2` is a published subpath of the public npm package `@principles/core` (declared in `packages/principles-core/package.json` `exports`), and the following 13 symbols that were exported from it at baseline `9a2bd5efb` are **removed**. Any external consumer importing them must migrate; import sites inside this monorepo are zero (grep-verified) and none are re-added as deprecated stubs.
  
  Removed public exports:
  
  - Types: `AdmissionDecisionEvent`, `DiagnosisTaskCreatedEvent`, `EvidenceOnlyRecordedEvent`, `SkippedRefusedEvent`, `AdmissionEvent`
  - Functions: `createAdmissionDecisionEvent`, `createDiagnosisTaskCreatedEvent`, `createEvidenceOnlyRecordedEvent`, `createSkippedRefusedEvent`, `serializeAdmissionEvent`, `validateEventPrivacy`
  - Builders: `buildLlmDetectionObservation`, `buildEmpathyObservation`
  
  (All 13 were verified present in the `runtime-v2` barrel at the pre-change baseline; they had zero production consumers across the monorepo and no deprecated aliases are provided.)
  
  Behavioral retirement (same release): error is not Pain — the legacy Semantic Confusion detection execution path (llm.ts DetectionService funnel + detection-service.ts + detection-funnel.ts) and the LLM Paralysis trigger (stuckLoops branch) no longer create Pain events; the shared event-log/trajectory write points are now fed exclusively by the GFI branch, which is untouched (bounded retirement is Phase C; GFI differential behavior pinned by new tests). Fatal Intercept (before_compaction) no longer fabricates a tool_failure Pain with score 100 bypassing Evidence Triage/TriggerController; the safety interception and informational operational notes remain. Correction Sample Reject no longer produces host Pain from either writer (plugin TrajectoryDatabase + core trajectory-store mirror + the /pd-samples direct emit) — approve/reject, reason and sample_reviews audit rows are unchanged. The retired `thresholds.stuck_loops_trigger` and `scores.paralysis` pain_settings keys are removed from defaults (old files containing them still load — unknown keys are ignored). Historical pain_events rows (`llm_*`, `llm_paralysis`, `intercept_extraction`, `correction_rejected`) remain readable; no schema change, no new flags, no new abstractions. Net code deletion across 4 deleted modules; integrations unaffected beyond the removed imports.

## 2.2.12

### Patch Changes

- 3e24e7b: Add an authenticated, bounded feedback revision for approved shadow RuleCode while preserving its artifacts, approvals and existing correction budgets. Provide system-owned recovery control semantics shared by production and replay, with a versioned input contract that rejects new artifacts on older Codex and WorkBuddy gates, so revised rules can preserve official recovery access without inventing command-prefix exemptions. Evaluation now also requires design-approval rules to keep the registered CLI recovery controls reachable.
  
  RuleCode activation identity is now versioned by the immutable artifact (`act_code_<ruleId>_<sha256(artifactId)>`, matching the prompt channel), so a revised artifact can no longer collide with the version it replaces; approving it retires the superseded shadow in the same transaction, with its own control state and an immutable supersede decision.

## 2.2.11

### Patch Changes

- bf7191f: Extract the pain-recall service into @principles/core as the Pain Recall Read Model and add the od-a-v1 Capability Facade (PRI-1068, SPEC-PD-AGENT-CAPABILITY-API-001 v0.5, MCP Gate 3). The `recallPains()` service moves from `pd-cli/src/services/pain-recall.ts` to the dedicated `@principles/core/runtime-v2/pain-recall` subpath byte-identically (CLI golden equivalence proven against pre-migration outputs; the strict read-only WAL snapshot matrix migrates with it). The new `@principles/core/runtime-v2/pain-recall-capability` subpath exposes `recallPrinciplePainsCapability` — a protocol-independent `pd.capability.v1` envelope under the frozen od-a-v1 disclosure profile (construction-is-whitelist projection, per-call leaf-path self-check, fail-closed input validation, limit ∈ [1,10]) — as the sole future entry point for the Gate 4 MCP Adapter. The plugin and installer ship core bytes, so they release in the same cohort (PRI-1065 precedent). Gate 4 (MCP server, 32 KiB budget, 10 s deadline) is explicitly not included.

## 2.2.10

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

## 2.2.9

### Patch Changes

- 3996007: Reconcile the prompt size-guard ceiling with the model-aware principle budget: the total injection limit is now the applied principle budget plus a fixed 7000-char background allowance instead of a hard-coded 9000, so large-window models no longer have every background block stripped in one turn (PRI-1065). The reference window still resolves to 9000, so existing behavior is unchanged. The stripped-context notice also no longer claims a diagnostician-priority session, which was untrue whenever the guard fired outside that mode.

## 2.2.8

### Patch Changes

- 7d30045: Signals: bound the cost of correction detection instead of paying it on every message.
  
  - **Zero-match discovery is now budgeted.** Replaying live user turns showed that
    ~90% (93.5% in an earlier window, 90.9% in the most recent one) match no keyword
    at all, and every one of those used to start a Stage2 "discover a new
    correction phrase" call. `SignalCollectorConfig` gained
    `discoveryRateLimitPerHour` (default 6/hour, `0` = unlimited as before). Only
    zero-match discovery is limited — ambiguous hits are confirmations and stay
    unmetered — and the skipped calls are surfaced as `stage2DiscoverySkipped` in
    signal health, so the degradation is observable in `pd config doctor` rather
    than silent. Measured end-to-end through the production host with real messages:
    12 messages started 12 calls before, 6 after.
  - **Stage2 calls are bounded.** The classifier now resolves with
    `outputPathStrategy: 'json_mode_first'` and `maxRepairAttempts: 1`. On the same
    5 real messages the two strategies both needed one HTTP request, but
    `json_mode_first` finished in 11.5s total (max 3.5s) against 36.2s (max 23.9s),
    and it does not depend on the provider supporting tool calls.
  - **The observer stops re-running on unchanged input.** The periodic cycle skips
    when no user turn arrived since the last successful cycle (measured: 4ms versus
    14.1s for a real dispatch), and its payload now carries at most 40 messages
    truncated to 400 chars instead of every excerpt from 10 sessions (live measure:
    31.9KB → 23.5KB).
  - **One file lock per turn instead of two.** `recordUserTurn` /
    `recordAssistantTurn` used to take the trajectory write lock twice (session
    upsert, then the turn insert). Measured on real SQLite: 8.69ms → 4.47ms per
    turn over 300 writes, byte-identical rows, on the `before_prompt_build` path.

## 2.2.7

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

## 2.2.6

### Patch Changes

- 5ad3954: Fix the OpenClaw PD plugin payload so a real `agent exec` round no longer times out at workspace-plugin publication. The shipped plugin component is now the self-contained `dist/bundle.js` plus its single native dependency (`better-sqlite3`): the historical `file:./core` rewrite and the inlined-dependency list are gone from `plugin/package.json`, so an install carries 322 files / 33 MB instead of 16,425 files / 126 MB (and OpenClaw's per-round plugin-source capture drops from ~19,167 files / 153 MB per build to 321 files / 33 MB). Also: the bootstrap executor is now delivered from the payload's own `release-manager` component instead of the executing package — during an update the executor used to re-deploy its own stale code, so `installs.json` regenerated by pre-PRI-1021 code could never converge; `release-locks/plugin` is regenerated for the lean manifest, and the plugin package's own manifest no longer lists `@principles/core` as a runtime dependency (it is bundled at build time). PRI-1037 S9.

## 2.2.5

### Patch Changes

- 07242b7: Legacy principle-injection removal: Runtime V2 activations become the only
  prompt injection authority.
  
  - Plugin: delete the unconditional `<evolution_principles>` block, the
    plugin-local selector shim (`core/principle-injection.ts`), inline
    probation injection (1000-char sub-budget and its session bookkeeping),
    cross-block dedup plumbing (`excludePrincipleIds`, `crossBlockDuplicateIds`,
    `all_deduped_against_legacy`), and probation feedback attribution
    (`handleProbationFeedback` / `recordProbationFeedback`). `prompt.ts` reads
    activations via `readActivatedPrinciples` only.
  - Core: delete `prompt-builder/principle-selection.ts`
    (`selectPrinciplesForInjection`, `formatPrinciple`,
    `DEFAULT_PRINCIPLE_BUDGET`, `InjectablePrinciple`,
    `PrincipleSelectionResult`, `PromptInjectionPart`) and the
    `evolution_principles` step in `truncateInjectionToBudget`.
  - Host runtime: drop the now-unused exclusion input and diagnostic fields from
    `buildActivePrinciplePromptContext`.
  - Event schema: `legacySelectedCount` / `legacyTotalChars` /
    `legacyTruncated` / `crossBlockDuplicateIds` stay optional for reading
    historical events; the plugin no longer emits them, so `pd principles stats`
    reports legacy counters only for turns recorded before this change.
  
  `<core_principles>` (static T-01..T-10 axioms) and Runtime V2
  `<directive>` injection are unchanged.
  
  Behaviour difference to know about before upgrading: a principle that lived
  ONLY in the legacy reducer (active/probation, no Runtime V2 activation) used to
  reach the prompt through the deleted block and no longer does. On the Owner's
  machine that set is empty — 0 of the 847 scanned prompt events ever carried a
  non-zero `legacySelectedCount`, so no turn ever showed a legacy-only principle.
  That census proves "no legacy-only injection happened here", not "every
  workspace is empty": if another workspace still holds active principles with no
  V2 activation, review them with `pd principles stats` and activate them through
  the Owner path before upgrading.
  
  Legacy probation therefore ends with this change: with no probation block there
  is no per-tool feedback attribution, so `recordProbationFeedback` (the only
  path that could promote probation → active at `PROBATION_SUCCESS_THRESHOLD`) is
  deleted too. Existing probation entries keep expiring
  (`probation_expired`) instead of graduating; promotion is Owner-driven through
  Runtime V2 activations.
- 53a285f: Legacy pruning-review chain removal (follow-up to the legacy principle-injection
  removal): the pruning audit log, its injection mask and the operator commands
  that wrote it are deleted, together with the dead legacy subtree reader.
  
  `pd-cli` takes a minor bump rather than a patch because two operator-visible
  subcommands disappear from the CLI surface. `pd runtime pruning report`,
  `explain` and `orphans` keep their contract; `pd runtime pruning review` and
  `pd runtime pruning rollback` are removed, so any script or habit that calls
  them must stop (they wrote a log that nothing reads any more, which made
  `archive-candidate` look like a governance decision that changed nothing).
  
  - Core: delete `runtime-v2/pruning-review-log.ts` (`appendPruningReview`,
    `listPruningReviews`, `PruningReviewDecision`, `PruningReviewRecord`,
    `AppendPruningReviewInput`) and `runtime-v2/pruning-mask.ts`
    (`buildMaskedPrincipleSet`, `getCachedMaskedPrincipleSet`,
    `clearPruningMaskCache`) and their barrel exports. `PruningReadModel` and
    `removeOrphanReferencesFromLedger` stay.
  - pd-cli: `pd runtime pruning` keeps `report`, `explain` and `orphans`; the
    `review` and `rollback` subcommands are gone (`rollback` existed only to
    un-mask a principle for the legacy injection block).
  - Plugin: delete `WorkspaceContext.getActivePrincipleSubtrees()`, which no
    production path called, and the Story A "masked legacy overlap" scenario that
    pinned the mask contract. Retire the `sync-plugin` npm entry point of the
    deactivated dev install chain (the refusing `scripts/sync-plugin.mjs` stub and
    its guard test stay).
  
  Nothing reads the historical `<workspace>/.state/pruning_reviews.jsonl` any more;
  existing files are left untouched and are now inert data.
  
  Prompt injection, pruning health reporting, orphan cleanup and the console
  health panel are unchanged: the mask only ever filtered the `<evolution_principles>`
  block that the previous step removed, so on this installation it had no effect
  left to lose.
- Updated dependencies [07242b7]
- Updated dependencies [53a285f]
  - @principles/core@1.297.4

## 2.2.4

### Patch Changes

- 7f1afe2: Legacy cleanup batch 1: remove retired code that had zero production consumers.
  
  - Gate A (`PainDiagnosticGate`) finally retired end to end: the core
    `runtime-v2/pain-gate` policy, its 14-name barrel surface, and the archived
    plugin adapter are deleted. Gate B (`TriggerController` + `evidence-triage`)
    remains the only admission authority.
  - Delete two orphan plugin core modules with zero production importers:
    `workflow-funnel-loader.ts` (stale duplicate of the core loader) and
    `thinking-os-parser.ts` (only two tests imported it; its pure parser moved
    to a test helper).
  - Delete the `@principles/host-runtime` pain-ingress re-export shim; its one
    production consumer now imports the core semantic authority directly, and
    the SPEC §8.2 matrix test moved next to that authority.
  - Reduce the deactivated legacy dev install scripts (`scripts/install.mjs`,
    `packages/openclaw-plugin/scripts/sync-plugin.mjs`) to their PRI-868
    refusal guard, deleting the unreachable installer bodies and their
    test-only helper libraries.
  
  No runtime behavior change: every removed module was unreachable or
  test-only after PRI-454 and PRI-868.
- Updated dependencies [7f1afe2]
  - @principles/core@1.297.2

## 2.2.3

### Patch Changes

- 004acb4: Unify the RuleCode textual-basis anchoring check (continuous verbatim span) across the scribe success boundary and the artificer intent preflight, feed scribe validator rejections back into the next model attempt with cross-epoch freshness, and add one bounded authenticated source-correction recovery per rule candidate that CAS-reopens the original needs_human_review artificer on the new scribe epoch. Leases now count attempts per revision epoch while run ordinals stay globally sequential, so reopened epochs actually receive their original maxAttempts. The bundled Console (ships inside create-principles-disciple) gains an authenticated source-correct-once entry whose receipt binds the Owner actor, binding revision, artifact digest and stop reason. Owner review R6: bash-command risk classification is unified across the host gate, the OpenClaw enrichment and golden-trace replay (git mutations and arbitrary code execution count as mutating); approval-gate rules must keep read-only investigation allowed under not_approved, verified by a system-generated counterfactual; the scribe success boundary rejects undeclared approval dependencies.
- Updated dependencies [004acb4]
- Updated dependencies [c7d3f29]
  - @principles/core@1.297.1

## 2.2.2

### Patch Changes

- e1d6ffc: PRI-1023: retire the `openclaw-cli` sub-agent runtime backend (ADR-0029). pi-ai is now the only backend PD executes internal agents on; OpenClaw stays supported as a *host*, never as a delegated CLI agent session. Legacy `type: openclaw` profiles still parse, redact and list, but they are read-only: readiness always answers `needs_setup` with a pi-ai next action, `createAdapterConfigFromProfile` fails loud instead of producing an adapter, the console no longer offers, creates or updates the retired type (existing profiles stay listed and labelled retired, editable only by deleting and recreating them as pi-ai), and the `--openclaw-local` / `--openclaw-gateway` / `--agent` CLI flags are gone in favour of `reason: 'retired_runtime_kind'` refusals. Rollback is source-level: revert this PR.
- Updated dependencies [e1d6ffc]
  - @principles/core@1.297.0

## 2.2.1

### Patch Changes

- 1b13597: SPEC-PD-PAIN-RECALL-CLI-001: new read-only `pd pain recall` command — recalls the historical pains a principle verifiably derives from, so a host Agent can check a principle's origin, trigger boundary, or current-situation fit on demand. Only two authoritative association edges are honored (`reuseEvidence[].painId`; `derivedFromPainIds` resolved through its production contract as candidate ids via `tasks.input_ref`), results dedup by real pain id while keeping every evidence ref, `--context` re-ranks deterministically without any model/network call, and per-source availability separates `not_recorded` from `unreadable` (`source_missing`/`source_unreadable` never masquerade as `no_matches`). All three hosts' `pd-cli-operator` skills (Codex plugin, OpenClaw en/zh templates, WorkBuddy adapter) now document when to call it, how to read the JSON contract, and the diagnosis-is-not-owner-statement rule.

## 2.2.0

### Minor Changes

- 0f2d1fb: PRI-1020: Owner-declared context windows (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001). A new optional `promptBudget` section in `.pd/config.yaml` lets the Owner declare a model's real context window (`declaredContextWindowTokens` + optional per-host `hosts` overrides). It is tier 0 of the injection budget chain — outranking host-reported windows and the model catalog — and scales the budget with the same formula as #2093 (262144 tokens → 4096 chars, cap 16000). This unblocks Codex/WorkBuddy hosts whose adapters carry no window facts and whose custom model ids can never match the installed catalog (previously locked at the 2000-char fallback forever). Console surfaces forecast under the declared basis when no fresh runtime observation exists; a fresh observation still wins. Delete the section to roll back to the previous behavior. Config validation fails loud on malformed values (policy plausibility bounds, closed host set, unknown keys).

### Patch Changes

- Updated dependencies [0f2d1fb]
  - @principles/core@1.296.0

## 2.1.12

### Patch Changes

- 5c383e5: Unify PD host skills around four consistent capabilities, clarify Owner governance and evidence boundaries, and align the published skill bundles and Codex recovery guidance.
  
  Review-round additions: `pd run list/show` gain an optional `--workspace` (governance-workspace reads independent of cwd); Codex skills route every shipped script through `pd-locate.cjs --exec` — one authoritative locator that resolves the plugin root once, fails loud on marketplace ambiguity or a missing script instead of silently falling back to an older version; WorkBuddy near-miss explicit-statement prefixes get an actionable format notice; `pd-review` startup text no longer presents CLI approval as an agent fallback.

## 2.1.11

### Patch Changes

- 765d5c4: Decouple the signal_confirmations batch consumer from the correction_observer flag (AUDIT-P2-04, 2026-10-21 remediation): the periodic cycle now starts when signal_collector is enabled (default on) even with correction_observer off (default), so persisted pending confirmations are consumed instead of remaining invisible permanent-pending records. Keyword optimization remains exclusively gated by correction_observer and is never silently enabled. Batch skips due to an unavailable classifier are now counted (stage2BatchSkipped) and pd config doctor classifies backlog-plus-skip as degraded with an actionable next action.
- d00ea5c: Signal detection sync-path and observability hardening (AUDIT-P2-01/P2-02, 2026-10-21 remediation): defer all health-counter file writes off the before_prompt_build synchronous call stack (degraded/zero-hit paths previously did a synchronous read-modify-write per message); add stage2Invocations and stage2BatchSkipped counters with backward-compatible signal-health parsing and pd config doctor display; add sync-path regression tests and a repeatable detectSync performance baseline. SQLite queue records stay synchronous by design.
- Updated dependencies [765d5c4]
  - @principles/core@1.295.2

## 2.1.10

### Patch Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.
- Updated dependencies [d3796e4]
  - @principles/core@1.295.0

## 2.1.9

### Patch Changes

- 0dc0431: chore(deps): bump @sinclair/typebox 0.34.49 -> 0.34.52（#2087）。typebox 是 core / plugin / console 的运行时 dependency，console 随 installer 分发，故 core、plugin 与 installer 各声明 patch。
- Updated dependencies [0dc0431]
  - @principles/core@1.294.2

## 2.1.8

### Patch Changes

- d91b9e0: PRI-1011: an LLM run whose output budget the provider rejects now recovers instead of burning all retries on the same rejected value.
  
  - core: `completeWithRetry` recognises the "requested max_tokens exceeds the maximum output tokens" signature (resolved error responses and thrown errors alike) and halves the budget for the next attempt of that same run — a profile that was never rejected keeps sending exactly what it sends today. A profile that relies on pi-ai native defaulting gets an explicit number for the retry, because resending `undefined` would resend the value the provider just rejected.
  - The ladder stops at a 4096 floor: below that a structured answer is routinely cut off, so further halving would trade a provider rejection for a silent truncation. At the floor the run still fails loud as `execution_failed` with the provider evidence intact.
  - Each step emits an observable `llm_max_tokens_downshift` event (from/to, provider, model, attempt, provider evidence), so the Owner can see what was tried rather than only that something failed.
  - Rate limits, timeouts and unrelated 4xx keep their existing classification and trigger no downshift.
  
  This release train patches `@principles/core`; the correction observer and the other internal agents call it through the bundled `principles-disciple` plugin, and the installer bundles the plugin, so both must be declared in the same plan (release-intent rule N-5/C4). No plugin or installer code changes.
- Updated dependencies [1eb5293]
- Updated dependencies [d91b9e0]
  - @principles/core@1.293.3

## 2.1.7

### Patch Changes

- 807fcab: 修正纠正词库到顶后学习通道冻结的根因：满 200 词时按证据淘汰最没用的学习词（seed/user 永不被淘汰），不再抛错；UPDATE/REMOVE 与 ADD 共用同一条词身份规则，未命中只记一次可读跳过；拒绝把动作词当 term 入库；学习不再删除 Owner 播种词；每次词库变更进 SYSTEM 日志。Stage2 回写不再用判词覆盖命中词，观察员据此拿到真实的 REMOVE 证据。
- Updated dependencies [807fcab]
  - @principles/core@1.293.1

## 2.1.6

### Patch Changes

- 06152af: Connect Codex Owner-labelled behavior evidence to the shared internalization preflight. Reuse one validated assembler across OpenClaw, Codex and evidence attach/resume; read trajectory data without creating or migrating it and preserve host-specific semantics. Missing labels reach Owner review without model calls or attempts; missing/corrupt sources remain observable source faults.
- Updated dependencies [574954a]
  - @principles/core@1.293.0

## 2.1.5

### Patch Changes

- eaf52c4: PRI-982 (SPEC-PD-IAER-001 FR-02/FR-04/§4.2): consumer-side evidence preflight + authoritative channel routing for Artificer. The shared consumer cycle resolves the target channel from `pi_metadata.channel` (seed-time bridge authority): only `code_tool_hook` tasks enter ArtificerL2, prompt-channel tasks keep their legal non-L2 pipeline, unresolvable channels refuse to guess. `code_tool_hook` tasks pass a new `preflightArtificerOwnerEvidence` gate BEFORE any runner construction: no Owner selection or an invalid one atomically transitions the task to `needs_human_review` (CAS via `updateTaskIfDiagnosticJsonUnchanged`, humanReviewContext with the stable FR-04 reasonCode + nextAction) with zero LLM calls, zero run records and no attemptCount consumption; a missing host `behaviorEvidence` port degrades observably and leaves the task pending (SPEC §6.2). New optional PITaskMetadata field `ownerEvidenceSelection` (single shape authority shared with the readiness gate; bad values fail the whole metadata closed). The OpenClaw auto-consumer wires the production `BehaviorExamplePackAssembler` through the port (same assembly contract as run-rulehost). ArtificerRunner/prompt builder become channel-aware so the evidence contract no longer kills prompt-channel tasks, while injected packs keep full v2 echo protection on every channel. New telemetry events `artificer_evidence_readiness_checked` / `artificer_blocked_on_owner_evidence` (the latter persisted via the workspace critical-events allowlist).
- eaf52c4: PRI-983 (SPEC-PD-IAER-001 FR-03/FR-06/FR-07): Owner evidence attach and controlled resume. New `pd runtime internalization evidence list|attach|resume` command group (all default dry-run, `--confirm` mutates): list surfaces Artificer tasks blocked on evidence (needs_human_review + stable FR-04 reasonCode) with pain linkage, missing fields and next actions; attach assembles through the production BehaviorExamplePackAssembler and persists the Owner selection into `pi_metadata.ownerEvidenceSelection` via the narrow diagnosticJson CAS with new provenance fields (revision, contentDigest, ownerOperation, attachedAt — ABSENT=legacy, single shape authority shared with the readiness gate); the task stays needs_human_review (attach never unblocks). resume re-assembles, verifies the stored sha256 contentDigest (mismatch → `owner_behavior_examples_stale`; cross-session → `owner_behavior_examples_scope_mismatch` via a new typed, structural scope-error classification in the plugin assembler — no message sniffing) and performs the atomic authority reset through the single recovery authority `ownerRetryNeedsHumanReviewTask`, which gains an optional CAS precondition (expected diagnosticJson + expected status) so at most one concurrent resume wins (T06); the attempt-budget reset is explicit, digest-verified and audited with previousAttemptCount in the existing `.state/recovery_actions.jsonl` append-only log. FR-07: the run-rulehost BEP gate and its confirm-time assembly now derive refusal reasons from the same shared Evidence Readiness judgment (`assessEvidenceReadiness`) the consumer preflight uses — identical inputs produce identical stable reason codes on both production entries, with no V1 fallback and unchanged command parameters. New telemetry events `artificer_owner_evidence_attached` / `artificer_owner_evidence_resumed` (bounded payloads, no raw trajectories).
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
  - @principles/core@1.292.2

## 2.1.4

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.
- Updated dependencies [ccc04eb]
  - @principles/core@1.292.1

## 2.1.3

### Patch Changes

- 6e677f8: fix(release): 把 openclaw-plugin 的 `@principles/core` 依赖范围对齐到一个**已发布**版本。
  
  ## 问题
  
  `packages/openclaw-plugin/package.json` 声明 `"@principles/core": "^1.291.6"`，
  但 **1.291.6 从未发布到 npm**（registry 上 `@principles/core` 的 latest 仍是 1.291.5）。
  
  该范围由上一个 Version PR（#2015）的 changesets「Updated dependencies」机制自动写入，
  而那次发布从未执行，范围就此悬空。一旦某个 Version PR 把 core 继续 bump（例如 1.291.7），
  `^1.291.6` 的下界就不再等于 workspace 版本，`decidePending()` 判为 `broken`，
  `packages/openclaw-plugin/tests/package/published-host-runtime-bundle.test.ts`
  （以及 `test:host-runtime-parity`）随即抛错：
  
  ```
  @principles/core@^1.291.6 resolves to nothing on the registry and is not a
  changesets-materialized version of this workspace (1.291.7) — a genuinely
  unresolvable publish range.
  ```
  
  ## 修法
  
  把范围改为 `^1.291.5`——registry 上真实存在的版本，于是 `decidePending()` 走
  `published` 分支：套件**真实运行**（而非因 pending 窗口被跳过），实际完成
  `npm pack` → 隔离安装 → import bundle 的完整发布契约验证。
  
  这不是降低需求：`^1.291.6` 本就是 changeset 自动生成的，不代表 plugin 的真实最低
  core 版本。合并后 changesets 会在下一个 Version PR 中把该范围自动对齐到 core 的新版本。
  
  ## 附带影响
  
  `package-lock.json` 同步更新。
  
  > 注：1.291.6 / 2.1.2 这两个已 materialize 但未发布的版本仍悬在发布流程上，
  > 需要单独补发布或由 release train 处理——不在本 changeset 范围内。
- Updated dependencies [6e60d84]
- Updated dependencies [0f94f8c]
- Updated dependencies [4ba83b7]
- Updated dependencies [5e794be]
  - @principles/core@1.292.0

## 2.1.2

### Patch Changes

- 69fa3f3: chore(deps): bump js-yaml 5.4.1 -> 5.4.3（#2011）。js-yaml 是 core / host-runtime / plugin / pd-cli / console 的运行时 dependency，console 随 installer 分发，故这 4 个可发布包与 installer 各声明 patch。
- Updated dependencies [69fa3f3]
  - @principles/core@1.291.6

## 2.1.1

### Patch Changes

- 6317a63: Keep unresolved content references unresolved across evidence replays (Phase 1 closeout review P2-2). The evidence producers treated the STORED contentRef as an opaque truthy object when rebuilding an observation for a replayed source event: an already-stored `revision_reference_unresolved` reference (no payloadDigest — e.g. an activation whose artifact is missing) was re-emitted as `resolution: 'resolved'` without a digest. The normalizer rejects `resolved`-without-digest before the store's idempotent dedup branch runs, so replaying the SAME source event failed with `observation_contentRef_resolved_requires_payloadDigest` instead of landing as an idempotent duplicate — "record count unchanged" was the result of rejection, not idempotency (the real 2026-10-11 replay probe hit exactly this). Resolution is now upgraded to `resolved` only when a payloadDigest is actually present; digest-carrying (resolved) replays keep their digest and dedup as before. Fixed at all four producer sites (Codex prompt delivery + Codex deny chain, OpenClaw prompt delivery + gate enforcement chain); validator, oracle, and store semantics unchanged. `create-principles-disciple` rides along because the installer bundles the plugin. Regression tests drive the real recorder → ingress → store boundary on both hosts: unresolved first-record + replay lands as `duplicateCount: 1` with the original resolution preserved, and a new ingress boundary test pins digest-less-batch replay as an idempotent duplicate plus same-key-different-content as a reported conflict.

## 2.1.0

### Minor Changes

- d5732f8: PD v2 Phase 1 Evidence Foundation (ADR-0027): normalized intervention evidence ledger.
  
  - core: intervention evidence contract + deterministic normalizer (rc-1..rc-5 trust boundary, anti-forgery cross-field rules), append-only SQLite ledger tables inside the existing state.db (idempotent same-source replay, reported source conflicts, immutable records, activation occurrence snapshots), busyTimeoutMs connection option, and the four-query audit read contract.
  - host-runtime: shared intervention evidence ingress — the single validated entry every host source uses; never throws, never waits on locks (busyTimeoutMs 0), degrades with structured reason + nextAction.
  - openclaw-plugin (principles-disciple): evidence wiring on both legacy and shared routes — prompt delivery attempts (submitted/attempted, host consumption never claimed), enforcement chains on gate block/auto-correct (runtime_loaded delivery, runtime_verified application with explicit proof boundary, episode, effect), agent_claimed self-report mirroring; gated by the existing principle_receipt_ledger flag.
  - codex-adapter: evidence adapter on the shared ingress — UserPromptSubmit delivery attempts after the durable event-log line, deny chains recorded only after successful stdout encoding; honest capability matrix (self_report Unsupported, enforcement Unknown per PRI-780).
  - create-principles-disciple (ships pd-console): four read-only evidence-audit queries under /api/v1/receipts/evidence-audit plus the authenticated Owner outcome input POST /api/v1/evidence/outcomes (closed body contract, server-derived actor), and an evidence-audit section on the principle detail page.
  
  No effectiveness scoring, ranking, or automatic governance action anywhere (Phase 1 records facts only).

### Patch Changes

- 0b981bb: OpenClaw 提示词构建事件记录实际宿主与独立事件身份；旧日志缺少来源时保持未知，避免同 run 跨宿主或多次构建被合并。
- Updated dependencies [d5732f8]
- Updated dependencies [0b981bb]
  - @principles/core@1.290.0

## 2.0.10

### Patch Changes

- 34ba089: Console approval cards no longer render the internal `unlinked:<artifactId>`
  machine id as the card title on the second path that still produced it
  (PRI-941). PRI-940 closed the case where the pinned draft artifact has left the
  artifact store; an artifact row that still exists can degrade the same way — its
  content yields no extractable description and its lineage resolves to nothing,
  so the grouping key becomes `unlinked:<artifactId>` while `artifactUnavailable`
  stays unset, and that machine id was used as the Owner-visible title. The UI
  title rule now refuses any title shaped like the synthesized grouping key, and a
  card whose title actually degraded states both reasons ("lineage cannot be
  resolved to a principle, and no readable title could be extracted from its
  stored content") instead of going blank without explanation — a candidate that
  does have a readable title gets no warning. `artifactUnavailable` keeps its
  original meaning: the PRI-940 wire contract still asserts that an existing
  artifact carries no such flag. Approve/edit/reject behavior, the `unlinked:`
  grouping key and the ledger itself are unchanged.
- c66c956: Two "view the full evidence chain" links in the console now open a page instead
  of a blank screen (PRI-942). Both pointed at `/evidence`, a route that has never
  been registered: the console's inner route table has no wildcard fallback, so the
  sidebar stayed put while `<main>` rendered nothing — the link looked like a
  failure of the evidence chain rather than a dead address. They now point at
  `/pain`, the only page in the product that actually fetches and renders the
  evidence chain, and it needs no id, so it cannot 404 and never puts a machine
  identifier in the URL. A new static guard in the navigation test walks every
  in-app link the console UI writes with a visible path: literal `to` targets in
  all their quote forms, plus the static part of a target that only becomes dynamic
  after an interpolation marker. Each must resolve against the route table App.tsx
  already publishes, so the next dead link fails CI instead of showing up as an
  empty panel. Landing is not anchored to the individual candidate yet (it opens
  the top of the chain list); per-candidate anchoring is tracked separately.

## 2.0.9

### Patch Changes

- 71c8c93: Console approval cards no longer render the internal `unlinked:<artifactId>`
  machine id as the card title when the pinned draft artifact has left the
  artifact store (PRI-940). Real case: a pending approval pinned to a scribe
  revision that a later run superseded showed `unlinked:pi-art-scribe-…` as the
  card title, and the Owner could not tell what the card was about. The grouped
  model now reports `artifactUnavailable` for such cards; the UI replaces the
  machine id with the localized untitled copy and shows a visible note
  explaining that the draft original is gone (likely superseded), that
  rejecting is a safe choice, and where the raw artifact ID remains reachable
  (the edit section's current-artifact field). Approve/edit/reject behavior
  and the `unlinked:` grouping key are unchanged.

## 2.0.8

### Patch Changes

- df9e555: PRI-917 v0.3.3 (OD-PRI917-05): Reuse Review Gate — automatic candidate intake now consults the semantic reuse evaluation capability before creating a Principle.
  
  A `reuse` recommendation parks the candidate (`refused/reuse_pending_owner`): no Principle is written, no evidence is appended, the candidate stays pending for the Owner, and the bridge emits an observable `reuse_gate_triggered` event plus a `reuse_review_required` outcome pointing at `pd candidate review --decide reuse|create`. `create`/`uncertain` recommendations and every evaluation failure degrade to normal creation (learning never blocks). `reuseEvaluation.enabled=false` restores the exact pre-v0.3.3 behavior.
  
  Also fixes the R5 "two-heads-block" defect: `pd candidate review --decide reuse` no longer lets the PRI-442 admission pre-check reject low-confidence candidates — a reuse verdict creates nothing, so the ledger-quality gate does not apply (the `--decide create` pre-check is unchanged).
  
  PR review fixes (4×P2, PRI-938): the bridge cache key now folds in the reuse-gate switch so a long-lived host picks up `reuseEvaluation.enabled` toggles in both directions (T11 rollback without a restart); mixed batches and replays keep parked candidates visible (`reuse_review_required` degraded outcome, Codex worker `reuseReviewRequiredCandidateIds`, OpenClaw `PAIN_SERVICE_REUSE_REVIEW_REQUIRED` log gated on the park disposition); `pd diagnose` / `pd pain-retry` render parked candidates with review guidance and exclude them from `internalize` next-action lists.
  
  Follow-up review fixes: evaluation profile and timeout changes invalidate the cached reuse hook. Replay verifies the original diagnosis admission and performs a read-only reuse check before reporting a parked candidate, preserving failed-intake and gate-disabled behavior without additional persisted state.
  
  Owner-approved configuration hardening: constructing CandidateIntakeService with both reuseRecommendation and reuseDecision now fails explicitly before either callback or any candidate mutation, instead of silently prioritizing the decision channel.
- Updated dependencies [df9e555]
  - @principles/core@1.289.0

## 2.0.7

### Patch Changes

- 7421049: The console's prompt-injection budget forecast now mirrors the production
  selection policy instead of silently defaulting to the legacy FIFO prefix
  (PRI-935). The forecast previously called the budget selector without its
  round key, which did not make it conservative — it selected a different
  policy, one that structurally excludes the newest activation from every
  truncated selection. The console therefore told the Owner an approved
  principle "will NOT enter agent behavior until older ones are deactivated"
  while the live injection path rotates and injects it within a bounded number
  of user turns, pushing Owners to deactivate healthy principles.
  
  buildLivePromptInjectionProjection now accepts the caller's round key and
  reports the policy it actually ran, the eligible count, whether production
  rotates on this route, and the set of activations reachable under some round.
  Reachability is a property of the policy rather than of a single round, so a
  console with no session round key can still distinguish an activation that is
  merely rotated out of the current window from one that is genuinely starved.
  Approve now emits injection_budget_queued for the queued case — with a bounded
  "within at most N consecutive user turns" statement and an explicit note that
  deactivating older principles is not required — and reserves
  injection_budget_excluded for real starvation, no longer asserting a FIFO
  ordering the production route does not use. The pre-decision queue badge and
  both locales follow the same policy, and the raw English server text is
  collapsed behind a native details element so the toast no longer renders as one
  mixed Chinese/English block (still preserved verbatim).
  
  The shared host route deliberately passes no round key and continues to report
  legacy_fifo_prefix_v1, so cross-host fairness remains PRI-930 and is not
  claimed here. All new projection fields are optional; payloads without them
  validate as before and render policy-agnostic copy.
- Updated dependencies [b50ec74]
  - @principles/core@1.287.7

## 2.0.6

### Patch Changes

- 276efe4: A workspace pointer that does not name one fixed directory is no longer
  resolved. A value that lost its separators in transit —
  `"D:.openclawworkspace"` for `D:\.openclaw\workspace` — used to be handed to
  `path.resolve()`, which turned it into a plausible absolute path that depends
  on the process working directory; a root-relative value such as `\workspace`
  was anchored to whichever drive the caller was on. The same config could then
  send governance state (`.pd/state.db`, `.state/trajectory.db`) to a different
  directory depending on which process read it, with no warning.
  
  The plugin now skips such a candidate, continues with the next declared source
  (env > config > default is unchanged), and logs the refusal together with the
  source it fell back to. The installer refuses such a workspace before any side
  effect, rather than only when writing the config pointer. Values that carry
  their own drive, or a UNC share, are unaffected (PRI-931).

## 2.0.5

### Patch Changes

- 50ed22e: Prompt principle injection now rotates deterministically under the fixed
  2000-char budget instead of always packing the oldest prefix, so a live,
  eligible, individually-fitting principle can no longer be permanently starved
  by its position (PRI-904). The rotation round is the session-local user-turn
  ordinal already persisted in the trajectory database — an existing fact, read
  through the registered trajectory-store seam — so consecutive rounds advance
  by exactly one and N rounds cover all N eligible positions: a bounded
  opportunity window with no new persisted scheduling state, no randomness and
  no clock. Non-fitting entries no longer terminate the scan; oversized entries
  are reported separately; the injection event carries selectionPolicy,
  eligibleCount, rotationStartIndex, the round ordinal that produced the
  selection, and schema-bounded dropped/oversized activation id lists (max 16)
  so truncation is explainable and traceable. The legacy FIFO prefix behavior
  remains the rollback baseline whenever no round ordinal is available.
- Updated dependencies [50ed22e]
  - @principles/core@1.287.6

## 2.0.4

### Patch Changes

- 4ced615: OPT-002 (runtime-v2 barrel narrowing): the plugin's satellite bundles no longer pull the LLM SDK graph. Six shared plugin modules switched their VALUE imports from the `@principles/core/runtime-v2` barrel to the eight narrow leaf subpaths (type-only barrel imports unchanged; exported names unchanged), and `@principles/core` exports gained those additive subpaths (`./runtime-v2/store/workspace-leak-guard`, `./runtime-v2/feedback/redact-sensitive`, `./runtime-v2/types/event-types`, `./runtime-v2/trajectory-schema`, `./runtime-v2/internalization/{rule-host-input-builder,rule-context-v2,behavior-example-pack,tool-semantic-registry}`). governance-audit.js drops 2,783,013 → 70,786 bytes (−97.5%) and rulehost-evidence.js 2,826,401 → 60,244 bytes (−97.9%); bundle.js is byte-identical (4,151,557) — the main package keeps its LLM runtime through its own direct barrel import. `runtime-v2/index.ts` and all existing exports are untouched. A build-level satellite purity guard (`scripts/build/check-satellite-purity.mjs`, wired into `esbuild.config.js`) now fails any plugin bundle build that reintroduces pi-ai / pi-agent-core / anthropic / openai / genai / undici inputs into the satellite outputs, so the invariant no longer rests on discipline alone.
- Updated dependencies [4ced615]
- Updated dependencies [de38d90]
  - @principles/core@1.287.3

## 2.0.3

### Patch Changes

- df43600: PRI-899: effect receipts now carry the activation that produced them, so behavior evidence JOINs back to its activation. The `principle_applications.activation_id` column, the optional `recordPrincipleApplication` input and the presence-path propagation all already existed — every EFFECT write point simply passed nothing, leaving 93/93 effect rows NULL and `JOIN activations` at 0. The legacy hook path now passes `report.liveDecisionActivationId` for `rule_blocked` and `auto_correct_applied` (that value was already in scope and already consumed by the `rulehost_evaluated` event); the shared-gate deny path recovers the same fact from the `metadata.evaluations` live entry and threads it through `accountSharedDeny`; and the prompt-channel `self_reported` row resolves the reported principle to the activation carried alongside it, reusing the single pairing derivation that already fed the presence receipt. Unattributable decisions — no winner, shadow-only, or absent metadata — still write an UNLINKED receipt exactly as before, so lineage is never fabricated and shadow activation ids are never promoted to live.
  
  PRI-900: adds an experiment-level Behavior Signature declaration (`docs/experiments/pri-836/behavior-signature.json`) that reuses a principle artifact's `IntentContractV1` verbatim for Target Behavior / Forbidden Pattern / Evidence Source / Expected New Behavior, and adds only the three fields the acceptance spec marks as new: eligible opportunity, previous behavior (B0 failure pattern, frequency and observed evidence), and before/after observation windows split by `created_at` rather than session (exposed sessions are long-lived and would mix before/after). A repo-wide guard validates every such declaration with the real `isValidIntentContractV1` and rejects declarations that fork their own copies of the contract fields. No new table, runtime, Behavior Engine or storage — the declaration is one JSON file per experiment, and behaviour adjudication stays with the Owner (`adjudication.status = not_evaluated`).
- edbbcd9: RAH-3 (PRI-907): complete the release-artifact content boundary. @principles/install-layout and principles-disciple (openclaw-plugin) production builds now exclude compiled tests (tsconfig.build.json; plugin build:types declaration emit filtered too) with the same fail-loud dist hygiene assertion as RAH-1. The installer bundle script (create-principles-disciple) filters compiled test artifacts out of every payload copy AND asserts zero test artifacts across all payload components after materialization — test code can no longer reach user machines even if a future package forgets its build-boundary guard. A repo-level scan (check:workspace-artifacts, wired into verify:merge) backstops all workspace dist trees.
- 8b7b775: Security audit run-1 remediation (findings verified against eabbde6d, applied on ccc69252):
  
  - **RuleCode enforcement is now content-bound** (audit HIGH `rulecode-approval-content-unbound`): the production gate and the OpenClaw plugin RuleHost re-verify the current `pi_artifacts` row against the `activation_decisions.artifact_digest` recorded at Owner promotion time before compiling it. A workspace-local rewrite of `content_json` (or lineage fields) is now skipped with a structured `artifact_content_tampered` warning instead of silently executing unapproved code. Rows without a recorded decision (legacy activations) keep their prior behavior. Adds `mapPiArtifactRow`/`PiArtifactRow` exports (the single `pi_artifacts` row→snapshot mapping) so enforcement reproduces the promotion-time digest byte-for-byte.
  - **Replay evaluate is hard-bounded** (audit MEDIUM `rulecode.replay.in-process-evaluate-no-hard-timeout`): pre-activation replay runs each evaluate call through a precompiled vm script with a 2000ms hard timeout — a looping LLM-authored candidate now fails its replay case instead of hanging the console server, evaluator worker, or CLI process.
  - **Governance-store unavailability leaves a durable trace** (audit MEDIUM `gate-failopen-allow-on-state-corruption`): when `state.db` is missing or unreadable, the gate/plugin record a best-effort marker under `~/.pd/enforcement-health/` (outside the agent-writable workspace), and the console governance read model distinguishes "state.db deleted after initialization — enforcement degraded (fail-open)" from a never-initialized workspace.
  - **Console refuses unauthenticated non-loopback binds** (audit MEDIUM `pd-console-noauth-nonloopback-bind`): the loopback-only invariant now keys on the effective authentication state (token-less default included), not just the explicit `--no-auth` flag.
  - **Plugin honors an explicit conversation-access opt-out** (audit LOW `openclaw-plugin:conversation-access-autofix-overrides-explicit-owner-opt-out`): the auto-fix repairs only an absent `allowConversationAccess` flag; an explicit `false` (the documented turn-off) is preserved and surfaced as an honored Owner opt-out instead of being silently rewritten on every gateway start.
- Updated dependencies [99e6a8c]
- Updated dependencies [8b7b775]
- Updated dependencies [9d98f89]
- Updated dependencies [92074a0]
  - @principles/core@1.287.2

## 2.0.2

### Patch Changes

- 8424d60: Baseline-cutover accounting for the unpublished source delta between the registry baseline (2.0.1, published from fb397452) and current main: pain/llm hook refinements and the plugin sync script update carried after the 2026-09-19 release train. The version alignment to 2.0.1 is a starting point, not a claim this content shipped.
- Updated dependencies [8424d60]
  - @principles/core@1.287.0

## 1.10.0

### Minor Changes

- 650ae5a: ## v1.9.1: WebUI Data Source Fixes

  ### Phase 16-20 Complete

  - **Phase 16**: Data Source Tracing - mapped all 4 WebUI pages to API endpoints
  - **Phase 17**: Overview Page Fix - fixed `/api/central/overview`, `/api/overview`, `/api/overview/health`
  - **Phase 18**: Loop/Samples + Feedback Fix - fixed `/api/samples`, `/api/feedback/*` data sources
  - **Phase 19**: Gate Monitor Frontend - fixed `/api/gate/stats`, `/api/gate/blocks` types
  - **Phase 20**: E2E Validation - 19 regression tests added for all API endpoints

  ### Bug Fixes

  - Fixed `evolution-worker.ts` missing `runtimeAdapter` parameter
  - Fixed `nocturnal-train.ts` mode field type annotation
  - Fixed `sync-version.sh` to include `create-principles-disciple` package

  ### Infrastructure

  - Added `@changesets/cli` for monorepo version management
  - Added `data-endpoints-regression.test.ts` with 19 tests
