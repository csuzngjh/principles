# @principles/host-runtime

## 6.10.4

### Patch Changes

- 46799df: Use the same bounded correction observer deadline on all supported hosts, honor shorter parent/caller budgets, and distinguish verified model timeouts from invalid or explicitly truncated outputs. Also recognize API keys saved in the PD Console through the same credential resolver used at model dispatch, without exposing key values.
- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.
- Updated dependencies [46799df]
- Updated dependencies [e3516cc]
  - @principles/core@15.0.1

## 6.10.3

### Patch Changes

- 704e06b: Recognize a unique, valid Codex native-turn injection receipt recorded before the user observation timestamp in R5 preflight and immutable principle visibility verification.
- d266d1f: Converge the three-host intervention evidence recorders (OpenClaw, Codex, WorkBuddy) onto a shared `host-evidence-recorder` core in `@principles/host-runtime` while preserving each host's probe-verified capability declarations and honesty boundaries.
- 549a53d: Converge shared pain-receipt fallback pure primitives (`normalizeHostEventId`, `normalizeReceiptWorkspaceDir`, `readHostTargetTurnEvidence`) into `@principles/host-runtime` while preserving each host adapter's probe-verified tool-name gate, envelope parser, turn-id contract, prebound short-circuit policy, and diagnostic format.
- 39eed02: Converge Codex and WorkBuddy RuleContext v2 providers onto a shared `workspace-rule-context-provider` implementation in `@principles/host-runtime` while preserving Codex's design-gate attestation hook and WorkBuddy's strict per-host attribution boundary.
- 68204e4: Converge shared workspace worker tail steps (`runWorkerStage2CorrectionStep`, `runWorkerIdleTurnAuditStep`, and `runWorkerCorrectionObserverTail`) into `@principles/host-runtime` and delegate from the Codex, WorkBuddy, and OpenClaw workers.
- 99fe057: Keep authored INTENT on each user turn across hosts with a shared UTF-8 delivery budget and current-turn section receipts.
- e40a8ea: Distinguish a scoped OpenClaw injection receipt whose execution association cannot be proved from a missing receipt. The idle audit remains inconclusive without dispatching the model; existing positive proof requirements are unchanged.
- 4dd229d: Replayed Codex transcript evidence rows no longer pass replay time off as event time: when a transcript record proves its own timestamp, a verified-outcome row inserted by a from-zero ingestion is stamped with that recorded event time (untrustworthy or absent timestamps keep the documented write-time stamp). Catch-up results now flag a from-zero live-root ingestion (`initial` plus the stable `transcript_initial_ingest` warning), so a re-read stays observable on the success path instead of being indistinguishable from live activity. (PRI-1378)
  
  Normalize credible recorded times to fixed UTC millisecond precision, fall back to write time when future/invalid, and expose successful initial catch-up counts in CLI, service status, and the existing bounded Console ingestion-health window without classifying success as a degradation.
- b71e106: Distinguish a completed one-request idle audit with unusable model output from an execution whose completion cannot be verified. Invalid output still fails the audit.
- Updated dependencies [c37583f]
- Updated dependencies [99fe057]
- Updated dependencies [0a7a022]
- Updated dependencies [6461341]
- Updated dependencies [b71e106]
  - @principles/core@15.0.0

## 6.10.2

### Patch Changes

- 2839525: Route Codex deferred adaptive selection through the same shared scorer arbitration. An already-selected whole-prompt scorer prevents a separate background gap job for that turn, including replays.
- 93a83c6: Keep Codex transcript ingestion moving when a turn holds several user messages or Codex archived an old rollout. A follow-up the user sends while a turn is still running is stored as an additional message of the turn instead of holding the checkpoint forever; a lineage conflict now names the exact record to quarantine; a rollout Codex compressed to `.jsonl.zst` is a closed transcript, no longer a permanent worker degradation.
- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.
- 2b5e5a9: Deliver the same bounded Owner-authored INTENT on OpenClaw, Codex and WorkBuddy instead of shortening it on two hosts.
- a164bdb: Choose a single principle selection strategy for each prompt build, avoid running native-gap scoring alongside a configured session scorer, and use the shared implicit symbolic default for WorkBuddy. Reuse shared symbolic relevance admission for actionable small-corpus turns rather than injecting unrelated directives solely because they fit. Preserve Native fallback when the host lacks a trustworthy instruction or an unbound short input cannot establish relevance.
- 33b45ac: Apply the same authorized ordinary low-risk directive replacement policy to all host adapters when they supply a trusted rotation round. Never inherit another host’s feature grant, and retain exact final revalidation.
- Updated dependencies [b2843d1]
  - @principles/core@14.9.2

## 6.10.1

### Patch Changes

- ebec7a1: Settle worker liveness for its own invocation, even when a cycle throws or the supervisor confirms termination. Do not clear a later cycle.
- b84e238: Give bounded Codex catch-up both checkpoint and live-root opportunities across worker restarts; report verified ingestion failures separately from ordinary lag.
- 01145e4: Group repeated Codex catch-up warnings from bounded workspace logs and retire alerts only after verified checkpoint advancement.
- 5d1218b: Consolidate equivalent principle scoring batch accounting, remove unused duplicate intervention schema definitions, and keep independent Owner decisions visible beside pending approvals. Preserve the authoritative recovery, evidence and audit implementations in main.
- 250b3eb: Bind intent drift assessments to complete delivered sections and current workspace/language/version, and preserve exact rule-assessment task lineage and explicit manual submission.
- fa698d0: Keep idle audit preparation, unique observation reservation, daily budget, transport attempts, verified results, and completion uncertainty distinct. All three hosts use the same bounded selection, dispatch deadline and authoritative read report. No new audit retry loop, model substitution, or permission layer.
- 95556da: Use the existing profile availability contract for explicit pre-response SDK transport exceptions in the Pi adapter, rather than repeatedly trying output formats on a known unavailable route. Preserve the authorized profile order and existing response, deadline, single-request, and nonavailability guards.
- d0615be: Restrict stall host-source citations to active (`operational`/`promoted`) observations, enable Windows `codex.cmd` version probing with `windowsHide`, filter first live-block evidence in SQLite without loading full history, and validate custom `PLUGIN_DATA` directories in Codex setup before runtime installation.
- 496a60e: <!-- coderabbit-ai-generated:v1 -->
  
  <!-- coderabbit-ai-generated-section:v1:fbace3bceae75c173af7d386ee04b49f6b6b7f37f1242828de8f3a20558085f2 -->
  
  Show Companion notices by default. First live blocks and host restrictions include the rule name and approval time. Workspace evaluation failures show a failure title without an approval time and open the enforcement status panel. Cite a unique native `tool_call:<id>` in diagnosis prompts, keep the host source on stall inbox admissions, keep Codex plugin bindings out of the trusted bundle, and refresh an existing OpenClaw plugin when the workspace schema upgrades.
  
  <!-- /coderabbit-ai-generated:v1 -->
- 5c0e654: Allow all three hosts to prepare source-linked rule review drafts through the ordinary authorized native replay path, without a pilot-only permit or fixed reviewed phrase. Preserve independently verified pilot reviews, exact source and approval checks, and shadow-before-enforcement.
- 56d9e0d: Keep Codex and WorkBuddy Stage-2 correction candidates pending during explicitly reported classifier service outages, matching OpenClaw batch confirmation. Retain existing semantic retry and expiry boundaries and resume the same candidate when service recovers.
- d74aed9: Preserve the configured profile adapter's confirmed pre-response network and endpoint availability reasons in the shared signal classifier. All three hosts can distinguish exhausted authorized routes from semantic classifier failure without guessing provider messages or changing fallback policy.
- Updated dependencies [828fa0b]
- Updated dependencies [5d1218b]
- Updated dependencies [250b3eb]
- Updated dependencies [fa698d0]
- Updated dependencies [95556da]
- Updated dependencies [496a60e]
- Updated dependencies [5c0e654]
- Updated dependencies [f1bcde7]
- Updated dependencies [71650ef]
  - @principles/core@14.9.1

## 6.10.0

### Minor Changes

- 94cf544: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.
- 29d2662: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2: add `intentFocusBoost` re-ranking in `local_symbolic` (preserving `relevanceThreshold` and idle-turn silence), dual-channel conversational intent proposals with 4 anti-whiplash guardrails (`intent_proposal_observations` & `intent_proposals` in `trajectory.db`, TTL/FIFO bounds, `source-revocation-sweep` purge), draft-assisted authoring (`POST /api/intent/draft` with consent gate, 429 concurrency guard, and deterministic fallback), 3-card primary + 2-card collapsed editor hierarchy, version rollback, pairwise 7-day Slow-Layer cooldown friction, and governed assessment of intent drift for hard-rule suitability (`POST /api/intent/escalate-rulehost` + Today page surface).
  
  Review repair: reuse canonical pending-Pain writes and projections, preserve source authorization when drafting, and do not persist transient host input as Owner intent.
  
  The Owner may request a hard-rule assessment, view its actual diagnosis outcome in the evidence chain, and only mechanically supported rule recommendations can continue to the existing approval process.
- 3e9210a: Implement the non-blocking 43% tool-failure spiral risk brake (`SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2`): add pure `computeSessionSpiralRisk` and `SPIRAL_RISK_DEFAULTS`, bump `FACT_CATALOG_VERSION` to 4 with `session.failRate15` and `session.spiralRiskScore`, add closed-world `spiralBrake` config (`off` | `shadow` | `remind`, default `shadow`), and wire `spiral-brake-evaluator` into the production policy gate with cross-process ledger cooldown, replay dedup, and activity-read caching.
- 8babe4e: Implement SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2 (multi-candidate Occam's Razor Pareto frontier selection in `PolicyRefinerRunner` and implicit weak positive/negative sample derivation for cold-start refinement) and Phase 3 (zero-network `local_symbolic` principle scorer driven by offline PySR JSON parameters and `idle_audit_principle_verdicts` adoption/ignore stats).

### Patch Changes

- 3832b66: 控制中心可为默认运行模型选择最多三个有序备用模型。仅在已授权默认绑定的模型不可用时且没有可用语义结果时切换；不重放已经提交的任务，不改变独立绑定或研究调用的授权。
- 1e3e9f4: 修复 Codex 首次停止前的会话补采、桌面消息识别和 WorkBuddy 用户证据过早过期，收紧纠正匹配与 Reviewer 输出校验并提供脱敏错误定位。
- 3dc9c63: Choose one adaptive decision model in Console Settings for all three hosts. Workspace timing, activation policy, and context consent stay local.
- c4b9375: Withhold zero-overlap situational principles on WorkBuddy when selection is enabled without a configured scorer. Preserve explicit selectors and always-on pins.
- Updated dependencies [441b369]
- Updated dependencies [21d5896]
- Updated dependencies [94cf544]
- Updated dependencies [29d2662]
- Updated dependencies [3832b66]
- Updated dependencies [1e3e9f4]
- Updated dependencies [87518a1]
- Updated dependencies [3e9210a]
- Updated dependencies [029f64a]
- Updated dependencies [8babe4e]
  - @principles/core@14.9.0

## 6.9.0

### Minor Changes

- fd9ef9e: Implement SPEC-PD-IDLE-AUDIT-THREE-STATE-001 v0.4: upgrade R5 idle-turn-audit to a Clean-Slate single-segment principle verdict contract (`followed` / `violated` / `not_applicable` / `uncertain`), add the zero-free-text `idle_audit_principle_verdicts` table with single-transaction persistence and pre-write authorization gating, consolidate session injection JSONL reading into `readSessionInjectionEvents()`, and extend `summarizeIdleTurnAuditEffectiveness()` with untruncated principle-level metrics and `model_omitted` observability.
- 09d431e: Implement PD-Lab continuous dataset v0.2 contracts and remediate all 17 self-review defects (trigger boundary anchor persistence, S3 event-slice export with state/blobs and byte-exact datasetSha256, S4 offline consumption guards wired into lab:run/lab:card, DiagRootCauseRunner opt-in payload bounding, truthful model/template metadata, OpenClaw candidate close path, and judge protocol bundle swap alignment).

### Patch Changes

- 645a9ea: Fix R5 idle-turn-audit default timeout (120s), JSON-mode parsing with repair and fenced-block extraction, session-injected principle filtering, and artifact version fallback for immutable draft/compiled-rule artifacts.
- a2aa433: 改善宿主管道健康重试与状态诊断：读取失败后可再次展开重试，成功仍按需读取；区分状态库缺失、不可读和缺表，不再把已有数据库误报为未初始化。补同一原则停用后批准新版本的 SQLite 投递回归验证；修正 Codex 原生时间证据归属，避免旧观测误留在后续时间窗口。
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE PR C (M1/M2/M3/M6 + §8/§9.1 negatives):
  
  - WorkBuddy 实时纠正识别实际开关一致性：`isWorkbuddyLiveKeywordPainActive`（host-runtime）成为 hook 预检与准入闸门的唯一判定（原先两种极性并存）；安装器升级不再覆盖 Owner 的显式 `enabled: true`；采集健康区分对话记录与独立实时识别的真实状态；卡片提供「开启实时识别」单一入口（复用既有注册旗标 PATCH，宿主集成关闭时 409 拒绝并给出 nextAction）。
  - Codex 卸载清理覆盖插件注册的每一个事件：`CODEX_EVENTS` 补上 `Stop`（修复卸载残留——PD 拥有的 Stop 组在卸载后仍每回合执行），并由「从真实插件清单生成夹具」的契约测试钉住。
  - §9.1 负例自动化：缺助手轮次（Stop 已到、助手轮未达——只存用户轮，绝不从 last_assistant_message 伪造；Stage-2 上下文以 0 为已证无前序助手轮）、停用中在途任务（禁用不被在途任务阻塞；迟到完成不复活；重复禁用收敛 409）。
  - M6 双宿主 TestDouble 全链：拒学（高置信 NONE 判定→resolved_none、零 Pain、不投毒后续纠正）与失败恢复（分类器失败→带尝试次数挂起→下一周期恰一次准入），两宿主各自经真实 hook+摄取+准入状态机验证。
- d672aa9: Support deterministic local principle selection, workspace-scoped always-on pins, and recoverable trigger-pattern backfill.
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 PR D（§7.1 / §10 / M7 离线 / M8 回归钉住）：
  
  - 采集健康每宿主 16 环节可展开「管道链路」：每环节带 SPEC 五元组（最后成功时间/证据引用/当前原因/恢复动作/未验证提示），默认突出第一处断点；not_found 与 Owner 待决不算故障（§5.4）；工作区级事实显式标注 scope。`@principles/core` 的变更为 test-only（M7 离线三验），patch 声明仅用于通过发布意图守卫的显式声明。
  - §10 数据集交接只读映射：每条正式 Pain 一行，按原生 ID 定位宿主/版本/轨迹顺序/任务尝试/候选/批准/LEDGER 原则/激活版本/投递/后续机会/缺口/演练标记；五项消费者不变量（ID 冲突/时间错位/缺项/同源重复/测试污染）由构建器自检强制。
  - service-host 状态路由遵守 §7 单源预算（30s 串行等待 → 3s 有界，迟到值丢弃）。
  - M8 四回归中三项（缺序/开关实际关闭/分类积压）经链路环节钉住，版本不支持由 codex 版本分类器既有测试覆盖。
  
  - 修正宿主链路统计归属、待证与成功时间口径、OpenClaw 原生观测、WorkBuddy 实际识别开关及只读健康收集；真实路由和页面回归覆盖。
- 2f2c8e9: Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.
  
  `pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
  
  Independent-review fixes on the same surfaces. `pd service status` no longer drops why a Worker cycle was degraded (the executed row keeps a bounded reason and next action), prints each target's listing sources and, for a target that cannot be served, its reason and recovery; a manifest that cannot be read is a degraded witness and is printed as NOT SAMPLED. Evidence waits are attributed to their host: `pd health codex` reports the host split of the waits and counts the waits that ran out in the last 7 days (evidence never arrived — not recorded as pain), `pd health workbuddy` reports only WorkBuddy's own waits and expiries. A WorkBuddy catch-up whose wait list cannot be read still walks its checkpointed rollouts and reports the failure; the Stop-hook wake-up prefix closes the session element so one session no longer wakes the waits of a session whose id merely starts with its own.
- Updated dependencies [60d659e]
- Updated dependencies [b598594]
- Updated dependencies [a2aa433]
- Updated dependencies [d672aa9]
- Updated dependencies [09d431e]
- Updated dependencies [09d431e]
- Updated dependencies [e346a84]
- Updated dependencies [09d431e]
- Updated dependencies [2f2c8e9]
- Updated dependencies [09d431e]
  - @principles/core@14.8.0
  - @principles/install-layout@0.13.0

## 6.8.1

### Patch Changes

- bc8d52c: Keep registration guidance conditional on tool availability, bind retries to host attestations, retain original receipts and report incomplete evidence without claiming compliance. OpenClaw now registers a single native tool bound to the executing session instead of relying on MCP transport metadata.
- 15789f5: Give OpenClaw conditional decision-registration guidance for eligible live rules when the current tool list is unknown. Only register consequential choices or required evidence if the tool is actually available, preserve opt-out and metadata consent, and leave other hosts and registration authority unchanged.
- Updated dependencies [bc8d52c]
- Updated dependencies [446dcb2]
- Updated dependencies [d5fead9]
- Updated dependencies [c978695]
- Updated dependencies [15789f5]
- Updated dependencies [b01965e]
  - @principles/core@14.7.2

## 6.8.0

### Minor Changes

- 3d38a45: Upgrade mode declarations to Clean-Slate `ModeDeclarationV2` with embedded `decisionBasis`, add deterministic on-demand `evaluateDecisionConsistency`, wire read-only diagnosis evidence hints, and render 3-step causal summaries in `pd-console` (`SPEC-PD-RULE-POLICY-DECISION-CHAIN-001` v0.4). Removes `ModeDeclarationV1` and `validateModeDeclarationV1` from `@principles/core/runtime/internalization/rule-policy-modes`.
- 07416a9: Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.

### Patch Changes

- 01b3be2: Let genuine current instructions without a native turn ID receive per-callback Adaptive advice on OpenClaw and WorkBuddy without manufacturing an admission identity. OpenClaw prepared context uses only local bounded applicability matching over authorized appendable Native gaps, never replacing an existing directive and falling back to Native when uncertain. Protect mixed and unidentified input from session score caching and remote background scoring while retaining Always-On tiers.
- 4a70fe6: Consolidate workspace SQLite open primitive onto `@principles/core/runtime/sqlite-open` and remove duplicated `new Database(...)` logic from `@principles/host-runtime` (PRI-1360 P3-1).
- 5285f04: Use event-bound SQLite feedback as the sole correction-learning evidence and project current cue counts only within the authorized host scope. Retire the old per-term JSON TP/FP writer methods and the OpenClaw legacy recorder, including real-time and queued paths. Missing statistics are unavailable, not zero. Existing static cue weights and valid historical fields remain untouched; automatic UPDATE/REMOVE and capacity eviction stop, while ADD with room and explicit manual changes remain supported. Preserve true late-rowid verdicts only for the same authorized occurrence. Observer semantically evaluates existing input and proposes ADD; event-level Observer handles and validation-driven retirement remain separate work.
- 07326b7: Persist validated evaluator and rollout reviewer verdicts as execution-bound checkpoints, resume the same decision after interruption, and guard approval, repair and revision effects against stale decisions. Preserve existing Owner decision and review paths.
- ae9047c: Keep ordinary OpenClaw Pain Inbox dispositions out of correction feedback statistics. Recover real classifier verdicts as before, and withdraw only an attested Inbox operation's previously misprojected batch contribution without changing independent or explicit Owner verdicts.
  
  The authorized OpenClaw correction cycle also repairs historical labels in bounded batches; scoped statistics stay unavailable while proven mislabels remain.
- f817260: Treat CorrectionObserver aggregate FP terms as review hints, not identified detection feedback. Repeated or never-observed hints no longer mutate existing keyword weights or false-positive counts; real-time feedback and other keyword mutations are unchanged.
- 4a46995: Make rule-policy effects observable and recoverable: add a fail-closed independent-task follow-up section to the principle effectiveness report, bounded per-activation event drill-down in the decision ledger, host-compatible recovery for restricted Live rules, and a read-only CLI follow-up view.
- dbb5245: Add a read-only, host-authorized feedback statistics projection for active cue identities. Use the same OpenClaw batch evidence reference for immediate delivery and crash recovery, reconciling the old alias only when the original durable confirmation proves the binding. Existing learning policy and pain routing are unchanged.
- 07326b7: Finish transactional stage publication for Dreamer, Philosopher's downstream Scribe, Artificer, OwnerBrief and PolicyRefiner. Keep human-review refusal and fact requests in the same fenced settlement, retaining valid checkpoint recovery and eliminating the separate run-output success shortcut. Observer errors after committed verdicts no longer reverse their returned status.
- 31ff643: Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.
  
  Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.
  
  For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.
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
- Updated dependencies [07416a9]
- Updated dependencies [bbd2596]
- Updated dependencies [c010e0e]
- Updated dependencies [53c5ace]
- Updated dependencies [4f558fd]
- Updated dependencies [e843034]
- Updated dependencies [3466c3a]
- Updated dependencies [6a1fe3d]
- Updated dependencies [4a46995]
- Updated dependencies [76e55b2]
- Updated dependencies [07326b7]
- Updated dependencies [195eb63]
- Updated dependencies [31ff643]
  - @principles/core@14.7.0

## 6.7.1

### Patch Changes

- 09a2528: Apply Codex conversation rollbacks at the recorded transcript position so catching up or retrying a read preserves replacement turns.
- Updated dependencies [41f8a92]
- Updated dependencies [6f7c878]
- Updated dependencies [da80fd8]
- Updated dependencies [b101210]
- Updated dependencies [b2005d1]
- Updated dependencies [e45acc7]
- Updated dependencies [270e4fc]
- Updated dependencies [8c76b4d]
  - @principles/core@14.6.1

## 6.7.0

### Minor Changes

- d0087de: Add cross-process SQLite session selection cache (`.state/session-selection-cache.db`), remove bag-of-words `tokenJaccard` topic matching in favor of zero-keyword structural continuation + instruction digest identity, enforce canonical `principleId` directive ordering for KV-Cache stability, and add two-stage hierarchical domain routing for 500–1000+ principle corpora.
- d0087de: Add opt-in `sessionSelection` configuration in `.pd/config.yaml`, a pure local OpenAI-compatible / Ollama small-LLM relevance scorer (`scoreCandidatesWithLocalLlm`) compatible with 2-stage hierarchical routing, and unified config-driven wiring inside `createProductionHostRuntime` across all hosts (OpenClaw, Codex, WorkBuddy).
- d0087de: Upgrade prompt budget policy to `model_aware_v3` (10K base / 16K single-turn ceiling, conservative multi-provider resolution), upgrade directive framing to the three-mode epistemic protocol with compact `when` scope summaries, enforce scale-aware tiered filtering above 15 principles, and upgrade `pd_recall_principle_pains` to `od-a-v2` with bounded principle contract and consent-gated incident context.

### Patch Changes

- dd294f7: Bound Codex session-selection background scoring by the existing synchronous hook deadline, counting wrapper startup and preserving the Native response when a scoring wave cannot finish in time.
- afbc79b: Reserve a turn-end pushback before sending it (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T04). The turn-end hook counted the session's sent pushbacks and then sent, with an in-process counter for sends whose ledger row was not written yet, so several host processes deciding at the same time each saw a free day and each sent. A turn now takes a slot in a new `policy_pushback_sends` table of the workspace `state.db` first: the slot is what holds the five-per-session-day cap and the one-pushback-per-turn rule, across processes. `SqliteDecisionLedgerStore` gains `reserveTurnEndPushback`, `recordTurnEndPushbackOutcome`, `flagTurnEndPushbackUnverified` and `getTurnEndPushbackSend`; reservations are purged together with the decisions of their day. A replay of a turn never sends a second pushback. One whose sender went away without reporting is recorded as unverified (`pushback_send_unverified`) and still counts against the day. When the slot cannot be taken nothing is sent and the hook says why. The Console no longer calls a pushback without a recorded send "not sent".
- Updated dependencies [d0087de]
- Updated dependencies [d0087de]
- Updated dependencies [ea26272]
- Updated dependencies [d0087de]
- Updated dependencies [afbc79b]
- Updated dependencies [2bb76b8]
  - @principles/core@14.6.0

## 6.6.0

### Minor Changes

- 2072fb5: Make a rule's enforcement level honest about what it can do (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T01–T03). One shared check in core judges an enforcement start by where its rule is evaluated and by the channels the host has proven: it refuses `remind` and `block` on a `turn_end` rule, `pushback` anywhere else, `remind` on a host with no advisory channel, and every level on a rule that mixes turn-end and tool calls. Each Owner decision writer (continue observing, promotion, challenger start, approval and rollback, recovery) applies the evaluation-point half inside its own write transaction, and the readiness review, the CLI and the Console apply the host-capability half. The Console offers only the levels the server accepts and states why the others are not offered. Continuing an observation now keeps the approved level; changing it needs a new approval. At turn end a level that cannot act is no longer recorded as `block`: the rule keeps observing and the ledger row names the configured level and that nothing was done. The `rule-policy-gate` subpath adds `checkPolicyEnforcementCompatibility`, `policyEnforcementConstraintOf` and their two types.

### Patch Changes

- 9373b22: Continue processing eligible Owner-reported diagnosis results while older automatic results are paused by workspace configuration.
- 463fdeb: Expose the session traffic classification used by the per-host principle usage report.
- Updated dependencies [9373b22]
- Updated dependencies [f28b0ba]
- Updated dependencies [10304a6]
- Updated dependencies [8f299f6]
- Updated dependencies [2072fb5]
  - @principles/core@14.5.0

## 6.5.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.
- bf25e7a: With OpenClaw adaptive activation enabled, a full rotation can exchange one low-risk Owner directive when both decisions pass. Explicit replacement lists remain restrictive. Close scores preserve the original prompt, and oversized requests retain complete candidate plans within the existing budget. A failed approval lookup keeps the automatic grant off and says so; a lost low-risk approval is its own refusal reason, and the delivery outcome names whether the displaced directive was explicitly listed or automatically granted.
  
  On an explicit continuation, OpenClaw can resend one previously validated user task to the same decision service within five minutes. The task is kept only in memory for that session.
- 2716eee: Keep the corrected reply available to OpenClaw root-cause diagnosis: the context assembler now reads the plugin-table correction identity (session, turn index, referenced reply id) through an optional reader method and pins only the target reply plus its earlier history, instead of substituting another window. Promotion behavior is unchanged.
- f347293: Batch confirmation now pauses without charging candidates when the Stage-2 classifier is unavailable, and records the outage reason. The shared classifier also recognizes connection failures when the provider SDK hides the socket error in `details.providerEvidence` or reports a generic "Connection error."

### Patch Changes

- 62b4674: Preserve the automatic pain source without incorrectly attributing every signal to after_tool_call in new and repaired diagnoses.
- 7b6363e: Keep valid Codex transcript corrections eligible for review when a later record is malformed or the process exits, by recording the existing admission checkpoint with the observations.
- a6f08be: Enable host Adaptive Activation feature flags (`host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, `host.workbuddy.adaptive_activation`) by default and make Adaptive Activation work out of the box with zero-config credential auto-discovery, multi-provider catalog presets, inline API key setup, OpenClaw Console support, project-context toggle, and human-readable awakened principle summaries.
- 4104f74: Pain Inbox feedback for OpenClaw now strips only the attachment envelopes the host actually emits (`[media attached: …]` / `[media attached: N files]` / `[media attached i/N: …]`, leading or trailing), instead of two envelope shapes that do not exist in OpenClaw. Batch confirmation recovers the real Owner turn text before classifying a legacy queue row, and a candidate whose feedback text cannot be recovered is never classified or rejected as a false positive: it is retried a bounded number of times and then abandoned with a visible reason. Console inbox items distinguish an explicitly referenced AI reply from an inferred (related) reply.
- 06f929e: Retention cleanup no longer deletes the decisions of a still-active shadow activation, which used to leave a rule stuck at `policy_shadow_aggregate_only` and unable to be promoted; the purge result and the trajectory-retention report now state how many expired decisions were kept for that reason. The Activation page offers Restart observation for a shadow whose evidence window can no longer be evaluated; it closes that activation and opens a fresh, digest-bound one, and is accepted only on a shadow activation. Shadow promotion thresholds are lowered to 5 samples / 1 match / 1 neutral control / 4h. Unavailable shadow evidence and pruned history states get plain-language copy.
- f80b2ef: Keep waiver reasons available to the rule refiner without treating a nearby tool decision as the action being appealed. A prior eligible decision is context only; unrelated and undelivered observations are not attached.
- 81208c3: Resume the durable candidate processing left by already-successful diagnoses on OpenClaw and WorkBuddy, using the same bounded continuation as Codex. No new diagnosis run is needed, and each candidate keeps its own saved retry deadline.
- 30f8c49: End RulePolicy challenger trials when their live baseline is replaced, without requiring another Owner decision or losing trial history.
- Updated dependencies [62b4674]
- Updated dependencies [57e0295]
- Updated dependencies [a6f08be]
- Updated dependencies [7e95112]
- Updated dependencies [1938fe0]
- Updated dependencies [0348d80]
- Updated dependencies [cc8e0f5]
- Updated dependencies [4104f74]
- Updated dependencies [06f929e]
- Updated dependencies [0485ae0]
- Updated dependencies [dba229b]
- Updated dependencies [2716eee]
- Updated dependencies [42c445f]
- Updated dependencies [fbae4d4]
- Updated dependencies [f80b2ef]
- Updated dependencies [2fea609]
- Updated dependencies [5e147de]
- Updated dependencies [81208c3]
- Updated dependencies [30f8c49]
- Updated dependencies [4ae009c]
  - @principles/core@14.4.0

