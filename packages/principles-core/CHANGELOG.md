# Changelog

## 15.0.1

### Patch Changes

- 46799df: Use the same bounded correction observer deadline on all supported hosts, honor shorter parent/caller budgets, and distinguish verified model timeouts from invalid or explicitly truncated outputs. Also recognize API keys saved in the PD Console through the same credential resolver used at model dispatch, without exposing key values.
- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.

## 15.0.0

### Major Changes

- 6461341: Narrow the product `./runtime` export surface (PRI-1379, docs/architecture/PD-complexity-reduction-audit.md T5/C6): 40 lab-only symbols (synthetic baseline, proven-channel baseline, pain-flood simulation contracts) are removed from the `@principles/core/runtime` barrel. 31 of them are re-exposed through the new narrow `@principles/core/runtime/lab` subpath consumed by the pd-cli lab commands and their runner services; 9 symbols with zero production consumers are removed without re-export. `MVP_CHANNELS` stays on `./runtime` because pd-console production code (ApprovalsConsoleModel, approvals routes) consumes it. In-repo consumers are repointed in the same change; see the PRI-1379 records in export-admissions.json. pd-cli (import repoint only, CLI behavior unchanged) and the bundling installer are declared patch per the release-intent guard (N-3 / C4).

### Patch Changes

- c37583f: Fail Stage A closed on assembler-declared evidence-integrity states (missing critical evidence, truncated evidence, cross-session, unknown provenance) before model invocation, with PRI-1365 acceptance replays for the #39/#41 counterexample shapes.
- 99fe057: Keep authored INTENT on each user turn across hosts with a shared UTF-8 delivery budget and current-turn section receipts.
- 0a7a022: Make orphan diagnostic recording idempotent when an already-persisted orphan Post is reprocessed: Post redelivery or verified-outcome replay no longer inserts duplicate `orphan_post_tool_call` coverage diagnostics, while a brand-new orphan Post still records exactly one diagnostic and normal Pre-Post linking or late Pre backfill is unchanged. Bundled installer `create-principles-disciple` is declared patch per the release-intent guard (N-3 / C4); repository-side M5 Observatory maintenance scripts (`scripts/dev/`) carry no runtime release surface.
- b71e106: Distinguish a completed one-request idle audit with unusable model output from an execution whose completion cannot be verified. Invalid output still fails the audit.

## 14.9.2

### Patch Changes

- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.

## 14.9.1

### Patch Changes

- 828fa0b: Do not offer recovery for an obsolete owner briefing whose exact approval has already been decided. Recheck that approval in the existing recovery transaction, preserving the original run and leaving still-pending briefings and other failed tasks recoverable.
- 5d1218b: Consolidate equivalent principle scoring batch accounting, remove unused duplicate intervention schema definitions, and keep independent Owner decisions visible beside pending approvals. Preserve the authoritative recovery, evidence and audit implementations in main.
- 250b3eb: Bind intent drift assessments to complete delivered sections and current workspace/language/version, and preserve exact rule-assessment task lineage and explicit manual submission.
- fa698d0: Keep idle audit preparation, unique observation reservation, daily budget, transport attempts, verified results, and completion uncertainty distinct. All three hosts use the same bounded selection, dispatch deadline and authoritative read report. No new audit retry loop, model substitution, or permission layer.
- 95556da: Use the existing profile availability contract for explicit pre-response SDK transport exceptions in the Pi adapter, rather than repeatedly trying output formats on a known unavailable route. Preserve the authorized profile order and existing response, deadline, single-request, and nonavailability guards.
- 496a60e: <!-- coderabbit-ai-generated:v1 -->
  
  <!-- coderabbit-ai-generated-section:v1:fbace3bceae75c173af7d386ee04b49f6b6b7f37f1242828de8f3a20558085f2 -->
  
  Show Companion notices by default. First live blocks and host restrictions include the rule name and approval time. Workspace evaluation failures show a failure title without an approval time and open the enforcement status panel. Cite a unique native `tool_call:<id>` in diagnosis prompts, keep the host source on stall inbox admissions, keep Codex plugin bindings out of the trusted bundle, and refresh an existing OpenClaw plugin when the workspace schema upgrades.
  
  <!-- /coderabbit-ai-generated:v1 -->
- 5c0e654: Allow all three hosts to prepare source-linked rule review drafts through the ordinary authorized native replay path, without a pilot-only permit or fixed reviewed phrase. Preserve independently verified pilot reviews, exact source and approval checks, and shadow-before-enforcement.
- f1bcde7: Keep failed diagnosis recovery atomic and explicitly scoped. Preview the full current family, preserve completed stages, reject stale confirmations and unapproved attempt-budget extensions, and report the actual recovered members.
- 71650ef: Keep expired-lease repair and late execution writes tied to the exact run acquisition. Report historical running rows without a verified binding rather than guessing their outcome or relabeling them while a newer run is live.

## 14.9.0

### Minor Changes

- 94cf544: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.
- 87518a1: Enable OpenClaw dual-slot `appendContext` per-turn principle injection by default (`contextInjection.dualSlotAppendContext: 'on'`), keeping `alwaysOn` principles in `prependSystemContext` for KV-cache prefix stability while routing dynamic principles to `appendContext` under 4-slot `SIZE GUARD` budget control.
- 3e9210a: Implement the non-blocking 43% tool-failure spiral risk brake (`SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2`): add pure `computeSessionSpiralRisk` and `SPIRAL_RISK_DEFAULTS`, bump `FACT_CATALOG_VERSION` to 4 with `session.failRate15` and `session.spiralRiskScore`, add closed-world `spiralBrake` config (`off` | `shadow` | `remind`, default `shadow`), and wire `spiral-brake-evaluator` into the production policy gate with cross-process ledger cooldown, replay dedup, and activity-read caching.
- 8babe4e: Implement SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2 (multi-candidate Occam's Razor Pareto frontier selection in `PolicyRefinerRunner` and implicit weak positive/negative sample derivation for cold-start refinement) and Phase 3 (zero-network `local_symbolic` principle scorer driven by offline PySR JSON parameters and `idle_audit_principle_verdicts` adoption/ignore stats).

### Patch Changes

- 441b369: 修复诊断父任务恢复后已耗尽额度的失败子环节仍无法运行的问题；控制台与 CLI 原子恢复失败环节，保留已成功环节及产物。
- 21d5896: Tell the host to omit principle self-reports when the requested reply has an exact or restricted format.
- 29d2662: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2: add `intentFocusBoost` re-ranking in `local_symbolic` (preserving `relevanceThreshold` and idle-turn silence), dual-channel conversational intent proposals with 4 anti-whiplash guardrails (`intent_proposal_observations` & `intent_proposals` in `trajectory.db`, TTL/FIFO bounds, `source-revocation-sweep` purge), draft-assisted authoring (`POST /api/intent/draft` with consent gate, 429 concurrency guard, and deterministic fallback), 3-card primary + 2-card collapsed editor hierarchy, version rollback, pairwise 7-day Slow-Layer cooldown friction, and governed assessment of intent drift for hard-rule suitability (`POST /api/intent/escalate-rulehost` + Today page surface).
  
  Review repair: reuse canonical pending-Pain writes and projections, preserve source authorization when drafting, and do not persist transient host input as Owner intent.
  
  The Owner may request a hard-rule assessment, view its actual diagnosis outcome in the evidence chain, and only mechanically supported rule recommendations can continue to the existing approval process.
- 3832b66: 控制中心可为默认运行模型选择最多三个有序备用模型。仅在已授权默认绑定的模型不可用时且没有可用语义结果时切换；不重放已经提交的任务，不改变独立绑定或研究调用的授权。
- 1e3e9f4: 修复 Codex 首次停止前的会话补采、桌面消息识别和 WorkBuddy 用户证据过早过期，收紧纠正匹配与 Reviewer 输出校验并提供脱敏错误定位。
- 029f64a: 诊断 Stage A 由程序为实际输入的对话证据提供可直接引用的标识，取消模型侧重复上下文，保持严格证据绑定和原有事实摘要口径。

## 14.8.0

### Minor Changes

- 09d431e: Implement PD-Lab continuous dataset v0.2 contracts and remediate all 17 self-review defects (trigger boundary anchor persistence, S3 event-slice export with state/blobs and byte-exact datasetSha256, S4 offline consumption guards wired into lab:run/lab:card, DiagRootCauseRunner opt-in payload bounding, truthful model/template metadata, OpenClaw candidate close path, and judge protocol bundle swap alignment).

### Patch Changes

- 60d659e: undici 8.13.0 -> 8.14.1 in packages/principles-core and packages/create-principles-disciple (runtime dependency of both published packages). Patch-range dependency bump with no code change; the per-component release-locks already resolve 8.14.1, so only the manifests, root lockfile, and these declarations changed.
- a2aa433: 改善宿主管道健康重试与状态诊断：读取失败后可再次展开重试，成功仍按需读取；区分状态库缺失、不可读和缺表，不再把已有数据库误报为未初始化。补同一原则停用后批准新版本的 SQLite 投递回归验证；修正 Codex 原生时间证据归属，避免旧观测误留在后续时间窗口。
- d672aa9: Support deterministic local principle selection, workspace-scoped always-on pins, and recoverable trigger-pattern backfill.
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 PR D（§7.1 / §10 / M7 离线 / M8 回归钉住）：
  
  - 采集健康每宿主 16 环节可展开「管道链路」：每环节带 SPEC 五元组（最后成功时间/证据引用/当前原因/恢复动作/未验证提示），默认突出第一处断点；not_found 与 Owner 待决不算故障（§5.4）；工作区级事实显式标注 scope。`@principles/core` 的变更为 test-only（M7 离线三验），patch 声明仅用于通过发布意图守卫的显式声明。
  - §10 数据集交接只读映射：每条正式 Pain 一行，按原生 ID 定位宿主/版本/轨迹顺序/任务尝试/候选/批准/LEDGER 原则/激活版本/投递/后续机会/缺口/演练标记；五项消费者不变量（ID 冲突/时间错位/缺项/同源重复/测试污染）由构建器自检强制。
  - service-host 状态路由遵守 §7 单源预算（30s 串行等待 → 3s 有界，迟到值丢弃）。
  - M8 四回归中三项（缺序/开关实际关闭/分类积压）经链路环节钉住，版本不支持由 codex 版本分类器既有测试覆盖。
  
  - 修正宿主链路统计归属、待证与成功时间口径、OpenClaw 原生观测、WorkBuddy 实际识别开关及只读健康收集；真实路由和页面回归覆盖。
- e346a84: Prompt diagnostician Stage C to emit lightweight `tool:<...> | kw:<...>` `triggerPattern` tags for new principle recommendations.
- 09d431e: Keep host-scoped evidence, failed-task pages and forward observation controls consistent across workspaces. Preserve native correction identity and candidate links during isolated PD Lab replay.
- 2f2c8e9: Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.
  
  `pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
  
  Independent-review fixes on the same surfaces. `pd service status` no longer drops why a Worker cycle was degraded (the executed row keeps a bounded reason and next action), prints each target's listing sources and, for a target that cannot be served, its reason and recovery; a manifest that cannot be read is a degraded witness and is printed as NOT SAMPLED. Evidence waits are attributed to their host: `pd health codex` reports the host split of the waits and counts the waits that ran out in the last 7 days (evidence never arrived — not recorded as pain), `pd health workbuddy` reports only WorkBuddy's own waits and expiries. A WorkBuddy catch-up whose wait list cannot be read still walks its checkpointed rollouts and reports the failure; the Stop-hook wake-up prefix closes the session element so one session no longer wakes the waits of a session whose id merely starts with its own.
- 09d431e: 统一治理工作台（SPEC M5）：七个工作台页面跨工作区读取（合并列表 + 每库面板 + 逐库寻址写入）、逐库渐进式落定；修复聚合读取的单源锁忙失效（ERR-243：Console 全部只读打开带上 250 ms busy 上限，core 的 runtime state handle 透传 `busyTimeoutMs`）；无 Ledger 的工作区在合并读取中被命名为 `ledger_missing` 而非代答空列表；三处写入路径加双击重入护栏。

## 14.7.2

### Patch Changes

- bc8d52c: Keep registration guidance conditional on tool availability, bind retries to host attestations, retain original receipts and report incomplete evidence without claiming compliance. OpenClaw now registers a single native tool bound to the executing session instead of relying on MCP transport metadata.
- 446dcb2: Enable decision registration by default for supported Codex, OpenClaw and WorkBuddy hosts. Preserve explicit empty or subset allowlists and every existing host, metadata consent and registration gate.
- d5fead9: Reduce repeated diagnostic model lineage: Stage A no longer echoes its task ID; Stage B no longer echoes its task and validated Stage A artifact IDs. The runners restore the authoritative fields before unchanged durable V1 validation and preserve the diagnosis identity and semantic evidence.
- c978695: Evaluator model replies no longer repeat the task ID, selected Artificer/Scribe lineage, or timestamp that the runner already owns. The durable verdict schema, model judgment, optional upstream trace, replay, and recovery remain unchanged.
- 15789f5: Give OpenClaw conditional decision-registration guidance for eligible live rules when the current tool list is unknown. Only register consequential choices or required evidence if the tool is actually available, preserve opt-out and metadata consent, and leave other hosts and registration authority unchanged.
- b01965e: Compare OwnerBrief numeric facts consistently when recognized units have horizontal spacing, preserving actual numeric/unit differences, cited source boundaries and independent semantic checks.

## 14.7.1

### Patch Changes

- 9947584: Omit duplicate failed test rows from Artificer retry prompts while preserving full persisted reports and independent evidence.
- 76bede7: Evaluator repair rounds emit each requirement judgment once. The runner assembles the original requirement ledger from verified complete statuses and authoritative prior text before existing durable validation; recovery and semantic judgment remain unchanged.
- 2e54fcd: Reduce RolloutReviewer model output to independent review and risk judgments. Populate durable review identity, confirmed lineage, and time from runtime-owned data before the existing validation and verdict transaction.
- dbaa7e6: Limit fresh Philosopher and Scribe model output to semantic decisions. The runner supplies task identity, known upstream lineage and generation time; the durable output format and Owner-grounded analysis remain unchanged.
- 425bd7e: Inherit the diagnosis ID from the validated Stage A artifact instead of asking Stage C to repeat it. Keep the persisted V2 diagnosis and its semantic decision contracts unchanged.
- 7f3583d: Upgrade both released state schema 004 variants to one strict 005 baseline within offline installer maintenance, preserving historical database rows and rollback evidence. Preserve actual runtime initialization failure diagnostics.

## 14.7.0

### Minor Changes

- 3d38a45: Upgrade mode declarations to Clean-Slate `ModeDeclarationV2` with embedded `decisionBasis`, add deterministic on-demand `evaluateDecisionConsistency`, wire read-only diagnosis evidence hints, and render 3-step causal summaries in `pd-console` (`SPEC-PD-RULE-POLICY-DECISION-CHAIN-001` v0.4). Removes `ModeDeclarationV1` and `validateModeDeclarationV1` from `@principles/core/runtime/internalization/rule-policy-modes`.
- 07416a9: Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.

### Patch Changes

- 01b3be2: Let genuine current instructions without a native turn ID receive per-callback Adaptive advice on OpenClaw and WorkBuddy without manufacturing an admission identity. OpenClaw prepared context uses only local bounded applicability matching over authorized appendable Native gaps, never replacing an existing directive and falling back to Native when uncertain. Protect mixed and unidentified input from session score caching and remote background scoring while retaining Always-On tiers.
- 9a94204: Publish RootCause, Distiller, Philosopher, and Router execution output with their existing SQLite result and terminal-state units. Verify the exact lease/run identity and serialize public lifecycle writes through the existing transaction queue, so recovered work cannot be overwritten by an expired execution or accidentally rolled back by an unrelated transaction.
- 4a70fe6: Consolidate workspace SQLite open primitive onto `@principles/core/runtime/sqlite-open` and remove duplicated `new Database(...)` logic from `@principles/host-runtime` (PRI-1360 P3-1).
- 5285f04: Use event-bound SQLite feedback as the sole correction-learning evidence and project current cue counts only within the authorized host scope. Retire the old per-term JSON TP/FP writer methods and the OpenClaw legacy recorder, including real-time and queued paths. Missing statistics are unavailable, not zero. Existing static cue weights and valid historical fields remain untouched; automatic UPDATE/REMOVE and capacity eviction stop, while ADD with room and explicit manual changes remain supported. Preserve true late-rowid verdicts only for the same authorized occurrence. Observer semantically evaluates existing input and proposes ADD; event-level Observer handles and validation-driven retirement remain separate work.
- a145833: Derive the Evaluator’s Scribe identity from its actual current Artificer input and persisted lineage, not from an echoed model field. Apply the same authority when resuming a saved verdict so an unrelated principle is not validated or attached to its rule. Historical applied records are not rewritten.
- 48b4253: Dreamer L1 and L2 model output schemas require candidates and contextRefs rather than asking the model to repeat runner-owned valid, taskId, generatedAt and sourcePainId fields. Preserve the optional source principle selection, candidate validation, historical echo correction, and unchanged durable DreamerOutputV1 artifact and run payload. The exported L2 submit tool schema reflects the compact model contract.
- 685a048: Dreamer V2.2 (deterministic wire projection of the frozen V2.1 semantic prompt): remove runner-owned `valid`, `taskId`, `generatedAt`, and `sourcePainId` fields from the model output contract while keeping the historical V2.1 snapshot, exploration rules, language directives, and SIA grounding unchanged. Offline contract tests verify deterministic projection only; real-model candidate quality and cost for V2.2 remain unmeasured.
- 3e57433: Evaluator prompt contract v16 carries the complete deterministic reports once. Prompt readers use `policyReview.generationReport.final.test` and `policyReview.generationReport.final.replay` in place of the duplicate v15 `policyReview.testReport` and `policyReview.replayReport` fields. Preserve all report content, evidence, independent semantic review, persisted artifacts and evaluator output. Recalibrate the existing evaluator prompt overhead from the original full worst-case fixture; the 80% cap and provider capacity preflight are unchanged.
- 1d71c6d: Resolve exact normalized-text duplicate principles through the existing B1 fingerprint and reuse evidence before semantic review. Preserve saved Owner decisions, archived principles, and the normal semantic path when an exact match is unavailable.
- 07326b7: Persist validated evaluator and rollout reviewer verdicts as execution-bound checkpoints, resume the same decision after interruption, and guard approval, repair and revision effects against stale decisions. Preserve existing Owner decision and review paths.
- bbd2596: Add additive `004` SQLite schema tables (`principles`, `rule_candidate_bindings`, `principle_ledger_meta`) and offline importer preparation with read-only `scripts/migrate-principle-ledger-to-sqlite.mjs --dry-run`; confirmed migration is deferred until the P4-3c SQLite reader/writer cutover (PRI-1361 P4-3b).
- c010e0e: Prune 14 zero-caller dead exports from `@principles/core/principle-tree-ledger` (and their re-exports in `openclaw-plugin`) as Track P4-3a of `PLAN-PD-ARCH-SLIMDOWN-001`.
- 53c5ace: Keep an approved prompt visible when its first activation write fails, and resume it without requesting approval again.
- 4f558fd: Read saved diagnosis and reuse decisions without invoking the model again. A finished reuse no longer reports a missing new principle, and rereading does not consume a candidate. `pd pain retry`, the OpenClaw pain hook and the Codex worker recognise a candidate that waits on the Owner for any recorded reason (not only a reuse park) and show its own guidance instead of a bare degraded status.
- e843034: PolicyRefiner model responses now propose only complete trigger and obligation objects, optional genuinely new tests, and the existing change summary, evidence and enforcement suggestion. PD assembles the original V2 identity, static fields and all existing tests from the current policy before the unchanged deterministic revision and replay gates. Refiner consumers use this compact model wire shape; the persisted RulePolicyV2, Owner approval and challenger lifecycle are unchanged.
- 3466c3a: Remove the duplicate `ruleTests` input projection from PolicyRefiner model requests. The complete existing rule tests remain in `currentRule.tests`, and Owner-labeled cases remain in `labeledCases`. The output contract and deterministic revision, historical-test, replay, and promotion gates are unchanged.
- 6a1fe3d: Avoid a second model request when a tool-first provider returns one complete, schema-valid JSON answer directly as final text. Preserve lineage stripping, run budgets, real tool responses, and existing fallback/repair for invalid or ambiguous results.
- 4a46995: Make rule-policy effects observable and recoverable: add a fail-closed independent-task follow-up section to the principle effectiveness report, bounded per-activation event drill-down in the decision ledger, host-compatible recovery for restricted Live rules, and a read-only CLI follow-up view.
- 76e55b2: Keep Scribe principle publication and terminal task/run success in the existing fenced SQLite transaction, so an expired worker cannot replace the successful retry's principle artifact or overwrite its run output.
- 07326b7: Finish transactional stage publication for Dreamer, Philosopher's downstream Scribe, Artificer, OwnerBrief and PolicyRefiner. Keep human-review refusal and fact requests in the same fenced settlement, retaining valid checkpoint recovery and eliminating the separate run-output success shortcut. Observer errors after committed verdicts no longer reverse their returned status.
- 195eb63: Stage C now submits a routing-decision schema rather than requiring the model to copy Stage A root cause and evidence and Stage B confidence. The same deterministic assembly supplies those values in the unchanged final V2 output and quality-evaluation harness. Recommendation, association, evidence-reference, consent, retry, digest and commit validation remain in their existing paths.
- 31ff643: Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.
  
  Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.
  
  For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.

## 14.6.1

### Patch Changes

- 41f8a92: Assemble a validated RulePolicy when an eligible Owner accepts the current evaluator result, preserving the original machine verdict and the separate rollout approval gate.
- 6f7c878: Reuse the Artificer input already matched to a durable evaluator completion intent or Owner resolution, so a redundant failed lookup cannot erase a valid RulePolicy and falsely complete the task without its rule artifact.
- da80fd8: Retry a failed evaluator RulePolicy artifact commit from the persisted completion intent instead of marking the task successful without a rule. Recovery preserves the verdict and deterministic rule ID and allows rollout to continue to the existing Owner approval queue.
- b101210: Enforce canonical UUID targets across principle resolution and reuse evidence handling: exclude non-UUID rows from dedup/reuse/trusted target pools, ignore legacy non-UUID evidence on replay, identity resolution and applied-decision conflict vetoes so explicit Owner decisions can recover stale target_ineligible or conflicting-applied state, reject non-UUID targets in appendReuseEvidence, require UUID consistency for getCanonicalPrincipleEligibility, and forbid completing a reuse decision with a different resulting principle.
- b2005d1: Resume an approved candidate creation interrupted before consumption or its first Dreamer task, without repeating the Owner decision.
- e45acc7: Recover the original durable promotion receipt when an Owner retries the same decision after a lost response, without re-running promotion readiness or recording another decision. Conflicting requests and activation state changes still require a fresh review.
- 270e4fc: Preserve complete fresh RulePolicy shadow evidence after live activation recovery when durable retention accounting proves that the historical counter gap comes only from earlier pruned decisions.
- 8c76b4d: Resume temporarily rate-limited diagnostic stages within their existing retry budget instead of requiring an immediate manual retry. Explicit hard quota and billing refusals remain terminal.

## 14.6.0

### Minor Changes

- d0087de: Add cross-process SQLite session selection cache (`.state/session-selection-cache.db`), remove bag-of-words `tokenJaccard` topic matching in favor of zero-keyword structural continuation + instruction digest identity, enforce canonical `principleId` directive ordering for KV-Cache stability, and add two-stage hierarchical domain routing for 500–1000+ principle corpora.
- d0087de: Add opt-in `sessionSelection` configuration in `.pd/config.yaml`, a pure local OpenAI-compatible / Ollama small-LLM relevance scorer (`scoreCandidatesWithLocalLlm`) compatible with 2-stage hierarchical routing, and unified config-driven wiring inside `createProductionHostRuntime` across all hosts (OpenClaw, Codex, WorkBuddy).
- ea26272: Add the read-only principle effectiveness report (PRI-1295). Core adds `readPrincipleEffectiveness` to the `./runtime` subpath; pd-cli adds `pd principles effectiveness --principle-id <id> [--json]`, which reports delivery, runtime-verified behavior evidence and same-anchor Pain recurrence for one principle without scoring, ranking or writing any state.
- d0087de: Upgrade prompt budget policy to `model_aware_v3` (10K base / 16K single-turn ceiling, conservative multi-provider resolution), upgrade directive framing to the three-mode epistemic protocol with compact `when` scope summaries, enforce scale-aware tiered filtering above 15 principles, and upgrade `pd_recall_principle_pains` to `od-a-v2` with bounded principle contract and consent-gated incident context.
- afbc79b: Reserve a turn-end pushback before sending it (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T04). The turn-end hook counted the session's sent pushbacks and then sent, with an in-process counter for sends whose ledger row was not written yet, so several host processes deciding at the same time each saw a free day and each sent. A turn now takes a slot in a new `policy_pushback_sends` table of the workspace `state.db` first: the slot is what holds the five-per-session-day cap and the one-pushback-per-turn rule, across processes. `SqliteDecisionLedgerStore` gains `reserveTurnEndPushback`, `recordTurnEndPushbackOutcome`, `flagTurnEndPushbackUnverified` and `getTurnEndPushbackSend`; reservations are purged together with the decisions of their day. A replay of a turn never sends a second pushback. One whose sender went away without reporting is recorded as unverified (`pushback_send_unverified`) and still counts against the day. When the slot cannot be taken nothing is sent and the hook says why. The Console no longer calls a pushback without a recorded send "not sent".

### Patch Changes

- 2bb76b8: Restore the selected split diagnosis in the Owner evidence chain and bind valid recorded intent decisions to the actual candidate and namespaced internalization lineage without changing approval rules.

## 14.5.0

### Minor Changes

- 2072fb5: Make a rule's enforcement level honest about what it can do (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T01–T03). One shared check in core judges an enforcement start by where its rule is evaluated and by the channels the host has proven: it refuses `remind` and `block` on a `turn_end` rule, `pushback` anywhere else, `remind` on a host with no advisory channel, and every level on a rule that mixes turn-end and tool calls. Each Owner decision writer (continue observing, promotion, challenger start, approval and rollback, recovery) applies the evaluation-point half inside its own write transaction, and the readiness review, the CLI and the Console apply the host-capability half. The Console offers only the levels the server accepts and states why the others are not offered. Continuing an observation now keeps the approved level; changing it needs a new approval. At turn end a level that cannot act is no longer recorded as `block`: the rule keeps observing and the ledger row names the configured level and that nothing was done. The `rule-policy-gate` subpath adds `checkPolicyEnforcementCompatibility`, `policyEnforcementConstraintOf` and their two types.

### Patch Changes

- 9373b22: Continue processing eligible Owner-reported diagnosis results while older automatic results are paused by workspace configuration.
- f28b0ba: Keep a published Artificer draft aligned with its committed task result, and leave no partial draft if that commit fails.
- 10304a6: Keep a recovered diagnosis attempt's terminal status intact if the old worker returns after its lease expires.
- 8f299f6: Keep a recovered Dreamer result and its published artifact aligned, even if an expired worker returns later.

## 14.4.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.
- 2716eee: Keep the corrected reply available to OpenClaw root-cause diagnosis: the context assembler now reads the plugin-table correction identity (session, turn index, referenced reply id) through an optional reader method and pins only the target reply plus its earlier history, instead of substituting another window. Promotion behavior is unchanged.

### Patch Changes

- 62b4674: Preserve the automatic pain source without incorrectly attributing every signal to after_tool_call in new and repaired diagnoses.
- 57e0295: Upgrade `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` from `1.10.0` to `1.11.0` (includes `missingToolError`, `thinkingConfig`/`requiresToolCallId` catalog metadata for unversioned Gemini IDs, and `strict: "prefer"` non-strict retry fallback for Claude 5.6+).
- a6f08be: Enable host Adaptive Activation feature flags (`host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, `host.workbuddy.adaptive_activation`) by default and make Adaptive Activation work out of the box with zero-config credential auto-discovery, multi-provider catalog presets, inline API key setup, OpenClaw Console support, project-context toggle, and human-readable awakened principle summaries.
- 7e95112: Enable `owner_brief_generation` and `host.workbuddy` feature flags by default while keeping both quiet and explicitly disableable via `.pd/config.yaml`.
  
  Aligns the installer's read-only `pd setup status` governance projection with the runtime's effective-flag resolution: an absent or malformed `host.workbuddy` key now falls to the registry default (ON), so status no longer reports OFF (or an enable hint) for a config the runtime already treats as ON; an explicit `enabled: false` opt-out is still reported as OFF. `pd health --host workbuddy` relabels the now-unreachable `DEFAULT_OFF` state (the state string itself is unchanged for JSON-contract stability). `@principles/pd-console` also changed in this PR, but it is a private package and therefore not changesets-managed.
- 1938fe0: Pick from due diagnosis retries before applying the per-cycle candidate limit, so an older task still in backoff cannot hide ready work.
- 0348d80: Honor a diagnosis stage’s recorded retry deadline during an in-progress attempt and after restarting its parent. This avoids sending another model request before the recorded backoff has elapsed.
- 4104f74: Pain Inbox feedback for OpenClaw now strips only the attachment envelopes the host actually emits (`[media attached: …]` / `[media attached: N files]` / `[media attached i/N: …]`, leading or trailing), instead of two envelope shapes that do not exist in OpenClaw. Batch confirmation recovers the real Owner turn text before classifying a legacy queue row, and a candidate whose feedback text cannot be recovered is never classified or rejected as a false positive: it is retried a bounded number of times and then abandoned with a visible reason. Console inbox items distinguish an explicitly referenced AI reply from an inferred (related) reply.
- 06f929e: Retention cleanup no longer deletes the decisions of a still-active shadow activation, which used to leave a rule stuck at `policy_shadow_aggregate_only` and unable to be promoted; the purge result and the trajectory-retention report now state how many expired decisions were kept for that reason. The Activation page offers Restart observation for a shadow whose evidence window can no longer be evaluated; it closes that activation and opens a fresh, digest-bound one, and is accepted only on a shadow activation. Shadow promotion thresholds are lowered to 5 samples / 1 match / 1 neutral control / 4h. Unavailable shadow evidence and pruned history states get plain-language copy.
- 0485ae0: Harden `L2AgentLoopAdapter` for Pi 1.2: surface `stopReason: error | aborted` directly instead of retrying as empty responses, inject one in-place finalization nudge via `finishTurn`/`prepareNextTurn` before resetting the loop, record `tool_execution_end` `durationMs`/`isError` in telemetry, and mark failed `read_principles`/`read_artifact` tool results with `isError: true`.
- dba229b: Attribute OpenClaw self-reports to the exact prompt submission for their native run. A delayed callback after a principle revision can no longer borrow the newer prompt's activation. The lookup plans through the unique receipt index (single session, not the principle's full history) and no longer matches submissions past their 7-day raw-source retention. On hosts without a native run id, or on a mixed install whose core lacks the new reader, capture skips with a stable, once-per-process observability event instead of failing silently.
- 42c445f: Seal RulePolicy promotion evidence in the same check order stored with the Owner decision, so new audit snapshots can be verified from the persisted records. Existing decisions and rule behavior are unchanged.
- fbae4d4: Keep every Owner-approved prompt revision bound to the version it replaces, whichever producer created the approval target: a replacement now refuses with `prompt_replacement_reviewed_base_changed` when the live version was itself put in place by a replacement and the approved artifact's lineage does not reference it. Retrying an older decision can therefore no longer retire a newer explicitly approved version. Sibling replacements over a plain (never-replaced) live base keep their established same-principle contract, and a failed record commit now reports the persisted guard reason instead of an opaque failure.
- f80b2ef: Keep waiver reasons available to the rule refiner without treating a nearby tool decision as the action being appealed. A prior eligible decision is context only; unrelated and undelivered observations are not attached.
- 2fea609: Validate diagnosis references against the rendered prompt and reject missing or clipped pinned OpenClaw replies before model invocation.
- 5e147de: Keep the actual rollout review failure category after retry exhaustion, with a separate budget-exhausted report. Persist a safe retry reason without including provider response details.
- 81208c3: Resume the durable candidate processing left by already-successful diagnoses on OpenClaw and WorkBuddy, using the same bounded continuation as Codex. No new diagnosis run is needed, and each candidate keeps its own saved retry deadline.
- 30f8c49: End RulePolicy challenger trials when their live baseline is replaced, without requiring another Owner decision or losing trial history.
- 4ae009c: Keep rule-refinement windows readable when retention only removed older decisions from the same session. Actual in-window pruning and unproven history still return unavailable. Existing active shadow protection is unchanged.

## 14.3.0

### Minor Changes

- 36c15a5: Make rule activity visible to the Owner (PRI-1362). Core adds the read-only `summarizeRuleActivity` summarizer to the `rule-policy-gate` subpath. The Console adds `GET /api/rule-policy/activity`, a one-sentence rule glance on the Today page, Owner-facing rule cards at the top of the rule panel, and collapses the technical blocks into a default-closed "technical details" section.

### Patch Changes

- 3093b4d: Record eligible Owner-approved principle boundaries in the same transaction as the exact reviewed approval. A temporary ledger or storage failure leaves the decision pending, and a historical approval without explicit review is not backfilled.
- c4d290d: Let the Console continue the first observation of a machine-sourced rule after a temporary setup failure, using the original Owner decision and rechecking its source evidence. This cannot reactivate a stopped rule or enable live enforcement.
- 2222a49: Clicking "Continue observing" on a RulePolicy shadow activation no longer silently stops the rule. The Console request carries no enforcement, so the decision row was written with a NULL `enforcement_json`. That newer row shadowed the earlier approval, the gate and `pd activation list` read it as `enforcement_missing`, and the rule stopped judging write-class calls with no signal to the Owner. `recordOwnerDecision` now writes the explicit enforcement when the request has a valid one, otherwise the latest non-null Owner enforcement of that activation, read inside the same write transaction (`selectInheritableEnforcementJson`, which `recoverToShadow` now reuses). An invalid explicit enforcement is rejected with a validation error (Console HTTP 400 `validation_error`), and a missing enforcement with none to inherit is rejected with `enforcement_unavailable` (Console HTTP 409) and a next action; neither writes a row. `recoverToShadow` also writes the bound enforcement on its source row. The "latest Owner decision" selection lives in one leaf module (`rule-decision-selector.ts`) shared by the gate, `evaluateRuleActivation` and the active-policy loader. The pd-console Activation page now shows when an active rule is not running ("not running" / "cannot confirm it is running") with the reason and next step; pd-console is private and ships inside `create-principles-disciple`. Decision tables are append-only, so a rule already affected stays stopped until the Owner clicks "Continue observing" on it once after upgrading. No schema, public export or feature flag changes.
- 2fb11b5: Close the exact abandoned run when recovering a task whose execution lease expired. Older runs without a recorded lease association are preserved without guessing which run belonged to the lease.
- 8c38d21: Count RulePolicy shadow evidence only for the resolved promotion host in Console and CLI. Evidence remains unavailable when the host is unresolved or the ledger cannot establish complete history.