## 6.4.2

### Patch Changes

- 2222a49: Clicking "Continue observing" on a RulePolicy shadow activation no longer silently stops the rule. The Console request carries no enforcement, so the decision row was written with a NULL `enforcement_json`. That newer row shadowed the earlier approval, the gate and `pd activation list` read it as `enforcement_missing`, and the rule stopped judging write-class calls with no signal to the Owner. `recordOwnerDecision` now writes the explicit enforcement when the request has a valid one, otherwise the latest non-null Owner enforcement of that activation, read inside the same write transaction (`selectInheritableEnforcementJson`, which `recoverToShadow` now reuses). An invalid explicit enforcement is rejected with a validation error (Console HTTP 400 `validation_error`), and a missing enforcement with none to inherit is rejected with `enforcement_unavailable` (Console HTTP 409) and a next action; neither writes a row. `recoverToShadow` also writes the bound enforcement on its source row. The "latest Owner decision" selection lives in one leaf module (`rule-decision-selector.ts`) shared by the gate, `evaluateRuleActivation` and the active-policy loader. The pd-console Activation page now shows when an active rule is not running ("not running" / "cannot confirm it is running") with the reason and next step; pd-console is private and ships inside `create-principles-disciple`. Decision tables are append-only, so a rule already affected stays stopped until the Owner clicks "Continue observing" on it once after upgrading. No schema, public export or feature flag changes.
- Updated dependencies [3093b4d]
- Updated dependencies [c4d290d]
- Updated dependencies [2222a49]
- Updated dependencies [2fb11b5]
- Updated dependencies [36c15a5]
- Updated dependencies [8c38d21]
  - @principles/core@14.3.0

## 6.4.1

### Patch Changes

- 9412fcd: Add the shared cue-feedback write path of SPEC-PD-ADAPTIVE-CUE-ENGINE-001 (phase 2B): one contribution per workspace, domain, target and original detection in `trajectory.db` (`governance_cue_feedback`), idempotent redelivery, same-source replacement, exclusion of unresolved classifier conflicts, precedence of an explicit Owner semantic answer, no revival of inactive targets, and derived per-cue TP / FP / exposure statistics plus bounded MISS references. Stores identifiers, verdicts and offsets only; does not touch admission, Pain or the legacy `correction_keywords.json` store. Also splits the admission rule version (`SHARED_CORRECTION_RULE_VERSION`, unchanged value 2) from the lexicon snapshot revision (`storeRevision`), so lexicon changes no longer re-key the STRONG rate-limit bucket. Stage-2 verdicts of the shared (Codex / WorkBuddy) path and of the OpenClaw realtime path are recorded as contributions bound to the original detection; a verdict without a recorded detection is skipped. core: `UnifiedKeyword` gains an optional `cueId` (stable cue identity carried by a lexicon owner; the store key remains the identity when absent) and the matcher reports it in attributed matches. Cue identities are persisted (`governance_cue_state`) and carried by the shared keyword snapshot (delete + re-add of a term is a new instance), and OpenClaw batch confirmation records the facts of the original scan when a candidate is queued so its later verdict can be bound to them. The legacy per-term counting and `correction_keywords.json` are untouched.
- 51e91b7: Implement the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 admission switch (phase 2C, Owner-approved 2026-12-19): every keyword hit is now a confirmation candidate. The high-precision direct STRONG channel and the P-1 grammar downgrades (third person / negation / hypothetical) are retired — with the direct channel gone, those contexts are judged by the confirmation path instead of the matcher — and lexicon `precision` becomes metadata that no longer routes anything. Quote protection stays in force: a hit that exists only inside paired quotes is still not a candidate. core: `scanKeywords`/`collectSync` now have a single candidate-only routing shape (matched terms listed in store-key order, precision uniformly `ambiguous`, confirmation required); `mapLlmResultToOutput` is unchanged, so an LLM-confirmed correction remains the only source of a Stage-1 STRONG-shaped output. Shared admission (host-runtime) keeps the explicit Owner-statement ingress (CR-07) as the only inline admit path; the WorkBuddy Stage-1 kind loses `strong` and the `assessWorkbuddyLiveKeyword` boolean view is removed. OpenClaw Stage-1 drops the direct STRONG branch and the `stage1Strong` health counter (the field stays in the persisted shape, always 0); confirmed STRONG now arrives only through the Stage-2 / batch-confirmation verdict, which still consumes the per-session STRONG rate-limit bucket and records keyword TP/FP feedback. The legacy high-precision overlay lists are kept as seed vocabulary (deleting terms would regress recall), the `correction_keywords.json` store and its writers are untouched, and the zero-hit discovery path is unchanged. Frozen-lexicon A/B suites re-pin the two projections to identical post-switch behaviour; the pre-switch comparison history lives in PR #3158. Real-model verdict evidence (§6.2.5) remains BLOCKED while the local model endpoint is unavailable.
- 7074ced: Guard PD-Lab generation requests at the CLI adapter boundary and refuse malformed revocation records.
  
  Bind authorized forward observations to clean Git revisions and native OpenClaw model evidence when available.
  
  Verify the Codex rollout version and expose a pre-gate observation boundary for authorized Lab snapshots.
- fe9261f: Internal refactor (PRI-1359): split `governance-signal-admission.ts` into cohesive, strictly acyclic modules (`governance-admission-storage`, `shared-correction-keyword-store`, `governance-ingress-facts`, `governance-continuation`) behind a verbatim re-export facade with no public API changes. Also fixes one latent continuation bug: a `recordPain` result with `status: 'skipped'` no longer writes a dangling `diagnostician_task_id` onto the admission marker; the caller receives `{ ok: false, reason: 'task_submit_skipped:…' }` and reconciliation retries later.
- b3f4580: Complete unified SQLite connection factory migration for all remaining 31 call sites in `@principles/host-runtime` (53 → 0 raw `new Database(` outside `workspace-database.ts`) and add permanent architecture regression guard test (PRI-1360 P3-2).
- 0a1bf5f: Complete monorepo-wide SQLite connection consolidation across `@principles/core`, `@principles/pd-cli`, `@principles/pd-console`, and `principles-disciple` (39 raw call sites consolidated to canonical factories + permanent monorepo zero-raw guard test, PRI-1360 P3-3).
- 8f29ca6: Introduce unified SQLite connection factory (`workspace-database.ts`, PRI-1360 P3-1) with consistent `busy_timeout`, race-safe WAL switching, Clean-Slate schema convergence ordering, and guaranteed half-open handle cleanup; migrate the first 14 `host-runtime` modules (22 call sites).
- acdf565: SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.1 (R5 idle audit): verification evidence facts are now purely deterministic — the assistant-wording judgments (`CLAIMS_TESTS_PASSED_RE` / `DISCLOSES_UNVERIFIED_RE` / negation special-casing, and the derived `assistantClaimsTestsPassed` / `assistantDisclosesUnverified` / `hasVerificationClaimMismatch` / `mismatchReason` fields) are removed; assistant wording never changes an objective fact. `SessionVerificationFacts` gains three bounded-window facts computed solely from observed tool rows: `staleAfterEdit` (a known test pass is followed by a code edit with no passing run after it, in an untruncated window), `editWithoutObservedTest` (an edit with no test command at all in the complete decidable window) and `testPassedAfterEditObserved` (a passing run after the latest edit). Candidate ranking now follows the §7.1 fact table top-down (unresolved failure / stale / not observed → priority 2; tool failure / unread prior change / broad edit → 1; otherwise 0) instead of the removed claim-mismatch flag; existing within-priority ordering is preserved, and risk still only affects audit opportunity — a test failure alone does not prove a deviation. The audit prompt receives the same facts (unchanged evidence window, budgets, injection verification and Inbox-only admission).
- acdf565: SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.2 (R5 idle audit): `readAuditEvidenceSnapshot` separates the bounded display window (at most 18 rows, preserving the verifiable first Owner goal plus the newest tail, deduplicated, within the total char budget) from the larger bounded fact window (`MAX_FACT_ROWS = 120`), and reports coverage explicitly (first goal included/unavailable, omitted/truncated rows, missing tool fields, unresolved outcomes). The first Owner goal is looked up independently, so a redacted earliest turn is reported unavailable and a later row is never mislabelled as first; a non-contiguous display never pretends to be continuous turns. Governance evidence now orders by `source_order/source_ordinal` when verifiable (observed/id fallback for rows without one), and OpenClaw rows keep per-table id order. Tool facts project structured file read/write operations from host params/patch headers; deterministic facts now expose `successfullyReadFilePaths`, `editedWithoutSuccessfulReadPaths`, `fileReadRelationComplete`, `missingToolFieldsObserved`, `unresolvedToolOutcomeObserved` and `observationWindowTruncated` — failed reads, directory/search listings, missing paths or unknown outcomes never prove a file was read. Evidence injection matching reuses the workspace path canonicalizer (Windows absolute-path/separator/case normalization; POSIX case preserved). The audit prompt receives `evidenceCoverage` and rules for gaps, unavailable first goals and per-file relation uncertainty; candidate ranking and the prompt consume the same fact window.
- b2b5fab: Add a shared RulePolicyV2 safety circuit (`rule-policy-safety-circuit.ts`) that observes every live policy outcome before it is returned, and persist its window to `<workspace>/.state/rule-policy-safety-circuit.json` so `three_consecutive_errors` / `broad_consecutive_blocking` isolation survives the per-event Codex hook subprocess boundary. Protected recovery commands are now recognised in command position only, so a quoted argument such as `printf 'pd status'; npm test` no longer isolates a policy and forces it fail-open. Oversized shadow artifacts are skipped without reading their body, and a historical `implementationCode` row is reported as `activation_artifact_invalid` instead of a separate legacy-RuleCode reason.
- 8ab3080: Fix Stage-2 context-unavailable handling so missing/backfillable host context neither burns model attempts nor stalls classification (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up):
  
  - `stage2-context-hydrator`: add `hydrateStage2ContextWithStatus()` with explicit reasons (`source_order_unproven` / `source_order_mixed` / `read_error` retryable; missing anchor/table/db and consent denial non-retryable) and restrict anchor lookup to real observation kinds; keep `hydrateStage2ContextForCandidate()` as the context view.
  - Shared Stage-2 pending lifecycle (`governance_signal_admissions` payload): optional `review.contextDeferral` state; `claimPendingCorrectionCandidates` skips rows until `nextRetryAt` and scans past deferred rows; new `deferPendingCorrectionForContext()` CAS-records a deferral without incrementing `attempts` and releases the claim; `recordPendingCorrectionReview` preserves the accumulated deferral budget across retry attempts. `runStage2CorrectionCycle` defers only transient ordering/read waits with bounded backoff/max deferrals/deadline, emits `SIGNAL_STAGE2_CONTEXT_DEFERRED`, falls back to the normal no-context classification after the bounded wait with `SIGNAL_STAGE2_CONTEXT_FALLBACK`, and reports `contextDeferred`.
  - OpenClaw queue (`signal_confirmations`): `TrajectoryDatabase.getAssistantTurnContextBeforeUserTurn()` reconstructs bounded facts only from assistant turns before the original user turn (never later replies); `updateSignalConfirmationContext()` backfills unknown snapshots only; `batchConfirmPendingSignals` backfills unknown/legacy rows before classification and logs `SIGNAL_CONFIRMATION_CONTEXT_BACKFILLED` / `..._UNAVAILABLE`.