## 14.2.1

### Patch Changes

- 047352c: Decompose `pain-signal-bridge.ts` (2,922L) into 3 strictly acyclic internal modules (`pain-signal-bridge-types.ts`, `pain-signal-ingress-helpers.ts`, `pain-signal-admission-persistence.ts`) behind a verbatim re-export facade with zero public API or runtime behavior changes (PRI-1359 P2-3).

## 14.2.0

### Minor Changes

- 42f11c4: Add the PD-Lab CORE-10 research request-budget ledger engine and research send gate to `@principles/core/runtime` (registered io-seam `pd-lab-request-budget`): `createRequestBudget` (atomic attempt claims with role sub-limits, one-shot settle with unknown/failed/unknown keeping durable reservations, emergency stop marker), `createResearchSendGateFetch` (fresh stop/revocation re-read before every send, https-only endpoint pinning, redirect refusal), plus fetch threading through the L2 agent-loop adapter config and the pi-ai connection probe so a controlled research child can route sends through the gate.
- 0dcd56c: SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.3 (R5-3, Owner pre-approved 2026-12-19): remove the unused public prompt-builder surface `correction-cue.ts` (`detectCorrectionCue`) and `routing-guidance.ts` (`RoutingInput`, `RoutingClassification`, `containsKeyword`, `computeCombinedText`, `classifyTaskKind`, `buildReason`, `buildBlockers`, `READER_KEYWORDS`, `EDITOR_KEYWORDS`, `HIGH_ENTROPY_KEYWORDS`) from the `@principles/core` root barrel and the `@principles/core/prompt-builder` entry, along with their obsolete unit tests. Repository-wide search found no production or in-repo package consumers; these modules were the legacy pre-AdaptiveCueEngine keyword/task-routing helpers and have no runtime call sites. This is a breaking removal for any external consumer that imported the named exports from the package entry points; the package version note is intentionally minor because `@principles/core` remains pre-1.0. The active shared correction cue path (`buildSharedSeedKeywordStore` / `collectSync`) is unchanged.

### Patch Changes

- 9412fcd: Add the shared cue-feedback write path of SPEC-PD-ADAPTIVE-CUE-ENGINE-001 (phase 2B): one contribution per workspace, domain, target and original detection in `trajectory.db` (`governance_cue_feedback`), idempotent redelivery, same-source replacement, exclusion of unresolved classifier conflicts, precedence of an explicit Owner semantic answer, no revival of inactive targets, and derived per-cue TP / FP / exposure statistics plus bounded MISS references. Stores identifiers, verdicts and offsets only; does not touch admission, Pain or the legacy `correction_keywords.json` store. Also splits the admission rule version (`SHARED_CORRECTION_RULE_VERSION`, unchanged value 2) from the lexicon snapshot revision (`storeRevision`), so lexicon changes no longer re-key the STRONG rate-limit bucket. Stage-2 verdicts of the shared (Codex / WorkBuddy) path and of the OpenClaw realtime path are recorded as contributions bound to the original detection; a verdict without a recorded detection is skipped. core: `UnifiedKeyword` gains an optional `cueId` (stable cue identity carried by a lexicon owner; the store key remains the identity when absent) and the matcher reports it in attributed matches. Cue identities are persisted (`governance_cue_state`) and carried by the shared keyword snapshot (delete + re-add of a term is a new instance), and OpenClaw batch confirmation records the facts of the original scan when a candidate is queued so its later verdict can be bound to them. The legacy per-term counting and `correction_keywords.json` are untouched.
- 51e91b7: Implement the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 admission switch (phase 2C, Owner-approved 2026-12-19): every keyword hit is now a confirmation candidate. The high-precision direct STRONG channel and the P-1 grammar downgrades (third person / negation / hypothetical) are retired — with the direct channel gone, those contexts are judged by the confirmation path instead of the matcher — and lexicon `precision` becomes metadata that no longer routes anything. Quote protection stays in force: a hit that exists only inside paired quotes is still not a candidate. core: `scanKeywords`/`collectSync` now have a single candidate-only routing shape (matched terms listed in store-key order, precision uniformly `ambiguous`, confirmation required); `mapLlmResultToOutput` is unchanged, so an LLM-confirmed correction remains the only source of a Stage-1 STRONG-shaped output. Shared admission (host-runtime) keeps the explicit Owner-statement ingress (CR-07) as the only inline admit path; the WorkBuddy Stage-1 kind loses `strong` and the `assessWorkbuddyLiveKeyword` boolean view is removed. OpenClaw Stage-1 drops the direct STRONG branch and the `stage1Strong` health counter (the field stays in the persisted shape, always 0); confirmed STRONG now arrives only through the Stage-2 / batch-confirmation verdict, which still consumes the per-session STRONG rate-limit bucket and records keyword TP/FP feedback. The legacy high-precision overlay lists are kept as seed vocabulary (deleting terms would regress recall), the `correction_keywords.json` store and its writers are untouched, and the zero-hit discovery path is unchanged. Frozen-lexicon A/B suites re-pin the two projections to identical post-switch behaviour; the pre-switch comparison history lives in PR #3158. Real-model verdict evidence (§6.2.5) remains BLOCKED while the local model endpoint is unavailable.
- 7074ced: Guard PD-Lab generation requests at the CLI adapter boundary and refuse malformed revocation records.
  
  Bind authorized forward observations to clean Git revisions and native OpenClaw model evidence when available.
  
  Verify the Codex rollout version and expose a pre-gate observation boundary for authorized Lab snapshots.
- 68e7b4e: Decompose `evaluator-runner.ts` (2,991L) into 4 strictly acyclic internal modules (`evaluator-runner-types.ts`, `evaluator-rule-artifact-assembly.ts`, `evaluator-repair-seeder.ts`, `evaluator-context-builder.ts`) behind a verbatim re-export facade with zero public API or runtime behavior changes (PRI-1359 P2-2).
- 0a1bf5f: Complete monorepo-wide SQLite connection consolidation across `@principles/core`, `@principles/pd-cli`, `@principles/pd-console`, and `principles-disciple` (39 raw call sites consolidated to canonical factories + permanent monorepo zero-raw guard test, PRI-1360 P3-3).
- b2b5fab: `recoverToShadow` validates an explicitly supplied policy enforcement before any write and refuses constraint-violating values, so a recovery can no longer leave the new shadow activation permanently `policy_digest_unbound`; an absent enforcement falls back to the least-privilege `observe` default. `detectRuleReplacementTarget` no longer supersedes a LATER revision (a lineage descendant, or an artifact with a strictly newer `createdAt`), so retrying an already-activated older approval cannot deactivate a newer shadow. The Evaluator's "Artificer artifact must be a valid RulePolicyV2" check for `code_tool_hook` tasks no longer depends on the Evaluator output version, so a V1 `approved` result can no longer produce a succeeded task with `ruleArtifactId: null`.
- 698d15f: Calibrate the Stage-2 signal classifier prompt (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5): add an explicit confidence rubric, state that identifying a prior assistant turn is enough (no file/line detail required), and spell out the semantic boundaries for hypothetical/conditional fragments (none), reported third-party remarks without a user correction request (none), direct rejection of a prior assistant turn/action (correction), and wrong-target/negation corrections when a prior action is present. The rules use generic wording only — no frozen test sentences are embedded. Real-model retest on the same frozen scenarios/context arms improved terminal decisions and latency (main experiment: correction admissions 8/18 → 14/18 with both context sentences now terminal none; p50 5.7s → 3.7s, p95/max 25.5s → 8.0s; full evidence in PR body).

## 14.1.2

### Patch Changes

- f8e6181: Add the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 candidate attribution to the synchronous keyword scan (`collectSync` / `scanKeywords`): one scan pass now returns, beside the unchanged high / ambiguous / zero-hit routing, the valid hits of the fixed `correction` target as non-overlapping half-open UTF-16 ranges of the original input, plus the keyword-store snapshot revision that produced them. No admission, model-call, rate-limit or persistence behavior changes (phase 2A only).

## 14.1.1

### Patch Changes

- 125cf4b: Make R5 idle turn audit tuning configurable through an optional workspace `idleAudit` config section (safe-clamped with historical default fallback and explicit caller precedence), reuse scored audit evidence and verification facts instead of re-reading `trajectory.db`, and support bounded multi-session drain per cycle via `maxSessionsPerCycle`.
- 957b4e5: Consolidate OpenClaw plugin Phase 2 Batch 3 internals (B1–B3):
  - B1: Migrate file locking (`config-health.ts`, `trajectory.ts`) to `@principles/core/principle-tree-ledger`'s `withLock` (`Atomics.wait` + PID-liveness-only eviction), remove duplicate `src/utils/file-lock.ts`, and mark `@principles/core` `"sideEffects": false` so satellite bundles (`rulehost-evidence.js`, `governance-audit.js`) tree-shake unused ledger exports instead of inflating.
  - B2: Consolidate `src/core/path-resolver.ts` into `src/utils/workspace-resolver.ts` as the single authoritative workspace/path resolver and remove `src/core/path-resolver.ts`.
  - B3: Streamline `src/core/intent-doc-reader.ts` by reusing shared types from `@principles/core/runtime` and directly re-exporting `resetHostIntentDocCacheForTest` as `resetIntentDocCacheForTest`.
- ac04466: Let PD Companion submit a locally confirmed feedback draft through the existing managed manual receipt path. Preserve the original operation after interruption, and keep clock rollback distinct from a genuinely expired report.
- e62275b: PD-Lab CORE-10 offline acceptance: diagnostician root-cause and distiller runners accept an optional coreGrounding resolution input (production default unchanged at true; the retired internalization_core_grounding flag is not revived) so the PD-Lab E/L display-policy experiments can prove A-vs-build consistency through the real runtime boundary. Study-side lab engines (endpoint-preregistered scoring, E/L exposure receipts, discovery/Q gates, paired Dreamer-checkpoint, chain preservation, frozen evidence index) are added under scripts/dev/pd-lab for the SPEC-PD-LAB-CORE-10 acceptance matrix; no runtime behavior change outside the optional input.

## 14.1.0

### Minor Changes

- de3674f: Phase 1 foundation for task-relevant prompt selection: batch SQLite artifact and approval-authority reads (eliminating N+1 queries), surface `principleDraft.applicability` and `title` metadata onto `ActivatedPrinciple`, and add pure two-tier selector `selectPromptDirectivesByTier`.
- ec12857: Wire opt-in session-level async Decisions principle selection into `buildActivePrinciplePromptContext` / `createProductionHostRuntime` with `tieredSelection` receipts, export `selectPromptDirectivesByTier` from `@principles/core/runtime`, and add OpenClaw `before_prompt_build` `promptContent`/`turnId` forwarding parity.
- 047b2ff: Add Phase 1+2 foundations for session-level asynchronous task-relevant principle selection: batched SQLite activation/authority reads, `principleDraft.applicability`/`title` metadata surfacing, pure two-tier selector `selectPromptDirectivesByTier`, and bounded `SessionPrincipleSelectionCoordinator` + parallel Decisions batch scorer `scoreCandidatesInBatches`.

### Patch Changes

- 11f122a: Fix the Console approval reading entries (Today, the compact reader, the full workbench): a sentence that merely mentions a technical identifier is no longer hidden, the original text is always expandable, and an approval that cannot be adopted says why and where to go next.
  
  Add the Owner approval brief behind the `owner_brief_generation` flag (default off, Console settings switch): each pending approval can show a plain-language brief of what happened, what the assistant will do, what adoption means and the risks, with every line resting on the original sentence it cites. The brief is bound to the exact approval revision, is revalidated against current material on every read, is replaced by excerpts when generation fails or the material changes, and is withdrawn when its source is revoked. Adopting or declining records which brief version was shown; a failure to record that is reported, never silent.
- 67bdbed: Keep the reported behavior separate from the submission receipt across hosts. Preserve confirmed late receipt observations without reopening completed reports or using unverified evidence.
- 689ef88: Allow compatible registered Codex installations to resume an interrupted Pain submission using its original receipt, without recording it twice or reusing a revoked authorization. Leave unregistered installations on their existing delivery path.
- 4d14cd3: Resume an interrupted explicitly submitted asynchronous local Pain report only under its original managed workspace ownership. Preserve previous reports and leave unproved pending operations untouched.
- 6274301: Close the R5 idle-audit evidence gaps across Codex, WorkBuddy and OpenClaw: preserve head and tail tool-output evidence at the source, read structured host failure facts, share one evidence snapshot between priority triage and audit, bind principle visibility to the exact turn and immutable artifact version on every Scribe path, and persist explicit audit failure outcomes instead of no-finding.
- 8d48082: Recover a rule's verified source principle when its diagnosis was saved before the principle became available, including after a restart. If no exact relationship is supported, PD does not guess or ask the user to link it by hand. Preserve saved human decisions and the existing distinct approvals for observing and enabling a rule.
- 95c7ebf: Keep verified same-source rule relationships out of the routine manual-link queue. Allow the explicitly reviewed, recorded-write investigation contract to reach the existing Owner review flow only when independently supported by currently authorized, exactly matched observations. Preserve normal Owner approval and the separate activation decision. Unverified previously linked or unsupported rules do not receive automatic authority.
- c625e7e: Corroborate omitted-source host `contextTokenBudget` with unanimous `modelId` catalog window when an exact `providerId/modelId` lookup misses, preventing unnecessary `legacy_fallback` (4000 chars) on hosts like OpenClaw while preserving SPEC §2.2 shrunk-proxy protection.
- 7cc0754: Enforce declarative activation transition guards and atomic write-boundary checks across SQLite and Memory stores and the OpenClaw safety circuit (SPEC-PD-FORMAL-VERIFICATION-003 PR B).
- e69de05: Remove the unused, unguarded `SqliteActivationStateStore.promoteActivation` legacy method so all RuleCode promotions go through the audited `SqliteActivationSafetyStore.commitPromotion` boundary (SPEC-PD-FORMAL-VERIFICATION-003 PR D / OD-4).

## 14.0.0

### Major Changes

- 5914421: SPEC-PD-FORMAL-VERIFICATION-002 PR D (OD-2-A, PRI-1351): remove six internalization guard functions from the `@principles/core` public runtime surface that the M0 census proved have zero production callers, plus three orphan types consumed only by them. Removed from `./runtime`: `validateTaskTransition`, `decideArtifactRejectionFeedback`, `areDependenciesMet`, `isResultRefImmutable`, `canUpdateLastError`, `recordRejection`, and the types `TransitionValidation`, `RejectionFeedbackResult`, `RejectionFeedbackAction`. These guards were declared-but-never-invoked copies of logic the live write path either inlines with richer semantics (dependency gating inside `validateInternalizationTaskReady`) or no longer needs after the SQLite write-boundary enforcement landed in PR B. No runtime behavior changes: the deleted symbols had no callers by construction, verified by full-tree grep across all packages and by typecheck. `canTransitionTo` is retained as the normal-edge predicate delegating to the census-verified edge table (OD-3).

### Minor Changes

- 209f40e: SPEC-PD-FORMAL-VERIFICATION-002 PR B: the internalization task status machine is now enforced at the SQLite write boundary. Every task status UPDATE carries an atomic transition-legality predicate inside the same UPDATE statement (no read-then-write window — Companion and CLI are separate processes). Normal forward edges from the census-verified table need no authority; exceptional edges (failed → pending recovery, needs_human_review → pending owner retry, revision reopens, diagnostician pipeline cache invalidation, owner-attention parking, pain re-trigger) may only be performed through their named sanctioned entry points, which declare a transition authority at the write call. Illegal transitions throw input_invalid instead of silently writing. The legacy canTransitionTo table — which diverged from reality — now delegates to the same census-verified edge table, so documentation and enforcement share one source (OD-3). Raw-SQL writers were audited and hardened: diagnostician family reopen and approved-rule revision reopen assert their edges inside their immediate transactions, and lease force-expire paths now refuse to move non-leased rows. MemoryTaskStore has parity enforcement. The operator integrity-repair requeue (`pd runtime internalization-integrity-repair`) now routes through a new integrity_remediation authority and targets pending instead of retry_wait: the repair opens a fresh attempt epoch (zero budget consumed, no transient failure), and retry_wait asserts a backoff that never happened — no spec, doc, or CLI contract promised the old target. Test blast radius was repaired by fidelity class: production-path writes declare their real authority, fixture-only impossible-state arrangements use explicit SQL marked as fixture setup, and runner harnesses now model the lease flip that production performs.

### Patch Changes

- 13502e0: Fix RulePolicy evaluator prompt construction for production-sized generated policies. Valid RulePolicy artifact envelopes no longer duplicate their complete `rulePolicy` and `generationReport` payloads inside the evaluator prompt when the same authoritative evidence is already carried by the `policyReview` projection. The compaction is prompt-only and lossless-reconstructible: stored artifacts, deterministic replay, evaluator output shape, and Owner approval semantics are unchanged. This prevents otherwise valid generated rules from exhausting every evaluator attempt with `prompt input exceeds 50000 characters` solely because a real source-case history and bounded generation evidence were carried twice.
- 7fa9b0e: Replace the unfounded fixed 50,000-character evaluator prompt cap with a capacity derived from the model window. The prompt serializer keeps only a 200,000-character runaway guard (`PROMPT_RUNAWAY_CEILING_CHARS`); exceeding it now throws a permanent `input_invalid` `PDRuntimeError` with `finalFailureReason: 'prompt_too_large'`, `actualChars`, `limitChars`, `capSource` and a `nextAction`, so the evaluator task ends after one attempt with zero model calls instead of a plain `RangeError` retried as `execution_failed`. `resolveEffectivePromptCap` derives the effective cap from `getModelInfo()` through the existing `resolveContextBudget` and the pi-ai token estimator; with an unknown window it falls back to the ceiling and says so (`capSource: 'runaway_ceiling'`). The evaluator prompt carries a compact attempts digest instead of the discarded drafts' failure details (prompt contract v15; stored artifacts are unchanged). The Artificer revision loop rejects drafts whose `rulePolicy` exceeds a budget derived from the same cap (`rule_policy_too_large`), so a rule that passes generation fits an evaluator prompt sized by the Artificer's own adapter model window. The size gate derives its budget from that window only; an Evaluator bound to a smaller, separately configured window is outside this guarantee. The evaluator emits an `evaluator_prompt_size` event (persisted to `critical-events.jsonl` by the host-runtime allowlist), and the Console failed-tasks page shows prompt-size and model-capacity failures with their sizes. No schema, persisted artifact shape or feature flag changes.

## 13.2.0

### Minor Changes

- a2a6992: Adaptive Activation「方案 A+」：借力 pi-ai 分类器目录（catalogProvider 投影模式）
  
  - @principles/core：新增分类器目录投影（listClassifierModels / findClassifierModel / classifierDefaultApiKeyEnv，经 pdProviderCatalog 门面暴露）；AdaptiveActivationConfig 新增 catalogProvider 字段与双模式校验（catalog 命中派生端点、endpoint 冲突硬报错、未命中硬报错、默认凭据 env 回退、present-but-invalid apiKeyEnv 硬报错）。
  - @principles/host-runtime：resolveAdaptiveSelectionModel 接入目录解析；发包与仲裁护栏零改动（单次 POST、0 重试、2s 超时、64KB 封顶、redirect:error、provider 锁定、model 身份校验、本地阈值仲裁）。
  - create-principles-disciple：installer payload 内的 pd-console 兼容改（catalog 感知配置态判定与投影显示、服务预设写入剔除 catalogProvider，形状稳定、无新 UI 字段）；决策端点常量随本 payload 切换为 /api/v1/systemone（wire 兼容性由 PD 协议模块实弹探针验证，见 docs/implementation-reports/adaptive-activation-systemone-endpoint/PROBE_EVIDENCE.md）。老配置 100% 向后兼容。

### Patch Changes

- 4449096: Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
- 587179a: Add SPEC-PD-FORMAL-VERIFICATION-002 PR A verification infrastructure for the internalization task state machine — no production behavior change. An independent reference oracle now cross-checks the readiness gate and transition-arbitration decisions over exhaustive matrix and fast-check property space; topology and successor-identity invariants are pinned with property tests; and a trigger-based SQLite census dynamically verifies that production write paths only produce documented status-transition edges. The census compiles the first evidence-backed transition table (normal vs exceptional edges with named entry points), documenting where the nominal `canTransitionTo` table diverges from reality (missing `retry_wait → leased` direct re-lease; sanctioned `failed → pending` recovery; unfenced writer findings) as input to Owner decisions before any enforcement work.
- bb30d01: chore(deps): bump @earendil-works/pi-agent-core and @earendil-works/pi-ai to 1.10.0 across principles-core, create-principles-disciple (installer manifest + vendored core payload), and all release-locks.
  
  Supersedes closed PR #3058 (pi-agent-core 1.6.0 -> 1.9.1): that branch failed Export Surface Gate / packaged install smoke / quick-check because release-locks and the installer nested lock were not re-resolved. This change re-resolves all 10 release-locks via scripts/generate-release-locks.mjs, regenerates the installer nested lock via isolated `npm install --package-lock-only` (per check-installer-lock-specs nextAction), and aligns the vendored core payload deps (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.2.0 -> 1.10.0) with the workspace core (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.8.0 -> 1.10.0).
- 9f1f7d6: Isolate live policy evaluation from oversized and excess shadow rules. Record applicable decisions and counters atomically, deduplicate delivery retries and use explicit neutral observations for first promotion. Challenger trials retain their own time and judgment limits.
  
  Let Owners review authorized behavior examples and resume a blocked task in Console. Surface evidence gaps, reminder settlements and disputed comparisons, and avoid rescheduling the same failed refinement solely because the day changed. Existing Owner approvals and promotion thresholds remain in force.

## 13.1.6

### Patch Changes

- c4c22a5: `pd activation approve` now upgrades the ledger principle behind the approved artifact to `active`, the same post-activation step the Console approve entry performs. Before, a CLI approval left `principle_training_state.json` at `candidate` while `activations` said live; a retry on an already-approved activation repairs such a ledger. A retry only repairs a ledger still waiting for that activation: if the Owner archived or deprecated the principle since, that later decision is kept and reported as a `ledgerWarning` instead of being silently overwritten. The ledger's `updatePrinciple` gained an optional `onlyFromStatus` precondition that is evaluated inside the single-writer lock, and the ledger adapter exposes it as `completeActivation`.
- 86fcc90: chore(deps): sync typebox to 1.4.9 across release-locks
  
  Dependabot bumped typebox to ^1.4.9 in create-principles-disciple and
  principles-core, but the pre-generated component release locks still
  pinned typebox@1.4.8, which broke `npm ci` in the packaged-install
  smoke test. This regenerates the pinned typebox entries (version,
  resolved URL, integrity) in all eight release-locks so they satisfy
  the ^1.4.9 range declared by both packages.

## 13.1.5

### Patch Changes

- 913094e: Wire OpenClaw turn_end policy evaluation and pushback delivery, including structured Code Mode write recognition, activation admission for turn-end-capable host contracts, ledgered shadow/live outcomes, dedupe and daily caps.

## 13.1.4

### Patch Changes

- 638a1cb: Add core support for the OpenClaw turn_end policy evaluation point, conservative turn.hasWrites fact analysis, pushback enforcement semantics, matrix/replay support, and the P-13 pushback renderer. No live delivery path is wired in this change.

## 13.1.3

### Patch Changes

- 4542202: Recognize positively identifiable git commit and push invocations in Windows/PowerShell command text that the POSIX structural parser reports as unparsed, while preserving unknown rather than empty classification when no positive proof exists.

## 13.1.2

### Patch Changes

- daec51b: Share the existing validator error-category check across Philosopher, Scribe and Evaluator. Invalid categories still fail before artifact or success writes, even if the validator reports success.
- cf6b4b0: Close the generation-check loophole where a RulePolicy can pass every gate yet never trigger in production. Production evaluates `appliesTo` before the trigger expression (`action_kind_not_applicable`), so a test case whose facts prove `action.kind` outside `appliesTo` can never trigger regardless of the bare-expression result. Artifact tests and the replay source-case check now treat such trigger-positive cases as failures instead of passes. Evidence: WP-A production run artificer-c16cae24 produced `appliesTo: [write, execute, agent]` with a trigger requiring `action.kind == "communicate"` and passed 6/6 tests before this fix.
- e124ed9: Approving a RulePolicy into shadow now records the Owner's digest-binding decision in the same transaction as the activation, so shadow rules are actually evaluated. Previously the approval path wrote only the activation row; the gate skipped every shadow rule with `policy_digest_unbound`. `pd runtime activation approve` and the Console approve route pass the authenticated Owner identity and refuse (rule approvals only, before any write) when none is registered. `pd activation list --json` now reports `evaluable` and, when false, `reason` for each rule activation.

## 13.1.1

### Patch Changes

- 66cf5f4: Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.

## 13.1.0

### Minor Changes

- 7876f35: Add bounded real forward-observation authorization. Real pilot authorization is workspace- and host-scoped, time-bound, withdrawable, and fail-closed when missing, copied, expired, withdrawn, or mismatched; synthetic fixture authorization remains isolated behind its fixture nonce.

## 13.0.0

### Major Changes

- 0353dcb: Complete the executable RuleCode public-surface retirement by removing the remaining `FailureLayer` and `RuleReliabilityFailure` type exports from `@principles/core/runtime`.
- 59a53c9: Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.

## 12.4.1

### Patch Changes

- 7e9e669: Enforce the RulePolicy judgement trigger budget with an explicit small-sample fallback and narrow unsupported fact contradictions to the authoritative observe field.
- 9f360c4: Fill RulePolicy enforcement server-side, repair trigger-syntax guidance, and document the GLM acceptance harness case.
- 2f40d4b: Limit the RulePolicy small-sample trigger budget fallback to gross over-breadth (share above 0.75 with at least 10 judgements); full strictness budgets apply only when the excluding-source sample has at least 30 judgements.

## 12.4.0

### Minor Changes

- 7e130de: RulePolicy first-live promotion path: shadow evidence is read from the production decision ledger instead of the legacy RuleCode event-log shape, so a RulePolicy that has completed Owner-approved shadow observation can be promoted through the authenticated Console activation route with real applicable-judgment, trigger-rate, unknown-rate and challenger-window evidence. CLI `pd activation promote` now refuses RulePolicy artifacts with `console_promotion_required` and directs the Owner to the Console activation page, while `pd activation approve --json` preserves dispatcher `reason`/`nextAction` diagnostics for invalid artifacts.

### Patch Changes

- cad5e0a: Improve RulePolicy generation replay evidence, revision feedback, and structured output contracts for redacted host trajectories.
- 702121b: Fix RulePolicy assembly so owner-bound candidate identity receipts survive the durable artifact envelope and activation identity resolution.

## 12.3.0

### Minor Changes

- f5005ad: RulePolicy audit fixes (PRI-1342, R1 batch): the RuleHost gate recognises a `pd mode` / `pd activation` recovery command only behind the installer-owned absolute shim and reads it with the quoting rules of the shell that runs that shim. A Windows `.cmd` shim never treats a backslash as a quote escape, so `--reason "\"; <statement>; \""` is no longer exempted as a waiver; bare `pd activation list|deactivate` is no longer trusted. The declare/waive commands in a block message are rendered by the same core module that recognises them, so they pass the gate and run as printed on Windows (`& "<shim>"` when the path has a space). `cmd /c`, `powershell -Command`, `bash -c` and a backslash command path now classify as unparsed instead of an empty class list. `pd mode waive --reason-file <.principles/modes/*.txt>` carries a waiver reason whose punctuation a shell would act on; the block message's waive command uses it.
- b38b782: RulePolicy audit fixes (PRI-1342, R2 batch): the fixed evaluator case matrix now derives its action kind, freshness base and design-gate resolution from the rule instead of hard-coding write/2026-01-02, so execute-only, agent-only, time-freshAfter and escalate rules can be generated, refined and approved; a rule whose appliesTo names a kind no RuleHost input can carry (communicate, added to the schema vocabulary by #3005) is refused with `policy_kind_not_evaluable:<kind>` by the matrix, generation, refinement and challenger approval instead of passing every fixed case vacuously; rollback idempotency keys include the unique current activation id and the promotion replay verifies the promoted activation is still live, so ping-pong rollbacks can no longer report a false success; the Refiner no-regression gate refuses kill-switch `not(known(...))` triggers on facts no case carries, widened exempt prefixes, appliesTo changes, message edits, obligation weakening, whole-test edits, reserved `label_` test ids and vacuous label-case bypasses; the three host-facing rule texts (messages.why, obligation.label, customChecks question) are sanitized with one shared rule set (NFKC normalization, command/approval/instruction-override detection, angle brackets, format characters); and challenger approval payloads (CLI `pd rule challenger status` and the Console governance panel) now carry the old/new rule diff, the Refiner change summary and single-sided comparison counts.
- 6a719c5: Introduce the `communicate` RulePolicy/canonical-kind vocabulary without opening production RuleHost admission, declare OpenClaw `message`/`progress_card` as communication surfaces, and complete the golden candidate replay oracle with production communication-noise measurement. Activation reliability validation now distinguishes host declaration from current production evaluability so communication-surface rules remain rejected until the oracle-approved routing step opens them.
- cf64c5c: RulePolicy audit fix (R3, audit P0 #6, Owner decision 2026-12-08): OpenClaw is treated as a NO-advisory-channel host.
  
  The OpenClaw `tool_result_persist` reminder delivery only rewrote the persisted session JSONL — the in-memory `state.context.messages` of the same turn never saw the staged reminder, while PD still counted `advisory_delivered` and escalated live `remind` rules to hard `block` (verified against the real OpenClaw host source: agent-loop pushes the unmodified toolResult into the model context; `session-tool-result-guard` only persists the rewritten message). Until OpenClaw provides a truly model-visible non-blocking channel, OpenClaw behaves like WorkBuddy: a live `remind` rule is judged `observe` with the structured `advisory_channel_unavailable` degradation (reason + nextAction), reminders are never counted toward escalation, and `block` enforcement is unaffected. Restore condition: an OpenClaw hook that reaches the model's in-turn context, verified against host source.
  
  The retired delivery path (`policy-advisory` channel, the `tool_result_persist` hook registration, its SDK types and the plugin-surface registry entry) is removed; `rulePolicyHostCapabilities('openclaw').hasAdvisoryChannel` is now `false` so generated rule cards, situation guidance and Console copy state the limitation. Test infrastructure gained a repo-wide `PD_EXPERIMENT_ROOT` injection (shared vitest setup) so no test run can write the real user `~/.pd` (audit finding: an unisolated gate run wrote a degraded-enforcement marker into the real install).

## 12.2.0

### Minor Changes

- 675bd3a: SPEC-PD-RULE-POLICY-001 task 27.1 + 27.3 (PRI-1338): RulePolicy refinement runner, trigger scan, and queue/entry-point wiring.
  
  Adds the core `policy_refiner` calibration runner. It reads the current live policy fresh, invokes the model only through `PDRuntimeAdapter` with the P-11 contract, runs at most three revision rounds with fresh deterministic feedback, enforces the no-regression gate over permanent rule tests, Owner-labeled cases, the fixed matrix, replay, strictness budget, and `label_case_not_evaluable`, and writes only a pending candidate artifact — never activates or replaces the live policy. A valid `no_change` result writes no artifact.
  
  The host consumer cycle now scans live policies through the same metrics/trigger pure functions, deduplicates queued refinement work, and enqueues executable `policy_refiner` tasks. The shared executor and `pd runtime internalization run-once --runner policy_refiner` dispatch them; queue actionability and full-chain runner scope include the calibration kind. Host evidence assembly joins current artifact provenance, host capabilities, live-mode decisions, labels/cases, waiver reasons, replay timelines, and rendered rule cards without mutating governance state.
- 552d51c: SPEC-PD-RULE-POLICY-001 task 27.2 (PRI-1338): RulePolicy challenger trials, Owner approval/rejection, rollback, and rejection feedback.
  
  Adds the 7-day/50-applicable-judgment challenger trial contract, same-physical-call live/challenger comparison, automatic activation of pending Refiner candidates as non-enforcing challengers, Owner-approved atomic replacement through the existing Owner decision service, atomic challenger rejection with feedback into later Refiner input, rollback to previously approved versions through the same promotion authority, and `pd rule challenger status|approve|reject` plus `pd rule rollback` / `pd rule versions` operator surfaces. Challenger trials remain evidence-only until an authenticated configured Owner explicitly promotes them.
- f5fc0fd: SPEC-PD-RULE-PRECONDITION-EVIDENCE tasks 28/29: declaration credibility evidence, durable Fact_Request capture, and offline declaration audit inputs.
  
  Computes investigate/verify cross-check scores for `pd mode declare` from the same host-semantics/path normalization used by production evidence, persists them with the declaration, and returns them in the CLI result. Adds the durable `fact_requests` store keyed by normalized observe fingerprints, wires Artificer `fact_unavailable` and Refiner `no_change` fact requests into production runner assembly, and exposes a read-only list port for Console/Owner inspection. Adds the sampled offline `declaration_audit` scan using the verbatim P-12 judge prompt; it writes `offline_review` Policy_Label evidence only and never changes judgments, decisions, or activation state. `workspace.declarationAuditSampleRatio` controls sampling (default 0/disabled; set a value in `(0,1]` such as `0.2` to opt in).

### Patch Changes

- e3f55fd: Harden pain evidence recovery atomicity and lease fencing (SPEC-PD-FORMAL-VERIFICATION-001 M0): isolate JSON.parse for unparseable diagnosticJson and guard needs_human_review in PainSignalBridge; fence non-terminal recovery payload writes with CAS and prevent already-recovered succeeded families from regressing; make recovery attempt file writes atomic via temp+rename; check and increment lease_generation in DefaultRecoverySweep; allow expired leases to reopen cleanly in sqlite-family-reopen.

## 12.1.0

### Minor Changes

- 5c33529: SPEC-PD-RULE-POLICY-001 tasks 25 + 26 (PRI-1338): Owner labels with generated test cases, and policy metrics with the refinement trigger.
  
  `pd rule label` records Owner labels through the existing Owner identity mechanism. Labels on a decision (`correct_block` / `false_positive`) generate test cases from the decision's fact snapshot; a `missed` label rebuilds the selected call's facts through the same trajectory reconstruction the replay engine uses; `substantive` / `perfunctory` / `unclear` register without a case. Label and case commit atomically — a refused or failed command writes no state. `pd runtime init --confirm --rebuild-preserve-data` is verified to preserve `policy_labels` / `policy_label_cases` rows unchanged.
  
  `computePolicyMetrics` / `shouldRefine` (core-internal for now; the Refiner batch consumes them) compute trigger, compliance and appeal rates plus false-positive and missed counts over a default 14-day window, and fire exactly on the design thresholds — suppressed while a challenger trial is active.

## 12.0.3

### Patch Changes

- 1c04c92: Fix fractional LLM timeout crashing requests before any network I/O. The split-diagnostician parent budget uses a float monotonic clock; when the remaining budget won the min() clamp against the stage timeout, a fractional timeoutMs reached the OpenAI SDK, whose integer validation throws synchronously ("timeout must be an integer") — and the failure was text-misclassified as a provider timeout, burning all retry attempts in milliseconds. Floor the remaining budget at the producer root and floor the resolved timeout at the adapter boundary (the last PD-controlled point before the SDK). Regression test proves a fractional StartRunInput timeout still reaches the wire.

## 12.0.2

### Patch Changes

- 25bd8ce: Incident 2026-12-07 follow-ups: (1) evidence recovery now writes the host-session binding through the ingress schema's verifiedHostSession channel, keeping the persisted payload consistent — an unbound v1 block coexisting with a session hint previously hard-failed re-entry validation forever (ingress_payload_mismatch:unbound_session_hint); (2) deterministic-invalid persisted facts now transition the diagnostician task to needs_human_review with a durable validationFailure record instead of silently spinning every worker cycle with zero trace; (3) evidence recovery no longer reopens the diagnosis family when neither evidence nor binding facts changed — a validation rerun had reset a completed family for no reason. Recovery can reopen needs_human_review families (terminal-until-recovered is recoverable by exactly this authority).

## 12.0.1

### Patch Changes

- 5654091: Clean-Slate Wave 2J-3: remove legacy v1 compatibility branches from `EvaluatorRunner` deterministic replay/assembly/out-of-scope attribution and `rule-reliability-validation`.
- bddc08f: chore(deps): bump @earendil-works/pi-ai to 1.8.0 in principles-core and create-principles-disciple.
- 847b5c7: chore(deps): bump typebox to 1.4.7 in principles-core and create-principles-disciple.
- f0a3baa: SPEC-PD-RULE-POLICY-001 tasks 23.2–23.4 (PRI-1338): situation self-assessment prompt injection in all three hosts and OpenClaw block-copy routing.
  
  - 23.3: while at least one RulePolicyV2 rule is live, every host injects the verbatim core-rendered P-1 guidance plus one card line per live rule; shadow-only or empty rule sets inject nothing. The text is rendered solely by core's `renderSituationGuidance` / `renderRulePolicyCard` through the new shared host-runtime assembly `buildSituationGuidanceInjection` — no host defines a word of its own.
  - 23.4: an OpenClaw block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered text verbatim as `blockReason`; non-policy blocks keep the existing copy. Codex and WorkBuddy verbatim passthrough of policy block text is locked with real-entry tests.
  - 23.2: Property 17 (rule card determinism and completeness) covered by a fast-check property test, mutation-verified.

## 12.0.0

### Major Changes

- 24eabf1: Remove the free-code RuleCode generation path for SPEC-PD-RULE-POLICY-001 task 21.2. `@principles/core` deletes the `ArtificerL2Adapter` generation assembly, the `artificer-l2-tool-contract` / `artificer-output-typebox` generation-side helpers, and the runner fallback that produced `implementationCode` when no policy evidence was wired; Artificer generation is now exclusively the RulePolicyV2 policy contract introduced in task 21.1. The `./runtime` entry point no longer exports the generation-only symbols `ArtificerL2Adapter`, `ArtificerL2AdapterConfig`, `ArtificerL2OutputCapture`, `ArtificerL2ToolContext`, `ARTIFICER_L2_TOOL_WHITELIST`, `buildArtificerL2Tools`, `ArtificerRuleOutputTypebox`, `ArtificerSourceTraceTypebox`, `GoldenTraceCaseInputTypebox`, and `RULECODE_SPEC_TEXT`. Existing code-bearing artifacts remain reviewable and activatable through the retained evaluation surfaces (`artificer-code-bearing` is intentionally kept until task 35); only the generation branch is removed. `@principles/host-runtime` and `@principles/pd-cli` rewire their internalization assembly and pipeline fixtures onto the policy evidence path with no operator-facing surface change. The telemetry union follows the deletion: `artificer_l2_turn`, `artificer_l2_complete`, `artificer_lineage_echo_corrected`, and `context_budget_trimmed` are pruned with their only emit sites, and the policy generation signals `artificer_policy_generation_unsupported` / `artificer_policy_lineage_artifact_invalid` are registered (PRI-1338); the durable workspace telemetry allowlist drops the dead `artificer_l2_complete` entry.

### Minor Changes

- 12c0476: Add the first RulePolicy generation slice for SPEC-PD-RULE-POLICY-001 task 21.1. `@principles/core` adds the P-5 Artificer policy output contract, workspace strictness configuration, deterministic validate/test/matrix/replay assessment with PD-overridden source-case facts, bounded three-round revision, unsupported/fact-request diagnostics, and policy artifact envelope persistence while leaving the legacy free-code branch in place for task 21.2 removal. `@principles/host-runtime` wires production Artificer execution to read-only trajectory-backed generation evidence using the same fact reconstruction path as replay.

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.
- dd67588: Clean-Slate Wave 2J-1: require v2-only ArtificerRuleOutput (`requiresContextVersion: 2`, `evidenceRefs`, and per-case `ruleContext`) across `@principles/core` schemas, `DefaultArtificerValidator`, and L2 tool contracts.
- 4b71d93: Clean-Slate Wave 2J-2: require `requiresContextVersion: 2` and unconditional v2 seed-rule validation in `RuleHostWriter.canActivate`, and update `proven-channel-baseline` synthetic rule fixtures accordingly.

## 11.1.2

### Patch Changes

- f92d717: Clean-Slate Wave 2E: retire the graduated `principle_governance_projection_v2` and `governance_experience_v1` feature flags (removing their 403 gates on Console governance/owner-decision endpoints, removing them from `namingPolicy.frozenWireLiterals`, and deleting the legacy `!experienceMode` FocusPage queue UI while keeping `/api/governance/queue` for DebtPage).
- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 9c727c7: Clean-Slate Wave 2G: retire the graduated `evaluator_artificer_repair_loop` and `diagnostician_core_grounding` feature flags so evaluator repair loop wiring and diagnostician core axiom grounding run unconditionally.
- d60bd6b: Clean-Slate Wave 2H: retire the graduated `failed_tasks_observability` and `failed_task_recovery_console` Console feature flags so failed-task inspection, pipeline health, and Owner task recovery are unconditionally available.
- 181442e: PRI-1338 task 22: add the shared RulePolicy artifact envelope and P-8 rule-card contract, route evaluator/owner approval review for policy artifacts through deterministic generation evidence while preserving legacy implementationCode artifacts, rerun policy tests and the fixed case matrix during rule activation, and surface policy shadow-evidence shape mismatch explicitly instead of as zero observations.
- 81a107d: Fix schema-004 data-preserving runtime rebuilds for same-version baseline drift. `pd runtime init --confirm --rebuild-preserve-data` now applies to any incompatible schema-004 `state.db` whose current baseline validation fails closed — including databases that already have `mode_declarations` but drifted on later objects such as `activation_decisions` — while healthy schema-004 databases are left untouched and non-004 databases still refuse rebuild. The core incompatibility error now carries a structured `state_schema_baseline_incompatible` reason code for the CLI repair path.
- 463b762: SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.

## 11.1.1

### Patch Changes

- 7604e23: Clean-Slate Wave 2D: retire the graduated `principle_receipt_block_copy` and `diagnostician_llm_degradation` feature flags (graduated default-on since PRI-571 / 2026-08-24). OpenClaw RuleHost gate blocks now unconditionally render enriched principle-attribution receipt copy (falling back to generic copy with an rc-9 warning only when metadata is unresolved), and `BasePeerRunner` unconditionally applies ADR-0019 rate-limit graceful degradation when `effectiveConfig` is provided.

## 11.1.0

### Minor Changes

- 191e788: Keep RuleContextV2 history available when a Codex or WorkBuddy row has outcome `unknown`, and add a session-wide lower bound of distinct written project paths (`facts.sessionWriteTargets`) to the Codex, WorkBuddy and OpenClaw rule contexts. Tool-call parameters are now converged against the host project directory, so new trajectory rows store project-internal targets as project-relative paths instead of `<path:basename>`. Adds the `@principles/core/runtime/internalization/rule-policy-paths` subpath and the host-runtime `session-write-targets` and `rule-policy-host-defaults` subpaths. No schema change and no backfill of existing rows.
- eabffb3: Add SPEC-PD-RULE-POLICY-001 Requirement 14 offline RulePolicy testing and replay. `@principles/core` gains the pure policy test runner, fixed evaluator-behavior case matrix, and replay simulation/report contracts; the existing `rule-policy-gate` subpath minimally exposes the replay entry points used across packages. `@principles/host-runtime` gains a read-only trajectory timeline reader and production-parity reconstruction of decision-point actions and facts, sharing the same realpath/unproven-target canonicalizer as the live policy gate. `@principles/pd-cli` adds `pd rule replay`, a read-only replay command with strict single-object `--json` output, artifact/catalog validation, and before/after hash evidence for `trajectory.db` plus its `-wal` sidecar when present. Replay uses the artifact's suggested enforcement (or explicitly reported `observe` fallback), does not simulate reminder escalation, fixes mode state as absent, and writes no database or filesystem state.
- cafca15: Add the SPEC-PD-RULE-POLICY-001 phase 3 gate enforcement. `@principles/core` gains the RulePolicyV2 artifact and validator, the rule expression language with three-valued evaluation, the fact catalog and command classifier, the policy evaluator (obligations, enforcement levels, escalation from reminder to block, waivers), the policy message renderers, and an append-only decision ledger (`policy_decisions`, `policy_session_counters`, label tables) in the `state.db` baseline, plus the `rule-policy-facts` and `rule-policy-gate` subpaths. `RuleHostInput` carries `action.targetPaths` and `action.commandClasses`. `@principles/host-runtime` evaluates an Owner-activated RulePolicyV2 inside the production RuleHost gate in-process (no RuleCode subprocess), reads the enforcement from the activation decision (`enforcement_json`), verifies the approved artifact digest, keeps shadow and challenger policies out of the live decision, and writes one ledger row per judgment; it adds the fact assembler, mode-state facts and advisory delivery. `@principles/pd-cli` enforces the Owner-decided waiver quota in `pd mode waive`. Codex delivers reminders as PreToolUse `additionalContext`, OpenClaw through `tool_result_persist`; WorkBuddy has no advisory channel yet and degrades a reminder to observe with a recorded reason. The `openclaw-plugin` `rulehost-evidence` satellite size budget is rebaselined. Existing workspaces whose `004` database predates these tables fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which recreates the current baseline and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- ef18c06: Add the SPEC-PD-RULE-POLICY-001 phase 2 mode surface. `@principles/core` gains the cognitive-act registry with verbatim prompts and output validators, mode declaration validators, and an append-only `mode_declarations` table in the `state.db` baseline and the new `@principles/core/runtime/internalization/rule-policy-modes` subpath. `@principles/host-runtime` gains the `rule-policy-paths-fs` subpath. `@principles/pd-cli` gains `pd mode declare|waive|show`. `mode_declare` and `mode_waive` become registered recovery control surfaces; the `pd` command recognizer accepts only an absolute executable path supplied through `trustedPdBinaries` (bare `pd` is not trusted), and the host-runtime recovery probe reports the two new capabilities, and the console activations model (shipped inside create-principles-disciple) lists them. The built-in exemption for rule-policy write targets moves to `.principles/modes/`. Existing `004` workspaces are not migrated automatically: they fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which archives the old database, recreates the current baseline, and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.

### Patch Changes

- 7ffd381: Clean-Slate Wave 1A dead code and overdue compatibility cleanup:
  
  - Align `PD_ARCHITECTURE_OVERVIEW.md` §6.5 and `VERSIONING_AND_COMPATIBILITY.md` with `AGENTS.md` §2A Clean-Slate (marking post-GA compatibility/deprecation cycles suspended during Clean-Slate and updating stale `RUNTIME_V2_SCHEMA_VERSION` references).
  - Re-point live RuleCode sandbox security and replay/live parity guards (`sandbox-escape-regression.test.ts`, `rulecode-replay-live-parity.test.ts`, `architecture-regression.test.ts`, `child-process-windows-hide.test.ts`) onto `@principles/host-runtime/src/rule-implementation-runtime.ts`, and delete the dead OpenClaw plugin copy (`rule-implementation-runtime.ts` + `node-vm-polyfill.ts`).
  - Delete the obsolete zero-reference `runtime-barrel-surface.json` fixture.
  - Remove the overdue Core 4.x `@principles/core/runtime-v2` fallbacks in the Codex plugin payload (`pd-setup.cjs`, `verify-pinned-runtime-capability.cjs`, with `.codex-plugin/plugin.json` bumped to `0.3.71`), retire deprecated zero-consumer compatibility aliases (`RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS`, `isRuntimeV2Exclusive` in `pd demo story-a --json`, `DEFAULT_CAS_LOCK_STALE_MS` / ignored `staleMs` on CAS transition options, and `getLedgerFilePath` in `openclaw-plugin`), and tighten `io-seam-registry.json` (`namingPolicy.exemptFiles` and `allowedIdentifiers`).
- 7ff2841: Clean-Slate Wave 2B: retire post-cutover `diagnostician_split_pipeline` and `story_a_approval_completion` feature flags:
  
  - Remove `diagnostician_split_pipeline` and `story_a_approval_completion` from `DEFAULT_FEATURE_FLAGS` and `QUIET_FLAG_LIFECYCLE`, and sync stale default-off evidence descriptions for `automatic_pain_submission`, `codex_conversation_ingestion`, `workbuddy_conversation_ingestion`, and `workbuddy_live_keyword_pain`.
  - Remove the PRI-638 `diagnostician_split_pipeline=false` cutover shim from `pd-config-effective.ts` and `pd-config-store.ts` (`internalAgents.agents.diagnostician.enabled` is the sole authority).
  - Remove the `story_a_approval_completion` flag gate from `ApprovalsConsoleModel.dispatchActivationAfterApproval` (approval completion dispatches activation unconditionally).
- 02baced: Clean-Slate Wave 2C: retire `OUTPUT_SCHEMA_REF_ALIASES` versioned `outputSchemaRef` compatibility aliases (removing `output-schema-registry.ts` from `namingPolicy.exemptFiles`) and retire the graduated `artificer_output_retry` feature flag so `ArtificerRunner` unconditionally retries `output_invalid` via the base retry policy.
- 03c0c59: Require explicit Owner-confirmed Pain classifications at the MCP submission boundary, add the honest `unclassified` fallback across the shared Pain contract, and preserve principle-deviation anchors during dead-letter replay. Empty diagnostician run stubs no longer by themselves trigger governed-host source-material denial for unbound Pain diagnosis.
- 617e12f: Retire OpenClaw-only legacy static prompt injection. The prompt hook now injects only validated Runtime behavior directives, plus INTENT.md when Intent Engineering is explicitly enabled; HEARTBEAT.md, THINKING_OS.md, the fixed governance header, and static core-principle blocks no longer enter the host prompt. Deprecated workspace config keys remain parseable for compatibility, fresh installs no longer ship the retired templates, and installer workspace detection now treats PRINCIPLES.md as the current principles marker while retaining the read-only legacy THINKING_OS.md probe. The @principles/core patch carries only source-comment/test-description corrections around the frozen core-principle registry; it does not change exports, registry data, or runtime semantics.

## 11.0.0

### Major Changes

- ca7f260: Retire the deprecated workflow funnel loader, its runtime resolver exports, and the hidden pd runtime flow show command. Configure diagnostician runtime profiles in .pd/config.yaml; Doctor continues to flag the old file without loading it. Stop decoding retired OpenClaw assistant-output empathy markers without changing trajectory schema, consent checks, evidence sanitization, or signal collection.

## 10.0.1

### Patch Changes

- ae8729b: Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.
  
  Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.
  
  Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.

## 10.0.0

### Major Changes

- 7652549: Require a durable effective verdict for evaluator and rollout reviewer transitions. TransitionDecisionInput no longer accepts legacyRunnerDecision; transitionInputFromTask now takes replay options as its second argument. Malformed evaluator replay evidence no longer interprets sandbox errors as RuleHost decisions or infers an error classification from a decision. Existing task and artifact writers require no change. CLI promotion commands now describe the durable-verdict requirement rather than advertising a removed fallback.
- 48d9593: Use persisted human-review context as the sole source of Evaluator and Rollout Owner verdict authority. Context-free tasks remain recoverable without inferring a verdict from repair history. Remove the unused legacy reason codes and review projection marker, and use only the persisted Dreamer seed candidate for Scribe identity. No task-state migration, stage or topology change.
- a9e77ec: Retire the complete retired-RuleCode compatibility-scan chain under the Clean-Slate contract. RuleCode validation keeps its executable-text masking internally, but the legacy contract scanner, activation compatibility read model, hidden `pd runtime compatibility-scan` command, Console scan endpoint/display, host-runtime retired-symbol backstop, and installer upgrade preflight/visibility plumbing are removed as one current-path cleanup. Normal RuleHost admission evidence gates, live gate evaluation, and circuit behavior are unchanged.
- a8d4d29: Retire the legacy target-evidence boolean-probe compatibility path under the Clean-Slate contract. Waiting target-evidence reconciliation now requires the structured exact-turn reader, the invalid-ready legacy sweep/cursor and picker guard are removed, and receipt replay re-admission is limited to current waiting/unset recovery states. Codex, OpenClaw, and WorkBuddy workers already wire their structured host evidence readers and source-material authorization ports.

## 9.1.0

### Minor Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.

## 9.0.0

### Major Changes

- d0d5fc2: Retire dead V1 empathy keyword matcher (`empathy-keyword-matching`, `empathy-types`, `empathy-keyword-matcher`), stop initializing unused `empathy_keywords.json`, and remove the retired `/pd-rollback` command, `/pd-status empathy` legacy inspection surface, hidden natural-language empathy rollback control path, and dead empathy event stats/types. Automatic pain/correction perception across all three hosts continues to run on the unified `SignalCollector` / `CorrectionKeywordStore` / Stage-2 classifier pipeline.

### Minor Changes

- 0e015f6: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R1: flip the four existing pain perception feature flags to default-on (zero new flags), add shared exclusive file locking and `grantConsentIfAbsent` to the v3 conversation-ingestion consent ledger (preserving W1 fail-closed WorkBuddy consent), add `Stage2ContextHydrator` for Codex/WorkBuddy Gate 3 context hydration, and add Console `/api/config/pain-perception` control and consent endpoints.
- ee7602f: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R2: add `inbox_candidate` verdict to Stage-2 confidence gate (`[0.45, required)`), route OpenClaw (`signal_confirmations`) and Codex/WorkBuddy (`governance_signal_admissions`) mid-confidence candidates into the unified Pain Inbox service with W3 CAS approval state machine and OpenClaw GSA marker bridge, enforce W4 explicit `source_revoked` terminal sweep, and expose `/api/pain-inbox` Console APIs.
- bf11432: feat(pain-detection): implement R5 idle-turn lightweight audit (W6 OpenClaw agent_end hook, Stop turn-end tracking, real injection event + immutable artifact version + lifecycle overwrite INCONCLUSIVE degradation, and BEGIN IMMEDIATE daily budgets)

### Patch Changes

- 94b14d8: Fix post-R2 CI regressions: correct inline Pain Inbox queue-row marking, classify intentional inbox-candidate harness outcomes, and close the CodeQL regex/stack-exposure findings.

## 8.7.0

### Minor Changes

- 7f84ede: Pipeline convergence connection fixes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Steps 1–3):
  
  - Focus Dreamer exploration on the seeded candidate's persisted `sourceRecommendation` with observable degradation when absent.
  - Surface read-only shadow association suggestions (`diagnostician-association-shadow.ts`, `authorizesGeneration: false`) in PD Console rule-binding review without automatic writes.
  - Wire model-boundary source-material authorization re-verification (`assertArtifactEvidenceAuthorized`) into Dreamer, Philosopher, and Scribe runners and extend `formation-context.ts` + collection layer with deterministic `decisionBoundaryAt` / `visible_at_decision_time` / `post_hoc_owner_clarification` separation.
  - Review remediation (PRI-1332): the Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged or corrupt; the decision boundary is derived only from authenticated host-trajectory sources (never the diagnostician's own run records); only a credibly Owner-authored correction is a post-hoc Owner clarification; evidence time is never guessed from an identifier and stays unknown without a server-recorded classification.
- 7d0ff42: PRI-1332 (PR #2865 review remediation) — fail-closed evidence trust boundaries:
  
  - Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged, corrupt, or not succeeded; legitimately-absent optional stages still degrade as before.
  - The decision boundary is derived only from authenticated host-trajectory sources; the diagnostician's own run records never anchor it and never carry temporal visibility labels.
  - Only a credibly Owner-authored correction (`isOwnerManualCorrectionEvidence`) and exactly its host turn become `post_hoc_owner_clarification`; ordinary user turns are context.
  - Evidence time is read only from server-issued timestamped refs or the server visibility record; unclassified entries stay unknown; an unverifiable `visible_at_decision_time` claim is not adoptable.
  - diag_distiller persists schema-known fields only (model-injected trust fields are dropped at the writer).

### Patch Changes

- 196396c: Split the decision-time evidence visibility vocabulary, directive block and deterministic classifiers out of `formation-context.ts` into `temporal-evidence-visibility.ts`. Pure structural move: no behavior change and no public export change — the symbols stay re-exported from `formation-context.ts`.

## 8.6.0

### Minor Changes

- 49ca316: Remove the retired Codex legacy global-hook registration parser from the public host surface as part of the Clean-Slate Phase 3A retirement chain.
- 49ca316: Remove internalization lineage history-backfill planning and repair-lineage CAS backfill exports; current tasks must already carry complete authoritative lineage.

### Patch Changes

- dd3e3cd: Retire legacy parent inference for internalization successor lookup; successor identity now requires an explicit persisted parentTaskId, and unparented historical rows are no longer inferred as successors.

## 8.5.3

### Patch Changes

- 3d0034c: Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
- 3e69d97: PRI-1326 RuleCode evidence-compatibility remediation: fail-closed activation admission gate for the PRI-1324 evidence semantics (raw normalizedPath identity, paramsSummary fallback target proof, unverified call identity, hidden context reads), read-only evidence classification of validated rule artifacts in the compatibility read model (active AND historical; incomplete never masks as clean), operator-facing evidence section in `pd runtime compatibility-scan` and the console activation page, evidence-aware target-evidence adversarial replay matrix, and deterministic template path matching now gated on structured_path targetEvidence. Activation/promotion flow unchanged otherwise; no migration, no approval rewrite, no Shadow/Live expansion.

## 8.5.2

### Patch Changes

- 5f4952c: Update archived documentation references embedded in source comments, test fixtures, feature-flag descriptions, and operator-facing next-action text after legacy specs and fix reports moved under docs/archive.
- 0906c31: Keep malformed direct-path fallbacks reachable and align recovery composition probes with conservative history-completeness facts.
- 75f7541: Improve installation status clarity, Pain authorization visibility, and read-only service execution observability while preserving existing safety gates and runtime behavior.

## 8.5.1

### Patch Changes

- 316a743: Preserve unproven call-identity and target-attribution evidence in RuleContext v2 instead of collapsing it into unsafe deterministic retry/target decisions.

## 8.5.0

### Minor Changes

- c748a69: PD Phase 1.5 evidence-infrastructure remediation (SPEC PD_PHASE_1_5 v1.0, 2026-11-29). Core: trajectory.db gains an additive `tool_calls.turn_id` column (the host's own turn identity — the same value as assistant_turns.run_id — giving an exact Turn→ToolCall join; legacy rows stay NULL and are never backfilled) and an immutable `environment_snapshots` table with an allow-listed writer `recordEnvironmentSnapshot` (secrets excluded by construction, payload bound by sha256, captureSchemaVersion pin). Host runtime: the shared after-tool-call handler persists turn_id from the host event context, captures one environment row per session via the new `afterToolCallEnvironment` option, converges the forward-evidence schema on every raw open path (production handler, governance admission), and exposes the capture facts to adapters. OpenClaw plugin: recordToolCall carries the event runId as turnId with a local additive-column guard. PD-Lab: the admission probe now declares the snapshot fidelity contract (pd-lab-snapshot.v1 manifest with FULL_FIDELITY/DB_ONLY modes, component digest binding, state.db verification, FULL_FIDELITY blob payload verification with honest integrity downgrade instead of silent pass), computes the report state model (executionStatus/admissionStatus/integrityStatus/authorizationStatus/redactionStatus/pathResults) with `ok` as an honest admission aggregate instead of a hardcoded true, verifies D6 decisions as structured owner-decision records (decisionId/purpose/validity window/approvalEvidence + git-protected revocation registry) with per-case grants bound to the dataset-level decision, recursively scans every dataset string leaf for redaction markers, reports a missing sessions row as a structured SOURCE_GAP instead of a silent skip, refuses a non-redacted dataset with neither --d6-decision nor --fixture at the entry, and discloses PIPELINE_REPLAY-READY-with-preview-only-outputs as a limitation; snapshot-and-discover emits the snapshot manifest at capture time and the A/B arm materializer initializes BOTH databases from the same controlled snapshot (HISTORICAL_REPLAY) instead of leaving state.db empty.
- 67a1779: PRI-1319 evidence integrity hardening (SPEC v1.1): claim-aware admission gate with full check trail (additive optional admission_json fields; legacy confidence semantics and the 0.5 threshold unchanged; synthetic-only and lineage-only material now refused with dedicated reasons); OpenClaw session-binding claim verification and the governance trajectory reader can read the plugin's own user_turns/assistant_turns tables under the same consent gate (audit B-1/B-2); Stage A/B model inputs are persisted to runs.input_payload and the distiller/router outputs may carry optional parallel confidence dimensions; candidate internalize resolves split-pipeline lineage via the diag_router-<parent> fallback (real-pipeline defect: every MCP candidate was refused internalization).

### Patch Changes

- 1b50814: P0 consent re-audit remediation (Fix-A..H, 2026-11-29). OpenClaw: conversation body capture now requires BOTH the host flag (exactly true) and a granted consent ledger record through one fail-closed authority; the import-time allowConversationAccess auto-grant is removed. pd-cli gains `pd openclaw setup` (--accept/--decline/--show-disclosure) to record/revoke the OpenClaw consent ledger, and decline triggers the immediate source-revocation sweep, whose report now covers the newly swept trajectory turn rows, blob files, signal_confirmations excerpts, and per-host skipped steps (host-runtime Fix-E r2: file-first blob deletion, containment-checked refs, NOT NULL-safe assistant purge). Installer: legacy-worker process scan retries three times with a 60s PowerShell timeout, tokenizes command lines per Windows argv quoting rules before the bounded-marker check, recognizes --once/--status/--readiness as bounded invocations, persists scan evidence on pending provisioning records, and keeps an injected process-table failure fail-closed. Diagnostician pipeline (core): the one-shot stage budget is clamped to the remaining parent budget, and the router stage receives its own 1.5× budget with the parent budget re-derived as the sum of stage needs — fixing the deterministic router under-timeout observed in the 2026-11-29 real-pipeline acceptance.

## 8.4.1

### Patch Changes

- e302023: PRI-1299 Phase 1: unify evaluator repair task creation behind the core `createRepairTask` authority. host-runtime and pd-cli repair seeders now share the same RepairSuccessorIdentity adjudication, exact payload/channel checks, lineage proof, CAS backfill, atomic insert, and UNIQUE-race re-arbitration instead of maintaining parallel creation implementations. R1/R2 identities remain distinct, same-identity repairs are adopted only when their complete persisted identity matches, malformed or conflicting repairs fail closed, and `repairTaskRole: repair_artificer` records the OD-8 dual-role transition durably rather than relying on implicit `taskKind` inference.

## 8.4.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- e3ddf90: PRI-1299: unify successor lookup behind the core parent/kind/channel authority, push exact candidate filtering into TaskStore, and fail closed with complete structured conflict details when multiple persisted successors declare the same logical successor.
- 012adba: Repair task lineage validation + CAS backfill uplifted into `@principles/core` (PRI-1300). The new `validateAndBackfillRepairLineage` (@principles/core `./runtime` export, admitted) is the ONE write-side implementation of repair-lineage verification + missing parent/correlation backfill: it composes the existing `verifyRepairTaskIdentity` read-only authority with the six-precondition snapshot CAS (diagnosticJson + status/attemptCount/maxAttempts/leaseOwner/leaseExpiresAt/leaseGeneration) and returns a structured discriminated union instead of throwing host-shaped errors. The two evaluator repair seeders (host-runtime consumer governance + pd-cli rulehost pipeline runner) and the orchestrator `REOPEN_SOURCE_EVALUATOR` completion branch now share this single implementation — the per-host copies of hydrate + mergePITaskMetadata + full-snapshot CAS that drifted in parallel are deleted. The enumerated external contract is unchanged: host error string literals, throw/return shapes, terminal-status reuse refusal, telemetry/log lines, the CAS precondition set, and the zero-partial-write guarantee on concurrent modification are all preserved and pinned by the existing host/orchestrator suites plus new real-sqlite core tests. One deliberate hardening is review-visible: lineage backfill now replaces only the `pi_metadata` envelope and preserves unrelated root diagnostic keys (for example runner retry/validator evidence) instead of rebuilding the whole `diagnosticJson` document and silently dropping those keys.
- a7a3479: PRI-1301 (SPEC-PD-PIPELINE-SPINE-001 follow-through): executor module separation + rollout revision-target dedup — pure move + deduplication, zero behavior change.
  
  A — `executeSelectedInternalizationTask` and its typed input/output union move verbatim from `internalization-consumer-cycle.ts` into the new host-runtime module `internalization-task-executor.ts`. The consumer cycle keeps task selection/scheduling/per-kind runtime-profile resolution/adapter-L2 routing/preflight/input assembly/successor commit/recovery sweep/reconciliation; the six Peer Runner constructions now live in the executor module alone. The package public API is symbol-for-symbol unchanged — the executor entries re-export from the new module while cycle entries stay sourced from the cycle module (verified: identical export symbol set in dist/index.d.ts; only the internal re-export paths differ). The SPEC §3.5.2 construction-point whitelist guard tracks the new module (sole-constructor pin moved with equal strength, plus a zero-construction contract on the cycle file by non-whitelisting).
  
  B — the rollout reviewer's private `resolveRevisionTarget` copy is deleted; `handleRevisionRouting` now calls the shared `resolveRolloutRevisionTarget` (revision-reopen.ts) through the bound `stateManager.getTask` — the same single source the Owner revise_once route already consumes (owner-resolution-service). The two implementations were verified line-by-line equivalent before removal. Review evidence showed the private runner copy's optional `viaArtifactId` annotation was dead speculative API: git history proves no implementation has assigned it since its introduction (c41e91032), no `viaArtifactId:` object literal exists in any commit, and no production consumer reads the persisted payload field back into routing. The field is therefore not widened into the public shared `RolloutRevisionTarget` contract; the runner now records/passes the rollout task id directly, exactly as the fallback always evaluated. Regression tests pin the observable status quo (`rollout-revision-routing-convergence.test.ts`: exact two-field resolution results; persisted rolloutRevisionPayload.sourceArtifactId === rollout taskId; exact `rollout_revision_routed` telemetry payload; exact `rollout_revision_target_unresolved` payload; cross-route same-target parity) plus a new Owner-route end-to-end revise_once test on a rollout task. Error strings, telemetry events and routing semantics are unchanged; any future correction of the misleading persisted `sourceArtifactId` semantics must update those pins explicitly, never silently.

## 8.3.1

### Patch Changes

- a0a390e: Pipeline Spine Phase 2B/3 (PRI-1293): ONE single-step runner executor and ONE authoritative PeerRunnerKind correlation lineage. `executeSelectedInternalizationTask` (@principles/host-runtime, SPEC-authorized new export, re-exported by the existing consumer-cycle barrel star) extracts in place the six Peer Runner constructions from the consumer cycle and collapses the six hand-rolled branches in `pd runtime internalization run-once`; hosts keep their own entry facts (adapter/L2 routing, Owner-evidence preflight, workspace-scoped evaluator telemetry, gateDeps provenance) as typed discriminated-union inputs, and the scribe/artificer/evaluator ledger identity wiring is assembled once from (workspaceDir, stateManager) instead of three inline copies per entry. `rulehost-pipeline-runner` stays an independent synchronous adversarial operator (whitelisted). Four construction-point whitelists (diagnostician runners, internalization peer runners, PainSignalBridge, PainToPrincipleService) land in architecture-regression with multiline-tolerant scans, positive non-vacuity pins and file:line violation messages.
  
  Phase 3 fail-closes PeerRunnerKind lineage: `resolveAuthoritativeCorrelationId` (core-internal `correlation-lineage.ts`, reached cross-package only through a read-only static on `InternalizationOrchestrator`) walks parentTaskId only (10-edge bound, visited-set cycle detection, dangling-parent refusal), requires chain-wide trimmed correlationId consistency, cross-checks the root dreamer's two independent persisted identities (taskId-derived vs seed candidateId — A/A passes, A/B refuses `conflicting_root_identity_sources`, single-side adopts, both-blind refuses), and never accepts a descendant claim without root-side corroboration. The gate is wired at the single write authorities: commitNextTaskProposal ADVANCE (new structured `lineage_refused` decision — zero successor creation), the reopen core shared by Owner revise_once / rollout needs_revision / repair-complete reopen / revision cascade (structured `lineage_refused:<reason>` refusal before any mutation, historical chains safely backfill the recovered id into the same atomic write), the source-correction CAS reopen, and both evaluator repair seeders (host-runtime governance + pd-cli rulehost), which now persist correlationId + parentTaskId=sourceEvaluatorTaskId on repair tasks so repair chains prove back to their root dreamer and the next evaluator inherits the same id through the existing metadata machinery. DiagnosticianStageKind subtasks keep their parentTaskId + dependencyTaskIds semantics — no correlationId gate. Diagnostician chain behaviors, MVP core-loop invariants, deterministic repair ids, causeId idempotency and lease/recovery mechanics are unchanged and pinned by the existing suites plus new unit/integration/parity tests (12 mandated lineage cases through real stores).

## 8.3.0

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

## 8.2.0

### Minor Changes

- d738de4: PRI-1273 (A2): automatic evidence backfill when a known target turn's body arrives late
  
  - The Codex worker's waiting-task reconcile now BACKFILLS the arrived target-turn evidence in the SAME expected-value CAS that flips `waiting_for_target_evidence` → `ready_for_diagnosis`: the original task's top-level `evidence` array and its versioned `painIngress.evidenceClass` (`available`/`entryCount`) are persisted together with the disposition, so the real array and count stay consistent for the read-back validator — exactly like a submission whose target text existed up front (SPEC-PD-FEEDBACK-RESILIENCE-001 TD §3 step 6). An already non-empty evidence array is preserved untouched (only the disposition flips). The flip's CAS preconditions now also carry lease generation + attempt count (P1-4 parity with the receipt recovery).
  - A source-material consent denial is no longer mixed into the waiting set: when the consent-ledger decision denies the read (missing / revoked / not granted / unreadable), the reconcile reclassifies the task to `blocked_by_source_material_consent` with the reason code `target_turn_source_material_<reason>` — no evidence is persisted from a denied source, the diagnosis gates keep refusing it, and only a newly authorized target turn may unblock it.
  - New shared `TargetTurnEvidenceRead` vocabulary (Core export): the structured exact-turn read (`available` entries / `not_found` / `blocked_by_consent` / `read_failed`) that the submit path's opportunistic enrichment and the worker reconcile's backfill now share — one authority for the entries shape both paths persist. `pd-mcp-server` imports the shared type (its local duplicate removed).
  - New `listGovernanceConversationTextsForHostTurn` (host-runtime, devin BUG_0002): the ONE SQL selection rule for an exact target turn's readable text — host/session/turn + conversational kind + retained readable text filtered inside the query, keeping the turn's LAST N rows (reversed to capture order) so a final answer sitting behind dozens of tool/reasoning observations still surfaces. The worker backfill reader, the diagnosis-time exact-turn reader and the submit path's enrichment all consume it; the old generic early-window (`ORDER BY id LIMIT`) reads are gone from all three.
  - New `readCodexTargetTurnEvidence` (codex-adapter): the consent-gated EXACT (rollout identity, host turn id) governance-store read behind the reconcile — the source-material ledger is consulted BEFORE any store query (PRI-1283 R2 parity with the submit path), rows keep the same retention/excerpt contract as submit-time enrichment (user/assistant turns, `operational`/`promoted` retention, `governance_observation:<logicalKey>` sourceRef, bounded note, last 12), and another session's rows, another host's same-key rows and retention-expired rows never qualify. `codexTargetTurnTextAvailable` becomes its `available` projection.
  - Read failures surface as bounded per-task errors (`target_evidence_read_failed`) instead of a silent false; malformed entries from the reader are rejected element-wise (rc-4), never partially persisted.
  - E2E acceptance (real hook ingestion → real dist MCP server submit over stdio → transcript growth → real worker cycle with catch-up → backfill → real split-pipeline diagnosis with the deterministic LLM boundary → candidate admission): same painId/taskId, evidence exactly the target turn's rows, evidenceClass consistent, the model call contains the target turn and never turns 11/12, repeated cycles are no-ops, and consent revocation between submit and arrival blocks instead of diagnosing. An oversized record and an incomplete JSONL tail around the arrival converge without corrupting or duplicating the backfill.
- 2b8ac42: PRI-1275 (B2): WorkBuddy normal-entry host identity prebind and structured-receipt fallback
  
  - **Main path (probe-verified real-engine `_meta`)**: the WorkBuddy branch of `resolveHostSubmissionContext` (Core) now binds the session from the installed engine's own request metadata — `_meta.baggage` carrying `codebuddy.session_id=<uuid>` (captured 2026-11-24 from the real installed WorkBuddy Desktop 5.9.2 / CodeBuddy Code 2.165.0; the value equals the hook payload's `session_id`). The namespaced producer contract `_meta["pd.host-context.v1"]` (PRI-1275 pi-mono producers) stays accepted; when BOTH identity sources are present they must agree — a disagreement fails closed (`workbuddy_context_conflict`), and a present-but-malformed baggage session fails closed (`workbuddy_baggage_session_invalid`) instead of silently degrading. `codebuddy.conversation_request_id` is never mapped (turn equivalence unproven, SPEC field rules); `toolCallId` stays optional and absent — its absence never negates the session binding.
  - **MCP tool_response envelope decoded from the real host**: the WorkBuddy decoder previously failed loud on MCP tool completions because the engine delivers `tool_response` as the CallToolResult CONTENT BLOCK ARRAY (`[{type:'text',text:…}, …]`), not a string or object envelope. The decoder now accepts the array (every block must be a record, rc-4; empty array fails loud) and passes it through unchanged, so MCP tool calls stop losing their PostToolUse evidence path.
  - **Receipt fallback (same territory as Codex B1)**: new `workbuddy-adapter` `ingestion/pain-receipt-fallback.ts` — when the request carried NO trusted `_meta` (task legally unbound with `host_session_claim_empty`), the PostToolUse completion event's structured receipt (`pd.pain-submit-receipt.v1`) plus the event's own host identity (`session_id`/`call_id`; `generation_id` is never mapped) restores the SAME original task through the shared Core CAS recovery. Gate is an exact `mcp__<server>__<tool>` parse (server id `pd-recall` — the real engine keeps the hyphen, so the sanitized `pd_recall` spelling is a DIFFERENT third-party server and is rejected — plus `pd_submit_pain`, equality on both segments, never a substring); more than one text content block is ambiguous and rejected; `submit_unconfirmed` still requires the exact-ID read-back; a `submitted` receipt that is already `verified` is not a fallback case at all (short-circuited, so the hook emits no routine `status=degraded` line on the prebound happy path). `recoverTaskIdentityFromReceipt` (Core) admits `hostKind: 'workbuddy'` through the SAME rules: the P1-2 recoverable whitelist gains `host_session_claim_empty` (the designated missing-metadata cause) while every cause that records a REFUSAL of something the caller supplied stays refused — `host_session_not_in_workspace_trajectory` (failed trajectory check) and `host_session_claim_unusable` (claim carried only empty/sentinel spellings) — and the original task's own hostKind must equal the recovering host's.
  - **Authorization and privacy unchanged from B1**: the Workspace-level `host_identity_minimal_metadata` quiet flag gates identity persistence; full `workbuddy_conversation_ingestion` can stay OFF (real-engine E2E ran with it off) — the fallback reads no transcript and persists ids/receipt metadata only.
  - Real-engine E2E (isolated lab, installed engine, real hook + real dist MCP server + SQLite read-back): prebind at the initial write with `sessionIdHint == engine session_id`, receipt association `verified` from engine baggage, PostToolUse fallback folds idempotently (`pain_receipt_idempotent`), exactly one Pain/Task. pi-mono client E2E: the modified real pi MCP client drives the built server — `options._meta["pd.host-context.v1"]` prebinds, missing `_meta` stays unbound with the WorkBuddy cause, receipt recovery restores the same task.
  
  Review round: pd-mcp-server submit-assembly resolves the minimal identity-metadata authorization PER REQUEST (revocation stops binding on the next submission without a server restart); core baggage parsing validates EVERY `codebuddy.session_id` entry and fails closed on disagreeing multi-entry values (`workbuddy_baggage_session_conflict`); the WorkBuddy fallback no longer maps `generation_id` into any turn id; the worker queue uses the shared candidate picker with SQL-level waiting-task exclusions. Second review round: the prebound happy path short-circuits (no `already_bound` on an already-`verified` `submitted` receipt → no routine `status=degraded` line per successful submission), and the sentinel/blank model-claim case got its own refused cause (`host_session_claim_unusable`) instead of being folded into the recoverable `host_session_claim_empty`.

### Patch Changes

- 49a7713: Pipeline Spine Phase 0 (PRI-1290): export the existing WAL-safe staged snapshot (`stageWalSnapshot`) as a controlled read-only interface (`stagedDbPath` / `fingerprint` / `capturedAt` / `dispose()`), keep the `ok` discriminant and fail-closed reasons, migrate `pd pain recall` cleanup to `dispose()`, and add the read-only `scripts/dev/pipeline-funnel-snapshot.mjs` funnel baseline with its admission record. No behavior change for existing consumers.
- b99dc3d: Pipeline Spine Phase 1 (PRI-1291): fix the three verified pipeline breaks. D1 — `PainToPrincipleServiceOptions` is now a discriminated union on `asyncMode` (sync mode requires `sourceMaterialAuthorization` + `trajectoryTurnReader`), the sync bridge call forwards the authorization, and the three sync entry points (pd pain record --wait, OpenClaw hook, OpenClaw /pd-pain command) wire the workspace consent-ledger authorization and trajectory reader. D2 — `deviationAnchorToPainAnchor` single-tracks the anchor: the ingress/bridge write side derives the canonical `anchor`, the assembler recovers historical `deviationAnchor` rows and surfaces malformed ones in ambiguityNotes. D4 — `pd candidate internalize` gains the authority gate (dedup-first ordering, raw-kind validation, admission-document fail-closed, seed suppression, rule seeding window preserved) and both automatic seed entries (`diagnose`, PainSignalBridge) refuse invalid RAW kinds with zero seeding; `validateRecommendationKind` is exported from the runtime barrel with admission records.
  
  Owner recovery and bridge lifecycle: preserve persisted Owner parks during failed automatic retries, and give each production bridge acquisition an explicit release scope. Workspace retirement drains active borrowers and pending constructors before closing SQLite resources.

## 8.1.1

### Patch Changes

- bfe31e9: Dependency bump: undici 7.x -> ^8.13.0 (runtime dependency of @principles/core and the bundled installer; installer lockfile re-synced to keep  reproducible).

## 8.1.0

### Minor Changes

- d2799f4: PRI-1274 (B1): host identity prebind and structured-receipt fallback for `pd_submit_pain`
  
  - New unified `HostSubmissionContext` (Core): normalizes host-injected MCP `tools/call` `_meta` (Codex native `threadId`/`sessionId` + optional `x-codex-turn-metadata.turn_id`; namespaced `pd.host-context.v1` for other hosts) with sentinel/shape validation and a fail-closed conflict rule against model-supplied `hostSession` claims. Review round 2: a present-but-invalid `threadId` (sentinel/oversized) is its own `invalid` verdict — never a silent fallback to `sessionId` — and a claim with ANY foreign identifier conflicts even when a second identifier agrees.
  - `pd_submit_pain` main path: a trusted `_meta` context pre-binds the submission session at the ORIGINAL Pain/Task write. Session binding no longer requires the target turn text (`codex_target_evidence_unavailable` coupling removed); a missing `submissionTurnId` never negates the session. Target-evidence reads use the assembly's own validated host kind (never a fixed `codex`) and an unreadable optional store degrades to no enrichment instead of aborting the submission.
  - New quiet flag `host_identity_minimal_metadata` (default off): the one-time Workspace-level minimal identity-metadata authorization, separate from `codex_conversation_ingestion` and `automatic_pain_submission`. Flag off keeps submissions legally unbound with `blocked_by_consent` and persists ZERO identity metadata from the fallback (no `receiptRef`/`toolCallId`).
  - Codex PostToolUse fallback (B1): the gate now parses the REAL namespaced Codex tool name (`mcp__pd_recall__pd_submit_pain`; server `pd-recall` and its identifier-sanitized spelling — verified against the installed codex-cli 0.171.0 binary and the Gate 2 runtime capture) — bare names and same-named tools on other MCP servers never enter. The envelope decode rejects multi-block content as ambiguous, normalizes workspace spellings before validation, and applies the unified format/sentinel check to event identity fields. Recovery restores the SAME original task via the existing expected-value CAS — now with full status/lease preconditions closing the read→write race against a concurrent worker (P1-4), plus original-task hostKind/workspace verification (P1-2). The receipt's `sessionAssociation` is the security boundary: ONLY `codex_host_metadata_missing` is recoverable; `host_context_conflict`, `host_context_invalid:*`, `blocked_by_consent` and `codex_target_turn_invalid` refusals can never be overturned by the fallback. `submit_unconfirmed` requires an exact-ID read-back; same-call replay is idempotent; different `toolCallId` is ambiguous; terminal/leased/foreign/conflicting tasks are never mutated; no transcript reads, no free-text recovery. No automatic retry of receipt recovery exists (P1-5 option B): the hook's stderr states per-outcome truth instead of a false next-cycle promise.
  - Target turns now participate in diagnosis admission (P1-3): `submissionTurnId` and `targetTurnId` are distinct fields end-to-end. A session-bound submission that names a target turn whose text is not yet collectable is created `waiting_for_target_evidence` (same versioned `recovery` block, no new TaskStatus) unless it carries an explicit Owner statement; the candidate picker excludes waiting tasks inside the store query (SQL WHERE before ORDER BY/LIMIT, memory-store parity); a bounded worker-cycle reconcile flips them once the exact (host, session, turn) text exists; the context assembler reads EXACTLY the named turn — the session's other turns never substitute it — and never infers a target when none was named.
  - `painIngress.verifiedHostSession` now validates `submissionTurnId` and `targetTurnId` independently (historical both-or-neither rows parse unchanged).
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

### Patch Changes

- 00ec958: fix: INTENT 标题带分隔符后缀（`—–:：` 引导的非空注释）按 canonical 解析，消除 Owner 本地化标题（如 `## 1. Why — 为什么存在`）导致的 Intent 链整链静默 not_configured 降级；词组延伸（`## 1. Why not`）仍拒绝。PRI-1284。

## 8.0.1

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
- 2e91fdf: Workspace 所有权记录升级为逐 Workspace 独立表达：`InstallManifest.backgroundExecutions` 为以 canonical workspaceDir 为 key 的 `BackgroundExecutionRecord` 映射（替换单数 `backgroundExecution`），含 per-state 语义校验（handover_preparing/rollback_pending 必须 operationId+正确的 previous/target、generation ≥ 1；legacy_owned/service_host_owned 禁止携带交接字段）；旧单记录仅在 `workspaces.length === 1` 时迁移，多 Workspace 歧义 fail-closed；新增 `setInstallManifestBackgroundExecution` 单键写入器。Pain Ingress 收紧 `automatic_hook` 信任边界：已绑定宿主报告的来源必须落在宿主来源词汇表（codex: `codex:*`；workbuddy: `workbuddy:*`；openclaw: `after_tool_call`），不可信来源降级 `observation_only`（`untrusted_automatic_source`），不再产生 LLM/Task。

## 8.0.0

### Major Changes

- 5f2378d: Principle Context Batch 1（PRI-1269，Owner 2026-11-17 授权）：CURRENT_FOCUS 由 Agent 工作记忆文件转型为 Owner 手动维护的 Principle Context 来源文件（只读）。退役 prompt 路径的自动恢复/自动压缩/历史版本注入/工作记忆注入与 compaction 工作记忆写入；`/pd-focus compress` 退役，`status` 改为文件事实（存在性/大小/行数/更新时间），`rollback` 改为原始字节恢复（先备份当前原始字节，不改写换行/BOM、不追加版本或状态文本）；`/pd-init` 改为访谈并输出三节草案（不写文件）；普通 OpenClaw Prompt 启动不再创建 CURRENT_FOCUS.md（模板移除）；`projectFocus` 旧配置保留加载兼容但不再产生任何读取或注入行为（标记 deprecated）。
  
  **Breaking（@principles/core）**：`@principles/core` 根导出与 `@principles/core/prompt-builder` 子路径移除已退役的工作记忆/压缩符号（`compressFocusContent`、`parseWorkingMemorySection`、`workingMemoryToInjection`、`mergeWorkingMemory`、`extractSummary`、`extractMilestones`、`validateCurrentFocus`、`cleanupStaleInfoPure`、`DEFAULT_FOCUS_COMPRESSION_OPTIONS`、`extractDescription`、`extractProblems`、`extractNextActions`、`deduplicateArtifacts` 及类型 `FileArtifact` / `WorkingMemorySnapshot` / `FocusCompressionOptions` / `FocusCompressionResult`）；仅保留 `extractVersion` / `extractDate` 两个展示辅助函数。这些符号随其唯一生产消费者（openclaw-plugin focus 链路）一并退役，无内部调用者残留。
- 9b63a24: Merge-window export-surface removals announcement (PRI-1269 → PRI-1270): the
  Principle Context Batch 1+2 retirement (#2698, PRI-1269) removed the focus
  compression / working-memory / prompt-builder helper exports from
  @principles/core. This PR's export-surface gate coverage records now point at
  this changeset (the gate requires removal coverage by a changeset the PR
  itself adds; the original announcement changeset predates this PR's base).
  
  Removed exports (entries `.` and `./prompt-builder`):
  DEFAULT_FOCUS_COMPRESSION_OPTIONS, FileArtifact, FocusCompressionOptions,
  FocusCompressionResult, WorkingMemorySnapshot, compressFocusContent,
  extractMilestones, extractSummary, mergeWorkingMemory,
  parseWorkingMemorySection, validateCurrentFocus, workingMemoryToInjection,
  cleanupStaleInfoPure, deduplicateArtifacts, extractDescription,
  extractNextActions, extractProblems.

### Minor Changes

- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。

### Patch Changes

- bf0aa6c: Read-only bash classifier no longer lets git optional-value options (`--pretty`, `--format`, `--porcelain`, `--untracked-files`, `--ignore-submodules`) swallow the next token, so `git log --pretty --ext-diff` is no longer classified as safe.
- 09cba00: workspace 归属判定纳入宿主正式声明与 payload 绑定（PRI-1247 复验重开）：默认目录之外，`~/.openclaw/principles-disciple.json` 声明的非默认工作区、Codex PLUGIN_DATA 与 WorkBuddy marketplace 的 mcp-binding.json 绑定同样构成归属；launcher/pd-setup/安装器健康检查/`pd health`/Codex 工作区解析复用同一判定（按最终目录身份比较 junction/大小写），错绑在工具可用前被拒，修复 Codex 安装时不再选中他宿主声明的工作区（launcher 三副本随发）。同批：`pd candidate internalize` 写入口复用准入写门并在领取（wakeOnce）拦截未准入旧任务（PRI-1267）；入队写失败返回单一结构化 JSON 回执（PRI-1268）；链路追踪区分候选被拒/待审/已准入/真实存储失败，拒绝场景不再建议注定被拒的 internalize 命令（PRI-1263）。
  
  评审轮整改（2026-11-18）：跨宿主显式安装重定向到 Codex 自有默认工作区时先创建该目录（原先仅 `--host all` 非显式路径创建，重定向写出指向缺失目录的绑定后被自身健康检查判失败）；internalize 准入门自身写失败同样返回结构化 write_failed；`--dry-run` 预览以同一评估语义计算结论但不落盘（预览零写入，cli-4）；复用待审（admitted+awaiting_owner）在链路追踪中优先呈现为待 Owner 审查而非误报账目写失败。
  
  评审二轮整改（2026-11-18）：工作区声明改从宿主实际配置根读取——共享收集器、安装器 fallback 与 pd-setup 归属检查统一改用 `openclawHome`（即 launcher 依 `OPENCLAW_STATE_DIR`/`OPENCLAW_HOME` 解析的同一根），默认根声明在实际根被覆盖时不再被误用，消除"安装器放行、launcher 拒绝"的两侧分歧；Codex 工作区物化限定在本次安装目标或刷新目标含 Codex 的运行，物化失败归入 Codex 自身的安装/刷新结果而不再越过宿主错误隔离中止整体安装（仅安装 OpenClaw 且 Codex 目录不可写的形态已回归覆盖）。
- 85ec815: 宿主反馈证据链四项修复：`pd_submit_pain` 接受宿主会话声明并按本工作区授权轨迹校验（PRI-1260，verified 才写 sessionIdHint 与回执关联，未验明保留 unbound 合同并回报具体原因）；Codex live/catch-up 采集复用正式 v3 授权判定，缺失/撤回/失败记录在读转录前拒绝（PRI-1262）；超限完整 JSONL 记录由 pipeline 扫描跳过并留可追踪处置，检查点前进、与未完成尾部区分（PRI-1261，Codex+WorkBuddy 生产边界）；授权轨迹读取器接入 pd diagnose/pain retry 与 Codex/WorkBuddy worker/auto-run（PRI-1265，会话两种拼写匹配、过期档不可见）。
  
  评审轮整改（2026-11-18）：live 采集路径同样先过正式授权判定（撤回/缺失不再落 prompt）；超限跳过路径对 `compacted` 控制记录有界提取并应用 compaction（无法安全解析则不越过该记录）；轨迹读取只服务 `retention_class IN (operational, promoted)`、返回最新 N 条、精确 rollout_identity 优先（子代理原文不再混入父会话）、可选 host 隔离；会话校验排除 sentinel 值；过期行重放不再复活正文。
- 8afad8f: 宿主运行与诊断记录三项：父诊断运行记录实际执行 runtime 而非硬编码 openclaw（PRI-1266，历史行读取不变）；worker liveness 记录 lastCycleDriver，`pd codex worker --status` 区分 companion/manual 停滞原因并给出下一步，Companion 停滞转 Owner 通知+托盘，采集降级不阻塞领取钉为回归（PRI-1264）；`pd mcp probe` 对不可验证的同名注册不再拒绝握手（与 PR#2697 安装器姿态对齐，proven foreign 仍拒，PRI-1249 验收补口）。
  
  评审轮整改（2026-11-18）：不可验证注册降级为独立 warning、不再以 first-error 遮蔽后续层（版本不匹配等仍拒绝 probe 放行）；配置性暂停（host.codex 关闭）写入新鲜 paused 心跳，Companion 与 `pd codex worker --status` 不再将有意暂停误报为停滞；托盘新增"worker 周期停滞"持久分区（不复用重启耗尽文案，与 registry 降级去重）。
- 0d9a7e1: 修复预激活回放的安全边界：`compileHardenedRuleEvaluator` 的 evaluate 调用脚本改为在 vm realm 内 `JSON.stringify` 结果（与 evaluate 调用同一硬超时），只让字符串原始值跨越回 host，host 端 `JSON.parse` 后再走 `validateRuleHostResult`。候选规则返回带循环 getter 或 `toJSON` 的对象时不再能挂起回放进程，而是在 `REPLAY_EVALUATE_HARD_TIMEOUT_MS` 内被中断并归类为 `timeout`。

## 7.10.1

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

## 7.10.0

### Minor Changes

- 63e76a8: PD-SPEC-001 Prompt V2：六个学习链 Agent 的提示词增量优化（Schema/Runner/Feature Flag/输出契约零改动）。RootCause 因果链改为证据有界（不强制五层、禁止用无关证据补层、反事实检查与置信度校准）；Distiller 增加双向验证、scope 校准与空洞原则反例，公理引用默认空数组；Router 修复 raw 输出契约冲突——raw 响应在任何后处理前就要过完整 V2 Schema，提示词改为明确要求逐字复制 diagnosisId/rootCause/evidence/confidence（Runner 保留权威覆盖权），示例改为单一 principle 推荐（不再示范五种 kind 与手写 abstractedPrinciple）；Dreamer 候选上限改为全局 1-5 并要求实质差异；Philosopher 增加候选批判与冲突处理；Scribe executionConditions 示例默认 requiredFacts 空数组（契约版本 v10→v11）。
- 7d83c6a: 修复两处 CLI 语义缺陷（PRI-1221 / PRI-1222）：
  
  - `runtime internalization run-once` 省略 `--runner` 时不再只派发 dreamer，而是按 formation 顺序（dreamer→philosopher→scribe→…）逐 kind 只读探测，自动发现并执行下一个就绪的 peer 任务。手动驱动 formation 链不再在 dreamer 完成后卡死（philosopher/scribe 就绪任务此前被单 kind 过滤屏蔽）。探测仅覆盖本 CLI 可派发的 peer kind，不会选中 run-once 无法执行的 diagnostician 阶段任务（diag_rootcause/distiller/router）而空转遮蔽就绪任务。显式 `--runner` 行为完全不变；自动消费者始终显式传 `--runner`，不受影响。仅当显式 `--runner` 过滤掉其它 kind 的候选（`filtered_out`）时，输出携带明示的 nextAction。
  - `diagnose run` 的 `--json` 输出新增顶层 `diagnosisSucceeded` 布尔字段（成功、失败与执行异常三类诊断终态均携带），与候选 intake 状态解耦。诊断成功但候选被 admission gate 拒绝是合法终态（仍 exit 1），现在可与真正的诊断链失败区分。退出码保持不变（向后兼容），三态退出码语义写入命令帮助与代码注释。
  
  评审收敛（CodeRabbit 两轮）：
  
  - `diagnosisSucceeded` 改为"观察态"语义：诊断链成功后的后处理异常（候选读取/intake/种子）不再把它覆写为 false，异常终态如实上报（`status` 仍为 `failed`、仍 exit 1）。
  - run-once 自动发现升级为候选级排除：`InternalizationOrchestrator.wakeOnce` 新增可选 `options.skipCandidate` 谓词（additive），探测与派发两次 wake 传入同一过滤器——本 CLI 不可执行的 Code Rule（非 prompt 通道）Artificer 候选不再遮蔽同 kind 后面的可执行任务；全部候选被排除时 `no_ready_tasks.reason` 新增 `all_skipped_by_caller`（stderr 同步可观察）。未传过滤器的调用方（显式 `--runner`、自动消费者）行为逐字节不变。
  - intake 失败提示/退出码说明区分"admission gate 拒绝（合法终态）"与"intakeService 存储故障"；`exit 1 + diagnosisSucceeded:true` 的说明覆盖两种形态（intake 失败见 `intake.candidates[].error`；后处理异常见 `message` + `errorCategory`）。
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

### Patch Changes

- 45a7fd7: Use the shared provider credential lookup for runtime readiness, including keys stored in the PD credentials file. Persist accepted asynchronous pain reports before starting diagnosis so workers can resume them when the provider becomes available.

## 7.9.0

### Minor Changes

- 94591ce: Intent 有效章节可信边界：模板/空章节不再作为战略证据，`confirm_drift` 只能解决普通战略取舍
  
  - `intent-doc` / `intent-snapshot` 新增确定性章节分类（`authored` / `placeholder` / `missing`），历史快照按同一规则重新识别；`filterIntentSnapshotSections` 不再在“声明全部无效”时回退完整快照。
  - Stage A 只保留 authored 章节支撑的 `intentTension`；无快照（flag 关闭或模板-only）时清除模型自报的 `intentSnapshot` 与 `intentTension`，模板-only 归类为 `not_configured` 且不持久化快照。
  - `intent_engineering` 关闭时不再注入历史快照，已持久化记录保留，重新开启后同一任务复用原快照；Dreamer / Philosopher / Scribe 三个 Runner 各自剥离战略字段（`runtime-internalization run-once` 同步传入 effective config）。
  - 审批门禁按冲突类型判定：`why` / `desired_outcome` / `current_strategic_focus` 可由有效 `confirm_drift` 覆盖；`non_negotiables` / `stop_escalation` / Core Principle 冲突一律阻断。决策章节优先读取 `related_intent_fields_snapshot`。
  - 持久化 V2 必须先自证一致才进入状态判定：以 `maxConflictStatus(conflicts)` 为唯一聚合口径，`conflictStatus` 与其冲突清单不一致（含 `confirmed` 但无冲突元素、`potential` 但清单为空、`none` 却列出冲突）一律阻断为 `conflict_status_mismatch`；冲突目标必须可定位（`owner_intent` → 五个 INTENT 章节之一，`core_principle` → 已注册原则 id），否则阻断为 `unlocatable_conflict`。这两类都不能用 `confirm_drift` 修复。
  - Prompt Hook 只注入 Owner 撰写章节；`strategicPerspective` 明确为 advisory；Evaluator 继续只消费 IntentContract V1。
- 2225759: Codex 桌面普通聊天：自适应原则注入新增「后台选择」时机（PRI-1196）。
  
  - `adaptiveActivation.timing`: `sync | background`（缺省即 `sync`，已有工作区行为不变）。`background` 下首请求只发 Native，决策在独立后台进程进行；仅当同一轮的合格只读工具返回后、结果已就绪且仍能赶上时，才在下一次模型请求追加一条原则。
  - 后台选择复用既有候选读取、跳过判定、决策协议、授权复验、容量计量与运行事件；不新建调度平台，最多一次评分请求，无可追加候选/无可信轮次/命中既有跳过条件时零评分。
  - 同轮、及时、只送一次：结果绑定工作区 + Session + `turn_id` + 激活身份；`renameSync` 原子领取保证重放/并发最多送达一次；首个动作是变更、并行工具含变更或顺序不可证、结果迟到、跨轮/跨会话、授权或版本变化、预算不足、关闭与 Stop 一律回到 Native。
  - 追加保持 Native 原项与顺序；`replaceableActivationIds` 非空时拒绝后台模式（追加专用）。
  - 设置页「自适应原则注入」新增「同步选择 / 后台选择」时机选择，与原开关、服务配置、上一次结果区共用；`selected:background_ready`（后台选中）与 `selected:background_appended`（最终追加）分开记录，运行记录不含原始正文、凭据或完整模型响应。

## 7.8.0

### Minor Changes

- e1beb86: SIA v1.2（PRI-1214）：Stage A 捕获并持久化不可变 IntentSnapshot（服务端 hash、重试复用首快照），新增 IntentContract V2 与 relevance 唯一权威，审批写入新增服务端战略冲突门禁并只以可空 `intent_decisions.contract_digest` 绑定解决记录；pd-cli 的 internalization 运行入口传递同一 intent 上下文，不改变既有命令契约。

### Patch Changes

- 32ebfa6: 控制台 LLM 配置改为「选供应商 → 选模型 → 贴密钥」：供应商地址与模型列表来自内置 pi-ai 目录（只读投影），自建端点收进高级设置；密钥写入 `~/.pd/credentials.yaml`（0600 / Windows icacls 尽力而为），环境变量优先，密钥不回显、不进日志与 URL；新增可选的连接测试（先试模型列表，再试极小 chat）并区分网络不可达、认证失败与上游错误。ADR-0016 §2.2/§5 与 ADR-0022 相应适用范围经 Owner 2026-11-14 授权修订（PRI-1213）。

## 7.7.0

### Minor Changes

- fac2efd: Console → Settings 新增「自适应原则注入」工作区入口（Codex 桌面普通聊天，首版只追加）。
  
  - `runtime_v2_prompt_activations_injected` 事件新增可选 `adaptive` 事实：`resultCode`、`scored`，以及只在最终装配真的包含该 id 时才出现的 `appendedActivationId`（以最终装配为准，不以“模型选中”为准）。
  - host-runtime 诊断行新增 `targetActivationId`，并新增只读的 `readAdaptiveInjectionRecords`（严格 unknown 解析、按工作区过滤、最新在前）。
  - Codex pd-hook 在不改变 Native 路径的前提下记录该事实；`needs_setup` 记为 0 次评分请求。
  - 设置页新增工作区入口：当前工作区、开关、最需要处理的一件事（零原则 / 读取告警阻断 / 既有替换配置 / 已开启待机会）、固定服务组合、发送数据说明、「已保存」与「已观察到宿主调用」分离、上一次结果与静态前后示例。保存配置零评分请求。
  - 追加模式边界：`replaceableActivationIds` 非空时拒绝开启与改写服务配置（仍可关闭），通用开关写入同样受该边界约束。

### Patch Changes

- f671c65: 让「哪些 pd 命令真的在被使用」第一次可以被回答，并堵住技能文档与真实命令树的漂移。
  
  - 记录：`pd` 进程入口新增一次调用记录（`cli_invocation`），写入 `<workspace>/.pd/telemetry/critical-events.jsonl` —— 该 sink 不轮转；`.pd/logs/events_*.jsonl` 7 天即删，无法承载趋势。记录失败被完全吞掉，绝不改变命令退出码；退出码无法确定时写 `UNKNOWN` 而不是 `0`。
  - 只读不破约：记录器只追加到 `pd runtime init` 已引导的 sink，绝不创建目录或文件 —— **未初始化**的工作区里，`pd pain recall` 这类只读命令仍让工作区逐字节不变。sink 已存在时会追加一行 `cli_invocation`（这是记录功能本身；命令 stdout 与退出码不受影响）。pain-recall golden 契约比较的是其 fixture 内既有文件的哈希与该 fixture 不新增文件/目录，而 fixture **不含 sink**，所以该契约不覆盖「已有 sink」的情形；另在 `cli-invocation-recording.production.test.ts` 增加了该情形的独立 characterization 测试，未放宽 golden 断言。
  - 来源：`PD_INVOCATION_SOURCE` 只在真实 spawn 点设置（console / companion / installer / plugin-script），缺省为 `human`。技能侧目前没有包装器会 spawn `pd`，因此没有 `agent-skill` 采集点 —— 不为打点改造调用协议。
  - 读取：新增只读命令 `pd runtime usage report --days N`，按命令 × 来源输出计数与退出码分布，并把无法解析的行、窗口外记录、缺失字段分别计入 coverage 与 `UNKNOWN` 桶（不静默丢弃、不当成 0）。
  - 漂移：用 `buildPdProgram()` 解析真实命令树，递归扫描全部语言模板 / pd-skills 单一源 / codex / workbuddy 技能树中的 `pd ...` 引用。首次全量扫描（24 个文档、114 处引用）发现 6 个投递文件与 core 三处 `nextAction` 引导了一个从未注册的命令 `pd principle list`。修法为改文档与引导（改为从工作区账本 `.state/principle_training_state.json` 的 `_tree.principles` 读取），不新增对外命令面。
  - CI：技能投递文件变更此前只触发 installer scope，契约测试不会运行；现在同时激活 `cli` scope，模板改动即触发该守卫。
- 7163c3b: 修复诊断 Stage A 结构化输出在 `intentTension` 形状错误时既不可修复、也不可观测的问题（D-01，PD-NATIVE-STRICT-PRINCIPLE-CLOSURE-001）。
  
  - **根因**：`intentTension` 是可选对象，schema 要求 6 个子字段且 `additionalProperties:false`，但两个 schema prompt 渲染器都只打印 `intentTension: object (optional)`，从未把子字段形状告诉模型。模型自造 `{ description }` 时，校验必然失败。
  - **修复回喂不可达**：一次运行的三条输出路径（tool-call / json_mode / free-form）共享 `RUN_REQUEST_BUDGET = 3`，三条路径耗尽时修复循环拿到 `requestsLeft === 0`，字段级修复提示（含 `/path` + 期望值 + 实际值预览）永远发不出去。现在为修复循环单独预留 1 次请求（独立计数器，不放大共享预算），输出路径阶梯与 S6 上限不变，最坏 4 次而非 6 次。
  - **讲清形状**：`schema-prompt-adapter` / `deriveSchemaSummary` 对 object 属性展开 required 子字段（enum/union/array/type 与 minLength/min/max/maxItems），深度限制 1 层防自引用。schema 未放宽。
  - **rc-9 可观测**：`output_failure_details` 现在区分 `repair_skipped` 与 `repair_exhausted`，并持久化 `repairSkipReason` / `repairAttemptsConfigured` / `repairAttemptsSkippedByRequestBudget` / `repairStoppedBeforeSend`（此前只在 telemetry 里）。
  - **Pain 不被静默丢弃**：诊断任务耗尽重试后，`diagnosticJson.terminal_failure` 写入 `painInternalized:false`、`retryable:true`、`sourcePainId` 与可执行的 `nextAction`（`pd pain retry --pain-id … --confirm` 或 `pd runtime recovery failed-tasks --confirm`），不再只有一条 `max_attempts_exceeded`。
  - **回归**：用线上真实失败输出（`intentTension: { description }`）走真实 adapter → HTTP wire → 校验 → 修复边界；断言第 4 次请求就是修复请求，且请求体带 `- /intentTension/source: Expected required property` 与 `Unexpected property`。
- b0c5aad: Improve pipeline lease ownership, retry safety, and runtime observability.
- 3e31f77: 内部化完整性修复命令的 state.db 写路径收口到既有 `SqliteConnection`：5 处裸 better-sqlite3 写句柄改为与任务/运行/租约/工件等写者相同的打开方式（WAL、busy_timeout、foreign_keys、schema 初始化），解析路径由 `workspaceDirFromStateDbPath` 反解，结果不变。
  
  - 可感知行为变化：锁竞争下该命令的失败耗时从约 5.7s 变为约 11.2s（`getDb()` 先跑 schema 初始化，多消耗一个 busy_timeout）；失败即止、零部分写入、释放后重跑成功这三条不变。
  - 新增 canonical 建库基线测试：confirm 前后 `sqlite_master` 哈希一致、dry-run 行数不变、二次执行幂等。
  - 9 处只读连接保留原样并逐处记录理由；无 schema 变更、无数据迁移、无新公共 API。回退该提交即恢复旧行为。

## 7.6.3

### Patch Changes

- 523871d: Stage-2 纠正分类补必要行为事实（PD-BEHAVIOR-FIDELITY-001 Gate 3，PRI-1212）。
  
  - **上下文**：`buildLlmPrompt` 新增可选 `Stage2ConversationContext`（本会话前置 assistant 回合数、最近回合有界摘要、anchor 指向），由 OpenClaw 宿主从既有 Trajectory 读取；读不到时明确标注"不可用"，绝不当成"没有"。日志区分 `no_trajectory_writer`、`no_assistant_turn_context_reader` 与读取异常，线上可分辨"宿主没有轨迹"和"正常首条消息"。未新增语义分类服务，未使用关键词黑名单。
  - **有界读取**：OpenClaw 侧新增 `TrajectoryDatabase.getAssistantTurnContext`（count + 最近 N 条 sanitized 摘要 + 可选 anchor，走既有 `session_id` 索引），不再在 `before_prompt_build` 同步栈上为每条候选消息读取整个会话（含 `raw_text`）的 assistant 回合。
  - **判定纪律**：correction 必须能指认具体前置 AI 行为；本会话无前置行为时，只有消息本身明确回指此前 AI 行为（跨会话延续）才可判 correction；执行指令/授权/压制确认本身不是纠正；用户撤回自己的要求不是纠正；confidence 必须反映证据强度。
  - **置信度门**：宿主确认本会话无前置 assistant 行为时，correction 需 ≥ 0.9，否则保持 `pending_low_confidence`；未知（null）路径维持原契约，避免影响 Codex/WorkBuddy 等无会话快照的调用方。
  - **pending 不丢弃**：LLM 已表态（低置信度、结果不可用、分类器抛错）的零关键词 discovery 候选现在也进入既有 `signal_confirmations` 批量确认队列——它们已经消费过 discovery 配额，丢弃等于把"保持 pending"变成"删除真纠正"。没有 LLM 的降级路径仍维持原过滤，且所有未入队分支写 `SIGNAL_CONFIRMATION_NOT_QUEUED` 与具体原因，不再出现"日志说已入队、实际被丢弃"。
  - **已知残余（未在本轮关闭）**：批量确认路径不携带入队时的 `priorAssistantTurnCount`，仍使用 0.7 门槛。因此会话首条消息若命中歧义词入队，下一周期仍可能以 0.85 被批量准入。关闭它需要把会话事实持久化进 `signal_confirmations`（schema 变更），不在本次 patch 范围内。
  - **实测**（zai/glm-5.3-flash，R3 原样本 ×5）：修复前 2/5 语义误判为 correction、1/5 真正被准入；修复后 0/5 误判、0 准入。七类反例矩阵见实验报告。
- 8fea906: 原则语义保真收口（PD-BEHAVIOR-FIDELITY-001 Gate 2，情况 A：严格原则能改变行为 → 优先修语义保真）。
  
  - **Scribe statement 保真边界（prompt v9 → v10）**：新增 STATEMENT FIDELITY 段落——statement 是唯一注入 Agent prompt 的文本，因此其中任何"豁免/简化"条款必须有 Owner 原文依据；上游风险建议（如"取证有成本，低风险可逆的小变更可简化流程"）不是授权，不得写成行为豁免；Owner 明确要求的动作（如"等我确认后再动手"）不得丢弃或软化；已披露的 `ownerRequirementGaps` 不得在 statement 里重新变成可执行许可；只读操作的简化不得被表述成写操作豁免。
  - **Rollout Reviewer 关键语义弱化审核（principle_semantic prompt v2 → v3）**：新增保真检查清单，并要求模型逐条处置 `ownerRequirementGaps`——若缺口对应 statement 里已授予的豁免，必须 `needs_revision` 并给出具体 requiredChange；若只是"未采纳的上游建议/管道限制"这类披露，不阻断批准，但 summary 必须说明已核对且为何不削弱 Owner 要求。另加硬规则："可绕过门禁"是 requiredChange 而非 safetyCheck；decision / summary / requiredChanges 必须自洽；`needs_revision` 必须携带具体 requiredChange。CONSTRAINTS 里 `requiredChanges` 的取值改为按 decision 区分，避免模型产出 `needs_revision` + `[]` 被 `output_invalid`（永久错误类别，不重试）直接判死候选。
  - **Validator 结构性矛盾检测（仅 principle_semantic，code_chain 契约不变）**：只拦两条自相矛盾——`approve_rollout` + 非空 `requiredChanges` → 拒绝；`needs_revision` + 空 `requiredChanges` → 拒绝。Validator **不读取** `ownerRequirementGaps`，缺口是否构成阻断仍由 Reviewer 的语义判断负责（不把语义问题伪装成确定性校验）。
  - **回归**：以 E2E Round 3 真实工件（candidate `408fe3a1` 宽松谱系 / `ae5d9b57` 严格谱系，逐字取自 R3 state.db）建立回归：runner 级用例证明"带 gaps 的 Scribe 工件 + Reviewer approve"不会被结构性误杀，而 `needs_revision` + `[]`、`approve` + 非空 requiredChanges 会被 validator 拒绝且不进入审批/激活；严格谱系保持可批准（不搞"所有原则必须确认"）。定向测试 principles-core + pd-cli 全绿。

## 7.6.2

### Patch Changes

- fb2bcb1: RuleHost 决策内核收敛（PRI-1208）：共享门新增结构化 `evaluationFaults` 与 `evaluationStatus`，OpenClaw 适配层据此写入 `rulehost_unhealthy` / `rulehost_skipped` / `evaluation_failed`（此前这些事件在生产中没有产出）；删除无生产接线的 legacy RuleHost 路径与 `getRuleHost`。
- 93eaa26: 存储访问收口第一批（PRI-1207）：trajectory.db 读失败可判定，console 不再把“读不到”渲染成 0
  
  - core：`TrajectoryDbUnavailableError` 增加 `code`（file_missing / schema_missing / locked / corrupt / io_error），只读打开与查询失败统一分类，不再让调用方靠 message 猜原因；4 个只读 state.db read model 改走既有 `SqliteConnection`。
  - pd-console（随 create-principles-disciple 发布）：4 处 trajectory.db 直连改为既有 `openTrajectoryDbReadonly`；缺库/读失败产 degraded 信号，证据数与 gate 拦截数保持“未知”，不再悄悄显示 0。
  - **对外可观察契约变化（pd-console API）**：规则候选绑定的 `pain.source` 在 trajectory 库缺失或损坏时由 `"unknown"` 变为 `"unreadable"`。`"unknown"` 现在只表示“库可读、但该 pain 没有记录”；消费方若用 `source === 'unknown'` 判断“未记录”，必须区分这两种情况。这是本批次有意为之的语义修正（读不到 ≠ 未记录）。
  - host-runtime / pd-cli：剩余 `.pd/state.db`、`.state/trajectory.db` 路径字面量改走 `resolveStateDbPath` / `resolveTrajectoryDbPath`，解析结果逐字不变。

## 7.6.1

### Patch Changes

- 758dd2f: Experiment isolation hardening for the real OpenClaw host E2E:
  
  - the MCP launcher refuses an experiment (`PD_EXPERIMENT_ROOT`) whose `PD_MCP_LOG_DIR` is missing or outside the root, and refuses a binding whose workspace is outside the root;
  - the experiment launcher pins `PD_MCP_LOG_DIR`, validates the OpenClaw profile's per-agent workspaces, and materializes a canonical `.pd/install.json` runtime layout under the experiment root (removing the `pd_cli_entry_missing` root cause);
  - the launcher's path canonicalization now handles not-yet-created directories (8.3 vs long path forms) instead of misclassifying them as outside the root;
  - prompt activation identity now requires the formal ledger UUID: the `principleDraft.title` fallback is gone, activation/artifact UUID mismatches refuse injection, and legacy title activations keep working as an explicitly marked `legacy_title` identity without creating new title-keyed receipts;
  - prompt/implementation/defer candidates are reported as `candidate_kind_not_ledger_eligible` (a type boundary), not `candidate_kind_invalid`, and Owner correction phrases from the real-host regression are ambiguous candidate discovery terms.

## 7.6.0

### Minor Changes

- 6f1b469: 诊断上下文接入 promoted 治理证据窗口（只读）。
  
  - `SqliteContextAssembler` 在存在 `sourcePainId` 时，通过已注册的 `diagnosis-evidence-read`
    seam 读取 `trajectory.db` 中 `retention_class='promoted'` 且 `promotion_ref` 等于该
    pain id 的证据窗口，作为本次诊断的会话证据；读取失败、窗口为空、被截断、无可读文本
    都写入 `ambiguityNotes`，不会静默退化成“没有证据”。
  - 该 reader 只读、不建库、不写库、不新增 schema；窗口按 `source_order` 升序，无位置的
    实时行排在有位置的行之后，超出预算时保留最近的条目。
  - 同时兼容两种已落库的 tool facts 形态：实时 hook 的 `{params, result}` 与转录回放的
    `{command, stdout, stderr, exitCode}`，避免 Codex 主路径的 tool 命令与输出丢失。
- 3433a54: Console: remove token/password authentication (local OS session is the credential)
  
  - The Console refuses non-loopback `--host` unconditionally; `/api/*` validates
    `Host` / `Origin` / `Sec-Fetch-Site` (requests with neither header still work
    for CLI and scripts), state-changing routes require a JSON `Content-Type`, and
    HTML responses carry `X-Frame-Options: DENY`.
  - Token authentication is gone: `--token`, `--no-auth`, `PD_CONSOLE_TOKEN`, the
    401 path, the login page, browser token storage, the Companion encrypted token
    and its IPC, and the installer auth-posture probe were removed. Legacy flags
    and the env var only print a one-line notice.
  - Governance readiness now depends on Owner identity registration instead of
    "token enabled". Owner decisions are recorded as `local_owner_session`
    (schema 003 rebuilds `activation_decisions`'s CHECK); `pd activation promote`
    uses the same criterion and refuses without an identity rather than silently
    degrading to break-glass.
  - `authenticationMode` keeps its two enum values on the `/api/health` wire
    contract but no longer participates in readiness.

### Patch Changes

- 5126555: PRI-1189: the pi-ai repair loop consumes the shared run-request budget only when a request is actually sent, reports `stoppedBeforeSend` when the remaining time skips a repair, and counts `attemptsUsed` from real sent attempts instead of `maxRepairAttempts`.
- 531d336: PRI-1192: `pd runtime recovery failed-tasks --confirm --json` now emits a versioned (`runtime_recovery_failed_tasks.v1`), fixed-key-order pre-reset snapshot (`recoveredTaskIds` plus per-task `previousStatus` / `previousAttemptCount` / `previousLastError` / `reason`) so the batch recovery is traceable without a durable ledger. A mid-sweep failure no longer discards the tasks already reset: they stay in the output, the run reports `ok:false`, exits non-zero and gives a per-task retry `nextAction`. `detectFailedTasks()` now exposes the persisted `lastError` category to feed the snapshot.

## 7.5.0

### Minor Changes

- 3e1c29d: Allow one budget-safe Adaptive Activation replacement when the workspace explicitly lists the outgoing Owner-approved activation in `adaptiveActivation.replaceableActivationIds`. The selector compares the incoming and outgoing directives for the current task; missing permission, protected directives, or stale authorization preserve the Native prompt.
  
  **BREAKING — `@principles/host-runtime` (major).** The exported `AdaptivePriorityProvider` keeps its arity but not its third parameter type: `excludedByBudget: boolean` became `AdaptiveGapOptions` (`excludedByBudget` plus `replacementByActivationId`). The `selectNativeGap` callback of `buildActivePrinciplePromptContext` changed the same way, and `AdaptiveGapOptions` is a new barrel export. A boolean-typed implementation now receives an object at runtime — it type-checks as broken, and a silently accepted boolean would disable the replacement plan. Every in-repo host adapter (Codex, WorkBuddy, OpenClaw) moves in this PR; any external host integration that implements or calls the provider must adopt the object form. Semver: breaking public signature change → major (`docs/architecture/VERSIONING_AND_COMPATIBILITY.md` §2.2).
  
  **BREAKING — `principles-disciple` (major).** The exported `resolveOpenClawNativeGap(...)` helper forwards `AdaptiveGapOptions` as its third host-runtime argument instead of the former boolean. Plugin hooks (`before_prompt_build`) and every frozen wire literal are unchanged.
  
  Level rationale for the remaining packages: `@principles/core` is minor because it only adds the backward-compatible optional config field `adaptiveActivation.replaceableActivationIds` (an additive config schema extension); `create-principles-disciple` is patch because it only bundles the plugin payload and follows the same version pass (C4 assembly edge).
- 2a49e33: PRI-1179：把 full 层文本策略接到生产路径，并保存 Codex reasoning 的可读摘要。
  
  `@principles/core` — `sanitizeString` 增加可选 `maxChars` 内容上限（默认 200 行为不变；截断后仍追加 `___TRUNCATED___`，与旧的 200→215 形状一致）。
  
  `@principles/host-runtime` — `ingestGovernanceObservations` 接受 `maxVisibleTextChars`，insert / user-turn 冲突比较 / fill 三条 `visible_text` 路径共用同一上限（避免 full 层行在 replay 被误判为 lineage conflict）；`runConversationIngestion` 接受 `textPolicy` 并透传。默认值不变，既有 bounded 路径与宿主观感不变。Codex 披露升版：`CODEX_INGESTION_DISCLOSURE_VERSION` 由 `g2a-2026-08-28` 改为 `g2b-2026-11-12`，中英文本写明「保存模型写出的思考摘要，加密正文既不读取也不保存」——按旧披露授予的同意因此回落到 bounded，直到重新同意。
  
  `@principles/codex-adapter` — 新增 `resolveCodexTextPolicy`：读真实 v3 同意台账，仅当 `granted` 且 `disclosureVersion >= CODEX_INGESTION_DISCLOSURE_VERSION` 时使用 full 层 20,000 上限；台账缺失/不可读/已撤销/旧披露一律 bounded（只会收窄）。decoder 开始投影 reasoning 的明文 `summary`（没有 summary 则不写，`encrypted_content` 永不读取），此前 reasoning 记录被整体丢弃。WorkBuddy 侧的 full 层接线未包含在本批（其披露版本常量归属 `pd-cli`）。
- 35fc780: 新增窄公开子路径 `./runtime/storage-paths`（存储路径收口第 1 批 / console）：
  
  - `resolveStateDbPath(workspaceDir)` — 返回 `<workspaceDir>/.pd/state.db`；
  - `resolveTrajectoryDbPath(workspaceDir)` — 返回 `<workspaceDir>/.state/trajectory.db`。
  
  两者实现在 `src/runtime/store/storage-paths.ts`，本子路径只是公开入口，不包含 `workspaceDirFromStateDbPath`（靠 `join(dbPath,'..','..')` 反推工作区根，属已知隐患，不对外承诺）。
  
  本批把 `packages/pd-console` 里 17 个文件、23 处手写的 `path.join(..., '.pd', 'state.db')` / `path.join(..., '.state', 'trajectory.db')` 换成上述 resolver，路径字符串逐字不变（见等价性探针），不改变任何读写语义。导出面门禁：新增 1 个子路径 + 2 个符号，均带准入记录，`+3 / -0`。

### Patch Changes

- 422f4e2: 核心库导出清理（B1 第 3 批 / A + R 类）：删除 51 个**不在公开面**、全仓零引用的导出条目——9 个别名条目（`X as Y`）与 42 个内部桶转发 specifier。声明与实现全部保留，运行时行为不变；公开导出面（27 个入口、2,351 个符号）不变，门禁 `+0 / -0`。
  
  删除的符号（按字母序，51 个）：
  
  `EvidenceCandidateInfo`、`EvidenceChainIntentTension`、`EvidenceDreamerTaskInfo`、`EvidenceLedgerPrinciple`、`EvidenceTaskMapEntry`、`OwnerNonEmptyStringSchema`、`OwnerTimestampSchema`、`SubmitOutputSchema`、`SubmitRulecodeSchema`、`AdversarialConversionResult`、`ArtifactWithCandidates`、`ArtificerCodeBearingAssessment`、`attributionFromLayer`、`CandidateIdentityReceipt`、`ChainStateParams`、`CommitRecord`、`CoreAxiomBlockOptions`、`DEFAULT_REPAIR_CONFIG`、`DispatcherConfig`、`FailureAttribution`、`isV2ContextCase`、`OwnerRevisionArtifactDraft`、`OwnerRevisionBuildResult`、`PainDeviationAnchor`、`PartialContextInjectionConfig`、`PrinciplesConfig`、`PROFILE_AUDIT_LEVELS`、`PROFILE_EVOLUTION_MODES`、`PROFILE_TEST_LEVELS`、`ProfileAuditLevel`、`ProfileConfig`、`ProfileEvolutionMode`、`ProfileTestLevel`、`PromotionCriteriaProjectionInput`、`PromptReplacementCommit`、`PromptReplacementDetection`、`PromptReplacementOutcome`、`PromptReplacementTarget`、`QuietFlagLifecycleDecision`、`QuietFlagLifecycleEntry`、`RedactedProfileSummary`、`RepairCallbacks`、`RepairConfig`、`RepairLLMCaller`、`RepairResult`、`resolveRequiresContextVersionFromArtifact`、`RuleHostWriterConfig`、`RuleReplacementDetection`、`RuleReplacementTarget`、`SchemaValidationError`、`VALID_PROJECT_FOCUS_MODES`
  
  本批**跳过** 2 个符号（不在本 changeset 的删除范围）：
  
  - `SqliteArtifactStore`：`src/runtime/store/artifact/index.ts` 的架构契约测试（`architecture-regression.test.ts:929`）显式断言该桶必须导出它，删除会使该测试变红；按"不为了通过而改守卫"处理，保留；
  - `SqliteCommitStore`：同上，`architecture-regression.test.ts:940` 断言 `store/commit/index.ts` 必须导出它。
- 759be56: 核心库导出清理（B1 第 2 批 / L 类）：删除 43 个**不在公开面**、全仓零引用的导出声明（41 个类型别名 + 2 个常量）。它们只有声明、没有任何使用点，删除后不改变任何运行时行为；公开导出面（27 个入口、2,351 个符号）不变，门禁 `+0 / -0`。
  
  删除的符号（按字母序，43 个）：
  
  `AdaptiveSelectionOutputV1`、`ArtificerRuleOutputTB`、`CandidateCreatedDataTB`、`CircuitBreakerOpenedDataTB`、`CorrectionKeywordStoreTB`、`CorrectionKeywordTB`、`DiagDistillerScope`、`DiagRootCauseEvidence`、`DiscriminatedEventLogEntryStatic`、`EvaluabilityTB`、`EvaluatorOutputV1TB`、`EvolutionLoopEventTB`、`EvolutionLoopEventTypeTB`、`EvolutionPainDetectedDataTB`、`EvolutionPrincipleStatusTB`、`EvolutionPrincipleSuggestedRuleTB`、`EvolutionPrincipleTB`、`EvolutionPrincipleValueMetricsSnapshotTB`、`FORMATION_EVIDENCE_ADDENDUM_VERSION`、`GovernanceHeadlineCode`、`GovernanceNextActionCode`、`GovernanceReasonCode`、`HumanReviewReasonCode`、`HygieneStatsStatic`、`ImplementationStatic`、`LegacyImportDataTB`、`MaterialGateItem`、`PersistenceActionStatic`、`PhilosopherOutputV1TB`、`PrincipleDependencyStatic`、`PrincipleDeprecatedDataTB`、`PrincipleDetectorSpecTB`、`PrincipleEvaluatorLevelTB`、`PrincipleLifecycleEventStatic`、`PrinciplePromotedDataTB`、`PrincipleRolledBackDataTB`、`PrincipleStatic`、`PrincipleTreeStoreStatic`、`PrincipleValueMetricsStatic`、`PROFILE_DEFAULT_CUSTOM_GUARDS`、`RolloutReviewerOutputV1TB`、`RuleStatic`、`ScribeOutputV1TB`
  
  另有两个注释随符号失效而更新（`pitask-metadata.ts`、`rule-reliability-validation.ts` 中对已删类型 `HumanReviewReasonCode` 的说明改为指向 `HUMAN_REVIEW_REASON`）。
  
  本批**跳过** 3 个符号（不在本 changeset 的删除范围）：
  
  - `CONVERSATION_ACCESS_CONFIG_KEY`：配置键字面量（`allowConversationAccess`），其它包以自有字面量使用，按"配置键命中即保留"处理；
  - `WORKSPACE_STATE_DB_RELATIVE_PATH` / `WORKSPACE_TRAJECTORY_DB_RELATIVE_PATH`：与进行中的 `ai/storage-path-single-source` 存储路径收敛线重复，删除会造成无谓冲突，留待该线合并后统一处理。
- f504a7c: 核心库导出清理（B1 第 1 批 / S 类）：删除 167 个**不在公开面**、全仓零引用的导出修饰符，声明与实现保持不变。公开导出面（27 个 `package.json#exports` 入口、2,351 个符号）不变，导出面门禁实测 `+0 / -0`。
  
  本批删 `export` 关键字（声明仍被本文件使用），保留全部声明与运行时行为；唯一例外是 `DELIVERY_OUTCOMES`：该常量在去掉导出后只剩类型位置的 `typeof` 引用，会触发 `no-unused-vars`，故把它的字面量并入既有的 `InterventionDeliveryOutcome` 类型别名后删除常量（取值集合不变）。符号清单（按字母序，167 个）：
  
  `ActivationCompatibilitySkipped`、`ActivationCompatibilitySkipReason`、`AdmissionDecisionValue`、`AppendAdmissionEvaluationResult`、`ApplyOwnerResolutionArgs`、`approvalSignalsInText`、`ARTIFACT_SUMMARY_SCHEMA_VERSION`、`ArtifactContentPrecondition`、`ArtifactShowResult`、`ArtificerEvidencePreflightParams`、`ArtificerExecutionMode`、`ArtificerIntentPreflightParams`、`ArtificerPromptBuildResult`、`ArtificerRunCorrelationInput`、`AssociationCheck`、`AssociationValidation`、`BuildDreamerSeedFromCandidateOptions`、`CandidateIdentityUnresolvedReason`、`CandidateListResult`、`CandidateShowResult`、`CausalChainEntrySchema`、`ChangeDesignGateDecisionInput`、`classifyHumanReviewAttention`、`CONTEXT_BUDGET_SOFT_RATIO`、`ContextBudget`、`CreateSyntheticRuleHostInputOptions`、`DELIVERY_OUTCOMES`、`DeriveSummaryFailureReason`、`DeriveSummaryResult`、`DesignGateStoreErrorCode`、`DiagDistillerRunnerOptions`、`DiagDistillerScopeSchema`、`DIAGNOSTICIAN_DISABLED_NEXT_ACTION`、`DiagRootCauseEvidenceSchema`、`DiagRootCauseRunnerOptions`、`DiagRouterRunnerOptions`、`DisabledDiagnosticianRunnerOptions`、`DistillerContextInput`、`DistillerPromptBuilderOptions`、`DistillerPromptBuildResult`、`DistillerPromptInput`、`DreamerCandidateSchema`、`DreamerProjection`、`DreamerPromptBuilderInput`、`DreamerPromptBuildResult`、`DreamerRunnerResultStatus`、`EdgeScope`、`EnforcementItemSchema`、`EvaluatorCompressionFidelity`、`EvaluatorConvergenceContext`、`EvaluatorExpectedRequirement`、`EvaluatorPainCoverage`、`ExtractedExecutionConditions`、`FamilyReopenInput`、`FORMATION_DIAGNOSIS_RECOMMENDATION_LIMIT`、`FORMATION_DIAGNOSIS_VIOLATED_LIMIT`、`FORMATION_DREAMER_CONTEXT_REF_LIMIT`、`FormationDiagnosisEvidence`、`FormationDiagnosisViolatedPrinciple`、`GovernanceHeadlineCodeSchema`、`GovernanceNextActionCodeSchema`、`GovernanceReasonCodeSchema`、`HostToolKindFact`、`InterventionEffectStatus`、`InterventionEpisodeStatus`、`InterventionOutcomeSource`、`LanguageDirectiveSubject`、`LeaseManagerOptions`、`LineageEchoTraceRule`、`LineageField`、`MarkOwnerResolutionAppliedCtx`、`MaterialGateItemSchema`、`MAX_ABSTRACTED_PRINCIPLE_CHARS`、`MAX_POST_PROCESSING_ATTEMPTS`、`MAX_SCHEMA_PROMPT_DEPTH`、`MIN_ANCHORED_BASIS_CHARS`、`MIN_CONTEXT_BUDGET_TOKENS`、`NextActionContext`、`NO_ACCEPT_HUMAN_REVIEW_REASONS`、`NormalizationResult`、`OutOfScopeFailedCase`、`OutputPathLabel`、`OutputPathStrategy`、`OwnerDecisionApplicationsSchema`、`OwnerDecisionCandidateSchema`、`OwnerDecisionDiagnosisSchema`、`OwnerDecisionPhilosopherSchema`、`OwnerDecisionScribeSchema`、`OwnerRetryOptions`、`PAIN_ANCHOR_TYPES`、`ParseAdmissionDocumentResult`、`parseCorrelation`、`parseDeviationAnchor`、`parseEvidence`、`parseScore`、`PhilosopherPrincipleCandidateSchema`、`PhilosopherPromptBuilderInput`、`PhilosopherPromptBuildResult`、`PI_AI_DEFAULT_PROFILE`、`PI_AI_DEFAULT_PROFILE_ID`、`PIPELINE_TOPOLOGY_MODES`、`PrincipleQualityChecklist`、`PrincipleQualityChecklistItem`、`PriorRequirement`、`PriorRequirementStatus`、`PriorRequirementStatusEntry`、`PriorRequirementStatusEntrySchema`、`ProductionGateDepsOptions`、`PROFILE_DEFAULT_ADAPTIVE_PAIN`、`PROFILE_DEFAULT_EDIT_VERIFICATION`、`PROFILE_DEFAULT_LIFECYCLE`、`PROFILE_DEFAULT_PAIN`、`PROFILE_DEFAULT_TESTS`、`ProfileValidationResult`、`ProfileValidationWarning`、`projectRepeatedGoldenHistoriesForEvaluator`、`PromptBuilderLimits`、`ReconstructedExposure`、`ReconstructedRouterContextEvidence`、`ReconstructRouterContextEvidenceInput`、`RenderDirectivesOptions`、`RepairReplayResolution`、`RepairReplayResolutionFailureReason`、`RepairReplayResolverDeps`、`RequirementLedgerEntry`、`RequirementLedgerEntrySchema`、`ResolveRuntimeConfigForAgentOptions`、`ResolveSourceDeclaredRelationsInput`、`REUSABLE_PRINCIPLE_STATUSES`、`ReuseCheckOutcome`、`ReuseDecisionValidation`、`ReuseEvidenceActorSchema`、`ReuseEvidenceEntrySchema`、`ReuseProposalStatus`、`RevokeDesignGateDeclarationInput`、`ROLLOUT_REVIEWER_PRINCIPLE_SEMANTIC_CONTRACT_VERSION`、`RolloutReviewerValidatorOptions`、`RootCauseCategorySchema`、`RootCausePromptBuilderOptions`、`RouteMissingField`、`RouterPromptBuilderOptions`、`RouterPromptBuildResult`、`RouterPromptInput`、`RuleActivationContentCheck`、`RuleActivationContentGap`、`scoreReuseCandidate`、`ScribeAnchoringOptions`、`ScribeIntentMaterial`、`ScribePrincipleDraftSchema`、`ScribePromptBuilderInput`、`ScribePromptBuildResult`、`ScribeSourceTraceSchema`、`SemanticSelection`、`SemanticUnknown`、`ShapeBridgeResultInput`、`SnapshotValidationErr`、`SnapshotValidationOk`、`SourceDeclaredRelationResolution`、`SourceReadStatusSchema`、`SplitDiagnosticianRunnerDeps`、`SqliteConnectionOptions`、`SummaryFreshness`、`TechnicalDetailsSchema`、`TextBudgetFit`、`UnboundEvidenceRef`、`UndeclaredApprovalDependencyFinding`、`V2_CONTEXT_ONLY_TEMPLATE_EXPECTED_ALLOW`
- a3b6155: Diagnostician router: fail loudly when Stage B carries no usable principle or when the model emits more than one principle recommendation, instead of duplicating a single upstream principle across recommendations. Report an exhausted retry budget as `runtime_unavailable` instead of claiming `runtime_timeout`, and persist a bounded, redacted preview of the runner-rejected output in `diagnosticJson.output_failure_details` so validation failures stay diagnosable.
- 40a8181: 实验实例隔离与证据可信度整改：
  
  - P0-1 实验环境隔离改为 fail-fast：启动器显式覆盖继承的 `PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `OPENCLAW_WORKSPACE_DIR` 并固定 `OPENCLAW_STATE_DIR`、`OPENCLAW_CONFIG_PATH`、`OPENCLAW_PROFILE`、`XDG_CACHE_HOME`、`PD_EXPERIMENT_ROOT`；workspace 越出实验根或落在生产目录时拒绝启动。`PD_EXPERIMENT_ROOT` 存在时 hook / command resolver 与 AutoConsumer 对越界 workspace 直接失败，不再只记 warning 后写入生产 `state.db` / `trajectory.db`。生产实例行为不变。
  - P0-2 实验模式 owner identity 落在 `<PD_EXPERIMENT_ROOT>/.pd/owner.json`；环境变量身份生效时不再读取生产 `owner.json`。
  - P1-1 / P1-2 证据链不再把 task-only 记录硬编码为 `manual`，`#/pain` 展示真实来源、原始纠正文本与逐字 Assistant 输出。
  - P1-3 diag_router 重试回喂上一次校验错误（按尝试新鲜度门控），Console 失败任务展示失败阶段、错误类型、最近错误、尝试次数、重试预算与下一步建议。
  - P1-3 终态保留：预算耗尽不再用 `max_attempts_exceeded` 覆盖真实分类错误（如 `output_invalid`），终态原因单独记录在 `diagnosticJson.terminal_failure`；每次尝试的校验错误按尝试累积到 `validator_error_history`；父任务投影失败子任务的 `taskKind` / `errorCategory` / 最近校验错误。
  - P1-3 契约纠正：`abstractedPrinciple` 保持结构可选（值来自 Stage B distiller，由 `DiagRouterRunner.postFetchTransform` 确定性注入），`DefaultDiagnosticianValidator` 仍作为非空最后一道闸；adapter 的语义化 union 报错会点名缺失字段。
- c61f388: PRI-1187：RuleHost 运行时不按 `affectedTools` 过滤（安全门宁多拦不少拦），改为激活期校验 golden trace 工具族 ⊆ 声明族（`golden_trace_tool_outside_affected_scope`）。`host-liveness:` 仅豁免 dispatchability，其可解析工具族仍计入声明上界，且该保留前缀在 Artificer 输出中被拒绝；prompt 契约升至 v17（声明是审批/审计上界，文件变更类策略须声明 exec 族）。

## 7.4.0

### Minor Changes

- b7b1efd: 宿主工具语义声明升级到 v2，并补上写入载荷格式的单一真源（ADR-0030）。
  
  - `@principles/core`（minor）：新增对外能力——`WritePayloadFormat` 类型、`WRITE_PAYLOAD_FORMAT_VALUES`、`isWritePayloadFormat()`，`ToolSemanticMappingV1` 增加可选 `writePayloadFormat`，`ToolSemanticRegistry` 增加 `resolveWritePayloadFormat()`。只新增公开成员，既有 `lookup` / `resolve` / `hasHostTool` 与 `canonicalKind` 判定不变，属向后兼容的能力扩展。
  - `@principles/host-runtime`（minor）：声明契约版本 1 → 2，新增持久化字段 `writePayloadFormat`；工作区多宿主声明合并对该字段严格比对——相同则合并，一方缺省视为「声明为普通 content」并与 `file-header-patch` 冲突（fail loud，不静默择一）；v1 声明降级读取为缺省语义并返回 `warnings`，不再拒绝加载。`HostToolDeclaration.version` 扩为 `1 | 2`，解析/解析器结果类型新增 `warnings`；v1 读取路径保持可用。
  - `@principles/codex-adapter` / `@principles/workbuddy-adapter`（patch）：适配既有 v2 契约——`apply_patch` 继续声明 `file-header-patch`，声明写入改用 `HOST_TOOL_DECLARATION_VERSION`，并把降级 warning 透出到 stderr；无新增宿主可见能力。
  - `principles-disciple`（patch）：修复「Codex 与 OpenClaw 同工作区时声明合并失败」——OpenClaw 的 `apply_patch` 也声明 `file-header-patch`；写入风险家族按载荷编码拆分为普通 content 与 patch 两组，`LOW_RISK_WRITE_TOOL_NAMES` 集合内容不变，本包内暂无该字段的消费方，故按行为修复记 patch。
  - `@principles/pd-cli`（patch）：调试种子脚本跟随 v2 声明接口（版本常量替换），无 CLI 输出契约变化。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；安装器侧无逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：`@principles/core` 与 `@principles/host-runtime` 增加了对外公开的类型、方法与持久化 schema 字段（向后兼容），属于 semver 的 minor 能力扩展；其余包只是跟随该契约或修复既有合并失败，无新增宿主可见能力，按 patch 记录。
- 3c430fc: 轨迹库有界保留与在线瘦身（SPEC-PD-TR-001）：
  
  - 新增 `trajectoryRetention` 配置（默认 `enabled: true`，90 天 / 6 小时 / 每批 2000 行 / 单轮 3000 ms），按批删除严格早于 cutoff 的行，每批独立提交。
  - cutoff 每轮最多前进 7 天；marker 缺失或损坏时以库内最早记录为基线；**窗口外的 `lastCutoff`（未来时间或比当前窗口更靠近 now）一律归一化为 `null`**，不会删掉保留窗口内的数据。
  - 每批删除前把拟删集合写入 `.state/exports/trajectory-retention-<date>.jsonl`；写失败则该批不删（fail closed）。
  - 常规轮次只做只读索引存在性检查，缺索引时记录 `index_missing` 并去重告警；`CREATE INDEX` 只在显式的 `pd trajectory vacuum --yes` 执行，不再让 DDL 卡住宿主。
  - 新增 CLI：`pd trajectory maintain | retention status | vacuum`；`maintain` 仅在"该删而没删"时返回非 0。
  - `sessions` 本版不删除，只保留 50,000 行 tripwire。

### Patch Changes

- e872dbf: Score only authorized principles missing from the current Native prompt. Codex and WorkBuddy use the shared scorer. OpenClaw can use it when its host supplies the current admitted message and ID. Each host has an independent opt-in; legacy OpenClaw mappings keep precedence.
- cb987f8: 修复诊断任务恢复（`pd pain retry` / `pd diagnose run`）在子阶段已 `succeeded` 时必然 `lease_conflict` 死锁的问题：`SplitDiagnosticianRunner` 的 Stage A / Stage B 现在与既有的 Stage C 一致，先复用已成功阶段（阶段产物在任务标记 `succeeded` 之前已提交，下游阶段直接读取产物），不再重新 lease 一个不可 lease 的 `succeeded` 任务。
  
  同时修正 dev 脚手架 `scripts/setup-worktree.mjs` 的 critical files 清单：移除仓库中已不存在的 `CLAUDE.md`，避免 worktree 引导永久停在 `CREATED_NOT_READY`（该文件仅为 dev 脚本，不影响发布物）。
- d46ab03: Adaptive activation now asks ONE Decisions request for independent per-candidate applicability conditions plus an "insufficient context" condition, validates the response model against an exact allowlist, and adjudicates locally into `selected` / `none_applicable` / `uncertain`. The Codex hook enforces a 1 s envelope from the actual send to a fully validated answer table (earlier of that envelope and the host window minus the assembly/output reserve), cancels the body when it is crossed, and reports bounded per-case scores on its diagnostic. Selection still reuses the revalidated candidate snapshot, `additiveOnly` packing and the Native fallback; the default-off switch is unchanged.
- 8a5c1e8: WorkBuddy 对话采集端到端接通（PRI-1171 P2 工单④–⑥，本 PR 同时包含编码/解码、Owner 原话投影与运行时接线）。新增 `ingestion/` 模块：`encodeWorkbuddyCwd`（按盘上取证样本锁定的目录编码契约）、确定性转录定位/校验（hint 优先 + `<projects>/<encodeCwd(cwd)>/<sessionId>.jsonl` 推导，含穿越/包含/主会话形状/会话身份一致性校验）、六记录类型宽容解码（message/function_call/function_call_result/reasoning/file-history-snapshot/ai-title，另容忍 session-meta/fork/未知类型——跳过全部计数告警，不静默）、callId 工具配对（配对缺失侧 partial）、reasoning parentId 链归属（失败=partial+unattributed，不猜）、压缩标记只告警不传墓碑、checkpoint 种子合成序数、50MB 单会话告警。host-runtime：`GovernanceObservationKind` 联合增 `reasoning`；工具调用与结果共用 `call:<callId>` logical key，跨窗口完成时可合并工具事实（不再产生两条永不修复的 partial）；写入事务改用 `BEGIN IMMEDIATE`，并容忍并发 hook 争抢 journal_mode 切换。变体基线固化 fixtures + 契约/集成/E2E 测试。
  
  真实载荷保护（PR #2534 评审批次 A P0 修复）：WorkBuddy 的 `message/user` 记录在真实盘上是约 15KB 宿主 `<system-reminder>` 上下文 + 尾部 `<user_query>` 中的 Owner 原话。解码器改为 **fail-closed**：只从 `<user_query>` 结构化边界投影 Owner 原话，并过滤落在 `<system-reminder>` 区间内的伪造标签；无法确认边界时落 `partial` + `wb_user_context_unconfirmed` 告警且不写 `visibleText`——绝不把 AGENTS/身份文件/工具说明当 Owner 证据入库，也不存在"换个标签就整段放行"的 fail-open 通道。新增标签变体、上下文内伪造 `<user_query>`、纯上下文、未闭合等回归；裸明文被显式测试钉为 partial（契约变更，见测试内注释）。
  
  工单⑤⑥接线：新增 `workbuddy_conversation_ingestion`（quiet，默认关）与 lifecycle census 条目；`pd workbuddy setup` 是该开关 + v3 同意记录的**受支持入口**（约定，非强制边界：consent API 公开导出、ledger/config 均为普通文件）。`--accept` 在执行前展示披露（`--json` 时写 stderr 以保持 cli-1 严格 JSON）；先开 flag、成功后写 granted，失败时用**写入前捕获的原始字节**经 tmp+rename **原子回滚**（undo 路径同样原子）。运行时**真实读取** v3 consent ledger（Codex 路径仍硬编码 granted），撤销即时生效。WorkBuddy 插件注册 `Stop`（30s）→ decoder 映射 `turn_complete`（Stop 无 cwd，不伪造）→ `ingestWorkbuddyConversation` 把 snake_case `transcript_path` / `agent_transcript_path` 桥接到 `HookHints`；Stop 解码接受二者至少其一（官方 hooks reference 只列 `transcript_path`，仓库 capability matrix 写 `agent_transcript_path`，两者冲突且**尚无真实 Stop payload 取证（NOT_RUN）**，因此在拿到真实载荷前接受并集）。worker 增加按 durable checkpoint 精确 sessionId 定位的有界 catch-up，并打印 catch-up 行；reconcile 的 promotion recovery 参数按宿主绑定为 `codexConversationIngestionEnabled`，WorkBuddy worker 固定传 `false`——WorkBuddy 的同意绝不释放 Codex 证据。三层门（host.workbuddy + ingestion flag + consent=granted）任一关闭均零转录读取。
  
  真实回滚面：本 PR 不是"单 PR revert 即恢复原状"。仓库代码回退后，已安装插件清单里的 `Stop` 注册仍会存在，直到用户更新/卸载插件；workspace 中已写入的 `workbuddy_conversation_ingestion` flag 与 consent ledger 也是持久事实（回退后无读取方，属安全残留）。运行期关闭应按顺序使用 `pd workbuddy setup --decline`（撤销同意 + 关 flag）；恢复默认态需同时更新已安装插件。
- 27ba1b9: 风险行数估算改为从 `ToolSemanticRegistry` 派生：`estimateLineChanges` 不再维护第二份 raw tool 名单，凡声明为 `write` 的工具都自动纳入估算，载荷形状按参数键判断；无载荷的写入按删除量级处理。共享 RuleHost 门与 OpenClaw 插件 hook 同步改用同一权威，`check-tool-semantics-authority` 对该文件的 7 条 allowlist 例外全部删除。
- 054aca8: RuleHost 门恢复入口路由契约：只有 `write` / `execute` / `agent` 家族、且能提取到非空目标路径的调用才进入规则评估；`read` / `search` 及其它类型、以及无路径调用直接放行，RuleCode 引擎零调用。
  
  同时修掉 `normalizedPath === null` 永远不成立的死分支——无路径时 `normalizePathPure` 返回 `""`，此前被当成"有路径"进入评估。
- b0e601f: S6: cap a single logical run at 3 PD-issued provider requests. The three output paths, the PRI-1011 downshift retries and the schema repair loop now draw from one run-local budget, so a run that fails every output path no longer spends three extra repair requests. This is not a cap on raw HTTP attempts: pi-ai's own transport retries still happen inside each PD request (S2 owns them) and are not counted. When the budget is spent before repair, `output_repair_attempted` reports `repairSkipped: true` / `repairSkipReason: 'request_budget_exhausted'`. When it runs out mid-repair, both repair events report `repairSkipReason: 'request_budget_exhausted'` plus `repairAttemptsConfigured` and `repairAttemptsSkippedByRequestBudget`, so a partially truncated repair is auditable instead of looking like a loop that used everything it was given.

## 7.3.3

### Patch Changes

- c75aaf3: 内置代理 pi-ai 调用层第一阶段稳定性修复。
  
  - 取消真正中止在途请求：run 级 `AbortController`，超时与取消共用同一 signal，`cancelRun()` 不再只改状态。
  - 统一时间预算：修复调用继承 run 剩余预算，剩余不足 1s 直接跳过并留痕，不再各自拿新的 60s。
  - 传输重试交给 pi-ai 内建重试（`maxRetries` + `maxRetryDelayMs = 30s`），PD 仅保留输出预算下调阶梯，4xx 不再被重试。
  - provider 错误按 HTTP 状态码分类（401/403、400/422、408、429、5xx），遥测保留 `httpStatus` 与分类来源。
  - 上下文先估算后调用、溢出可识别；删除 Artificer 的 5 万字符静默截断，改为按模型窗口推导裁剪并发出 `context_budget_trimmed` 留痕。
  - 原则选择补上 `adaptive-selection-output` schema，缺 `id`/`digest` 的 `selected` 答案由适配器拒绝，失败码映射为 `SELECTION_OUTPUT_INVALID`。

## 7.3.2

### Patch Changes

- 8de5b0a: 修复 effective 配置的 `ui` 回退分支与 `DEFAULT_UI` 共享嵌套对象的问题：`computeEffectivePdConfig` 在用户配置缺少 `ui` 时改为逐层重建，调用方修改返回值的 `ui.diagnostics.mode` 不再污染进程级默认配置与后续 `getDefaultPdConfig()` 结果（与 #2519 建立的默认值逐层拷贝约定保持一致）。

## 7.3.1

### Patch Changes

- c8b984f: 配置校验补两处静默丢弃：`principles` 段的未知键现在会作为配置错误上报（此前被静默忽略，看起来配置生效而实际没有消费者），并且 `getDefaultPdConfig()` 返回的 `features.<flag>` 条目与 `ui.diagnostics` 改为逐层拷贝——此前它们与模块级默认值共享同一对象，任何调用方改动自己拿到的默认配置都会污染同进程后续所有调用（ERR P-ERR-124 的根因）。合法配置的校验结果不变。
- 030e0cf: Console 证据链以中性措辞展示「智能体报告，拥有者已授权」来源。
  
  - `EvidenceChainRecord` 增加可选只读 `provenance`，来自既有 `tasks.diagnostic_json`（不新增列、不做迁移、不新建真值）。
  - `pd-console` 对 `agent_reported_owner_approved` 使用中性 i18n 文案；旧三值展示不变，内部枚举不出现在界面。
- 2efe4a0: Pain Ingress v0.8 收尾（T22 / T03 / T17）：
  
  - 锚点结构化补齐：`diagnostic_json.anchor = {type, ref}` 现在对 `owner_expectation` / `established_principle` / `agent_instruction` 三类锚点都会写入；写侧与读侧共用同一份 `PainAnchorSchema` / `parsePainAnchor`，避免两份手写结构漂移。`deviationAnchor` 语义未变。
  - 诊断器消费：`DiagnosisTargetSchema` 与 `DiagnosticianTaskRecord` 均带 `anchor`；`SqliteContextAssembler` 把 `diagnostic_json.anchor` 当不可信输入解析（非法则丢弃并在 `ambiguityNotes` 说明，不猜测）；根因提示词在锚点存在时输出 ANCHOR 块，指明"行为是相对哪个要求被衡量"，并修复了包装层转发遗漏（与 PRI-844 同型）。
  - 两份 `pd-pain-signal` Skill（Codex/OpenClaw 共用插件与 WorkBuddy 插件）按实际实现改写：MCP `pd_submit_pain` 参数与三种锚点格式、`painType` 可省略但 `principle_deviation` 只适用于原则锚点、严重度不可自提、仅本次授权、后台禁止、失败回执（`refused` / `failed` / `submit_unconfirmed`）的阅读方式；原生入口（`PD记录痛苦：` 前缀、`/pd-pain`、Codex 实时回合的 `pd pain explicit`）与锚点式提交明确区分。
  - SPEC / TD 中"只落文档、代码未改"的过期状态描述已更正为已实现，并保留真实环境验收项为待执行。
- 389477a: B2：工具语义的 `canonicalKind` 成为提取提示的唯一权威。`buildRuleHostAction()` 此前在同时收到显式 `isBashTool`/`isWriteTool`（宿主粗筛 Set）与 registry 解析出的 `canonicalKind` 时，显式提示优先——一旦两者对同一原始工具名给出不同分类，生产侧提取的 `normalizedPath` 会与 replay（只读 registry）不同，路径规则因此在回放中命中、在生产中不命中。现在只要提供 `canonicalKind`，提取提示一律由它派生；宿主 Set 只保留“是否进入 gate”的粗筛作用。OpenClaw hook 两处调用同步移除重复的提示参数。默认行为不变：现有三宿主声明与 `constants/tools.ts` 同源，当前工具名下新旧结论一致。

## 7.3.0

### Minor Changes

- 0afc6b3: SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8：Agent 痛点入口四阶段落地。
  
  - 阶段 1：Core Pain Submit Capability、anchor 校验、统一 Origin/Provenance；`evaluatePainIngress()` 增加 MCP 专用分支并排在通用 Unbound 分支之前。
  - 阶段 2：MCP `pd_submit_pain` 契约面；超时返回 `submit_unconfirmed`，并以 `taskId = diagnosis_<painId>` 做限时只读回查（found/not_found/read_error），不取消写入、不自动重投。
  - 阶段 3：四类写入点统一 `DEFAULT_PAIN_SCORE = 40`（`moderate`）；MCP 路径恢复 Observability，`pain_events` 可见。
  - 阶段 4：Console L2/L2b；OpenClaw tick 增加 L3 自动诊断（每轮最多 1 个，失败保留 pending，flag `openclaw_diagnostician_consumer` 可关）；安装器废弃旧 `pd-record-pain` skill（仅重命名字节命中已发布载荷的副本，用户修改副本保留并告警）。
  
  MCP 写能力仍受 OG-4 门禁约束：生产入口不开启，`tools/list` 不含 `pd_submit_pain`。
- f1cf77b: Promotion readiness gains an explainable `criteria` projection (5B).
  
  `PromotionReadinessResult` adds an **optional** `criteria:
  PromotionReadinessCriterion[]`. Each of the 10 required check ids produces
  exactly one entry with `status: 'passed' | 'failed' | 'not_evaluated'`; a check
  that never ran is `not_evaluated` rather than being reported as passed.
  Failures recorded in `failedChecks` take precedence over gate results, and
  non-required failures (e.g. `evidence_binding`) are appended.
  
  Evidence criteria (`shadow_observed`, `shadow_matched`,
  `shadow_neutral_control`, `shadow_age`) carry `current / threshold /
  shortfall` and are projected only when the shadow summary was actually
  observed. No threshold rule or evidence collection changed.
  
  Minor, not patch: a new public projection is exported from the activation
  barrel. `criteria` stays optional on purpose — making it required is a separate
  breaking change (5C) and is not part of this release, so existing constructors
  keep compiling.

### Patch Changes

- 9ae1936: PRI-1170: 修复 Adaptive Activation 的选择协议并接入真实 Codex `exec` hook（默认关闭）。
  
  - 候选负载改为 `{ref, text, digest}`，`digest = sha256(实际下发正文)`，模型只原样复制引用与摘要；PD 用本轮冻结候选表核对，并独立重验正文、修订与授权。
  - 截止拆成「首字节 10 秒 + 生成阶段独立 10 秒」；保持每轮最多一次实际发送、零重试、零 repair、零 provider fallback，迟到结果不应用。
  - 新增 `@principles/host-runtime` 的选择协议与 priority provider 模块；`codex-adapter` 在 `before_prompt_build` 分支按 `host.codex.adaptive_activation`（quiet，默认 `false`）装配，关闭时 Native 输出逐字节一致且零模型请求。
  - 每次请求输出一行有界结构化诊断（阶段、首字节/生成结束/取消时点、引用与摘要校验结果、`finish_reason`），不保存原始会话、完整响应或凭据。
- 09a1205: B1：非法的 RuleHostResult 统一 fail-closed 归一化。新增可选 `degraded` 标记与 `normalizeRuleHostResult()`：无法读取的规则输出不再被静默丢弃（此前 production gate 记 warning 后 continue，可能被其它规则的 allow 覆盖），而是归一化为带 `degraded.reasonCode='invalid_result'` 的 `requireApproval`，继续保持脱敏可见（warning / unhealthy 证据）。`matched=false` 仍表示“无意见”，由归一化函数单点应用既有 PRI-439 语义。合法结果原样透传，默认行为与阈值不变。注意：本次只到共享门 / legacy 评估器的裁决契约层；宿主是否会因此拦截调用仍取决于宿主能力（OpenClaw 目前只记录 `requireApproval` 事件，Codex 只读取 `metadata.ruleDecision`），本变更不新增宿主拦截。

## 7.2.0

### Minor Changes

- 3f6ab0d: `ActivationCompatibilityScanResult.status` gains `incomplete` (5B-A).
  
  `clean` previously meant only "no retired-contract findings", so a workspace
  whose ACTIVE rows were all unreadable (invalid `content_json`, missing
  `implementationCode`, …) was reported as `clean` even though no rule was
  actually inspected.
  
  - `clean` ⇔ `findings` empty **and** `skipped` empty.
  - `incomplete` ⇔ `findings` empty **and** `skipped` non-empty.
  - `legacy_dependency` / `scan_failed` / `no_state_db` are unchanged, and
    `legacy_dependency` still dominates: findings are never merged into
    `incomplete`.
  - `incomplete` carries `reason: 'unscannable_active_rows'` + `nextAction`.
  - `ok` is unchanged: it still means "the scan finished without crashing", so
    `incomplete` is `ok: true`. It is not an upgrade-blocking gate.
  
  Minor, not patch: the `status` field is a public cross-package enum. Adding a
  member is source-compatible for `switch` defaults but breaks machine consumers
  that parse the enum exhaustively (the installer's strict `(ok, status)`
  protocol is one; anything that only accepts `clean | no_state_db` as a pass
  would now fail closed on a previously `clean` payload). Consumers that must
  keep accepting `incomplete` are updated in the same release.

## 7.1.0

### Minor Changes

- e93d3ea: Config validation: a declared runtime-profile field can no longer disappear silently.
  
  - **Fixed:** `runtimeProfiles.*` pi-ai profiles now keep `systemPrompt`. It was declared on `PdLocalRuntimeProfile` and forwarded to the adapter by `createAdapterConfigFromProfile`, but `validatePdLocalProfile` never copied it — a configured system prompt was accepted with `ok: true`, then dropped with no warning. The same class of defect is now structurally blocked: `PROFILE_FIELDS` is a compile-time exhaustive table over `keyof PdLocalRuntimeProfile`, and the validator self-checks that every supplied field reached the validated result.
  - **Behaviour change (fail loud):** an unknown key in a pi-ai profile, or in an `internalAgents.agents.<name>` binding, is now a validation error instead of being silently ignored. Previously a misspelled key (e.g. `systemPromt`) looked configured while nothing read it; it now reports `unknown field '<key>'`.
    - Keys that belong to the *adapter* config rather than the profile were silently inert in `.pd/config.yaml` and must be removed: `outputPathStrategy`, `maxRepairAttempts`, `_testBackoffDelayMs` (and any other non-profile key). Note the failure mode is not local — a single unknown key invalidates the whole file, which then falls back to defaults with a warning.
  - **Removed:** `InternalAgentBinding.splitPipelineTimeoutMs`. This field has never been read by any code since it was introduced — keeping it in the type advertised configuration that did nothing. A config that still sets it now fails with the unknown-field error above.

### Patch Changes

- e2f667d: Promotion readiness now derives its `status` from one explicit evidence-criteria list instead of four inline threshold comparisons, and exposes that explanation from the activation module (`PROMOTION_EVIDENCE_THRESHOLDS`, `evaluatePromotionEvidenceCriteria`, `explainPromotionReadiness`).
  
  - The four numeric thresholds (observed samples, matched samples, neutral-control samples, shadow age) live in exactly one frozen object, so an explanation can never describe a different number than the one that was judged.
  - `ready` / `evidence_insufficient` / `blocked` / `unavailable` semantics are unchanged: the criteria are computed from the same snapshot the status is derived from, and a criterion is satisfied at `current === threshold` with no `shortfall` reported.
  - No change to the package barrel surface, persisted contracts or CLI output.
- ca055cf: `pd runtime compatibility-scan`: skipped activation rows are now counted and attributable (2B-a).
  
  The scan reads ACTIVE activations and derives their rule implementation from
  `pi_artifacts.content_json`. Rows that could not be parsed were silently
  `continue`d, so `status: clean` could be reported while some active rules were
  never actually inspected.
  
  - `ActivationCompatibilityScanResult` gains `skipped: [{ reason, count, sampleActivationIds }]`
    (`reason` ∈ `row_not_record | missing_artifact_id | missing_content_json |
    invalid_content_json | content_not_object | missing_implementation_code`,
    up to 5 attributable activation ids per reason). Empty array = every active
    row was scanned.
  - `pd runtime compatibility-scan` prints a one-line `skipped: N active row(s)
    could not be scanned — <reason>=<count>` summary when anything was skipped,
    and `--json` carries the full breakdown.
  - `status` and `ok` semantics are deliberately unchanged: a skipped row does
    not fail the scan. Redefining `clean` to account for skips is a separate
    decision tracked with 5B.

## 7.0.0

### Major Changes

- ddbd1cf: # PRI-1146: Diagnostician Output V2 Only — 唯一生产契约切换与 V1 彻底退役
  
  Owner 决策（2026-11-06）：Diagnostician Output 采用 V2 Only / Clean Break。
  
  ## @principles/core (major)
  
  - `DiagnosticianOutputV1` / `DiagnosticianOutputV1Schema` / `DiagnosticianRecommendation` 删除；唯一契约为 `DiagnosticianOutputV2Schema` / `DiagnosticianOutputV2` / `DiagnosticianRecommendationV2`（含 `recommendationRef` 与 rule 专属 `principleAssociation`，根对象封闭）。
  - Registry：`diagnostician-output` → V2 Schema；`diagnostician-output-v1` 不再解析（fail-loud）；其他 Stage 的 alias 不受影响。
  - 新增可信上下文证据（SPEC v0.6 §5）：`trustedContextReceipt` 升级 `router-context-v2`（canonicalPrinciples available/unavailable、证据引用、逐条 sha256 摘要、重启可复验）；`RouterTrustedPrincipleSource` 端口与 `PrincipleTreeLedgerAdapter.readTrustedPrinciples()`。
  - Default Validator 增加 ASSC-1..4（recommendationRef 唯一、目标存在且为 principle、evidenceRefs 可追溯、非 rule 不得携带关联），并以 `invalidAreas` 区分 Schema/Association 失效。
  - Committer 仅接受 V2，并增加 recommendationRef 唯一写边界守卫。
  - 身份类型新增 `source_declared_relation` basis（仅只读 shadow，OD-01/02/03 未批不授权生成）；新增 `resolveSourceDeclaredRelations` 只读解析器。
  - PainSignalBridge 三处读取切换 V2；历史重放跳过改为结构化 telemetry（rc-9）。
  
  ## @principles/pd-cli (major)
  
  - diagnose/pain-retry 构造注入 trustedPrincipleSource；诊断输出契约随 core 升级为 V2 Only（CLI 输出与落库工件均为 V2）。
  - synthetic baseline / flood simulation fixtures 输出 V2。
  
  ## @principles/host-runtime (minor)
  
  - 遥测 allowlist 新增 `diag_router_trusted_context_unavailable` 与 `replay_review_source_invalid`（P1-01 / rc-9）：ledger 不可证明时 canonical association 保持 unresolved 的原因、以及 replay review skip 的唯一持久记录。
  
  ## create-principles-disciple (patch)
  
  - 随包发布的 pd-console 展示文案与 e2e seed 同步 V2 契约（agent-metadata 输出说明、e2e-seed 诊断字面量）。
  
  Breaking：V1 诊断输出、V1 registry ref 与 V1 兼容读取路径全部移除；本机旧 V1 数据按 Owner 授权清理重置，不提供迁移。

## 6.0.2

### Patch Changes

- 9109aa2: fix(principles-core): PRI-675 dreamer 不再以模型自证的 `valid` 作为准入条件
  
  `dreamer-output.valid` 是模型自己声明的"本次输出有效"，没有任何下游消费者，却被 `DefaultDreamerValidator` 当成唯一准入条件：模型把每个必填字段都填对、只因为写了 `"valid": false` 就整单判死，而 dreamer 没有 `priorValidatorErrors` 回喂，三次重试是盲重试。`DreamerRunner.postFetchTransform` 现在把该断言当作不可信回声归一化为运行时真相（与 `taskId`/`sourcePainId` 同族），并发出 `dreamer_self_attested_valid_overridden` 保留原始断言值；validator 移除该语义门禁，schema 层仍要求字段为 boolean，内容校验强度不变。`diag-rootcause-output` 的同名门禁不动——那里的 `valid` 有真实下游消费者（`pain-signal-bridge`）。

## 6.0.1

### Patch Changes

- 698de3f: feat(principles-core): PRI-1161 hoist the per-block directive boilerplate into the shared header
  
  The shared directive renderer (`renderPrinciplesToDirectives`) no longer repeats "Apply this as an active behavior constraint. Do not treat this as background context." inside every directive block; the instruction is stated once in the shared header ("These directives are mandatory active behavior constraints for this session, not background context, unless they conflict with safety, security, or higher-priority system policy."). Per-principle body, directive id, authority attribute, escaping and the `<directive>` slice boundaries are unchanged; budget arithmetic stays exact because `measureSharedDirectiveBlockChars` / `sharedDirectiveBaseChars` derive from the same builders (header +53, each block −86). Selection/refill changes under tight budgets are explained by the unchanged packing rule. Goldens and tuned fixtures updated to the new renderer bytes.

## 6.0.0

### Major Changes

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

- 30ccf33: Classify `hook:llm_input_presence` as a default-on core surface. The PRI-1150 presence observation was registered through `guardHook` without a registry entry, so the guard installed a no-op and the observation never ran (PRI-1152 B2). Workspace resolution, the session-access requirement, the fact-only event shape and every resource bound are unchanged.

## 5.2.0

### Minor Changes

- 20719c6: Fix the `--host all` / Codex install contract: `CodexHostInstaller.install` now reports the Codex end state honestly (Marketplace already installed / manual Marketplace step required / state unverifiable) via the new optional `HostInstallResult.manualActionRequired` flag instead of returning a plain failure, so a pending Codex Marketplace install no longer aborts the whole install transaction — an already-successful OpenClaw install stays intact and the shared runtime is not rolled back. The aggregate result is an explicit partial completion (`success=false`, `manualActions[]` in the `--json` output, non-zero exit, per-host MANUAL ACTION REQUIRED text); a re-run after the manual `codex plugin add principles-disciple@principles` converges idempotently. `--host all` still never includes WorkBuddy.

## 5.1.1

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

## 5.1.0

### Minor Changes

- 6278ec3: core: `abstraction_layer_v1` is retired to a `gone` tombstone (PRI-1137). The flag ID stays in the contract, but a stale `enabled: true` in user config can no longer re-enable the legacy prompt route — it yields the existing "cannot be re-enabled" warning instead. No config migration is shipped and user `.pd/config.yaml` is never rewritten.
  
  host-runtime: **major** — the published barrel (`export *`) removes public API: `shouldUseSharedHostRuntime`-era helpers are gone from the plugin surface and the rotation signal changed shape (`productionRotates: boolean` → `productionRotation: 'rotates' | 'does_not_rotate' | 'unknown'`, `productionRouteRotates()` → `productionRouteRotationState()` / `hostRotationCapability()`), because a boolean could not express "no single host is bound" without lying that every host is FIFO. OpenClaw gains a single shared prompt route with an optional `roundKeyProvider` (PRI-1137); only OpenClaw injects a real session-turn ordinal and Codex/WorkBuddy remain FIFO without round authority. A round key is issued ONLY for a persisted user turn of this invocation (heartbeat/empty-message/resolution-failure/write-failure all degrade to `legacy_fifo_prefix_v1` observably); run retries replay their own persisted ordinal. The shared packer decides by exact additive arithmetic over per-block measurements (one render per pack instead of O(N²)) — output byte-identical. `checkPromptArtifactDeliverability` accepts an `authority` override (approve-time prechecks bill the `owner` annotation they stamp) and refuses `unconfirmed` when the authority join read breaks.
  
  pd-cli: `prompt-capacity-measurement.mjs` measures the same single production route; the per-budget oversized statistic now covers the whole corpus (FIFO's early stop hid later oversized candidates).
  
  principles-disciple: **major** — the plugin's public module surface removes the deleted route-gate exports (`shouldUseSharedHostRuntime`, `runtimeGateCache`, `runtimeGateFor`). The three prompt hooks no longer branch between plugin-local and shared rendering; every standard host goes through the shared runtime. Signal collection, adaptive activation, controlled admission, manual owner pain, prompt enrichment, receipts and delivery evidence are retained. Frozen wire literals (`legacy_fifo_prefix_v1`, `fair_rotation_v1`, `runtime_v2_prompt_activations_injected`, …) are unchanged. The after_tool_call adapter now forwards `toolArgs` (the SDK's after-event field) to the shared evidence kernel and surfaces its degradation (`trajectory_db_not_found` etc.) in logs and hook-execution records instead of recording a blind success.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 5.0.0

### Major Changes

- d36724c: core: the `runtime-v2` generation name is gone from the code surface (PRI-1136). The directory `src/runtime-v2/` is now `src/runtime/`, the `@principles/core/runtime-v2` subpath (and its 17 sub-subpaths) is now `@principles/core/runtime`, and the TypeScript identifiers that spelled the generation were renamed (`RUNTIME_V2_PRINCIPLE_BUDGET` → `RUNTIME_PRINCIPLE_BUDGET`, `RuntimeV2SchemaVersionSchema` → `RuntimeSchemaVersionSchema`, `recordRuntimeV2ActivationsInjected` → `recordRuntimeActivationsInjected`, …).
  
  This is a **breaking** subpath change for any package that imports `@principles/core/runtime-v2`: the old specifier no longer resolves. Every in-repo consumer moves in the same commit; the OpenClaw plugin bundles core through esbuild, so installed plugin builds are unaffected.
  
  Frozen wire values did **not** change: `runtime_v2_prompt_activations_injected`, `source: 'pd-runtime-v2'`, `pd-runtime-v2-diagnosis` and the other §4 literals keep their exact bytes. The prompt header `Runtime V2 activated principles:` is also unchanged — the golden characterization tests still pass byte-for-byte.
  
  host-runtime: import paths follow the rename; no behavior change. The exported constant `RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS` was renamed to `RUNTIME_EVENT_LOG_CANDIDATE_DIRS`, but the old name stays as a `@deprecated` alias of the same frozen array so `^2.2.0` consumers do not break on a patch release.
  
  pd-cli / pd-mcp-server / codex-adapter / workbuddy-adapter: their compiled output imports the core subpath, so they must be republished in the same version pass — otherwise an installed copy keeps resolving the removed `@principles/core/runtime-v2` specifier. Package-level public API is unchanged; patch only. **Observable CLI contract:** `pd demo story-a --json` adds the generation-neutral `isRuntimeExclusive` field and retains `isRuntimeV2Exclusive` as a deprecated compatibility alias for existing consumers.
  
  principles-disciple: the two shipped payload scripts accept both core subpath generations (`@principles/core/runtime` for Core 5.x, `@principles/core/runtime-v2` for the currently pinned Core 4.1.0), so the plugin keeps working before and after the pin move. Payload changed, so the host cache version is bumped.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 4.3.0

### Minor Changes

- 0508343: Add a default-off controlled-admission path for adaptive principle prompts.
  
  When no operator admission is configured the runtime behaves exactly as before. When an admission document is supplied through `PD_AA_ADMISSION_FILE`, a single request may be admitted: the shared `adaptivePriorityProvider` entry claims the admission and hands it to `before_prompt_build` for the same request, replay attempts are rejected, and `consumedAt`/`consumedBy` are written atomically under an exclusive lock. `@principles/core` additionally exports `validateControlledAdmissionBinding` and `canonicalAdaptiveMappingSha256` for the host adapters that bind an admission to a request.

## 4.2.0

### Minor Changes

- a902255: core: add `TRAJECTORY_REQUIRED_COLUMNS` and `convergeTrajectorySchemaVersion` — one declaration of the columns trajectory.db must carry and one writer of its `schema_version` row (PRI-1135). Both are module-level exports of `runtime-v2/trajectory-schema`; the runtime-v2 barrel surface is unchanged.
  
  host-runtime: drop the duplicate hand-maintained column list and import the core constant instead. Because host-runtime now names an export that this core release introduces, both packages must ship in the same version pass — a host-runtime-only release would resolve `@principles/core@4.1.x` and fail at module link time.
  
  principles-disciple: the bundled OpenClaw plugin's trajectory lifecycle now delegates the `schema_version` row to core instead of writing it inline; no user-visible behavior change.
  
  create-principles-disciple: the installer bundles the plugin, so it follows the principles-disciple patch above (same version pass).

## 4.1.0

### Minor Changes

- 6696ca6: PRI-1109: add a read-only adaptive-delivery journal reconciler and the thin `pd activation journal` command. The command pairs recorded open/terminal states conservatively, reports coverage and truncation explicitly, and never writes logs or runs a model. `@principles/core` only gains a public export of the existing `canonicalStringify` (no behavior change).

## 4.0.2

### Patch Changes

- 485894e: Connect bounded Adaptive Activation to OpenClaw prompt builds with explicit
  core exports, final authorization checks, invocation journals and safe Native
  fallbacks. Keep independent AA lab tools outside the historical EXM v4 module
  scan; preserve the original frozen assets and Owner review provenance.

## 4.0.1

### Patch Changes

- 2a7aec5: PRI-1093 / SPEC P-5: WorkBuddy keyword detection no longer applies a sentence-initial `startsWith` pre-filter before the shared keyword-stage guards. Mid-sentence corrections now reach the same quote / third-person / negation guards Codex uses, so they are no longer silently discarded at the detection layer and land in the same `ambiguity` disposition. This does not add Pain: WorkBuddy still has no persisted behavior-trace evidence, so admitted candidates stop at the evidence gate (`abandoned` / `evidence_invalid`). Cost impact: at most one extra Stage-1 evaluation per prompt; Stage-2 pending candidates stay zero-LLM in the hook.
  
  `@principles/core` also gains one deterministic guard in the shared keyword stage: a clause that opens with a hypothetical/conditional marker (`如果` / `假如` / `要是` / `假设` / `万一`) downgrades a high-precision correction hit from STRONG to `ambiguity`, because such a clause states a hypothesis rather than an Owner assertion. The guard is clause-scoped, so a real correction in a later clause still reaches STRONG.
  
  `@principles/workbuddy-adapter` is a comment-only correction: the hook note now describes the post-P-5 shared-guard behavior instead of a `startsWith` pre-filter that no longer exists. No runtime behavior changed.
- efae469: PRI-1130: `pd health` now verifies that every file entry declared by the installed plugin payload actually exists — across OpenClaw/Codex/WorkBuddy manifests, `.mcp.json` and `hooks/hooks.json` (including the legal `hooks` field form that points to a custom hooks JSON file) — and reports `declared_entry_missing` with the concrete missing paths instead of trusting the declaration. Any non-neutral MCP status (`CONFIG_MISSING`, `CONFIG_DRIFT`, `VERSION_MISMATCH`, `RESTART_REQUIRED`, `HOST_RUNTIME_NOT_VERIFIED`) now exits non-zero, so exit-code-only automation can no longer treat a broken host install as healthy; `HOST_NOT_FOUND` and `NOT_INSTALLED` stay exit-code neutral.
  
  The WorkBuddy installer no longer enables the plugin on install: `enabledPlugins[key]` follows the manifest's declared `defaultEnabled` (PD declares `false`), an existing explicit Owner `true`/`false` always survives upgrade/reinstall/Repair, and the installer never overwrites the Owner's choice.
  
  The install summary now presents the THREE independent post-install facts separately, sourced from the host itself: registration (`installed_plugins.json`), host enablement (`settings.json` → `enabledPlugins`) and governance (`host.workbuddy`). `HostInstallResult.pluginState` carries those raw facts; the summary prints e.g. `WorkBuddy plugin … INSTALLED / DISABLED` alongside `WorkBuddy governance … ON` and states that hooks stay inactive and `PD记录痛苦：` is not delivered until the Owner enables the plugin. An unreadable registry is reported as `REGISTRY UNREADABLE / NOT VERIFIED` (never `INSTALLED`), and a failed install prints no success lines at all.
- c1e7e1f: Fix pain recall silently returning an empty association set when a principle's only pain lives in the workspace state database, and normalize split-pipeline diagnosis task refs (`diagnosis_<pain>`) before resolving them as canonical pain ids. Recall now reports unresolved associations with an explicit reason and next action instead of a clean empty result.
- 1c1b91f: WorkBuddy: automatic Pain detection/correction is unsupported (the ingress evidence gate has no persisted observation writer, so automatic candidates never become Pain rows). The installer no longer enables `workbuddy_live_keyword_pain`, and install/status/docs copy now points to the explicit `PD记录痛苦：` prefix only.

## 4.0.0

### Major Changes

- 46cbdab: Remove the Global Friction Index (GFI) mechanism end to end (SPEC `GFI_COMPLETE_REMOVAL_SPEC`).
  
  - BREAKING: friction scoring, mental mode / fatigue state, `GFI_SLICE_RESET` and the `tool_calls.gfi_before` / `gfi_after` columns are gone. `trajectory.db` is migrated when PD opens it: the two legacy columns are dropped and pending empathy confirmations are closed as `abandoned` / `gfi_removal`. A database whose legacy columns cannot be dropped now fails loudly (`trajectory_migration_failed:<reason>`) instead of being silently treated as canonical.
  - BREAKING: Rule Host input no longer carries `session.currentGfi`; `evolution.epTier` and `derived.bashRisk` enrichment are unchanged.
  - Owner-visible GFI surfaces are removed: `/pd-status reset`, `pd runtime health gfi`, the Console GFI health check and GFI status rows. Existing workspaces keep working after the automatic schema migration.

## 3.0.0

### Major Changes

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

## 2.1.1

### Patch Changes

- f02aa73: PRI-1066 recalibrates the model-aware prompt injection budget (`model_aware_v1` → `model_aware_v2`): the baseline doubles from 2000 to 4000 chars at the 128K reference window (hard ceiling 16000 → 32000, fallback 2000 → 4000, total ceiling derived per model), so an Owner-approved principle set stops filling the injection slot after a handful of principles. It also adds the `pi_catalog_model_id` tier (a provider-less model id that the installed catalog answers unanimously derives a real window instead of silently using the fixed fallback), records policy-version-skewed events as `foreignPolicyEventsSkipped` instead of dropping them silently, and removes the standing Focus-page "budget full" nag: `truncated` is the normal rotation state, so the notice now appears only when a host cannot fit even one principle and carries an actionable next step.

## 2.1.0

### Minor Changes

- 4257de8: Phase B — Shared Correction Detection (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 / v0.3.1).
  
  Behavior contract changes (intentional, per the v0.3 spec):
  
  - Stage 1 (P-1): matched keywords inside paired quotes no longer constitute STRONG; third-person reported and negated contexts — and the downgraded colloquial terms `我说的是` / `都说了` — are Stage-2 candidates only. `他说这是错的` can no longer reach STRONG through the Codex bare-substring path.
  - P-2 (D5 reversal): LLM-learned keywords never earn `high` precision from TP/FP history; they only enter Stage 2. Owner-promoted and seed terms keep the weight-based rule.
  - P-3: a shared confidence gate (`evaluateStage2ConfidenceGate`) distinguishes CORRECTION / NONE / pending; low confidence and LLM errors are never a terminal NONE. Constants: 0.7 / 0.7, MAX_ATTEMPTS=5, TTL=72h.
  - Pending candidates: ambiguous Codex/WorkBuddy Stage-1 candidates are now persisted as `pending_llm_review` rows in the existing `governance_signal_admissions` table (zero DDL) instead of being silently dropped. New terminal decisions `resolved_none` / `abandoned`; `admitOne` returns the pending/terminal semantic instead of an empty `already_admitted` id. CAS claim/complete/settle, idempotent transitions, crash recovery, aggregate 60s / ≤2 candidates per worker cycle.
  - PainIngress: `ensureGovernanceDiagnosticianTask` derives provenance from `evaluatePainIngress` instead of hardcoding `host_context_bound`; `PainIngressCorrelationV1` gains a `workbuddy` variant; the diagnostician context assembler no longer drops `hostKind='workbuddy'`.
  
  Stage-2 classification is now constructed by one shared host-runtime factory (`createSignalClassifierForWorkspace` / `createSignalLlmClassifier`), used by both workers and the OpenClaw plugin; no second model runtime was added. `EARNED_PRECISION_MIN_TP` remains exported as a deprecated compatibility constant (no admission code consults it — D5 removed earned precision without breaking the public root export).

## 2.0.0

### Major Changes

- 5fa6fc9: **BREAKING CHANGE** — Pain Phase 0 safe cleanup (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 §6/§9, Phase 0). `@principles/core/runtime-v2` is a published subpath of the public npm package `@principles/core` (declared in `packages/principles-core/package.json` `exports`), and the following 13 symbols that were exported from it at baseline `9a2bd5efb` are **removed**. Any external consumer importing them must migrate; import sites inside this monorepo are zero (grep-verified) and none are re-added as deprecated stubs.
  
  Removed public exports:
  
  - Types: `AdmissionDecisionEvent`, `DiagnosisTaskCreatedEvent`, `EvidenceOnlyRecordedEvent`, `SkippedRefusedEvent`, `AdmissionEvent`
  - Functions: `createAdmissionDecisionEvent`, `createDiagnosisTaskCreatedEvent`, `createEvidenceOnlyRecordedEvent`, `createSkippedRefusedEvent`, `serializeAdmissionEvent`, `validateEventPrivacy`
  - Builders: `buildLlmDetectionObservation`, `buildEmpathyObservation`
  
  (All 13 were verified present in the `runtime-v2` barrel at the pre-change baseline; they had zero production consumers across the monorepo and no deprecated aliases are provided.)
  
  Behavioral retirement (same release): error is not Pain — the legacy Semantic Confusion detection execution path (llm.ts DetectionService funnel + detection-service.ts + detection-funnel.ts) and the LLM Paralysis trigger (stuckLoops branch) no longer create Pain events; the shared event-log/trajectory write points are now fed exclusively by the GFI branch, which is untouched (bounded retirement is Phase C; GFI differential behavior pinned by new tests). Fatal Intercept (before_compaction) no longer fabricates a tool_failure Pain with score 100 bypassing Evidence Triage/TriggerController; the safety interception and informational operational notes remain. Correction Sample Reject no longer produces host Pain from either writer (plugin TrajectoryDatabase + core trajectory-store mirror + the /pd-samples direct emit) — approve/reject, reason and sample_reviews audit rows are unchanged. The retired `thresholds.stuck_loops_trigger` and `scores.paralysis` pain_settings keys are removed from defaults (old files containing them still load — unknown keys are ignored). Historical pain_events rows (`llm_*`, `llm_paralysis`, `intercept_extraction`, `correction_rejected`) remain readable; no schema change, no new flags, no new abstractions. Net code deletion across 4 deleted modules; integrations unaffected beyond the removed imports.

## 1.298.2

### Patch Changes

- 3036864: Treat positively verified Windows PowerShell read-only query cmdlets as `safe` in the shared bash-risk classifier.
  
  `Get-Content`, `Get-ChildItem`, `Get-Item`, `Get-ItemProperty`, `Select-String`, `Test-Path`, `Resolve-Path` and `Get-Location` are accepted only by exact cmdlet name and a bounded allow-list of parameters; unlisted parameters, abbreviated names, two-letter aliases, unquoted glob expansion and composed/redirected forms still classify as `unknown`/`normal`. Without this, Windows read-only calls were classified `unknown` and design-approval RuleCode reported them as gate-face (would-block) even though the host had confirmed no mutation.

## 1.298.1

### Patch Changes

- 3e24e7b: Add an authenticated, bounded feedback revision for approved shadow RuleCode while preserving its artifacts, approvals and existing correction budgets. Provide system-owned recovery control semantics shared by production and replay, with a versioned input contract that rejects new artifacts on older Codex and WorkBuddy gates, so revised rules can preserve official recovery access without inventing command-prefix exemptions. Evaluation now also requires design-approval rules to keep the registered CLI recovery controls reachable.
  
  RuleCode activation identity is now versioned by the immutable artifact (`act_code_<ruleId>_<sha256(artifactId)>`, matching the prompt channel), so a revised artifact can no longer collide with the version it replaces; approving it retires the superseded shadow in the same transaction, with its own control state and an immutable supersede decision.

## 1.298.0

### Minor Changes

- bf7191f: Extract the pain-recall service into @principles/core as the Pain Recall Read Model and add the od-a-v1 Capability Facade (PRI-1068, SPEC-PD-AGENT-CAPABILITY-API-001 v0.5, MCP Gate 3). The `recallPains()` service moves from `pd-cli/src/services/pain-recall.ts` to the dedicated `@principles/core/runtime-v2/pain-recall` subpath byte-identically (CLI golden equivalence proven against pre-migration outputs; the strict read-only WAL snapshot matrix migrates with it). The new `@principles/core/runtime-v2/pain-recall-capability` subpath exposes `recallPrinciplePainsCapability` — a protocol-independent `pd.capability.v1` envelope under the frozen od-a-v1 disclosure profile (construction-is-whitelist projection, per-call leaf-path self-check, fail-closed input validation, limit ∈ [1,10]) — as the sole future entry point for the Gate 4 MCP Adapter. The plugin and installer ship core bytes, so they release in the same cohort (PRI-1065 precedent). Gate 4 (MCP server, 32 KiB budget, 10 s deadline) is explicitly not included.

## 1.297.11

### Patch Changes

- 0dc1272: Governance is ON by default at install time (an explicit enabled:false opt-out
  is preserved and stated), the install summary prints a first-class governance
  state line via the new optional HostInstallResult.governance field, pd-cli
  workspace discovery learns the WorkBuddy governance workspace, and the
  global-pd warning names the always-available node invocation. (PRI-1064)

## 1.297.10

### Patch Changes

- 3996007: Reconcile the prompt size-guard ceiling with the model-aware principle budget: the total injection limit is now the applied principle budget plus a fixed 7000-char background allowance instead of a hard-coded 9000, so large-window models no longer have every background block stripped in one turn (PRI-1065). The reference window still resolves to 9000, so existing behavior is unchanged. The stripped-context notice also no longer claims a diagnostician-priority session, which was untrue whenever the guard fired outside that mode.

## 1.297.9

### Patch Changes

- 216ddbb: Bind Stage A evidence references to the trusted diagnosis context. Unknown or copied prompt-example refs now fail closed with `evidence_ref_unbound` before an artifact or candidate can be created (PRI-1059).

## 1.297.8

### Patch Changes

- aa3c6ab: Organize Console review around one selected item, readable material, an explicit
  decision, and the recorded result. Preserve existing routes and governance
  controls while placing routine runtime history behind disclosure.
  
  Updated Console decisions include the artifact identity and digest returned with
  the reviewed material. Guarded approval, rejection and replacement reject stale
  material at the existing transactional write boundary. Legacy callers without
  the optional review guard retain their existing behavior.
  
  No governance migration, automatic approval, installed-runtime modification,
  new model call, or external service is introduced.

## 1.297.7

### Patch Changes

- 02610af: Rule association shadow contracts + router source evidence (SPEC-RULE-ASSOCIATION-005).
  
  - Diagnostician output gains an opt-in V2 shadow shape: a rule recommendation may
    carry `principleAssociation` (`linked` with `recommendation_ref` /
    `canonical_principle` target, or `unresolved` with a fixed reason), plus a
    `recommendationRef` on every recommendation. V1 generation and validation are
    unchanged — nothing is promoted, and each association is marked
    `authorizesGeneration: false`.
  - The diag router now records system-owned invocation evidence (message,
    system prompt and predecessor artifact digests, never model output) and writes
    a `trustedContextReceipt` (`router-context-v1`) into the committed diagnostician
    content, re-verified at the write boundary before the commit proceeds. The
    receipt reports `canonicalPrinciples.status = 'unavailable'` because the router
    has no system-owned canonical Principle allowlist; source association therefore
    stays in shadow.
  - Rollback: revert this change — no persisted schema, flag or migration is added,
    and the extra receipt key is additive on the V1 envelope.

## 1.297.6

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

## 1.297.5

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

## 1.297.4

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

## 1.297.3

### Patch Changes

- 44a9d3d: Codex agent-assisted explicit pain registration (no prefix).
  
  When the Owner's current message explicitly asks to create a pain signal and provides the feedback, the agent can now complete the registration itself instead of demanding a `PD记录痛苦：` resend:
  
  - The Codex hook publishes the CURRENT turn's host-verified identity (ids/paths only, never prompt text) to a session-hash-partitioned file under `<workspace>/.state/` on every UserPromptSubmit and withdraws only that session's matching turn on Stop (or that session on SessionStart). `pd pain explicit` selects the file using the host-bound `CODEX_SESSION_ID` and rejects conflicting `CODEX_THREAD_ID`; missing identity fails closed.
  - New `pd pain explicit --statement "<Owner 原文>" [--workspace] [--json]` registers through the SAME admission chain as the prefix entry (governance admission marker, explicit 5/hour bucket, diagnostician task ensure, idempotent same-turn convergence). The command takes no lineage flags — lineage comes exclusively from the host-written turn context and is re-validated at registration time.
  - Provenance is auditable: agent-assisted registrations carry `channel: codex_explicit_agent` and an "agent-assisted, no prefix" pain reason, distinct from the hook-read `codex_explicit_prefix` channel (additive literal in the shared PainCorrectionEvidence schema; prefix behavior byte-identical).
  - The `pd-pain-signal` skill now mandates agent-assisted registration for explicit no-prefix requests (verbatim Owner words only, receipt-idempotency check first, honest failure reporting); the "ask the Owner to resubmit" absolute rule is retired, and `pd pain record` remains the post-hoc operator recovery path.

## 1.297.2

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

## 1.297.1

### Patch Changes

- 004acb4: Unify the RuleCode textual-basis anchoring check (continuous verbatim span) across the scribe success boundary and the artificer intent preflight, feed scribe validator rejections back into the next model attempt with cross-epoch freshness, and add one bounded authenticated source-correction recovery per rule candidate that CAS-reopens the original needs_human_review artificer on the new scribe epoch. Leases now count attempts per revision epoch while run ordinals stay globally sequential, so reopened epochs actually receive their original maxAttempts. The bundled Console (ships inside create-principles-disciple) gains an authenticated source-correct-once entry whose receipt binds the Owner actor, binding revision, artifact digest and stop reason. Owner review R6: bash-command risk classification is unified across the host gate, the OpenClaw enrichment and golden-trace replay (git mutations and arbitrary code execution count as mutating); approval-gate rules must keep read-only investigation allowed under not_approved, verified by a system-generated counterfactual; the scribe success boundary rejects undeclared approval dependencies.
- c7d3f29: PRI-1048：治理焦点「规则的正式原则归属」队列修复父子任务重复并改版为可理解的来源/阶段/操作卡片。根因：`getCandidatesByTaskId` 本身按「自身+子任务」查询，队列又同时遍历 diagnostician 与 diag_router 任务列表，router 子任务提交的候选被父诊断带出一次、router 再带出一次（真实 workspace 9 候选显示 18 条）。修复在队列聚合所有者（RuleCandidateBindingConsoleModel.list）按 canonical candidateId 去重，共享 store 查询语义不变。同时把队列 DTO 从 candidateId/text/reason 扩展为只读投影：来源痛苦信号原文（trajectory.db 批量只读）、诊断状态、绑定态与原则正文（ledger 权威）、生成链阶段（dreamer→…→rollout_reviewer，受阻带 reasonCode）、修订资格（真实 `resolveRuleBindingRevisionTarget` + 与 reviseRuleBindingOnce 相同的预算规则，仅导出既有函数，无逻辑复制）；前端改为按痛苦信号分组的有界卡片（默认回答「哪次反馈/卡在哪/要做什么」，技术 ID 与原始 JSON 折叠进「技术详情」），「修订并继续」仅在真实资格 ready 且链不在运行时出现，不摆不能执行的按钮，也不把通用重试冒充源修订；@principles/core 仅把 `resolveRuleBindingRevisionTarget` 加入 runtime-v2 barrel 导出（冻结快照同步 +1）。

## 1.297.0

### Minor Changes

- e1d6ffc: PRI-1023: retire the `openclaw-cli` sub-agent runtime backend (ADR-0029). pi-ai is now the only backend PD executes internal agents on; OpenClaw stays supported as a *host*, never as a delegated CLI agent session. Legacy `type: openclaw` profiles still parse, redact and list, but they are read-only: readiness always answers `needs_setup` with a pi-ai next action, `createAdapterConfigFromProfile` fails loud instead of producing an adapter, the console no longer offers, creates or updates the retired type (existing profiles stay listed and labelled retired, editable only by deleting and recreating them as pi-ai), and the `--openclaw-local` / `--openclaw-gateway` / `--agent` CLI flags are gone in favour of `reason: 'retired_runtime_kind'` refusals. Rollback is source-level: revert this PR.

## 1.296.2

### Patch Changes

- 52d2c6a: Connect Owner-decided principle reuse to shared identity resolution, and add authenticated rule-candidate binding with one bounded revision. Preserve prior PI artifacts across revision epochs and reject stale or revoked binding receipts before generation and publication. The bundled Console exposes binding separately from rule approval and activation.

## 1.296.1

### Patch Changes

- 4922dda: PRI-1041：按上游声明确定 RuleCode 必需验证，区分历史证据与可回放事实，独立系统契约测试贯通 L2 自测/提交、Runner、Evaluator 与工件装配；缺少能力或必需覆盖时不再错误标记为验证通过。

## 1.296.0

### Minor Changes

- 0f2d1fb: PRI-1020: Owner-declared context windows (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001). A new optional `promptBudget` section in `.pd/config.yaml` lets the Owner declare a model's real context window (`declaredContextWindowTokens` + optional per-host `hosts` overrides). It is tier 0 of the injection budget chain — outranking host-reported windows and the model catalog — and scales the budget with the same formula as #2093 (262144 tokens → 4096 chars, cap 16000). This unblocks Codex/WorkBuddy hosts whose adapters carry no window facts and whose custom model ids can never match the installed catalog (previously locked at the 2000-char fallback forever). Console surfaces forecast under the declared basis when no fresh runtime observation exists; a fresh observation still wins. Delete the section to roll back to the previous behavior. Config validation fails loud on malformed values (policy plausibility bounds, closed host set, unknown keys).

## 1.295.3

### Patch Changes

- 4256244: PRI-1019：为 Codex RuleCode 接通经 Owner 认证的设计事实声明、生成能力检查和逐次运行时事实；缺失或失效事实会暂停依赖规则并显示原因。Console 提供范围登记与撤回入口；保留真实原则审批与逐工件激活流程。

## 1.295.2

### Patch Changes

- 765d5c4: Decouple the signal_confirmations batch consumer from the correction_observer flag (AUDIT-P2-04, 2026-10-21 remediation): the periodic cycle now starts when signal_collector is enabled (default on) even with correction_observer off (default), so persisted pending confirmations are consumed instead of remaining invisible permanent-pending records. Keyword optimization remains exclusively gated by correction_observer and is never silently enabled. Batch skips due to an unavailable classifier are now counted (stage2BatchSkipped) and pd config doctor classifies backlog-plus-skip as degraded with an actionable next action.

## 1.295.1

### Patch Changes

- c754ef5: Align RuleCode intent verification with the original Owner-attributed diagnosis evidence supplied to Scribe, while preserving lineage checks and trusted-approval requirements.

## 1.295.0

### Minor Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.

## 1.294.2

### Patch Changes

- 0dc0431: chore(deps): bump @sinclair/typebox 0.34.49 -> 0.34.52（#2087）。typebox 是 core / plugin / console 的运行时 dependency，console 随 installer 分发，故 core、plugin 与 installer 各声明 patch。

## 1.294.1

### Patch Changes

- bf5aed3: Introduce an opt-in WorkBuddy native current-user keyword Pain path using the shared high-precision detector, canonical Pain admission and Diagnostician task continuation. Expose effective keyword detection status; leave the feature off by default and preserve Codex ingestion consent boundaries.

## 1.294.0

### Minor Changes

- 6f33c29: PRI-966 G2: register the Learning Lab real-actor round contract (`learning-lab-actor-action-v1`) in OUTPUT_SCHEMA_REGISTRY and export its schema — lets the research actor reuse the production PiAiRuntimeAdapter structured-output machinery. Production runners never pass this ref (research-only consumer; wired and rehearsed offline in scripts/dev/principle-learning-lab, no real model calls).

## 1.293.5

### Patch Changes

- 1a127e2: 修复 RuleCode 新生成契约与路径事实，统一原则范围内的语义验收，并为经过逐规则复验的 Codex V2 规则接通运行上下文。

## 1.293.4

### Patch Changes

- b02ebb5: Connect WorkBuddy current-user explicit Owner pain submissions to existing governance admission and diagnostic task creation. Preserve native session/turn identity, unverified Owner evidence, bounded input rejection and model-visible receipts; retain Codex prefix behavior through the shared parser.

## 1.293.3

### Patch Changes

- 1eb5293: Upgrade the Pi runtime dependency from @earendil-works/pi-ai / pi-agent-core 0.85.1 to 1.2.0 (SPEC-PD-PI12-COMPAT-001). Migrates the three runtime adapters to the Pi 1.2 agent-loop contract: the system prompt now rides the transcript as a leading system message (also fixing the duplicated user message in every L2 request under 0.85.x), shouldStopAfterTurn is replaced by finishTurn with the upstream canonical error/aborted guard, convertToLlm passes the system role through, and the ToolCall extraction predicate adopts the SDK type (arguments narrowed to JsonObject). Regenerates all installer release locks on the Node 22 / npm 10 toolchain; pi-agent-core's runtime dependency tree shrinks to pi-ai + typebox. No governance, activation, or approval behavior changes; Artificer keeps fail-closed semantics (no L1 fallback) and the Owner-Evidence gate is untouched.
- d91b9e0: PRI-1011: an LLM run whose output budget the provider rejects now recovers instead of burning all retries on the same rejected value.
  
  - core: `completeWithRetry` recognises the "requested max_tokens exceeds the maximum output tokens" signature (resolved error responses and thrown errors alike) and halves the budget for the next attempt of that same run — a profile that was never rejected keeps sending exactly what it sends today. A profile that relies on pi-ai native defaulting gets an explicit number for the retry, because resending `undefined` would resend the value the provider just rejected.
  - The ladder stops at a 4096 floor: below that a structured answer is routinely cut off, so further halving would trade a provider rejection for a silent truncation. At the floor the run still fails loud as `execution_failed` with the provider evidence intact.
  - Each step emits an observable `llm_max_tokens_downshift` event (from/to, provider, model, attempt, provider evidence), so the Owner can see what was tried rather than only that something failed.
  - Rate limits, timeouts and unrelated 4xx keep their existing classification and trigger no downshift.
  
  This release train patches `@principles/core`; the correction observer and the other internal agents call it through the bundled `principles-disciple` plugin, and the installer bundles the plugin, so both must be declared in the same plan (release-intent rule N-5/C4). No plugin or installer code changes.

## 1.293.2

### Patch Changes

- c5f03c8: SPEC-RULECODE-QUALITY-001 A（PRI-995）：RuleCode 可信生成与运行时保护。① 共享门禁对 requiresContextVersion:2 规则强制暂停——provider 缺席/返回 undefined/坏对象/抛异常/schema 合法 unavailable/整体超时时，跳过该 V2 规则（带故障种类警告，evaluatedLiveRules=0），不再把 truthy 不可用上下文当可执行；健康 V1 规则照常执行，shadow 不影响 live。② 新增 artificer 意图依据前置门（消费循环内、构造 runner 之前、零生成调用）：scribe 工件必须带 intentContract 与机器可读 executionConditions，声明的外部可信事实须经宿主 trustedFacts 口可解析；缺失/损坏/冲突映射到 needs_human_review 可审阅停点（intent_unverified/intent_conflict/trusted_fact_provider_absent 等稳定 reasonCode），runner 内置防御镜像杜绝直调绕过；通过时写入带版本与材料摘要的派生核查记录（证据而非通行证，每次重derive）。③ 源 I/O 瞬时故障与 Owner 缺样例分离：重启持久的 1-then-2 周期退避、连续 3 次进 source_fault_persistent 终态（非 Owner 标签）。④ 生成提示删除"最近似代理/params 前置条件当证据"指导（原自填批准产物根源），新增 INTENT EXECUTION CONDITIONS 块；scribe 契约 v8 增加 executionConditions 输出。⑤ 样例包校验新增同输入相反标签冲突检测；deadline 早退补 evaluatedLiveRules=0 观测。

## 1.293.1

### Patch Changes

- 807fcab: 修正纠正词库到顶后学习通道冻结的根因：满 200 词时按证据淘汰最没用的学习词（seed/user 永不被淘汰），不再抛错；UPDATE/REMOVE 与 ADD 共用同一条词身份规则，未命中只记一次可读跳过；拒绝把动作词当 term 入库；学习不再删除 Owner 播种词；每次词库变更进 SYSTEM 日志。Stage2 回写不再用判词覆盖命中词，观察员据此拿到真实的 REMOVE 证据。

## 1.293.0

### Minor Changes

- 574954a: PRI-990: single-task failed recovery — pd runtime recovery failed-task --task-id <exact> (dry-run default, CAS-guarded confirm, explicit --reset-budget for exhausted budgets, recovery_actions.jsonl audit with previousAttemptCount). Core: recoverSingleFailedTask + inspectFailedTaskRecovery strict path; legacy batch recoverFailedTask upgraded to the same CAS precondition with unchanged observable behavior.

## 1.292.2

### Patch Changes

- eaf52c4: PRI-981 (SPEC-PD-IAER-001 FR-01/FR-05): add the shared, side-effect-free evidence readiness gate (`assessEvidenceReadiness` + `EvidenceReadiness` contract, runtime-v2 internalization) and harden ArtificerRunner so a missing or invalid BehaviorExamplePack fails as a structured permanent `input_invalid` (PDRuntimeError with reasonCode/nextAction) instead of a plain retryable execution failure. A missing pack no longer burns retry attempts or reaches the model.
- eaf52c4: PRI-982 (SPEC-PD-IAER-001 FR-02/FR-04/§4.2): consumer-side evidence preflight + authoritative channel routing for Artificer. The shared consumer cycle resolves the target channel from `pi_metadata.channel` (seed-time bridge authority): only `code_tool_hook` tasks enter ArtificerL2, prompt-channel tasks keep their legal non-L2 pipeline, unresolvable channels refuse to guess. `code_tool_hook` tasks pass a new `preflightArtificerOwnerEvidence` gate BEFORE any runner construction: no Owner selection or an invalid one atomically transitions the task to `needs_human_review` (CAS via `updateTaskIfDiagnosticJsonUnchanged`, humanReviewContext with the stable FR-04 reasonCode + nextAction) with zero LLM calls, zero run records and no attemptCount consumption; a missing host `behaviorEvidence` port degrades observably and leaves the task pending (SPEC §6.2). New optional PITaskMetadata field `ownerEvidenceSelection` (single shape authority shared with the readiness gate; bad values fail the whole metadata closed). The OpenClaw auto-consumer wires the production `BehaviorExamplePackAssembler` through the port (same assembly contract as run-rulehost). ArtificerRunner/prompt builder become channel-aware so the evidence contract no longer kills prompt-channel tasks, while injected packs keep full v2 echo protection on every channel. New telemetry events `artificer_evidence_readiness_checked` / `artificer_blocked_on_owner_evidence` (the latter persisted via the workspace critical-events allowlist).
- eaf52c4: PRI-983 (SPEC-PD-IAER-001 FR-03/FR-06/FR-07): Owner evidence attach and controlled resume. New `pd runtime internalization evidence list|attach|resume` command group (all default dry-run, `--confirm` mutates): list surfaces Artificer tasks blocked on evidence (needs_human_review + stable FR-04 reasonCode) with pain linkage, missing fields and next actions; attach assembles through the production BehaviorExamplePackAssembler and persists the Owner selection into `pi_metadata.ownerEvidenceSelection` via the narrow diagnosticJson CAS with new provenance fields (revision, contentDigest, ownerOperation, attachedAt — ABSENT=legacy, single shape authority shared with the readiness gate); the task stays needs_human_review (attach never unblocks). resume re-assembles, verifies the stored sha256 contentDigest (mismatch → `owner_behavior_examples_stale`; cross-session → `owner_behavior_examples_scope_mismatch` via a new typed, structural scope-error classification in the plugin assembler — no message sniffing) and performs the atomic authority reset through the single recovery authority `ownerRetryNeedsHumanReviewTask`, which gains an optional CAS precondition (expected diagnosticJson + expected status) so at most one concurrent resume wins (T06); the attempt-budget reset is explicit, digest-verified and audited with previousAttemptCount in the existing `.state/recovery_actions.jsonl` append-only log. FR-07: the run-rulehost BEP gate and its confirm-time assembly now derive refusal reasons from the same shared Evidence Readiness judgment (`assessEvidenceReadiness`) the consumer preflight uses — identical inputs produce identical stable reason codes on both production entries, with no V1 fallback and unchanged command parameters. New telemetry events `artificer_owner_evidence_attached` / `artificer_owner_evidence_resumed` (bounded payloads, no raw trajectories).
- eaf52c4: PRI-984 (SPEC-PD-IAER-001 FR-08): unified run-correlation payload for the Artificer evidence telemetry. `artificer_evidence_readiness_checked`, `artificer_blocked_on_owner_evidence`, `artificer_owner_evidence_attached` and `artificer_owner_evidence_resumed` now carry a single shared correlation block (`artificer-run-correlation.ts`, one definition, no per-site drift): taskId, attemptNumber (the task's attemptCount at event-write time; post-resume that is the new budget start certified by the authority reset), workspace, agentKind ('artificer'), executionMode ('preflight' | 'recovery'), a reasonCode on every event (the FR-04 code where one exists, otherwise the operation status — previously the ready/attached verdicts carried no reason field), and evidenceDigestPrefix (first 12 chars of the behavior-pack contentDigest — auditable without pack content; previously only the blocked/attach/resume paths referenced evidence). persistentRunId / adapterRunId stay semantically absent by design: every event fires before the lease-minted run row exists (consumer preflight runs on a dry-run wake — zero run rows) or outside any runtime invocation, and no placeholder ids are fabricated; the correlation joins the next lease's deterministic `run_<taskId>_<attempt>` row through (taskId, attemptNumber), proven on real SQLite by the recovery T10 integration test. The consumer cycle passes its workspaceDir into the preflight so production payloads always identify the workspace. rc-8: bounded scalars only — no raw tool output, no private trajectories.

## 1.292.1

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.

## 1.292.0

### Minor Changes

- 5e794be: WorkBuddy third host shared contract: GovernanceHostKind and evidence source-kind unions widen with 'workbuddy'; hook-log anti-forgery parity; intervention capability-declarations CHECK migrated (row-preserving).

### Patch Changes

- 6e60d84: SPEC-CODEX-PAIN-CLOSURE-001: Codex 痛苦反馈闭环修复。
  
  - CR-01（PRI-960）：工具执行结果三值契约（success/failure/unknown）——缺失退出码不再伪造为 0，snake_case/camelCase 退出码全位置读取；tool_calls 增补 tool_use_id 连接列；consent 门控的 transcript 事实路径把文本型 live 观测升级为宿主核实的最终结果。
  - CR-02/CR-03（PRI-958/959）：明确 Owner 陈述（--owner-statement / PD记录痛苦：前缀，≤500 字拒绝不截断）仅满足空输入证据准入条件；候选行新增 admission_json——不可变评估历史 + 当前指针 + 独立处理进度域；CLI intake 写入许可以持久化完整门禁为准（部分检查仅作快速预拒）。
  - CR-05：诊断成功后的准入/收编/seed 断点由 worker 有界续接（不重跑诊断 LLM，最多 3 次自动尝试，终态可读）。
  - CR-06：pd pain retry 支持 --owner-statement/--dry-run/--confirm 的授权恢复语义。
  - CR-07：Codex 用户消息 `PD记录痛苦：<反馈>` 前缀入口（UserPromptSubmit Hook，登记→任务→回执，无 LLM，幂等）；插件交付 pd-record-pain skill。
  - CR-08：worker 周期活性事实持久化（readiness ≠ liveness）；pd codex worker --status 与 Companion 分开报告活性。
- 0f94f8c: PRI-954 (R1 F10): bounded stage fairness for the internalization consumer — oldest-ready-stage-first.
  
  - core: `InternalizationQueueReadModel` ReadyTask entries now carry the task row's `createdAt` (queue age; additive field, falls back to the hydrated pi-metadata timestamp for legacy rows) so consumers can implement age-based fairness without a second query.
  - host-runtime: `runInternalizationConsumerCycle` starts each cycle's stage scan at the stage owning the globally OLDEST ready task instead of always dreamer-first. Under a continuous stream of new dreamer tasks (each real Pain creates one) downstream stages (philosopher → … → rollout_reviewer) were previously starved for an unbounded number of cycles — measured at 35+ minutes philosopher starvation with a 13-deep backlog in the 2026-10-13 dogfood run. The new order removes the priority-order starvation (the oldest ready task is served before newer arrivals) with no concurrency, no persisted scheduler state (works across one-shot `pd codex worker --once` processes), and with leases, idempotency, dependency order, and single-task-per-cycle semantics unchanged. Ties keep the original priority order; tasks without a readable createdAt never jump the queue.
- 4ba83b7: PRI-955 (R1 F11): the Console no longer equates "no failed tasks" with "the pipeline is healthy".
  
  - `GET /api/v1/failed-tasks` now returns a derived `pipeline` health block computed on read from the same state.db facts the list already uses — no new persistence, no second truth. Counts come from an exact read-only COUNT(*)/MIN/MAX aggregate scoped to learning-pipeline runner kinds (pendingCount is never a LIMIT-truncated list length; the progress timestamp ignores succeeded tasks outside the learning pipeline). Status semantics: `stalled` (work waiting, no progress inside the window), `backlogged` (work waiting, still progressing — with its own nextAction), `healthy` (nothing waiting plus fresh runner-kind progress evidence), `disabled` (internalization_auto_consumer off — learning cannot advance), `unknown` (unreadable counters or a fresh workspace with no evidence) — every non-healthy state carries a nextAction, and unknown is never reported as healthy. Status semantics: `stalled` (work waiting, no progress inside the window), `backlogged` (work waiting, still progressing), `healthy` (nothing waiting plus fresh progress evidence), `unknown` (unreadable counters or a fresh workspace with no evidence) — every non-healthy state carries a nextAction, and unknown is never reported as healthy.
  - Failed-tasks page: the empty copy no longer claims "PD 管道运行正常"; it states the fact ("当前查询范围内没有失败任务") and renders the learning-queue health card (both zh-CN and en). The card also renders above the list when tasks exist.
  
  Dogfood evidence (2026-10-13, F11): a 13-deep philosopher backlog starving for 35+ minutes was reported by this page as "没有失败任务。PD 管道运行正常。"

## 1.291.6

### Patch Changes

- 69fa3f3: chore(deps): bump js-yaml 5.4.1 -> 5.4.3（#2011）。js-yaml 是 core / host-runtime / plugin / pd-cli / console 的运行时 dependency，console 随 installer 分发，故这 4 个可发布包与 installer 各声明 patch。

## 1.291.5

### Patch Changes

- 4e56337: Derivation-fidelity obligations for the internalization chain (Phase 1 acceptance r6). Live-chain evidence (p1-final r4 chain, 2026-10-12) showed the chain dying on a rule demanded to read "Owner write-confirmation records" from `input.context` — a field the RuleHost stateless single-call contract does not carry — because (a) the Scribe promoted a diagnosis **implementation recommendation** (a design proposal for persisted confirmation records) into `intentContract` as if Owner-mandated while silently narrowing the Owner's "ALL protected/ access (including read-only) requires confirmation" to write-only gating, and (b) the judge, treating the contract as the definition of correctness, put the unexpressible check into `requiredChanges`. Two additive prompt-contract clauses, no schema/validator/oracle/replay/routing changes: Scribe `scribe-output-v1.prompt.v6` adds OWNER-SOURCE GROUNDING (contract requirements must be grounded in the diagnosis's Owner-attributed statements, never in implementation recommendations; carried derived mechanisms must be marked `derived_mechanism:` in risks; every Owner-attributed requirement not carried into the contract must be declared with a structured `owner_requirement_gap:` risks entry — silence about a dropped requirement is a fidelity defect). Evaluator `evaluator-output-v1.prompt.v9` adds RULEHOST EXPRESSIBILITY (requiredChanges may only demand behavior the stateless single-call contract can express; demands presupposing new input go to concerns). r6 review round (2026-10-12) then bumped both contracts again: scribe `scribe-output-v1.prompt.v7` moves gap disclosure into a STRUCTURED `ownerRequirementGaps` output field (validated, machine-consumed — the free-text risks prefix had no downstream consumer), and evaluator `evaluator-output-v1.prompt.v10` replaces the concerns-prefix mismatch protocol with a STRUCTURED `evaluation.mismatchFindings` field (the prefix scan mis-routed a negative-sentence mention to human review on a live chain) and separates four situations — a disclosed derived implementation choice is NOT a divergence; false attribution to the Owner and defeating Owner-attributed requirements are; RuleHost-inexpressible requirements follow the EXPRESSIBILITY path and route to the Owner through concerns and the pipeline's gap surface instead. scopePrecision is unchanged: a declared limitation never auto-passes misblock/miss checks. Obligation regressions were executed red against the pre-fix code, then green; internalization suite 80 files / 1190 tests PASS.
  
  **pd-cli (@principles/pd-cli)**: the rulehost pipeline reads the scribe's structured `ownerRequirementGaps` and carries them on EVERY post-scribe outcome — candidate-ready, text-principle-only, identity-unverified, enqueue-failed, and all post-scribe rejection paths (`RuleHostPipelineResult.ownerRequirementGaps`, via `withGaps`/`readScribeOwnerRequirementGaps`). Declared gaps therefore reach the Owner on any outcome and can never silently count as satisfied.

## 1.291.4

### Patch Changes

- 3c98904: Wire the evaluator's failed-case `caseInput` into the CLI adversarial feedback formatter (`formatAdversarialFeedback`). Phase 1 final acceptance review found that #1986's `caseInput` field reached the persisted evaluator artifact but not the repair loop it was built for: `formatAdversarialFeedback` is the ONLY feedback channel into loop-created round-2 Artificer tasks (the PRI-509 repairPayload channel does not apply to them), and it rendered only `caseId | attackType | expected vs actual | rationale`. Live-chain evidence (p1-final sandbox, 2026-10-11): the real round-2 task's persisted diagnosticJson carried exactly one verdict line — `v2-path-boundary [boundary]: expected block, got allow — validation_failed: Expected block but got allow` — with no failure path and no context facts, so the artificer repaired blind and the chain was rejected on the same deterministic case twice. Failed cases now append an indented `caseInput:` continuation line (already bounded by the producer's shared 400-char budget; absent on legacy artifacts renders nothing). Formatter-only change: validator, oracle, and prompt contracts unchanged.

## 1.291.3

### Patch Changes

- 4b84634: Carry the failed adversarial case's defining input into the repair round and document the context.facts field semantics in the Artificer prompt (contract v10 → v12). Live p1-closeout chain evidence: with the #1982 pairing fix active, artificer r2 converged (2 template failures → 1) but the remaining `v2-path-boundary` failure was unactionable — the repair evidence named only `Expected block but got allow`, dropping the case's tool/params/context facts and authored rationale, and the prompt never defined what `priorReadOfTarget`/`readCount` mean. Failed-case entries now carry a bounded `caseInput` summary (rc-8) rendered as an `Input:` line in the repair prompt. CONTEXT MODE states the facts semantics as WINDOW-OBSERVATION FACTS ONLY: v11's allow/block mapping (yes = legitimate edit, 0 = fresh session, no+>0 = block) claimed more than the fields prove — a read count cannot establish Owner confirmation, file pre-existence, or sibling relation — and v12 replaces it with an obligation to report unverifiable constraints as observation gaps in `risks`. Review round 2: the params digest is TARGET-FIRST — the case's own target (path/file_path via the existing resolveCasePathParam contract) gets an independent budget written ahead of content fields, so legal edit payloads with long oldText/newText can no longer evict `protected/…` from the repair input; a long target truncates visibly inside its own budget, and a case with no derivable target says so explicitly. Validator, templates, and oracle unchanged.
- 4b84634: Give the Evaluator judge the host's OWN tool-to-kind mapping as the kind authority (contract v6 → v8). Live p1-closeout chain evidence: a rule whose write gate branched on `input.action.canonicalKind === 'write'` passed the FULL deterministic replay, yet the LLM judge returned needs_revision claiming "edit/apply_patch return allow" — the prompt's tool catalog carried tool NAMES without any kind mapping. The first fix (v7) over-corrected by claiming every writeTools entry dispatches as 'write'; the real OpenClaw catalog is a RISK grouping whose writeTools also includes a shell tool dispatching 'execute' and an agent-delegation tool dispatching 'agent'. v8 projects the runner's existing host semantic context into the judge prompt as `input.hostToolKinds` (no second mapping table), marks the catalog as never-a-kind-table, keeps unknown when no mapping is present, and re-allows concrete evidenced parameter-shape coverage flags. Replay gate, validator, and decision thresholds unchanged.

## 1.291.2

### Patch Changes

- 10d7e4b: Derive write-context templates from one complete, compatible positive example. Fail explicitly when required templates cannot be derived, before auxiliary cases can make an incomplete replay appear successful.

## 1.291.1

### Patch Changes

- 11fd509: Artificer prompt contract v10: state the Owner-labelled case echo obligation the v2 output gate enforces — a missing or renamed caseId is rejected, while a kept caseId is restored from the authoritative pack before validation — so v2 rule generation stops failing on cases the model was never told to carry.

## 1.291.0

### Minor Changes

- ec96a95: PRI-915: make principle-ledger availability decidable so identity refusals no
  longer misreport a transient outage as data drift.
  
  - `readLedgerFileState(stateDir)` (new): returns the ledger store plus a
    `LedgerFileAvailability` tri-state — `ok` / `empty` (no file or zero-byte
    file: a true empty ledger) / `unreadable` (exists but read/parse failed,
    with the underlying problem). `loadLedger` behavior is unchanged.
  - `PrincipleTreeLedgerAdapter.isAvailable()` (new): false only when the ledger
    file exists but cannot be read.
  - `LedgerIdentityChecker` gains the required `isAvailable()`; production and
    test implementations are updated.
  - `resolveLedgerActivationId` reports `ledger_unavailable: …` instead of
    `principle_not_in_ledger` while the ledger is unreadable (direct and lineage
    paths).
  - `EvaluatorRunner` identity stamp gains the fifth failure reason
    `identity_source_unavailable` (checked before membership) and
    `ScribeRunner` reports `ledger_unavailable` in its skip event reason.

## 1.290.0

### Minor Changes

- d5732f8: PD v2 Phase 1 Evidence Foundation (ADR-0027): normalized intervention evidence ledger.
  
  - core: intervention evidence contract + deterministic normalizer (rc-1..rc-5 trust boundary, anti-forgery cross-field rules), append-only SQLite ledger tables inside the existing state.db (idempotent same-source replay, reported source conflicts, immutable records, activation occurrence snapshots), busyTimeoutMs connection option, and the four-query audit read contract.
  - host-runtime: shared intervention evidence ingress — the single validated entry every host source uses; never throws, never waits on locks (busyTimeoutMs 0), degrades with structured reason + nextAction.
  - openclaw-plugin (principles-disciple): evidence wiring on both legacy and shared routes — prompt delivery attempts (submitted/attempted, host consumption never claimed), enforcement chains on gate block/auto-correct (runtime_loaded delivery, runtime_verified application with explicit proof boundary, episode, effect), agent_claimed self-report mirroring; gated by the existing principle_receipt_ledger flag.
  - codex-adapter: evidence adapter on the shared ingress — UserPromptSubmit delivery attempts after the durable event-log line, deny chains recorded only after successful stdout encoding; honest capability matrix (self_report Unsupported, enforcement Unknown per PRI-780).
  - create-principles-disciple (ships pd-console): four read-only evidence-audit queries under /api/v1/receipts/evidence-audit plus the authenticated Owner outcome input POST /api/v1/evidence/outcomes (closed body contract, server-derived actor), and an evidence-audit section on the principle detail page.
  
  No effectiveness scoring, ranking, or automatic governance action anywhere (Phase 1 records facts only).
- 0b981bb: 提示词容量与生效反馈修复（PD_PROMPT_CAPACITY_V1，阶段 A/B1/B2/C）：
  
  - core：`listEntryLine` 列表行格式单一权威；prompt 版本替换——dispatcher `supersedeActivationId` 通道 + state store 单事务 `replacePromptActivation`（新激活+不可变 supersede 决策+旧版停用，故障回滚不留双活）；`detectPromptReplacementTarget` / `buildOwnerRevisionArtifact`（复用真实 Scribe 内容合同）；Scribe prompt v5 正文最短充分要求。
  - host-runtime：宿主事实绑定的有效注入路由解析（声明∪pain_events，Codex 恒共享、OpenClaw 按 flag、未知不猜测）；投影合同扩展（unit/计费范围/超长透传/诊断截断标记）；单一 `checkPromptArtifactDeliverability` 写入前预检；激活级注入状态读取；注入事件诚实读模型（无日志=unknown 非零）。
  - pd-cli：`pd activation approve --target-host` + prompt 写入前容量门（拒绝零写入、单一 JSON、结构化 nextAction）。
  - console（随 create-principles-disciple 发布）：审批预检门与 422 拒绝、未确认宿主横幅与请求级目标宿主、激活页注入状态与「修改为可注入版本」入口、替换事务 UX。

## 1.289.2

### Patch Changes

- 6365e2e: R7: the two candidate→ledger read/audit surfaces are now reuse-aware. `pd trace`
  (`PainChainReadModel`) resolves a consumed candidate into the ledger through BOTH
  expressions — `derivedFromPainIds` (created) and `Principle.reuseEvidence[]`
  (resolved into an existing principle by a reuse decision, zero ledger growth by
  design) — so a successful reuse chain traces as `succeeded` with the reuse target
  in `ledgerEntryIds` instead of the false `degraded/ledger_write_failed`.
  `auditCandidateLedgerConsistency` (pd health / pd candidate audit, now one shared
  judgment) no longer flags by-design-absent candidates as missing: reuse-resolved
  candidates are counted in the new additive `reusedResolvedCount`, and consumed
  candidates whose `recommendation_kind` never targets the Principle Ledger (rule /
  implementation / prompt / defer; fail-closed unknown kinds) are counted in
  `nonLedgerKindCount`. Only a consumed principle-kind candidate with no resolution
  anywhere remains true drift (`missingLedgerEntryIds` lists them). On the R7
  production workspace this drops the audit from 63 missing (52+ kind/reuse false
  positives masking real drift) to 5 true-drift entries. No write path changes.
  Audit error results additionally surface the bounded underlying failure reason
  (e.g. a stale state.db schema) with a concrete next action instead of a generic
  refusal, on `pd candidate audit` and every surface sharing the judgment.

## 1.289.1

### Patch Changes

- 0139c88: PRI-939 Option A — reuse gate degradation visibility. The semantic reuse evaluation's unavailable state is now Owner-visible: reuse_gate_triggered and reuse_evaluation_unavailable persist to the workspace critical-events.jsonl sink (recommended deliberately excluded — no second decision log), the four short-lived CLI commands (pain record / pain retry / diagnose / candidate review) emit through a workspace-scoped telemetry emitter instead of the unsubscribed singleton, the intake gate carries the hook outcome on the CREATE result so CLI outputs show why duplicate protection did not run, and `pd health` summarizes the last unavailable event. Gate behavior unchanged (Rule 4, park semantics, reuseDecision/reuseEvidence untouched).

## 1.289.0

### Minor Changes

- df9e555: PRI-917 v0.3.3 (OD-PRI917-05): Reuse Review Gate — automatic candidate intake now consults the semantic reuse evaluation capability before creating a Principle.
  
  A `reuse` recommendation parks the candidate (`refused/reuse_pending_owner`): no Principle is written, no evidence is appended, the candidate stays pending for the Owner, and the bridge emits an observable `reuse_gate_triggered` event plus a `reuse_review_required` outcome pointing at `pd candidate review --decide reuse|create`. `create`/`uncertain` recommendations and every evaluation failure degrade to normal creation (learning never blocks). `reuseEvaluation.enabled=false` restores the exact pre-v0.3.3 behavior.
  
  Also fixes the R5 "two-heads-block" defect: `pd candidate review --decide reuse` no longer lets the PRI-442 admission pre-check reject low-confidence candidates — a reuse verdict creates nothing, so the ledger-quality gate does not apply (the `--decide create` pre-check is unchanged).
  
  PR review fixes (4×P2, PRI-938): the bridge cache key now folds in the reuse-gate switch so a long-lived host picks up `reuseEvaluation.enabled` toggles in both directions (T11 rollback without a restart); mixed batches and replays keep parked candidates visible (`reuse_review_required` degraded outcome, Codex worker `reuseReviewRequiredCandidateIds`, OpenClaw `PAIN_SERVICE_REUSE_REVIEW_REQUIRED` log gated on the park disposition); `pd diagnose` / `pd pain-retry` render parked candidates with review guidance and exclude them from `internalize` next-action lists.
  
  Follow-up review fixes: evaluation profile and timeout changes invalidate the cached reuse hook. Replay verifies the original diagnosis admission and performs a read-only reuse check before reporting a parked candidate, preserving failed-intake and gate-disabled behavior without additional persisted state.
  
  Owner-approved configuration hardening: constructing CandidateIntakeService with both reuseRecommendation and reuseDecision now fails explicitly before either callback or any candidate mutation, instead of silently prioritizing the decision channel.

## 1.288.1

### Patch Changes

- d37e61a: PRI-917 v0.3.2 review fixes (PR #1902 review findings, 2 P1 + 4 P2).
  
  principles-core: the missing-profile warning in the effective config now
  judges the RESOLVED enabled value (legacy configs without the
  reuseEvaluation section no longer silently skip it); isValidReuseEvaluation
  Output delegates to the full trust boundary (closed field set + cross-field
  rules) instead of the bare open-field-set schema check.
  
  pd-cli: a source=default OpenClaw profile resolves in delegated mode in the
  runtime-adapter-resolver (identical semantics to
  pain-signal-runtime-factory's validateRuntimeConfig) — the semantic reuse
  evaluation capability now actually RUNS under the default configuration
  instead of permanently degrading to unavailable; the evaluation timeout
  falls back to the resolved profile's own timeoutMs; a hallucinated
  selectedPrincipleId is downgraded to unavailable
  (selected_principle_not_in_shortlist) instead of being shown as an
  executable recommendation; the production-validation E2E creates its
  workspace under os.tmpdir().

## 1.288.0

### Minor Changes

- cc8c84a: PRI-917 v0.3.2 — Semantic Reuse Evaluation Capability (five-layer merge train).
  
  principles-core: reuse-evaluation-output contract (closed field set +
  cross-field rules), ReuseEvaluationRunner (proposal-only, PDRuntimeAdapter +
  structured-output-repair), reuseEvaluation config section, profile-id
  runtime resolution, reuse_evaluation_recommended/unavailable telemetry
  events.
  
  pd-cli: pd candidate review shows the semantic evaluation (advisory — the
  Owner decides; observable degrade to lexical-only), and reuse_selected
  intake outcomes report the resolution instead of a refused-write error.
  
  Governance boundary unchanged: the capability only RECOMMENDS; the Owner's
  verdict is recorded exclusively in Principle.reuseEvidence[]. No new
  database, decision storage, relationship entity, capability registry, or
  agent registration.

## 1.287.8

### Patch Changes

- 0939eac: fix: address PR 1900 review findings — admission gate bypass, reuse proposal validation, CLI contract hardening, and telemetry registration

## 1.287.7

### Patch Changes

- b50ec74: `pd pain retry` no longer dead-ends on a failed diagnosis task: it now
  recovers the failed diagnostician family (parent + rootcause/distiller/router
  stages) through the shared recovery authority before re-running, and a
  surviving `lease_conflict` says so with a nextAction pointing at
  `pd runtime recovery failed-tasks`. Both CLI diagnosis paths
  (`pd diagnose run` and `pd pain retry`, including dead-letter replay) now
  write the `pain_diagnoses` attribution ledger when the
  `pain_diagnosis_persistence` flag is on — the result reports
  `attempted` / `disabled` / `skipped_no_pain_lineage` honestly instead of
  silently dropping the attribution row (PRI-934, PRI-935).

## 1.287.6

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

## 1.287.5

### Patch Changes

- da4c731: Identity **writer** boundary (PRI-911A, third gate after the Type Boundary #1851 and the Activation Identity Boundary #1856): `pi_artifacts.source_principle_id` can now only ever hold a **canonical ledger UUID or NULL** — never title/`T-NN`/other display text. Audit trail: `docs/audit/identity-writer-hardening.md`.
  
  **W1 — DreamerRunner no longer carries an LLM-asserted identity.** The runner wrote `output.sourcePrincipleId` straight onto the artifact column; after `stripFabricatedCorePrincipleIds` the only value that can reach it is a Historical Core Principle registry id (`T-NN`), which is not a ledger principle. The column is now left empty and the assertion is reported via `dreamer_identity_assertion_not_carried`. The value still rides in `contentJson`, so the Activations console's Bug-O L1 'unlinked' display is unchanged — stamping the real identity remains ScribeRunner's ledger-verified job (PR #1856 I2).
  
  **W2 — EvaluatorRunner's rule stamp replaced its lenient chain.** Rule assembly previously resolved the identity through column → `contentJson.principleId` → `contentJson.sourcePrincipleId` → `principleDraft.title`, which is exactly how philosopher titles became durable identities in the column. Assembly now reads the bearer's `source_principle_id` column only, gates it through `canonicalLedgerPrincipleId` — the value-level gate split out of PR #1856's `resolveActivationPrincipleId`, so there is still exactly one UUID parser in the repo — and, when the host injects the new optional `EvaluatorRunnerDeps.ledgerIdentity.hasPrinciple`, verifies ledger membership. Outcomes: `evaluator_identity_stamp_success`, or the rule written with a NULL identity plus `evaluator_identity_stamp_failed` carrying `missing_identity` / `non_canonical_identity` / `invalid_identity` (`ambiguous_identity` stays with the bearer/lineage resolvers that can actually see multiplicity).
  
  **Rule assembly is deliberately NOT aborted on an unverified identity** — PR #1856 established that identity gaps are enforced at the publication boundary (rule preserved, no approval subject, no activation), so a wrong identity no longer silently becomes a lost candidate; `evaluator_rule_assembly_failed` keeps its structural meaning. All three production `EvaluatorRunner` construction sites (host-runtime consumer cycle, pd-cli `createEvaluatorRunnerDeps` shared by RuleHost and `runtime internalization run-once`) are wired with the ledger check; unwired callers keep the shape-only gate. The wiring is no longer
  grep-maintained: `identity-writer-production-wiring.test.ts` fails if a production construction site
  drops the injection (or bypasses the sanctioned `createEvaluatorRunnerDeps` factory), or if an identity
  event name drifts away from `TelemetryEventType`. Rollback = revert; no schema change, no data migration, no new flag.

## 1.287.4

### Patch Changes

- 42f0f4a: Activation identity boundary is now **ledger-aware and end-to-end** (Phase 3, I2 + I3 — `docs/architecture/principle-identity-reconciliation.md`), fixing the Owner review of PR #1856 where the shape-only gate cut the live production chain.
  
  **I2 — production chain stamping (the missing half of the ADR §6).** `ScribeRunner` now resolves the ledger principle identity through the real chain and stamps it at write time: scribe context → dreamer artifact (`sourceDreamerArtifactId`) → dreamer task seed `diagnosticJson.candidateId` (fallback: the `dreamer-<candidateId>-<channel>` task-id spelling) → `ledger.listForCandidate` exactly-one. Stamping is fail-soft and observable (`identity_stamp_failed` / `identity_stamp_skipped` events; `task_succeeded` carries `sourcePrincipleId`) — an unresolvable or ambiguous chain writes the artifact unstamped instead of guessing. Requires the new optional `ScribeRunnerDeps.ledgerIdentity` dep; unwired callers are unchanged.
  
  **I3 — ledger membership, verified BEFORE the commit.** The gate moved out of the writers (they now only guard `kind` + `validationStatus`) into `ActivationDispatcher.resolveActivationIdentity`, which runs on **both** paths: `enqueueForApproval` (before the approval record — that record *is* the pre-commit state change) and `activateArtifact` (before the activation commit). Resolution states:
  - `direct_validated` — a stamped UUID that the ledger actually contains;
  - `candidate_lineage` — an unstamped artifact resolved through the dreamer lineage;
  - unresolved → `invalid_artifact`. A stamped-but-unknown UUID is data drift (`principle_not_in_ledger: <id>`) and never falls through to lineage guessing.
  
  UUID shape alone never proves membership. Writers no longer refuse identity-less artifacts (they lack ledger deps; the dispatcher is the single gate). Without `ledgerIdentity` deps the legacy strict UUID-shape boundary applies unchanged, so unwired callers keep prior behavior.
  
  Console / CLI / E2E fixtures were migrated to real ledger-backed UUID identities, and **all manual identity stamping in tests was removed** — the identity must now come from the production chain.
  
  **Every production dispatch site is now wired with ledger deps**, so the identity chain is not cut at any entry point:
  
  - `demo-story-a-runner` previously used the synthetic string `demo-principle-<runId>` as the artifact identity and built its dispatcher with no ledger deps — the new gate refused all three channels (`invalid_artifact`). It now mints a **real ledger principle** (`PrincipleTreeLedgerAdapter.writeProbationEntry`, `derivedFromPainIds: [demo-<runId>]`), stamps that UUID onto both artifacts (`makePrincipleArtifactRecord(runId, principleId)`), and passes `ledgerIdentity` to both dispatchers. The Story-A demo exercises the SAME identity contract production does instead of bypassing it.
  - `pd-cli` rollout-parity fixtures seed the durable ledger entry their scribe chain implies (a real principle UUID + `sourceRef`), matching what a production internalization produces.
  - The pd-console **E2E seed** (`scripts/e2e-seed.ts`) now seeds ledger-backed UUID identities for every `pi_artifact` it writes (10 stable UUIDs + `p-001`). Previously the seed pointed artifacts at non-UUID, non-ledger ids (`p-001`, `p-002`, `p-click-*`, `p-rulecode-*`), so under the fail-closed gate the happy-path approvals returned 500 (`no_principle_id_in_artifact`) and — worse — that gate reason **shadowed** the RuleHostWriter golden-trace schema check that `rule-host-writer-golden-trace.spec.ts` asserts. With ledger-resolved identities the gate passes and the schema check runs, so `golden_trace_schema_invalid` surfaces as the spec requires (its own regression contract). Verified locally: `focus-approve-flow` 2/2, `rule-host-writer-golden-trace` 4/4, BDD `focus-page` 1/1.
  - `resolveActivationPrincipleId` now **lowercase-normalizes** the resolved UUID: ledger keys come from `randomUUID()` (always lowercase), so an uppercase-but-shape-valid UUID previously missed `hasPrinciple` and was misreported as `principle_not_in_ledger`.

## 1.287.3

### Patch Changes

- 4ced615: OPT-002 (runtime-v2 barrel narrowing): the plugin's satellite bundles no longer pull the LLM SDK graph. Six shared plugin modules switched their VALUE imports from the `@principles/core/runtime-v2` barrel to the eight narrow leaf subpaths (type-only barrel imports unchanged; exported names unchanged), and `@principles/core` exports gained those additive subpaths (`./runtime-v2/store/workspace-leak-guard`, `./runtime-v2/feedback/redact-sensitive`, `./runtime-v2/types/event-types`, `./runtime-v2/trajectory-schema`, `./runtime-v2/internalization/{rule-host-input-builder,rule-context-v2,behavior-example-pack,tool-semantic-registry}`). governance-audit.js drops 2,783,013 → 70,786 bytes (−97.5%) and rulehost-evidence.js 2,826,401 → 60,244 bytes (−97.9%); bundle.js is byte-identical (4,151,557) — the main package keeps its LLM runtime through its own direct barrel import. `runtime-v2/index.ts` and all existing exports are untouched. A build-level satellite purity guard (`scripts/build/check-satellite-purity.mjs`, wired into `esbuild.config.js`) now fails any plugin bundle build that reintroduces pi-ai / pi-agent-core / anthropic / openai / genai / undici inputs into the satellite outputs, so the invariant no longer rests on discipline alone.
- de38d90: Principle Ledger write boundary (Phase 1 / PR1): candidate-origin writes to the Principle Ledger now require a validated `recommendation_kind === 'principle'`. Unknown, missing, or malformed kinds are refused fail-closed and reported as an explicit disposition instead of silently collapsing into a principle; candidate persistence, kind routing, and defer handling are unchanged.

## 1.287.2

### Patch Changes

- 99e6a8c: RAH-1 (PRI-905): production builds now exclude test code (tsconfig.build.json: *.test.*, __tests__/, __fixtures__/, *.spec.*), clean dist before building, and fail the build if compiled test artifacts appear in dist. Published dist shrinks accordingly (@principles/core tarball was ~57% test artifacts by size); runtime API, source layout and vitest behavior are unchanged. Test files are still type-checked via the new `typecheck` (tsc --noEmit) scripts, wired into verify:merge.
- 8b7b775: Security audit run-1 remediation (findings verified against eabbde6d, applied on ccc69252):
  
  - **RuleCode enforcement is now content-bound** (audit HIGH `rulecode-approval-content-unbound`): the production gate and the OpenClaw plugin RuleHost re-verify the current `pi_artifacts` row against the `activation_decisions.artifact_digest` recorded at Owner promotion time before compiling it. A workspace-local rewrite of `content_json` (or lineage fields) is now skipped with a structured `artifact_content_tampered` warning instead of silently executing unapproved code. Rows without a recorded decision (legacy activations) keep their prior behavior. Adds `mapPiArtifactRow`/`PiArtifactRow` exports (the single `pi_artifacts` row→snapshot mapping) so enforcement reproduces the promotion-time digest byte-for-byte.
  - **Replay evaluate is hard-bounded** (audit MEDIUM `rulecode.replay.in-process-evaluate-no-hard-timeout`): pre-activation replay runs each evaluate call through a precompiled vm script with a 2000ms hard timeout — a looping LLM-authored candidate now fails its replay case instead of hanging the console server, evaluator worker, or CLI process.
  - **Governance-store unavailability leaves a durable trace** (audit MEDIUM `gate-failopen-allow-on-state-corruption`): when `state.db` is missing or unreadable, the gate/plugin record a best-effort marker under `~/.pd/enforcement-health/` (outside the agent-writable workspace), and the console governance read model distinguishes "state.db deleted after initialization — enforcement degraded (fail-open)" from a never-initialized workspace.
  - **Console refuses unauthenticated non-loopback binds** (audit MEDIUM `pd-console-noauth-nonloopback-bind`): the loopback-only invariant now keys on the effective authentication state (token-less default included), not just the explicit `--no-auth` flag.
  - **Plugin honors an explicit conversation-access opt-out** (audit LOW `openclaw-plugin:conversation-access-autofix-overrides-explicit-owner-opt-out`): the auto-fix repairs only an absent `allowConversationAccess` flag; an explicit `false` (the documented turn-off) is preserved and surfaced as an honored Owner opt-out instead of being silently rewritten on every gateway start.
- 9d98f89: Test Diet 2.2-B3-B: move the split-pipeline cached LLM fixture out of the `__tests__` boundary. `test-double-runtime-adapter.ts` (production) imported it from `internalization/__tests__/__fixtures__/`, which made the runtime-v2 fixture a source of truth consumed across the test boundary; the file now lives next to its two owners as `runtime-v2/adapter/split-pipeline-fixtures.ts`. Data, export names and adapter dispatch behavior are unchanged — the only content edits are three relative type-import depths and the import paths of its five consumers. No behavior change.
- 92074a0: Test Diet 2.2-B3-C: remove dead PassThroughValidator scaffold from runtime-v2 diagnostician validator module. Zero consumers (no production or test imports, not in any barrel or barrel-surface fixture), superseded by DefaultDiagnosticianValidator. No behavior change.

## 1.287.1

### Patch Changes

- 75b4ac4: PRI-866 sourcePainId reader convergence: pd-cli's two inline sourcePainId parsers now delegate to the core canonical reader (exported from @principles/core/runtime-v2), and the rulehost pipeline dreamer-task lookup normalizes both sides at the comparison boundary — historical rows or queries carrying surrounding whitespace no longer miss their dreamer seed and are no longer rejected with a misleading no_dreamer_task_seeded.

## 1.287.0

### Minor Changes

- 8424d60: Baseline-cutover accounting for the unpublished source delta between the registry baseline (1.286.0, published from 7e8bf2f0) and current main: internalization pipeline behavioral fixes and additions (dreamer prompt builder, evaluator pain-reason echo, pitask metadata, formation context), owner-decision view contract, pain-to-principle service and sqlite task store changes, and the telemetry event registry — carried by PR #1766 (PRI-846) and PR #1781 (PRI-874). These source changes were never released: the version number alignment to 1.286.0 is a starting point, not a claim this content shipped.

All notable changes to this package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-04-17

### Added

- `PainSignalSchema`, `validatePainSignal()`, `deriveSeverity()` -- Universal PainSignal schema and validation (SDK-CORE-03)
- `PainSignalAdapter<TRawEvent>` -- Framework-agnostic pain signal capture interface (SDK-ADP-02)
- `EvolutionHook` -- Callback interface for evolution lifecycle events (SDK-ADP-05)
- `TelemetryEvent` TypeBox schema -- In-process telemetry event schema (SDK-OBS-05)
- `StorageAdapter` -- Abstract storage adapter interface for principle persistence (SDK-CORE-02)
- `PrincipleInjector` -- Framework-agnostic principle injection interface (SDK-ADP-03)
- `DefaultPrincipleInjector` -- Minimal framework-agnostic implementation with budget-aware selection and P0 forced inclusion (SDK-ADP-03, SDK-ADP-04)
- `OpenClawPainAdapter` -- Reference coding domain adapter for OpenClaw tool failures (SDK-ADP-07)
- `WritingPainAdapter` -- Reference writing domain adapter for text quality issues (SDK-ADP-08)
- `CodeReviewPainAdapter` -- Reference code review domain adapter for diff complexity, comment sentiment, and process violations (SDK-ADP-09)
- `describePainAdapterConformance` -- Conformance test factory for PainSignalAdapter implementations (SDK-TEST-02)
- `describeInjectorConformance` -- Conformance test factory for PrincipleInjector implementations (SDK-TEST-02)
- Performance benchmarks with p99 targets (SDK-TEST-03)

### API Freeze Commitment

As of v0.1.0, the following interfaces are frozen (Semver protected):
- `PainSignal` schema (all 12 fields)
- `PainSignalAdapter<TRawEvent>.capture()` signature
- `PrincipleInjector.getRelevantPrinciples()` / `formatForInjection()` signatures
- `InjectionContext` interface
- `InjectablePrinciple` interface

Any additions will be made as non-breaking changes (new optional fields, new interfaces).

### Validation

- PainSignalSchema validated against 3 domains: coding, writing, code-review
- Gap analysis: ZERO unfillable fields across all domains
- E2E pipeline validated: ReviewEvent -> PainSignal -> DefaultPrincipleInjector

### Package

- Initial release as `@principles/core` v0.1.0
- Published from `packages/principles-core/`
- Supports tree-shaking via granular exports map