- Updated dependencies [9412fcd]
- Updated dependencies [51e91b7]
- Updated dependencies [7074ced]
- Updated dependencies [42f11c4]
- Updated dependencies [68e7b4e]
- Updated dependencies [0a1bf5f]
- Updated dependencies [0dcd56c]
- Updated dependencies [b2b5fab]
- Updated dependencies [698d15f]
  - @principles/core@14.2.0

## 6.4.0

### Minor Changes

- 713147a: Extract shared worker liveness and lifecycle helpers (`worker-liveness`) into `@principles/host-runtime` and migrate `principles-disciple` (OpenClaw worker), `@principles/codex-adapter`, and `@principles/workbuddy-adapter` to reuse the single authoritative implementation (W2-5).

### Patch Changes

- 125cf4b: Make R5 idle turn audit tuning configurable through an optional workspace `idleAudit` config section (safe-clamped with historical default fallback and explicit caller precedence), reuse scored audit evidence and verification facts instead of re-reading `trajectory.db`, and support bounded multi-session drain per cycle via `maxSessionsPerCycle`.
- Updated dependencies [125cf4b]
- Updated dependencies [957b4e5]
- Updated dependencies [ac04466]
- Updated dependencies [e62275b]
  - @principles/core@14.1.1

## 6.3.0

### Minor Changes

- de3674f: Phase 1 foundation for task-relevant prompt selection: batch SQLite artifact and approval-authority reads (eliminating N+1 queries), surface `principleDraft.applicability` and `title` metadata onto `ActivatedPrinciple`, and add pure two-tier selector `selectPromptDirectivesByTier`.
- ec12857: Wire opt-in session-level async Decisions principle selection into `buildActivePrinciplePromptContext` / `createProductionHostRuntime` with `tieredSelection` receipts, export `selectPromptDirectivesByTier` from `@principles/core/runtime`, and add OpenClaw `before_prompt_build` `promptContent`/`turnId` forwarding parity.
- 047b2ff: Add Phase 1+2 foundations for session-level asynchronous task-relevant principle selection: batched SQLite activation/authority reads, `principleDraft.applicability`/`title` metadata surfacing, pure two-tier selector `selectPromptDirectivesByTier`, and bounded `SessionPrincipleSelectionCoordinator` + parallel Decisions batch scorer `scoreCandidatesInBatches`.

### Patch Changes

- 11f122a: Fix the Console approval reading entries (Today, the compact reader, the full workbench): a sentence that merely mentions a technical identifier is no longer hidden, the original text is always expandable, and an approval that cannot be adopted says why and where to go next.
  
  Add the Owner approval brief behind the `owner_brief_generation` flag (default off, Console settings switch): each pending approval can show a plain-language brief of what happened, what the assistant will do, what adoption means and the risks, with every line resting on the original sentence it cites. The brief is bound to the exact approval revision, is revalidated against current material on every read, is replaced by excerpts when generation fails or the material changes, and is withdrawn when its source is revoked. Adopting or declining records which brief version was shown; a failure to record that is reported, never silent.
- 67bdbed: Keep the reported behavior separate from the submission receipt across hosts. Preserve confirmed late receipt observations without reopening completed reports or using unverified evidence.
- 689ef88: Allow compatible registered Codex installations to resume an interrupted Pain submission using its original receipt, without recording it twice or reusing a revoked authorization. Leave unregistered installations on their existing delivery path.
- f12e3ef: Keep the original evidence for a pending rule review usable after a session continues with independently verified later activity. Do not proceed when earlier evidence is missing, malformed, out of time, or no longer authorized. Approval and enablement remain separate Owner actions.
- 6274301: Close the R5 idle-audit evidence gaps across Codex, WorkBuddy and OpenClaw: preserve head and tail tool-output evidence at the source, read structured host failure facts, share one evidence snapshot between priority triage and audit, bind principle visibility to the exact turn and immutable artifact version on every Scribe path, and persist explicit audit failure outcomes instead of no-finding.
- aeb1ed8: Extend R5 deterministic observable facts with premature-edit ordering and edited-file breadth signals, prioritize those sessions in the daily R5 budget, and add `summarizeIdleTurnAuditEffectiveness` for 7-day audit scorecard reporting.
- 70c0940: Preserve head and tail summaries in tool previews and R5 idle-turn audit evidence, attach deterministic observable verification facts (`testCommandObserved`, `latestTestOutcome`, `passedCount`, `failedCount`, `hasVerificationClaimMismatch`) to R5 audit payloads, and prioritize idle sessions with observable verification mismatches or tool failures within the daily R5 audit budget.
- 95c7ebf: Keep verified same-source rule relationships out of the routine manual-link queue. Allow the explicitly reviewed, recorded-write investigation contract to reach the existing Owner review flow only when independently supported by currently authorized, exactly matched observations. Preserve normal Owner approval and the separate activation decision. Unverified previously linked or unsupported rules do not receive automatic authority.
- Updated dependencies [11f122a]
- Updated dependencies [67bdbed]
- Updated dependencies [689ef88]
- Updated dependencies [4d14cd3]
- Updated dependencies [6274301]
- Updated dependencies [8d48082]
- Updated dependencies [95c7ebf]
- Updated dependencies [c625e7e]
- Updated dependencies [de3674f]
- Updated dependencies [ec12857]
- Updated dependencies [047b2ff]
- Updated dependencies [7cc0754]
- Updated dependencies [e69de05]
  - @principles/core@14.1.0
  - @principles/install-layout@0.12.2

## 6.2.1

### Patch Changes

- 7fa9b0e: Replace the unfounded fixed 50,000-character evaluator prompt cap with a capacity derived from the model window. The prompt serializer keeps only a 200,000-character runaway guard (`PROMPT_RUNAWAY_CEILING_CHARS`); exceeding it now throws a permanent `input_invalid` `PDRuntimeError` with `finalFailureReason: 'prompt_too_large'`, `actualChars`, `limitChars`, `capSource` and a `nextAction`, so the evaluator task ends after one attempt with zero model calls instead of a plain `RangeError` retried as `execution_failed`. `resolveEffectivePromptCap` derives the effective cap from `getModelInfo()` through the existing `resolveContextBudget` and the pi-ai token estimator; with an unknown window it falls back to the ceiling and says so (`capSource: 'runaway_ceiling'`). The evaluator prompt carries a compact attempts digest instead of the discarded drafts' failure details (prompt contract v15; stored artifacts are unchanged). The Artificer revision loop rejects drafts whose `rulePolicy` exceeds a budget derived from the same cap (`rule_policy_too_large`), so a rule that passes generation fits an evaluator prompt sized by the Artificer's own adapter model window. The size gate derives its budget from that window only; an Evaluator bound to a smaller, separately configured window is outside this guarantee. The evaluator emits an `evaluator_prompt_size` event (persisted to `critical-events.jsonl` by the host-runtime allowlist), and the Console failed-tasks page shows prompt-size and model-capacity failures with their sizes. No schema, persisted artifact shape or feature flag changes.
- Updated dependencies [13502e0]
- Updated dependencies [209f40e]
- Updated dependencies [5914421]
- Updated dependencies [7fa9b0e]
  - @principles/core@14.0.0

## 6.2.0

### Minor Changes

- a2a6992: Adaptive Activation「方案 A+」：借力 pi-ai 分类器目录（catalogProvider 投影模式）
  
  - @principles/core：新增分类器目录投影（listClassifierModels / findClassifierModel / classifierDefaultApiKeyEnv，经 pdProviderCatalog 门面暴露）；AdaptiveActivationConfig 新增 catalogProvider 字段与双模式校验（catalog 命中派生端点、endpoint 冲突硬报错、未命中硬报错、默认凭据 env 回退、present-but-invalid apiKeyEnv 硬报错）。
  - @principles/host-runtime：resolveAdaptiveSelectionModel 接入目录解析；发包与仲裁护栏零改动（单次 POST、0 重试、2s 超时、64KB 封顶、redirect:error、provider 锁定、model 身份校验、本地阈值仲裁）。
  - create-principles-disciple：installer payload 内的 pd-console 兼容改（catalog 感知配置态判定与投影显示、服务预设写入剔除 catalogProvider，形状稳定、无新 UI 字段）；决策端点常量随本 payload 切换为 /api/v1/systemone（wire 兼容性由 PD 协议模块实弹探针验证，见 docs/implementation-reports/adaptive-activation-systemone-endpoint/PROBE_EVIDENCE.md）。老配置 100% 向后兼容。

### Patch Changes

- 4449096: Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
- a24e401: Fix the three pain-pipeline silence defects behind the 2026-12-15 stuck pain signal. (1) Detection: machine-generated pseudo-user turns (`[System] …` notices, `Exec completed` notifications, gateway continuation injections) no longer consume the per-session zero-hit discovery budget that exists for Owner speech, and the correction keyword seeds gain the interrogative/comprehension phrasings two real Owner corrections used (`为什么你`, `看不懂`, `you didn't`, …) — as ambiguous candidates that still require LLM confirmation, never direct STRONG. (2) Binding: the embedded-runtime run→turn correlation registration is decoupled from the byte-exact body proof — the exact-by-construction `user-turn-row:<rowid>` fallback is now always registered, so MCP-submitted pains can bind without guessing. (3) Recovery: `waiting_for_receipt` gains an exact exit — the submission run id joins to the transcript's own `<runId>:user` admission key and the admitted text is byte-matched against PD's user_turns (unique match only), flipping the task to `ready_for_diagnosis`; the evidence-recovery patrol no longer skips still-waiting tasks whose evidence merely classifies complete, and the run id is never written into target-turn identity fields. Observability: the console ingestion flow-status surface now lists diagnostician tasks pending beyond 30 minutes with their recovery state, so a stuck pain is never invisible again.
- 9f1f7d6: Isolate live policy evaluation from oversized and excess shadow rules. Record applicable decisions and counters atomically, deduplicate delivery retries and use explicit neutral observations for first promotion. Challenger trials retain their own time and judgment limits.
  
  Let Owners review authorized behavior examples and resume a blocked task in Console. Surface evidence gaps, reminder settlements and disputed comparisons, and avoid rescheduling the same failed refinement solely because the day changed. Existing Owner approvals and promotion thresholds remain in force.
- Updated dependencies [a2a6992]
- Updated dependencies [4449096]
- Updated dependencies [587179a]
- Updated dependencies [bb30d01]
- Updated dependencies [9f1f7d6]
  - @principles/core@13.2.0

## 6.1.6

### Patch Changes

- c4c22a5: Pain evidence recovery: pains detected by the host hook or approved from the Pain Inbox (no `submit_pain` tool row) were refused on their first patrol attempt and parked unrecoverable. They now recover through the session PD's own capture bound them to; transcript reading admits every Owner turn of a long session; backfill recovers an Owner turn missed in the middle of a session and a message the host recorded twice; assistant chunks already contained in a captured reply are no longer re-inserted as new evidence (which re-opened completed diagnosis families). `pd pain recover-evidence` and the worker event report the recovered Owner turns.
  
  Review hardening of the same paths: a long captured message is matched by its full text (the reader returns every message live capture could have inlined uncut) and is no longer re-inserted as a copy; an assistant chunk counts as present only inside the reply of its own host run, so an independent reply — a later one, or one that merely repeats earlier text — keeps its own row and point in time; session turn lists present a recovered mid-session turn in event order; an unreadable store is retried on the next patrol cycle instead of being parked as a permanent verdict; and recovery no longer writes evidence behind a running diagnosis — it is deferred to the next cycle, and when a diagnosis wins the race for the family after evidence landed, a durable reopen request makes the next patrol cycle re-open the family over the recovered evidence. The patrol serves pending requests before every other pain, and recovery honors such a request before it resolves the session binding — a binding that has become unreadable on a later cycle no longer ends the request unfulfilled, and a request whose family is still in flight waits instead of being refused. The recovery ledger itself is written under the same cross-process lock the Principle Ledger uses, so a patrol bookkeeping write can no longer lose a reopen request the CLI just wrote. A message event without a timestamp of its own takes its time from the row (epoch milliseconds), so a recovered mid-session turn keeps its place in the evidence timeline; and with several agent stores the completeness probe asks every store for the session instead of taking the first store's zero for an answer.
- Updated dependencies [c4c22a5]
- Updated dependencies [86fcc90]
  - @principles/core@13.1.6

## 6.1.5

### Patch Changes

- 913094e: Wire OpenClaw turn_end policy evaluation and pushback delivery, including structured Code Mode write recognition, activation admission for turn-end-capable host contracts, ledgered shadow/live outcomes, dedupe and daily caps.
- Updated dependencies [913094e]
  - @principles/core@13.1.5

## 6.1.4

### Patch Changes

- 638a1cb: Add core support for the OpenClaw turn_end policy evaluation point, conservative turn.hasWrites fact analysis, pushback enforcement semantics, matrix/replay support, and the P-13 pushback renderer. No live delivery path is wired in this change.
- Updated dependencies [638a1cb]
  - @principles/core@13.1.4

## 6.1.3

### Patch Changes

- e124ed9: Approving a RulePolicy into shadow now records the Owner's digest-binding decision in the same transaction as the activation, so shadow rules are actually evaluated. Previously the approval path wrote only the activation row; the gate skipped every shadow rule with `policy_digest_unbound`. `pd runtime activation approve` and the Console approve route pass the authenticated Owner identity and refuse (rule approvals only, before any write) when none is registered. `pd activation list --json` now reports `evaluable` and, when false, `reason` for each rule activation.
- Updated dependencies [daec51b]
- Updated dependencies [cf6b4b0]
- Updated dependencies [e124ed9]
  - @principles/core@13.1.2

## 6.1.2

### Patch Changes

- 66cf5f4: Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.
- Updated dependencies [66cf5f4]
  - @principles/core@13.1.1

## 6.1.1

### Patch Changes

- f8a0cc1: Classify a conservatively proven OpenClaw Code Mode single-write helper program as the write it performs so `.principles/modes/` declaration and waiver-reason writes can use the existing policy exemption. Also let one literal Code Mode exec helper call carry an installer-trusted `pd mode declare`/`pd mode waive` command into the existing recovery-control recognition. Unrecognized wrappers remain execute actions, aliases, dynamic commands, composite writes and shell structure are not exempted, and recognized targets still pass through canonical policy-path validation.

## 6.1.0

### Minor Changes

- 7876f35: Add bounded real forward-observation authorization. Real pilot authorization is workspace- and host-scoped, time-bound, withdrawable, and fail-closed when missing, copied, expired, withdrawn, or mismatched; synthetic fixture authorization remains isolated behind its fixture nonce.

### Patch Changes

- Updated dependencies [7876f35]
  - @principles/core@13.1.0

## 6.0.0

### Major Changes

- 59a53c9: Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.

### Patch Changes

- Updated dependencies [0353dcb]
- Updated dependencies [59a53c9]
  - @principles/core@13.0.0

## 5.7.1

### Patch Changes

- cad5e0a: Improve RulePolicy generation replay evidence, revision feedback, and structured output contracts for redacted host trajectories.
- Updated dependencies [7e130de]
- Updated dependencies [cad5e0a]
- Updated dependencies [702121b]
  - @principles/core@12.4.0

## 5.7.0

### Minor Changes

- f5005ad: RulePolicy audit fixes (PRI-1342, R1 batch): the RuleHost gate recognises a `pd mode` / `pd activation` recovery command only behind the installer-owned absolute shim and reads it with the quoting rules of the shell that runs that shim. A Windows `.cmd` shim never treats a backslash as a quote escape, so `--reason "\"; <statement>; \""` is no longer exempted as a waiver; bare `pd activation list|deactivate` is no longer trusted. The declare/waive commands in a block message are rendered by the same core module that recognises them, so they pass the gate and run as printed on Windows (`& "<shim>"` when the path has a space). `cmd /c`, `powershell -Command`, `bash -c` and a backslash command path now classify as unparsed instead of an empty class list. `pd mode waive --reason-file <.principles/modes/*.txt>` carries a waiver reason whose punctuation a shell would act on; the block message's waive command uses it.
- b38b782: RulePolicy audit fixes (PRI-1342, R2 batch): the fixed evaluator case matrix now derives its action kind, freshness base and design-gate resolution from the rule instead of hard-coding write/2026-01-02, so execute-only, agent-only, time-freshAfter and escalate rules can be generated, refined and approved; a rule whose appliesTo names a kind no RuleHost input can carry (communicate, added to the schema vocabulary by #3005) is refused with `policy_kind_not_evaluable:<kind>` by the matrix, generation, refinement and challenger approval instead of passing every fixed case vacuously; rollback idempotency keys include the unique current activation id and the promotion replay verifies the promoted activation is still live, so ping-pong rollbacks can no longer report a false success; the Refiner no-regression gate refuses kill-switch `not(known(...))` triggers on facts no case carries, widened exempt prefixes, appliesTo changes, message edits, obligation weakening, whole-test edits, reserved `label_` test ids and vacuous label-case bypasses; the three host-facing rule texts (messages.why, obligation.label, customChecks question) are sanitized with one shared rule set (NFKC normalization, command/approval/instruction-override detection, angle brackets, format characters); and challenger approval payloads (CLI `pd rule challenger status` and the Console governance panel) now carry the old/new rule diff, the Refiner change summary and single-sided comparison counts.
- cf64c5c: RulePolicy audit fix (R3, audit P0 #6, Owner decision 2026-12-08): OpenClaw is treated as a NO-advisory-channel host.
  
  The OpenClaw `tool_result_persist` reminder delivery only rewrote the persisted session JSONL — the in-memory `state.context.messages` of the same turn never saw the staged reminder, while PD still counted `advisory_delivered` and escalated live `remind` rules to hard `block` (verified against the real OpenClaw host source: agent-loop pushes the unmodified toolResult into the model context; `session-tool-result-guard` only persists the rewritten message). Until OpenClaw provides a truly model-visible non-blocking channel, OpenClaw behaves like WorkBuddy: a live `remind` rule is judged `observe` with the structured `advisory_channel_unavailable` degradation (reason + nextAction), reminders are never counted toward escalation, and `block` enforcement is unaffected. Restore condition: an OpenClaw hook that reaches the model's in-turn context, verified against host source.
  
  The retired delivery path (`policy-advisory` channel, the `tool_result_persist` hook registration, its SDK types and the plugin-surface registry entry) is removed; `rulePolicyHostCapabilities('openclaw').hasAdvisoryChannel` is now `false` so generated rule cards, situation guidance and Console copy state the limitation. Test infrastructure gained a repo-wide `PD_EXPERIMENT_ROOT` injection (shared vitest setup) so no test run can write the real user `~/.pd` (audit finding: an unisolated gate run wrote a degraded-enforcement marker into the real install).

### Patch Changes

- 6a719c5: Introduce the `communicate` RulePolicy/canonical-kind vocabulary without opening production RuleHost admission, declare OpenClaw `message`/`progress_card` as communication surfaces, and complete the golden candidate replay oracle with production communication-noise measurement. Activation reliability validation now distinguishes host declaration from current production evaluability so communication-surface rules remain rejected until the oracle-approved routing step opens them.
- Updated dependencies [f5005ad]
- Updated dependencies [b38b782]
- Updated dependencies [6a719c5]
- Updated dependencies [cf64c5c]
  - @principles/core@12.3.0

## 5.6.0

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
- 27f4b58: Extract RulePolicy production-route reachability into a single host-runtime assessment seam shared by the live gate and offline golden replay, preserving current write/execute/agent admission behavior while making non-admission of OpenClaw communication tools explicitly testable.
- Updated dependencies [e3f55fd]
- Updated dependencies [675bd3a]
- Updated dependencies [552d51c]
- Updated dependencies [f5fc0fd]
  - @principles/core@12.2.0

## 5.5.2

### Patch Changes

- 2374aec: Re-anchor sentinel pain_events rows to the verified host session during evidence recovery (Owner decision 2026-12-08, option A). MCP-ingested pains whose host-session claim never verified at submit time kept the `cli`/`unknown` sentinel in `pain_events.session_id` forever — and the behavior-example pack assembler matches Owner-selected tool calls against exactly that field, so RuleCode evidence attach was structurally impossible for those pains (artificer permanently parked in needs_human_review). Recovery already correlates the real session first-party from the submit tool_call row; it now completes the capture record by re-anchoring sentinel rows — never overwriting real capture provenance (SQL-level guard + conflict surfacing), audited in recovery_actions.jsonl, idempotent, and independent of the diagnosis reopen discipline.

## 5.5.1

### Patch Changes

- 25bd8ce: Incident 2026-12-07 follow-ups: (1) evidence recovery now writes the host-session binding through the ingress schema's verifiedHostSession channel, keeping the persisted payload consistent — an unbound v1 block coexisting with a session hint previously hard-failed re-entry validation forever (ingress_payload_mismatch:unbound_session_hint); (2) deterministic-invalid persisted facts now transition the diagnostician task to needs_human_review with a durable validationFailure record instead of silently spinning every worker cycle with zero trace; (3) evidence recovery no longer reopens the diagnosis family when neither evidence nor binding facts changed — a validation rerun had reset a completed family for no reason. Recovery can reopen needs_human_review families (terminal-until-recovered is recoverable by exactly this authority).
- Updated dependencies [25bd8ce]
  - @principles/core@12.0.2

## 5.5.0

### Minor Changes

- 6d27a95: SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001: worker-automatic pain evidence recovery (Owner directive 2026-12-07 — automation is the product; CLI is for host agents; pains never suspend). The OpenClaw worker cycle now patrols recent pipeline pains BEFORE the target-evidence reconcile: evidence incompleteness is detected from existing data (censored skeleton rows, unbound-but-correlatable submissions), at most one recovery executes per cycle through the single shared recovery authority (extracted into host-runtime `runPainEvidenceRecovery`; the CLI is now a thin wrapper), consent is re-read per attempt (fail-closed), retry budgets persist across worker restarts, and unrecoverable pains go to honest terminal states with structured reasons instead of silent limbo. Capture-blocked writes now emit bounded deduped observability events instead of returning silently.

### Patch Changes

- f0a3baa: SPEC-PD-RULE-POLICY-001 tasks 23.2–23.4 (PRI-1338): situation self-assessment prompt injection in all three hosts and OpenClaw block-copy routing.
  
  - 23.3: while at least one RulePolicyV2 rule is live, every host injects the verbatim core-rendered P-1 guidance plus one card line per live rule; shadow-only or empty rule sets inject nothing. The text is rendered solely by core's `renderSituationGuidance` / `renderRulePolicyCard` through the new shared host-runtime assembly `buildSituationGuidanceInjection` — no host defines a word of its own.
  - 23.4: an OpenClaw block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered text verbatim as `blockReason`; non-policy blocks keep the existing copy. Codex and WorkBuddy verbatim passthrough of policy block text is locked with real-entry tests.
  - 23.2: Property 17 (rule card determinism and completeness) covered by a fast-check property test, mutation-verified.
- Updated dependencies [5654091]
- Updated dependencies [bddc08f]
- Updated dependencies [847b5c7]
- Updated dependencies [f0a3baa]
  - @principles/core@12.0.1

## 5.4.0

### Minor Changes

- 360b662: SPEC-PD-PAIN-EVIDENCE-RECOVERY-001: pain evidence recovery from the authorized host transcript. Adds `pd pain recover-evidence` (dry-run by default, --confirm executes): correlates the pain binding first-party from PD's own tool_calls rows, reads the single correlated session from the OpenClaw transcript store read-only/consent-gated/bounded, completes censored skeleton user turns and inserts missing assistant turns into trajectory.db with per-row audit provenance, writes the binding into the pain payload, and re-opens terminal diagnosis families through the CR-06 reopen authority. Reverses the SPEC TD section-1.3 absolute prohibition as deliberate posture change under the zero-config authorization model (Owner directive 2026-12-07).
- 12c0476: Add the first RulePolicy generation slice for SPEC-PD-RULE-POLICY-001 task 21.1. `@principles/core` adds the P-5 Artificer policy output contract, workspace strictness configuration, deterministic validate/test/matrix/replay assessment with PD-overridden source-case facts, bounded three-round revision, unsupported/fact-request diagnostics, and policy artifact envelope persistence while leaving the legacy free-code branch in place for task 21.2 removal. `@principles/host-runtime` wires production Artificer execution to read-only trajectory-backed generation evidence using the same fact reconstruction path as replay.

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.
- 24eabf1: Remove the free-code RuleCode generation path for SPEC-PD-RULE-POLICY-001 task 21.2. `@principles/core` deletes the `ArtificerL2Adapter` generation assembly, the `artificer-l2-tool-contract` / `artificer-output-typebox` generation-side helpers, and the runner fallback that produced `implementationCode` when no policy evidence was wired; Artificer generation is now exclusively the RulePolicyV2 policy contract introduced in task 21.1. The `./runtime` entry point no longer exports the generation-only symbols `ArtificerL2Adapter`, `ArtificerL2AdapterConfig`, `ArtificerL2OutputCapture`, `ArtificerL2ToolContext`, `ARTIFICER_L2_TOOL_WHITELIST`, `buildArtificerL2Tools`, `ArtificerRuleOutputTypebox`, `ArtificerSourceTraceTypebox`, `GoldenTraceCaseInputTypebox`, and `RULECODE_SPEC_TEXT`. Existing code-bearing artifacts remain reviewable and activatable through the retained evaluation surfaces (`artificer-code-bearing` is intentionally kept until task 35); only the generation branch is removed. `@principles/host-runtime` and `@principles/pd-cli` rewire their internalization assembly and pipeline fixtures onto the policy evidence path with no operator-facing surface change. The telemetry union follows the deletion: `artificer_l2_turn`, `artificer_l2_complete`, `artificer_lineage_echo_corrected`, and `context_budget_trimmed` are pruned with their only emit sites, and the policy generation signals `artificer_policy_generation_unsupported` / `artificer_policy_lineage_artifact_invalid` are registered (PRI-1338); the durable workspace telemetry allowlist drops the dead `artificer_l2_complete` entry.
- Updated dependencies [5b9f568]
- Updated dependencies [dd67588]
- Updated dependencies [4b71d93]
- Updated dependencies [12c0476]
- Updated dependencies [24eabf1]
  - @principles/core@12.0.0

## 5.3.1

### Patch Changes

- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 9c727c7: Clean-Slate Wave 2G: retire the graduated `evaluator_artificer_repair_loop` and `diagnostician_core_grounding` feature flags so evaluator repair loop wiring and diagnostician core axiom grounding run unconditionally.
- 181442e: PRI-1338 task 22: add the shared RulePolicy artifact envelope and P-8 rule-card contract, route evaluator/owner approval review for policy artifacts through deterministic generation evidence while preserving legacy implementationCode artifacts, rerun policy tests and the fixed case matrix during rule activation, and surface policy shadow-evidence shape mismatch explicitly instead of as zero observations.
- 463b762: SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.
- Updated dependencies [f92d717]
- Updated dependencies [c84698e]
- Updated dependencies [9c727c7]
- Updated dependencies [d60bd6b]
- Updated dependencies [181442e]
- Updated dependencies [81a107d]
- Updated dependencies [463b762]
  - @principles/core@11.1.2

## 5.3.0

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
- ba9ef1a: Clean-Slate Wave 2A: retire historical online consent-file migrators in `@principles/host-runtime`:
  
  - Remove v2→v3 automatic migration of `.pd/codex-ingestion-consent.json` from `conversation-ingestion/consent.ts` (`readConversationIngestionConsent`, `recordConversationIngestionConsent`, and `grantConsentIfAbsent` now read/write only the canonical v3 `.state/conversation-ingestion-consent.json` ledger).
  - Remove v1→v2 legacy reader/migrator (`migrateLegacyControlState`, `PRODUCT_TELEMETRY_LEGACY_CONTROL_SCHEMA_VERSION`, `LEGACY_V1_ALLOWED_KEYS`, `migrateLegacyConsentFile`, `diskSchemaVersion`) from `product-telemetry/consent-store.ts` (any non-v2 `schemaVersion` now fails loud on read and is refused on write).
- 9ea1cb1: Retire PD 1.0 dead code from the OpenClaw trajectory store (legacy file importers, legacy trust/principle-event writers, unused export/stats reporting methods, and zero-caller query duplicates) without touching the SQLite schema, and unify correction-signal infrastructure across hosts: OpenClaw's default keyword store now delegates to the shared 32-term seed store from `@principles/host-runtime`, and Stage-2 classifier credential resolution is unified so `.pd/credentials.yaml` file credentials enable OpenClaw Stage 2 exactly as they do for Codex/WorkBuddy (the temporary env-only `requireEnvCredential` branch is removed).
- aa5b53f: Connect RulePolicy decision-ledger retention to the existing trajectory retention sweep. The sweep now reports policy-decision purge success, skip, or degradation separately so a governance-ledger cleanup failure remains observable without falsifying the trajectory result.
- 7ebeff1: Unify Runtime prompt-injection event construction through `@principles/host-runtime` and split the OpenClaw prompt hook's evidence-commit and adaptive-delivery responsibilities into internal modules. This is a behavior-preserving refactor: prompt content, event fields, fail-open semantics, journal records, selection metadata, and exported hook symbols remain unchanged.
- dc21e86: Share the OpenClaw signal rate-limit and discovery-budget state machine through `@principles/host-runtime` and route OpenClaw Stage-2 classifier construction through the shared host-runtime factory without changing plugin behavior.
- Updated dependencies [7ffd381]
- Updated dependencies [7ff2841]
- Updated dependencies [02baced]
- Updated dependencies [03c0c59]
- Updated dependencies [617e12f]
- Updated dependencies [191e788]
- Updated dependencies [eabffb3]
- Updated dependencies [cafca15]
- Updated dependencies [ef18c06]
  - @principles/core@11.1.0
  - @principles/install-layout@0.12.1

## 5.2.0

### Minor Changes

- 9ec6c8a: Add Pain Inbox reminders in PD Console for OpenClaw, Codex and WorkBuddy. Defer a candidate for 24 hours, 3 days or 7 days, or restore it early. Reminders reuse the existing workspace database without changing either source table.

### Patch Changes

- ca7f260: Retire the deprecated workflow funnel loader, its runtime resolver exports, and the hidden pd runtime flow show command. Configure diagnostician runtime profiles in .pd/config.yaml; Doctor continues to flag the old file without loading it. Stop decoding retired OpenClaw assistant-output empathy markers without changing trajectory schema, consent checks, evidence sanitization, or signal collection.
- Updated dependencies [ca7f260]
  - @principles/core@11.0.0

## 5.1.0

### Minor Changes

- ae8729b: Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.
  
  Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.
  
  Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.

### Patch Changes

- ed9a1d6: Share correction keyword learning, health tracking, and the observer optimization cycle while preserving OpenClaw's existing schedule, configuration, and workspace data.
- Updated dependencies [ae8729b]
  - @principles/core@10.0.1

## 5.0.0

### Major Changes

- a9e77ec: Retire the complete retired-RuleCode compatibility-scan chain under the Clean-Slate contract. RuleCode validation keeps its executable-text masking internally, but the legacy contract scanner, activation compatibility read model, hidden `pd runtime compatibility-scan` command, Console scan endpoint/display, host-runtime retired-symbol backstop, and installer upgrade preflight/visibility plumbing are removed as one current-path cleanup. Normal RuleHost admission evidence gates, live gate evaluation, and circuit behavior are unchanged.

### Patch Changes

- 95edc68: Preserve the evaluated Pain Inbox provenance when creating diagnosis tasks. The worker can process approved stall and idle-audit signals without weakening consent or the automatic submission gate.
  
  Background workers recover matching queued Inbox tasks from the old writer using a fenced update. Repaired tasks retain their original IDs, evidence, and authorization requirements.
- Updated dependencies [7652549]
- Updated dependencies [48d9593]
- Updated dependencies [a9e77ec]
- Updated dependencies [a8d4d29]
  - @principles/core@10.0.0

## 4.12.0

### Minor Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.

### Patch Changes

- Updated dependencies [6fa3e0f]
  - @principles/core@9.1.0

## 4.11.0

### Minor Changes

- 0e015f6: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R1: flip the four existing pain perception feature flags to default-on (zero new flags), add shared exclusive file locking and `grantConsentIfAbsent` to the v3 conversation-ingestion consent ledger (preserving W1 fail-closed WorkBuddy consent), add `Stage2ContextHydrator` for Codex/WorkBuddy Gate 3 context hydration, and add Console `/api/config/pain-perception` control and consent endpoints.
- ee7602f: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R2: add `inbox_candidate` verdict to Stage-2 confidence gate (`[0.45, required)`), route OpenClaw (`signal_confirmations`) and Codex/WorkBuddy (`governance_signal_admissions`) mid-confidence candidates into the unified Pain Inbox service with W3 CAS approval state machine and OpenClaw GSA marker bridge, enforce W4 explicit `source_revoked` terminal sweep, and expose `/api/pain-inbox` Console APIs.
- 7e61ea5: feat(pain-detection): implement R4 trajectory stall detector with W5 cross-table unique join ordering, null-error degradation, and inbox-only admission
- bf11432: feat(pain-detection): implement R5 idle-turn lightweight audit (W6 OpenClaw agent_end hook, Stop turn-end tracking, real injection event + immutable artifact version + lifecycle overwrite INCONCLUSIVE degradation, and BEGIN IMMEDIATE daily budgets)

### Patch Changes

- Updated dependencies [d0d5fc2]
- Updated dependencies [0e015f6]
- Updated dependencies [94b14d8]
- Updated dependencies [ee7602f]
- Updated dependencies [bf11432]
  - @principles/core@9.0.0

## 4.10.0

### Minor Changes

- 7f84ede: Pipeline convergence connection fixes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Steps 1–3):
  
  - Focus Dreamer exploration on the seeded candidate's persisted `sourceRecommendation` with observable degradation when absent.
  - Surface read-only shadow association suggestions (`diagnostician-association-shadow.ts`, `authorizesGeneration: false`) in PD Console rule-binding review without automatic writes.
  - Wire model-boundary source-material authorization re-verification (`assertArtifactEvidenceAuthorized`) into Dreamer, Philosopher, and Scribe runners and extend `formation-context.ts` + collection layer with deterministic `decisionBoundaryAt` / `visible_at_decision_time` / `post_hoc_owner_clarification` separation.
  - Review remediation (PRI-1332): the Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged or corrupt; the decision boundary is derived only from authenticated host-trajectory sources (never the diagnostician's own run records); only a credibly Owner-authored correction is a post-hoc Owner clarification; evidence time is never guessed from an identifier and stays unknown without a server-recorded classification.

### Patch Changes

- 0cb8775: Wire the existing forward environment snapshot capture through the real OpenClaw, Codex, and WorkBuddy tool-call lifecycles, including host-supplied turn/call identity where available.
- Updated dependencies [7f84ede]
- Updated dependencies [7d0ff42]
- Updated dependencies [196396c]
  - @principles/core@8.7.0

## 4.9.4

### Patch Changes

- 49ca316: Propagate the Clean-Slate Phase 3A retirement semantics through host installers, runtime workers, health commands, and successor enqueueing.
- Updated dependencies [49ca316]
- Updated dependencies [49ca316]
- Updated dependencies [dd3e3cd]
  - @principles/core@8.6.0

## 4.9.3

### Patch Changes

- 3d0034c: Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
- 3e69d97: PRI-1326 RuleCode evidence-compatibility remediation: fail-closed activation admission gate for the PRI-1324 evidence semantics (raw normalizedPath identity, paramsSummary fallback target proof, unverified call identity, hidden context reads), read-only evidence classification of validated rule artifacts in the compatibility read model (active AND historical; incomplete never masks as clean), operator-facing evidence section in `pd runtime compatibility-scan` and the console activation page, evidence-aware target-evidence adversarial replay matrix, and deterministic template path matching now gated on structured_path targetEvidence. Activation/promotion flow unchanged otherwise; no migration, no approval rewrite, no Shadow/Live expansion.
- Updated dependencies [3d0034c]
- Updated dependencies [3e69d97]
  - @principles/core@8.5.3

## 4.9.2

### Patch Changes

- 5f4952c: Update archived documentation references embedded in source comments, test fixtures, feature-flag descriptions, and operator-facing next-action text after legacy specs and fix reports moved under docs/archive.
- 0906c31: Keep malformed direct-path fallbacks reachable and align recovery composition probes with conservative history-completeness facts.
- Updated dependencies [5f4952c]
- Updated dependencies [0906c31]
- Updated dependencies [75f7541]
  - @principles/core@8.5.2

## 4.9.1

### Patch Changes

- 316a743: Preserve unproven call-identity and target-attribution evidence in RuleContext v2 instead of collapsing it into unsafe deterministic retry/target decisions.
- Updated dependencies [316a743]
  - @principles/core@8.5.1

## 4.9.0

### Minor Changes

- c748a69: PD Phase 1.5 evidence-infrastructure remediation (SPEC PD_PHASE_1_5 v1.0, 2026-11-29). Core: trajectory.db gains an additive `tool_calls.turn_id` column (the host's own turn identity — the same value as assistant_turns.run_id — giving an exact Turn→ToolCall join; legacy rows stay NULL and are never backfilled) and an immutable `environment_snapshots` table with an allow-listed writer `recordEnvironmentSnapshot` (secrets excluded by construction, payload bound by sha256, captureSchemaVersion pin). Host runtime: the shared after-tool-call handler persists turn_id from the host event context, captures one environment row per session via the new `afterToolCallEnvironment` option, converges the forward-evidence schema on every raw open path (production handler, governance admission), and exposes the capture facts to adapters. OpenClaw plugin: recordToolCall carries the event runId as turnId with a local additive-column guard. PD-Lab: the admission probe now declares the snapshot fidelity contract (pd-lab-snapshot.v1 manifest with FULL_FIDELITY/DB_ONLY modes, component digest binding, state.db verification, FULL_FIDELITY blob payload verification with honest integrity downgrade instead of silent pass), computes the report state model (executionStatus/admissionStatus/integrityStatus/authorizationStatus/redactionStatus/pathResults) with `ok` as an honest admission aggregate instead of a hardcoded true, verifies D6 decisions as structured owner-decision records (decisionId/purpose/validity window/approvalEvidence + git-protected revocation registry) with per-case grants bound to the dataset-level decision, recursively scans every dataset string leaf for redaction markers, reports a missing sessions row as a structured SOURCE_GAP instead of a silent skip, refuses a non-redacted dataset with neither --d6-decision nor --fixture at the entry, and discloses PIPELINE_REPLAY-READY-with-preview-only-outputs as a limitation; snapshot-and-discover emits the snapshot manifest at capture time and the A/B arm materializer initializes BOTH databases from the same controlled snapshot (HISTORICAL_REPLAY) instead of leaving state.db empty.
- 67a1779: PRI-1319 evidence integrity hardening (SPEC v1.1): claim-aware admission gate with full check trail (additive optional admission_json fields; legacy confidence semantics and the 0.5 threshold unchanged; synthetic-only and lineage-only material now refused with dedicated reasons); OpenClaw session-binding claim verification and the governance trajectory reader can read the plugin's own user_turns/assistant_turns tables under the same consent gate (audit B-1/B-2); Stage A/B model inputs are persisted to runs.input_payload and the distiller/router outputs may carry optional parallel confidence dimensions; candidate internalize resolves split-pipeline lineage via the diag_router-<parent> fallback (real-pipeline defect: every MCP candidate was refused internalization).

### Patch Changes

- 1b50814: P0 consent re-audit remediation (Fix-A..H, 2026-11-29). OpenClaw: conversation body capture now requires BOTH the host flag (exactly true) and a granted consent ledger record through one fail-closed authority; the import-time allowConversationAccess auto-grant is removed. pd-cli gains `pd openclaw setup` (--accept/--decline/--show-disclosure) to record/revoke the OpenClaw consent ledger, and decline triggers the immediate source-revocation sweep, whose report now covers the newly swept trajectory turn rows, blob files, signal_confirmations excerpts, and per-host skipped steps (host-runtime Fix-E r2: file-first blob deletion, containment-checked refs, NOT NULL-safe assistant purge). Installer: legacy-worker process scan retries three times with a 60s PowerShell timeout, tokenizes command lines per Windows argv quoting rules before the bounded-marker check, recognizes --once/--status/--readiness as bounded invocations, persists scan evidence on pending provisioning records, and keeps an injected process-table failure fail-closed. Diagnostician pipeline (core): the one-shot stage budget is clamped to the remaining parent budget, and the router stage receives its own 1.5× budget with the parent budget re-derived as the sum of stage needs — fixing the deterministic router under-timeout observed in the 2026-11-29 real-pipeline acceptance.
- Updated dependencies [c748a69]
- Updated dependencies [67a1779]
- Updated dependencies [1b50814]
  - @principles/core@8.5.0

## 4.8.1

### Patch Changes

- e302023: PRI-1299 Phase 1: unify evaluator repair task creation behind the core `createRepairTask` authority. host-runtime and pd-cli repair seeders now share the same RepairSuccessorIdentity adjudication, exact payload/channel checks, lineage proof, CAS backfill, atomic insert, and UNIQUE-race re-arbitration instead of maintaining parallel creation implementations. R1/R2 identities remain distinct, same-identity repairs are adopted only when their complete persisted identity matches, malformed or conflicting repairs fail closed, and `repairTaskRole: repair_artificer` records the OD-8 dual-role transition durably rather than relying on implicit `taskKind` inference.
- Updated dependencies [e302023]
  - @principles/core@8.4.1

## 4.8.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- 012adba: Repair task lineage validation + CAS backfill uplifted into `@principles/core` (PRI-1300). The new `validateAndBackfillRepairLineage` (@principles/core `./runtime` export, admitted) is the ONE write-side implementation of repair-lineage verification + missing parent/correlation backfill: it composes the existing `verifyRepairTaskIdentity` read-only authority with the six-precondition snapshot CAS (diagnosticJson + status/attemptCount/maxAttempts/leaseOwner/leaseExpiresAt/leaseGeneration) and returns a structured discriminated union instead of throwing host-shaped errors. The two evaluator repair seeders (host-runtime consumer governance + pd-cli rulehost pipeline runner) and the orchestrator `REOPEN_SOURCE_EVALUATOR` completion branch now share this single implementation — the per-host copies of hydrate + mergePITaskMetadata + full-snapshot CAS that drifted in parallel are deleted. The enumerated external contract is unchanged: host error string literals, throw/return shapes, terminal-status reuse refusal, telemetry/log lines, the CAS precondition set, and the zero-partial-write guarantee on concurrent modification are all preserved and pinned by the existing host/orchestrator suites plus new real-sqlite core tests. One deliberate hardening is review-visible: lineage backfill now replaces only the `pi_metadata` envelope and preserves unrelated root diagnostic keys (for example runner retry/validator evidence) instead of rebuilding the whole `diagnosticJson` document and silently dropping those keys.
- a7a3479: PRI-1301 (SPEC-PD-PIPELINE-SPINE-001 follow-through): executor module separation + rollout revision-target dedup — pure move + deduplication, zero behavior change.
  
  A — `executeSelectedInternalizationTask` and its typed input/output union move verbatim from `internalization-consumer-cycle.ts` into the new host-runtime module `internalization-task-executor.ts`. The consumer cycle keeps task selection/scheduling/per-kind runtime-profile resolution/adapter-L2 routing/preflight/input assembly/successor commit/recovery sweep/reconciliation; the six Peer Runner constructions now live in the executor module alone. The package public API is symbol-for-symbol unchanged — the executor entries re-export from the new module while cycle entries stay sourced from the cycle module (verified: identical export symbol set in dist/index.d.ts; only the internal re-export paths differ). The SPEC §3.5.2 construction-point whitelist guard tracks the new module (sole-constructor pin moved with equal strength, plus a zero-construction contract on the cycle file by non-whitelisting).
  
  B — the rollout reviewer's private `resolveRevisionTarget` copy is deleted; `handleRevisionRouting` now calls the shared `resolveRolloutRevisionTarget` (revision-reopen.ts) through the bound `stateManager.getTask` — the same single source the Owner revise_once route already consumes (owner-resolution-service). The two implementations were verified line-by-line equivalent before removal. Review evidence showed the private runner copy's optional `viaArtifactId` annotation was dead speculative API: git history proves no implementation has assigned it since its introduction (c41e91032), no `viaArtifactId:` object literal exists in any commit, and no production consumer reads the persisted payload field back into routing. The field is therefore not widened into the public shared `RolloutRevisionTarget` contract; the runner now records/passes the rollout task id directly, exactly as the fallback always evaluated. Regression tests pin the observable status quo (`rollout-revision-routing-convergence.test.ts`: exact two-field resolution results; persisted rolloutRevisionPayload.sourceArtifactId === rollout taskId; exact `rollout_revision_routed` telemetry payload; exact `rollout_revision_target_unresolved` payload; cross-route same-target parity) plus a new Owner-route end-to-end revise_once test on a rollout task. Error strings, telemetry events and routing semantics are unchanged; any future correction of the misleading persisted `sourceArtifactId` semantics must update those pins explicitly, never silently.
- Updated dependencies [2a5d707]
- Updated dependencies [e3ddf90]
- Updated dependencies [012adba]
- Updated dependencies [a7a3479]
  - @principles/core@8.4.0
  - @principles/install-layout@0.12.0

## 4.7.2

### Patch Changes

- a0a390e: Pipeline Spine Phase 2B/3 (PRI-1293): ONE single-step runner executor and ONE authoritative PeerRunnerKind correlation lineage. `executeSelectedInternalizationTask` (@principles/host-runtime, SPEC-authorized new export, re-exported by the existing consumer-cycle barrel star) extracts in place the six Peer Runner constructions from the consumer cycle and collapses the six hand-rolled branches in `pd runtime internalization run-once`; hosts keep their own entry facts (adapter/L2 routing, Owner-evidence preflight, workspace-scoped evaluator telemetry, gateDeps provenance) as typed discriminated-union inputs, and the scribe/artificer/evaluator ledger identity wiring is assembled once from (workspaceDir, stateManager) instead of three inline copies per entry. `rulehost-pipeline-runner` stays an independent synchronous adversarial operator (whitelisted). Four construction-point whitelists (diagnostician runners, internalization peer runners, PainSignalBridge, PainToPrincipleService) land in architecture-regression with multiline-tolerant scans, positive non-vacuity pins and file:line violation messages.
  
  Phase 3 fail-closes PeerRunnerKind lineage: `resolveAuthoritativeCorrelationId` (core-internal `correlation-lineage.ts`, reached cross-package only through a read-only static on `InternalizationOrchestrator`) walks parentTaskId only (10-edge bound, visited-set cycle detection, dangling-parent refusal), requires chain-wide trimmed correlationId consistency, cross-checks the root dreamer's two independent persisted identities (taskId-derived vs seed candidateId — A/A passes, A/B refuses `conflicting_root_identity_sources`, single-side adopts, both-blind refuses), and never accepts a descendant claim without root-side corroboration. The gate is wired at the single write authorities: commitNextTaskProposal ADVANCE (new structured `lineage_refused` decision — zero successor creation), the reopen core shared by Owner revise_once / rollout needs_revision / repair-complete reopen / revision cascade (structured `lineage_refused:<reason>` refusal before any mutation, historical chains safely backfill the recovered id into the same atomic write), the source-correction CAS reopen, and both evaluator repair seeders (host-runtime governance + pd-cli rulehost), which now persist correlationId + parentTaskId=sourceEvaluatorTaskId on repair tasks so repair chains prove back to their root dreamer and the next evaluator inherits the same id through the existing metadata machinery. DiagnosticianStageKind subtasks keep their parentTaskId + dependencyTaskIds semantics — no correlationId gate. Diagnostician chain behaviors, MVP core-loop invariants, deterministic repair ids, causeId idempotency and lease/recovery mechanics are unchanged and pinned by the existing suites plus new unit/integration/parity tests (12 mandated lineage cases through real stores).
- Updated dependencies [a0a390e]
  - @principles/core@8.3.1

## 4.7.1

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
- Updated dependencies [e4f4337]
- Updated dependencies [b7134ff]
- Updated dependencies [ce6049a]
- Updated dependencies [528d7a5]
  - @principles/core@8.3.0
  - @principles/install-layout@0.11.1

## 4.7.0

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
  - @principles/install-layout@0.11.0

## 4.6.0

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

### Patch Changes

- Updated dependencies [00ec958]
- Updated dependencies [d2799f4]
- Updated dependencies [652409b]
- Updated dependencies [3a3b142]
  - @principles/core@8.1.0
  - @principles/install-layout@0.10.0

## 4.5.1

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
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [5e30d93]
  - @principles/core@8.0.1
  - @principles/install-layout@0.9.1

## 4.5.0

### Minor Changes

- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。
- 5f2378d: Principle Context Batch 1（PRI-1269，Owner 2026-11-17 授权）：CURRENT_FOCUS 由 Agent 工作记忆文件转型为 Owner 手动维护的 Principle Context 来源文件（只读）。退役 prompt 路径的自动恢复/自动压缩/历史版本注入/工作记忆注入与 compaction 工作记忆写入；`/pd-focus compress` 退役，`status` 改为文件事实（存在性/大小/行数/更新时间），`rollback` 改为原始字节恢复（先备份当前原始字节，不改写换行/BOM、不追加版本或状态文本）；`/pd-init` 改为访谈并输出三节草案（不写文件）；普通 OpenClaw Prompt 启动不再创建 CURRENT_FOCUS.md（模板移除）；`projectFocus` 旧配置保留加载兼容但不再产生任何读取或注入行为（标记 deprecated）。
  
  **Breaking（@principles/core）**：`@principles/core` 根导出与 `@principles/core/prompt-builder` 子路径移除已退役的工作记忆/压缩符号（`compressFocusContent`、`parseWorkingMemorySection`、`workingMemoryToInjection`、`mergeWorkingMemory`、`extractSummary`、`extractMilestones`、`validateCurrentFocus`、`cleanupStaleInfoPure`、`DEFAULT_FOCUS_COMPRESSION_OPTIONS`、`extractDescription`、`extractProblems`、`extractNextActions`、`deduplicateArtifacts` 及类型 `FileArtifact` / `WorkingMemorySnapshot` / `FocusCompressionOptions` / `FocusCompressionResult`）；仅保留 `extractVersion` / `extractDate` 两个展示辅助函数。这些符号随其唯一生产消费者（openclaw-plugin focus 链路）一并退役，无内部调用者残留。

### Patch Changes

- 85ec815: 宿主反馈证据链四项修复：`pd_submit_pain` 接受宿主会话声明并按本工作区授权轨迹校验（PRI-1260，verified 才写 sessionIdHint 与回执关联，未验明保留 unbound 合同并回报具体原因）；Codex live/catch-up 采集复用正式 v3 授权判定，缺失/撤回/失败记录在读转录前拒绝（PRI-1262）；超限完整 JSONL 记录由 pipeline 扫描跳过并留可追踪处置，检查点前进、与未完成尾部区分（PRI-1261，Codex+WorkBuddy 生产边界）；授权轨迹读取器接入 pd diagnose/pain retry 与 Codex/WorkBuddy worker/auto-run（PRI-1265，会话两种拼写匹配、过期档不可见）。
  
  评审轮整改（2026-11-18）：live 采集路径同样先过正式授权判定（撤回/缺失不再落 prompt）；超限跳过路径对 `compacted` 控制记录有界提取并应用 compaction（无法安全解析则不越过该记录）；轨迹读取只服务 `retention_class IN (operational, promoted)`、返回最新 N 条、精确 rollout_identity 优先（子代理原文不再混入父会话）、可选 host 隔离；会话校验排除 sentinel 值；过期行重放不再复活正文。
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

## 4.4.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [9259474]
- Updated dependencies [8389a54]
  - @principles/install-layout@0.8.3
  - @principles/core@7.10.1

## 4.3.1

### Patch Changes

- 45a7fd7: Use the shared provider credential lookup for runtime readiness, including keys stored in the PD credentials file. Persist accepted asynchronous pain reports before starting diagnosis so workers can resume them when the provider becomes available.
- Updated dependencies [63e76a8]
- Updated dependencies [45a7fd7]
- Updated dependencies [7d83c6a]
- Updated dependencies [592f50b]
  - @principles/core@7.10.0

## 4.3.0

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

## 4.2.1

### Patch Changes

- 32ebfa6: 控制台 LLM 配置改为「选供应商 → 选模型 → 贴密钥」：供应商地址与模型列表来自内置 pi-ai 目录（只读投影），自建端点收进高级设置；密钥写入 `~/.pd/credentials.yaml`（0600 / Windows icacls 尽力而为），环境变量优先，密钥不回显、不进日志与 URL；新增可选的连接测试（先试模型列表，再试极小 chat）并区分网络不可达、认证失败与上游错误。ADR-0016 §2.2/§5 与 ADR-0022 相应适用范围经 Owner 2026-11-14 授权修订（PRI-1213）。
- Updated dependencies [5b0667c]
- Updated dependencies [32ebfa6]
- Updated dependencies [e1beb86]
  - @principles/install-layout@0.8.2
  - @principles/core@7.8.0

## 4.2.0

### Minor Changes

- fac2efd: Console → Settings 新增「自适应原则注入」工作区入口（Codex 桌面普通聊天，首版只追加）。
  
  - `runtime_v2_prompt_activations_injected` 事件新增可选 `adaptive` 事实：`resultCode`、`scored`，以及只在最终装配真的包含该 id 时才出现的 `appendedActivationId`（以最终装配为准，不以“模型选中”为准）。
  - host-runtime 诊断行新增 `targetActivationId`，并新增只读的 `readAdaptiveInjectionRecords`（严格 unknown 解析、按工作区过滤、最新在前）。
  - Codex pd-hook 在不改变 Native 路径的前提下记录该事实；`needs_setup` 记为 0 次评分请求。
  - 设置页新增工作区入口：当前工作区、开关、最需要处理的一件事（零原则 / 读取告警阻断 / 既有替换配置 / 已开启待机会）、固定服务组合、发送数据说明、「已保存」与「已观察到宿主调用」分离、上一次结果与静态前后示例。保存配置零评分请求。
  - 追加模式边界：`replaceableActivationIds` 非空时拒绝开启与改写服务配置（仍可关闭），通用开关写入同样受该边界约束。

### Patch Changes

- 5bd8613: 控制台审批：历史 scribe 工件的身份改为沿候选血缘解析账本原则，批准预检不再把本可激活的记录判为永久不可批准。
  
  - 追溯性影响：`#2614` 收紧 preview 身份口径（移除 `principleDraft.title` 兜底）后，2026-09 之前未回填 `source_principle_id` 的历史审批从可批准变为永久不可批准。生产 33 条 pending prompt 审批中约 18 条可通过血缘恢复，约 15 条确实没有账本对应。
  - 预检与激活共用同一身份权威（existing `resolveLedgerPrincipleId` / `resolveLedgerActivationId`），属于连接既有能力，不是新增校验。
  - 队列对确实无法解析身份的 pending 记录禁用批准并说明原因/下一步，保留“不批准”出口；不删除、不隐藏历史数据。
  - 不做隐式数据写入或迁移；如需批量回填 `source_principle_id`，另开工具。
  - Rollback：新增字段均为可选、无 schema 变更，回退提交即恢复旧行为。
- b0c5aad: Improve pipeline lease ownership, retry safety, and runtime observability.
- cda7c2f: Correct RuleHost telemetry time-window filtering and preserve degraded enforcement evidence.
- Updated dependencies [fac2efd]
- Updated dependencies [f671c65]
- Updated dependencies [7163c3b]
- Updated dependencies [b0c5aad]
- Updated dependencies [3e31f77]
  - @principles/core@7.7.0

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
- Updated dependencies [523871d]
- Updated dependencies [8fea906]
  - @principles/core@7.6.3

## 4.1.2

### Patch Changes

- f62d43a: OG-4：为 **Codex / OpenClaw / WorkBuddy 三宿主全部部署**在生产 MCP 入口注册 `pd_submit_pain`（Owner 2026-11-13 授权，记录见 `docs/implementation-reports/PD-MCP-GATE3-OWNER-DECISION-CARD.md` §〇 r5 + r6；r6 把 r5 的 WorkBuddy 单宿主范围扩展为三宿主）。
  
  - **接线**：`pd-mcp-server/src/index.ts` 在装配层对任一**已知** `PD_MCP_HOST`（codex / openclaw / workbuddy）显式传入 `enableSubmitTool: true` 与 `callSubmitCapability`；host 标记**缺失**时保持 recall-only，**存在但未知**时启动失败（`host_invalid`，exit 1）。`server.ts` 的默认 gate 保持 `false`，不引入 env var / feature flag，OG-4 安全边界未降级。
  - **config 绑定**：新增 `src/submit-assembly.ts`，复用 `host-runtime/pd-config` 的 `loadPdConfigForPlugin` 把 Core `submitPainCapability` 绑定到有效 `.pd/config.yaml`，并按启动绑定传入 `hostKind` 使各宿主记录可归因；config 校验失败时该宿主降级为 recall-only，日志只记固定原因码（`errors[].reason` 可能含绝对路径或 YAML 片段，禁止入日志），**绝不回落** `.state/workflows.yaml`（PRI-393）。`host-runtime` 新增 `./pd-config` 公共子路径导出，`pd-mcp-server` 新增 `@principles/host-runtime` 依赖；`bundle-plugin.mjs` 的 MCP staged 清单同步把该依赖改写为 `file:../host-runtime`，否则自包含发布构建会回退到 registry 解析。
  - **治理**：Codex PreToolUse matcher 扩展为 `Bash|apply_patch|pd_submit_pain`（事件可被观察到）；**tool-semantics 分类有意不登记**，三宿主均解析为 `other`。理由：`CanonicalKind` 是文件变更轴，`write` 会进入 `computeBehaviorFacts.writeCount` 并关闭 `other ⇒ facts incomplete` 的保守闸门，而该工具写账本、payload 无目标路径；OpenClaw `hooks/gate.ts:363-366` 只路由 write/bash/agent 三族，登记会造出 `hasHostTool` 为真却永不触发的假声明（PRI-741）。解析为 `other` 时 rule-context provider 挂起而非断言事实。待 `CanonicalKind` 支持非文件变更或实机取证后补登记。
  - **文档**：决策卡 r5 + r6 授权记录、SPEC §7.7 / TD §5.1.1 状态同步、`pd-mcp-server/README.md`、`2026-11-11-pain-submit-limited-rollout.md` 标记 SUPERSEDED。
  - **回归**：真实 stdio 进程用例断言三宿主 `tools/list` 均为 2 工具（`readOnlyHint:false`）、host 缺失时仍 1 工具；pd-mcp-server 全套、3 份 tool-semantics 契约、Codex hook matcher 契约、G4-1～G4-7 架构守卫全绿；eslint / tsc 0 错误。
  - **发布**：改动涉及 installer 分发的 runtime，installer 必须随版本列车发版，否则已安装机器拿不到新 MCP Server。生效还需重启各宿主会话（或 `/reload-plugins`）。
  - **已知既有红灯**：`mcp-binding-contract-parity.test.ts` 在 origin/main 上因 `758dd2f51 (#2614)` 新增 5 个 `experiment_*` launcher reason code 未同步契约声明而失败；该失败在主树旧基线复跑 40/40 通过，非本变更引入。
- fb2bcb1: RuleHost 决策内核收敛（PRI-1208）：共享门新增结构化 `evaluationFaults` 与 `evaluationStatus`，OpenClaw 适配层据此写入 `rulehost_unhealthy` / `rulehost_skipped` / `evaluation_failed`（此前这些事件在生产中没有产出）；删除无生产接线的 legacy RuleHost 路径与 `getRuleHost`。
- 93eaa26: 存储访问收口第一批（PRI-1207）：trajectory.db 读失败可判定，console 不再把“读不到”渲染成 0
  
  - core：`TrajectoryDbUnavailableError` 增加 `code`（file_missing / schema_missing / locked / corrupt / io_error），只读打开与查询失败统一分类，不再让调用方靠 message 猜原因；4 个只读 state.db read model 改走既有 `SqliteConnection`。
  - pd-console（随 create-principles-disciple 发布）：4 处 trajectory.db 直连改为既有 `openTrajectoryDbReadonly`；缺库/读失败产 degraded 信号，证据数与 gate 拦截数保持“未知”，不再悄悄显示 0。
  - **对外可观察契约变化（pd-console API）**：规则候选绑定的 `pain.source` 在 trajectory 库缺失或损坏时由 `"unknown"` 变为 `"unreadable"`。`"unknown"` 现在只表示“库可读、但该 pain 没有记录”；消费方若用 `source === 'unknown'` 判断“未记录”，必须区分这两种情况。这是本批次有意为之的语义修正（读不到 ≠ 未记录）。
  - host-runtime / pd-cli：剩余 `.pd/state.db`、`.state/trajectory.db` 路径字面量改走 `resolveStateDbPath` / `resolveTrajectoryDbPath`，解析结果逐字不变。
- Updated dependencies [fb2bcb1]
- Updated dependencies [93eaa26]
  - @principles/core@7.6.2

## 4.1.1

### Patch Changes

- 758dd2f: Experiment isolation hardening for the real OpenClaw host E2E:
  
  - the MCP launcher refuses an experiment (`PD_EXPERIMENT_ROOT`) whose `PD_MCP_LOG_DIR` is missing or outside the root, and refuses a binding whose workspace is outside the root;
  - the experiment launcher pins `PD_MCP_LOG_DIR`, validates the OpenClaw profile's per-agent workspaces, and materializes a canonical `.pd/install.json` runtime layout under the experiment root (removing the `pd_cli_entry_missing` root cause);
  - the launcher's path canonicalization now handles not-yet-created directories (8.3 vs long path forms) instead of misclassifying them as outside the root;
  - prompt activation identity now requires the formal ledger UUID: the `principleDraft.title` fallback is gone, activation/artifact UUID mismatches refuse injection, and legacy title activations keep working as an explicitly marked `legacy_title` identity without creating new title-keyed receipts;
  - prompt/implementation/defer candidates are reported as `candidate_kind_not_ledger_eligible` (a type boundary), not `candidate_kind_invalid`, and Owner correction phrases from the real-host regression are ambiguous candidate discovery terms.
- Updated dependencies [758dd2f]
  - @principles/core@7.6.1
  - @principles/install-layout@0.8.1

## 4.1.0

### Minor Changes

- a35c3a3: Score a replaceable Adaptive Activation with two independent judgments in the same single Decisions request: whether the incoming principle directly helps the user's next required step, and whether this turn can drop the Owner-listed outgoing principle while keeping the constraints the task still needs. PD selects only candidates that clear the existing `0.70` line on both, keeps the append question unchanged, and reports `replacement_unsafe` separately from "candidate not applicable". Protocol version moves to `v3-20261112` so old and new evidence cannot be mixed.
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

- baea50e: CLI 恢复探针预算改为从控制台请求预算派生，探针不再可能晚于请求超时（PRI-1202）。
  
  - 根因：控制台 `asyncHandler` 的请求预算是 10s（超时返回 504），而 `probeCliActivationStatus` / `probeCliDeactivateDryRun` 各自携带 15s 字面量预算。两个常量互不知情，慢环境下即使只有一个探针也可能在请求被判超时后仍在运行。
  - 修复：新增 `CONSOLE_REQUEST_BUDGET_MS`（10s）作为唯一权威，探针预算 `CLI_RECOVERY_PROBE_TIMEOUT_MS = CONSOLE_REQUEST_BUDGET_MS - CLI_RECOVERY_PROBE_HEADROOM_MS`（2s 余量 → 8s），控制台 `REQUEST_TIMEOUT_MS` 直接复用该常量。
  - 回归：探针默认预算的假时钟测试在请求预算到期前 1ms 断言探针已失败关闭；把探针预算改回 15s 时该测试与派生关系断言同时变红。另加真实 HTTP listener 的 owner-review 正常路径 200 用例。
  - 发布：本变更同时修改了 `@principles/pd-console`（private 包，由 `create-principles-disciple` 打包分发），故 installer 必须与 host-runtime 一同发版，否则已安装用户拿不到修复后的控制台。
- Updated dependencies [6f1b469]
- Updated dependencies [3433a54]
- Updated dependencies [5126555]
- Updated dependencies [531d336]
  - @principles/core@7.6.0

## 4.0.0

### Major Changes

- 3e1c29d: Allow one budget-safe Adaptive Activation replacement when the workspace explicitly lists the outgoing Owner-approved activation in `adaptiveActivation.replaceableActivationIds`. The selector compares the incoming and outgoing directives for the current task; missing permission, protected directives, or stale authorization preserve the Native prompt.
  
  **BREAKING — `@principles/host-runtime` (major).** The exported `AdaptivePriorityProvider` keeps its arity but not its third parameter type: `excludedByBudget: boolean` became `AdaptiveGapOptions` (`excludedByBudget` plus `replacementByActivationId`). The `selectNativeGap` callback of `buildActivePrinciplePromptContext` changed the same way, and `AdaptiveGapOptions` is a new barrel export. A boolean-typed implementation now receives an object at runtime — it type-checks as broken, and a silently accepted boolean would disable the replacement plan. Every in-repo host adapter (Codex, WorkBuddy, OpenClaw) moves in this PR; any external host integration that implements or calls the provider must adopt the object form. Semver: breaking public signature change → major (`docs/architecture/VERSIONING_AND_COMPATIBILITY.md` §2.2).
  
  **BREAKING — `principles-disciple` (major).** The exported `resolveOpenClawNativeGap(...)` helper forwards `AdaptiveGapOptions` as its third host-runtime argument instead of the former boolean. Plugin hooks (`before_prompt_build`) and every frozen wire literal are unchanged.
  
  Level rationale for the remaining packages: `@principles/core` is minor because it only adds the backward-compatible optional config field `adaptiveActivation.replaceableActivationIds` (an additive config schema extension); `create-principles-disciple` is patch because it only bundles the plugin payload and follows the same version pass (C4 assembly edge).

### Minor Changes

- 2a49e33: PRI-1179：把 full 层文本策略接到生产路径，并保存 Codex reasoning 的可读摘要。
  
  `@principles/core` — `sanitizeString` 增加可选 `maxChars` 内容上限（默认 200 行为不变；截断后仍追加 `___TRUNCATED___`，与旧的 200→215 形状一致）。
  
  `@principles/host-runtime` — `ingestGovernanceObservations` 接受 `maxVisibleTextChars`，insert / user-turn 冲突比较 / fill 三条 `visible_text` 路径共用同一上限（避免 full 层行在 replay 被误判为 lineage conflict）；`runConversationIngestion` 接受 `textPolicy` 并透传。默认值不变，既有 bounded 路径与宿主观感不变。Codex 披露升版：`CODEX_INGESTION_DISCLOSURE_VERSION` 由 `g2a-2026-08-28` 改为 `g2b-2026-11-12`，中英文本写明「保存模型写出的思考摘要，加密正文既不读取也不保存」——按旧披露授予的同意因此回落到 bounded，直到重新同意。
  
  `@principles/codex-adapter` — 新增 `resolveCodexTextPolicy`：读真实 v3 同意台账，仅当 `granted` 且 `disclosureVersion >= CODEX_INGESTION_DISCLOSURE_VERSION` 时使用 full 层 20,000 上限；台账缺失/不可读/已撤销/旧披露一律 bounded（只会收窄）。decoder 开始投影 reasoning 的明文 `summary`（没有 summary 则不写，`encrypted_content` 永不读取），此前 reasoning 记录被整体丢弃。WorkBuddy 侧的 full 层接线未包含在本批（其披露版本常量归属 `pd-cli`）。

### Patch Changes

- 9bb9127: Adaptive Activation scores only missing principles that fit alongside the Native context. Select the strongest applicable candidate without a preset score gap, preserve Native order, and explain when no candidate fits or revalidation prevents assembly.
- 4881436: PRI-1187：新增"只记录不改行为"的 `affectedTools` 偏差埋点。当规则声明不覆盖当前动作、但按安全门策略仍参与评估时，输出一条结构化事件（规则 id、声明工具/族、实际动作族、规则自身决策）；默认开启，可用构造项 `affectedToolsObservability.enabled=false` 或环境变量 `PD_AFFECTED_TOOLS_OBSERVABILITY=0` 关闭，sink 异常被吞掉，绝不影响判定。gate 顶部同时注明"规则不按声明过滤，声明只用于激活期校验"，并链接 proposals 文档。
- 2ceca52: PRI-1171 P2 工单⑦：采集健康可观察。`pd health` 主报告内嵌三宿主对话摄取段（每宿主 hostFlag/ingestionFlag/consent 元数据/检查点水位 lastSuccessAt·checkpointOffset·lagBytes·lastDegradation/显式 live_only 会话列表——live 路径从不写 checkpoint，缺检查点是状态不是滞后异常；openclaw 为显式 not_wired 行，P3 工单⑨接线；全部降级带 reason+nextAction，cli-1/6 合规）。host-runtime 新增 `listGovernanceUncheckpointedSessions`（live_only 数据面，有界+截断标记）。workbuddy-adapter 导出 `locateWorkbuddyTranscriptBySessionIdentity`（采集写入者与健康读取者共用同一定位器）。宿主适配器在 pd-cli 内惰性加载（PRI-1061 宿主无关启动：`pd health --help` 在适配器缺失时仍可启动，缺失降级为结构化 host_adapter_unavailable）。Console 新增只读采集健康状态页（`/api/health/ingestion` 逐字透传 CLI 权威报告 + `/ingestion-status` 页面 + 工具导航项；G6 红线：状态视图，非轨迹浏览；pd-console 为私有包，其发布意图按 guard 指引落在 installer patch）。
- Updated dependencies [3e1c29d]
- Updated dependencies [422f4e2]
- Updated dependencies [759be56]
- Updated dependencies [f504a7c]
- Updated dependencies [a3b6155]
- Updated dependencies [40a8181]
- Updated dependencies [c61f388]
- Updated dependencies [2a49e33]
- Updated dependencies [35fc780]
  - @principles/core@7.5.0

## 3.5.0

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

- 6000713: 修复 Adaptive 选择在“宿主截止窗口同时也是生成窗口”时的诊断归类竞态：两个计时器落在同一时刻，`Date.now()` 可能仍比截止时间早 1ms，于是“哪个 controller 先中止”决定了失败码，间歇性把 `TURN_DEADLINE_EXCEEDED` 误报为 `SELECTION_EXPIRED`（`tests/pd-hook-adaptive.test.ts` 在三条互不相关的 PR 上出现过同一签名）。现在以“实际到期的窗口”为唯一依据（P4）：被宿主截止时间封顶的窗口一律归因为 `TURN_DEADLINE_EXCEEDED`，与真实计时器先后无关。
- e872dbf: Score only authorized principles missing from the current Native prompt. Codex and WorkBuddy use the shared scorer. OpenClaw can use it when its host supplies the current admitted message and ID. Each host has an independent opt-in; legacy OpenClaw mappings keep precedence.
- 9c425d8: Use a shared two-second Codex Adaptive scoring window from send to a validated response, capped by the existing host deadline. Waiting for headers no longer has an independent 500 ms cutoff. Timeouts still cancel the request and fall back to Native; Adaptive remains opt-in.
- d46ab03: Adaptive activation now asks ONE Decisions request for independent per-candidate applicability conditions plus an "insufficient context" condition, validates the response model against an exact allowlist, and adjudicates locally into `selected` / `none_applicable` / `uncertain`. The Codex hook enforces a 1 s envelope from the actual send to a fully validated answer table (earlier of that envelope and the host window minus the assembly/output reserve), cancels the body when it is crossed, and reports bounded per-case scores on its diagnostic. Selection still reuses the revalidated candidate snapshot, `additiveOnly` packing and the Native fallback; the default-off switch is unchanged.
- 8a5c1e8: WorkBuddy 对话采集端到端接通（PRI-1171 P2 工单④–⑥，本 PR 同时包含编码/解码、Owner 原话投影与运行时接线）。新增 `ingestion/` 模块：`encodeWorkbuddyCwd`（按盘上取证样本锁定的目录编码契约）、确定性转录定位/校验（hint 优先 + `<projects>/<encodeCwd(cwd)>/<sessionId>.jsonl` 推导，含穿越/包含/主会话形状/会话身份一致性校验）、六记录类型宽容解码（message/function_call/function_call_result/reasoning/file-history-snapshot/ai-title，另容忍 session-meta/fork/未知类型——跳过全部计数告警，不静默）、callId 工具配对（配对缺失侧 partial）、reasoning parentId 链归属（失败=partial+unattributed，不猜）、压缩标记只告警不传墓碑、checkpoint 种子合成序数、50MB 单会话告警。host-runtime：`GovernanceObservationKind` 联合增 `reasoning`；工具调用与结果共用 `call:<callId>` logical key，跨窗口完成时可合并工具事实（不再产生两条永不修复的 partial）；写入事务改用 `BEGIN IMMEDIATE`，并容忍并发 hook 争抢 journal_mode 切换。变体基线固化 fixtures + 契约/集成/E2E 测试。
  
  真实载荷保护（PR #2534 评审批次 A P0 修复）：WorkBuddy 的 `message/user` 记录在真实盘上是约 15KB 宿主 `<system-reminder>` 上下文 + 尾部 `<user_query>` 中的 Owner 原话。解码器改为 **fail-closed**：只从 `<user_query>` 结构化边界投影 Owner 原话，并过滤落在 `<system-reminder>` 区间内的伪造标签；无法确认边界时落 `partial` + `wb_user_context_unconfirmed` 告警且不写 `visibleText`——绝不把 AGENTS/身份文件/工具说明当 Owner 证据入库，也不存在"换个标签就整段放行"的 fail-open 通道。新增标签变体、上下文内伪造 `<user_query>`、纯上下文、未闭合等回归；裸明文被显式测试钉为 partial（契约变更，见测试内注释）。
  
  工单⑤⑥接线：新增 `workbuddy_conversation_ingestion`（quiet，默认关）与 lifecycle census 条目；`pd workbuddy setup` 是该开关 + v3 同意记录的**受支持入口**（约定，非强制边界：consent API 公开导出、ledger/config 均为普通文件）。`--accept` 在执行前展示披露（`--json` 时写 stderr 以保持 cli-1 严格 JSON）；先开 flag、成功后写 granted，失败时用**写入前捕获的原始字节**经 tmp+rename **原子回滚**（undo 路径同样原子）。运行时**真实读取** v3 consent ledger（Codex 路径仍硬编码 granted），撤销即时生效。WorkBuddy 插件注册 `Stop`（30s）→ decoder 映射 `turn_complete`（Stop 无 cwd，不伪造）→ `ingestWorkbuddyConversation` 把 snake_case `transcript_path` / `agent_transcript_path` 桥接到 `HookHints`；Stop 解码接受二者至少其一（官方 hooks reference 只列 `transcript_path`，仓库 capability matrix 写 `agent_transcript_path`，两者冲突且**尚无真实 Stop payload 取证（NOT_RUN）**，因此在拿到真实载荷前接受并集）。worker 增加按 durable checkpoint 精确 sessionId 定位的有界 catch-up，并打印 catch-up 行；reconcile 的 promotion recovery 参数按宿主绑定为 `codexConversationIngestionEnabled`，WorkBuddy worker 固定传 `false`——WorkBuddy 的同意绝不释放 Codex 证据。三层门（host.workbuddy + ingestion flag + consent=granted）任一关闭均零转录读取。
  
  真实回滚面：本 PR 不是"单 PR revert 即恢复原状"。仓库代码回退后，已安装插件清单里的 `Stop` 注册仍会存在，直到用户更新/卸载插件；workspace 中已写入的 `workbuddy_conversation_ingestion` flag 与 consent ledger 也是持久事实（回退后无读取方，属安全残留）。运行期关闭应按顺序使用 `pd workbuddy setup --decline`（撤销同意 + 关 flag）；恢复默认态需同时更新已安装插件。
- 27ba1b9: 风险行数估算改为从 `ToolSemanticRegistry` 派生：`estimateLineChanges` 不再维护第二份 raw tool 名单，凡声明为 `write` 的工具都自动纳入估算，载荷形状按参数键判断；无载荷的写入按删除量级处理。共享 RuleHost 门与 OpenClaw 插件 hook 同步改用同一权威，`check-tool-semantics-authority` 对该文件的 7 条 allowlist 例外全部删除。
- 054aca8: RuleHost 门恢复入口路由契约：只有 `write` / `execute` / `agent` 家族、且能提取到非空目标路径的调用才进入规则评估；`read` / `search` 及其它类型、以及无路径调用直接放行，RuleCode 引擎零调用。
  
  同时修掉 `normalizedPath === null` 永远不成立的死分支——无路径时 `normalizePathPure` 返回 `""`，此前被当成"有路径"进入评估。
- Updated dependencies [e872dbf]
- Updated dependencies [cb987f8]
- Updated dependencies [b7b1efd]
- Updated dependencies [d46ab03]
- Updated dependencies [028c0c5]
- Updated dependencies [8a5c1e8]
- Updated dependencies [27ba1b9]
- Updated dependencies [054aca8]
- Updated dependencies [b0e601f]
- Updated dependencies [3c430fc]
  - @principles/core@7.4.0
  - @principles/install-layout@0.8.0

## 3.4.1

### Patch Changes

- c75aaf3: 内置代理 pi-ai 调用层第一阶段稳定性修复。
  
  - 取消真正中止在途请求：run 级 `AbortController`，超时与取消共用同一 signal，`cancelRun()` 不再只改状态。
  - 统一时间预算：修复调用继承 run 剩余预算，剩余不足 1s 直接跳过并留痕，不再各自拿新的 60s。
  - 传输重试交给 pi-ai 内建重试（`maxRetries` + `maxRetryDelayMs = 30s`），PD 仅保留输出预算下调阶梯，4xx 不再被重试。
  - provider 错误按 HTTP 状态码分类（401/403、400/422、408、429、5xx），遥测保留 `httpStatus` 与分类来源。
  - 上下文先估算后调用、溢出可识别；删除 Artificer 的 5 万字符静默截断，改为按模型窗口推导裁剪并发出 `context_budget_trimmed` 留痕。
  - 原则选择补上 `adaptive-selection-output` schema，缺 `id`/`digest` 的 `selected` 答案由适配器拒绝，失败码映射为 `SELECTION_OUTPUT_INVALID`。
- 96d8a69: 收敛 OpenClaw 对同一 tool call 的二次评估，行为对齐共享门。
  
  - `@principles/host-runtime`（patch）：共享门对非阻断判决（`auto_correct` / `requireApproval` / 普通放行）在 `metadata` 中补齐 `matched` / `ruleId` / `principleId` / `ruleReason` / `correctionProposal`。适配器据此可直接记录并应用共享门已经得出的判决，无需为同一 tool call 再评估一次。全部为新增可选字段，未消费这些键的适配器行为不变；`allow` / `deny` 的最终判定口径未改。
  - `principles-disciple`（patch）：OpenClaw 适配层在共享门给出 `auto_correct` / `requireApproval` 后不再回落到 legacy `handleBeforeToolCall` 重新评估同一 tool call，非阻断判决的记录与应用改由共享 handler 使用上述元数据完成。这是同一输入的内部一致性修正（消除重复评估及其潜在的观测差异），不新增对外接口，也不改变阻断/放行的判定语义。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边），插件行为修正需要随安装器一起发布；无安装器侧逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：三处改动都不新增宿主可见能力、不改变 `HostEventResult.decision` 的语义、不新增配置或开关；只消除同一 tool call 的第二次评估并把既有判决事实透出给适配器。`create-principles-disciple` 的 patch 由仓库 C4 装配规则要求（`principles-disciple` release 必须同时 release 安装器），不是额外功能。按仓库 changeset 约定均属内部行为修正，故为 patch。若评审认为 `host-runtime` 的 metadata 增量应被视为对外契约扩展，可上调为 minor——本次按 patch 记录，理由如上。
- Updated dependencies [c75aaf3]
  - @principles/core@7.3.3

## 3.4.0

### Minor Changes

- ce31128: PRI-1171 P1（工单①+②，行为零变化提取）：host-runtime 新增 `conversation-ingestion` seam——统一宿主轨迹摄取的唯一中立入口（`TranscriptSourceAdapter` 契约 + `runConversationIngestion` 五段管线 + 同意台账 v3 + 同意分层文本策略）；Codex 摄取管线平移接入（解码器/版本守卫/路径授权留 codex-adapter，旧导出名兼容 re-export 一个版本周期）。同意台账权威迁至 `<workspace>/.state/conversation-ingestion-consent.json`（按宿主分键），旧 `.pd/codex-ingestion-consent.json` 首读单向迁移并改名 `.superseded`（保留审计）；新增 `owner_directive` 决定通道（须带 evidenceRef）。行为锁定：codex-adapter 全量 379/379 通过（真实 fixtures 走迁移后生产路径）；seam 新增 37 测试（flag-off 零读/consent 门/守卫拒绝不落库/preIngest 失败保水位/malformed 提交后降级/incomplete-tail/TOCTOU/水位回缩/consent 迁移矩阵）。

### Patch Changes

- ecd68fa: Adaptive activation now skips selection deterministically before the candidate read: missing host-bound turn identity, a blank prompt, an exhausted hook budget, and pure social acknowledgements return the Native body with zero model requests. Substantive prompts and task continuations keep the existing single-send fast path; the default-off switch and Native fallback are unchanged.
- ce31128: PRI-1171 P1 工单③：governance observation store 升 schema v4（additive）——`host_kind` 契约放宽为 `codex | workbuddy | openclaw`（应用层联合类型，DDL 不变），checkpoint upsert 改为 MAX 单调（`byte_offset`/`last_ordinal` 取最大值），防止 Stop 钩子与 worker catch-up 并发时后提交者把水位拉回导致重复解码与健康页抖动。v3 旧库下次打开自动升版本号，存量行零改写；新增测试覆盖版本迁移幂等、workbuddy 行写入读取、MAX 单调（低水位后到不回退）。
- Updated dependencies [8de5b0a]
  - @principles/core@7.3.2

## 3.3.1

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
- Updated dependencies [389477a]
  - @principles/core@7.3.1

## 3.3.0

### Minor Changes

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
- f1cf77b: `@principles/host-runtime` now owns `collectRuleCodeEventEntries` (5B).
  
  `pd-cli` and `pd-console` each carried a byte-identical copy of the rulecode
  event-log collector. Both copies are removed and both hosts now read event log
  candidates through this single implementation.
  
  Minor: the package exports a new public name. Behavior is unchanged — the code
  was moved verbatim, including directory priority, bad-line handling and
  deduplication.

### Patch Changes

- 09a1205: B1：非法的 RuleHostResult 统一 fail-closed 归一化。新增可选 `degraded` 标记与 `normalizeRuleHostResult()`：无法读取的规则输出不再被静默丢弃（此前 production gate 记 warning 后 continue，可能被其它规则的 allow 覆盖），而是归一化为带 `degraded.reasonCode='invalid_result'` 的 `requireApproval`，继续保持脱敏可见（warning / unhealthy 证据）。`matched=false` 仍表示“无意见”，由归一化函数单点应用既有 PRI-439 语义。合法结果原样透传，默认行为与阈值不变。注意：本次只到共享门 / legacy 评估器的裁决契约层；宿主是否会因此拦截调用仍取决于宿主能力（OpenClaw 目前只记录 `requireApproval` 事件，Codex 只读取 `metadata.ruleDecision`），本变更不新增宿主拦截。
- Updated dependencies [0afc6b3]
- Updated dependencies [9ae1936]
- Updated dependencies [f1cf77b]
- Updated dependencies [09a1205]
  - @principles/core@7.3.0

## 3.2.2

### Patch Changes

- Updated dependencies [3f6ab0d]
- Updated dependencies [1042164]
  - @principles/core@7.2.0
  - @principles/install-layout@0.7.0

## 3.2.1

### Patch Changes

- Updated dependencies [93288c7]
  - @principles/install-layout@0.6.0

## 3.2.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [ddbd1cf]
  - @principles/core@7.0.0

## 3.1.3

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

## 3.1.2

### Patch Changes

- 698de3f: feat(principles-core): PRI-1161 hoist the per-block directive boilerplate into the shared header
  
  The shared directive renderer (`renderPrinciplesToDirectives`) no longer repeats "Apply this as an active behavior constraint. Do not treat this as background context." inside every directive block; the instruction is stated once in the shared header ("These directives are mandatory active behavior constraints for this session, not background context, unless they conflict with safety, security, or higher-priority system policy."). Per-principle body, directive id, authority attribute, escaping and the `<directive>` slice boundaries are unchanged; budget arithmetic stays exact because `measureSharedDirectiveBlockChars` / `sharedDirectiveBaseChars` derive from the same builders (header +53, each block −86). Selection/refill changes under tight budgets are explained by the unchanged packing rule. Goldens and tuned fixtures updated to the new renderer bytes.
- Updated dependencies [698de3f]
  - @principles/core@6.0.1

## 3.1.1

### Patch Changes

- 517e338: feat(openclaw-plugin,host-runtime): revision-resilient adaptive delivery mapping via current principle identity (PRI-1140)
  
  The `adaptiveActivation` mapping may now name a `principleId` instead of a pinned `(artifactId, activationId)`. On a delivery-signal round the provider resolves it to the at-most-one currently authorized prompt activation (`resolveCurrentAuthorizedActivationByPrincipleId`, read-only), so an Owner prompt revision no longer silently kills the intervention until the plugin config is edited by hand. The principle path packs additively (`additiveOnly`): it never squeezes out content the native assembly already holds — such a placement keeps the native assembly and records `would_displace_native_assembly`. The pinned mapping and the controlled-admission path are unchanged; a config without `principleId` behaves byte-identically.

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

- Updated dependencies [8da2cdc]
- Updated dependencies [30ccf33]
  - @principles/core@6.0.0

## 3.0.4

### Patch Changes

- Updated dependencies [20719c6]
- Updated dependencies [bbdcb50]
  - @principles/core@5.2.0
  - @principles/install-layout@0.5.0

## 3.0.3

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
- Updated dependencies [f7cdc5a]
  - @principles/core@5.1.1

## 3.0.2

### Patch Changes

- ee9e62b: Consent-store single-format convergence + global control-state write mutex (PRI-1138, PRI-1104/5, PRI-1151).
  
  Single writable format (PRI-1138): `writeProductTelemetryControlState` refuses any non-current schemaVersion, so no code path can persist or regenerate a legacy v1 file; parsing converges into one `parseConsentState` entry with a single current-format whitelist; legacy v1 files remain readable through the strictly one-way, read-only migrator (`migrateLegacyConsentFile`), preserving consent/consentVersion/telemetrySecret verbatim.
  
  Global write mutex (PRI-1151): every control-state writer now serializes on ONE cross-process lock (`product-telemetry.json.state-lock`) via the new `withControlStateLock` transaction entry — the legacy v1→v2 migration write-back, `pd telemetry enable/disable/reset` (now async locked transactions awaited through the CLI), and workspace export bookkeeping merges. `readProductTelemetryControlState` is now a pure read (v1 parsed in memory, never written); persistence happens exclusively inside locked transactions, so no writer can build its write from a stale read — once disable succeeds, no concurrent migration/enable/reset/merge can restore the previous granted consent or secret. The lock uses an ownership-checked protocol (owner token in the lock body, atomic rename-claim for stale takeover and for release): a crashed holder is recovered after the stale threshold, a live holder's lock is never deleted by another process, a late release cannot delete a successor's lock, acquisition waits are bounded and fail loud (never degrading into lock-free writes). The per-workspace export lock adopts the same takeover/release protocol. Verified by real multi-process tests (deterministic stdio barriers): migration vs disable/reset/enable/workspace-merge races, 6-way cross-process mutual exclusion with zero lost updates, bounded-timeout loud failure, and stale-lock recovery. No wire values, snapshot payloads, or export behavior changed.

## 3.0.1

### Patch Changes

- 34b35d9: Fix Stage-2 correction review silently consuming attempts under production default budgets: the per-classification timeout derived from the aggregate-budget remainder was fractional (`performance.now()` float arithmetic), and the pi-ai adapter hands it straight to `AbortSignal.timeout`, which rejects non-integer delays with `ERR_OUT_OF_RANGE` before any network I/O. Every classification then failed instantly, each failure consumed a durable attempt via `pending_llm_error`, and after five cycles the pending candidate was abandoned (`llm_error`) without a single real model call. The remainder is now clamped to whole milliseconds at the producer (PRI-1147 real-LLM BDD, ERR-191), with a regression test asserting the classifier receives an integer timeout under the default budgets.

## 3.0.0

### Major Changes

- 6278ec3: core: `abstraction_layer_v1` is retired to a `gone` tombstone (PRI-1137). The flag ID stays in the contract, but a stale `enabled: true` in user config can no longer re-enable the legacy prompt route — it yields the existing "cannot be re-enabled" warning instead. No config migration is shipped and user `.pd/config.yaml` is never rewritten.
  
  host-runtime: **major** — the published barrel (`export *`) removes public API: `shouldUseSharedHostRuntime`-era helpers are gone from the plugin surface and the rotation signal changed shape (`productionRotates: boolean` → `productionRotation: 'rotates' | 'does_not_rotate' | 'unknown'`, `productionRouteRotates()` → `productionRouteRotationState()` / `hostRotationCapability()`), because a boolean could not express "no single host is bound" without lying that every host is FIFO. OpenClaw gains a single shared prompt route with an optional `roundKeyProvider` (PRI-1137); only OpenClaw injects a real session-turn ordinal and Codex/WorkBuddy remain FIFO without round authority. A round key is issued ONLY for a persisted user turn of this invocation (heartbeat/empty-message/resolution-failure/write-failure all degrade to `legacy_fifo_prefix_v1` observably); run retries replay their own persisted ordinal. The shared packer decides by exact additive arithmetic over per-block measurements (one render per pack instead of O(N²)) — output byte-identical. `checkPromptArtifactDeliverability` accepts an `authority` override (approve-time prechecks bill the `owner` annotation they stamp) and refuses `unconfirmed` when the authority join read breaks.
  
  pd-cli: `prompt-capacity-measurement.mjs` measures the same single production route; the per-budget oversized statistic now covers the whole corpus (FIFO's early stop hid later oversized candidates).
  
  principles-disciple: **major** — the plugin's public module surface removes the deleted route-gate exports (`shouldUseSharedHostRuntime`, `runtimeGateCache`, `runtimeGateFor`). The three prompt hooks no longer branch between plugin-local and shared rendering; every standard host goes through the shared runtime. Signal collection, adaptive activation, controlled admission, manual owner pain, prompt enrichment, receipts and delivery evidence are retained. Frozen wire literals (`legacy_fifo_prefix_v1`, `fair_rotation_v1`, `runtime_v2_prompt_activations_injected`, …) are unchanged. The after_tool_call adapter now forwards `toolArgs` (the SDK's after-event field) to the shared evidence kernel and surfaces its degradation (`trajectory_db_not_found` etc.) in logs and hook-execution records instead of recording a blind success.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

### Patch Changes

- Updated dependencies [6278ec3]
  - @principles/core@5.1.0

## 2.2.3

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

## 2.2.2

### Patch Changes

- a902255: core: add `TRAJECTORY_REQUIRED_COLUMNS` and `convergeTrajectorySchemaVersion` — one declaration of the columns trajectory.db must carry and one writer of its `schema_version` row (PRI-1135). Both are module-level exports of `runtime-v2/trajectory-schema`; the runtime-v2 barrel surface is unchanged.
  
  host-runtime: drop the duplicate hand-maintained column list and import the core constant instead. Because host-runtime now names an export that this core release introduces, both packages must ship in the same version pass — a host-runtime-only release would resolve `@principles/core@4.1.x` and fail at module link time.
  
  principles-disciple: the bundled OpenClaw plugin's trajectory lifecycle now delegates the `schema_version` row to core instead of writing it inline; no user-visible behavior change.
  
  create-principles-disciple: the installer bundles the plugin, so it follows the principles-disciple patch above (same version pass).
- Updated dependencies [a902255]
  - @principles/core@4.2.0

## 2.2.1

### Patch Changes

- fda71df: PRI-1114 修复：单会话分类查询（纠正/任务结果/弱候选）被每会话行上限截断时，截断状态现在传播到全局覆盖判定。
  以前目标 run 的记录恰好落在截断之后时，会返回空列表且 `coverage.complete=true`；现在降级为 `complete=false` 并给出 `session_rows_truncated`，计数按“下界”处理。
  读取预算未放宽，仍未新增表或写入路径。

## 2.2.0

### Minor Changes

- 0f6a867: PRI-1114: 新增只读运行时行为证据关联读模型 `linkAdaptiveBehaviorEvidence`，以及 `pd activation link` 命令。
  按 run 级归属连接注入机会、工具调用、纠正与任务输出，只复用既有 journal / EventLog / trajectory 读取路径，
  不建表、不写库、不调用模型；缺证一律降级为 `unknown`，不推断送达先后或任务成功。

## 2.1.0

### Minor Changes

- 6696ca6: PRI-1109: add a read-only adaptive-delivery journal reconciler and the thin `pd activation journal` command. The command pairs recorded open/terminal states conservatively, reports coverage and truncation explicitly, and never writes logs or runs a model. `@principles/core` only gains a public export of the existing `canonicalStringify` (no behavior change).

### Patch Changes

- Updated dependencies [6696ca6]
  - @principles/core@4.1.0

## 2.0.2

### Patch Changes

- 485894e: Connect bounded Adaptive Activation to OpenClaw prompt builds with explicit
  core exports, final authorization checks, invocation journals and safe Native
  fallbacks. Keep independent AA lab tools outside the historical EXM v4 module
  scan; preserve the original frozen assets and Owner review provenance.
- Updated dependencies [485894e]
  - @principles/core@4.0.2

## 2.0.1

### Patch Changes

- 2a7aec5: PRI-1093 / SPEC P-5: WorkBuddy keyword detection no longer applies a sentence-initial `startsWith` pre-filter before the shared keyword-stage guards. Mid-sentence corrections now reach the same quote / third-person / negation guards Codex uses, so they are no longer silently discarded at the detection layer and land in the same `ambiguity` disposition. This does not add Pain: WorkBuddy still has no persisted behavior-trace evidence, so admitted candidates stop at the evidence gate (`abandoned` / `evidence_invalid`). Cost impact: at most one extra Stage-1 evaluation per prompt; Stage-2 pending candidates stay zero-LLM in the hook.
  
  `@principles/core` also gains one deterministic guard in the shared keyword stage: a clause that opens with a hypothetical/conditional marker (`如果` / `假如` / `要是` / `假设` / `万一`) downgrades a high-precision correction hit from STRONG to `ambiguity`, because such a clause states a hypothesis rather than an Owner assertion. The guard is clause-scoped, so a real correction in a later clause still reaches STRONG.
  
  `@principles/workbuddy-adapter` is a comment-only correction: the hook note now describes the post-P-5 shared-guard behavior instead of a `startsWith` pre-filter that no longer exists. No runtime behavior changed.
- Updated dependencies [2a7aec5]
- Updated dependencies [efae469]
- Updated dependencies [c1e7e1f]
- Updated dependencies [1c1b91f]
  - @principles/core@4.0.1

## 2.0.0

### Major Changes

- 46cbdab: Remove the Global Friction Index (GFI) mechanism end to end (SPEC `GFI_COMPLETE_REMOVAL_SPEC`).
  
  - BREAKING: friction scoring, mental mode / fatigue state, `GFI_SLICE_RESET` and the `tool_calls.gfi_before` / `gfi_after` columns are gone. `trajectory.db` is migrated when PD opens it: the two legacy columns are dropped and pending empathy confirmations are closed as `abandoned` / `gfi_removal`. A database whose legacy columns cannot be dropped now fails loudly (`trajectory_migration_failed:<reason>`) instead of being silently treated as canonical.
  - BREAKING: Rule Host input no longer carries `session.currentGfi`; `evolution.epTier` and `derived.bashRisk` enrichment are unchanged.
  - Owner-visible GFI surfaces are removed: `/pd-status reset`, `pd runtime health gfi`, the Console GFI health check and GFI status rows. Existing workspaces keep working after the automatic schema migration.

### Patch Changes

- Updated dependencies [46cbdab]
  - @principles/core@4.0.0

## 1.0.0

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

### Patch Changes

- Updated dependencies [dc1addd]
  - @principles/core@3.0.0

## 0.15.1

### Patch Changes

- f02aa73: PRI-1066 recalibrates the model-aware prompt injection budget (`model_aware_v1` → `model_aware_v2`): the baseline doubles from 2000 to 4000 chars at the 128K reference window (hard ceiling 16000 → 32000, fallback 2000 → 4000, total ceiling derived per model), so an Owner-approved principle set stops filling the injection slot after a handful of principles. It also adds the `pi_catalog_model_id` tier (a provider-less model id that the installed catalog answers unanimously derives a real window instead of silently using the fixed fallback), records policy-version-skewed events as `foreignPolicyEventsSkipped` instead of dropping them silently, and removes the standing Focus-page "budget full" nag: `truncated` is the normal rotation state, so the notice now appears only when a host cannot fit even one principle and carries an actionable next step.
- Updated dependencies [f02aa73]
  - @principles/core@2.1.1

## 0.15.0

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

## 0.14.6

### Patch Changes

- 6595b42: PRI-988: `INTERNALIZATION_CONSUMER_SKIP` events now carry the queue's `noReadyTasks`, `invalidMetadataCount` and bounded `sampleInvalidTaskIds` diagnostics, so heartbeat telemetry distinguishes an empty queue from hydration failures.

## 0.14.5

### Patch Changes

- Updated dependencies [5fa6fc9]
  - @principles/core@2.0.0

## 0.14.4

### Patch Changes

- 3e24e7b: Add an authenticated, bounded feedback revision for approved shadow RuleCode while preserving its artifacts, approvals and existing correction budgets. Provide system-owned recovery control semantics shared by production and replay, with a versioned input contract that rejects new artifacts on older Codex and WorkBuddy gates, so revised rules can preserve official recovery access without inventing command-prefix exemptions. Evaluation now also requires design-approval rules to keep the registered CLI recovery controls reachable.
  
  RuleCode activation identity is now versioned by the immutable artifact (`act_code_<ruleId>_<sha256(artifactId)>`, matching the prompt channel), so a revised artifact can no longer collide with the version it replaces; approving it retires the superseded shadow in the same transaction, with its own control state and an immutable supersede decision.
- Updated dependencies [3e24e7b]
  - @principles/core@1.298.1

## 0.14.3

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

## 0.14.2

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

## 0.14.1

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
- Updated dependencies [07242b7]
- Updated dependencies [53a285f]
  - @principles/core@1.297.4

## 0.14.0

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
  - @principles/core@1.297.3

## 0.13.5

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

## 0.13.4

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

## 0.13.3

### Patch Changes

- 004acb4: Unify the RuleCode textual-basis anchoring check (continuous verbatim span) across the scribe success boundary and the artificer intent preflight, feed scribe validator rejections back into the next model attempt with cross-epoch freshness, and add one bounded authenticated source-correction recovery per rule candidate that CAS-reopens the original needs_human_review artificer on the new scribe epoch. Leases now count attempts per revision epoch while run ordinals stay globally sequential, so reopened epochs actually receive their original maxAttempts. The bundled Console (ships inside create-principles-disciple) gains an authenticated source-correct-once entry whose receipt binds the Owner actor, binding revision, artifact digest and stop reason. Owner review R6: bash-command risk classification is unified across the host gate, the OpenClaw enrichment and golden-trace replay (git mutations and arbitrary code execution count as mutating); approval-gate rules must keep read-only investigation allowed under not_approved, verified by a system-generated counterfactual; the scribe success boundary rejects undeclared approval dependencies.
- Updated dependencies [004acb4]
- Updated dependencies [c7d3f29]
  - @principles/core@1.297.1

## 0.13.2

### Patch Changes

- e1d6ffc: PRI-1023: retire the `openclaw-cli` sub-agent runtime backend (ADR-0029). pi-ai is now the only backend PD executes internal agents on; OpenClaw stays supported as a *host*, never as a delegated CLI agent session. Legacy `type: openclaw` profiles still parse, redact and list, but they are read-only: readiness always answers `needs_setup` with a pi-ai next action, `createAdapterConfigFromProfile` fails loud instead of producing an adapter, the console no longer offers, creates or updates the retired type (existing profiles stay listed and labelled retired, editable only by deleting and recreating them as pi-ai), and the `--openclaw-local` / `--openclaw-gateway` / `--agent` CLI flags are gone in favour of `reason: 'retired_runtime_kind'` refusals. Rollback is source-level: revert this PR.
- Updated dependencies [e1d6ffc]
  - @principles/core@1.297.0

## 0.13.1

### Patch Changes

- 52d2c6a: Connect Owner-decided principle reuse to shared identity resolution, and add authenticated rule-candidate binding with one bounded revision. Preserve prior PI artifacts across revision epochs and reject stale or revoked binding receipts before generation and publication. The bundled Console exposes binding separately from rule approval and activation.
- Updated dependencies [52d2c6a]
  - @principles/core@1.296.2

## 0.13.0

### Minor Changes

- 0f2d1fb: PRI-1020: Owner-declared context windows (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001). A new optional `promptBudget` section in `.pd/config.yaml` lets the Owner declare a model's real context window (`declaredContextWindowTokens` + optional per-host `hosts` overrides). It is tier 0 of the injection budget chain — outranking host-reported windows and the model catalog — and scales the budget with the same formula as #2093 (262144 tokens → 4096 chars, cap 16000). This unblocks Codex/WorkBuddy hosts whose adapters carry no window facts and whose custom model ids can never match the installed catalog (previously locked at the 2000-char fallback forever). Console surfaces forecast under the declared basis when no fresh runtime observation exists; a fresh observation still wins. Delete the section to roll back to the previous behavior. Config validation fails loud on malformed values (policy plausibility bounds, closed host set, unknown keys).

### Patch Changes

- Updated dependencies [0f2d1fb]
  - @principles/core@1.296.0

## 0.12.2

### Patch Changes

- 4256244: PRI-1019：为 Codex RuleCode 接通经 Owner 认证的设计事实声明、生成能力检查和逐次运行时事实；缺失或失效事实会暂停依赖规则并显示原因。Console 提供范围登记与撤回入口；保留真实原则审批与逐工件激活流程。
- Updated dependencies [4256244]
  - @principles/core@1.295.3

## 0.12.1

### Patch Changes

- 222d9e0: Connect WorkBuddy live keyword Pain detection to the shared learned correction vocabulary (AUDIT-P3-01, 2026-10-21 remediation; SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001 v0.2): assessWorkbuddyLiveKeyword accepts an optional UnifiedKeywordStore and admitTrustedWorkbuddyLiveCorrection plus the adapter pre-filter now resolve the same shared live store (seed + learned, mtime-cached, seed-only degradation) instead of the four-term P0 projection, so earned-high terms accumulated on other hosts take effect in WorkBuddy. Only high-precision correction terms can trigger automatic Pain (existing gates unchanged: startsWith prefilter, native UserPromptSubmit validation, explicit Owner-statement prefix reservation, both default-OFF flags, no LLM, no transcript reads). Adds direct host-runtime unit tests for the admission boundary (previously adapter-indirect only, AUDIT-P3-04).
- Updated dependencies [765d5c4]
  - @principles/core@1.295.2

## 0.12.0

### Minor Changes

- 48df168: PRI-1017: Console budget forecasts now run under the workspace's most recent runtime budget OBSERVATION, closing the SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.1 data-chain gap where the runtime injected under a model-aware budget (e.g. 256K window → 4000 chars) while the console still forecast under its own parameterless fixed 2000-char fallback (`1953/2000`).
  
  - Host-runtime adds a read-only observation model over the EXISTING injection events (`runtime_v2_prompt_activations_injected` JSONL): latest budget fact per host, untrusted-input discipline (closed-set validation, loud skip counts), workspace + host binding, 24h freshness bound, policy-version binding, and pre-policy events skipped rather than reinterpreted. No new database, no second budget state source, no event schema change.
  - The reader is bounded: at most the 7 most recent daily files in each candidate log directory (`.pd/logs` and `.state/logs` — a per-directory cap so a later directory can never be starved of the newest observation), and only the last 4 MiB of each file, so a large log can never stall the console; a cut line is dropped rather than half-parsed, and `truncatedFiles` reports the skip loudly. An observation that only exists in a skipped prefix is reported as absent (honest fallback), never reconstructed.
  - Console surfaces (approvals/grouped badge, activations status rows, post-approval warning) pass the observation-rebuilt `PromptBudgetResolution` into the same production projection; payloads carry `budgetObservedAt` so the UI labels the budget as the most recent runtime observation — never as a live confirmation. Per-host forecasts under an unconfirmed route each carry their own budget basis.
  - Honest degradation: no observation / stale observation (`runtime_budget_observation_stale` reason code) / host mismatch / untrusted event fields all fall back to the fixed budget with traceable reason codes; governance flows are untouched.
  - Also completes a PR #2093 review leftover: the focus-page budget fallback localization keys (10 reason codes + notes) now exist in both en and zh-CN, and the grouped API accepts `?host=workbuddy` like the focus page's host picker.

## 0.11.0

### Minor Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.

### Patch Changes

- Updated dependencies [d3796e4]
  - @principles/core@1.295.0

## 0.10.4

### Patch Changes

- bf5aed3: Introduce an opt-in WorkBuddy native current-user keyword Pain path using the shared high-precision detector, canonical Pain admission and Diagnostician task continuation. Expose effective keyword detection status; leave the feature off by default and preserve Codex ingestion consent boundaries.
- Updated dependencies [bf5aed3]
  - @principles/core@1.294.1

## 0.10.3

### Patch Changes

- 1a127e2: 修复 RuleCode 新生成契约与路径事实，统一原则范围内的语义验收，并为经过逐规则复验的 Codex V2 规则接通运行上下文。
- Updated dependencies [1a127e2]
  - @principles/core@1.293.5

## 0.10.2

### Patch Changes

- b02ebb5: Connect WorkBuddy current-user explicit Owner pain submissions to existing governance admission and diagnostic task creation. Preserve native session/turn identity, unverified Owner evidence, bounded input rejection and model-visible receipts; retain Codex prefix behavior through the shared parser.
- Updated dependencies [b02ebb5]
  - @principles/core@1.293.4

## 0.10.1

### Patch Changes

- c5f03c8: SPEC-RULECODE-QUALITY-001 A（PRI-995）：RuleCode 可信生成与运行时保护。① 共享门禁对 requiresContextVersion:2 规则强制暂停——provider 缺席/返回 undefined/坏对象/抛异常/schema 合法 unavailable/整体超时时，跳过该 V2 规则（带故障种类警告，evaluatedLiveRules=0），不再把 truthy 不可用上下文当可执行；健康 V1 规则照常执行，shadow 不影响 live。② 新增 artificer 意图依据前置门（消费循环内、构造 runner 之前、零生成调用）：scribe 工件必须带 intentContract 与机器可读 executionConditions，声明的外部可信事实须经宿主 trustedFacts 口可解析；缺失/损坏/冲突映射到 needs_human_review 可审阅停点（intent_unverified/intent_conflict/trusted_fact_provider_absent 等稳定 reasonCode），runner 内置防御镜像杜绝直调绕过；通过时写入带版本与材料摘要的派生核查记录（证据而非通行证，每次重derive）。③ 源 I/O 瞬时故障与 Owner 缺样例分离：重启持久的 1-then-2 周期退避、连续 3 次进 source_fault_persistent 终态（非 Owner 标签）。④ 生成提示删除"最近似代理/params 前置条件当证据"指导（原自填批准产物根源），新增 INTENT EXECUTION CONDITIONS 块；scribe 契约 v8 增加 executionConditions 输出。⑤ 样例包校验新增同输入相反标签冲突检测；deadline 早退补 evaluatedLiveRules=0 观测。
- Updated dependencies [c5f03c8]
  - @principles/core@1.293.2

## 0.10.0

### Minor Changes

- 06152af: Connect Codex Owner-labelled behavior evidence to the shared internalization preflight. Reuse one validated assembler across OpenClaw, Codex and evidence attach/resume; read trajectory data without creating or migrating it and preserve host-specific semantics. Missing labels reach Owner review without model calls or attempts; missing/corrupt sources remain observable source faults.

### Patch Changes

- Updated dependencies [fec1306]
- Updated dependencies [574954a]
  - @principles/install-layout@0.4.0
  - @principles/core@1.293.0

## 0.9.2

### Patch Changes

- eaf52c4: PRI-982 (SPEC-PD-IAER-001 FR-02/FR-04/§4.2): consumer-side evidence preflight + authoritative channel routing for Artificer. The shared consumer cycle resolves the target channel from `pi_metadata.channel` (seed-time bridge authority): only `code_tool_hook` tasks enter ArtificerL2, prompt-channel tasks keep their legal non-L2 pipeline, unresolvable channels refuse to guess. `code_tool_hook` tasks pass a new `preflightArtificerOwnerEvidence` gate BEFORE any runner construction: no Owner selection or an invalid one atomically transitions the task to `needs_human_review` (CAS via `updateTaskIfDiagnosticJsonUnchanged`, humanReviewContext with the stable FR-04 reasonCode + nextAction) with zero LLM calls, zero run records and no attemptCount consumption; a missing host `behaviorEvidence` port degrades observably and leaves the task pending (SPEC §6.2). New optional PITaskMetadata field `ownerEvidenceSelection` (single shape authority shared with the readiness gate; bad values fail the whole metadata closed). The OpenClaw auto-consumer wires the production `BehaviorExamplePackAssembler` through the port (same assembly contract as run-rulehost). ArtificerRunner/prompt builder become channel-aware so the evidence contract no longer kills prompt-channel tasks, while injected packs keep full v2 echo protection on every channel. New telemetry events `artificer_evidence_readiness_checked` / `artificer_blocked_on_owner_evidence` (the latter persisted via the workspace critical-events allowlist).
- eaf52c4: PRI-984 (SPEC-PD-IAER-001 FR-08): unified run-correlation payload for the Artificer evidence telemetry. `artificer_evidence_readiness_checked`, `artificer_blocked_on_owner_evidence`, `artificer_owner_evidence_attached` and `artificer_owner_evidence_resumed` now carry a single shared correlation block (`artificer-run-correlation.ts`, one definition, no per-site drift): taskId, attemptNumber (the task's attemptCount at event-write time; post-resume that is the new budget start certified by the authority reset), workspace, agentKind ('artificer'), executionMode ('preflight' | 'recovery'), a reasonCode on every event (the FR-04 code where one exists, otherwise the operation status — previously the ready/attached verdicts carried no reason field), and evidenceDigestPrefix (first 12 chars of the behavior-pack contentDigest — auditable without pack content; previously only the blocked/attach/resume paths referenced evidence). persistentRunId / adapterRunId stay semantically absent by design: every event fires before the lease-minted run row exists (consumer preflight runs on a dry-run wake — zero run rows) or outside any runtime invocation, and no placeholder ids are fabricated; the correlation joins the next lease's deterministic `run_<taskId>_<attempt>` row through (taskId, attemptNumber), proven on real SQLite by the recovery T10 integration test. The consumer cycle passes its workspaceDir into the preflight so production payloads always identify the workspace. rc-8: bounded scalars only — no raw tool output, no private trajectories.
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
  - @principles/core@1.292.2

## 0.9.1

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.
- Updated dependencies [ccc04eb]
  - @principles/core@1.292.1
  - @principles/install-layout@0.3.1

## 0.9.0

### Minor Changes

- 5e794be: WorkBuddy third host: production runtime hostKind branch, prompt-injection roster, worker status authority, intervention ingress source.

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
- Updated dependencies [6e60d84]
- Updated dependencies [0f94f8c]
- Updated dependencies [4ba83b7]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
  - @principles/core@1.292.0
  - @principles/install-layout@0.3.0

## 0.8.3

### Patch Changes

- 69fa3f3: chore(deps): bump js-yaml 5.4.1 -> 5.4.3（#2011）。js-yaml 是 core / host-runtime / plugin / pd-cli / console 的运行时 dependency，console 随 installer 分发，故这 4 个可发布包与 installer 各声明 patch。
- Updated dependencies [69fa3f3]
  - @principles/core@1.291.6

## 0.8.2

### Patch Changes

- 4b84634: Advance the Marketplace runtime pin to the already-published npm versions that carry the Phase 1 intervention-evidence face: codex-adapter 0.5.1 (codex-evidence-recorder), host-runtime 0.8.1 (intervention-evidence-ingress), core 1.291.2 (published by the 2026-10-11T03:51Z release train, carries the #1982 evaluator template-pairing fix). Verified by `npm run check:runtime-pin` (packaged capability probe S1–S5 PASS against npm-installed bytes) plus tarball content inspection of all three evidence modules (re-run against 1.291.2 after the train published it). The previous pin (0.4.7 / 0.7.11 / 1.287.6) predates the Phase 1 evidence recorder, so officially installed Codex hosts had no intervention-evidence surface (acceptance 2026-10-10 §7.2 G-Codex-1).
- Updated dependencies [4b84634]
- Updated dependencies [4b84634]
  - @principles/core@1.291.3

## 0.8.1

### Patch Changes

- ec96a95: PRI-915: wire `ledgerIdentity.isAvailable` in the internalization consumer
  cycle's evaluator construction so an unreadable principle ledger surfaces as
  `identity_source_unavailable` instead of `invalid_identity` drift.
- Updated dependencies [ec96a95]
  - @principles/core@1.291.0

## 0.8.0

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

### Patch Changes

- Updated dependencies [d5732f8]
- Updated dependencies [0b981bb]
  - @principles/core@1.290.0

## 0.7.14

### Patch Changes

- 0139c88: PRI-939 Option A — reuse gate degradation visibility. The semantic reuse evaluation's unavailable state is now Owner-visible: reuse_gate_triggered and reuse_evaluation_unavailable persist to the workspace critical-events.jsonl sink (recommended deliberately excluded — no second decision log), the four short-lived CLI commands (pain record / pain retry / diagnose / candidate review) emit through a workspace-scoped telemetry emitter instead of the unsubscribed singleton, the intake gate carries the hook outcome on the CREATE result so CLI outputs show why duplicate protection did not run, and `pd health` summarizes the last unavailable event. Gate behavior unchanged (Rule 4, park semantics, reuseDecision/reuseEvidence untouched).
- Updated dependencies [0139c88]
  - @principles/core@1.289.1

## 0.7.13

### Patch Changes

- cee2304: Use the Codex user governance workspace across projects while resolving tool paths from the active project. Register Marketplace setup with the existing canonical installation so Companion can discover its Codex worker.
- Updated dependencies [df9e555]
  - @principles/core@1.289.0

## 0.7.12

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

## 0.7.11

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

## 0.7.10

### Patch Changes

- da4c731: Identity **writer** boundary (PRI-911A, third gate after the Type Boundary #1851 and the Activation Identity Boundary #1856): `pi_artifacts.source_principle_id` can now only ever hold a **canonical ledger UUID or NULL** — never title/`T-NN`/other display text. Audit trail: `docs/audit/identity-writer-hardening.md`.
  
  **W1 — DreamerRunner no longer carries an LLM-asserted identity.** The runner wrote `output.sourcePrincipleId` straight onto the artifact column; after `stripFabricatedCorePrincipleIds` the only value that can reach it is a Historical Core Principle registry id (`T-NN`), which is not a ledger principle. The column is now left empty and the assertion is reported via `dreamer_identity_assertion_not_carried`. The value still rides in `contentJson`, so the Activations console's Bug-O L1 'unlinked' display is unchanged — stamping the real identity remains ScribeRunner's ledger-verified job (PR #1856 I2).
  
  **W2 — EvaluatorRunner's rule stamp replaced its lenient chain.** Rule assembly previously resolved the identity through column → `contentJson.principleId` → `contentJson.sourcePrincipleId` → `principleDraft.title`, which is exactly how philosopher titles became durable identities in the column. Assembly now reads the bearer's `source_principle_id` column only, gates it through `canonicalLedgerPrincipleId` — the value-level gate split out of PR #1856's `resolveActivationPrincipleId`, so there is still exactly one UUID parser in the repo — and, when the host injects the new optional `EvaluatorRunnerDeps.ledgerIdentity.hasPrinciple`, verifies ledger membership. Outcomes: `evaluator_identity_stamp_success`, or the rule written with a NULL identity plus `evaluator_identity_stamp_failed` carrying `missing_identity` / `non_canonical_identity` / `invalid_identity` (`ambiguous_identity` stays with the bearer/lineage resolvers that can actually see multiplicity).
  
  **Rule assembly is deliberately NOT aborted on an unverified identity** — PR #1856 established that identity gaps are enforced at the publication boundary (rule preserved, no approval subject, no activation), so a wrong identity no longer silently becomes a lost candidate; `evaluator_rule_assembly_failed` keeps its structural meaning. All three production `EvaluatorRunner` construction sites (host-runtime consumer cycle, pd-cli `createEvaluatorRunnerDeps` shared by RuleHost and `runtime internalization run-once`) are wired with the ledger check; unwired callers keep the shape-only gate. The wiring is no longer
  grep-maintained: `identity-writer-production-wiring.test.ts` fails if a production construction site
  drops the injection (or bypasses the sanctioned `createEvaluatorRunnerDeps` factory), or if an identity
  event name drifts away from `TelemetryEventType`. Rollback = revert; no schema change, no data migration, no new flag.
- Updated dependencies [da4c731]
  - @principles/core@1.287.5

## 0.7.9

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
- Updated dependencies [42f0f4a]
  - @principles/core@1.287.4

## 0.7.8

### Patch Changes

- c7453ea: PR #1844 follow-up: the Governance Focus prompt-injection forecast and the PRI-890 approve-time budget check now read `buildLivePromptInjectionProjection` (host-runtime), which follows the SAME injection route the agent uses — with `abstraction_layer_v1` off (the live default) the forecast replays the plugin's PromptActivationReader → trimToBudget chain instead of always rendering with the shared-path directive wrapper. Previously a saturated 2000-char budget was over-forecast (~3/11 principles "injected" vs the real 9/11), so the Focus page badge and approve warnings overstated budget pressure. Principle selection, FIFO ordering, injection behavior and the budget algorithm are unchanged; parity and boundary regression tests pin the projection to the live path.
- 8b7b775: Security audit run-1 remediation (findings verified against eabbde6d, applied on ccc69252):
  
  - **RuleCode enforcement is now content-bound** (audit HIGH `rulecode-approval-content-unbound`): the production gate and the OpenClaw plugin RuleHost re-verify the current `pi_artifacts` row against the `activation_decisions.artifact_digest` recorded at Owner promotion time before compiling it. A workspace-local rewrite of `content_json` (or lineage fields) is now skipped with a structured `artifact_content_tampered` warning instead of silently executing unapproved code. Rows without a recorded decision (legacy activations) keep their prior behavior. Adds `mapPiArtifactRow`/`PiArtifactRow` exports (the single `pi_artifacts` row→snapshot mapping) so enforcement reproduces the promotion-time digest byte-for-byte.
  - **Replay evaluate is hard-bounded** (audit MEDIUM `rulecode.replay.in-process-evaluate-no-hard-timeout`): pre-activation replay runs each evaluate call through a precompiled vm script with a 2000ms hard timeout — a looping LLM-authored candidate now fails its replay case instead of hanging the console server, evaluator worker, or CLI process.
  - **Governance-store unavailability leaves a durable trace** (audit MEDIUM `gate-failopen-allow-on-state-corruption`): when `state.db` is missing or unreadable, the gate/plugin record a best-effort marker under `~/.pd/enforcement-health/` (outside the agent-writable workspace), and the console governance read model distinguishes "state.db deleted after initialization — enforcement degraded (fail-open)" from a never-initialized workspace.
  - **Console refuses unauthenticated non-loopback binds** (audit MEDIUM `pd-console-noauth-nonloopback-bind`): the loopback-only invariant now keys on the effective authentication state (token-less default included), not just the explicit `--no-auth` flag.
  - **Plugin honors an explicit conversation-access opt-out** (audit LOW `openclaw-plugin:conversation-access-autofix-overrides-explicit-owner-opt-out`): the auto-fix repairs only an absent `allowConversationAccess` flag; an explicit `false` (the documented turn-off) is preserved and surfaced as an honored Owner opt-out instead of being silently rewritten on every gateway start.
- Updated dependencies [99e6a8c]
- Updated dependencies [edbbcd9]
- Updated dependencies [8b7b775]
- Updated dependencies [9d98f89]
- Updated dependencies [92074a0]
  - @principles/core@1.287.2
  - @principles/install-layout@0.2.7
