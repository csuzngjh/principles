# create-principles-disciple

## 1.162.4

### Patch Changes

- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.

## 1.162.3

### Patch Changes

- 4bb2f97: Keep the PD console's selected host consistent across pages and navigation history. Switching hosts leaves workspace-specific records safely, and ingestion health distinguishes an unread source from a measured zero.
- d266d1f: Converge the three-host intervention evidence recorders (OpenClaw, Codex, WorkBuddy) onto a shared `host-evidence-recorder` core in `@principles/host-runtime` while preserving each host's probe-verified capability declarations and honesty boundaries.
- 549a53d: Converge shared pain-receipt fallback pure primitives (`normalizeHostEventId`, `normalizeReceiptWorkspaceDir`, `readHostTargetTurnEvidence`) into `@principles/host-runtime` while preserving each host adapter's probe-verified tool-name gate, envelope parser, turn-id contract, prebound short-circuit policy, and diagnostic format.
- 68204e4: Converge shared workspace worker tail steps (`runWorkerStage2CorrectionStep`, `runWorkerIdleTurnAuditStep`, and `runWorkerCorrectionObserverTail`) into `@principles/host-runtime` and delegate from the Codex, WorkBuddy, and OpenClaw workers.
- 99fe057: Keep authored INTENT on each user turn across hosts with a shared UTF-8 delivery budget and current-turn section receipts.
- e40a8ea: Distinguish a scoped OpenClaw injection receipt whose execution association cannot be proved from a missing receipt. The idle audit remains inconclusive without dispatching the model; existing positive proof requirements are unchanged.
- 0a7a022: Make orphan diagnostic recording idempotent when an already-persisted orphan Post is reprocessed: Post redelivery or verified-outcome replay no longer inserts duplicate `orphan_post_tool_call` coverage diagnostics, while a brand-new orphan Post still records exactly one diagnostic and normal Pre-Post linking or late Pre backfill is unchanged. Bundled installer `create-principles-disciple` is declared patch per the release-intent guard (N-3 / C4); repository-side M5 Observatory maintenance scripts (`scripts/dev/`) carry no runtime release surface.
- 4dd229d: Replayed Codex transcript evidence rows no longer pass replay time off as event time: when a transcript record proves its own timestamp, a verified-outcome row inserted by a from-zero ingestion is stamped with that recorded event time (untrustworthy or absent timestamps keep the documented write-time stamp). Catch-up results now flag a from-zero live-root ingestion (`initial` plus the stable `transcript_initial_ingest` warning), so a re-read stays observable on the success path instead of being indistinguishable from live activity. (PRI-1378)
  
  Normalize credible recorded times to fixed UTC millisecond precision, fall back to write time when future/invalid, and expose successful initial catch-up counts in CLI, service status, and the existing bounded Console ingestion-health window without classifying success as a degradation.
- 6461341: Narrow the product `./runtime` export surface (PRI-1379, docs/architecture/PD-complexity-reduction-audit.md T5/C6): 40 lab-only symbols (synthetic baseline, proven-channel baseline, pain-flood simulation contracts) are removed from the `@principles/core/runtime` barrel. 31 of them are re-exposed through the new narrow `@principles/core/runtime/lab` subpath consumed by the pd-cli lab commands and their runner services; 9 symbols with zero production consumers are removed without re-export. `MVP_CHANNELS` stays on `./runtime` because pd-console production code (ApprovalsConsoleModel, approvals routes) consumes it. In-repo consumers are repointed in the same change; see the PRI-1379 records in export-admissions.json. pd-cli (import repoint only, CLI behavior unchanged) and the bundling installer are declared patch per the release-intent guard (N-3 / C4).
- 131865e: Present one focused review excerpt and one route to its complete, version-bound approval material; keep risks and delivery constraints available before adoption.

## 1.162.2

### Patch Changes

- 93a83c6: Keep Codex transcript ingestion moving when a turn holds several user messages or Codex archived an old rollout. A follow-up the user sends while a turn is still running is stored as an additional message of the turn instead of holding the checkpoint forever; a lineage conflict now names the exact record to quarantine; a rollout Codex compressed to `.jsonl.zst` is a closed transcript, no longer a permanent worker degradation.
- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.
- e6200fd: PRI-1376: 更新完成后按宿主提示手动步骤，并在 Codex 钩子失信时给出持久断点。
  
  安装器把每次安装产生的 per-host 更新后指引（postInstall）记入事务日志的 confirmed 转移；ReleaseManager 的 applied 结果与控制台事务读取路径透传同一指引。全量更新完成后，控制台更新页显示「接下来你要做什么」面板：Codex → 打开 Codex Desktop → Settings → Hooks → Principles Disciple，把 5 个开关全部打开（信任）；WorkBuddy → 新开会话或输入 /reload-plugins；OpenClaw → 无需操作。旧日志没有该字段时不渲染面板。
  
  原则使用读模型新增两个 Codex 数据采集断点（信任判定只来自 `pd health --host codex` 这一个 CLI 权威，控制台不自行重推）：`hooks_not_trusted`（钩子内容已变更/未受信任）与 `hooks_not_arriving`（已受信任但窗口内没有任何 Codex 观测数据），i18n 文案直接给出 Codex 桌面的确切点击路径。

## 1.162.1

### Patch Changes

- ebec7a1: Settle worker liveness for its own invocation, even when a cycle throws or the supervisor confirms termination. Do not clear a later cycle.
- 06fb486: Fuse the Console Today page with the editorial reading layout, bundled serif typography, and updated artwork controls.
- 01145e4: Group repeated Codex catch-up warnings from bounded workspace logs and retire alerts only after verified checkpoint advancement.
- 9a1cf8c: Distinguish unavailable approval storage from a genuinely empty inbox in Console and reject incomplete approval snapshots in Companion.
- c18f7ec: Bind Companion approval and rule notifications to the workspace and verified Console instance that actually produced them. Keep release monitoring independent of approval reads.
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
- f1bcde7: Keep failed diagnosis recovery atomic and explicitly scoped. Preview the full current family, preserve completed stages, reject stale confirmations and unapproved attempt-budget extensions, and report the actual recovered members.
- 56d9e0d: Keep Codex and WorkBuddy Stage-2 correction candidates pending during explicitly reported classifier service outages, matching OpenClaw batch confirmation. Retain existing semantic retry and expiry boundaries and resume the same candidate when service recovers.
- d74aed9: Preserve the configured profile adapter's confirmed pre-response network and endpoint availability reasons in the shared signal classifier. All three hosts can distinguish exhausted authorized routes from semantic classifier failure without guessing provider messages or changing fallback policy.
- cbbe6d7: Keep WorkBuddy transcript observations while refusing impossible native trigger bindings when the record session conflicts or the baggage request ID is empty.

## 1.162.0

### Minor Changes

- 94cf544: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.
- 29d2662: Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2: add `intentFocusBoost` re-ranking in `local_symbolic` (preserving `relevanceThreshold` and idle-turn silence), dual-channel conversational intent proposals with 4 anti-whiplash guardrails (`intent_proposal_observations` & `intent_proposals` in `trajectory.db`, TTL/FIFO bounds, `source-revocation-sweep` purge), draft-assisted authoring (`POST /api/intent/draft` with consent gate, 429 concurrency guard, and deterministic fallback), 3-card primary + 2-card collapsed editor hierarchy, version rollback, pairwise 7-day Slow-Layer cooldown friction, and governed assessment of intent drift for hard-rule suitability (`POST /api/intent/escalate-rulehost` + Today page surface).
  
  Review repair: reuse canonical pending-Pain writes and projections, preserve source authorization when drafting, and do not persist transient host input as Owner intent.
  
  The Owner may request a hard-rule assessment, view its actual diagnosis outcome in the evidence chain, and only mechanically supported rule recommendations can continue to the existing approval process.
- 87518a1: Enable OpenClaw dual-slot `appendContext` per-turn principle injection by default (`contextInjection.dualSlotAppendContext: 'on'`), keeping `alwaysOn` principles in `prependSystemContext` for KV-cache prefix stability while routing dynamic principles to `appendContext` under 4-slot `SIZE GUARD` budget control.

### Patch Changes

- 5fec1e8: Distinguish Codex plugin hook review records from the global feature switch and guide users to verify live hook execution.
- 9cd86fe: Recognize the probed Codex CLI 0.180.0 transcript format without extending the supported version range.
- 734305a: 修复控制台把未登记、未初始化的宿主默认候选位置误计入已连接工作区的问题。保留服务发现诊断以及实际已登记工作区的故障提示，不改变宿主归属判定、读取与写入边界。
- 441b369: 修复诊断父任务恢复后已耗尽额度的失败子环节仍无法运行的问题；控制台与 CLI 原子恢复失败环节，保留已成功环节及产物。
- 41af13b: Add a model from an existing LLM connection without re-entering its provider, endpoint or API key.
- 21d5896: Tell the host to omit principle self-reports when the requested reply has an exact or restricted format.
- 3832b66: 控制中心可为默认运行模型选择最多三个有序备用模型。仅在已授权默认绑定的模型不可用时且没有可用语义结果时切换；不重放已经提交的任务，不改变独立绑定或研究调用的授权。
- 1e3e9f4: 修复 Codex 首次停止前的会话补采、桌面消息识别和 WorkBuddy 用户证据过早过期，收紧纠正匹配与 Reviewer 输出校验并提供脱敏错误定位。
- 3dc9c63: Choose one adaptive decision model in Console Settings for all three hosts. Workspace timing, activation policy, and context consent stay local.
- 68c706f: 接入 OpenClaw agent_end 的原生 runId 到既有正向观察结束边界。仅记录候选结束证据，不从缺失或冲突的身份猜测，不宣称没有痛苦信号，不回填旧数据。
- 029f64a: 诊断 Stage A 由程序为实际输入的对话证据提供可直接引用的标识，取消模型侧重复上下文，保持严格证据绑定和原有事实摘要口径。
- 1933f41: Recover a genuine current WebChat instruction for OpenClaw adaptive decisions when the native inbound message and prompt run identities match. Preserve native/local-only selection when that linkage is absent.
- 8dff84e: Keep WorkBuddy internal continuations and prompts without verified current-user origin out of remote Adaptive scoring while preserving Native prompt assembly.
- c4b9375: Withhold zero-overlap situational principles on WorkBuddy when selection is enabled without a configured scorer. Preserve explicit selectors and always-on pins.
- 2124735: Bind WorkBuddy CLI reviewed user messages to their native conversation request when session and request identities agree.

## 1.161.7

### Patch Changes

- 2bd3734: @inquirer/prompts major-range bump 8.8.2 -> 10.0.2 in packages/create-principles-disciple (installer runtime dependency for interactive prompts). Verified API-compatible with every installer call site (select/confirm/input): full src and test typechecks pass unchanged against 10.x, so no code edit is required (unlike the tar 7->8 migration in #3356, which needed extractSync). Locks resynced across all tiers: root lock hoisted resolution 10.0.2, installer-nested lock 10.0.2, release-locks components re-resolved by the generator.
- 2d3ea41: tar major bump 7.5.22 -> 8.2.1 in packages/create-principles-disciple (installer runtime dependency for archive extraction). tar 8 removed the `sync` extract option in favor of the dedicated `extractSync` function: the three release tests that extracted archives migrated to `extractSync` (same synchronous-completion semantics they relied on; no assertion weakened). The vestigial `@types/tar@7` stub devDep is dropped (tar ships its own type definitions since v7+; npm flagged the stub as unnecessary). Locks resynced across all tiers (root, installer-nested, release-locks) so every manifest/lock pair validates under npm ci.
- 60d659e: undici 8.13.0 -> 8.14.1 in packages/principles-core and packages/create-principles-disciple (runtime dependency of both published packages). Patch-range dependency bump with no code change; the per-component release-locks already resolve 8.14.1, so only the manifests, root lockfile, and these declarations changed.
- 350d946: Simplify Activation page and rule policy governance UX with plain-language copy, a "Needs attention" filter, search, status jump controls, and collapsible challenger details.
- b598594: One Console for every workspace of an installation (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1/§4.0). `pd console open` with no `--workspace` — the Companion's entry — now opens the installation's aggregate Console instead of failing with `workspace_missing`. The launcher decides the scope before anything else (`--scope`, then `PD_CONSOLE_SCOPE`, then the default: aggregate in a normal install, single in an isolated one), reuses the running aggregate of this installation only after checking its installation, Owner, protocol, version and re-verified target list, starts one aggregate at a time under a per-installation launch lock, and records the instance's address so a later entry finds it whatever port it prefers. A `--workspace` opens that workspace's own target by a deep link (`/?workspaceRef=`); an instance that refuses to start has its reason and next step relayed instead of a bare exit code.
  
  The aggregate Console addresses every governance request to the workspace the request names (`x-pd-workspace-ref`, `x-pd-binding-revision` on writes) and serves none without one; the page that is opened offers the choice, enters a deep-linked target directly, and lets the Owner switch workspaces from the sidebar. An instance that names no workspace anchors at the first workspace it can verify, never the directory it was started from; with nothing verified it refuses to start. `@principles/install-layout` gains the opaque identities behind this (installation, workspace ref, binding revision, Owner scope) and the launcher ⇄ console protocol version.
  
  `pd console open --scope single` keeps the one-workspace behavior unchanged, exact-match reuse included.
- a2aa433: 改善宿主管道健康重试与状态诊断：读取失败后可再次展开重试，成功仍按需读取；区分状态库缺失、不可读和缺表，不再把已有数据库误报为未初始化。补同一原则停用后批准新版本的 SQLite 投递回归验证；修正 Codex 原生时间证据归属，避免旧观测误留在后续时间窗口。
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE PR C (M1/M2/M3/M6 + §8/§9.1 negatives):
  
  - WorkBuddy 实时纠正识别实际开关一致性：`isWorkbuddyLiveKeywordPainActive`（host-runtime）成为 hook 预检与准入闸门的唯一判定（原先两种极性并存）；安装器升级不再覆盖 Owner 的显式 `enabled: true`；采集健康区分对话记录与独立实时识别的真实状态；卡片提供「开启实时识别」单一入口（复用既有注册旗标 PATCH，宿主集成关闭时 409 拒绝并给出 nextAction）。
  - Codex 卸载清理覆盖插件注册的每一个事件：`CODEX_EVENTS` 补上 `Stop`（修复卸载残留——PD 拥有的 Stop 组在卸载后仍每回合执行），并由「从真实插件清单生成夹具」的契约测试钉住。
  - §9.1 负例自动化：缺助手轮次（Stop 已到、助手轮未达——只存用户轮，绝不从 last_assistant_message 伪造；Stage-2 上下文以 0 为已证无前序助手轮）、停用中在途任务（禁用不被在途任务阻塞；迟到完成不复活；重复禁用收敛 409）。
  - M6 双宿主 TestDouble 全链：拒学（高置信 NONE 判定→resolved_none、零 Pain、不投毒后续纠正）与失败恢复（分类器失败→带尝试次数挂起→下一周期恰一次准入），两宿主各自经真实 hook+摄取+准入状态机验证。
- b548916: Simplify interactive model setup: ask for a provider once when configuring a new workspace or an unconfigured canonical WorkBuddy profile, preserve existing configured bindings, and identify the correct workspace's Console when the installer cannot safely write its profile. Keep explicit configuration and final installation consent unchanged.
- d672aa9: Support deterministic local principle selection, workspace-scoped always-on pins, and recoverable trigger-pattern backfill.
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 PR D（§7.1 / §10 / M7 离线 / M8 回归钉住）：
  
  - 采集健康每宿主 16 环节可展开「管道链路」：每环节带 SPEC 五元组（最后成功时间/证据引用/当前原因/恢复动作/未验证提示），默认突出第一处断点；not_found 与 Owner 待决不算故障（§5.4）；工作区级事实显式标注 scope。`@principles/core` 的变更为 test-only（M7 离线三验），patch 声明仅用于通过发布意图守卫的显式声明。
  - §10 数据集交接只读映射：每条正式 Pain 一行，按原生 ID 定位宿主/版本/轨迹顺序/任务尝试/候选/批准/LEDGER 原则/激活版本/投递/后续机会/缺口/演练标记；五项消费者不变量（ID 冲突/时间错位/缺项/同源重复/测试污染）由构建器自检强制。
  - service-host 状态路由遵守 §7 单源预算（30s 串行等待 → 3s 有界，迟到值丢弃）。
  - M8 四回归中三项（缺序/开关实际关闭/分类积压）经链路环节钉住，版本不支持由 codex 版本分类器既有测试覆盖。
  
  - 修正宿主链路统计归属、待证与成功时间口径、OpenClaw 原生观测、WorkBuddy 实际识别开关及只读健康收集；真实路由和页面回归覆盖。
- 34d93d1: @radix-ui/react-alert-dialog 1.2.1 -> 1.2.6 in packages/pd-console (ships inside the create-principles-disciple installer payload). Dependency patch-range bump; the console release-lock already resolves 1.2.6, so only the pd-console manifest range and the root lockfile changed; no shipped-surface code edit.
- 9f09650: @radix-ui/react-dialog 1.3.4 -> 1.3.6 in packages/pd-console (ships inside the create-principles-disciple installer payload). Dependency patch bump: the console release-lock already resolves 1.3.6, so only the pd-console manifest range and the root lockfile changed; no shipped-surface code edit.
- e2c3b39: @radix-ui/react-slot range bump to ^1.5.4 (resolved 1.5.3 -> 1.5.4) in packages/pd-console (ships inside the create-principles-disciple installer payload). Dependency patch bump; the console release-lock already resolves 1.5.4, so only the pd-console manifest range and the root lockfile changed; no shipped-surface code edit.
- 09d431e: Keep host-scoped evidence, failed-task pages and forward observation controls consistent across workspaces. Preserve native correction identity and candidate links during isolated PD Lab replay.
- 2f2c8e9: Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.
  
  `pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
  
  Independent-review fixes on the same surfaces. `pd service status` no longer drops why a Worker cycle was degraded (the executed row keeps a bounded reason and next action), prints each target's listing sources and, for a target that cannot be served, its reason and recovery; a manifest that cannot be read is a degraded witness and is printed as NOT SAMPLED. Evidence waits are attributed to their host: `pd health codex` reports the host split of the waits and counts the waits that ran out in the last 7 days (evidence never arrived — not recorded as pain), `pd health workbuddy` reports only WorkBuddy's own waits and expiries. A WorkBuddy catch-up whose wait list cannot be read still walks its checkpointed rollouts and reports the failure; the Stop-hook wake-up prefix closes the session element so one session no longer wakes the waits of a session whose id merely starts with its own.
- 09d431e: 统一治理工作台（SPEC M5）：七个工作台页面跨工作区读取（合并列表 + 每库面板 + 逐库寻址写入）、逐库渐进式落定；修复聚合读取的单源锁忙失效（ERR-243：Console 全部只读打开带上 250 ms busy 上限，core 的 runtime state handle 透传 `busyTimeoutMs`）；无 Ledger 的工作区在合并读取中被命名为 `ledger_missing` 而非代答空列表；三处写入路径加双击重入护栏。
- Updated dependencies [b598594]
  - @principles/install-layout@0.13.0

## 1.161.6

### Patch Changes

- 439b826: Keep original-excerpt approval readings concise with a single evidence disclosure and visible risk counts, without changing original-material review or approval requirements. Keep a clear, always-visible return-to-Today link and reduce excessive reading-page top spacing.
- 6844fb2: Make the installer terminal welcome reflect the official PD gate mark with a clean plain-text fallback, display the actual installation stage instead of estimated completion in terminal output, and keep routine absent optional copies quiet while preserving actionable runtime-file warnings and diagnostics.
- 258d15b: Refresh the physical OpenClaw plugin payload alongside its existing host binding during a shared-runtime update, including update-only installs, while preserving the requested host selection and rolling back both payloads together.

## 1.161.5

### Patch Changes

- 7d46679: Use host-neutral PD installer branding, truthful existing-host and model configuration summaries, and clearer localized installation/update guidance while preserving existing host selection, consent, and machine output contracts.
- 7f3583d: Upgrade both released state schema 004 variants to one strict 005 baseline within offline installer maintenance, preserving historical database rows and rollback evidence. Preserve actual runtime initialization failure diagnostics.
- 7153907: Install WorkBuddy Node hooks without probing or starting Bash/WSL on Windows; retain host lock and Node availability checks and report live hook delivery as unverified.

## 1.161.4

### Patch Changes

- 01b3be2: Let genuine current instructions without a native turn ID receive per-callback Adaptive advice on OpenClaw and WorkBuddy without manufacturing an admission identity. OpenClaw prepared context uses only local bounded applicability matching over authorized appendable Native gaps, never replacing an existing directive and falling back to Native when uncertain. Protect mixed and unidentified input from session score caching and remote background scoring while retaining Always-On tiers.
- 3d38a45: Upgrade mode declarations to Clean-Slate `ModeDeclarationV2` with embedded `decisionBasis`, add deterministic on-demand `evaluateDecisionConsistency`, wire read-only diagnosis evidence hints, and render 3-step causal summaries in `pd-console` (`SPEC-PD-RULE-POLICY-DECISION-CHAIN-001` v0.4). Removes `ModeDeclarationV1` and `validateModeDeclarationV1` from `@principles/core/runtime/internalization/rule-policy-modes`.
- c010e0e: Prune 14 zero-caller dead exports from `@principles/core/principle-tree-ledger` (and their re-exports in `openclaw-plugin`) as Track P4-3a of `PLAN-PD-ARCH-SLIMDOWN-001`.
- 4227743: Keep pending principle approvals linked to their existing review instead of offering an ineffective archive action. Restrict Debt archive and its short-lived Undo to active principles actually archived in the current session, so a historical or unapproved principle cannot be incorrectly restored as active.
- 53c5ace: Keep an approved prompt visible when its first activation write fails, and resume it without requesting approval again.
- 31ff643: Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.
  
  Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.
  
  For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.

## 1.161.3

### Patch Changes

- b2961cc: Do not attribute OpenClaw gate effects to a particular tool call when the host supplies only a run ID. Gate decisions and their ordinary receipts are unchanged.
- e45acc7: Recover the original durable promotion receipt when an Owner retries the same decision after a lost response, without re-running promotion readiness or recording another decision. Conflicting requests and activation state changes still require a fresh review.

## 1.161.2

### Patch Changes

- ea26272: Add the read-only principle effectiveness report (PRI-1295). Core adds `readPrincipleEffectiveness` to the `./runtime` subpath; pd-cli adds `pd principles effectiveness --principle-id <id> [--json]`, which reports delivery, runtime-verified behavior evidence and same-anchor Pain recurrence for one principle without scoring, ranking or writing any state.
- d0087de: Upgrade prompt budget policy to `model_aware_v3` (10K base / 16K single-turn ceiling, conservative multi-provider resolution), upgrade directive framing to the three-mode epistemic protocol with compact `when` scope summaries, enforce scale-aware tiered filtering above 15 principles, and upgrade `pd_recall_principle_pains` to `od-a-v2` with bounded principle contract and consent-gated incident context.
- afbc79b: Reserve a turn-end pushback before sending it (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T04). The turn-end hook counted the session's sent pushbacks and then sent, with an in-process counter for sends whose ledger row was not written yet, so several host processes deciding at the same time each saw a free day and each sent. A turn now takes a slot in a new `policy_pushback_sends` table of the workspace `state.db` first: the slot is what holds the five-per-session-day cap and the one-pushback-per-turn rule, across processes. `SqliteDecisionLedgerStore` gains `reserveTurnEndPushback`, `recordTurnEndPushbackOutcome`, `flagTurnEndPushbackUnverified` and `getTurnEndPushbackSend`; reservations are purged together with the decisions of their day. A replay of a turn never sends a second pushback. One whose sender went away without reporting is recorded as unverified (`pushback_send_unverified`) and still counts against the day. When the slot cannot be taken nothing is sent and the hook says why. The Console no longer calls a pushback without a recorded send "not sent".
- 2bb76b8: Restore the selected split diagnosis in the Owner evidence chain and bind valid recorded intent decisions to the actual candidate and namespaced internalization lineage without changing approval rules.

## 1.161.1

### Patch Changes

- 9e54c93: Allow re-enabling Adaptive Activation when the runtime can already discover a configured local service.
- 2072fb5: Make a rule's enforcement level honest about what it can do (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T01–T03). One shared check in core judges an enforcement start by where its rule is evaluated and by the channels the host has proven: it refuses `remind` and `block` on a `turn_end` rule, `pushback` anywhere else, `remind` on a host with no advisory channel, and every level on a rule that mixes turn-end and tool calls. Each Owner decision writer (continue observing, promotion, challenger start, approval and rollback, recovery) applies the evaluation-point half inside its own write transaction, and the readiness review, the CLI and the Console apply the host-capability half. The Console offers only the levels the server accepts and states why the others are not offered. Continuing an observation now keeps the approved level; changing it needs a new approval. At turn end a level that cannot act is no longer recorded as `block`: the rule keeps observing and the ledger row names the configured level and that nothing was done. The `rule-policy-gate` subpath adds `checkPolicyEnforcementCompatibility`, `policyEnforcementConstraintOf` and their two types.

## 1.161.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.

### Patch Changes

- 57e0295: Upgrade `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` from `1.10.0` to `1.11.0` (includes `missingToolError`, `thinkingConfig`/`requiresToolCallId` catalog metadata for unversioned Gemini IDs, and `strict: "prefer"` non-strict retry fallback for Claude 5.6+).
- a6f08be: Enable host Adaptive Activation feature flags (`host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, `host.workbuddy.adaptive_activation`) by default and make Adaptive Activation work out of the box with zero-config credential auto-discovery, multi-provider catalog presets, inline API key setup, OpenClaw Console support, project-context toggle, and human-readable awakened principle summaries.
- 7e95112: Enable `owner_brief_generation` and `host.workbuddy` feature flags by default while keeping both quiet and explicitly disableable via `.pd/config.yaml`.
  
  Aligns the installer's read-only `pd setup status` governance projection with the runtime's effective-flag resolution: an absent or malformed `host.workbuddy` key now falls to the registry default (ON), so status no longer reports OFF (or an enable hint) for a config the runtime already treats as ON; an explicit `enabled: false` opt-out is still reported as OFF. `pd health --host workbuddy` relabels the now-unreachable `DEFAULT_OFF` state (the state string itself is unchanged for JSON-contract stability). `@principles/pd-console` also changed in this PR, but it is a private package and therefore not changesets-managed.
- 4104f74: Pain Inbox feedback for OpenClaw now strips only the attachment envelopes the host actually emits (`[media attached: …]` / `[media attached: N files]` / `[media attached i/N: …]`, leading or trailing), instead of two envelope shapes that do not exist in OpenClaw. Batch confirmation recovers the real Owner turn text before classifying a legacy queue row, and a candidate whose feedback text cannot be recovered is never classified or rejected as a false positive: it is retried a bounded number of times and then abandoned with a visible reason. Console inbox items distinguish an explicitly referenced AI reply from an inferred (related) reply.
- 06f929e: Retention cleanup no longer deletes the decisions of a still-active shadow activation, which used to leave a rule stuck at `policy_shadow_aggregate_only` and unable to be promoted; the purge result and the trajectory-retention report now state how many expired decisions were kept for that reason. The Activation page offers Restart observation for a shadow whose evidence window can no longer be evaluated; it closes that activation and opens a fresh, digest-bound one, and is accepted only on a shadow activation. Shadow promotion thresholds are lowered to 5 samples / 1 match / 1 neutral control / 4h. Unavailable shadow evidence and pruned history states get plain-language copy.
- bf25e7a: With OpenClaw adaptive activation enabled, a full rotation can exchange one low-risk Owner directive when both decisions pass. Explicit replacement lists remain restrictive. Close scores preserve the original prompt, and oversized requests retain complete candidate plans within the existing budget. A failed approval lookup keeps the automatic grant off and says so; a lost low-risk approval is its own refusal reason, and the delivery outcome names whether the displaced directive was explicitly listed or automatically granted.
  
  On an explicit continuation, OpenClaw can resend one previously validated user task to the same decision service within five minutes. The task is kept only in memory for that session.
- dba229b: Attribute OpenClaw self-reports to the exact prompt submission for their native run. A delayed callback after a principle revision can no longer borrow the newer prompt's activation. The lookup plans through the unique receipt index (single session, not the principle's full history) and no longer matches submissions past their 7-day raw-source retention. On hosts without a native run id, or on a mixed install whose core lacks the new reader, capture skips with a stable, once-per-process observability event instead of failing silently.
- fbae4d4: Keep every Owner-approved prompt revision bound to the version it replaces, whichever producer created the approval target: a replacement now refuses with `prompt_replacement_reviewed_base_changed` when the live version was itself put in place by a replacement and the approved artifact's lineage does not reference it. Retrying an older decision can therefore no longer retire a newer explicitly approved version. Sibling replacements over a plain (never-replaced) live base keep their established same-principle contract, and a failed record commit now reports the persisted guard reason instead of an opaque failure.
- 096c08b: Label Today’s rule activity counts as partial when some rules could not be read, without hiding the available counts or changing how rules run.

## 1.160.26

### Patch Changes

- b3b1908: Product release

## 1.160.25

### Patch Changes

- 3093b4d: Record eligible Owner-approved principle boundaries in the same transaction as the exact reviewed approval. A temporary ledger or storage failure leaves the decision pending, and a historical approval without explicit review is not backfilled.
- c4d290d: Let the Console continue the first observation of a machine-sourced rule after a temporary setup failure, using the original Owner decision and rechecking its source evidence. This cannot reactivate a stopped rule or enable live enforcement.
- 78fa960: Distinguish unreadable workspace records from absent records in Today and approval detail.
- 2222a49: Clicking "Continue observing" on a RulePolicy shadow activation no longer silently stops the rule. The Console request carries no enforcement, so the decision row was written with a NULL `enforcement_json`. That newer row shadowed the earlier approval, the gate and `pd activation list` read it as `enforcement_missing`, and the rule stopped judging write-class calls with no signal to the Owner. `recordOwnerDecision` now writes the explicit enforcement when the request has a valid one, otherwise the latest non-null Owner enforcement of that activation, read inside the same write transaction (`selectInheritableEnforcementJson`, which `recoverToShadow` now reuses). An invalid explicit enforcement is rejected with a validation error (Console HTTP 400 `validation_error`), and a missing enforcement with none to inherit is rejected with `enforcement_unavailable` (Console HTTP 409) and a next action; neither writes a row. `recoverToShadow` also writes the bound enforcement on its source row. The "latest Owner decision" selection lives in one leaf module (`rule-decision-selector.ts`) shared by the gate, `evaluateRuleActivation` and the active-policy loader. The pd-console Activation page now shows when an active rule is not running ("not running" / "cannot confirm it is running") with the reason and next step; pd-console is private and ships inside `create-principles-disciple`. Decision tables are append-only, so a rule already affected stays stopped until the Owner clicks "Continue observing" on it once after upgrading. No schema, public export or feature flag changes.
- 36c15a5: Make rule activity visible to the Owner (PRI-1362). Core adds the read-only `summarizeRuleActivity` summarizer to the `rule-policy-gate` subpath. The Console adds `GET /api/rule-policy/activity`, a one-sentence rule glance on the Today page, Owner-facing rule cards at the top of the rule panel, and collapses the technical blocks into a default-closed "technical details" section.
- 8c38d21: Count RulePolicy shadow evidence only for the resolved promotion host in Console and CLI. Evidence remains unavailable when the host is unresolved or the ledger cannot establish complete history.
- 79061ba: De-jargonize zh-CN Owner-facing copy in pd-console and clarify post-approval activation/rollback and update sync-delay feedback (UX-01).
- 5c09c4e: Promote Updates from the collapsed Technical section to the visible Tools section alongside Settings, give Config Readiness a distinct icon, and align sidebar labels with page titles (UX-02).
- 9e96461: Add direct recovery links on blocked approvals (`/workbench` for unconfirmed route, `/intent` for strategic conflicts) and an activation/rollback quick link in the post-approval receipt on ReviewPage (UX-03).
- cc01b18: Return release channel and check completion timestamp from `/api/update/check` and render both rows in the pd-console Updates status card (UX-04).
- 6aef3c4: Surface calm active-principle guard summary and post-approval reassurance on TodayPage finished and empty states (UX-05).
- edbfff9: Add one-click filter reset and actionable empty-state recovery links on PrinciplesPage and ActivationPage (UX-06).
- b97e855: Add Esc shortcut to return to the workbench queue, plus actionable recovery links/retry on DebtPage and ControlCenterPage (UX-07).
- da852bb: Add inline clear button and Esc clearing on Principles search, localize filter/sort aria-labels, and localize intervention evidence load error on PrincipleDetailPage (UX-08).
- 47fff9c: Upgrade IntentPage error state to human-readable StatePanel with Retry and localize submission channel/timestamp on ReportProblemPage (UX-09).
- 2d201ce: UX-11: Redesign the pd-console sidebar into a calm three-tier editorial hierarchy (3 daily core entries, smoothly animated auto-expanding Governance & Diagnostics and Technical drawers with active-route orientation cues, and a compact bottom utility dock).
- 9b8ee31: UX-12: Add lightweight interactive terminal review (`pd review`) so Owners can inspect, approve, or reject pending principle approvals directly from the CLI without switching to a browser.

## 1.160.24

### Patch Changes

- ec6daae: Split `pd-console/src/ui/api.ts` (2,791L) into 5 cohesive acyclic modules (`api-client.ts`, `api-receipts-audit.ts`, `api-design-gate.ts`, `api-examiner.ts`, `api-pain-perception.ts`) behind the verbatim `ui/api.ts` facade (PRI-1359 P2-5). Zero public API or behavior changes.

## 1.160.23

### Patch Changes

- 079b477: Product release

## 1.160.22

### Patch Changes

- 9412fcd: Add the shared cue-feedback write path of SPEC-PD-ADAPTIVE-CUE-ENGINE-001 (phase 2B): one contribution per workspace, domain, target and original detection in `trajectory.db` (`governance_cue_feedback`), idempotent redelivery, same-source replacement, exclusion of unresolved classifier conflicts, precedence of an explicit Owner semantic answer, no revival of inactive targets, and derived per-cue TP / FP / exposure statistics plus bounded MISS references. Stores identifiers, verdicts and offsets only; does not touch admission, Pain or the legacy `correction_keywords.json` store. Also splits the admission rule version (`SHARED_CORRECTION_RULE_VERSION`, unchanged value 2) from the lexicon snapshot revision (`storeRevision`), so lexicon changes no longer re-key the STRONG rate-limit bucket. Stage-2 verdicts of the shared (Codex / WorkBuddy) path and of the OpenClaw realtime path are recorded as contributions bound to the original detection; a verdict without a recorded detection is skipped. core: `UnifiedKeyword` gains an optional `cueId` (stable cue identity carried by a lexicon owner; the store key remains the identity when absent) and the matcher reports it in attributed matches. Cue identities are persisted (`governance_cue_state`) and carried by the shared keyword snapshot (delete + re-add of a term is a new instance), and OpenClaw batch confirmation records the facts of the original scan when a candidate is queued so its later verdict can be bound to them. The legacy per-term counting and `correction_keywords.json` are untouched.
- 51e91b7: Implement the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 admission switch (phase 2C, Owner-approved 2026-12-19): every keyword hit is now a confirmation candidate. The high-precision direct STRONG channel and the P-1 grammar downgrades (third person / negation / hypothetical) are retired — with the direct channel gone, those contexts are judged by the confirmation path instead of the matcher — and lexicon `precision` becomes metadata that no longer routes anything. Quote protection stays in force: a hit that exists only inside paired quotes is still not a candidate. core: `scanKeywords`/`collectSync` now have a single candidate-only routing shape (matched terms listed in store-key order, precision uniformly `ambiguous`, confirmation required); `mapLlmResultToOutput` is unchanged, so an LLM-confirmed correction remains the only source of a Stage-1 STRONG-shaped output. Shared admission (host-runtime) keeps the explicit Owner-statement ingress (CR-07) as the only inline admit path; the WorkBuddy Stage-1 kind loses `strong` and the `assessWorkbuddyLiveKeyword` boolean view is removed. OpenClaw Stage-1 drops the direct STRONG branch and the `stage1Strong` health counter (the field stays in the persisted shape, always 0); confirmed STRONG now arrives only through the Stage-2 / batch-confirmation verdict, which still consumes the per-session STRONG rate-limit bucket and records keyword TP/FP feedback. The legacy high-precision overlay lists are kept as seed vocabulary (deleting terms would regress recall), the `correction_keywords.json` store and its writers are untouched, and the zero-hit discovery path is unchanged. Frozen-lexicon A/B suites re-pin the two projections to identical post-switch behaviour; the pre-switch comparison history lives in PR #3158. Real-model verdict evidence (§6.2.5) remains BLOCKED while the local model endpoint is unavailable.
- 14f3eed: Distinguish rule review status from a failed read in the Today console. Keep readable cards and the daily recap visible, and offer Retry only when a request or response actually fails.
- 8ab3080: Fix Stage-2 context-unavailable handling so missing/backfillable host context neither burns model attempts nor stalls classification (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up):
  
  - `stage2-context-hydrator`: add `hydrateStage2ContextWithStatus()` with explicit reasons (`source_order_unproven` / `source_order_mixed` / `read_error` retryable; missing anchor/table/db and consent denial non-retryable) and restrict anchor lookup to real observation kinds; keep `hydrateStage2ContextForCandidate()` as the context view.
  - Shared Stage-2 pending lifecycle (`governance_signal_admissions` payload): optional `review.contextDeferral` state; `claimPendingCorrectionCandidates` skips rows until `nextRetryAt` and scans past deferred rows; new `deferPendingCorrectionForContext()` CAS-records a deferral without incrementing `attempts` and releases the claim; `recordPendingCorrectionReview` preserves the accumulated deferral budget across retry attempts. `runStage2CorrectionCycle` defers only transient ordering/read waits with bounded backoff/max deferrals/deadline, emits `SIGNAL_STAGE2_CONTEXT_DEFERRED`, falls back to the normal no-context classification after the bounded wait with `SIGNAL_STAGE2_CONTEXT_FALLBACK`, and reports `contextDeferred`.
  - OpenClaw queue (`signal_confirmations`): `TrajectoryDatabase.getAssistantTurnContextBeforeUserTurn()` reconstructs bounded facts only from assistant turns before the original user turn (never later replies); `updateSignalConfirmationContext()` backfills unknown snapshots only; `batchConfirmPendingSignals` backfills unknown/legacy rows before classification and logs `SIGNAL_CONFIRMATION_CONTEXT_BACKFILLED` / `..._UNAVAILABLE`.

## 1.160.21

### Patch Changes

- 30d3b18: Align installer package release with product version 2.14.1 so the published npm `gitHead` carries 2.14.1 and satisfies the PRI-1103 release-metadata check.

## 1.160.20

### Patch Changes

- 50620a5: Remove the dead `packages/openclaw-plugin/src/config/` directory (`errors.ts`, `defaults/runtime.ts`, `index.ts`) by inlining the 3 live runtime constants (`TWO_HOURS_MS`, `TRAJECTORY_GATE_BLOCK_RETRY_DELAY_MS`, `TRAJECTORY_GATE_BLOCK_MAX_RETRIES`) and a minimal `PathResolutionError` directly into their sole consumers, and normalize the remaining 5 Windows raw workspace/stateDir path-key caches (`_processedSignalRunKeys`, `_signalCollectorHosts`, `signalClassifierWarnedWorkspaces`, `startedWorkspaces`, `recordedRuleHostFaultKeys`) with `normalizeWorkspaceKey`.

## 1.160.19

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

## 1.160.18

### Patch Changes

- 556ef76: 为产品版本 2.14.0 重铸安装器 payload 身份戳：main 自 2.13.1（79348b7f4）后交付会话级异步分层提示词选择（Phase 1–3，PR #3106/#3107/#3108）、Owner 审批简报与审批阅读体验修复（PRI-1355，PR #3116）、无常规手动配对的规则来源自动恢复（PRI-1352，PR #3119）、增强版 R5 空闲轮次审计（头尾证据保留、确定性客观验证事实与 7 天有效性记分卡，PR #3123/#3126/#3127）、PD Companion 本地反馈草稿（PR #3128）以及预算佐证修复（PR #3105）。Owner 2026-12-18 决策按 minor 发布 2.14.0。兼容下限声明为 2.12.0：对 2.13.1（79348b7f4）至当前 main 的 schema 核验确认 sqlite-connection.ts 与 trajectory-schema.ts 无破坏性 DDL 变更，历史工作区数据保持前向可读。新的 installer patch cohort 让签名更新频道能以 productVersion=2.14.0 发布新的不可变 release 身份。

## 1.160.17

### Patch Changes

- 554a51b: Show pending rule decisions and their evidence first in the Console, surface incomplete evidence and unknown live-rule status before decisions, and preserve existing approval requirements.
- 11f122a: Fix the Console approval reading entries (Today, the compact reader, the full workbench): a sentence that merely mentions a technical identifier is no longer hidden, the original text is always expandable, and an approval that cannot be adopted says why and where to go next.
  
  Add the Owner approval brief behind the `owner_brief_generation` flag (default off, Console settings switch): each pending approval can show a plain-language brief of what happened, what the assistant will do, what adoption means and the risks, with every line resting on the original sentence it cites. The brief is bound to the exact approval revision, is revalidated against current material on every read, is replaced by excerpts when generation fails or the material changes, and is withdrawn when its source is revoked. Adopting or declining records which brief version was shown; a failure to record that is reported, never silent.
- 67bdbed: Keep the reported behavior separate from the submission receipt across hosts. Preserve confirmed late receipt observations without reopening completed reports or using unverified evidence.
- 689ef88: Allow compatible registered Codex installations to resume an interrupted Pain submission using its original receipt, without recording it twice or reusing a revoked authorization. Leave unregistered installations on their existing delivery path.
- 8d48082: Recover a rule's verified source principle when its diagnosis was saved before the principle became available, including after a restart. If no exact relationship is supported, PD does not guess or ask the user to link it by hand. Preserve saved human decisions and the existing distinct approvals for observing and enabling a rule.
- 95c7ebf: Keep verified same-source rule relationships out of the routine manual-link queue. Allow the explicitly reviewed, recorded-write investigation contract to reach the existing Owner review flow only when independently supported by currently authorized, exactly matched observations. Preserve normal Owner approval and the separate activation decision. Unverified previously linked or unsupported rules do not receive automatic authority.
- 15a23db: Preserve the startup error message when the MCP launcher refuses an invalid experiment workspace. Access and launch rules are unchanged.
- Updated dependencies [689ef88]
  - @principles/install-layout@0.12.2

## 1.160.16

### Patch Changes

- 13502e0: Fix RulePolicy evaluator prompt construction for production-sized generated policies. Valid RulePolicy artifact envelopes no longer duplicate their complete `rulePolicy` and `generationReport` payloads inside the evaluator prompt when the same authoritative evidence is already carried by the `policyReview` projection. The compaction is prompt-only and lossless-reconstructible: stored artifacts, deterministic replay, evaluator output shape, and Owner approval semantics are unchanged. This prevents otherwise valid generated rules from exhausting every evaluator attempt with `prompt input exceeds 50000 characters` solely because a real source-case history and bounded generation evidence were carried twice.
- 209f40e: SPEC-PD-FORMAL-VERIFICATION-002 PR B: the internalization task status machine is now enforced at the SQLite write boundary. Every task status UPDATE carries an atomic transition-legality predicate inside the same UPDATE statement (no read-then-write window — Companion and CLI are separate processes). Normal forward edges from the census-verified table need no authority; exceptional edges (failed → pending recovery, needs_human_review → pending owner retry, revision reopens, diagnostician pipeline cache invalidation, owner-attention parking, pain re-trigger) may only be performed through their named sanctioned entry points, which declare a transition authority at the write call. Illegal transitions throw input_invalid instead of silently writing. The legacy canTransitionTo table — which diverged from reality — now delegates to the same census-verified edge table, so documentation and enforcement share one source (OD-3). Raw-SQL writers were audited and hardened: diagnostician family reopen and approved-rule revision reopen assert their edges inside their immediate transactions, and lease force-expire paths now refuse to move non-leased rows. MemoryTaskStore has parity enforcement. The operator integrity-repair requeue (`pd runtime internalization-integrity-repair`) now routes through a new integrity_remediation authority and targets pending instead of retry_wait: the repair opens a fresh attempt epoch (zero budget consumed, no transient failure), and retry_wait asserts a backoff that never happened — no spec, doc, or CLI contract promised the old target. Test blast radius was repaired by fidelity class: production-path writes declare their real authority, fixture-only impossible-state arrangements use explicit SQL marked as fixture setup, and runner harnesses now model the lease flip that production performs.
- 5914421: SPEC-PD-FORMAL-VERIFICATION-002 PR D (OD-2-A, PRI-1351): remove six internalization guard functions from the `@principles/core` public runtime surface that the M0 census proved have zero production callers, plus three orphan types consumed only by them. Removed from `./runtime`: `validateTaskTransition`, `decideArtifactRejectionFeedback`, `areDependenciesMet`, `isResultRefImmutable`, `canUpdateLastError`, `recordRejection`, and the types `TransitionValidation`, `RejectionFeedbackResult`, `RejectionFeedbackAction`. These guards were declared-but-never-invoked copies of logic the live write path either inlines with richer semantics (dependency gating inside `validateInternalizationTaskReady`) or no longer needs after the SQLite write-boundary enforcement landed in PR B. No runtime behavior changes: the deleted symbols had no callers by construction, verified by full-tree grep across all packages and by typecheck. `canTransitionTo` is retained as the normal-edge predicate delegating to the census-verified edge table (OD-3).
- 7fa9b0e: Replace the unfounded fixed 50,000-character evaluator prompt cap with a capacity derived from the model window. The prompt serializer keeps only a 200,000-character runaway guard (`PROMPT_RUNAWAY_CEILING_CHARS`); exceeding it now throws a permanent `input_invalid` `PDRuntimeError` with `finalFailureReason: 'prompt_too_large'`, `actualChars`, `limitChars`, `capSource` and a `nextAction`, so the evaluator task ends after one attempt with zero model calls instead of a plain `RangeError` retried as `execution_failed`. `resolveEffectivePromptCap` derives the effective cap from `getModelInfo()` through the existing `resolveContextBudget` and the pi-ai token estimator; with an unknown window it falls back to the ceiling and says so (`capSource: 'runaway_ceiling'`). The evaluator prompt carries a compact attempts digest instead of the discarded drafts' failure details (prompt contract v15; stored artifacts are unchanged). The Artificer revision loop rejects drafts whose `rulePolicy` exceeds a budget derived from the same cap (`rule_policy_too_large`), so a rule that passes generation fits an evaluator prompt sized by the Artificer's own adapter model window. The size gate derives its budget from that window only; an Evaluator bound to a smaller, separately configured window is outside this guarantee. The evaluator emits an `evaluator_prompt_size` event (persisted to `critical-events.jsonl` by the host-runtime allowlist), and the Console failed-tasks page shows prompt-size and model-capacity failures with their sizes. No schema, persisted artifact shape or feature flag changes.
- 79348b7: 为产品版本 2.13.1 重铸安装器 payload 身份戳：main 自 2.13.0 后交付 internalization 任务状态机在写边界的状态迁移 enforcement（SPEC-002 PR B）、formal-verification M3 stateful stress harness 与 I1/I6-I9 不变量负控制（测试设施）、formal-verification M4 public runtime surface 清理（SPEC-002 PR D），以及 RulePolicy evaluator prompt 对 rulePolicy/generationReport 的去重压缩，修复真实 artifact 因重复携带而超过 evaluator 50,000 字符输入上限、无法进入评审的问题。M4 清理从 @principles/core public runtime surface 移除六个无生产调用方的 internalization guard functions 与三个 orphan types；这些符号没有生产调用方，运行时行为不变，但按组件 semver 会发布 @principles/core@14.0.0（major）。组件 major 是组件公共 API 平面事实，不是产品版本平面升级；2.13.1 仍为 Owner 2026-12-16 决策批准的产品 patch 发布。兼容下限声明为 2.12.0：本次发布未引入生产 schema DDL 变化；对 2.12.0 产品版本提交 c4b56677e 到当前 main 的 production source diff 检查显示，非测试生产文件新增 CREATE/ALTER/DROP TABLE 或 CREATE INDEX 计数为 0，state.db 权威 schema 文件 packages/principles-core/src/runtime/store/sqlite-connection.ts、trajectory schema 文件 packages/principles-core/src/runtime/trajectory-schema.ts 与 v3 baseline 文件均无变化；当前源码仍声明 STATE_DB_SCHEMA_VERSION=004 与 TRAJECTORY_SCHEMA_VERSION=4，因此 2.12.0 工作区数据保持可读。新的 installer patch cohort 让签名频道能以 productVersion=2.13.1 发布新的不可变 release 身份。

## 1.160.15

### Patch Changes

- fedb1ee: 为产品版本 2.13.0 重铸安装器 payload 身份戳：main 自 2.12.0 后交付 Adaptive Activation 分类器目录投影与 SystemOne 决策端点、Console workspace 身份绑定/误判修复、internalization formal-verification 状态机 census/reference-oracle 验证设施、pain pipeline 三处静默断点修复、parked judgment 原证据重开可见性、RulePolicy live/shadow 评估原子化与晋升证据修复、pi-agent-core/pi-ai 1.10.0 依赖升级，以及 OpenClaw shared intent reader 回归覆盖。Owner 2026-12-16 决策按 minor 发布 2.13.0。兼容下限声明为 2.12.0：本次发布未引入生产 schema DDL 变化；2.12.0 之后唯一变化的 DDL-bearing production file 是 host-runtime/src/governance-signal-admission.ts，且 diff 不含 CREATE/ALTER/DROP/索引或 schema-version 变更，state.db baseline 004 与 trajectory schema v4 保持不变，2.12.0 工作区数据保持可读。新的 installer patch cohort 让签名频道能以 productVersion=2.13.0 发布新的不可变 release 身份。

## 1.160.14

### Patch Changes

- a2a6992: Adaptive Activation「方案 A+」：借力 pi-ai 分类器目录（catalogProvider 投影模式）
  
  - @principles/core：新增分类器目录投影（listClassifierModels / findClassifierModel / classifierDefaultApiKeyEnv，经 pdProviderCatalog 门面暴露）；AdaptiveActivationConfig 新增 catalogProvider 字段与双模式校验（catalog 命中派生端点、endpoint 冲突硬报错、未命中硬报错、默认凭据 env 回退、present-but-invalid apiKeyEnv 硬报错）。
  - @principles/host-runtime：resolveAdaptiveSelectionModel 接入目录解析；发包与仲裁护栏零改动（单次 POST、0 重试、2s 超时、64KB 封顶、redirect:error、provider 锁定、model 身份校验、本地阈值仲裁）。
  - create-principles-disciple：installer payload 内的 pd-console 兼容改（catalog 感知配置态判定与投影显示、服务预设写入剔除 catalogProvider，形状稳定、无新 UI 字段）；决策端点常量随本 payload 切换为 /api/v1/systemone（wire 兼容性由 PD 协议模块实弹探针验证，见 docs/implementation-reports/adaptive-activation-systemone-endpoint/PROBE_EVIDENCE.md）。老配置 100% 向后兼容。
- 3331edd: Console workspace identity (incident 2026-12-15): `/api/health` instance now reports the bound workspaceDir; `pd console open` never silently reuses a console bound to a different workspace or one that cannot prove its workspace — it binds a correct console on a fallback port instead; the console sidebar always shows which workspace it is bound to, with a plain-language hint when that workspace provably holds no conversation activity.
- Read the original evidence, proposed action, and expected effect together in the Web console. Keep the decision receipt in place until the Owner chooses whether to continue.
- 4449096: Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
- a24e401: Fix the three pain-pipeline silence defects behind the 2026-12-15 stuck pain signal. (1) Detection: machine-generated pseudo-user turns (`[System] …` notices, `Exec completed` notifications, gateway continuation injections) no longer consume the per-session zero-hit discovery budget that exists for Owner speech, and the correction keyword seeds gain the interrogative/comprehension phrasings two real Owner corrections used (`为什么你`, `看不懂`, `you didn't`, …) — as ambiguous candidates that still require LLM confirmation, never direct STRONG. (2) Binding: the embedded-runtime run→turn correlation registration is decoupled from the byte-exact body proof — the exact-by-construction `user-turn-row:<rowid>` fallback is now always registered, so MCP-submitted pains can bind without guessing. (3) Recovery: `waiting_for_receipt` gains an exact exit — the submission run id joins to the transcript's own `<runId>:user` admission key and the admitted text is byte-matched against PD's user_turns (unique match only), flipping the task to `ready_for_diagnosis`; the evidence-recovery patrol no longer skips still-waiting tasks whose evidence merely classifies complete, and the run id is never written into target-turn identity fields. Observability: the console ingestion flow-status surface now lists diagnostician tasks pending beyond 30 minutes with their recovery state, so a stuck pain is never invisible again.
- 6dc057e: Keep the original evidence visible when reopening a parked judgment in the Web console.
- bb30d01: chore(deps): bump @earendil-works/pi-agent-core and @earendil-works/pi-ai to 1.10.0 across principles-core, create-principles-disciple (installer manifest + vendored core payload), and all release-locks.
  
  Supersedes closed PR #3058 (pi-agent-core 1.6.0 -> 1.9.1): that branch failed Export Surface Gate / packaged install smoke / quick-check because release-locks and the installer nested lock were not re-resolved. This change re-resolves all 10 release-locks via scripts/generate-release-locks.mjs, regenerates the installer nested lock via isolated `npm install --package-lock-only` (per check-installer-lock-specs nextAction), and aligns the vendored core payload deps (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.2.0 -> 1.10.0) with the workspace core (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.8.0 -> 1.10.0).
- 9f1f7d6: Isolate live policy evaluation from oversized and excess shadow rules. Record applicable decisions and counters atomically, deduplicate delivery retries and use explicit neutral observations for first promotion. Challenger trials retain their own time and judgment limits.
  
  Let Owners review authorized behavior examples and resume a blocked task in Console. Surface evidence gaps, reminder settlements and disputed comparisons, and avoid rescheduling the same failed refinement solely because the day changed. Existing Owner approvals and promotion thresholds remain in force.

## 1.160.13

### Patch Changes

- c4c22a5: `pd activation approve` now upgrades the ledger principle behind the approved artifact to `active`, the same post-activation step the Console approve entry performs. Before, a CLI approval left `principle_training_state.json` at `candidate` while `activations` said live; a retry on an already-approved activation repairs such a ledger. A retry only repairs a ledger still waiting for that activation: if the Owner archived or deprecated the principle since, that later decision is kept and reported as a `ledgerWarning` instead of being silently overwritten. The ledger's `updatePrinciple` gained an optional `onlyFromStatus` precondition that is evaluated inside the single-writer lock, and the ledger adapter exposes it as `completeActivation`.
- 6c822b5: Keep the global pause visible in the Web console even when the last active rule has been disabled. Owners can release that pause without re-enabling disabled rules, and optional statistics no longer delay emergency controls.
- bc8ddbd: Bump i18next 26.5.6 to 26.7.2 in pd-console (installer payload source); ships inside the assembled console bundle via create-principles-disciple.
- c4c22a5: Pain evidence recovery: pains detected by the host hook or approved from the Pain Inbox (no `submit_pain` tool row) were refused on their first patrol attempt and parked unrecoverable. They now recover through the session PD's own capture bound them to; transcript reading admits every Owner turn of a long session; backfill recovers an Owner turn missed in the middle of a session and a message the host recorded twice; assistant chunks already contained in a captured reply are no longer re-inserted as new evidence (which re-opened completed diagnosis families). `pd pain recover-evidence` and the worker event report the recovered Owner turns.
  
  Review hardening of the same paths: a long captured message is matched by its full text (the reader returns every message live capture could have inlined uncut) and is no longer re-inserted as a copy; an assistant chunk counts as present only inside the reply of its own host run, so an independent reply — a later one, or one that merely repeats earlier text — keeps its own row and point in time; session turn lists present a recovered mid-session turn in event order; an unreadable store is retried on the next patrol cycle instead of being parked as a permanent verdict; and recovery no longer writes evidence behind a running diagnosis — it is deferred to the next cycle, and when a diagnosis wins the race for the family after evidence landed, a durable reopen request makes the next patrol cycle re-open the family over the recovered evidence. The patrol serves pending requests before every other pain, and recovery honors such a request before it resolves the session binding — a binding that has become unreadable on a later cycle no longer ends the request unfulfilled, and a request whose family is still in flight waits instead of being refused. The recovery ledger itself is written under the same cross-process lock the Principle Ledger uses, so a patrol bookkeeping write can no longer lose a reopen request the CLI just wrote. A message event without a timestamp of its own takes its time from the row (epoch milliseconds), so a recovered mid-session turn keeps its place in the evidence timeline; and with several agent stores the completeness probe asks every store for the session instead of taking the first store's zero for an answer.
- 3ae53e5: Open saved console revisions in the version-checked reviewer, show both versions up front, and avoid recommending approval when the original incident has not been verified.
- c1e29d1: 在宽屏上并排呈现复盘原话和待决定的原则，放大关键文字；手机和普通桌面继续使用单栏阅读。
- 68aa328: Sync the console release-lock for the @radix-ui/react-dialog 1.3.4 bump (PR #3061): the dependabot bump updated the root lockfile and the pd-console manifest, but the per-component release-lock still resolved react-dialog 1.3.3 and was missing its transitive deps (@radix-ui/react-compose-refs, @radix-ui/react-context, @radix-ui/react-dismissable-layer, @radix-ui/react-focus-guards), so the packaged-install smoke `npm ci` failed. Regenerated the console lock from the payload-shaped manifest; the change is confined to the radix-ui subtree plus the autoprefixer spec-sync.
- 0c6fd3b: 重新查看“先放着”的内容再返回，今天已做的决定和暂放数量不再被重置。
- 86fcc90: chore(deps): sync typebox to 1.4.9 across release-locks
  
  Dependabot bumped typebox to ^1.4.9 in create-principles-disciple and
  principles-core, but the pre-generated component release locks still
  pinned typebox@1.4.8, which broke `npm ci` in the packaged-install
  smoke test. This regenerates the pinned typebox entries (version,
  resolved URL, integrity) in all eight release-locks so they satisfy
  the ^1.4.9 range declared by both packages.

## 1.160.12

### Patch Changes

- 5ed9d00: The bundled PD Web console now lets owners revisit one correction from Today, compare the proposed wording with its source, and decide on the exact version they reviewed. The existing workbench stays available. Owner-requested history distinguishes replaced and manually deactivated prompts without showing their text in the general list.

## 1.160.11

### Patch Changes

- 913094e: Wire OpenClaw turn_end policy evaluation and pushback delivery, including structured Code Mode write recognition, activation admission for turn-end-capable host contracts, ledgered shadow/live outcomes, dedupe and daily caps.

## 1.160.10

### Patch Changes

- 638a1cb: Add core support for the OpenClaw turn_end policy evaluation point, conservative turn.hasWrites fact analysis, pushback enforcement semantics, matrix/replay support, and the P-13 pushback renderer. No live delivery path is wired in this change.

## 1.160.9

### Patch Changes

- 4542202: Recognize positively identifiable git commit and push invocations in Windows/PowerShell command text that the POSIX structural parser reports as unparsed, while preserving unknown rather than empty classification when no positive proof exists.

## 1.160.8

### Patch Changes

- e124ed9: Approving a RulePolicy into shadow now records the Owner's digest-binding decision in the same transaction as the activation, so shadow rules are actually evaluated. Previously the approval path wrote only the activation row; the gate skipped every shadow rule with `policy_digest_unbound`. `pd runtime activation approve` and the Console approve route pass the authenticated Owner identity and refuse (rule approvals only, before any write) when none is registered. `pd activation list --json` now reports `evaluable` and, when false, `reason` for each rule activation.

## 1.160.7

### Patch Changes

- 66cf5f4: Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.

## 1.160.6

### Patch Changes

- c4b5667: 为产品版本 2.12.0 重铸安装器 payload 身份戳：main 自 2.11.0 后交付 executable RuleCode 链退役（RulePolicy V2 成为唯一准入）、RulePolicy 生成/晋升/预算多处修复与首个 Console live promotion、forward-observation 真实授权机制（PRI-1343：workspace/host 绑定、时限、可撤回的 bounded pilot 授权，synthetic 与 real 严格隔离）、OpenClaw Code Mode 受治理写入分类修复。Owner 2026-12-12 决策按 minor 发布 2.12.0。兼容下限声明为 2.11.0：本次发布未引入 schema DDL 变化，state.db baseline 004 与 trajectory schema v4 保持不变，2.11.0 工作区数据保持可读；2.11.0 是唯一在用的线上安装版本。新的 installer patch cohort 让签名频道能以 productVersion=2.12.0 发布新的不可变 release 身份。

## 1.160.5

### Patch Changes

- f8a0cc1: Classify a conservatively proven OpenClaw Code Mode single-write helper program as the write it performs so `.principles/modes/` declaration and waiver-reason writes can use the existing policy exemption. Also let one literal Code Mode exec helper call carry an installer-trusted `pd mode declare`/`pd mode waive` command into the existing recovery-control recognition. Unrecognized wrappers remain execute actions, aliases, dynamic commands, composite writes and shell structure are not exempted, and recognized targets still pass through canonical policy-path validation.

## 1.160.4

### Patch Changes

- 7876f35: Add bounded real forward-observation authorization. Real pilot authorization is workspace- and host-scoped, time-bound, withdrawable, and fail-closed when missing, copied, expired, withdrawn, or mismatched; synthetic fixture authorization remains isolated behind its fixture nonce.

## 1.160.3

### Patch Changes

- 59a53c9: Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.

## 1.160.2

### Patch Changes

- 7e130de: RulePolicy first-live promotion path: shadow evidence is read from the production decision ledger instead of the legacy RuleCode event-log shape, so a RulePolicy that has completed Owner-approved shadow observation can be promoted through the authenticated Console activation route with real applicable-judgment, trigger-rate, unknown-rate and challenger-window evidence. CLI `pd activation promote` now refuses RulePolicy artifacts with `console_promotion_required` and directs the Owner to the Console activation page, while `pd activation approve --json` preserves dispatcher `reason`/`nextAction` diagnostics for invalid artifacts.
- cad5e0a: Improve RulePolicy generation replay evidence, revision feedback, and structured output contracts for redacted host trajectories.

## 1.160.1

### Patch Changes

- 9577f26: 为产品版本 2.11.0 重铸安装器 payload 身份戳：main 自 2.10.0 后交付 RulePolicy 自我改进链（refinement / challenger / communicate）、恢复控制面 shell 语法修复，以及控制台 declaration credibility 与 fact requests 等 Owner 可见能力。Owner 2026-12-09 决策按 minor 发布 2.11.0。兼容下限继续声明为 2.9.0：对 2.9.0 bump 提交 adca25d9c 至本 cohort 的生产 schema diff 取证显示，state.db 仅有附加式对象/列（含 fact_requests）与索引/触发器，trajectory schema 无差异，未引入新的破坏性 DDL；缺少新增 baseline 对象的 schema-004 工作区仍按设计 fail closed，Owner 需在更新后显式运行 `pd runtime init --confirm --rebuild-preserve-data --workspace <dir>` 归档重建并导入兼容行。新的 installer patch cohort 让签名频道能以 productVersion=2.11.0 发布新的不可变 release 身份。

## 1.160.0

### Minor Changes

- cf64c5c: RulePolicy audit fix (R3, audit P0 #6, Owner decision 2026-12-08): OpenClaw is treated as a NO-advisory-channel host.
  
  The OpenClaw `tool_result_persist` reminder delivery only rewrote the persisted session JSONL — the in-memory `state.context.messages` of the same turn never saw the staged reminder, while PD still counted `advisory_delivered` and escalated live `remind` rules to hard `block` (verified against the real OpenClaw host source: agent-loop pushes the unmodified toolResult into the model context; `session-tool-result-guard` only persists the rewritten message). Until OpenClaw provides a truly model-visible non-blocking channel, OpenClaw behaves like WorkBuddy: a live `remind` rule is judged `observe` with the structured `advisory_channel_unavailable` degradation (reason + nextAction), reminders are never counted toward escalation, and `block` enforcement is unaffected. Restore condition: an OpenClaw hook that reaches the model's in-turn context, verified against host source.
  
  The retired delivery path (`policy-advisory` channel, the `tool_result_persist` hook registration, its SDK types and the plugin-surface registry entry) is removed; `rulePolicyHostCapabilities('openclaw').hasAdvisoryChannel` is now `false` so generated rule cards, situation guidance and Console copy state the limitation. Test infrastructure gained a repo-wide `PD_EXPERIMENT_ROOT` injection (shared vitest setup) so no test run can write the real user `~/.pd` (audit finding: an unisolated gate run wrote a degraded-enforcement marker into the real install).

### Patch Changes

- b38b782: RulePolicy audit fixes (PRI-1342, R2 batch): the fixed evaluator case matrix now derives its action kind, freshness base and design-gate resolution from the rule instead of hard-coding write/2026-01-02, so execute-only, agent-only, time-freshAfter and escalate rules can be generated, refined and approved; a rule whose appliesTo names a kind no RuleHost input can carry (communicate, added to the schema vocabulary by #3005) is refused with `policy_kind_not_evaluable:<kind>` by the matrix, generation, refinement and challenger approval instead of passing every fixed case vacuously; rollback idempotency keys include the unique current activation id and the promotion replay verifies the promoted activation is still live, so ping-pong rollbacks can no longer report a false success; the Refiner no-regression gate refuses kill-switch `not(known(...))` triggers on facts no case carries, widened exempt prefixes, appliesTo changes, message edits, obligation weakening, whole-test edits, reserved `label_` test ids and vacuous label-case bypasses; the three host-facing rule texts (messages.why, obligation.label, customChecks question) are sanitized with one shared rule set (NFKC normalization, command/approval/instruction-override detection, angle brackets, format characters); and challenger approval payloads (CLI `pd rule challenger status` and the Console governance panel) now carry the old/new rule diff, the Refiner change summary and single-sided comparison counts.
- 6a719c5: Introduce the `communicate` RulePolicy/canonical-kind vocabulary without opening production RuleHost admission, declare OpenClaw `message`/`progress_card` as communication surfaces, and complete the golden candidate replay oracle with production communication-noise measurement. Activation reliability validation now distinguishes host declaration from current production evaluability so communication-surface rules remain rejected until the oracle-approved routing step opens them.

## 1.159.15

### Patch Changes

- f5fc0fd: SPEC-PD-RULE-POLICY-001 task 30 first part (PRI-1338): add the Console RulePolicy governance surface for activation evidence, strictness, Owner labels, challenger decisions, and rollback using existing backend authorities.

## 1.159.14

### Patch Changes

- 9c07e8c: Republish the installer payload so its bundled runtime cohort is refreshed from the already-published npm artifacts. create-principles-disciple@1.159.13 still bundles @principles/host-runtime 5.5.1 and @principles/pd-cli 4.2.1 even though 5.5.2/4.3.1 are published; production upgrades therefore keep installing the pre-#2989 runtime. No installer behavior change.

## 1.159.13

### Patch Changes

- 5654091: Clean-Slate Wave 2J-3: remove legacy v1 compatibility branches from `EvaluatorRunner` deterministic replay/assembly/out-of-scope attribution and `rule-reliability-validation`.
- bddc08f: chore(deps): bump @earendil-works/pi-ai to 1.8.0 in principles-core and create-principles-disciple.
- 847b5c7: chore(deps): bump typebox to 1.4.7 in principles-core and create-principles-disciple.
- 6d27a95: SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001: worker-automatic pain evidence recovery (Owner directive 2026-12-07 — automation is the product; CLI is for host agents; pains never suspend). The OpenClaw worker cycle now patrols recent pipeline pains BEFORE the target-evidence reconcile: evidence incompleteness is detected from existing data (censored skeleton rows, unbound-but-correlatable submissions), at most one recovery executes per cycle through the single shared recovery authority (extracted into host-runtime `runPainEvidenceRecovery`; the CLI is now a thin wrapper), consent is re-read per attempt (fail-closed), retry budgets persist across worker restarts, and unrecoverable pains go to honest terminal states with structured reasons instead of silent limbo. Capture-blocked writes now emit bounded deduped observability events instead of returning silently.

## 1.159.12

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.
- dd67588: Clean-Slate Wave 2J-1: require v2-only ArtificerRuleOutput (`requiresContextVersion: 2`, `evidenceRefs`, and per-case `ruleContext`) across `@principles/core` schemas, `DefaultArtificerValidator`, and L2 tool contracts.
- 4b71d93: Clean-Slate Wave 2J-2: require `requiresContextVersion: 2` and unconditional v2 seed-rule validation in `RuleHostWriter.canActivate`, and update `proven-channel-baseline` synthetic rule fixtures accordingly.
- 360b662: SPEC-PD-PAIN-EVIDENCE-RECOVERY-001: pain evidence recovery from the authorized host transcript. Adds `pd pain recover-evidence` (dry-run by default, --confirm executes): correlates the pain binding first-party from PD's own tool_calls rows, reads the single correlated session from the OpenClaw transcript store read-only/consent-gated/bounded, completes censored skeleton user turns and inserts missing assistant turns into trajectory.db with per-row audit provenance, writes the binding into the pain payload, and re-opens terminal diagnosis families through the CR-06 reopen authority. Reverses the SPEC TD section-1.3 absolute prohibition as deliberate posture change under the zero-config authorization model (Owner directive 2026-12-07).

## 1.159.11

### Patch Changes

- f92d717: Clean-Slate Wave 2E: retire the graduated `principle_governance_projection_v2` and `governance_experience_v1` feature flags (removing their 403 gates on Console governance/owner-decision endpoints, removing them from `namingPolicy.frozenWireLiterals`, and deleting the legacy `!experienceMode` FocusPage queue UI while keeping `/api/governance/queue` for DebtPage).
- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 9c727c7: Clean-Slate Wave 2G: retire the graduated `evaluator_artificer_repair_loop` and `diagnostician_core_grounding` feature flags so evaluator repair loop wiring and diagnostician core axiom grounding run unconditionally.
- d60bd6b: Clean-Slate Wave 2H: retire the graduated `failed_tasks_observability` and `failed_task_recovery_console` Console feature flags so failed-task inspection, pipeline health, and Owner task recovery are unconditionally available.
- 181442e: PRI-1338 task 22: add the shared RulePolicy artifact envelope and P-8 rule-card contract, route evaluator/owner approval review for policy artifacts through deterministic generation evidence while preserving legacy implementationCode artifacts, rerun policy tests and the fixed case matrix during rule activation, and surface policy shadow-evidence shape mismatch explicitly instead of as zero observations.
- 463b762: SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.

## 1.159.10

### Patch Changes

- 49bb2c5: 为产品版本 2.10.0 重铸安装器 payload 身份戳：main 自 2.9.0 后交付 RulePolicyV2 / mode surface 与 Clean-Slate 清理。Owner 2026-12-07 决策通过控制台普通更新发布本版，并将 dataSchemaForwardReadableFrom 声明为 2.9.0；已初始化的 schema-004 工作区若缺少 mode_declarations / policy tables，运行时仍按设计 fail closed，Owner 需在更新后显式运行 `pd runtime init --confirm --rebuild-preserve-data --workspace <dir>` 归档重建并导入兼容行。新的 installer patch cohort 让签名频道能以 productVersion=2.10.0 发布新的不可变 release 身份。

## 1.159.9

### Patch Changes

- 7604e23: Clean-Slate Wave 2D: retire the graduated `principle_receipt_block_copy` and `diagnostician_llm_degradation` feature flags (graduated default-on since PRI-571 / 2026-08-24). OpenClaw RuleHost gate blocks now unconditionally render enriched principle-attribution receipt copy (falling back to generic copy with an rc-9 warning only when metadata is unresolved), and `BasePeerRunner` unconditionally applies ADR-0019 rate-limit graceful degradation when `effectiveConfig` is provided.

## 1.159.8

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
- 617e12f: Retire OpenClaw-only legacy static prompt injection. The prompt hook now injects only validated Runtime behavior directives, plus INTENT.md when Intent Engineering is explicitly enabled; HEARTBEAT.md, THINKING_OS.md, the fixed governance header, and static core-principle blocks no longer enter the host prompt. Deprecated workspace config keys remain parseable for compatibility, fresh installs no longer ship the retired templates, and installer workspace detection now treats PRINCIPLES.md as the current principles marker while retaining the read-only legacy THINKING_OS.md probe. The @principles/core patch carries only source-comment/test-description corrections around the frozen core-principle registry; it does not change exports, registry data, or runtime semantics.
- 191e788: Keep RuleContextV2 history available when a Codex or WorkBuddy row has outcome `unknown`, and add a session-wide lower bound of distinct written project paths (`facts.sessionWriteTargets`) to the Codex, WorkBuddy and OpenClaw rule contexts. Tool-call parameters are now converged against the host project directory, so new trajectory rows store project-internal targets as project-relative paths instead of `<path:basename>`. Adds the `@principles/core/runtime/internalization/rule-policy-paths` subpath and the host-runtime `session-write-targets` and `rule-policy-host-defaults` subpaths. No schema change and no backfill of existing rows.
- cafca15: Add the SPEC-PD-RULE-POLICY-001 phase 3 gate enforcement. `@principles/core` gains the RulePolicyV2 artifact and validator, the rule expression language with three-valued evaluation, the fact catalog and command classifier, the policy evaluator (obligations, enforcement levels, escalation from reminder to block, waivers), the policy message renderers, and an append-only decision ledger (`policy_decisions`, `policy_session_counters`, label tables) in the `state.db` baseline, plus the `rule-policy-facts` and `rule-policy-gate` subpaths. `RuleHostInput` carries `action.targetPaths` and `action.commandClasses`. `@principles/host-runtime` evaluates an Owner-activated RulePolicyV2 inside the production RuleHost gate in-process (no RuleCode subprocess), reads the enforcement from the activation decision (`enforcement_json`), verifies the approved artifact digest, keeps shadow and challenger policies out of the live decision, and writes one ledger row per judgment; it adds the fact assembler, mode-state facts and advisory delivery. `@principles/pd-cli` enforces the Owner-decided waiver quota in `pd mode waive`. Codex delivers reminders as PreToolUse `additionalContext`, OpenClaw through `tool_result_persist`; WorkBuddy has no advisory channel yet and degrades a reminder to observe with a recorded reason. The `openclaw-plugin` `rulehost-evidence` satellite size budget is rebaselined. Existing workspaces whose `004` database predates these tables fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which recreates the current baseline and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- ef18c06: Add the SPEC-PD-RULE-POLICY-001 phase 2 mode surface. `@principles/core` gains the cognitive-act registry with verbatim prompts and output validators, mode declaration validators, and an append-only `mode_declarations` table in the `state.db` baseline and the new `@principles/core/runtime/internalization/rule-policy-modes` subpath. `@principles/host-runtime` gains the `rule-policy-paths-fs` subpath. `@principles/pd-cli` gains `pd mode declare|waive|show`. `mode_declare` and `mode_waive` become registered recovery control surfaces; the `pd` command recognizer accepts only an absolute executable path supplied through `trustedPdBinaries` (bare `pd` is not trusted), and the host-runtime recovery probe reports the two new capabilities, and the console activations model (shipped inside create-principles-disciple) lists them. The built-in exemption for rule-policy write targets moves to `.principles/modes/`. Existing `004` workspaces are not migrated automatically: they fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which archives the old database, recreates the current baseline, and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- dc21e86: Share the OpenClaw signal rate-limit and discovery-budget state machine through `@principles/host-runtime` and route OpenClaw Stage-2 classifier construction through the shared host-runtime factory without changing plugin behavior.
- Updated dependencies [7ffd381]
  - @principles/install-layout@0.12.1

## 1.159.7

### Patch Changes

- fcf2e12: OpenClaw now reads tool-observation risk paths from the workspace's `.pd/config.yaml` (`profile.risk_paths`). The plugin and installer no longer ship or initialize `.principles/PROFILE.json` or its schema. If you want to keep settings from that legacy file, migrate the supported settings manually. `pd config doctor` detects the old file and shows the migration step without editing or deleting it.
- 10f729f: Stop shipping retired OpenClaw dictionary, workboard, decision-policy, archived thinking and OKR templates. Keep the active principle and thinking scaffolds and localized host templates, without changing existing workspace files.
- d631b67: Retire the OpenClaw-only `.state/pain_settings.json` config and template. Trajectory storage uses the runtime defaults, and the session loop detector uses an 8,000-token input threshold (the retired template used 4,000). No YAML keys are added for these internal values. `pd config doctor` reports an existing legacy file without modifying it; no migration is required.

## 1.159.6

### Patch Changes

- 9ec6c8a: Add Pain Inbox reminders in PD Console for OpenClaw, Codex and WorkBuddy. Defer a candidate for 24 hours, 3 days or 7 days, or restore it early. Reminders reuse the existing workspace database without changing either source table.

## 1.159.5

### Patch Changes

- ae8729b: Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.
  
  Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.
  
  Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.
- ed9a1d6: Share correction keyword learning, health tracking, and the observer optimization cycle while preserving OpenClaw's existing schedule, configuration, and workspace data.

## 1.159.4

### Patch Changes

- f6f8f14: Retire the remaining OpenClaw chat slash commands and their aliases, the unused legacy storage and pain dictionary, and the experimental PRI-1150 post-assembly observer. The live prompt, rule, and pain paths are unchanged. Use the PD Console or CLI for operator workflows, and the `pd-pain-signal` skill with the configured MCP tool for authorized in-chat corrections.

## 1.159.3

### Patch Changes

- f0ff30f: Remove the unused OpenClaw training-state adapter. Keep the core-principle seed on the canonical ledger; opening or seeding a workspace with existing principles does not rewrite historical training records.
- 325a9b1: Retire the unused Phase 15 OpenClaw lifecycle adapter and stop exporting the write-only workspace hygiene statistics. Existing files are not migrated or wiped. Tool-call evidence, manual Pain, trajectory persistence, and shared lifecycle and observability contracts are unchanged.
- 58776b1: Retire the PD 1.0 OpenClaw reducer, legacy compile command, compiler and reflection collector. Keep manual Pain evidence, the current diagnostic service, and RuleHost and prompt activation on their existing paths. Migrate the developer harness and pipeline checks to the current authority.

## 1.159.2

### Patch Changes

- 48bdb38: Retire the install-layout compatibility twin and the WorkBuddy legacy user-level MCP migration path. The installer now consumes `mcpServerDir` / `getMcpServerEntry` directly from `@principles/install-layout`, and the plugin-bundled MCP binding is the single current WorkBuddy MCP source.
- 48d9593: Use persisted human-review context as the sole source of Evaluator and Rollout Owner verdict authority. Context-free tasks remain recoverable without inferring a verdict from repair history. Remove the unused legacy reason codes and review projection marker, and use only the persisted Dreamer seed candidate for Scribe identity. No task-state migration, stage or topology change.
- a9e77ec: Retire the complete retired-RuleCode compatibility-scan chain under the Clean-Slate contract. RuleCode validation keeps its executable-text masking internally, but the legacy contract scanner, activation compatibility read model, hidden `pd runtime compatibility-scan` command, Console scan endpoint/display, host-runtime retired-symbol backstop, and installer upgrade preflight/visibility plumbing are removed as one current-path cleanup. Normal RuleHost admission evidence gates, live gate evaluation, and circuit behavior are unchanged.
- a8d4d29: Retire the legacy target-evidence boolean-probe compatibility path under the Clean-Slate contract. Waiting target-evidence reconciliation now requires the structured exact-turn reader, the invalid-ready legacy sweep/cursor and picker guard are removed, and receipt replay re-admission is limited to current waiting/unset recovery states. Codex, OpenClaw, and WorkBuddy workers already wire their structured host evidence readers and source-material authorization ports.
- 3a813b7: Show pending Pain Inbox candidates in Console and use their canonical Inbox IDs for Owner actions. The server API and stored records have not changed.
  
  Show the actual outcome when stale approvals expire, lose source consent, or are already in progress; only a confirmed, queued diagnosis offers a progress link.
- ef68686: Prepare the canonical install-layout's runtime dependencies during npm-distributed installation before the ReleaseManager authority import probe, preventing fresh-install rollback when `better-sqlite3` is missing.
- 3e3e03c: Make the Windows legacy-worker process scan tolerant of short-lived node processes that exit during enumeration. The scan now distinguishes proven-exited empty-command rows from live processes whose command line is genuinely unreadable; the latter remain fail-closed, preserving the Service Host ownership safety gate.
- a2c9a29: Remove eleven legacy OpenClaw slash commands. Use `pd health --json` for health checks, `pd console open` for governance and evidence review, and the session-bound `pd_submit_pain` MCP tool (with explicit Owner authorization) to record a correction. OpenClaw's init, bootstrap, research and help commands and their aliases remain available. Refresh the OpenClaw operator skills bundled by the installer.

## 1.159.1

### Patch Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.
- adca25d: 为产品版本 2.9.0 重铸安装器 payload 身份戳：Owner 2026-12-04 决策将 pain-detection R1–R5 及当前 main 的 Clean-Slate 状态作为明确的 breaking release 发布，不提供向下兼容或产品化迁移。新的 installer patch cohort 让签名频道能以 productVersion=2.9.0 与 dataSchemaForwardReadableFrom=2.9.0 发布新的不可变 release 身份，旧版安装会被普通更新守卫明确拒绝，而不是在 schema 不兼容后被静默降级。

## 1.159.0

### Minor Changes

- 0e015f6: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R1: flip the four existing pain perception feature flags to default-on (zero new flags), add shared exclusive file locking and `grantConsentIfAbsent` to the v3 conversation-ingestion consent ledger (preserving W1 fail-closed WorkBuddy consent), add `Stage2ContextHydrator` for Codex/WorkBuddy Gate 3 context hydration, and add Console `/api/config/pain-perception` control and consent endpoints.
- ee7602f: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R2: add `inbox_candidate` verdict to Stage-2 confidence gate (`[0.45, required)`), route OpenClaw (`signal_confirmations`) and Codex/WorkBuddy (`governance_signal_admissions`) mid-confidence candidates into the unified Pain Inbox service with W3 CAS approval state machine and OpenClaw GSA marker bridge, enforce W4 explicit `source_revoked` terminal sweep, and expose `/api/pain-inbox` Console APIs.
- 7e61ea5: feat(pain-detection): implement R3 host-deduplicated 7d Pain perception flow status API, Console Pain Inbox UI, 3-host health & consent controls, and i18n

### Patch Changes

- e10536e: Retire disconnected or superseded internals across the OpenClaw plugin, the packaged installer update seam, and pd-cli: the plugin-local prompt activation reader duplicate and one-off measurement harness, the orphaned Console update-pipeline protectors, and four never-wired SPEC update decision modules superseded by the ADR-0024 journal-truth architecture. `pd version` now derives the last update transaction from the ReleaseManager transaction journals instead of a stream no production path ever wrote. Registered host hooks, Console APIs, CLI surfaces, installer runtime behavior, and data schemas are unchanged.
- d0d5fc2: Retire dead V1 empathy keyword matcher (`empathy-keyword-matching`, `empathy-types`, `empathy-keyword-matcher`), stop initializing unused `empathy_keywords.json`, and remove the retired `/pd-rollback` command, `/pd-status empathy` legacy inspection surface, hidden natural-language empathy rollback control path, and dead empathy event stats/types. Automatic pain/correction perception across all three hosts continues to run on the unified `SignalCollector` / `CorrectionKeywordStore` / Stage-2 classifier pipeline.
- 0433ea2: Modularize the installer implementation into responsibility modules without changing the public installer import paths, export surface, or intended runtime behavior; review-driven hardening also corrects local POSIX shim quoting and keeps the npm pack destination out of shell-visible argv.
- 64e8cc5: Remove unused Console UI components from the packaged Console. Active navigation, theme and language controls, and Console APIs are unchanged.
- 60d145f: Remove disconnected OpenClaw and packaged Console internals. The registered host hooks, CLI and Console interfaces, durable enforcement diagnostics, and data schemas are unchanged.
- 515338e: Split the WorkBuddy host installer into bounded responsibility modules behind the existing installer entry point. No runtime behavior change: the public import path and export surface are unchanged.

## 1.158.0

### Minor Changes

- 7f84ede: Pipeline convergence connection fixes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Steps 1–3):
  
  - Focus Dreamer exploration on the seeded candidate's persisted `sourceRecommendation` with observable degradation when absent.
  - Surface read-only shadow association suggestions (`diagnostician-association-shadow.ts`, `authorizesGeneration: false`) in PD Console rule-binding review without automatic writes.
  - Wire model-boundary source-material authorization re-verification (`assertArtifactEvidenceAuthorized`) into Dreamer, Philosopher, and Scribe runners and extend `formation-context.ts` + collection layer with deterministic `decisionBoundaryAt` / `visible_at_decision_time` / `post_hoc_owner_clarification` separation.
  - Review remediation (PRI-1332): the Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged or corrupt; the decision boundary is derived only from authenticated host-trajectory sources (never the diagnostician's own run records); only a credibly Owner-authored correction is a post-hoc Owner clarification; evidence time is never guessed from an identifier and stays unknown without a server-recorded classification.

### Patch Changes

- 573e368: Split the PD Console runtime validators (`src/ui/utils/validators.ts`, 5,394 lines) into one module per business domain under `src/ui/utils/validators/`, behind a thin re-export barrel. Pure structural change: every validator moved verbatim, no validation rule changed, and consumers keep importing from `utils/validators.js`.

## 1.157.9

### Patch Changes

- 49ca316: Propagate the Clean-Slate Phase 3A retirement semantics through host installers, runtime workers, health commands, and successor enqueueing.

## 1.157.8

### Patch Changes

- 3d0034c: Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
- 3e69d97: PRI-1326 RuleCode evidence-compatibility remediation: fail-closed activation admission gate for the PRI-1324 evidence semantics (raw normalizedPath identity, paramsSummary fallback target proof, unverified call identity, hidden context reads), read-only evidence classification of validated rule artifacts in the compatibility read model (active AND historical; incomplete never masks as clean), operator-facing evidence section in `pd runtime compatibility-scan` and the console activation page, evidence-aware target-evidence adversarial replay matrix, and deterministic template path matching now gated on structured_path targetEvidence. Activation/promotion flow unchanged otherwise; no migration, no approval rewrite, no Shadow/Live expansion.

## 1.157.7

### Patch Changes

- 4204758: Fix OpenClaw fresh-install Service Host provisioning so missing plugin config is initialized, host-tool declarations are written before readiness validation, and DeepSeek defaults resolve to a catalog-supported model.

## 1.157.6

### Patch Changes

- 5f4952c: Update archived documentation references embedded in source comments, test fixtures, feature-flag descriptions, and operator-facing next-action text after legacy specs and fix reports moved under docs/archive.
- b1b59eb: Reconcile the console release lock for the lucide-react dependency bump: the self-contained installer payload now resolves lucide-react 1.84.x (satisfying ^1.82.0) instead of the stale 1.78.0 entry that broke release staging.
- 0906c31: Keep malformed direct-path fallbacks reachable and align recovery composition probes with conservative history-completeness facts.
- 75f7541: Improve installation status clarity, Pain authorization visibility, and read-only service execution observability while preserving existing safety gates and runtime behavior.

## 1.157.5

### Patch Changes

- 316a743: Preserve unproven call-identity and target-attribution evidence in RuleContext v2 instead of collapsing it into unsafe deterministic retry/target decisions.

## 1.157.4

### Patch Changes

- 1b50814: P0 consent re-audit remediation (Fix-A..H, 2026-11-29). OpenClaw: conversation body capture now requires BOTH the host flag (exactly true) and a granted consent ledger record through one fail-closed authority; the import-time allowConversationAccess auto-grant is removed. pd-cli gains `pd openclaw setup` (--accept/--decline/--show-disclosure) to record/revoke the OpenClaw consent ledger, and decline triggers the immediate source-revocation sweep, whose report now covers the newly swept trajectory turn rows, blob files, signal_confirmations excerpts, and per-host skipped steps (host-runtime Fix-E r2: file-first blob deletion, containment-checked refs, NOT NULL-safe assistant purge). Installer: legacy-worker process scan retries three times with a 60s PowerShell timeout, tokenizes command lines per Windows argv quoting rules before the bounded-marker check, recognizes --once/--status/--readiness as bounded invocations, persists scan evidence on pending provisioning records, and keeps an injected process-table failure fail-closed. Diagnostician pipeline (core): the one-shot stage budget is clamped to the remaining parent budget, and the router stage receives its own 1.5× budget with the parent budget re-derived as the sum of stage needs — fixing the deterministic router under-timeout observed in the 2026-11-29 real-pipeline acceptance.

## 1.157.3

### Patch Changes

- 86c5662: 为产品版本 2.8.14 重铸安装器 payload 身份戳：2.8.13 的签名频道发布（seq-48）已将 data_schema_forward_readable_from 定格为 2.8.12，而 release 身份不可变使 floor 修正无法就地重做；持有 2.8.11 的安装因此无法跨边界普通更新。经对安装构建提交（5e3b8d53）至 main 全范围取证：零破坏性 DDL、迁移链纯附加，2.8.11 数据对新版本可读有证据保障。需要一个新的 patch cohort 让签名频道能以新的 release 身份发出 floor=2.8.11 的兼容声明。

## 1.157.2

### Patch Changes

- b75e56f: 为产品版本 2.8.13 重铸安装器 payload 身份戳：main 自 2.8.12（#2794）以来累积 21 个提交（PRI-1299 生命周期统一各阶段、Pipeline Spine 2A/2B、#2810 退役 Companion 后台运行时改为 Service Host 唯一后台），已装 2.8.12 的运行时按"不高于已装版本则禁止升级"规则收不到本批内容；需要一个新的 patch cohort 让签名频道能以 `product_version=auto` 发出 2.8.13。

## 1.157.1

### Patch Changes

- e302023: PRI-1299 Phase 1: unify evaluator repair task creation behind the core `createRepairTask` authority. host-runtime and pd-cli repair seeders now share the same RepairSuccessorIdentity adjudication, exact payload/channel checks, lineage proof, CAS backfill, atomic insert, and UNIQUE-race re-arbitration instead of maintaining parallel creation implementations. R1/R2 identities remain distinct, same-identity repairs are adopted only when their complete persisted identity matches, malformed or conflicting repairs fail closed, and `repairTaskRole: repair_artificer` records the OD-8 dual-role transition durably rather than relying on implicit `taskKind` inference.

## 1.157.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- 2a5d707: Block deferred Codex/WorkBuddy Service Host provisioning when the legacy consumer cannot be proven quiesced. The installer now records a resumable `legacy_consumer_unproven` pending state instead of running readiness or `provision_fresh_install` without strict quiesce evidence.
- 012adba: Repair task lineage validation + CAS backfill uplifted into `@principles/core` (PRI-1300). The new `validateAndBackfillRepairLineage` (@principles/core `./runtime` export, admitted) is the ONE write-side implementation of repair-lineage verification + missing parent/correlation backfill: it composes the existing `verifyRepairTaskIdentity` read-only authority with the six-precondition snapshot CAS (diagnosticJson + status/attemptCount/maxAttempts/leaseOwner/leaseExpiresAt/leaseGeneration) and returns a structured discriminated union instead of throwing host-shaped errors. The two evaluator repair seeders (host-runtime consumer governance + pd-cli rulehost pipeline runner) and the orchestrator `REOPEN_SOURCE_EVALUATOR` completion branch now share this single implementation — the per-host copies of hydrate + mergePITaskMetadata + full-snapshot CAS that drifted in parallel are deleted. The enumerated external contract is unchanged: host error string literals, throw/return shapes, terminal-status reuse refusal, telemetry/log lines, the CAS precondition set, and the zero-partial-write guarantee on concurrent modification are all preserved and pinned by the existing host/orchestrator suites plus new real-sqlite core tests. One deliberate hardening is review-visible: lineage backfill now replaces only the `pi_metadata` envelope and preserves unrelated root diagnostic keys (for example runner retry/validator evidence) instead of rebuilding the whole `diagnosticJson` document and silently dropping those keys.
- a7a3479: PRI-1301 (SPEC-PD-PIPELINE-SPINE-001 follow-through): executor module separation + rollout revision-target dedup — pure move + deduplication, zero behavior change.
  
  A — `executeSelectedInternalizationTask` and its typed input/output union move verbatim from `internalization-consumer-cycle.ts` into the new host-runtime module `internalization-task-executor.ts`. The consumer cycle keeps task selection/scheduling/per-kind runtime-profile resolution/adapter-L2 routing/preflight/input assembly/successor commit/recovery sweep/reconciliation; the six Peer Runner constructions now live in the executor module alone. The package public API is symbol-for-symbol unchanged — the executor entries re-export from the new module while cycle entries stay sourced from the cycle module (verified: identical export symbol set in dist/index.d.ts; only the internal re-export paths differ). The SPEC §3.5.2 construction-point whitelist guard tracks the new module (sole-constructor pin moved with equal strength, plus a zero-construction contract on the cycle file by non-whitelisting).
  
  B — the rollout reviewer's private `resolveRevisionTarget` copy is deleted; `handleRevisionRouting` now calls the shared `resolveRolloutRevisionTarget` (revision-reopen.ts) through the bound `stateManager.getTask` — the same single source the Owner revise_once route already consumes (owner-resolution-service). The two implementations were verified line-by-line equivalent before removal. Review evidence showed the private runner copy's optional `viaArtifactId` annotation was dead speculative API: git history proves no implementation has assigned it since its introduction (c41e91032), no `viaArtifactId:` object literal exists in any commit, and no production consumer reads the persisted payload field back into routing. The field is therefore not widened into the public shared `RolloutRevisionTarget` contract; the runner now records/passes the rollout task id directly, exactly as the fallback always evaluated. Regression tests pin the observable status quo (`rollout-revision-routing-convergence.test.ts`: exact two-field resolution results; persisted rolloutRevisionPayload.sourceArtifactId === rollout taskId; exact `rollout_revision_routed` telemetry payload; exact `rollout_revision_target_unresolved` payload; cross-route same-target parity) plus a new Owner-route end-to-end revise_once test on a rollout task. Error strings, telemetry events and routing semantics are unchanged; any future correction of the misleading persisted `sourceArtifactId` semantics must update those pins explicitly, never silently.
- Updated dependencies [2a5d707]
  - @principles/install-layout@0.12.0

## 1.156.2

### Patch Changes

- a0a390e: Pipeline Spine Phase 2B/3 (PRI-1293): ONE single-step runner executor and ONE authoritative PeerRunnerKind correlation lineage. `executeSelectedInternalizationTask` (@principles/host-runtime, SPEC-authorized new export, re-exported by the existing consumer-cycle barrel star) extracts in place the six Peer Runner constructions from the consumer cycle and collapses the six hand-rolled branches in `pd runtime internalization run-once`; hosts keep their own entry facts (adapter/L2 routing, Owner-evidence preflight, workspace-scoped evaluator telemetry, gateDeps provenance) as typed discriminated-union inputs, and the scribe/artificer/evaluator ledger identity wiring is assembled once from (workspaceDir, stateManager) instead of three inline copies per entry. `rulehost-pipeline-runner` stays an independent synchronous adversarial operator (whitelisted). Four construction-point whitelists (diagnostician runners, internalization peer runners, PainSignalBridge, PainToPrincipleService) land in architecture-regression with multiline-tolerant scans, positive non-vacuity pins and file:line violation messages.
  
  Phase 3 fail-closes PeerRunnerKind lineage: `resolveAuthoritativeCorrelationId` (core-internal `correlation-lineage.ts`, reached cross-package only through a read-only static on `InternalizationOrchestrator`) walks parentTaskId only (10-edge bound, visited-set cycle detection, dangling-parent refusal), requires chain-wide trimmed correlationId consistency, cross-checks the root dreamer's two independent persisted identities (taskId-derived vs seed candidateId — A/A passes, A/B refuses `conflicting_root_identity_sources`, single-side adopts, both-blind refuses), and never accepts a descendant claim without root-side corroboration. The gate is wired at the single write authorities: commitNextTaskProposal ADVANCE (new structured `lineage_refused` decision — zero successor creation), the reopen core shared by Owner revise_once / rollout needs_revision / repair-complete reopen / revision cascade (structured `lineage_refused:<reason>` refusal before any mutation, historical chains safely backfill the recovered id into the same atomic write), the source-correction CAS reopen, and both evaluator repair seeders (host-runtime governance + pd-cli rulehost), which now persist correlationId + parentTaskId=sourceEvaluatorTaskId on repair tasks so repair chains prove back to their root dreamer and the next evaluator inherits the same id through the existing metadata machinery. DiagnosticianStageKind subtasks keep their parentTaskId + dependencyTaskIds semantics — no correlationId gate. Diagnostician chain behaviors, MVP core-loop invariants, deterministic repair ids, causeId idempotency and lease/recovery mechanics are unchanged and pinned by the existing suites plus new unit/integration/parity tests (12 mandated lineage cases through real stores).

## 1.156.1

### Patch Changes

- e4f4337: PRI-1276 (B2) — OpenClaw 正常入口身份与回执兜底
  
  - Core：`recoverTaskIdentityFromReceipt` 的 `hostKind` 联合类型纳入 `'openclaw'`（共享 CAS 恢复权威，OpenClaw 指定回执领地 `host_session_claim_empty` 已在既有白名单）。
  - openclaw-plugin：新增 `after_tool_call` 结构化回执兜底（`hooks/pain-receipt-fallback.ts`）。真实探针确认的 OpenClaw 自有 envelope（单层编码 + `details.mcpServer` 交叉验证 + 精确工具名门 `pd-recall__pd_submit_pain`），身份取事件 ctx `sessionId` 与执行上下文 `toolCallId`；按事件重读 `host_identity_minimal_metadata` 授权；fail-open + 单行 ids-only 结构化诊断；经 Core CAS 恢复原 Task，不产生第二条 Pain/Task。
  - `PluginHookAfterToolCallEvent` 本地镜像补齐宿主真实字段（`params`/`runId`/`toolCallId`）。
  - pd-mcp-server：MCP 写入超时的 reconciled/submitted 与 `submit_unconfirmed` 回执保留原请求已判定的 `sessionAssociation`；缺失 association 的回执仍 fail-closed，`submit_unconfirmed` 仍需精确 ID 读回。
  - 真实隔离安装 E2E（OpenClaw 2026.11.5）：场景 B（缺失 `_meta` → 合法 unbound → 事件回执 → CAS 恢复原 Task，SQLite 读回证据）与场景 D（授权关闭 → 零身份持久化 + blocked_by_consent 处置）PASS。安装版 runtime materializer 尚无 `_meta` 生产者（无插件可达扩展点），宿主级主路径标注不支持；上游补丁卡见 `docs/reports/PRI1276_OPENCLAW_HOST_IDENTITY_AUDIT_20261125.md` §10。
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
- Updated dependencies [ce6049a]
  - @principles/install-layout@0.11.1

## 1.156.0

### Minor Changes

- c895c64: Service Host Phase 5 — the PD-owned Service Host is the fresh-install default
  background lifecycle owner.
  
  - install-layout: new `provision_fresh_install` ownership transition
    (legacy_owned with NO record → service_host_owned in one CAS write,
    generation 1). It refuses without `freshInstall=true` and refuses any
    workspace that already carries an ownership record, so upgrades keep using
    the quiescing `begin_handover` sequence. Service-Host-only manifests
    (`hosts: []` + declared workspaces) are now valid; an empty manifest with
    neither stays structural damage.
  - create-principles-disciple: `--host` has no default (no silent OpenClaw);
    `none` installs no host adapter. Fresh installs default to registering AND
    enabling the user-level OS scheduler, then provision the ACTUAL bound host
    workspaces into Service Host ownership (active-release no-consume readiness →
    CAS → first real managed cycle → `<pdHome>/service/install-provisioning.json`
    evidence). A failed/deferred attempt records a PER-WORKSPACE pending entry
    (`<pdHome>/service/pending-provisioning.json`), so `--host all` keeps every
    deferred workspace resumable; each entry persists the REAL resolved directory
    (a re-pointed symlink cannot claim a new target later); a later explicit
    `--enable-service-host` install verifies each workspace's CURRENT host
    binding, probes that host, and refuses to flip while a legacy OpenClaw
    Gateway may still consume it.
    Historical installs never wrote a pending entry and are never resumed
    implicitly. `--yes` accepts the recommended default, `--json`/
    `--non-interactive` without consent reports `consent_required` instead of
    creating a trigger, `--no-service-host` opts out, and upgrades keep
    refresh-if-registered. Refreshing an installed host reads its real binding
    (Codex plugin-data / payload copy) and reuses that workspace instead of this
    run's target; the console update resolves a legal empty `hosts` record to
    `none`; the interactive install mode is recommended from the FINAL workspace
    directory, never from another default.
  - pd-cli: `pd service run-once --trigger installer` records the fresh-install
    first cycle; `pd service status` exposes `hostBindingState`
    (`bound` / `waiting_for_host_binding`) so a Service-Host-only workspace is
    truthful instead of implying a worker that does not exist.

### Patch Changes

- 46494e3: The Console update routes (`/api/update/check`, `/api/update/apply-full`) no
  longer hold the server's event loop while the readiness gate re-hashes the
  deployed bootstrap executor. The gate gains an async factory
  (`createReleaseManagerAuthorityAsync`, exported through the `./update-console`
  seam) that reads the executor tree without blocking; both factories run one
  readiness rule. The Console prefers the async factory and falls back to the
  synchronous one against an older deployed release-manager (an update swaps
  runtime components one by one). The synchronous factory and the bootstrap
  executor are unchanged.
  
  The Update page no longer waits for the network-bound version check before it
  renders: history and recovery show immediately, the check reports in place
  (with its reason when it fails, and with an explanation when it runs long), a
  finished update's result stays on screen while data re-reads, the pre-update
  status is not carried past the update, and transaction polls never stack.
  
  An update in progress is narrated instead of looking stuck. The update
  executor reports where it is — downloading (with bytes received, a rate and a
  time left), verifying, deploying, finishing — through an observational
  progress sidecar beside the transaction journal (never an authority: it is
  removed when the transaction ends, and a stale or malformed one reads as
  "unknown"). The page shows the stage, a progress number and the elapsed time,
  and reads `readTransactionProgress` only when the deployed release-manager
  exports it.
  
  An update no longer starts a second console. The installer's run mode gains
  `launchConsole`; the update executor turns it off, so no `pd console open`
  runs beside the console the update was asked from and no welcome tab opens.
  A fresh install keeps opening the console in the browser.
  
  A console hands itself over to the release an update just activated: it
  watches `<pdHome>/active.json` (written after the transaction reached
  `confirmed`), starts a successor from the installed code on the same port,
  and exits once the successor answers. It never leaves the port unserved — the
  predecessor stops accepting only after the successor exists and takes the
  port back if the successor never comes up. Two consoles do not hand
  thems over: one the Companion launched (`PD_INVOCATION_SOURCE=companion` —
  the Companion relaunches the console it owns) and one that does not run from
  the installed runtime (its successor would be the same code).
  `PD_CONSOLE_RELEASE_HANDOVER=off` disables the watch. The transaction
  endpoint reports the answering `serverPid` and `handover` (`console`,
  `companion` or `manual`); the page reloads into the successor, waits for the
  Companion on its own beat, or asks for a restart when nobody switches.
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
- 0e96c58: Bump fs-extra from 11.4.0 to 11.4.1 in the installer runtime dependencies (dependabot PR #2781).
- 51d3fce: Dependency bump: tailwindcss 4.3.3 -> 4.3.5 for the bundled @principles/pd-console UI; console release-lock re-synced to keep staged reproduction reproducible (dependabot PR #2785).
- d9c3051: Bump @earendil-works/pi-ai from 1.4.0 to 1.6.0 in the installer runtime dependencies (dependabot PR #2786).
- 500c199: Bump @earendil-works/pi-agent-core from 1.2.0 to 1.6.0 in the installer runtime dependencies (dependabot PR #2787).
- bdccc28: Bump ora from 9.4.1 to 10.0.0 in the installer runtime dependencies (dependabot PR #2788).
- b99dc3d: Pipeline Spine Phase 1 (PRI-1291): fix the three verified pipeline breaks. D1 — `PainToPrincipleServiceOptions` is now a discriminated union on `asyncMode` (sync mode requires `sourceMaterialAuthorization` + `trajectoryTurnReader`), the sync bridge call forwards the authorization, and the three sync entry points (pd pain record --wait, OpenClaw hook, OpenClaw /pd-pain command) wire the workspace consent-ledger authorization and trajectory reader. D2 — `deviationAnchorToPainAnchor` single-tracks the anchor: the ingress/bridge write side derives the canonical `anchor`, the assembler recovers historical `deviationAnchor` rows and surfaces malformed ones in ambiguityNotes. D4 — `pd candidate internalize` gains the authority gate (dedup-first ordering, raw-kind validation, admission-document fail-closed, seed suppression, rule seeding window preserved) and both automatic seed entries (`diagnose`, PainSignalBridge) refuse invalid RAW kinds with zero seeding; `validateRecommendationKind` is exported from the runtime barrel with admission records.
  
  Owner recovery and bridge lifecycle: preserve persisted Owner parks during failed automatic retries, and give each production bridge acquisition an explicit release scope. Workspace retirement drains active borrowers and pending constructors before closing SQLite resources.
- 42159cf: 为产品版本 2.8.12 重铸安装器 payload 身份戳：main 上已有多轮 cohort 以 productVersion=2.8.11 发布且 stable 渠道已服务 2.8.11，已装 2.8.11 的运行时按"不高于已装版本则禁止升级"规则收不到本批合并 PR；需要一个新的 patch cohort 让签名频道能以 `product_version=auto` 发出 2.8.12。
- Updated dependencies [db6fb22]
- Updated dependencies [c895c64]
  - @principles/install-layout@0.11.0

## 1.155.3

### Patch Changes

- 35ceb54: Bump tuf-js from 6.0.2 to 6.0.3 in the installer runtime dependencies (dependabot PR #2767).
- ac9a4f6: Bump @inquirer/prompts from 8.7.x to 8.8.x in the installer runtime dependencies (dependabot PR #2768).
- ad018fe: Bump commander from 14.0.3 to 15.1.0 in the installer runtime dependencies (dependabot PR #2769). CLI usage stays on the stable Command/option/action API surface; Node engine floor >=22.12.0 is below the existing project floor.

## 1.155.2

### Patch Changes

- 8b44fbf: pd console open: detect and evict stale console processes that still answer
  /api/health but can no longer serve the UI (deleted entry file or missing
  web bundle). The console health endpoint now reports an instance block
  (pid, serverEntry, webIndexExists); the launcher verifies the reported pid's
  live command line AND its ownership of the listen socket before terminating
  it (fail closed when unverifiable), then binds a healthy console on the
  preferred port. pd health reports the state as stale_running.
- 7357f97: Dependency bump: react-router-dom 7.18.5 -> 7.18.6 for the bundled @principles/pd-console UI; console release-lock re-synced to keep staged  reproducible.
- bfe31e9: Dependency bump: undici 7.x -> ^8.13.0 (runtime dependency of @principles/core and the bundled installer; installer lockfile re-synced to keep  reproducible).
- 86c7a63: Harden internal-package dependency governance: ignore @principles/* in dependabot for the root and installer directories (matching the existing openclaw-plugin rule), add a manifest-vs-lock spec parity gate for the installer lockfile, and re-sync that lockfile to the manifest (install-layout 0.8.2 -> 0.10.0 resolution).

## 1.155.1

### Patch Changes

- e0fc5d6: 为产品版本 2.8.11 重铸安装器 payload 身份戳：#2742 cohort（5f1ace226）在产品版本 bump 落地前已进入发布火车，其 stamp 固定为 2.8.10，已装 2.8.10 的运行时按"不高于已装版本则禁止升级"规则收不到更新；需要一个新的 patch cohort 让签名频道能以 `product_version=auto` 发出 2.8.11。

## 1.155.0

### Minor Changes

- 0102002: PD Service Host Phase 3 (PRI-1281, SPEC-PD-SERVICE-HOST-001 §11 Phase 3 /
  §8.1 / §10, ADR-0020 §11.6): user-level OS Scheduler + the full Service
  Host lifecycle command surface.
  
  pd-cli (minor) — three layers, all inside the existing
  `src/services/service-host/scheduler/` boundary (no new package; TD §11
  independence-plan superseded, ERR-196):
  
  - Scheduler Adapter Contract: ONE five-operation interface
    (install/enable/disable/status/uninstall) with three REAL platform
    implementations behind it — Windows current-user Task Scheduler task
    (PowerShell ScheduledTasks module, JSON protocol, FullyQualifiedErrorId
    classification so an access denial NEVER reads as "not installed"),
    macOS user LaunchAgent (plist + launchctl bootstrap/bootout/enable/
    disable in the caller's own `gui/<uid>` domain), Linux systemd --user
    service+timer (atomic unit writes, honest daemon-reload/bus failures,
    `is-enabled` unreadable ≠ disabled). All user-level: no elevation, no
    Windows Service / LaunchDaemon / root unit, no credentials in any
    registration; install defaults to installed_disabled; every operation
    is idempotent; a same-named registration that does not reference THIS
    install's CLI entry is FOREIGN and fail-closed (never overwritten or
    deleted). Registration identity is derived from the canonical pdHome
    (sha256 prefix) so two installs of one user cannot collide; the
    registered command pins ABSOLUTE node + active-release CLI entry paths
    (`service run-once --json --trigger scheduler --pd-home <dir>`) — no
    PATH, no cwd, no env-derived identity. Interval default 120s (existing
    worker cadence), floor 60s (the real Windows PT1M repetition minimum,
    verified live), adjustable via `--interval-ms`.
  - Managed execution — `pd service run-once --json` (bare) is now the OS
    scheduler entry: the same trusted prefix (identity → install lock →
    active release → manifest → validated claims → discovery) then an
    ownership-based admission matrix (§8.4): ONLY
    `effectiveOwner=service_host` + `service_host_owned` + authorized
    verdict workspaces execute (one bounded real worker cycle per bound
    adapter via the SAME dispatch core as shadow — monotonic per-workspace
    budget, abort-before-every-dispatch, failure isolation); legacy_owned
    workspaces are skipped (legacy owner stays unique);
    handover_preparing / rollback_pending are NEVER consumed; conflicting
    owner projections and unauthorized verdicts are refused per-workspace;
    an unreadable manifest/marker refuses the whole run (never "zero
    workspaces"). Zero service_host_owned workspaces is a LEGAL empty
    completed run (`no_service_host_owned_workspaces`). `--trigger
    manual|scheduler` records the truthful trigger source (login vs
    periodic is deliberately not distinguishable — never fabricated).
    Status stays `pd.service-run-status.v1`, extended additively with a
    `managed` section. `--dry-run` and `--shadow` contracts unchanged.
  - Lifecycle commands — `pd service install|enable|disable|status
    --json|uninstall` (+ `--pd-home` trusted injection on every service
    subcommand): `status` composes the unified read-only contract
    (`pd.service-status.v1`) where every clause comes from its OWN witness
    (OS registration/enabled/interval/OS last-run ← the OS; last run
    outcome/mode/triggerSource ← run-once-status.json; lastProgressAt ←
    the cross-run progress store; workspace owner states ← fresh
    read-only discovery) — registered ≠ enabled ≠ running ≠ completed ≠
    business_progress, proven in disagreeing combinations. Status reads
    start no Worker and write no business data. disable keeps the
    registration and ALL data; uninstall removes ONLY this install's
    registration (Workspace data / .pd/state.db / Ledger / Trajectory /
    evidence untouched).
  
  create-principles-disciple (minor): installer integration through a
  scheduler BRIDGE — the installer never re-implements lifecycle logic; it
  spawns the just-installed CLI (`service … --json --pd-home <trusted>`),
  with a cleaned child env (PD_EXPERIMENT_ROOT / PD_WORKSPACE_DIR
  stripped). Post-commit reconciliation (failures are warnings, never a
  reported install failure — ERR-197): with EXPLICIT consent only
  (`--register-service-host` = register disabled; `--enable-service-host`
  = register + enable; no flag registers NOTHING silently), register or
  register+enable; without consent, upgrades REFRESH-IF-REGISTERED only
  (idempotent re-install preserving the enabled state — never creates a
  registration). Uninstall revokes the scheduler registration BEFORE the
  shared runtime is removed and ONLY when the shared runtime is being
  removed (a host-scoped uninstall keeps it while other hosts still use
  the runtime); a failed revocation is a warning with manual removal
  instructions.
  
  pd-console (rides the create-principles-disciple release above — pd-console
  is a private, never-versioned package): NEW read-only `GET
  /api/service-host/status` — spawns `pd service status --json` (the same
  single implementation); non-GET methods are refused by construction and no
  lifecycle surface exists in the Console (SPEC §7: UI never owns the
  scheduler lifecycle).
  
  Real-platform verification (Windows): full lifecycle against the REAL
  Task Scheduler with an isolated install identity — install→disabled,
  idempotent re-install preserving state, enable, a REAL OS start of the
  registered command (LastRunTime/LastTaskResult observed), disable,
  uninstall, idempotent re-uninstall, zero leftover tasks. This host's
  hardened policy denies unelevated registration; that path is asserted
  live as the honesty contract (structured access-denied, never "not
  installed") and the lifecycle runs through an elevated PowerShell bridge
  documented in the test. macOS LaunchAgent and Linux systemd --user
  adapters are unit-tested against faked command boundaries; real-platform
  acceptance on those platforms is recorded NOT_VERIFIED until run on real
  hosts (task §9.F).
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
- f1bb2fe: WorkBuddy installs are usable out of the box (Owner-requested, 2026-11-22).
  
  `@principles/workbuddy-adapter`: the shipped plugin manifest now declares
  `defaultEnabled: true` instead of `false`. The installer's existing rule is
  unchanged — an explicit boolean already in `settings.json` always wins — so an
  Owner who disabled PD stays disabled, while a fresh install no longer needs a
  manual trip to the plugin manager. Enabling the plugin also loads its bundled
  `.mcp.json`, which is the only path that makes the pd-recall MCP server
  available without a separate trust decision (verified against the engine: the
  `mcp-approvals.json` trust store is consulted only for USER-level
  `~/.workbuddy/mcp.json` entries, never for plugin-declared servers).
  
  `create-principles-disciple`: after a successful install/update commit, a
  LEGACY user-level `pd-recall` entry in `<config>/mcp.json` is removed when —
  and only when — the read-only classifier proves PD ownership from the launcher
  bytes AND the plugin-side replacement is usable (the plugin ended enabled,
  its installed payload declares `pd-recall`, and the launcher binding was
  written). Such an entry is a different MCP origin: it would demand a manual
  trust gesture AND duplicate the plugin's own server in the MCP list, so an
  upgraded machine would still look broken. The cleanup runs post-commit so a
  rolled-back install leaves `mcp.json` byte-identical; a permission-preserving
  byte backup (`mcp.json.pd-legacy-<ts>.bak`) is written first, and the
  replacement is guarded by the snapshot bytes so a concurrent host save is
  refused rather than overwritten. Every other key and server entry is kept —
  the file is rewritten in canonical JSON form. When the substitute is not
  proven (e.g. the Owner's explicit disable was preserved), the legacy entry
  stays and the install reports why instead of enabling the plugin behind the
  Owner's back. A cleanup failure is a warning, never an install failure, and an
  unprovable or foreign same-name entry is still left untouched (Gate 4
  conflict semantics unchanged).
- Updated dependencies [3a3b142]
  - @principles/install-layout@0.10.0

## 1.154.5

### Patch Changes

- 8325751: 为产品版本 2.8.10 重铸安装器 payload 身份戳：#2731 cohort（44eb226）在产品版本 bump 落地前已进入发布火车，其 stamp 固定为 2.8.9，已装 2.8.9 的运行时按"不高于已装版本则禁止升级"规则收不到更新；需要一个新的 patch cohort 让签名频道能以 `product_version=auto` 发出 2.8.10。

## 1.154.4

### Patch Changes

- 2e91fdf: B-class automatic Pain submission authorization + Service Host handover safety (Pain Ingress SPEC §9.6 / Service Host SPEC §8.4).
  
  - New quiet flag `automatic_pain_submission` (default off, per-Workspace `.pd/config.yaml` `features:`) is the independent Owner authorization for automatic_hook Pain submissions — deliberately distinct from `signal_collector` and `internalization_auto_consumer`.
  - Gates: SignalCollectorHost suppresses STRONG routing, Stage-2 LLM enqueue/invocation and batch confirmation while unauthorized; `emitPainDetectedEvent` degrades unauthorized automatic submissions to observation-only; `runPendingDiagnosticianOnce` skips persisted `automatic_hook` candidates; `pd pain retry` refuses `automatic_hook` dead-letter replays.
  - Companion Supervisor reads manifest `backgroundExecutions`: `handover_preparing`/`rollback_pending`/`service_host_owned` forbid legacy worker start/restart (running workers drain+stop; restarts cannot resurrect); stable `legacy_owned` re-allows.
- 2e91fdf: Workspace 归属发现补齐 OpenClaw 自身持久化绑定：`collectHostWorkspaceClaims` 现在同样读取 `<openclawHome>/extensions/principles-disciple/mcp-binding.json`，且只有经 `validateMcpBinding` 全量校验（host/schemaVersion/workspaceDir/runtimeDir/canonical serverEntry）的 binding 才能形成 workspace claim；launcher.cjs 同步同一严格规则与新增 OpenClaw 绑定源。install manifest 新增可选 `backgroundExecution` 所有权记录（state/effectiveOwner/generation/operationId/previousOwner/targetOwner/updatedAt），解析 fail-closed，为 SPEC-PD-SERVICE-HOST-001 §8.4 CAS 所有权契约的 schema 支撑。
- 2e91fdf: Workspace 所有权记录升级为逐 Workspace 独立表达：`InstallManifest.backgroundExecutions` 为以 canonical workspaceDir 为 key 的 `BackgroundExecutionRecord` 映射（替换单数 `backgroundExecution`），含 per-state 语义校验（handover_preparing/rollback_pending 必须 operationId+正确的 previous/target、generation ≥ 1；legacy_owned/service_host_owned 禁止携带交接字段）；旧单记录仅在 `workspaces.length === 1` 时迁移，多 Workspace 歧义 fail-closed；新增 `setInstallManifestBackgroundExecution` 单键写入器。Pain Ingress 收紧 `automatic_hook` 信任边界：已绑定宿主报告的来源必须落在宿主来源词汇表（codex: `codex:*`；workbuddy: `workbuddy:*`；openclaw: `after_tool_call`），不可信来源降级 `observation_only`（`untrusted_automatic_source`），不再产生 LLM/Task。
- 5e30d93: PD Service Host Phase 1 (PRI-1279, SPEC-PD-SERVICE-HOST-001 §11 Phase 1 /
  ADR-0020 §11.6): new `pd service run-once --dry-run [--json]` coordinator with
  the read-only Service Host pipeline — install identity (production-forced with
  PD_EXPERIMENT_ROOT stripping, recorded), two-source workspace discovery over
  the canonical install manifest and validated per-host claims
  (`collectHostWorkspaceClaims` / `findForeignWorkspaceOwner` reused), realpath
  identity dedupe, read-only `backgroundExecutions` owner projection, the
  install-level single-instance run lock (SQLite `BEGIN IMMEDIATE` arbitration
  over `<pdHome>/service/service-run-gate.db` — acquire, PID-verified takeover and
  ownership-checked release all decided inside one transaction; zero-wait
  immediate `already_running`; fully fail-closed on gate/busy errors; release
  reports a structured outcome — released / not_owned / failed_busy /
  failed_unwritable — where unreadable lock files (EACCES/EPERM/EIO) are real
  failures, never misread as released or not_owned),
  and the versioned operational status file under
  `<pdHome>/service/run-once-status.json`. Phase 1 starts no Worker and changes
  no consumer ownership; a run without `--dry-run` refuses
  (`dry_run_required_phase1`).
  
  Placement note (TD §2.1 deviation): the coordinator lives inside pd-cli
  (`src/services/service-host/`) instead of a separate `@principles/service-host`
  package — a new pd-cli workspace dependency would enter the self-contained
  release asset (ERR-196 class) and require payload-component staging, staged
  manifest rewrites and release-lock regeneration that cannot be fully exercised
  outside the release pipeline. Extraction into a dedicated package remains a
  Phase 2 (PRI-1280) decision with its own release-onboarding work.
  
  install-layout (patch): re-export `resolveRealUserHome` — the shared home
  precedence authority — so the coordinator reuses the single identity
  resolution instead of re-deriving it; add the authoritative Active Release
  record parser (`active-release.ts`: `ACTIVE_RELEASE_SCHEMA_VERSION`,
  `ActiveReleaseRecord`, `ActiveReleaseVerdict`, `parseActiveReleaseRecord`,
  `readActiveReleaseRecord`, `activeReleaseRecordPath`) — the single schema
  owner the service-host coordinator validates against (P1 defect fix:
  strict validation replaces lenient any-object parsing).
- Updated dependencies [2e91fdf]
- Updated dependencies [2e91fdf]
- Updated dependencies [5e30d93]
  - @principles/install-layout@0.9.1

## 1.154.3

### Patch Changes

- 0f949b7: Console 语言层收口 + 宽屏适配：`pd health` 的 openclaw 未接入行文案改为 Owner 视角（移除工单号/内部代号，事实不变）；控制台采集健康页的降级原因码与下一步指引按界面语言渲染（未知原文收进"技术详情"折叠），采集健康/控制中心等页面在大视口下多栏舒展（镜像原则库的 91rem 分档）。

## 1.154.2

### Patch Changes

- 2797642: 更新安装改为写入 OpenClaw 声明固定的工作区（`~/.openclaw/principles-disciple.json` 的 `workspace`），而非发起方 Console 当前绑定的工作区。修复三宿主工作区拆分后、Console 绑定到其他宿主工作区（如 Codex pd-workspace）时，apply 透传错误 workspaceDir 触发声明冲突拒绝、更新必败的问题。

## 1.154.1

### Patch Changes

- eabd78a: 为产品版本 2.8.9 重铸安装器 payload 身份戳：#2708 cohort（95de4c633）在产品版本 bump（#2717）落地前已进入发布火车，其 stamp 固定为 2.8.8；需要一个新的 patch cohort 让签名频道能以 `product_version=auto` 发出 2.8.9，使已装运行时经控制台获得更新。

## 1.154.0

### Minor Changes

- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。

### Patch Changes

- d3f3dbb: OKR 旧功能残留清理（与 PR#2698 Principle Context Batch 1+2 零冲突）：删除 openclaw-plugin 的 OKR 周任务死模板种子 `templates/workspace/okr/WEEK_TASKS.json` 与 `TASK_CHANGES.jsonl`（全仓库无任何代码读写，仅 2026-W11 陈旧种子）；删除 `PD_FILES.WEEK_STATE` / path-resolver pathMap `WEEK_STATE` 死标识符（零消费者）；删除 2026-03 OKR 历史测试归档脚本 4 个（docs/archive/tests-2026-03/scripts）；修正架构文档过期 OKR 行（`/pd-manage-okr` 幽灵命令行、"OKR context" 注入描述、tests README 旧话术）。`memory/okr/` 目录名与 `CURRENT_FOCUS.md`（Principle Context 规范载体）不受影响，由 PRI-1269（PR#2698）管辖。
- 95086f9: fix(openclaw-plugin): RuleCode evaluation child now hands its vm context only a JSON string and builds the call input and helpers inside the context, so rule code can no longer reach the child's `process` through `helpers.constructor.constructor`.
- 09cba00: workspace 归属判定纳入宿主正式声明与 payload 绑定（PRI-1247 复验重开）：默认目录之外，`~/.openclaw/principles-disciple.json` 声明的非默认工作区、Codex PLUGIN_DATA 与 WorkBuddy marketplace 的 mcp-binding.json 绑定同样构成归属；launcher/pd-setup/安装器健康检查/`pd health`/Codex 工作区解析复用同一判定（按最终目录身份比较 junction/大小写），错绑在工具可用前被拒，修复 Codex 安装时不再选中他宿主声明的工作区（launcher 三副本随发）。同批：`pd candidate internalize` 写入口复用准入写门并在领取（wakeOnce）拦截未准入旧任务（PRI-1267）；入队写失败返回单一结构化 JSON 回执（PRI-1268）；链路追踪区分候选被拒/待审/已准入/真实存储失败，拒绝场景不再建议注定被拒的 internalize 命令（PRI-1263）。
  
  评审轮整改（2026-11-18）：跨宿主显式安装重定向到 Codex 自有默认工作区时先创建该目录（原先仅 `--host all` 非显式路径创建，重定向写出指向缺失目录的绑定后被自身健康检查判失败）；internalize 准入门自身写失败同样返回结构化 write_failed；`--dry-run` 预览以同一评估语义计算结论但不落盘（预览零写入，cli-4）；复用待审（admitted+awaiting_owner）在链路追踪中优先呈现为待 Owner 审查而非误报账目写失败。
  
  评审二轮整改（2026-11-18）：工作区声明改从宿主实际配置根读取——共享收集器、安装器 fallback 与 pd-setup 归属检查统一改用 `openclawHome`（即 launcher 依 `OPENCLAW_STATE_DIR`/`OPENCLAW_HOME` 解析的同一根），默认根声明在实际根被覆盖时不再被误用，消除"安装器放行、launcher 拒绝"的两侧分歧；Codex 工作区物化限定在本次安装目标或刷新目标含 Codex 的运行，物化失败归入 Codex 自身的安装/刷新结果而不再越过宿主错误隔离中止整体安装（仅安装 OpenClaw 且 Codex 目录不可写的形态已回归覆盖）。
- 8afad8f: 宿主运行与诊断记录三项：父诊断运行记录实际执行 runtime 而非硬编码 openclaw（PRI-1266，历史行读取不变）；worker liveness 记录 lastCycleDriver，`pd codex worker --status` 区分 companion/manual 停滞原因并给出下一步，Companion 停滞转 Owner 通知+托盘，采集降级不阻塞领取钉为回归（PRI-1264）；`pd mcp probe` 对不可验证的同名注册不再拒绝握手（与 PR#2697 安装器姿态对齐，proven foreign 仍拒，PRI-1249 验收补口）。
  
  评审轮整改（2026-11-18）：不可验证注册降级为独立 warning、不再以 first-error 遮蔽后续层（版本不匹配等仍拒绝 probe 放行）；配置性暂停（host.codex 关闭）写入新鲜 paused 心跳，Companion 与 `pd codex worker --status` 不再将有意暂停误报为停滞；托盘新增"worker 周期停滞"持久分区（不复用重启耗尽文案，与 registry 降级去重）。
- 5f2378d: Principle Context Batch 1（PRI-1269，Owner 2026-11-17 授权）：CURRENT_FOCUS 由 Agent 工作记忆文件转型为 Owner 手动维护的 Principle Context 来源文件（只读）。退役 prompt 路径的自动恢复/自动压缩/历史版本注入/工作记忆注入与 compaction 工作记忆写入；`/pd-focus compress` 退役，`status` 改为文件事实（存在性/大小/行数/更新时间），`rollback` 改为原始字节恢复（先备份当前原始字节，不改写换行/BOM、不追加版本或状态文本）；`/pd-init` 改为访谈并输出三节草案（不写文件）；普通 OpenClaw Prompt 启动不再创建 CURRENT_FOCUS.md（模板移除）；`projectFocus` 旧配置保留加载兼容但不再产生任何读取或注入行为（标记 deprecated）。
  
  **Breaking（@principles/core）**：`@principles/core` 根导出与 `@principles/core/prompt-builder` 子路径移除已退役的工作记忆/压缩符号（`compressFocusContent`、`parseWorkingMemorySection`、`workingMemoryToInjection`、`mergeWorkingMemory`、`extractSummary`、`extractMilestones`、`validateCurrentFocus`、`cleanupStaleInfoPure`、`DEFAULT_FOCUS_COMPRESSION_OPTIONS`、`extractDescription`、`extractProblems`、`extractNextActions`、`deduplicateArtifacts` 及类型 `FileArtifact` / `WorkingMemorySnapshot` / `FocusCompressionOptions` / `FocusCompressionResult`）；仅保留 `extractVersion` / `extractDate` 两个展示辅助函数。这些符号随其唯一生产消费者（openclaw-plugin focus 链路）一并退役，无内部调用者残留。
- Updated dependencies [9b63a24]
- Updated dependencies [09cba00]
  - @principles/install-layout@0.9.0

## 1.153.4

### Patch Changes

- 9dd5b01: Improve the Owner Intent console with aligned reading panels, integrated artwork, and browser-local review tracking. Simplify the Principle Debt and Ingestion Health views.
- a5f16f7: WorkBuddy host install no longer deadlocks on an unverifiable same-name `pd-recall` entry (PRI-1249)
  
  A `~/.workbuddy/mcp.json` entry whose ownership cannot be proven (typically a dead absolute `mcp/launcher.cjs` left by an older registration) used to abort the whole WorkBuddy host install at the Gate 4 MCP conflict check. Because `writeWorkbuddyMcpBinding()` runs later in the same method, an already-installed host could then never be re-bound to the new shared runtime: the launcher failed closed with `binding_version_mismatch` and every official remedy re-hit the same gate.
  
  - Only a proven foreign entry (`conflict`) still stops the install. `unverifiable` proceeds, keeps the user's file byte-identical (PD has no writer for it), re-pins `mcp-binding.json` to the installed `@principles/pd-mcp-server` version, and reports the state as a host warning that the installer now prints.
  - `mcp-registration-conflict.test.ts` now applies the documented `WORKBUDDY_CONFIG_DIR` isolation recipe. Without it, `resolveWorkbuddyPaths()` preferred the desktop host's ambient config root over the test's sandbox home, so sandboxed installs wrote the real `~/.workbuddy/mcp.json` — the origin of the stale entry.

## 1.153.3

### Patch Changes

- 9259474: Fix two Codex MCP binding defects:
  
  - PRI-1247: Codex install/update/repair now defaults to Codex's own workspace instead of the OpenClaw-oriented detection result (an explicit `--workspace` still wins). A binding that points at another PD host's owned default workspace is treated as a cross-host misbinding by the launcher, the installer health check and `pd health`; `pd mcp probe` now reports the workspace the binding actually serves and refuses an explicit target the binding does not serve.
  - PRI-1248: the launcher binding is also written to the host-persistent PLUGIN_DATA location, which the launcher and health checks read first. A same-version cache rebuild, a version upgrade through the supported update chain, or a cold start no longer loses the binding; the payload-local copy remains as the legacy fallback (PRI-1183 repair path preserved).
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
- b759f3e: 更新页重设计：更新历史排序/折叠/清理 + 4K 双栏布局（pd-console 承载，随安装器发布）。
  
  - **更新历史最新在上**：页面按事实时间降序渲染（此前按文件追加序，最旧在最上面）；API 文件序契约不变，显示顺序归 UI 所有。
  - **默认只展示最近 5 条**：其余折叠在「显示其余 N 条」 disclosure（aria-expanded）后，≤5 条时不出现开关。
  - **Owner 清理**：新增 `POST /api/update/history/prune?keep=N`（1–50 整数校验，缺省 5）——保留最新 N 条删除其余；删除前滚动备份 `update-history.json.bak-prune`，被删事务 id 记入台账 `update-history-pruned.json`，启动 reconcile 不再复活已清理行；清理窗口同时覆盖曾被 50 条上限挤出文件的更旧 journal（否则重启后列表会长回来）；UI 入口带 AlertDialog 确认与结构化计数 toast，≤5 条时禁用。`~/.pd/transactions` 日志只读不写。
  - **4K 双栏**：页面升 PageShell `table` 档（1200/1440/1760），容器 ≥82rem（每栏保住 640px 阅读地板）时状态卡与更新历史左右双栏（各 760px 封顶）——4K 多出的宽度变成第二列与留白，不是更长的文字行（DESIGN_BRIEF D20）。
- Updated dependencies [9259474]
  - @principles/install-layout@0.8.3

## 1.153.2

### Patch Changes

- ca27142: Installer lock sync: `packages/create-principles-disciple/package-lock.json` now resolves `semver` 7.8.6, matching the `^7.8.6` range already declared in the package manifest. The nested lock stayed pinned to 7.8.5 after the semver bump landed in #2677.
- 11b6859: Dependency bump: commander 12.1.0 -> 15.1.0 in `packages/openclaw-plugin` (declared runtime dependency; the plugin source never imports it, so no commander API is used and no 12.x -> 15.x code migration applies). The root lockfile is synced to the new range. `create-principles-disciple` is declared because the installer must ship in the same cohort as a `principles-disciple` release (C4).
- f43cd17: Dependency bump: react-router-dom 7.18.3 -> 7.18.5 in `@principles/pd-console` (private package; its sources ship inside the installer bundle, so the installer declares the patch).
- 153bf9e: Dependency bump: semver 7.8.5 -> 7.8.6 (installer runtime dependency; also used by the bundled `@principles/pd-console`).
- 8f8e638: Dependency lock sync: `@principles/install-layout` resolved 0.4.0 -> 0.8.2 in the installer's own `package-lock.json`, matching the already-declared `^0.8.2` range. The stale 0.4.0 pin predates the `resolvePdHome` / WorkBuddy host-config / mcp-binding-contract exports that `src/update/bootstrap-executor.ts` and the host installers import.

## 1.153.1

### Patch Changes

- 49d55e9: Examiner 验证页按 Owner 视角重排（2026-11-11 UI/UX 审计 F-28 落地 + 2026-11-16 Owner 评审 P1/P2 修复）：首屏改为"结论卡"（生效状态 + 效果结论一句话 + 主操作按钮），生效判定从本原则激活**行**推导（prompt 生效 / 仅规则守卫 live / 仅影子观察 / 全停用 / 无记录，读不到即未知——绝不默认成功）；效果结论受 Report V2 状态门控：只有 `REPORT_READY` 可出正向/负向/无差异方向，`REPORT_PENDING/INCONCLUSIVE/INVALID` 各自显示待完成/无法形成结论/报告不可采信（报告生成器先算 ITT 再判状态，INVALID 报告仍可能携带 ESTIMABLE 点估计，重放校验只证可重算不证可采信）。原则列表以原则文本为主键；实验列表显示日期（所有权标记缺失时回退 `report.generatedAt`）/只读标记（经 `verifyConsoleOwnership` 判定而非目录位置）/结论标签（元数据或报告读取失败各自显示专属提示，不伪装成"未生成报告"）；"无显著差异"改为"暂未观察到差异"（点估计为零≠统计显著）。三段式引导卡收敛为单行；门禁与生产证据面板移入默认折叠的"技术详情"区（原始 reason 英文保留为折叠区内取证行），原始枚举经 enum-labels 新类别映射为中文，账本资产生命周期与运行时激活在文案与标签上显式区分；服务器降级原因以 reasonCode 结构化下发，`/overview` 的 gates 改 `{id,state}` 机器码、studies 升级为带元数据摘要列表，结论方向推导收敛到共享纯函数 `examiner-conclusion`（报告页同源复用，报告状态参与两个推导函数）。已知破坏性 API 变更（同包同发）：`GET /api/examiner/overview` 响应字段如上；evidence 响应删除静态英文 `principle.ledgerStatusNote` 字段、`runtimeDeactivated` 改由激活行推导填充。修复窄屏卡片叠压（`min-w-0` 逐层补齐）。

## 1.153.0

### Minor Changes

- 679a53b: pd-setup 预装技能（bootstrap 渠道）：新增宿主中立的单技能 `agent-skill/pd-setup/SKILL.md`（双语正文，指向 canonical 指南），随安装器包分发（files 新增 agent-skill）。新子命令 `npx create-principles-disciple agent-skill install|status|uninstall [--host openclaw|codex|workbuddy|all] [--json]`，把技能复制进各宿主**用户级**技能目录（OpenClaw `~/.openclaw/skills/`、Codex `~/.agents/skills/`、WorkBuddy `~/.workbuddy/skills/`，三宿主约定均实测）。归属标记门控：只创建/替换/删除带 `pd-agent-skill: pd-setup` 标记的文件，目标被第三方技能占用时明确拒绝（绝不覆盖）；幂等（同内容 unchanged）。刻意不入 skill-catalog/4 交付目录平价体系——bootstrap 渠道归安装器所有，与插件交付技能集是两条通道；smoke 契约新增"tarball 恰好携带 1 个 bootstrap 技能"断言。
- 3747ae0: 宿主内代理安装后验收闭环（agent post-install acceptance）：
  
  - 新命令 `pd mcp probe`：MCP 活体探针——spawn 已安装的 MCP server（复用 `pd health` 的同一布局/binding 解析），走 initialize → tools/list 握手并验证契约工具 `pd_recall_principle_pains` 在列，输出 JSON/文本双形态与结构化 reason+nextAction。`pd health` 保持只读契约（PRI-1130）不变；本命令是其主动互补面。
  - `pd health` 新增 console 段（只读安装完整性 + 在运行时探活；`installed_not_running` 为中性态，`broken` 计入 exit 1）与派生 `summary` 验收视图（cli/mcp/console/skills/hostLoaded/restart 各自独立 witness + overall，纯派生不新增事实源）。
  - 安装器 `--json` 输出与文本摘要新增 `postInstall` 结构化清单：per-host {state, restartRequired, restartHint, verifyCommand}（openclaw=网关已自动重启；codex=新会话+marketplace 手动步骤；workbuddy=新会话或 /reload-plugins+启用）+ 全局 `pd mcp probe` 验收命令；CLI 仅本地验证可用时自动降级为绝对路径形式。

### Patch Changes

- 94591ce: Intent 有效章节可信边界：模板/空章节不再作为战略证据，`confirm_drift` 只能解决普通战略取舍
  
  - `intent-doc` / `intent-snapshot` 新增确定性章节分类（`authored` / `placeholder` / `missing`），历史快照按同一规则重新识别；`filterIntentSnapshotSections` 不再在“声明全部无效”时回退完整快照。
  - Stage A 只保留 authored 章节支撑的 `intentTension`；无快照（flag 关闭或模板-only）时清除模型自报的 `intentSnapshot` 与 `intentTension`，模板-only 归类为 `not_configured` 且不持久化快照。
  - `intent_engineering` 关闭时不再注入历史快照，已持久化记录保留，重新开启后同一任务复用原快照；Dreamer / Philosopher / Scribe 三个 Runner 各自剥离战略字段（`runtime-internalization run-once` 同步传入 effective config）。
  - 审批门禁按冲突类型判定：`why` / `desired_outcome` / `current_strategic_focus` 可由有效 `confirm_drift` 覆盖；`non_negotiables` / `stop_escalation` / Core Principle 冲突一律阻断。决策章节优先读取 `related_intent_fields_snapshot`。
  - 持久化 V2 必须先自证一致才进入状态判定：以 `maxConflictStatus(conflicts)` 为唯一聚合口径，`conflictStatus` 与其冲突清单不一致（含 `confirmed` 但无冲突元素、`potential` 但清单为空、`none` 却列出冲突）一律阻断为 `conflict_status_mismatch`；冲突目标必须可定位（`owner_intent` → 五个 INTENT 章节之一，`core_principle` → 已注册原则 id），否则阻断为 `unlocatable_conflict`。这两类都不能用 `confirm_drift` 修复。
  - Prompt Hook 只注入 Owner 撰写章节；`strategicPerspective` 明确为 advisory；Evaluator 继续只消费 IntentContract V1。
- 9e53829: PRI-1127 WorkBuddy 产品入口：把已有的「自适应原则注入（只追加）」设置卡扩展到 WorkBuddy 宿主，补齐「选到工作区 → 配置决策服务 → 开启 → 查看结果 → 关闭」这段用户可见路径。
  
  - 设置卡新增宿主选择（Codex / WorkBuddy），明确标注当前工作区、宿主与其已有开关 `host.<host>.adaptive_activation`。启停只写所选宿主的开关；决策服务配置仍是工作区级共享项，沿用原有写入保护（其它启用宿主存在时拒绝改写；已有 `replaceableActivationIds` 替换配置时拒绝通过只追加入口开启，但仍可关闭）。
  - 结果按工作区 + 宿主 + 同轮身份匹配：复用真实 `generation_id`（WorkBuddy）/ `turn_id`（Codex）与已有 `runtime_v2_prompt_activations_injected` 注入事件。WorkBuddy hook 现在把与 Codex 同构的 `adaptive` 事实写入同一事件（`resultCode`、`scored`，以及仅当最终装配确实包含该 id 时才出现的 `appendedActivationId`），不新增事件类型或子系统。页面补显示同轮身份、实际装配得出的「已追加」、最终顺序与独立请求证据；送达由独立的模型请求证据确认，页面不推断。
  - 默认关闭不变：Codex / WorkBuddy 两条开关互不影响，省略 `host` 时保持原 Codex 契约（与并行的 Codex 侧工作兼容）。关闭、缺少可信当前轮身份或没有可追加空间时继续走 Native；不用 Session ID、轮次序数或历史文本替代身份。
  - 可用范围：仅 WorkBuddy 宿主在 `host.workbuddy` 已启用且该工作区配置了决策服务时可开启；不改变 Codex 现有行为，不扩展到跨模型 / 跨任务矩阵。OpenClaw 普通 embedded 仍依赖上游同轮身份字段，本单不改动、继续按现有上游依赖跟进。
  - 关闭方式：在控制台该工作区的 WorkBuddy 卡关掉开关，或在工作区 `.pd/config.yaml` 的 `features` 中把 `host.workbuddy.adaptive_activation.enabled` 设为 `false`。关闭后零评分请求，原则装配正文与 Native 逐字节一致。
- 2225759: Codex 桌面普通聊天：自适应原则注入新增「后台选择」时机（PRI-1196）。
  
  - `adaptiveActivation.timing`: `sync | background`（缺省即 `sync`，已有工作区行为不变）。`background` 下首请求只发 Native，决策在独立后台进程进行；仅当同一轮的合格只读工具返回后、结果已就绪且仍能赶上时，才在下一次模型请求追加一条原则。
  - 后台选择复用既有候选读取、跳过判定、决策协议、授权复验、容量计量与运行事件；不新建调度平台，最多一次评分请求，无可追加候选/无可信轮次/命中既有跳过条件时零评分。
  - 同轮、及时、只送一次：结果绑定工作区 + Session + `turn_id` + 激活身份；`renameSync` 原子领取保证重放/并发最多送达一次；首个动作是变更、并行工具含变更或顺序不可证、结果迟到、跨轮/跨会话、授权或版本变化、预算不足、关闭与 Stop 一律回到 Native。
  - 追加保持 Native 原项与顺序；`replaceableActivationIds` 非空时拒绝后台模式（追加专用）。
  - 设置页「自适应原则注入」新增「同步选择 / 后台选择」时机选择，与原开关、服务配置、上一次结果区共用；`selected:background_ready`（后台选中）与 `selected:background_appended`（最终追加）分开记录，运行记录不含原始正文、凭据或完整模型响应。

## 1.152.5

### Patch Changes

- 2637f4a: 更新检查不再被载体 5xx 判死（PRI-1219）：TUF 刷新对 `<已信任版本+1>.root.json` 的探测，遇到持续 5xx 时按“无更新根”处理（根仍钉住既有 anchor；轮转到旧根不认识的新密钥仍会在后续 timestamp/snapshot/targets 验签处 fail-closed，而仅换版本号或吊销密钥的轮转会被推迟、不会被判定为失败），并对瞬时 5xx 做有界重试。被推迟的轮转不再静默：成功结果新增 `retainedTrustAnchor`，给出探测 URL、状态码与处置建议。下载失败的错误信息改为报出对象、URL 与 HTTP 状态（含传输层 cause 链），不再伪装成“无法通过可信根验证”。发布侧补齐 TUF 规范要求的 `<version>.root.json` 版本化根对象，并额外发布 `404.html` 作为仍未证实的缓解措施。

## 1.152.4

### Patch Changes

- 5b0667c: 收回 MCP binding 形状校验的 pinned mirror，恢复 install-layout 单一实现（PRI-1191）。触发条件已满足：install-layout 0.8.1 已发布 validateMcpBinding / getCanonicalMcpServerEntry / MCP_BINDING_* 导出，且安装器依赖下限已抬到 ^0.8.1。删除 mcp-binding-shape-mirror.ts 及其 mirror parity 测试，codex-host-installer 的 isMcpBindingHealthy 改回直接 import 共享声明，并清除安装器与共享声明两侧的同源指针注释。校验行为不变：共享权威侧 launcher parity 测试（mcp-binding-contract-parity.test.ts）保留且仍全绿。
- 32ebfa6: 控制台 LLM 配置改为「选供应商 → 选模型 → 贴密钥」：供应商地址与模型列表来自内置 pi-ai 目录（只读投影），自建端点收进高级设置；密钥写入 `~/.pd/credentials.yaml`（0600 / Windows icacls 尽力而为），环境变量优先，密钥不回显、不进日志与 URL；新增可选的连接测试（先试模型列表，再试极小 chat）并区分网络不可达、认证失败与上游错误。ADR-0016 §2.2/§5 与 ADR-0022 相应适用范围经 Owner 2026-11-14 授权修订（PRI-1213）。
- Updated dependencies [5b0667c]
  - @principles/install-layout@0.8.2

## 1.152.3

### Patch Changes

- fac2efd: Console → Settings 新增「自适应原则注入」工作区入口（Codex 桌面普通聊天，首版只追加）。
  
  - `runtime_v2_prompt_activations_injected` 事件新增可选 `adaptive` 事实：`resultCode`、`scored`，以及只在最终装配真的包含该 id 时才出现的 `appendedActivationId`（以最终装配为准，不以“模型选中”为准）。
  - host-runtime 诊断行新增 `targetActivationId`，并新增只读的 `readAdaptiveInjectionRecords`（严格 unknown 解析、按工作区过滤、最新在前）。
  - Codex pd-hook 在不改变 Native 路径的前提下记录该事实；`needs_setup` 记为 0 次评分请求。
  - 设置页新增工作区入口：当前工作区、开关、最需要处理的一件事（零原则 / 读取告警阻断 / 既有替换配置 / 已开启待机会）、固定服务组合、发送数据说明、「已保存」与「已观察到宿主调用」分离、上一次结果与静态前后示例。保存配置零评分请求。
  - 追加模式边界：`replaceableActivationIds` 非空时拒绝开启与改写服务配置（仍可关闭），通用开关写入同样受该边界约束。
- 5bd8613: 控制台审批：历史 scribe 工件的身份改为沿候选血缘解析账本原则，批准预检不再把本可激活的记录判为永久不可批准。
  
  - 追溯性影响：`#2614` 收紧 preview 身份口径（移除 `principleDraft.title` 兜底）后，2026-09 之前未回填 `source_principle_id` 的历史审批从可批准变为永久不可批准。生产 33 条 pending prompt 审批中约 18 条可通过血缘恢复，约 15 条确实没有账本对应。
  - 预检与激活共用同一身份权威（existing `resolveLedgerPrincipleId` / `resolveLedgerActivationId`），属于连接既有能力，不是新增校验。
  - 队列对确实无法解析身份的 pending 记录禁用批准并说明原因/下一步，保留“不批准”出口；不删除、不隐藏历史数据。
  - 不做隐式数据写入或迁移；如需批量回填 `source_principle_id`，另开工具。
  - Rollback：新增字段均为可选、无 schema 变更，回退提交即恢复旧行为。
- f671c65: 让「哪些 pd 命令真的在被使用」第一次可以被回答，并堵住技能文档与真实命令树的漂移。
  
  - 记录：`pd` 进程入口新增一次调用记录（`cli_invocation`），写入 `<workspace>/.pd/telemetry/critical-events.jsonl` —— 该 sink 不轮转；`.pd/logs/events_*.jsonl` 7 天即删，无法承载趋势。记录失败被完全吞掉，绝不改变命令退出码；退出码无法确定时写 `UNKNOWN` 而不是 `0`。
  - 只读不破约：记录器只追加到 `pd runtime init` 已引导的 sink，绝不创建目录或文件 —— **未初始化**的工作区里，`pd pain recall` 这类只读命令仍让工作区逐字节不变。sink 已存在时会追加一行 `cli_invocation`（这是记录功能本身；命令 stdout 与退出码不受影响）。pain-recall golden 契约比较的是其 fixture 内既有文件的哈希与该 fixture 不新增文件/目录，而 fixture **不含 sink**，所以该契约不覆盖「已有 sink」的情形；另在 `cli-invocation-recording.production.test.ts` 增加了该情形的独立 characterization 测试，未放宽 golden 断言。
  - 来源：`PD_INVOCATION_SOURCE` 只在真实 spawn 点设置（console / companion / installer / plugin-script），缺省为 `human`。技能侧目前没有包装器会 spawn `pd`，因此没有 `agent-skill` 采集点 —— 不为打点改造调用协议。
  - 读取：新增只读命令 `pd runtime usage report --days N`，按命令 × 来源输出计数与退出码分布，并把无法解析的行、窗口外记录、缺失字段分别计入 coverage 与 `UNKNOWN` 桶（不静默丢弃、不当成 0）。
  - 漂移：用 `buildPdProgram()` 解析真实命令树，递归扫描全部语言模板 / pd-skills 单一源 / codex / workbuddy 技能树中的 `pd ...` 引用。首次全量扫描（24 个文档、114 处引用）发现 6 个投递文件与 core 三处 `nextAction` 引导了一个从未注册的命令 `pd principle list`。修法为改文档与引导（改为从工作区账本 `.state/principle_training_state.json` 的 `_tree.principles` 读取），不新增对外命令面。
  - CI：技能投递文件变更此前只触发 installer scope，契约测试不会运行；现在同时激活 `cli` scope，模板改动即触发该守卫。
- e62531e: pd-console 证据页与生效页统一为同一套阅读版式：页面头（含版画）、记录以分隔线成篇、次要说明按需展开。
  
  - 行为证据页：默认只呈现「触发行为 → PD 结论 → 失败/降级原因 → 下一步」；适用说明与置信度折叠进「查看适用说明与置信度」。同一句话不再在触发行为与结论里重复出现。
  - 生效页：在容器足够宽（每栏 ≥640px 阅读下限）时，把「待上线规则」与「已生效」并列，避免两条列表在宽屏上过长；分栏由容器宽度决定，而不是视口宽度。
  - 加载态、错误态与成功态共用同一页头与同一内容宽度，失败时不会整页换一套外观。
  - 页面级「证据覆盖」披露保持在页面级（不进「已生效」分区），并补测试锁住位置。
- 4f1f663: Console 恢复「今天」与原则库的阅读设计：
  
  - 今天页重新承载每日思考：图文配对与反思段落，聚焦页不再重复渲染该卡片。
  - 原则库详情页把评审记录收进默认折叠的 `principle-review-records`，先给结论、再展开证据。
  - 审查页维持两栏阅读布局，保留主线的审批阻断提示（`approveBlocked`），并恢复证据栏的原始证据列表与「加载中 / 读取失败 / 无证据」三态。
  - 激活页的能力边界声明恢复为始终可见，降级时以补充说明的形式附加，而不是整块消失。
  - Console 运行时插画改为随包直接入库的非 LFS 资源，避免未执行 `git lfs pull` 的环境构建出坏图。
- b0c5aad: Improve pipeline lease ownership, retry safety, and runtime observability.
- cda7c2f: Correct RuleHost telemetry time-window filtering and preserve degraded enforcement evidence.

## 1.152.2

### Patch Changes

- 523871d: Stage-2 纠正分类补必要行为事实（PD-BEHAVIOR-FIDELITY-001 Gate 3，PRI-1212）。
  
  - **上下文**：`buildLlmPrompt` 新增可选 `Stage2ConversationContext`（本会话前置 assistant 回合数、最近回合有界摘要、anchor 指向），由 OpenClaw 宿主从既有 Trajectory 读取；读不到时明确标注"不可用"，绝不当成"没有"。日志区分 `no_trajectory_writer`、`no_assistant_turn_context_reader` 与读取异常，线上可分辨"宿主没有轨迹"和"正常首条消息"。未新增语义分类服务，未使用关键词黑名单。
  - **有界读取**：OpenClaw 侧新增 `TrajectoryDatabase.getAssistantTurnContext`（count + 最近 N 条 sanitized 摘要 + 可选 anchor，走既有 `session_id` 索引），不再在 `before_prompt_build` 同步栈上为每条候选消息读取整个会话（含 `raw_text`）的 assistant 回合。
  - **判定纪律**：correction 必须能指认具体前置 AI 行为；本会话无前置行为时，只有消息本身明确回指此前 AI 行为（跨会话延续）才可判 correction；执行指令/授权/压制确认本身不是纠正；用户撤回自己的要求不是纠正；confidence 必须反映证据强度。
  - **置信度门**：宿主确认本会话无前置 assistant 行为时，correction 需 ≥ 0.9，否则保持 `pending_low_confidence`；未知（null）路径维持原契约，避免影响 Codex/WorkBuddy 等无会话快照的调用方。
  - **pending 不丢弃**：LLM 已表态（低置信度、结果不可用、分类器抛错）的零关键词 discovery 候选现在也进入既有 `signal_confirmations` 批量确认队列——它们已经消费过 discovery 配额，丢弃等于把"保持 pending"变成"删除真纠正"。没有 LLM 的降级路径仍维持原过滤，且所有未入队分支写 `SIGNAL_CONFIRMATION_NOT_QUEUED` 与具体原因，不再出现"日志说已入队、实际被丢弃"。
  - **已知残余（未在本轮关闭）**：批量确认路径不携带入队时的 `priorAssistantTurnCount`，仍使用 0.7 门槛。因此会话首条消息若命中歧义词入队，下一周期仍可能以 0.85 被批量准入。关闭它需要把会话事实持久化进 `signal_confirmations`（schema 变更），不在本次 patch 范围内。
  - **实测**（zai/glm-5.3-flash，R3 原样本 ×5）：修复前 2/5 语义误判为 correction、1/5 真正被准入；修复后 0/5 误判、0 准入。七类反例矩阵见实验报告。

## 1.152.1

### Patch Changes

- 6840124: Console: 审查卡在正文读不出时仍可「不批准」，标题优先取可读描述，拒绝失败改用独立文案
  
  - 无正文的审批卡不再把「不批准」一起禁用（批准仍被拦住）；后端本就允许拒绝，
    此前只有「先放着」，导致该卡每天回到队列且计数永远清不掉。
  - 卡面标题改为优先取 `candidateDescription` 的首句，`unlinked:…` 分组键与
    UUID 只作兜底，不再让可读的卡显示「一条待判断的原则」。
  - 拒绝失败使用自己的文案（不会出现「这次没有批准成功」）；来源身份缺失等
    永久性拒绝不再提示「可以再试一次」。
  - 无法解析原则名的卡复用工作台同一句说明（PRI-941 的 `showsUnlinkedCandidateNote`）。
- f62d43a: 安装/升级时一并退役全部旧版用户级 PD 技能，消除 WorkBuddy 宿主的同名技能竞争。
  
  - 根因：`legacy-workbuddy-skill.ts` 的退役注册表只登记 `pd-record-pain`。`5c383e572`（2026-10-22「统一 PD 宿主技能」）删除/重写的 `pd-status` / `pd-setup` / `pd-disable` 与统一前的 `pd-review` 从未登记，升级后仍留在 `~/.workbuddy/skills/`；其中旧 `pd-review` 与插件内当前 `pd-review` 同名，宿主可能加载到指向 `~/.codex/plugins/cache/`、`host.codex`、Codex `/hooks` 的旧说明。
  - 修复：注册表扩展为 5 个技能、11 个 git 历史 blob 的精确 SHA-256；新增 `deprecateAllLegacyWorkbuddySkills()` 在一次安装中遍历全部条目，安装器改调该函数；保留单技能 API 与 `published` 注入以兼容现有调用。沿用既有保护：只 rename 不删除、frontmatter `name` 必须匹配目录名、Owner 改过的副本保留并告警、幂等。`pd-review` 只收统一前的 blob，统一后仍随插件分发的 4 个 payload 明确排除，避免误伤有效技能。
  - 回归：单测 13 个全绿（含真实残留 blob 归属、仍分发 payload 不被误退役、多技能一次退役与幂等）；用本机 4 个残留文件的真实字节做端到端验证，全部识别为 `deprecated` 并 rename，`SKILL.md` 不再被宿主发现。eslint / tsc 均 0 错误。
  - 发布：改动只在 installer 包内，但它必须随新版发布才会到达已安装机器；不加 changeset 则历史残留永远清不掉。
- f62d43a: OG-4：为 **Codex / OpenClaw / WorkBuddy 三宿主全部部署**在生产 MCP 入口注册 `pd_submit_pain`（Owner 2026-11-13 授权，记录见 `docs/implementation-reports/PD-MCP-GATE3-OWNER-DECISION-CARD.md` §〇 r5 + r6；r6 把 r5 的 WorkBuddy 单宿主范围扩展为三宿主）。
  
  - **接线**：`pd-mcp-server/src/index.ts` 在装配层对任一**已知** `PD_MCP_HOST`（codex / openclaw / workbuddy）显式传入 `enableSubmitTool: true` 与 `callSubmitCapability`；host 标记**缺失**时保持 recall-only，**存在但未知**时启动失败（`host_invalid`，exit 1）。`server.ts` 的默认 gate 保持 `false`，不引入 env var / feature flag，OG-4 安全边界未降级。
  - **config 绑定**：新增 `src/submit-assembly.ts`，复用 `host-runtime/pd-config` 的 `loadPdConfigForPlugin` 把 Core `submitPainCapability` 绑定到有效 `.pd/config.yaml`，并按启动绑定传入 `hostKind` 使各宿主记录可归因；config 校验失败时该宿主降级为 recall-only，日志只记固定原因码（`errors[].reason` 可能含绝对路径或 YAML 片段，禁止入日志），**绝不回落** `.state/workflows.yaml`（PRI-393）。`host-runtime` 新增 `./pd-config` 公共子路径导出，`pd-mcp-server` 新增 `@principles/host-runtime` 依赖；`bundle-plugin.mjs` 的 MCP staged 清单同步把该依赖改写为 `file:../host-runtime`，否则自包含发布构建会回退到 registry 解析。
  - **治理**：Codex PreToolUse matcher 扩展为 `Bash|apply_patch|pd_submit_pain`（事件可被观察到）；**tool-semantics 分类有意不登记**，三宿主均解析为 `other`。理由：`CanonicalKind` 是文件变更轴，`write` 会进入 `computeBehaviorFacts.writeCount` 并关闭 `other ⇒ facts incomplete` 的保守闸门，而该工具写账本、payload 无目标路径；OpenClaw `hooks/gate.ts:363-366` 只路由 write/bash/agent 三族，登记会造出 `hasHostTool` 为真却永不触发的假声明（PRI-741）。解析为 `other` 时 rule-context provider 挂起而非断言事实。待 `CanonicalKind` 支持非文件变更或实机取证后补登记。
  - **文档**：决策卡 r5 + r6 授权记录、SPEC §7.7 / TD §5.1.1 状态同步、`pd-mcp-server/README.md`、`2026-11-11-pain-submit-limited-rollout.md` 标记 SUPERSEDED。
  - **回归**：真实 stdio 进程用例断言三宿主 `tools/list` 均为 2 工具（`readOnlyHint:false`）、host 缺失时仍 1 工具；pd-mcp-server 全套、3 份 tool-semantics 契约、Codex hook matcher 契约、G4-1～G4-7 架构守卫全绿；eslint / tsc 0 错误。
  - **发布**：改动涉及 installer 分发的 runtime，installer 必须随版本列车发版，否则已安装机器拿不到新 MCP Server。生效还需重启各宿主会话（或 `/reload-plugins`）。
  - **已知既有红灯**：`mcp-binding-contract-parity.test.ts` 在 origin/main 上因 `758dd2f51 (#2614)` 新增 5 个 `experiment_*` launcher reason code 未同步契约声明而失败；该失败在主树旧基线复跑 40/40 通过，非本变更引入。
- 7373ec7: 安装器：release-manager 的 `@principles/install-layout` 依赖链接到 canonical 兄弟包（PRI-1201）
  
  - 新增 `ensureReleaseManagerResolution()`，复用既有 `ensureComponentFileDependencyLinks()`，把部署树上 npm/构建期物化的实体副本替换为指向 `~/.pd/runtime/install-layout` 的链接。
  - 与 `ensurePdCliResolution()` / `ensureConsoleResolution()` / `ensureCodexAdapterResolution()` / `ensureHostRuntimeResolution()` 同型；调用点在 `installReleaseManagerDependencies()` 之后、`verifyReleaseManagerAuthorityImports()` 之前。
  - 修复升级后 `release-manager` 仍加载旧 `install-layout` 副本导致的版本错位。
- 93eaa26: 存储访问收口第一批（PRI-1207）：trajectory.db 读失败可判定，console 不再把“读不到”渲染成 0
  
  - core：`TrajectoryDbUnavailableError` 增加 `code`（file_missing / schema_missing / locked / corrupt / io_error），只读打开与查询失败统一分类，不再让调用方靠 message 猜原因；4 个只读 state.db read model 改走既有 `SqliteConnection`。
  - pd-console（随 create-principles-disciple 发布）：4 处 trajectory.db 直连改为既有 `openTrajectoryDbReadonly`；缺库/读失败产 degraded 信号，证据数与 gate 拦截数保持“未知”，不再悄悄显示 0。
  - **对外可观察契约变化（pd-console API）**：规则候选绑定的 `pain.source` 在 trajectory 库缺失或损坏时由 `"unknown"` 变为 `"unreadable"`。`"unknown"` 现在只表示“库可读、但该 pain 没有记录”；消费方若用 `source === 'unknown'` 判断“未记录”，必须区分这两种情况。这是本批次有意为之的语义修正（读不到 ≠ 未记录）。
  - host-runtime / pd-cli：剩余 `.pd/state.db`、`.state/trajectory.db` 路径字面量改走 `resolveStateDbPath` / `resolveTrajectoryDbPath`，解析结果逐字不变。

## 1.152.0

### Minor Changes

- 9f7d6bd: 新增 `repair-host-manifest` 命令：只删除有证据证明已不存在的 host 记录。
  
  - 默认 dry-run，`--apply` 才写入；写入前把原 `install.json` 备份到 `~/.pd/backups/`，并在输出里给出恢复命令。
  - 判定逐 host 进行：openclaw 以扩展目录是否仍存在为证据，workbuddy 以 `installed_plugins.json` 是否仍注册为证据；证据面不可读时记为 `undecidable` 并保留，绝不猜测。
  - 未知 host id（更新版 installer 写入的）不参与判定，原样保留。
  - 若删除后 host 记录会变空，拒绝写入并返回 `manifest_would_be_empty`，引导走官方安装器。
  - 复用既有 `install.json` 作为唯一事实源，写回走 `writeInstallManifest`，保留 channel、workspaces 等既有字段。

### Patch Changes

- f2f4ec0: Console: 「今天」在当天还没开始过会话时改为「开始判断」并从第一张卡进入，修复「继续判断」点击无反应
- 758dd2f: Experiment isolation hardening for the real OpenClaw host E2E:
  
  - the MCP launcher refuses an experiment (`PD_EXPERIMENT_ROOT`) whose `PD_MCP_LOG_DIR` is missing or outside the root, and refuses a binding whose workspace is outside the root;
  - the experiment launcher pins `PD_MCP_LOG_DIR`, validates the OpenClaw profile's per-agent workspaces, and materializes a canonical `.pd/install.json` runtime layout under the experiment root (removing the `pd_cli_entry_missing` root cause);
  - the launcher's path canonicalization now handles not-yet-created directories (8.3 vs long path forms) instead of misclassifying them as outside the root;
  - prompt activation identity now requires the formal ledger UUID: the `principleDraft.title` fallback is gone, activation/artifact UUID mismatches refuse injection, and legacy title activations keep working as an explicitly marked `legacy_title` identity without creating new title-keyed receipts;
  - prompt/implementation/defer candidates are reported as `candidate_kind_not_ledger_eligible` (a type boundary), not `candidate_kind_invalid`, and Owner correction phrases from the real-host regression are ambiguous candidate discovery terms.
- 76bd815: 更新链按 `~/.pd/install.json` 记录的 host 部署，不再默认 openclaw（PRI-1204）。
  
  - `release-manager` 在产生任何副作用之前解析部署目标：优先使用调用方显式传入的 host，否则读取安装器自己维护的 `install.json`。
  - 只选一个目标即可，安装器自身的升级计划会在同一次运行里刷新其它已安装 host。
  - 没有 manifest 字段的旧记录保持历史行为（openclaw），因为不存在可反驳的记载；损坏或不可读的记录同样回落到历史行为，不新增猜测。
- Updated dependencies [758dd2f]
  - @principles/install-layout@0.8.1

## 1.151.0

### Minor Changes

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

- a35c3a3: Score a replaceable Adaptive Activation with two independent judgments in the same single Decisions request: whether the incoming principle directly helps the user's next required step, and whether this turn can drop the Owner-listed outgoing principle while keeping the constraints the task still needs. PD selects only candidates that clear the existing `0.70` line on both, keeps the append question unchanged, and reports `replacement_unsafe` separately from "candidate not applicable". Protocol version moves to `v3-20261112` so old and new evidence cannot be mixed.
- 1de110e: Console: quiet review session, single-card `/review/:id`, and secondary-page convergence
  
  - `/focus` becomes the daily "today" entry; the full workbench stays at `/workbench`.
  - New `/review/:id` session: one card at a time, no sidebar, defer-by-default, resumable across visits.
  - Pain, activation, failed tasks and the principle library move to compact secondary rows; technical fields fold into disclosures and manual candidate-id paste is gone.
- b974d1b: Owner decision inbox (Console) reads each shadow activation's owner review with bounded concurrency instead of one at a time.
  
  - Root cause: `listOwnerDecisionItems` awaited `getOwnerReview()` sequentially, and each review runs two real pd CLI probes with a 15s budget. Wall time therefore grew as `N × probes` against the Console's fixed 10s request budget, so a loaded machine answered `GET /api/governance/owner-decisions` with a 504 while the single-activation route stayed inside budget.
  - The read itself is unchanged (same read-only connection scope, same probes, same readiness predicate). Only the interleaving changes: at most 4 reviews are in flight, and outcomes are folded in the original row order, so item order, read-issue counts, sample ids and the first detail string stay identical to the serial projection.
  - Not addressed here: the 15s probe budget still exceeds the 10s request budget, so a single very slow probe — or a shadow count well above the concurrency bound — can still exceed the budget. That is the structural half of the issue and stays with its owner.
- bec5d4e: Installed `@principles/host-runtime` now resolves its declared `file:../core` and `file:../install-layout` dependencies as links to the canonical runtime siblings.
  
  - Root cause: `installBundledHostRuntime()` copies the bundled host-runtime into `~/.pd/runtime/host-runtime`, and npm materializes its `file:` dependencies as **physical copies**. Every other installed component (core, pd-cli, console, codex-adapter) had an `ensure*Resolution()` caller that replaced those copies with links; host-runtime — the only component with the same sibling contract and no caller — kept a second copy of `@principles/core` on disk, outside the "one canonical runtime core" invariant.
  - Fix reuses the existing `ensureComponentFileDependencyLinks` helper (plan-then-mutate, physical copy → link, wrong target → repaired, missing sibling → fail closed) and invokes it after core and install-layout are deployed.
  - Tests: the tri-state contract on a real filesystem (`dependency-link-consolidation`), plus a real `install()` wiring assertion that the deployed `host-runtime/node_modules/@principles/core` is a link to the canonical core (`installed-topology-invariants`). Removing the call site makes the wiring assertion fail with `ENOENT`.
  - Not addressed here: the pre-existing declarations are correct, so this is only about applying the existing contract to the one component that was skipped.
- ebc28b8: PRI-1153: destructive-migration refusals now carry an executable next action and no longer point at a maintenance workflow that does not exist. The console also surfaces the executor's nested `no_update` result as `update_blocked` instead of reporting it as unresponsive.
- baea50e: CLI 恢复探针预算改为从控制台请求预算派生，探针不再可能晚于请求超时（PRI-1202）。
  
  - 根因：控制台 `asyncHandler` 的请求预算是 10s（超时返回 504），而 `probeCliActivationStatus` / `probeCliDeactivateDryRun` 各自携带 15s 字面量预算。两个常量互不知情，慢环境下即使只有一个探针也可能在请求被判超时后仍在运行。
  - 修复：新增 `CONSOLE_REQUEST_BUDGET_MS`（10s）作为唯一权威，探针预算 `CLI_RECOVERY_PROBE_TIMEOUT_MS = CONSOLE_REQUEST_BUDGET_MS - CLI_RECOVERY_PROBE_HEADROOM_MS`（2s 余量 → 8s），控制台 `REQUEST_TIMEOUT_MS` 直接复用该常量。
  - 回归：探针默认预算的假时钟测试在请求预算到期前 1ms 断言探针已失败关闭；把探针预算改回 15s 时该测试与派生关系断言同时变红。另加真实 HTTP listener 的 owner-review 正常路径 200 用例。
  - 发布：本变更同时修改了 `@principles/pd-console`（private 包，由 `create-principles-disciple` 打包分发），故 installer 必须与 host-runtime 一同发版，否则已安装用户拿不到修复后的控制台。

## 1.150.6

### Patch Changes

- a652830: 修复 N-1 升级门禁的「上一版」基线推导：优先取 npm registry 上严格小于候选版本的最高已发布版本（plugin `4.0.0` → `3.3.0`），仅在 registry 不可达时退回算术步进，且退回值必须经 registry 校验真实存在，否则明确报错；`0.0.0` 仍按原语义失败。
  
  影响：组件大版本跳变（`x.0.0`）不再让 release matrix 的 N-1 校验在 `previousReleaseVersion` 处抛错并连带跳过整列 publish。门禁强度不变：结果必须是严格 semver 且严格小于候选。

## 1.150.5

### Patch Changes

- 9bb9127: Adaptive Activation scores only missing principles that fit alongside the Native context. Select the strongest applicable candidate without a preset score gap, preserve Native order, and explain when no candidate fits or revalidation prevents assembly.
- 3e1c29d: Allow one budget-safe Adaptive Activation replacement when the workspace explicitly lists the outgoing Owner-approved activation in `adaptiveActivation.replaceableActivationIds`. The selector compares the incoming and outgoing directives for the current task; missing permission, protected directives, or stale authorization preserve the Native prompt.
  
  **BREAKING — `@principles/host-runtime` (major).** The exported `AdaptivePriorityProvider` keeps its arity but not its third parameter type: `excludedByBudget: boolean` became `AdaptiveGapOptions` (`excludedByBudget` plus `replacementByActivationId`). The `selectNativeGap` callback of `buildActivePrinciplePromptContext` changed the same way, and `AdaptiveGapOptions` is a new barrel export. A boolean-typed implementation now receives an object at runtime — it type-checks as broken, and a silently accepted boolean would disable the replacement plan. Every in-repo host adapter (Codex, WorkBuddy, OpenClaw) moves in this PR; any external host integration that implements or calls the provider must adopt the object form. Semver: breaking public signature change → major (`docs/architecture/VERSIONING_AND_COMPATIBILITY.md` §2.2).
  
  **BREAKING — `principles-disciple` (major).** The exported `resolveOpenClawNativeGap(...)` helper forwards `AdaptiveGapOptions` as its third host-runtime argument instead of the former boolean. Plugin hooks (`before_prompt_build`) and every frozen wire literal are unchanged.
  
  Level rationale for the remaining packages: `@principles/core` is minor because it only adds the backward-compatible optional config field `adaptiveActivation.replaceableActivationIds` (an additive config schema extension); `create-principles-disciple` is patch because it only bundles the plugin payload and follows the same version pass (C4 assembly edge).
- 6362cff: Codex 升级链加固：`plugin add` 前 best-effort 刷新 Git 市场快照；当市场源不可用（本地目录缺失/不可读）时，提示改为“remove 后重新 add `csuzngjh/principles` 再重跑”，不再让用户重复执行刚失败的命令。刷新失败不阻断，仍回落到原有 fail-loud 与 pin 复核。
- 755dd8f: Parse OpenClaw prompt metadata fences with bounded string scans instead of backtracking regexes. Preserve the existing extraction and malformed-input fallback.
- 2ceca52: PRI-1171 P2 工单⑦：采集健康可观察。`pd health` 主报告内嵌三宿主对话摄取段（每宿主 hostFlag/ingestionFlag/consent 元数据/检查点水位 lastSuccessAt·checkpointOffset·lagBytes·lastDegradation/显式 live_only 会话列表——live 路径从不写 checkpoint，缺检查点是状态不是滞后异常；openclaw 为显式 not_wired 行，P3 工单⑨接线；全部降级带 reason+nextAction，cli-1/6 合规）。host-runtime 新增 `listGovernanceUncheckpointedSessions`（live_only 数据面，有界+截断标记）。workbuddy-adapter 导出 `locateWorkbuddyTranscriptBySessionIdentity`（采集写入者与健康读取者共用同一定位器）。宿主适配器在 pd-cli 内惰性加载（PRI-1061 宿主无关启动：`pd health --help` 在适配器缺失时仍可启动，缺失降级为结构化 host_adapter_unavailable）。Console 新增只读采集健康状态页（`/api/health/ingestion` 逐字透传 CLI 权威报告 + `/ingestion-status` 页面 + 工具导航项；G6 红线：状态视图，非轨迹浏览；pd-console 为私有包，其发布意图按 guard 指引落在 installer patch）。
- 5717fdf: Show the complete bundled release id in the `--version` short text. The generic 12-character prefix slice printed `bundled-2.8.` for bundled installs, hiding the digest and the patch version; raw hex ids are still abbreviated to 12 characters.

## 1.150.4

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
- 649b97f: 修复发布包内 `pd-cli` 版本被降级打包（v3.2.1 / cohort `8851a3be8`）。
  
  - 安装器 leg 的 `PD_BUNDLE_PRESERVE_SOURCE_VERSIONS=1` 原先写在不会执行 bundle 的构建步骤里，步骤级环境不会传递到后续 pack 步骤的 `prepack` 生命周期，导致 bundle 走“对齐 registry latest”分支，把 `pd-cli` 2.2.0 改写成 2.1.0。
  - preserve 开关改到真正执行 `npm pack` / `prepack` 的步骤（`Pack and verify immutable candidate`）。
  - bundle 默认分支不再允许任何组件版本回退：registry `latest` 比源版本旧时保留源版本并告警，而不是静默降级。
  - `prepare-npm-candidate.mjs` 新增 fail-closed 断言：安装器 tarball 内 `pd-cli`、`core`、`host-runtime`、`codex-adapter`、插件本体的 `package.json` 版本必须等于 cohort 提交里的版本，不一致或缺失即在该 leg 失败。
- 31590c3: OpenClaw 的 `pd-pain-signal` Skill 与另两个宿主对齐到 Pain Ingress v0.8：
  
  - 新增锚点式入口 `pd_submit_pain`（`reason` / `anchorType` / `anchorRef` / 可选 `painType`），与 `/pd-pain` 原生入口并列；工具不可用时明确要求停下并如实告知 Owner，不得伪造或绕门禁。
  - 补齐锚点三源与格式要求（`<principleId>@<version>`、`<path>#<section>`）、`painType` 默认值只在原则锚点下成立的限制、严重度不可自提（默认中等）、仅本次授权、后台/定时/无人值守禁止提交。
  - 补齐四状态回执（`submitted` / `refused` / `failed` / `submit_unconfirmed`）的阅读方式，并保留既有的会话绑定与准入核验约束（`pd pain record` 必须带 `--session`，下游看 `admissionResults` / `ledgerEntryIds`）。
  - 契约测试在原断言之上新增 v0.8 断言，未放宽或删除任何既有断言。
- 3b024ac: 新增 PD 内置技能的全局清单与结构校验，作为跨宿主技能集一致性的唯一事实源
- 14029d2: 新增跨宿主技能集一致性断言：清单声明为 active 的技能必须在每个交付面存在，retired 必须不存在
- 17819e8: 控制台第一阶段改版：中文文案统一为「您」，材料不全时决策栏主按钮改为「查看缺什么」，审批阅读固定五段顺序，补齐空/错/慢三态；队列接口失败时在结论区显示并播报错误，而不是只留一条笼统的「资料未读取」提示。
- 24c70ac: 控制台第二阶段（效率与观感）：字号收敛到 28/20/16/14/12 + 受限 11px 眉标的语义阶梯（13px 桶清零），`/failed-tasks` 与控制中心在 390 下改为可读的堆叠布局（消除横向溢出与 0 宽列），设置页重组为您是谁 / 您的偏好 / 您的工作空间 / 技术（折叠）/ 危险区。
- fef6af7: Codex 更新链在插件载荷换代后自动补写 `mcp-binding.json`：此前只在运行时 cohort 变化时才运行 `pd-setup`，pin 未变时绑定永远不会补写，launcher 以 `binding_missing` fail-closed，`pd-recall` 从 `tools/list` 中消失。现在绑定缺失或不再指向本载荷 runtime/pin 时也会触发修复，并在修复后校验。
- 27ba1b9: 风险行数估算改为从 `ToolSemanticRegistry` 派生：`estimateLineChanges` 不再维护第二份 raw tool 名单，凡声明为 `write` 的工具都自动纳入估算，载荷形状按参数键判断；无载荷的写入按删除量级处理。共享 RuleHost 门与 OpenClaw 插件 hook 同步改用同一权威，`check-tool-semantics-authority` 对该文件的 7 条 allowlist 例外全部删除。
- 054aca8: RuleHost 门恢复入口路由契约：只有 `write` / `execute` / `agent` 家族、且能提取到非空目标路径的调用才进入规则评估；`read` / `search` 及其它类型、以及无路径调用直接放行，RuleCode 引擎零调用。
  
  同时修掉 `normalizedPath === null` 永远不成立的死分支——无路径时 `normalizePathPure` 返回 `""`，此前被当成"有路径"进入评估。
- b18b10f: 恢复共享门拒绝路径上的原则回执文案（PRI-1184 / F4）。
  
  - `principles-disciple`（patch）：共享生产门（`accountSharedDeny`）现在返回与 legacy hook 路径相同的 owner-facing block 结果，`principle_receipt_block_copy` 在共享路径重新有真实生产者；OpenClaw 适配层对 deny 保留插件返回的阻断结果（返回非 block 值时不会把 deny 降级为放行）。仅恢复既有回执文案，不新增判定分支、不改变 `allow` / `deny` 语义，故为 patch。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；无安装器侧逻辑改动，仅随载荷刷新版本。
- Updated dependencies [028c0c5]
  - @principles/install-layout@0.8.0

## 1.150.3

### Patch Changes

- 96d8a69: 收敛 OpenClaw 对同一 tool call 的二次评估，行为对齐共享门。
  
  - `@principles/host-runtime`（patch）：共享门对非阻断判决（`auto_correct` / `requireApproval` / 普通放行）在 `metadata` 中补齐 `matched` / `ruleId` / `principleId` / `ruleReason` / `correctionProposal`。适配器据此可直接记录并应用共享门已经得出的判决，无需为同一 tool call 再评估一次。全部为新增可选字段，未消费这些键的适配器行为不变；`allow` / `deny` 的最终判定口径未改。
  - `principles-disciple`（patch）：OpenClaw 适配层在共享门给出 `auto_correct` / `requireApproval` 后不再回落到 legacy `handleBeforeToolCall` 重新评估同一 tool call，非阻断判决的记录与应用改由共享 handler 使用上述元数据完成。这是同一输入的内部一致性修正（消除重复评估及其潜在的观测差异），不新增对外接口，也不改变阻断/放行的判定语义。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边），插件行为修正需要随安装器一起发布；无安装器侧逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：三处改动都不新增宿主可见能力、不改变 `HostEventResult.decision` 的语义、不新增配置或开关；只消除同一 tool call 的第二次评估并把既有判决事实透出给适配器。`create-principles-disciple` 的 patch 由仓库 C4 装配规则要求（`principles-disciple` release 必须同时 release 安装器），不是额外功能。按仓库 changeset 约定均属内部行为修正，故为 patch。若评审认为 `host-runtime` 的 metadata 增量应被视为对外契约扩展，可上调为 minor——本次按 patch 记录，理由如上。

## 1.150.2

### Patch Changes

- 85cfaed: 修复 Codex 更新链的合并后评审发现（#2505 后续加固）：
  
  - `reconcileInstalledPlugin` 在 `codex plugin add` 刷新成功后，复核载荷 pin 是否真的追上本次发布的 canonical 运行时。当 Marketplace 源 checkout 自身落后时（刷新"成功"但载荷原地不动），不再返回 success/updated（旧语义会打出 "payload refreshed 0.3.19 → 0.3.19" 的误导性成功），而是 fail-loud 报 `manualActionRequired`，下一步指向"先更新源 checkout（git pull），再重跑安装器"。
- 9037557: Examiner evaluation loop: study eligibility is now one server-side authority, so the pre-check and study creation cannot disagree; the configure and report pages surface guidance, retryable error states and an Owner summary. The eligibility payload also no longer exposes server-side absolute paths to the browser.

## 1.150.1

### Patch Changes

- 62f5e4d: 修复 #2505 引入的 Windows 路径空格回归：安装器不再把所有命令都交给 cmd.exe，只有 `codex` 这类裸 shim 才走 shell，`process.execPath`（如 `D:\Program Files\nodejs\node.exe`）改为直接 spawn，Codex 的 PLUGIN_DATA 运行时可正常按载荷 pin 落地。
  
  - `codex-host-installer.ts`：新增 shell 判定——裸命令名走 shell（`.cmd`/`.ps1` shim 需要），绝对路径或含分隔符的可执行路径直接 `spawnSync(file, args)`，避免命令字符串被空格截断。
  - `installer.ts`：`Install summary:` 的非 Codex 宿主改用规范运行时的布局（`<runtimeDir>/<component>/package.json`），不再把 OpenClaw / WorkBuddy 误读成 `runtime not verified`。
  - 新增回归测试：真实 spawn 含空格的 node 路径并断言子进程收到的完整 argv；同时断言裸 `codex` shim 仍能被 shell 解析。
- f086288: 修复 Install summary 中 Codex 恒显示 `runtime not verified` 的路径拼接缺陷（#2505 回归）。
  
  `summarizeTouchedHosts` 用 `resolvePluginDataRoot()` 拿到的是 PLUGIN DATA 根目录，却直接交给
  `readInstalledRuntimeCohort()` —— 该读取器会在传入目录下追加 `node_modules`，而 Codex 的运行时
  实际位于 `<plugin-data>/runtime/node_modules`。因此即使本次安装已把 Codex 刷新到载荷 pin，
  安装摘要仍打印 `runtime not verified`，误导 Owner 以为运行时没有装好。
  
  修复方式：先按 `resolvePluginDataRoot()` 解析根目录，再追加 `runtime` 后读取；显式注入的
  `codexRuntimeDir` 语义保持不变。新增回归测试走生产默认路径（仅设置 `CODEX_HOME`），修前失败、
  修后通过。
- 030e0cf: Console 证据链以中性措辞展示「智能体报告，拥有者已授权」来源。
  
  - `EvidenceChainRecord` 增加可选只读 `provenance`，来自既有 `tasks.diagnostic_json`（不新增列、不做迁移、不新建真值）。
  - `pd-console` 对 `agent_reported_owner_approved` 使用中性 i18n 文案；旧三值展示不变，内部枚举不出现在界面。
- 2efe4a0: Pain Ingress v0.8 收尾（T22 / T03 / T17）：
  
  - 锚点结构化补齐：`diagnostic_json.anchor = {type, ref}` 现在对 `owner_expectation` / `established_principle` / `agent_instruction` 三类锚点都会写入；写侧与读侧共用同一份 `PainAnchorSchema` / `parsePainAnchor`，避免两份手写结构漂移。`deviationAnchor` 语义未变。
  - 诊断器消费：`DiagnosisTargetSchema` 与 `DiagnosticianTaskRecord` 均带 `anchor`；`SqliteContextAssembler` 把 `diagnostic_json.anchor` 当不可信输入解析（非法则丢弃并在 `ambiguityNotes` 说明，不猜测）；根因提示词在锚点存在时输出 ANCHOR 块，指明"行为是相对哪个要求被衡量"，并修复了包装层转发遗漏（与 PRI-844 同型）。
  - 两份 `pd-pain-signal` Skill（Codex/OpenClaw 共用插件与 WorkBuddy 插件）按实际实现改写：MCP `pd_submit_pain` 参数与三种锚点格式、`painType` 可省略但 `principle_deviation` 只适用于原则锚点、严重度不可自提、仅本次授权、后台禁止、失败回执（`refused` / `failed` / `submit_unconfirmed`）的阅读方式；原生入口（`PD记录痛苦：` 前缀、`/pd-pain`、Codex 实时回合的 `pd pain explicit`）与锚点式提交明确区分。
  - SPEC / TD 中"只落文档、代码未改"的过期状态描述已更正为已实现，并保留真实环境验收项为待执行。
- 389477a: B2：工具语义的 `canonicalKind` 成为提取提示的唯一权威。`buildRuleHostAction()` 此前在同时收到显式 `isBashTool`/`isWriteTool`（宿主粗筛 Set）与 registry 解析出的 `canonicalKind` 时，显式提示优先——一旦两者对同一原始工具名给出不同分类，生产侧提取的 `normalizedPath` 会与 replay（只读 registry）不同，路径规则因此在回放中命中、在生产中不命中。现在只要提供 `canonicalKind`，提取提示一律由它派生；宿主 Set 只保留“是否进入 gate”的粗筛作用。OpenClaw hook 两处调用同步移除重复的提示参数。默认行为不变：现有三宿主声明与 `constants/tools.ts` 同源，当前工具名下新旧结论一致。
- 746e55d: B3：hook 与 replay 共用同一个工具语义解析入口。`resolveHostToolSemanticsForHook()` 以“workspace 持久化声明 → 宿主静态声明 → baseline”为优先级解析 `canonicalKind`：声明中出现的原始工具名以声明为准（与 replay/证据/Console 读取的是同一份 `.pd/host-tool-semantics/*.json`），声明未覆盖的静态名继续补齐，避免陈旧声明截断宿主当前工具面。声明损坏或跨宿主冲突时返回带 reason/nextAction 的类型化失败，绝不静默回退成空 registry；消费方（OpenClaw gate、Codex/WorkBuddy pd-hook）保留可用性——退回宿主静态声明并在 stderr / logger 留下可观察诊断（rc-9）。
  
  修复前：同一 workspace 中若持久化声明把 `exec` 记为 `write`（或声明了静态表没有的工具名），OpenClaw gate 仍按静态表判为 `execute`，生产侧提取出 `out.txt`，而 replay 得到 `<tool:exec>`，同一条路径规则在回放命中、在生产不命中。现在两端一致。
  
  OpenClaw 的接入模块刻意放在 `hooks/hook-tool-semantics.ts` 而非 `constants/tool-semantics.ts`：后者位于 `rulehost-evidence` 卫星包路径上，引入 host-runtime barrel 会把整条 LLM 依赖图拉进卫星包（satellite-purity / OPT-002）。

## 1.150.0

### Minor Changes

- f1cf77b: `pd runtime activation promote` and the Console activation page now show why a
  promotion is not ready, check by check (5B).
  
  - CLI text output prints a `Criteria:` block: `[PASS]` / `[FAIL]` / `[----]`
    per check id with its reason code, plus evidence rows such as
    `shadow_observed: 19 / 20 (shortfall 1)`. `[----]` is used for
    `not_evaluated`, so an unrun check is never displayed as a pass.
  - CLI `--json` output includes the same `criteria[]` array on both the
    `would_promote` and refusal payloads.
  - Console renders the hard checks and an "evidence shortfall" block from the
    same read-only projection; the UI does not compute thresholds itself and no
    new write path is introduced. Missing `criteria` remains valid for older
    payloads, and malformed entries are rejected rather than rendered.
  - zh-CN and en-US strings are added for `not_evaluated` and the evidence rows.
  
  Minor: the CLI machine-readable payload grows a field and the command's text
  output changes. No exit code or readiness threshold changes.

### Patch Changes

- 59a2370: 修复三宿主更新一致性：升级与首装都会覆盖本机已安装的宿主，Codex 插件载荷与 PLUGIN_DATA 运行时原地对齐（无需卸载重装），并让 `pd-status` 如实报出载荷、运行时与市场源 checkout 的漂移。
  
  - 安装器新增 `detectInstalledHosts` / `planUpgradeHosts`：按已有安装清单与宿主注册事实（OpenClaw 扩展目录、Codex marketplace 注册与缓存、WorkBuddy 插件注册表）判定已安装宿主，升级与首装都纳入刷新范围；新发现的宿主显式打印一行提示，不静默多改。
  - 安装结束输出逐宿主摘要 `Install summary:`，并写入 `InstallResult.hostSummary`：这次实际动过的宿主、落到的运行时版本与配置动作；未触碰的宿主不出现。
  - Codex：当插件载荷 pin 落后于规范运行时，用 `codex plugin add` 原地刷新载荷（Codex 缓存据此发现新版本），再由 `pd-setup.cjs` 把 PLUGIN_DATA 运行时对齐到自身 pin；失败时给出 `manualActionRequired` 与 `codex plugin add` 下一步，不再建议卸载。
  - `pd-status` 快照检查：载荷 pin 落后已安装发布、或本地 marketplace 源 checkout 落后 `origin/main` 时报 degraded 并给出可执行的下一步，不再在源已落后时谎报「与市场源一致」。
- 0afc6b3: SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8：Agent 痛点入口四阶段落地。
  
  - 阶段 1：Core Pain Submit Capability、anchor 校验、统一 Origin/Provenance；`evaluatePainIngress()` 增加 MCP 专用分支并排在通用 Unbound 分支之前。
  - 阶段 2：MCP `pd_submit_pain` 契约面；超时返回 `submit_unconfirmed`，并以 `taskId = diagnosis_<painId>` 做限时只读回查（found/not_found/read_error），不取消写入、不自动重投。
  - 阶段 3：四类写入点统一 `DEFAULT_PAIN_SCORE = 40`（`moderate`）；MCP 路径恢复 Observability，`pain_events` 可见。
  - 阶段 4：Console L2/L2b；OpenClaw tick 增加 L3 自动诊断（每轮最多 1 个，失败保留 pending，flag `openclaw_diagnostician_consumer` 可关）；安装器废弃旧 `pd-record-pain` skill（仅重命名字节命中已发布载荷的副本，用户修改副本保留并告警）。
  
  MCP 写能力仍受 OG-4 门禁约束：生产入口不开启，`tools/list` 不含 `pd_submit_pain`。
- 09a1205: B1：非法的 RuleHostResult 统一 fail-closed 归一化。新增可选 `degraded` 标记与 `normalizeRuleHostResult()`：无法读取的规则输出不再被静默丢弃（此前 production gate 记 warning 后 continue，可能被其它规则的 allow 覆盖），而是归一化为带 `degraded.reasonCode='invalid_result'` 的 `requireApproval`，继续保持脱敏可见（warning / unhealthy 证据）。`matched=false` 仍表示“无意见”，由归一化函数单点应用既有 PRI-439 语义。合法结果原样透传，默认行为与阈值不变。注意：本次只到共享门 / legacy 评估器的裁决契约层；宿主是否会因此拦截调用仍取决于宿主能力（OpenClaw 目前只记录 `requireApproval` 事件，Codex 只读取 `metadata.ruleDecision`），本变更不新增宿主拦截。

## 1.149.0

### Minor Changes

- 3f6ab0d: Console now surfaces the rule compatibility scan (5B-F), including the active rules the scan could not read.
  
  - New read-only endpoint `GET /api/runtime/compatibility-scan` exposes the same scan the installer preflight and `pd runtime compatibility-scan` use, reduced to a reason-granular view: `status`, `scannedActivations`, `unscannable[{reason, count, sampleActivationIds}]` and `findingsTotal`. It never returns per-row findings or the workspace path.
  - The activation page renders that view as a companion block: the scan status, one line per unscannable reason (`reason=count (sample: …)`), an explicit "no unscannable rows" empty state, and a visible degraded reason when the endpoint fails.
  - Additive only: no existing payload changes, and the block is supplementary — a scan failure never blocks the activation list.

### Patch Changes

- 3f6ab0d: 安装器在升级前兼容性检查中显式呈现"无法扫描的 ACTIVE 规则"（5B-B）。
  
  此前 preflight 只消费 `(ok, status)`：新增的 `incomplete` 会被严格协议判成
  `scan_failed`（硬拒绝），而 `skipped` 完全被丢弃——即"有规则没验到"既可能
  误拦，也可能无声。
  
  - `parseCompatibilityScanStdout` 接受 `ok=true + incomplete`，并校验、保留
    `skipped: [{ reason, count, sampleActivationIds }]` 与 `scannedActivations`
    （rc-1/rc-4）。**不允许 `clean` 携带非空 `skipped`**：该组合视为协议矛盾并
    fail closed，保证任何消费方都无法把 `incomplete` 降级成 `clean`。
  - 安装流程逐条打印 `reason=count (sample: …)` 与下一步命令，**不阻断**。
  - `scannedActivations === 0` 且存在 skipped 时，输出一级警告块
    （"THIS UPGRADE DID NOT VERIFY ANY RULE COMPATIBILITY"），并在安装结束摘要
    中重复一次；`success` 不变。
  - `InstallResult` 新增可选 `compatibilityWarnings?: string[]`（仅在非空时出现），
    使 `--json` 模式也能看到同样的告警。
  
  Patch：仅新增可选结果字段与告警输出；拒绝口径只放宽了原本会误拦的
  `incomplete`，`clean` 携带 skipped 反而从"被接受"收紧为"协议矛盾"。
- Updated dependencies [1042164]
  - @principles/install-layout@0.7.0

## 1.148.11

### Patch Changes

- ca055cf: Owner decision inbox (Console) now counts and attributes entries it skips or fails to read, instead of dropping them silently.
  
  - Public result type change: the `GET /api/governance/owner-decisions` data payload (`OwnerDecisionListResult`) gains a **required** `readIssues` array. Consumers of this payload must handle the new field; an empty array means nothing was skipped.
  - Shadow RuleCode entries previously swallowed by `catch { continue; }` are now aggregated per reason (`owner_review_read_failed`, `readiness_not_actionable`, `shadow_scan_unavailable`) with a bounded sample of activation ids (max 5) and a short detail (max 200 chars), so "nothing pending" and "cannot read" are no longer indistinguishable on the page.
  - No change to inbox item selection when every read succeeds: `readIssues` stays empty.

## 1.148.10

### Patch Changes

- 93288c7: PRI-872: add a fail-closed PD home contract so a second (experiment) instance can run on the same user account without touching the production installation.
  
  - `resolvePdHome()` / `PD_EXPERIMENT_ROOT` (install-layout): the single authority for "which PD home does this process own". Production keeps the historical `os.homedir()` derivation; an experiment root derives `.pd`, `.pd-console`, `.openclaw` and `.codex` under itself. Unusable values (empty, relative, missing, not a directory, overlapping `~/.pd`/`~/.pd-console`/`~/.openclaw`, or a derived path linked outside the root) return a structured refusal — never a silent fallback to the real user home.
  - `create-principles-disciple`: the detached bootstrap executor resolves its PD home through the same contract, so an experiment console's update transaction can never target the production runtime.
  - pd-console: every user-level path (workspace registry, update page/history, bootstrap executor lookup, backups, gateway config) now derives from that resolution instead of `os.homedir()`; an experiment instance defaults to console port 13100, refuses product updates (`experimental_instance`) and refuses machine-level `openclaw gateway stop|start` (its gateway is a foreground `openclaw gateway run` owned by the launcher). New `npm run dev:console:experiment -- --root <abs dir>` starts the isolated instance with port preflight and child-process lifecycle.
- Updated dependencies [93288c7]
  - @principles/install-layout@0.6.0

## 1.148.9

### Patch Changes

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

## 1.148.8

### Patch Changes

- 87a6af5: chore(release): re-materialize the npm installer channel for product version 2.8.6
  
  The product version bump (`#2470`, root manifest 2.8.5 → 2.8.6) landed after the
  previous Version Packages cohort was merged, so the published installer
  manifest's `gitHead` still resolves to a commit whose root manifest says 2.8.5.
  The signed channel's PRI-1103 guard builds assets from that cohort and refuses a
  product version the npm channel does not pin, which would leave 2.8.6
  undeliverable to installed runtimes. This patch re-publishes the installer from
  the post-bump commit so `product_version=auto` (2.8.6) resolves against a
  published cohort.
  
  No runtime behavior changes; only the installer's diagnostic version moves.

## 1.148.7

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

## 1.148.6

### Patch Changes

- 0c2d610: Refresh already-installed sibling host bindings when the shared runtime is replaced. `install()`/update previously ran only the target host's installers, so a default `--host openclaw` update replaced `~/.pd/runtime` (new MCP server) while WorkBuddy's marketplace and engine-cache `mcp-binding.json` stayed pinned to the previous version; WorkBuddy's launcher then failed closed with `binding_version_mismatch:0.2.1!=0.3.2`. OpenClaw self-heals at plugin registration (`ensureMcpBinding`), WorkBuddy has no such runtime path. The install transaction now snapshots the hosts already recorded in `~/.pd/install.json`, and before writing the manifest re-runs each uncovered host's own host installer (best-effort: failures are logged with reason + next action and never roll back a successful host). Codex's binding is unchanged by design: it is generated only by the manual `$pd-control setup` step after a plugin payload update.

## 1.148.5

### Patch Changes

- 698de3f: feat(principles-core): PRI-1161 hoist the per-block directive boilerplate into the shared header
  
  The shared directive renderer (`renderPrinciplesToDirectives`) no longer repeats "Apply this as an active behavior constraint. Do not treat this as background context." inside every directive block; the instruction is stated once in the shared header ("These directives are mandatory active behavior constraints for this session, not background context, unless they conflict with safety, security, or higher-priority system policy."). Per-principle body, directive id, authority attribute, escaping and the `<directive>` slice boundaries are unchanged; budget arithmetic stays exact because `measureSharedDirectiveBlockChars` / `sharedDirectiveBaseChars` derive from the same builders (header +53, each block −86). Selection/refill changes under tight budgets are explained by the unchanged packing rule. Goldens and tuned fixtures updated to the new renderer bytes.

## 1.148.4

### Patch Changes

- 6b5a4cc: Adaptive Activation config compat: declare the `principleId` mapping identity in the plugin manifest `configSchema` (`adaptiveActivation.properties`, `additionalProperties: false` retained). The #2436 runtime reader already accepted this key, but the undeclared key made any principleId config fail the host's load-time plugin-config validation and take down the entire plugin (PRI-1119 PR #2448 blocker 2). Legacy pinned `(artifactId, activationId)` configs are unaffected: identical keywords, identity arbitration stays at the runtime reader (mixed/partial/blank-identity configs keep failing closed to Native at runtime, not at load). The installer bundles the plugin, so it ships the corrected manifest in the same release.

## 1.148.3

### Patch Changes

- 73c5ea7: Dependency bump: tuf-js from 6.0.1 to 6.0.2 (installer runtime dependency, shipped inside create-principles-disciple).

## 1.148.2

### Patch Changes

- 517e338: feat(openclaw-plugin,host-runtime): revision-resilient adaptive delivery mapping via current principle identity (PRI-1140)
  
  The `adaptiveActivation` mapping may now name a `principleId` instead of a pinned `(artifactId, activationId)`. On a delivery-signal round the provider resolves it to the at-most-one currently authorized prompt activation (`resolveCurrentAuthorizedActivationByPrincipleId`, read-only), so an Owner prompt revision no longer silently kills the intervention until the plugin config is edited by hand. The principle path packs additively (`additiveOnly`): it never squeezes out content the native assembly already holds — such a placement keeps the native assembly and records `would_displace_native_assembly`. The pinned mapping and the controlled-admission path are unchanged; a config without `principleId` behaves byte-identically.

## 1.148.1

### Patch Changes

- 498016c: Write the post-assembly presence observation to the event log when it is recorded, so a one-shot host that exits on its own no longer loses it (PRI-1152).

## 1.148.0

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

## 1.147.19

### Patch Changes

- 251f762: Close the WorkBuddy install-transaction gap: a failure in any post-registration stage (governance workspace init, LLM runtime profile, install manifest, governance flags) used to leave the just-completed plugin registration in place against a governance state that never materialized. The install now snapshots every PD-owned mutation target (settings.json, installed_plugins.json, the incoming cache version dir, ~/.pd/install.json, the governance config) BEFORE the first host mutation and restores them in reverse order under hash guards — files changed concurrently after PD wrote them are never clobbered and the failure reports ROLLBACK_INCOMPLETE with the preserved evidence path instead of a claimed restore. First installs remove this attempt's registration/cache; upgrades restore the previous payload byte-identically (verified by digest). The governance workspace directory is never auto-deleted: a fresh workspace from a failed attempt is preserved and reported. Successful installs discard the transaction evidence copy.
  
  Safe-upgrade hardening (2026-11-08): an upgrade whose pre-upgrade cache backup cannot be created or whose backup content does not digest-match the payload it copied is REFUSED before any cache replacement (the previous version stays installed and usable). The rollback never deletes the current cache before its replacement material is proven: the backup must exist and digest-match, the restore is staged and verified in an isolated temp dir, the swap runs as renames with no absent-cache window, and a missing/corrupted backup refuses the destructive step while preserving the current payload and reporting ROLLBACK_INCOMPLETE.
  
  Owner-review remediation (2026-11-08): snapshots are now raw byte `Buffer`s compared byte-for-byte and restored byte-for-byte, so host files containing invalid UTF-8 survive a rollback unchanged. A file that no longer matches the exact bytes PD wrote is never overwritten; its original snapshot is persisted to a recovery directory with a manifest containing the original path, snapshot file and SHA-256 so an operator can verify the evidence. New PD-created files are moved aside and re-verified before deletion, and both upgrade and fresh-install cache removals re-hash the moved payload before discarding anything. A committed `rename` followed by a failed temp-directory cleanup is now reported as a real write (`AtomicReplaceCleanupError`) and registered in the transaction, so install.json / governance config changes are actually compensated. Governance-workspace initialization writes and every config write are tracked; an engine registration that already committed before a later stage now runs protected compensation. The error report distinguishes complete from partial rollback and states whether the cache backup is verified, missing, corrupt or unreadable, with concrete recovery paths and next actions. The read-then-rename guard is explicitly documented as best-effort, not an atomic CAS: a non-cooperating write inside the final OS-level window cannot be eliminated and must be reconciled manually from the preserved evidence. The regression suite now uses isolated fixtures and deterministic write/copy/rename fault injection (no OS permission tricks) and asserts the real filesystem state across 21 scenarios.

## 1.147.18

### Patch Changes

- 20719c6: Fix the `--host all` / Codex install contract: `CodexHostInstaller.install` now reports the Codex end state honestly (Marketplace already installed / manual Marketplace step required / state unverifiable) via the new optional `HostInstallResult.manualActionRequired` flag instead of returning a plain failure, so a pending Codex Marketplace install no longer aborts the whole install transaction — an already-successful OpenClaw install stays intact and the shared runtime is not rolled back. The aggregate result is an explicit partial completion (`success=false`, `manualActions[]` in the `--json` output, non-zero exit, per-host MANUAL ACTION REQUIRED text); a re-run after the manual `codex plugin add principles-disciple@principles` converges idempotently. `--host all` still never includes WorkBuddy.
- bbdcb50: Separate the four independent WorkBuddy host facts in `pd health --host workbuddy` — plugin registration (registry), plugin enablement (settings enabledPlugins), governance flag state (ENABLED / EXPLICITLY_DISABLED / DEFAULT_OFF / UNKNOWN, an explicit Owner opt-out is never folded into a generic OFF), and an explicit runtime boundary (RUNTIME_PROBE_NOT_PERFORMED + MODEL_TOOL_CALL_NOT_VERIFIED; pd health stays read-only, never starts the host or the MCP server). The registration/enablement judgment and the host config paths move to @principles/install-layout as the single authority (getWorkbuddyHostConfigPaths / interpretWorkbuddyPluginState) — installer, `status` and `pd health` now resolve the same paths and apply the same rules; the installer delegates instead of owning a second judgment. A complete MCP payload implies nothing about registration or enablement. Verified: a WorkBuddy-only machine reports INSTALLED at the top level (negative control included).
- Updated dependencies [bbdcb50]
  - @principles/install-layout@0.5.0

## 1.147.17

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

## 1.147.16

### Patch Changes

- 97a50b9: feat(openclaw-plugin): freeze prompt presence expectations in before_prompt_build (PRI-1119)
  
  The hook now returns `injectedExpectations` — the per-activation frozen body
  texts (post size guard) injected into `prependSystemContext`, with
  `bodyComplete` marking truncated fragments. Memory-only; consumed by the host
  wire checkpoint (prompt presence check). Requires the host-side carrier support
  (openclaw ai/prompt-presence-check branch) to take effect; older hosts ignore
  the field.

## 1.147.15

### Patch Changes

- 6278ec3: core: `abstraction_layer_v1` is retired to a `gone` tombstone (PRI-1137). The flag ID stays in the contract, but a stale `enabled: true` in user config can no longer re-enable the legacy prompt route — it yields the existing "cannot be re-enabled" warning instead. No config migration is shipped and user `.pd/config.yaml` is never rewritten.
  
  host-runtime: **major** — the published barrel (`export *`) removes public API: `shouldUseSharedHostRuntime`-era helpers are gone from the plugin surface and the rotation signal changed shape (`productionRotates: boolean` → `productionRotation: 'rotates' | 'does_not_rotate' | 'unknown'`, `productionRouteRotates()` → `productionRouteRotationState()` / `hostRotationCapability()`), because a boolean could not express "no single host is bound" without lying that every host is FIFO. OpenClaw gains a single shared prompt route with an optional `roundKeyProvider` (PRI-1137); only OpenClaw injects a real session-turn ordinal and Codex/WorkBuddy remain FIFO without round authority. A round key is issued ONLY for a persisted user turn of this invocation (heartbeat/empty-message/resolution-failure/write-failure all degrade to `legacy_fifo_prefix_v1` observably); run retries replay their own persisted ordinal. The shared packer decides by exact additive arithmetic over per-block measurements (one render per pack instead of O(N²)) — output byte-identical. `checkPromptArtifactDeliverability` accepts an `authority` override (approve-time prechecks bill the `owner` annotation they stamp) and refuses `unconfirmed` when the authority join read breaks.
  
  pd-cli: `prompt-capacity-measurement.mjs` measures the same single production route; the per-budget oversized statistic now covers the whole corpus (FIFO's early stop hid later oversized candidates).
  
  principles-disciple: **major** — the plugin's public module surface removes the deleted route-gate exports (`shouldUseSharedHostRuntime`, `runtimeGateCache`, `runtimeGateFor`). The three prompt hooks no longer branch between plugin-local and shared rendering; every standard host goes through the shared runtime. Signal collection, adaptive activation, controlled admission, manual owner pain, prompt enrichment, receipts and delivery evidence are retained. Frozen wire literals (`legacy_fifo_prefix_v1`, `fair_rotation_v1`, `runtime_v2_prompt_activations_injected`, …) are unchanged. The after_tool_call adapter now forwards `toolArgs` (the SDK's after-event field) to the shared evidence kernel and surfaces its degradation (`trajectory_db_not_found` etc.) in logs and hook-execution records instead of recording a blind success.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 1.147.14

### Patch Changes

- d36724c: core: the `runtime-v2` generation name is gone from the code surface (PRI-1136). The directory `src/runtime-v2/` is now `src/runtime/`, the `@principles/core/runtime-v2` subpath (and its 17 sub-subpaths) is now `@principles/core/runtime`, and the TypeScript identifiers that spelled the generation were renamed (`RUNTIME_V2_PRINCIPLE_BUDGET` → `RUNTIME_PRINCIPLE_BUDGET`, `RuntimeV2SchemaVersionSchema` → `RuntimeSchemaVersionSchema`, `recordRuntimeV2ActivationsInjected` → `recordRuntimeActivationsInjected`, …).
  
  This is a **breaking** subpath change for any package that imports `@principles/core/runtime-v2`: the old specifier no longer resolves. Every in-repo consumer moves in the same commit; the OpenClaw plugin bundles core through esbuild, so installed plugin builds are unaffected.
  
  Frozen wire values did **not** change: `runtime_v2_prompt_activations_injected`, `source: 'pd-runtime-v2'`, `pd-runtime-v2-diagnosis` and the other §4 literals keep their exact bytes. The prompt header `Runtime V2 activated principles:` is also unchanged — the golden characterization tests still pass byte-for-byte.
  
  host-runtime: import paths follow the rename; no behavior change. The exported constant `RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS` was renamed to `RUNTIME_EVENT_LOG_CANDIDATE_DIRS`, but the old name stays as a `@deprecated` alias of the same frozen array so `^2.2.0` consumers do not break on a patch release.
  
  pd-cli / pd-mcp-server / codex-adapter / workbuddy-adapter: their compiled output imports the core subpath, so they must be republished in the same version pass — otherwise an installed copy keeps resolving the removed `@principles/core/runtime-v2` specifier. Package-level public API is unchanged; patch only. **Observable CLI contract:** `pd demo story-a --json` adds the generation-neutral `isRuntimeExclusive` field and retains `isRuntimeV2Exclusive` as a deprecated compatibility alias for existing consumers.
  
  principles-disciple: the two shipped payload scripts accept both core subpath generations (`@principles/core/runtime` for Core 5.x, `@principles/core/runtime-v2` for the currently pinned Core 4.1.0), so the plugin keeps working before and after the pin move. Payload changed, so the host cache version is bumped.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.

## 1.147.13

### Patch Changes

- 0508343: Add a default-off controlled-admission path for adaptive principle prompts.
  
  When no operator admission is configured the runtime behaves exactly as before. When an admission document is supplied through `PD_AA_ADMISSION_FILE`, a single request may be admitted: the shared `adaptivePriorityProvider` entry claims the admission and hands it to `before_prompt_build` for the same request, replay attempts are rejected, and `consumedAt`/`consumedBy` are written atomically under an exclusive lock. `@principles/core` additionally exports `validateControlledAdmissionBinding` and `canonicalAdaptiveMappingSha256` for the host adapters that bind an admission to a request.

## 1.147.12

### Patch Changes

- a902255: core: add `TRAJECTORY_REQUIRED_COLUMNS` and `convergeTrajectorySchemaVersion` — one declaration of the columns trajectory.db must carry and one writer of its `schema_version` row (PRI-1135). Both are module-level exports of `runtime-v2/trajectory-schema`; the runtime-v2 barrel surface is unchanged.
  
  host-runtime: drop the duplicate hand-maintained column list and import the core constant instead. Because host-runtime now names an export that this core release introduces, both packages must ship in the same version pass — a host-runtime-only release would resolve `@principles/core@4.1.x` and fail at module link time.
  
  principles-disciple: the bundled OpenClaw plugin's trajectory lifecycle now delegates the `schema_version` row to core instead of writing it inline; no user-visible behavior change.
  
  create-principles-disciple: the installer bundles the plugin, so it follows the principles-disciple patch above (same version pass).

## 1.147.11

### Patch Changes

- fbe9d79: PRI-1110 follow-up (P2): the executing-manifest walk now keeps the real read
  failure (for example `manifest_too_large`) instead of letting a shallower
  directory without a `package.json` replace it with `manifest_ENOENT`. Evidence
  notes therefore name the actual reason the plugin version is `unknown`. The
  bounded-read and module-load-binding tests now assert the exact byte count,
  degradation result and reason code.

## 1.147.10

### Patch Changes

- 440aa63: PRI-1110: AA invocation journal now records the minimal effective configuration
  identity for each invocation (host, runtime mode, executing plugin version,
  confirmed hook-set fingerprint, evidence coverage). Fields the running host
  cannot prove stay `unknown`; one frozen snapshot is taken when the invocation
  opens and is reused by its terminal record, so a mid-invocation environment
  change cannot rewrite already-recorded evidence.

## 1.147.9

### Patch Changes

- 485894e: Connect bounded Adaptive Activation to OpenClaw prompt builds with explicit
  core exports, final authorization checks, invocation journals and safe Native
  fallbacks. Keep independent AA lab tools outside the historical EXM v4 module
  scan; preserve the original frozen assets and Owner review provenance.
- c3ef84b: `status` now reports the real WorkBuddy host state instead of only the static path checklist. It reads the three independent sources (installed_plugins.json registration, settings.json enabledPlugins, and the governance config's `host.workbuddy` / `workbuddy_live_keyword_pain` flags) and renders them through the same authority the install summary uses. An unreadable source prints UNKNOWN/UNREADABLE rather than a guessed value, and the status path never writes.

## 1.147.8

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
- 1132c11: PRI-1129: release payloads now ship `plugin/mcp/launcher.cjs` — the entry `openclaw.plugin.json` declares — and the build fails closed when a declared MCP entry is missing; `release-asset-smoke` asserts the extracted payload still contains it.
  
  The installer now also guarantees the other half of the same user-visible path: OpenClaw sanitizes the MCP child's environment (`PD_WORKSPACE_DIR` / `HOME` are stripped), so `pd-recall` can only locate the governance workspace through `~/.openclaw/principles-disciple.json`. The installer writes that PD-owned declaration on first install, leaves a compatible one byte-identical (idempotent), and refuses before any runtime mutation when an existing declaration names a different workspace or cannot be trusted (no silent overwrite, no cross-workspace recall).
  
  Correction to the earlier diagnosis: OpenClaw 2026.10.10 DOES materialize plugin-manifest `mcpServers`; it loads them lazily on the first agent turn. The real blockers were the missing payload entry and the unreachable workspace declaration.
- efae469: PRI-1130: `pd health` now verifies that every file entry declared by the installed plugin payload actually exists — across OpenClaw/Codex/WorkBuddy manifests, `.mcp.json` and `hooks/hooks.json` (including the legal `hooks` field form that points to a custom hooks JSON file) — and reports `declared_entry_missing` with the concrete missing paths instead of trusting the declaration. Any non-neutral MCP status (`CONFIG_MISSING`, `CONFIG_DRIFT`, `VERSION_MISMATCH`, `RESTART_REQUIRED`, `HOST_RUNTIME_NOT_VERIFIED`) now exits non-zero, so exit-code-only automation can no longer treat a broken host install as healthy; `HOST_NOT_FOUND` and `NOT_INSTALLED` stay exit-code neutral.
  
  The WorkBuddy installer no longer enables the plugin on install: `enabledPlugins[key]` follows the manifest's declared `defaultEnabled` (PD declares `false`), an existing explicit Owner `true`/`false` always survives upgrade/reinstall/Repair, and the installer never overwrites the Owner's choice.
  
  The install summary now presents the THREE independent post-install facts separately, sourced from the host itself: registration (`installed_plugins.json`), host enablement (`settings.json` → `enabledPlugins`) and governance (`host.workbuddy`). `HostInstallResult.pluginState` carries those raw facts; the summary prints e.g. `WorkBuddy plugin … INSTALLED / DISABLED` alongside `WorkBuddy governance … ON` and states that hooks stay inactive and `PD记录痛苦：` is not delivered until the Owner enables the plugin. An unreadable registry is reported as `REGISTRY UNREADABLE / NOT VERIFIED` (never `INSTALLED`), and a failed install prints no success lines at all.
- 1c1b91f: WorkBuddy: automatic Pain detection/correction is unsupported (the ingress evidence gate has no persisted observation writer, so automatic candidates never become Pain rows). The installer no longer enables `workbuddy_live_keyword_pain`, and install/status/docs copy now points to the explicit `PD记录痛苦：` prefix only.

## 1.147.7

### Patch Changes

- f3f5250: PRI-1102: the installer now verifies the restored runtime component tree (Console server + Console web entry, pd-cli entry, plugin bundle, OpenClaw plugin entries) instead of only the runtime root, and reports an honest "NOT usable — incomplete" rollback state naming the missing components. A dangling plugin link is removed only when the missing target is confirmed (ENOENT/ENOTDIR); any other filesystem error fails closed and preserves the link.

## 1.147.6

### Patch Changes

- 46cbdab: Remove the Global Friction Index (GFI) mechanism end to end (SPEC `GFI_COMPLETE_REMOVAL_SPEC`).
  
  - BREAKING: friction scoring, mental mode / fatigue state, `GFI_SLICE_RESET` and the `tool_calls.gfi_before` / `gfi_after` columns are gone. `trajectory.db` is migrated when PD opens it: the two legacy columns are dropped and pending empathy confirmations are closed as `abandoned` / `gfi_removal`. A database whose legacy columns cannot be dropped now fails loudly (`trajectory_migration_failed:<reason>`) instead of being silently treated as canonical.
  - BREAKING: Rule Host input no longer carries `session.currentGfi`; `evolution.epTier` and `derived.bashRisk` enrichment are unchanged.
  - Owner-visible GFI surfaces are removed: `/pd-status reset`, `pd runtime health gfi`, the Console GFI health check and GFI status rows. Existing workspaces keep working after the automatic schema migration.

## 1.147.5

### Patch Changes

- 6e7b9d9: 安装器自愈脏环境：目标目录是悬空链接（上一次安装中断残留）时，不再以 ENOENT 中止安装。现在先判定目标形态——缺失则创建、悬空链接只删除链接本身后重建、真实目录与可解析链接原样保留——再执行写入。回滚文案也改为点名恢复状态中缺失/失效的路径，而不是声称「已恢复到之前的安装」。
- 0094f08: Console update check: stop surfacing a "version divergence" between the active release product version and the plugin-directory package version. They are independent version planes (`RELEASE_PROCESS.md`, "The three version planes"), so the comparison flagged every healthy installation (product 2.8.0 vs plugin 2.5.0). The check now reports only the signed active-release identity; the plugin copy stays a diagnostic read.

## 1.147.4

### Patch Changes

- 64f2d5c: Security (P1, follow-up of the PR #2319 review): installed sibling dependency
  links no longer accept path-traversal package names. Names are parsed
  structurally (unscoped = exactly one segment, scoped = exactly `@scope/pkg`)
  and `.`, `..`, empty segments, repeated `/` and `\` are rejected before any
  filesystem mutation, so `path.join()` can no longer normalize a name onto
  `node_modules`, the scoped parent or the component root that the physical-copy
  repair pass would recursively delete. Every entry is validated before any
  link is created, replaced or removed, the normalized link path must be a
  strict descendant of the component's real `node_modules`, and a symlinked
  `node_modules`/scoped parent or a sibling resolving outside the runtime
  directory is refused instead of followed. No dependency trimming,
  release-lock, runtime pin or user install directory is touched.

## 1.147.3

### Patch Changes

- b6aad62: G3 §10.5 (SPEC-PD-RELEASE-ARCH-SIMPLIFICATION-001 §10 item 5): the installed
  pd-cli and pd-console sibling dependency links are now materialized through the
  shared `ensureComponentFileDependencyLinks` helper, after the component
  dependency stage. The previous hand-rolled blocks short-circuited on
  `existsSync()`, so an npm-materialized physical copy silently won over the
  intended runtime sibling; the consolidated pass corrects physical copies,
  wrong-target and dangling links, and fails closed when a declared sibling is
  missing. No dependency trimming, release-lock, runtime pin or user install
  directory is touched.

## 1.147.2

### Patch Changes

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

## 1.147.1

### Patch Changes

- f02aa73: PRI-1066 recalibrates the model-aware prompt injection budget (`model_aware_v1` → `model_aware_v2`): the baseline doubles from 2000 to 4000 chars at the 128K reference window (hard ceiling 16000 → 32000, fallback 2000 → 4000, total ceiling derived per model), so an Owner-approved principle set stops filling the injection slot after a handful of principles. It also adds the `pi_catalog_model_id` tier (a provider-less model id that the installed catalog answers unanimously derives a real window instead of silently using the fixed fallback), records policy-version-skewed events as `foreignPolicyEventsSkipped` instead of dropping them silently, and removes the standing Focus-page "budget full" nag: `truncated` is the normal rotation state, so the notice now appears only when a host cannot fit even one principle and carries an actionable next step.

## 1.147.0

### Minor Changes

- b37c67f: Gate 4-F (PRI-1071): the installer bundles and deploys `@principles/pd-mcp-server` as a runtime sibling component (release-locks, release asset, npm-distributed components and files manifest all carry it). The WorkBuddy host installer writes the MCP launcher binding during marketplace materialization. Payloads older than the component deploy unaffected — the MCP server then fails closed with an honest missing-entry state.

### Patch Changes

- d825694: Gate 4 (PRI-1071) third remediation round — context isolation, real rollback acceptance, and registration-conflict safety:
  
  - OpenClaw: the host-wide `mcp-binding.json` is written only from an explicitly declared PD workspace (`PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `principles-disciple.json`). Without one, the stale binding is removed and `pd-recall` fails closed (`binding_missing`) instead of binding the `main` agent's workspace for every agent. Per-agent hooks keep their existing workspace resolution.
  - WorkBuddy installer: unchanged transaction semantics, now proven by a real fault injection — a read-only `installed_plugins.json` fails the registration commit after the cache swap, and the previous cache/binding/settings/registry are restored byte-for-byte, after which the real launcher still completes initialize / tools/list / tools/call.
  - All three hosts: a same-name MCP registration owned by another server stops the install/setup BEFORE any config, binding, or cache write; a PD-owned same-name entry is reused idempotently; different names coexist; malformed or unattributable configs fail closed. `pd health` reports `CONFIG_DRIFT` with `mcp_same_name_conflict` / `mcp_registration_unverifiable`.
  - `pd-mcp-server` startup logs a workspace fingerprint (SHA-256 prefix, never the path) so operators and acceptance runs can prove which workspace a process bound.
- Updated dependencies [fb70a87]
  - @principles/install-layout@0.4.1

## 1.146.10

### Patch Changes

- 4257de8: Phase B — Shared Correction Detection (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 / v0.3.1).
  
  Behavior contract changes (intentional, per the v0.3 spec):
  
  - Stage 1 (P-1): matched keywords inside paired quotes no longer constitute STRONG; third-person reported and negated contexts — and the downgraded colloquial terms `我说的是` / `都说了` — are Stage-2 candidates only. `他说这是错的` can no longer reach STRONG through the Codex bare-substring path.
  - P-2 (D5 reversal): LLM-learned keywords never earn `high` precision from TP/FP history; they only enter Stage 2. Owner-promoted and seed terms keep the weight-based rule.
  - P-3: a shared confidence gate (`evaluateStage2ConfidenceGate`) distinguishes CORRECTION / NONE / pending; low confidence and LLM errors are never a terminal NONE. Constants: 0.7 / 0.7, MAX_ATTEMPTS=5, TTL=72h.
  - Pending candidates: ambiguous Codex/WorkBuddy Stage-1 candidates are now persisted as `pending_llm_review` rows in the existing `governance_signal_admissions` table (zero DDL) instead of being silently dropped. New terminal decisions `resolved_none` / `abandoned`; `admitOne` returns the pending/terminal semantic instead of an empty `already_admitted` id. CAS claim/complete/settle, idempotent transitions, crash recovery, aggregate 60s / ≤2 candidates per worker cycle.
  - PainIngress: `ensureGovernanceDiagnosticianTask` derives provenance from `evaluatePainIngress` instead of hardcoding `host_context_bound`; `PainIngressCorrelationV1` gains a `workbuddy` variant; the diagnostician context assembler no longer drops `hostKind='workbuddy'`.
  
  Stage-2 classification is now constructed by one shared host-runtime factory (`createSignalClassifierForWorkspace` / `createSignalLlmClassifier`), used by both workers and the OpenClaw plugin; no second model runtime was added. `EARNED_PRECISION_MIN_TP` remains exported as a deprecated compatibility constant (no admission code consults it — D5 removed earned precision without breaking the public root export).

## 1.146.9

### Patch Changes

- bc268a4: Examiner v0.10.1 — Owner-controlled Behavioral Evaluation productization (SPEC-PD-EXAMINER-001 v0.10.1), shipped through the installer's pd-console payload. The single v0.9 page becomes a four-page Owner journey: Principle Evaluation (per-principle production evidence aggregate — runtime activation, prompt-injection projection with budget provenance, receipts, the intervention-evidence audit with an unpromoted confirmation ladder and agent_claimed/runtime_verified split; degraded lanes carry reason + nextAction, never "zero events"), Study Configuration (fixed challenge-suite catalog with the Gate 1 Gold boundary, host readiness requirements, honest experiment-vs-production difference), Execution & Evidence (frozen production snapshot with EXPERIMENT_CONFIGURATION_DIFFERS_FROM_PRODUCTION markers, fail-closed preflight, three run modes) and Evaluation Report (Report V2 ITT/fidelity/replay, limitations, a SEPARATE production-observation lane and the Owner decision handoff into the existing governance workflow — no new decision system). New read-only APIs: GET /examiner/principles/:id/evidence (before the lab gate — workspace facts, not lab facts), GET /examiner/suites, GET /examiner/hosts/openclaw/readiness. Study creation freezes real inputs: suite-selected cases (didactic-pair default / calibration-core six worlds), RUNTIME-derived RuleCode facts (target-scoped — other principles' rulecodes are baseline, a coupled target refuses with INTERVENTION_NOT_IDENTIFIABLE), real pain lineage in the frozen mapping, and production-snapshot.json. Async execution contract (§12.3): host-dry-run / f2-real-host answer 202 + runId with state derived from the study's existing events ledger, one live run per study (409 duplicate/in-flight), restart recovery to ABANDONED/RESULT_UNKNOWN (never auto-retried), zero model calls in dry-run (local OpenClaw CLI version probe via the lab's new read-only probeOpenClawCli), and F2 gated on an APPROVED Stage R authorization bound to the frozen study — accepted-and-bound settles loudly as NOT-ENABLED-THIS-ROUND with zero model calls. Acceptance: 14 route tests + 11 BDD scenarios + 6-scenario real-browser E2E journey (incl. the coupled-target refusal and historical-assets read-only) all green; i18n en/zh at full key parity under terminology governance.

## 1.146.8

### Patch Changes

- 0cea461: G3.2 build deduplication: build-once ledger with artifact identity (cohort+version+dist SHA-256), preamble verify for core/install-layout/host-runtime, Console skip flag with freshness gate. Cross-platform fixes: ERR-045 npm spawn, GNU tar relative paths, sha512sum backslash stripping.

## 1.146.7

### Patch Changes

- 5fa6fc9: **BREAKING CHANGE** — Pain Phase 0 safe cleanup (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 §6/§9, Phase 0). `@principles/core/runtime-v2` is a published subpath of the public npm package `@principles/core` (declared in `packages/principles-core/package.json` `exports`), and the following 13 symbols that were exported from it at baseline `9a2bd5efb` are **removed**. Any external consumer importing them must migrate; import sites inside this monorepo are zero (grep-verified) and none are re-added as deprecated stubs.
  
  Removed public exports:
  
  - Types: `AdmissionDecisionEvent`, `DiagnosisTaskCreatedEvent`, `EvidenceOnlyRecordedEvent`, `SkippedRefusedEvent`, `AdmissionEvent`
  - Functions: `createAdmissionDecisionEvent`, `createDiagnosisTaskCreatedEvent`, `createEvidenceOnlyRecordedEvent`, `createSkippedRefusedEvent`, `serializeAdmissionEvent`, `validateEventPrivacy`
  - Builders: `buildLlmDetectionObservation`, `buildEmpathyObservation`
  
  (All 13 were verified present in the `runtime-v2` barrel at the pre-change baseline; they had zero production consumers across the monorepo and no deprecated aliases are provided.)
  
  Behavioral retirement (same release): error is not Pain — the legacy Semantic Confusion detection execution path (llm.ts DetectionService funnel + detection-service.ts + detection-funnel.ts) and the LLM Paralysis trigger (stuckLoops branch) no longer create Pain events; the shared event-log/trajectory write points are now fed exclusively by the GFI branch, which is untouched (bounded retirement is Phase C; GFI differential behavior pinned by new tests). Fatal Intercept (before_compaction) no longer fabricates a tool_failure Pain with score 100 bypassing Evidence Triage/TriggerController; the safety interception and informational operational notes remain. Correction Sample Reject no longer produces host Pain from either writer (plugin TrajectoryDatabase + core trajectory-store mirror + the /pd-samples direct emit) — approve/reject, reason and sample_reviews audit rows are unchanged. The retired `thresholds.stuck_loops_trigger` and `scores.paralysis` pain_settings keys are removed from defaults (old files containing them still load — unknown keys are ignored). Historical pain_events rows (`llm_*`, `llm_paralysis`, `intercept_extraction`, `correction_rejected`) remain readable; no schema change, no new flags, no new abstractions. Net code deletion across 4 deleted modules; integrations unaffected beyond the removed imports.

## 1.146.6

### Patch Changes

- ded64b1: Dependency bump: @earendil-works/pi-ai from 1.2.0 to 1.4.0 (installer runtime dependency, shipped inside create-principles-disciple).
- a0dc3aa: Dependency bump: tuf-js from 6.0.0 to 6.0.1 (installer runtime dependency, shipped inside create-principles-disciple).

## 1.146.5

### Patch Changes

- 0020d2d: G2 release payload trim (SPEC-PD-RELEASE-FOOTPRINT-001): the bundled console payload no longer ships `console/dist/ui` (the tsc image of the UI sources — the browser runs the prebuilt dist/web bundle and the server imports nothing from it; consumer audit 2026-11-02), and the `release-manager` runtime component now ships only the transitive module closure of its real consumers (console update seam, deployed bootstrap executor, install-time authority probe) instead of a full second copy of the installer CLI dist. npm tarball −2.3 MiB unpacked / −305 files; self-contained asset payload −3.2 MiB / −430 files. The keep-set is computed from the compiled dist imports (scripts/release-manager-payload.mjs, shared with a guard test) so new runtime imports are tracked automatically; the npm CLI package still ships its complete dist.

## 1.146.4

### Patch Changes

- 9286940: Bump @inquirer/prompts from 8.7.4 to 8.7.5 (installer runtime dependency).
- 7f07f12: Bump @radix-ui/react-alert-dialog from 1.1.23 to 1.2.1 (runtime dependency of pd-console, shipped inside the installer bundle).

## 1.146.3

### Patch Changes

- a625198: PRI-1069/1070 G1 reliability (installer + pd-console, shipped inside create-principles-disciple): installer console verification now binds each probe attempt to the launched child via a one-shot nonce (old-console/foreign/proxy healthy responses are rejected fail-closed) and records attempt-level diagnostics; the probe child is terminated with a real bounded exit join, and an unconfirmed child defers destructive restore (restore_deferred). Rollback no longer deletes the live tree before restoring the backup — same-volume rename-aside with per-tree outcomes, partial-backup compensation, and machine-readable restore_incomplete markers that the Console recovery surface reports as needsRecovery instead of skipping terminal failures.

## 1.146.2

### Patch Changes

- 3e24e7b: Add an authenticated, bounded feedback revision for approved shadow RuleCode while preserving its artifacts, approvals and existing correction budgets. Provide system-owned recovery control semantics shared by production and replay, with a versioned input contract that rejects new artifacts on older Codex and WorkBuddy gates, so revised rules can preserve official recovery access without inventing command-prefix exemptions. Evaluation now also requires design-approval rules to keep the registered CLI recovery controls reachable.
  
  RuleCode activation identity is now versioned by the immutable artifact (`act_code_<ruleId>_<sha256(artifactId)>`, matching the prompt channel), so a revised artifact can no longer collide with the version it replaces; approving it retires the superseded shadow in the same transaction, with its own control state and an immutable supersede decision.

## 1.146.1

### Patch Changes

- bf7191f: Extract the pain-recall service into @principles/core as the Pain Recall Read Model and add the od-a-v1 Capability Facade (PRI-1068, SPEC-PD-AGENT-CAPABILITY-API-001 v0.5, MCP Gate 3). The `recallPains()` service moves from `pd-cli/src/services/pain-recall.ts` to the dedicated `@principles/core/runtime-v2/pain-recall` subpath byte-identically (CLI golden equivalence proven against pre-migration outputs; the strict read-only WAL snapshot matrix migrates with it). The new `@principles/core/runtime-v2/pain-recall-capability` subpath exposes `recallPrinciplePainsCapability` — a protocol-independent `pd.capability.v1` envelope under the frozen od-a-v1 disclosure profile (construction-is-whitelist projection, per-call leaf-path self-check, fail-closed input validation, limit ∈ [1,10]) — as the sole future entry point for the Gate 4 MCP Adapter. The plugin and installer ship core bytes, so they release in the same cohort (PRI-1065 precedent). Gate 4 (MCP server, 32 KiB budget, 10 s deadline) is explicitly not included.

## 1.146.0

### Minor Changes

- 59f4d29: Ship the Examiner offline research panel in the installed console.
  
  `/examiner` is no longer a DEV-only route: the console nav, page and server
  now exist in production builds. The installer payload carries the research
  engine subset under `<console>/lab`, so an installed console can create, run
  and report offline studies without the repository. The panel states its
  scope in-product — every study uses `SYNTHETIC_OFFLINE` gold and the
  deterministic local stub, so it validates the research contract and never
  real host behavior. Real model calls and real host runs stay refused (403).
  
  Studies are workspace data: new studies are written under
  `<workspace>/.pd/examiner/studies`, never into the installation or the
  repository. The lab case constructors move from test fixtures into the lab
  itself so packaged code never imports a test-only module.
  
  No governance migration, real host run, real model call, or historical
  research asset mutation is introduced.

## 1.145.43

### Patch Changes

- c495699: Harden the Console Examiner research surface (SPEC-PD-EXAMINER-001 v0.9).
  New offline studies are written under a dedicated writable root guarded by a
  server-issued ownership marker; the committed historical `examiner-studies`
  assets stay readable and always refuse execution and report writes. The run
  route now re-verifies the frozen study bindings under the study write lock
  before `RUN_STARTED`, reports carry bound injection evidence and capacity
  competition facts, and the capability itself is refused outside a dev runtime.
  
  No governance migration, real host run, real model call, production write, or
  historical asset mutation is introduced.

## 1.145.42

### Patch Changes

- 0dc1272: Governance is ON by default at install time (an explicit enabled:false opt-out
  is preserved and stated), the install summary prints a first-class governance
  state line via the new optional HostInstallResult.governance field, pd-cli
  workspace discovery learns the WorkBuddy governance workspace, and the
  global-pd warning names the always-available node invocation. (PRI-1064)

## 1.145.41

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

## 1.145.40

### Patch Changes

- 4930232: Run WorkBuddy hard preflights before any installation work: a Git Bash probe
  plus exclusive-open probes on settings.json / installed_plugins.json refuse
  the install within seconds (with a "fully exit WorkBuddy" nextAction) instead
  of failing after minutes of npm work, and atomic config renames retry briefly
  on Windows lock errnos (EPERM/EBUSY/EACCES). (PRI-1062)

## 1.145.39

### Patch Changes

- 119bf4e: Make registry-installed bundled components executable: the pre-deployment
  compatibility scan's bundled pd-cli now resolves every bundled component's
  file:../ sibling deps through package-root node_modules links, and the
  bundled graph's third-party runtime dependencies (@sinclair/typebox,
  better-sqlite3, @earendil-works/pi-agent-core, @earendil-works/pi-ai, typebox,
  undici, micromatch) are hoisted into the installer's top-level dependencies.
  Upgrades from the registry no longer crash the scan with ERR_MODULE_NOT_FOUND.
  (PRI-1060)

## 1.145.38

### Patch Changes

- 3996007: Reconcile the prompt size-guard ceiling with the model-aware principle budget: the total injection limit is now the applied principle budget plus a fixed 7000-char background allowance instead of a hard-coded 9000, so large-window models no longer have every background block stripped in one turn (PRI-1065). The reference window still resolves to 9000, so existing behavior is unchanged. The stripped-context notice also no longer claims a diagnostician-priority session, which was untrue whenever the guard fired outside that mode.

## 1.145.37

### Patch Changes

- 650e24d: Stop the Console from writing a second response after one has already been
  committed, and give the authenticated Owner E2E suite an assertion budget that
  matches the server's own request budget.
  
  A route that finishes after the request timeout now logs the timeout as the
  first failure instead of masking it with `ERR_HTTP_HEADERS_SENT`; late writes
  are dropped with a bounded warning. The late-error path keeps the original
  status rather than replacing it. No Owner-visible copy or response contract
  changes.

## 1.145.36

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

## 1.145.35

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

## 1.145.34

### Patch Changes

- f3b413a: PRI-1054: the installer's end-of-run console auto-launch now inherits the
  machine's declared authentication posture instead of hardcoding `--no-auth`.
  
  - With a non-empty `PD_CONSOLE_TOKEN` in the environment, the update chain
    spawns `pd console open` without `--no-auth`, so the console it brings up is
    in the same mode the previous one was in. `pd console open` resolves the
    token from the same variable, so nothing new is invented here.
  - The readiness probe is two-phase in that mode: a bare probe first, and only a
    responder that answers 401 with the console's own `unauthorized` envelope gets
    `Authorization: Bearer <token>` retried. 200 is accepted only when
    `data.authenticationMode` equals the launched posture — the same fact
    `pd console open` refuses on — so a pre-existing console in the other mode is
    not certified as the one this installer launched, and the token is never
    sprayed across the scan range.
  - The manual `pd console open …` instruction surfaced when auto-launch is
    skipped, when the CLI entry is missing, and when the console never becomes
    ready now carries the same posture. A token-configured machine is no longer
    told to start an unauthenticated console.
  
  Why this mattered: PD Companion requests an authenticated console whenever
  `PD_CONSOLE_TOKEN` is in its environment, and it restores that token from its
  own encrypted state on every launch. The unconditional `--no-auth` therefore
  replaced a healthy authenticated console on every release, and the next
  Companion start aborted with `console_authentication_mode_mismatch` — anyone who
  had configured a console token had the desktop app bricked by every version
  bump, and recovering it meant deleting the token, which in turn locks the
  governance decision actions.
  
  Machines with no console token (every fresh install) keep the existing
  `--no-auth` default, and `PD_SKIP_CONSOLE_AUTOLAUNCH` (release smoke, upgrade
  gate) is unchanged.

## 1.145.33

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

## 1.145.32

### Patch Changes

- ec24a13: Release-verification fix: the N-1 → N upgrade gate's backup assertion targeted the pd-cli `node_modules/@principles/core` slot, which is a physical copy by construction (npm ci `--install-links` materializes `file:../core`; syncPdCli copies node_modules wholesale; the PRI-665 scenario additionally injects a physical duplicate into exactly that slot) — so the publish release matrix failed with "expected false to be true" on ubuntu-24.04/node 22. The rename-swap junction proof now uses the codex-adapter core link (the one slot the installer guarantees as a canonical link), and the pd-cli core slot instead proves the complementary invariant: the injected physical tree moved verbatim, never traversed. Test-only change; no shipped behavior difference — it unblocks the pending 1.145.31/2.2.6 release cohort. PRI-1037 S9 follow-up.

## 1.145.31

### Patch Changes

- 5ad3954: Fix the OpenClaw PD plugin payload so a real `agent exec` round no longer times out at workspace-plugin publication. The shipped plugin component is now the self-contained `dist/bundle.js` plus its single native dependency (`better-sqlite3`): the historical `file:./core` rewrite and the inlined-dependency list are gone from `plugin/package.json`, so an install carries 322 files / 33 MB instead of 16,425 files / 126 MB (and OpenClaw's per-round plugin-source capture drops from ~19,167 files / 153 MB per build to 321 files / 33 MB). Also: the bootstrap executor is now delivered from the payload's own `release-manager` component instead of the executing package — during an update the executor used to re-deploy its own stale code, so `installs.json` regenerated by pre-PRI-1021 code could never converge; `release-locks/plugin` is regenerated for the lean manifest, and the plugin package's own manifest no longer lists `@principles/core` as a runtime dependency (it is bundled at build time). PRI-1037 S9.

## 1.145.30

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
- eaaa2e9: WorkBuddy plugin hook wrapper now arms a self-deadline strictly below the hooks.json host timeout and kills a hung adapter child itself, degrading non-blocking (exit 1 + bounded stderr, P02) instead of leaving the outcome to the host's undefined hook-timeout semantics. Rationale (2026-10-28 incident follow-up): the adapter entry's own fail-open exits can never run when the host kills the wrapper mid-flight, so the "UserPromptSubmit failure never blocks" guarantee was unenforceable on the timeout path. Budgets: UserPromptSubmit 12s under a narrowed 15s host timeout (prompt loss is the costliest channel), every other event 25s under the unchanged 30s; a guard test locks every wrapper budget below its hooks.json timeout, and a real-process test proves the kill/degrade path end-to-end (EP-04). Bumps the WorkBuddy plugin manifest 0.2.0 → 0.2.1 (bump-on-content-change convention, #2108) and records the timeout-path semantics in SPEC §4.4.

## 1.145.29

### Patch Changes

- 44a9d3d: Codex agent-assisted explicit pain registration (no prefix).
  
  When the Owner's current message explicitly asks to create a pain signal and provides the feedback, the agent can now complete the registration itself instead of demanding a `PD记录痛苦：` resend:
  
  - The Codex hook publishes the CURRENT turn's host-verified identity (ids/paths only, never prompt text) to a session-hash-partitioned file under `<workspace>/.state/` on every UserPromptSubmit and withdraws only that session's matching turn on Stop (or that session on SessionStart). `pd pain explicit` selects the file using the host-bound `CODEX_SESSION_ID` and rejects conflicting `CODEX_THREAD_ID`; missing identity fails closed.
  - New `pd pain explicit --statement "<Owner 原文>" [--workspace] [--json]` registers through the SAME admission chain as the prefix entry (governance admission marker, explicit 5/hour bucket, diagnostician task ensure, idempotent same-turn convergence). The command takes no lineage flags — lineage comes exclusively from the host-written turn context and is re-validated at registration time.
  - Provenance is auditable: agent-assisted registrations carry `channel: codex_explicit_agent` and an "agent-assisted, no prefix" pain reason, distinct from the hook-read `codex_explicit_prefix` channel (additive literal in the shared PainCorrectionEvidence schema; prefix behavior byte-identical).
  - The `pd-pain-signal` skill now mandates agent-assisted registration for explicit no-prefix requests (verbatim Owner words only, receipt-idempotency check first, honest failure reporting); the "ask the Owner to resubmit" absolute rule is retired, and `pd pain record` remains the post-hoc operator recovery path.

## 1.145.28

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

## 1.145.27

### Patch Changes

- 004acb4: Unify the RuleCode textual-basis anchoring check (continuous verbatim span) across the scribe success boundary and the artificer intent preflight, feed scribe validator rejections back into the next model attempt with cross-epoch freshness, and add one bounded authenticated source-correction recovery per rule candidate that CAS-reopens the original needs_human_review artificer on the new scribe epoch. Leases now count attempts per revision epoch while run ordinals stay globally sequential, so reopened epochs actually receive their original maxAttempts. The bundled Console (ships inside create-principles-disciple) gains an authenticated source-correct-once entry whose receipt binds the Owner actor, binding revision, artifact digest and stop reason. Owner review R6: bash-command risk classification is unified across the host gate, the OpenClaw enrichment and golden-trace replay (git mutations and arbitrary code execution count as mutating); approval-gate rules must keep read-only investigation allowed under not_approved, verified by a system-generated counterfactual; the scribe success boundary rejects undeclared approval dependencies.
- c7d3f29: PRI-1048：治理焦点「规则的正式原则归属」队列修复父子任务重复并改版为可理解的来源/阶段/操作卡片。根因：`getCandidatesByTaskId` 本身按「自身+子任务」查询，队列又同时遍历 diagnostician 与 diag_router 任务列表，router 子任务提交的候选被父诊断带出一次、router 再带出一次（真实 workspace 9 候选显示 18 条）。修复在队列聚合所有者（RuleCandidateBindingConsoleModel.list）按 canonical candidateId 去重，共享 store 查询语义不变。同时把队列 DTO 从 candidateId/text/reason 扩展为只读投影：来源痛苦信号原文（trajectory.db 批量只读）、诊断状态、绑定态与原则正文（ledger 权威）、生成链阶段（dreamer→…→rollout_reviewer，受阻带 reasonCode）、修订资格（真实 `resolveRuleBindingRevisionTarget` + 与 reviseRuleBindingOnce 相同的预算规则，仅导出既有函数，无逻辑复制）；前端改为按痛苦信号分组的有界卡片（默认回答「哪次反馈/卡在哪/要做什么」，技术 ID 与原始 JSON 折叠进「技术详情」），「修订并继续」仅在真实资格 ready 且链不在运行时出现，不摆不能执行的按钮，也不把通用重试冒充源修订；@principles/core 仅把 `resolveRuleBindingRevisionTarget` 加入 runtime-v2 barrel 导出（冻结快照同步 +1）。

## 1.145.26

### Patch Changes

- e1d6ffc: PRI-1023: retire the `openclaw-cli` sub-agent runtime backend (ADR-0029). pi-ai is now the only backend PD executes internal agents on; OpenClaw stays supported as a *host*, never as a delegated CLI agent session. Legacy `type: openclaw` profiles still parse, redact and list, but they are read-only: readiness always answers `needs_setup` with a pi-ai next action, `createAdapterConfigFromProfile` fails loud instead of producing an adapter, the console no longer offers, creates or updates the retired type (existing profiles stay listed and labelled retired, editable only by deleting and recreating them as pi-ai), and the `--openclaw-local` / `--openclaw-gateway` / `--agent` CLI flags are gone in favour of `reason: 'retired_runtime_kind'` refusals. Rollback is source-level: revert this PR.

## 1.145.25

### Patch Changes

- 0c4cbda: chore(deps): 升级 tuf-js 3.1.0 → 6.0.0。
  
  tuf-js 是安装器信任根供给链路的直接运行时依赖，随 create-principles-disciple 工件分发，所以记 installer patch。
  
  同时同步 `release-locks/release-manager/package-lock.json`：tuf-js 6 不再经由 make-fetch-happen 取元数据，其整棵传递依赖子树被剪掉，staging 的 `npm ci` 会因 lock 与源码 package.json 不一致而 EUSAGE 失败。
- b50ea82: chore(deps): bump react 19.3.0 -> 19.3.1（#2163；@principles/pd-console 运行时 dependency，打进 console bundle 随 installer 工件分发）。同时把 lock 里 react-dom 一并解析到 19.3.1 并删掉 Dependabot 留下的 `packages/pd-console/node_modules/react` 嵌套副本——否则工作区里会同时存在两份 React（app 用 19.3.1、react-dom 的 peer 用 19.3.0），Console 会以 `Cannot read properties of null (reading 'useMemo')` 白屏。

## 1.145.24

### Patch Changes

- f74524e: PRI-1046 收口：Codex 插件安装链上两条「看起来正常」的静默路径不再成立。① `$pd-control setup` 把「安装后字节与 pin 一致」作为唯一验收，npm 退出码只是过程信号：当字节不符（精确 pin 被静默丢掉、模块只留在嵌套目录）时，先清掉 `runtime/node_modules` 与锁文件、从干净树重装一次，仍不符才结构化失败并逐行列出不符的包——不再把「手工删除 node_modules」当作下一步交给用户；网络请求仍不重试（失败立刻暴露，单请求超时 60 秒），判定权归字节核对，重试不会掩盖一次丢掉 pin 的安装。② `pd-status` 新增 `snapshot` 检查：把已安装缓存快照的版本与该 marketplace 本地 source 里的 `plugin.json` 版本比较，落后即 degraded 并给出 `codex plugin remove/add` 命令——旧快照过去因为 pin 与脚本都取自它自己而永远自称 pinned match。无法比较时区分两类：「非本地 marketplace / 显式 --plugin-root」按设计不适用，其余（config.toml 不可读、source checkout 已删、marketplace 已移除）属 degraded 并给出修复动作。
- 90473c3: chore(deps): bump js-yaml 5.4.3 -> 5.5.0（#2156，连带 argparse 2.0.1 -> 3.0.3；create-principles-disciple 的运行时 dependency，安装器读 YAML 配置随 installer 工件分发）。本 PR 只调和 `packages/create-principles-disciple/package-lock.json`，`package.json` 的 range `^5.4.3` 未变；各组件 staged release-lock 里的 js-yaml 已是 5.5.0，无需重新生成。
- 02918c6: chore(deps): bump i18next 26.4.7 -> 26.5.6（#2159；@principles/pd-console 运行时 dependency，打进 console bundle 随 installer 工件分发）。Dependabot 只同步了 root workspace lock，`release-locks/console` 里仍钉 26.4.7，release staging 的 `npm ci --omit=dev` 会以 `Invalid: lock file's i18next@26.4.7 does not satisfy ^26.5.6` 失败（ERR-131/068 同族）；本 PR 把那条 staged lock 一起调和到 26.5.6。
- 7f286e0: chore(deps): bump @inquirer/prompts 8.7.2 -> 8.7.4（#2160；create-principles-disciple 的运行时 dependency，安装器交互式提示随 installer 工件分发，Dependabot 也把它标在 `installer` 生态）。本 PR 只调和 `packages/create-principles-disciple/package-lock.json`，`package.json` 的 range 未变。
- b6bdd9a: chore(deps): bump @radix-ui/react-select 2.3.7 -> 2.4.1（#2161；@principles/pd-console 运行时 dependency，打进 console bundle 随 installer 工件分发）。

## 1.145.23

### Patch Changes

- 0cb8d0a: PRI-1046：Codex 插件的 `$pd-control setup` 不再凭 npm 退出码认领 runtime pin——装完必须读 `runtime/node_modules` 里三个包 manifest 的真实版本并与 `runtime-version.json` 逐一比对，不一致就结构化失败；marker 只在字节核对通过后写，撒谎的 marker 会触发重装而不是永久短路；精确 pin 的安装不再带 `--prefer-offline`（陈旧 cache 会让 npm 静默丢掉精确版本却仍 exit 0）。

## 1.145.22

### Patch Changes

- 52d2c6a: Connect Owner-decided principle reuse to shared identity resolution, and add authenticated rule-candidate binding with one bounded revision. Preserve prior PI artifacts across revision epochs and reject stale or revoked binding receipts before generation and publication. The bundled Console exposes binding separately from rule approval and activation.

## 1.145.21

### Patch Changes

- 4922dda: PRI-1041：按上游声明确定 RuleCode 必需验证，区分历史证据与可回放事实，独立系统契约测试贯通 L2 自测/提交、Runner、Evaluator 与工件装配；缺少能力或必需覆盖时不再错误标记为验证通过。
- e060c56: PRI-1040：为 Companion 托管的 Codex/WorkBuddy worker 接通合作式发布交接，当前周期完成后才替换，无法安全交接时明确显示原因。Codex 插件发布后维护已发布包固定版本、递增插件缓存版本，并由真实 npm 能力探针保护交付。

## 1.145.20

### Patch Changes

- 1b13597: SPEC-PD-PAIN-RECALL-CLI-001: new read-only `pd pain recall` command — recalls the historical pains a principle verifiably derives from, so a host Agent can check a principle's origin, trigger boundary, or current-situation fit on demand. Only two authoritative association edges are honored (`reuseEvidence[].painId`; `derivedFromPainIds` resolved through its production contract as candidate ids via `tasks.input_ref`), results dedup by real pain id while keeping every evidence ref, `--context` re-ranks deterministically without any model/network call, and per-source availability separates `not_recorded` from `unreadable` (`source_missing`/`source_unreadable` never masquerade as `no_matches`). All three hosts' `pd-cli-operator` skills (Codex plugin, OpenClaw en/zh templates, WorkBuddy adapter) now document when to call it, how to read the JSON contract, and the diagnosis-is-not-owner-statement rule.

## 1.145.19

### Patch Changes

- eba9e22: PRI-1021：安装器不再写 OpenClaw 宿主的 `~/.openclaw/plugins/installs.json`。该文件自 OpenClaw 2026.10.5 起会被 doctor 状态迁移硬拒，导致网关以 exit 78 循环重启；插件注册只由 `openclaw.json` 与宿主自身的安装流程负责。
- e0f9fc8: PRI-1022：让新用户知道「PD 的内置智能体需要自己配 LLM」。安装指引（README 双语、USER_GUIDE 双语、官网 getting-started 双语、安装器 README）新增前置条件与「开始之前：先给 PD 一个 LLM」一节，讲清 provider / model / apiKeyEnv 三个字段和跳过后的真实后果（证据照收，但不诊断、不提原则）。`--yes` 安装摘要不再只说「配置了 runtime profile」，未配置时点名三个字段并给出两条补齐路径。Console 控制中心把原本写好却从未渲染的五句 readiness 文案接到实际状态上，并删掉「runtime profile 是 OpenClaw profile」这句与当前默认架构相反的描述。

## 1.145.18

### Patch Changes

- 0f2d1fb: PRI-1020: Owner-declared context windows (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001). A new optional `promptBudget` section in `.pd/config.yaml` lets the Owner declare a model's real context window (`declaredContextWindowTokens` + optional per-host `hosts` overrides). It is tier 0 of the injection budget chain — outranking host-reported windows and the model catalog — and scales the budget with the same formula as #2093 (262144 tokens → 4096 chars, cap 16000). This unblocks Codex/WorkBuddy hosts whose adapters carry no window facts and whose custom model ids can never match the installed catalog (previously locked at the 2000-char fallback forever). Console surfaces forecast under the declared basis when no fresh runtime observation exists; a fresh observation still wins. Delete the section to roll back to the previous behavior. Config validation fails loud on malformed values (policy plausibility bounds, closed host set, unknown keys).

## 1.145.17

### Patch Changes

- 4256244: PRI-1019：为 Codex RuleCode 接通经 Owner 认证的设计事实声明、生成能力检查和逐次运行时事实；缺失或失效事实会暂停依赖规则并显示原因。Console 提供范围登记与撤回入口；保留真实原则审批与逐工件激活流程。

## 1.145.16

### Patch Changes

- 6881b6c: Bump the Codex plugin manifest 0.1.1 → 0.2.0 and the WorkBuddy plugin manifest 0.1.0 → 0.2.0. The unified four-skill set (#2106) changed both plugins' shipped content without moving their manifest versions; Codex cache updates key on that version, so users re-running `codex plugin add` could be served the already-installed 0.1.1 payload and never receive the new skills. The WorkBuddy same-version refresh path is content-safe, but a versioned cache dir makes the upgrade observable. Includes a cross-version WorkBuddy upgrade regression (new cache dir + registration repoint + governance data preserved) and parameterizes the delivery tests off the shipped manifest version.

## 1.145.15

### Patch Changes

- 5c383e5: Unify PD host skills around four consistent capabilities, clarify Owner governance and evidence boundaries, and align the published skill bundles and Codex recovery guidance.
  
  Review-round additions: `pd run list/show` gain an optional `--workspace` (governance-workspace reads independent of cwd); Codex skills route every shipped script through `pd-locate.cjs --exec` — one authoritative locator that resolves the plugin root once, fails loud on marketplace ambiguity or a missing script instead of silently falling back to an older version; WorkBuddy near-miss explicit-statement prefixes get an actionable format notice; `pd-review` startup text no longer presents CLI approval as an agent fallback.

## 1.145.14

### Patch Changes

- 765d5c4: Decouple the signal_confirmations batch consumer from the correction_observer flag (AUDIT-P2-04, 2026-10-21 remediation): the periodic cycle now starts when signal_collector is enabled (default on) even with correction_observer off (default), so persisted pending confirmations are consumed instead of remaining invisible permanent-pending records. Keyword optimization remains exclusively gated by correction_observer and is never silently enabled. Batch skips due to an unavailable classifier are now counted (stage2BatchSkipped) and pd config doctor classifies backlog-plus-skip as degraded with an actionable next action.
- d00ea5c: Signal detection sync-path and observability hardening (AUDIT-P2-01/P2-02, 2026-10-21 remediation): defer all health-counter file writes off the before_prompt_build synchronous call stack (degraded/zero-hit paths previously did a synchronous read-modify-write per message); add stage2Invocations and stage2BatchSkipped counters with backward-compatible signal-health parsing and pd config doctor display; add sync-path regression tests and a repeatable detectSync performance baseline. SQLite queue records stay synchronous by design.

## 1.145.13

### Patch Changes

- 48df168: PRI-1017: Console budget forecasts now run under the workspace's most recent runtime budget OBSERVATION, closing the SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.1 data-chain gap where the runtime injected under a model-aware budget (e.g. 256K window → 4000 chars) while the console still forecast under its own parameterless fixed 2000-char fallback (`1953/2000`).
  
  - Host-runtime adds a read-only observation model over the EXISTING injection events (`runtime_v2_prompt_activations_injected` JSONL): latest budget fact per host, untrusted-input discipline (closed-set validation, loud skip counts), workspace + host binding, 24h freshness bound, policy-version binding, and pre-policy events skipped rather than reinterpreted. No new database, no second budget state source, no event schema change.
  - The reader is bounded: at most the 7 most recent daily files in each candidate log directory (`.pd/logs` and `.state/logs` — a per-directory cap so a later directory can never be starved of the newest observation), and only the last 4 MiB of each file, so a large log can never stall the console; a cut line is dropped rather than half-parsed, and `truncatedFiles` reports the skip loudly. An observation that only exists in a skipped prefix is reported as absent (honest fallback), never reconstructed.
  - Console surfaces (approvals/grouped badge, activations status rows, post-approval warning) pass the observation-rebuilt `PromptBudgetResolution` into the same production projection; payloads carry `budgetObservedAt` so the UI labels the budget as the most recent runtime observation — never as a live confirmation. Per-host forecasts under an unconfirmed route each carry their own budget basis.
  - Honest degradation: no observation / stale observation (`runtime_budget_observation_stale` reason code) / host mismatch / untrusted event fields all fall back to the fixed budget with traceable reason codes; governance flows are untouched.
  - Also completes a PR #2093 review leftover: the focus-page budget fallback localization keys (10 reason codes + notes) now exist in both en and zh-CN, and the grouped API accepts `?host=workbuddy` like the focus page's host picker.

## 1.145.12

### Patch Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.

## 1.145.11

### Patch Changes

- 0dc0431: chore(deps): bump @sinclair/typebox 0.34.49 -> 0.34.52（#2087）。typebox 是 core / plugin / console 的运行时 dependency，console 随 installer 分发，故 core、plugin 与 installer 各声明 patch。
- 96bff72: chore(deps): bump @principles/install-layout 0.2.7 -> 0.4.0（#2088）。install-layout 是 installer 的运行时 dependency，随 create-principles-disciple 工件分发，installer 声明 patch。
- 9c4f766: chore(deps): bump i18next 26.4.2 -> 26.4.7（#2089）。i18next 是 pd-console 运行时 dependency，console 随 installer 分发，installer 声明 patch。

## 1.145.10

### Patch Changes

- bf5aed3: Introduce an opt-in WorkBuddy native current-user keyword Pain path using the shared high-precision detector, canonical Pain admission and Diagnostician task continuation. Expose effective keyword detection status; leave the feature off by default and preserve Codex ingestion consent boundaries.

## 1.145.9

### Patch Changes

- 1a127e2: 修复 RuleCode 新生成契约与路径事实，统一原则范围内的语义验收，并为经过逐规则复验的 Codex V2 规则接通运行上下文。

## 1.145.8

### Patch Changes

- b02ebb5: Deliver WorkBuddy pain recording, status, Owner review and disable skills through the plugin package, marketplace and versioned cache. Reject incomplete payloads and unsafe manifest versions before registration, refresh old hook-only caches even at the same manifest version while preserving native registry scopes and older cache versions, confine cache replacement to the PD plugin version directory, and delegate disable to the existing official installer API.

## 1.145.7

### Patch Changes

- 1eb5293: Upgrade the Pi runtime dependency from @earendil-works/pi-ai / pi-agent-core 0.85.1 to 1.2.0 (SPEC-PD-PI12-COMPAT-001). Migrates the three runtime adapters to the Pi 1.2 agent-loop contract: the system prompt now rides the transcript as a leading system message (also fixing the duplicated user message in every L2 request under 0.85.x), shouldStopAfterTurn is replaced by finishTurn with the upstream canonical error/aborted guard, convertToLlm passes the system role through, and the ToolCall extraction predicate adopts the SDK type (arguments narrowed to JsonObject). Regenerates all installer release locks on the Node 22 / npm 10 toolchain; pi-agent-core's runtime dependency tree shrinks to pi-ai + typebox. No governance, activation, or approval behavior changes; Artificer keeps fail-closed semantics (no L1 fallback) and the Owner-Evidence gate is untouched.
- d91b9e0: PRI-1011: an LLM run whose output budget the provider rejects now recovers instead of burning all retries on the same rejected value.
  
  - core: `completeWithRetry` recognises the "requested max_tokens exceeds the maximum output tokens" signature (resolved error responses and thrown errors alike) and halves the budget for the next attempt of that same run — a profile that was never rejected keeps sending exactly what it sends today. A profile that relies on pi-ai native defaulting gets an explicit number for the retry, because resending `undefined` would resend the value the provider just rejected.
  - The ladder stops at a 4096 floor: below that a structured answer is routinely cut off, so further halving would trade a provider rejection for a silent truncation. At the floor the run still fails loud as `execution_failed` with the provider evidence intact.
  - Each step emits an observable `llm_max_tokens_downshift` event (from/to, provider, model, attempt, provider evidence), so the Owner can see what was tried rather than only that something failed.
  - Rate limits, timeouts and unrelated 4xx keep their existing classification and trigger no downshift.
  
  This release train patches `@principles/core`; the correction observer and the other internal agents call it through the bundled `principles-disciple` plugin, and the installer bundles the plugin, so both must be declared in the same plan (release-intent rule N-5/C4). No plugin or installer code changes.
- a241ca2: 修复装机上「Codex 治理健康」永久降级：console 改用安装布局权威去找 pd-cli 入口。
  
  此前 `CodexGovernanceHealthModel` 用包名解析（`require.resolve('@principles/pd-cli/package.json')`）定位要执行的 CLI，而 console 从未声明这个依赖——装机上它必然抛 `MODULE_NOT_FOUND`，被 `catch { return null }` 压成一个常量 reason `pd_cli_unavailable`，与「运行时真的坏了」无法区分；nextAction 还引导 Owner 去 `npm i -g @principles/pd-cli`，这台机器上既无效也不该做（安装面由 installer/更新链独占）。
  
  现在解析顺序为：安装布局权威 `resolveUpdateLayout()` 给出 `pdCliDir` → 拼 `<pdCliDir>/dist/index.js` → 按实际盘上状态给出可区分原因（入口缺失 / 不可读 / 不是常规文件），nextAction 指向控制台的更新页与 `npx create-principles-disciple`。布局解析不到时才退回工作区依赖图（源码树场景），且该通道不做存在性预检，未构建时由子进程自己报结构化失败。既有 dev 行为与 CLI 调用命令行（`health --host codex --workspace <dir> --json`）均未变。
  
  同一症状的第二处断链：CLI 在报告本身判定「治理未就绪」时按设计以退出码 1 结束（cli-2：未就绪就是可执行信号），而 console 把非零退出直接当作采集失败丢掉。于是在 host 未启用的装机上——退出码恒为 1、stdout 却是一份完整报告——面板显示的仍是采集失败常量，真正的阻断原因（如 `host.codex: disabled`）被淹没。现在非零退出只表示「需要用 stdout 判定」：解析并校验到报告字段就原样返回（未就绪仍如实呈现 ready=false + 阻断原因），拿不到可用报告才降级，并区分 `health_collection_failed`（子进程没能给出输出）与 `report_unusable`（输出了但不符合 --json 契约）。

## 1.145.6

### Patch Changes

- ef04263: Retire the local manifest-host union twin: install-layout 0.4.0 is published,
  so the installer imports the shared `installManifestHostsForPersist()` again
  and the temporary local copy (added when the registry only served 0.3.x) is
  deleted. The registry-parity dual-mode test now runs its POSITIVE mode
  against the published dependency: an unknown future host survives codex
  install, workbuddy install and known-host uninstall end-to-end.

## 1.145.5

### Patch Changes

- 807fcab: 修正纠正词库到顶后学习通道冻结的根因：满 200 词时按证据淘汰最没用的学习词（seed/user 永不被淘汰），不再抛错；UPDATE/REMOVE 与 ADD 共用同一条词身份规则，未命中只记一次可读跳过；拒绝把动作词当 term 入库；学习不再删除 Owner 播种词；每次词库变更进 SYSTEM 日志。Stage2 回写不再用判词覆盖命中词，观察员据此拿到真实的 REMOVE 证据。

## 1.145.4

### Patch Changes

- fec1306: > Note: `@principles/pd-companion` is private and changesets-ignored; its
  > desktop release version bump (0.1.2 → 0.1.3) belongs to the companion
  > release-prep flow, not to this changeset.
  >
  > Note (RF-02, PUBLISH_BLOCKED until install-layout 0.4.0 publishes): the
  > npm-published installer resolves its install-layout dependency from the
  > registry, which still serves 0.3.x. While that holds, the installer's
  > unknown-host compatibility is REFUSE-ONLY: a manifest carrying a host the
  > dependency cannot parse makes install/merge fail closed
  > (install_manifest_malformed) instead of dropping the registration —
  > verified against the real registry resolution by the dual-mode parity test
  > in the packaged-install smoke suite. True forward-compat write-through
  > activates when this changeset's install-layout minor publishes (0.4.0) and
  > this package's range is raised to it; the local twin
  > (`src/manifest-host-union.ts`) must then be retired in favor of the shared
  > export, and the parity test flips to its positive mode automatically.
  
  Fix the PD Companion install-compatibility brick (2026-10-16): Companion 0.1.2
  bundled install-layout 0.1.0, whose parser rejected the production 3-host
  manifest (`workbuddy` unknown) as `install_manifest_malformed` — surfacing
  "未找到已安装的 PD / console_runtime_not_installed" on a healthy canonical
  install and mass-stopping every running workspace worker as
  `removed_from_manifest`.
  
  - install-layout: an unknown host string is now a structured
    `install_manifest_unknown_host` warning (parsed into
    `manifest.unknownHosts`), never a malformed manifest; `layoutVersion`
    mismatch, structural damage and illegal workspace paths stay fail-closed;
    new `installManifestHostsForPersist()` reunifies known+unknown hosts for
    writers; the parser re-reads its own output idempotently.
  - installer / workbuddy host installer / uninstaller: manifest write-backs
    carry unknown host registrations forward instead of silently unregistering
    a newer host; an uninstall keeps the shared runtime while any unknown host
    remains registered.
  - Companion: manifest reads return an explicit ok/unavailable outcome — an
    unreadable manifest holds worker state (structured
    `workspace_worker_sync_skipped` events, one Owner-visible escalation per
    episode) instead of syncing an empty list; install-layout failure causes
    are routed distinctly (incompatible layoutVersion → update-the-Companion
    page with a release link; missing install; corrupt runtime).
  - Packaging: verify-package now gates the parser extracted FROM the built
    app.asar through the manifest cross-version compatibility matrix
    (scripts/bundled-parser-compat.mjs) and records the app + bundled
    install-layout versions; companion-release runs the package test suite
    before packaging.
- 06152af: Connect Codex Owner-labelled behavior evidence to the shared internalization preflight. Reuse one validated assembler across OpenClaw, Codex and evidence attach/resume; read trajectory data without creating or migrating it and preserve host-specific semantics. Missing labels reach Owner review without model calls or attempts; missing/corrupt sources remain observable source faults.
- 33b399e: Ship the runtime profile maxTokens preservation fix in the bundled console.
- Updated dependencies [fec1306]
  - @principles/install-layout@0.4.0

## 1.145.3

### Patch Changes

- eaf52c4: PRI-980 (SPEC-PD-IAER-001): bundle refresh — this release train patches `principles-disciple` (evidence-readiness preflight, channel-aware Artificer routing, owner evidence attach/resume, run-correlation telemetry) and `@principles/host-runtime`; the installer bundles the plugin, so it must be declared in the same release plan (release-intent rule N-5/C4). No installer code changes.
- 364e37d: Console readability slice 1 (SPEC-PD-CONSOLE-READABILITY-002): fix static mojibake separators in candidate descriptions, split long rule text into short-title preview + verbatim body (newlines preserved, no bold h1 body), relabel approval record counts (no longer called behavioral evidence), rename the misleading "Edit" action to "Replace pending version", fold raw deterministic-check codes into a disclosure, and stop pasting the candidate description into the principles list "Formation Basis" block.

## 1.145.2

### Patch Changes

- 2010689: WorkBuddy installer: probe every fixed drive's standard Program Files directories when resolving the WorkBuddy engine CLI (G1, 2026-10-15). A Desktop install outside the SystemDrive's Program Files (e.g. `D:\Program Files\WorkBuddy`) previously resolved to "engine not found" — `install` skipped its engine verification and `detect` reported an absent engine on a real installation, and the real-engine isolation test silently skipped on such machines. Env overrides (`PD_WORKBUDDY_ENGINE` / `WB_ENGINE`) keep priority; Linux/CI behavior is unchanged (drive scan is win32-only).

## 1.145.1

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.
- Updated dependencies [ccc04eb]
  - @principles/install-layout@0.3.1

## 1.145.0

### Minor Changes

- 5e794be: WorkBuddy host installer (desktop marketplace registration, governance workspace init, enable/uninstall) + workbuddy-adapter payload distribution and release locks.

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
- 4ba83b7: PRI-955 (R1 F11): the Console no longer equates "no failed tasks" with "the pipeline is healthy".
  
  - `GET /api/v1/failed-tasks` now returns a derived `pipeline` health block computed on read from the same state.db facts the list already uses — no new persistence, no second truth. Counts come from an exact read-only COUNT(*)/MIN/MAX aggregate scoped to learning-pipeline runner kinds (pendingCount is never a LIMIT-truncated list length; the progress timestamp ignores succeeded tasks outside the learning pipeline). Status semantics: `stalled` (work waiting, no progress inside the window), `backlogged` (work waiting, still progressing — with its own nextAction), `healthy` (nothing waiting plus fresh runner-kind progress evidence), `disabled` (internalization_auto_consumer off — learning cannot advance), `unknown` (unreadable counters or a fresh workspace with no evidence) — every non-healthy state carries a nextAction, and unknown is never reported as healthy. Status semantics: `stalled` (work waiting, no progress inside the window), `backlogged` (work waiting, still progressing), `healthy` (nothing waiting plus fresh progress evidence), `unknown` (unreadable counters or a fresh workspace with no evidence) — every non-healthy state carries a nextAction, and unknown is never reported as healthy.
  - Failed-tasks page: the empty copy no longer claims "PD 管道运行正常"; it states the fact ("当前查询范围内没有失败任务") and renders the learning-queue health card (both zh-CN and en). The card also renders above the list when tasks exist.
  
  Dogfood evidence (2026-10-13, F11): a 13-deep philosopher backlog starving for 35+ minutes was reported by this page as "没有失败任务。PD 管道运行正常。"
- 8f9e870: PRI-956 (R1 F15): the principles review page discloses runtime revocation instead of implying "in effect" from the ledger's asset status.
  
  - Background (Owner-adjudicated): the ledger `status` is an ASSET lifecycle with no deactivated value — a deactivated principle stays `active` there forever, while the runtime authority is the activations table (verified: after Owner deactivation, new sessions inject zero activations). The review page classified ledger-`active` as "approved & in effect" and its cross-check queried approvals rather than activations, so the two governance pages could disagree.
  - Change: `GET /api/v1/principles` items now carry `runtimeDeactivated: true` when the activations table reports a deactivated activation targeting the principle (read-only query; degrades with a reason). The review page renders a "运行时已停用 / Runtime Revoked" badge next to the governance decision. No second write authority is introduced; the ledger status semantics are unchanged (no deactivate→ledger sync), and the classification bucket is unchanged.
  - Regression: `pd health --host codex`-style cross-new-session revocation checks remain covered by the structured injection events (runtime_v2_prompt_activations_injected injectedCount); a full browser approve→activate→inject→deactivate→no-inject regression runs in the R1 acceptance report.
- Updated dependencies [5e794be]
  - @principles/install-layout@0.3.0

## 1.144.28

### Patch Changes

- 9fb95ff: chore(deps): bump tailwind-merge 3.6.0 -> 3.7.0（#2007；@principles/pd-console 运行时 dependency，打进 console bundle 随 installer 工件分发）。
- 06b46b0: chore(deps): bump sonner 2.0.7 -> 2.0.8（#2009；@principles/pd-console 运行时 dependency，打进 console bundle 随 installer 工件分发）。
- a6b824d: chore(deps): bump js-yaml 5.4.2 -> 5.4.3（#2010，installer 自身 lockfile）。js-yaml 是 create-principles-disciple 的运行时 dependency，随发布工件分发，故声明 patch。
- 69fa3f3: chore(deps): bump js-yaml 5.4.1 -> 5.4.3（#2011）。js-yaml 是 core / host-runtime / plugin / pd-cli / console 的运行时 dependency，console 随 installer 分发，故这 4 个可发布包与 installer 各声明 patch。

## 1.144.27

### Patch Changes

- 6317a63: Keep unresolved content references unresolved across evidence replays (Phase 1 closeout review P2-2). The evidence producers treated the STORED contentRef as an opaque truthy object when rebuilding an observation for a replayed source event: an already-stored `revision_reference_unresolved` reference (no payloadDigest — e.g. an activation whose artifact is missing) was re-emitted as `resolution: 'resolved'` without a digest. The normalizer rejects `resolved`-without-digest before the store's idempotent dedup branch runs, so replaying the SAME source event failed with `observation_contentRef_resolved_requires_payloadDigest` instead of landing as an idempotent duplicate — "record count unchanged" was the result of rejection, not idempotency (the real 2026-10-11 replay probe hit exactly this). Resolution is now upgraded to `resolved` only when a payloadDigest is actually present; digest-carrying (resolved) replays keep their digest and dedup as before. Fixed at all four producer sites (Codex prompt delivery + Codex deny chain, OpenClaw prompt delivery + gate enforcement chain); validator, oracle, and store semantics unchanged. `create-principles-disciple` rides along because the installer bundles the plugin. Regression tests drive the real recorder → ingress → store boundary on both hosts: unresolved first-record + replay lands as `duplicateCount: 1` with the original resolution preserved, and a new ingress boundary test pins digest-less-batch replay as an idempotent duplicate plus same-key-different-content as a reported conflict.

## 1.144.26

### Patch Changes

- c111135: Console UI upgrade (SPEC-PD-UIUX-001): honest receipt semantics (0/0 no longer claims "already in context"), Focus reading order with conclusion-first layout and deduped decision inbox, narrow-screen drawer navigation replacing the fixed 256px sidebar, keyboard skip-link that keeps the HashRouter route, danger/contrast token fixes including the dark-mode Welcome button, and full EN/ZH localization with document language sync.

## 1.144.25

### Patch Changes

- 4e38342: Phase 1 acceptance: empty release declaration — this PR is test/documentation only (new intervention-evidence BDD feature + step definitions for pd-console; no production source changes).

## 1.144.24

### Patch Changes

- 3bc01f3: PRI-948: the Owner can finally leave a reason when approving a Principle. The approve action's optional `note` requirement was declared by the owner-decision contract and accepted by the approvals route (`approvals.decision_note`), but the Console confirmation panel never rendered the field and the call site dropped it — so `decision_note` stayed empty forever and approval rationale had no archive. The panel now renders a requirement-driven note textarea (visible and editable, still optional — confirm is not gated on it) and forwards the trimmed note through `approveApproval(approvalId, note)`. Ships the pd-console fix inside the installer package (pd-console is private).

## 1.144.23

### Patch Changes

- f4b7599: PRI-896, PRI-897: the update recovery surface stops alarming forever on residue that the product has already outlived, and a sealed transaction journal can no longer be overwritten by a retry. `GET /api/update/recovery` now consults the product's own verdict (`recoverUnfinishedTransaction`, PRI-853) before labelling a non-terminal journal as needing recovery: a crash orphan that the live `active.json` generation proves was superseded (`old_confirmed`) is reported separately in the new `superseded` field instead of holding the Owner's attention, while a missing/corrupt active record or an interrupted activation (`explicit_refusal`) keeps alarming — demotion is evidence-gated, never a blanket mute. `ReleaseManager.apply()` now refuses to append a second attempt onto an existing journal file (new `journal_sealed` refusal, raised before any side effect), which previously broke whole-file sequence validation and marked even an earlier `confirmed` update in that file as corrupt forever. Ships the pd-console fix inside the installer package (pd-console is private).

## 1.144.22

### Patch Changes

- 8a72441: Re-drive the npm release train so the product 2.3.0 component cohort actually ships (PRI-874).
  
  The Version Packages PR for this cohort merged and auto-dispatched its train, but every matrix leg failed inside the real-upgrade gate with `Cannot decrement patch of version 2.1.0`: the gate's local N-1 baseline helper could only step a patch number down, and ADR-0027 had just moved the plugin to a minor landing (`2.1.0`, patch tail 0). The gate fixture therefore rejected a legitimate release input, Publish and Finalize were skipped, and nothing reached the registry — `@principles/core`, `@principles/pd-cli`, `@principles/host-runtime`, `principles-disciple` and `@principles/codex-adapter` all stayed at their previous published versions even though their new versions are already committed on main.
  
  The fixture itself is fixed on main by `previousReleaseVersion()` (test-only, no shipped code). That fix cannot be retrofitted onto the already-dispatched cohort, because the release matrix runs the gate test from the cohort's own tree by design (G5, SPEC §17.1) and the cohort resolver only accepts a Version Packages PR merge commit. This changeset is the release intent that materializes a new cohort carrying both the committed versions and the corrected gate, so the pending component releases publish.

## 1.144.21

### Patch Changes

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

## 1.144.20

### Patch Changes

- 64c3111: PRI-947: the Owner approval second step now appears where the Owner is looking. Clicking 批准 on a principle detail page expanded the confirmation panel as the last node of the whole page, below the fold and with no scroll/focus/toast, so the click looked dead; the panel now renders inside the decision region that owns the action buttons, and a Playwright regression test asserts the panel lands in that region and that the first click performs no write. Ships the pd-console fix inside the installer package (pd-console is private).

## 1.144.19

### Patch Changes

- ac46818: PRI-945 — uninstall deletion gates now detect the filesystem entry itself
  (lstat), not its resolved target (existsSync). A dangling symlink/junction
  under `~/.pd` (releases/, staging/, backups/, a dangling active.json) or the
  shared runtime dir, or the plugin extension junction, was previously silently
  skipped — existsSync follows the link to a missing target and returns false —
  so uninstall reported success while stranding the broken link on disk. Each
  removal gate now reclaims the leftover entry, and the remover (fs.rm with
  recursive+force) unlinks it without ever following or deleting the target. The
  CLI `--check` status still reports a dangling link as "missing" (preserved on
  purpose), so only the actual teardown reclaims it.

## 1.144.18

### Patch Changes

- ce5cfc7: PRI-944 — an update or install no longer aborts because `openclaw gateway stop`
  was slow. The gateway stop was decided by the exit code of a 15s `cmd.exe /c`
  wrapper: when the wrapper timed out while the service manager was still closing
  the gateway, the installer concluded "refused to stop" and refused the whole
  run before touching anything — on the reported host that voided a signed-channel
  update at the `verified` stage. `stopOpenClawGateway` now decides by the EFFECT:
  after a failed stop it waits (bounded, 30s, 1s polls) until the observed gateway
  port has no listener and the observed PID has exited, and only then lets the run
  proceed. A refusal is classified so the operator instruction matches reality:
  `gateway_still_running` (verified still listening — stop it by hand),
  `stop_confirmation_timeout` (port cleared, process lingering — wait and retry),
  `verification_unavailable` (nothing observable — refused, never assumed). The
  start leg is deliberately unchanged: its failure is a notification, and a cold
  start measures in minutes.

## 1.144.17

### Patch Changes

- a5d069b: Uninstall no longer tells the user to "manually delete" the personal data it
  just promised to preserve. The post-uninstall hint (.principles/.state, MD
  files) previously read like a cleanup instruction for the same retained
  governance directories, risking accidental deletion of data meant to survive a
  reinstall. The hint now states the files are intentionally preserved and need
  no manual action (PRI-893).
- 3a26f30: PRI-894 + PRI-895 — uninstall reclaims ~/.pd update residue on full shared-runtime teardown. When the last host is uninstalled, `uninstall` now removes staging/, releases/ and backups/ (a GB-scale disk leak) and a dangling active.json that still pointed at a deleted release, after the runtime directory itself is gone and before install.json is removed. Deletion is provably bounded to those three update directories plus the pointer (never a glob of ~/.pd/), so transactions/, logs/, trust/, channels/ and bootstrap/ are left untouched. A corrupt active.json is preserved with an observable note; a partial (single-host) uninstall preserves all residue; and install.json is kept when reclaim fails so a re-run retries instead of stranding the residue.

## 1.144.16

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

## 1.144.15

### Patch Changes

- 7d1daef: PRI-926: update history reconciliation now tells the truth. The ReleaseManager journals `preUpdateProductVersion` on the planned transition (from the active record), reconciliation derives `fromVersion` from it (absence stays `unknown`), only journals in the ReleaseManager update domain synthesize Owner-facing rows (wrongly-projected install-domain rows are dropped), timestamps come from the journal's first line instead of the scan moment, and synthesized ids are deterministic (`reconciled-<transactionId>`) so cap-evicted rows cannot resurrect as duplicates. Ships the pd-console reconciliation fix inside the installer package (pd-console is private).

## 1.144.14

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

## 1.144.13

### Patch Changes

- 5c763b2: chore(deps): bump fs-extra 11.4.0 -> 11.4.1（installer 运行时依赖，随 create-principles-disciple tarball 一起分发，故声明 cpd patch）。
- df9e555: PRI-917 v0.3.3 (OD-PRI917-05): Reuse Review Gate — automatic candidate intake now consults the semantic reuse evaluation capability before creating a Principle.
  
  A `reuse` recommendation parks the candidate (`refused/reuse_pending_owner`): no Principle is written, no evidence is appended, the candidate stays pending for the Owner, and the bridge emits an observable `reuse_gate_triggered` event plus a `reuse_review_required` outcome pointing at `pd candidate review --decide reuse|create`. `create`/`uncertain` recommendations and every evaluation failure degrade to normal creation (learning never blocks). `reuseEvaluation.enabled=false` restores the exact pre-v0.3.3 behavior.
  
  Also fixes the R5 "two-heads-block" defect: `pd candidate review --decide reuse` no longer lets the PRI-442 admission pre-check reject low-confidence candidates — a reuse verdict creates nothing, so the ledger-quality gate does not apply (the `--decide create` pre-check is unchanged).
  
  PR review fixes (4×P2, PRI-938): the bridge cache key now folds in the reuse-gate switch so a long-lived host picks up `reuseEvaluation.enabled` toggles in both directions (T11 rollback without a restart); mixed batches and replays keep parked candidates visible (`reuse_review_required` degraded outcome, Codex worker `reuseReviewRequiredCandidateIds`, OpenClaw `PAIN_SERVICE_REUSE_REVIEW_REQUIRED` log gated on the park disposition); `pd diagnose` / `pd pain-retry` render parked candidates with review guidance and exclude them from `internalize` next-action lists.
  
  Follow-up review fixes: evaluation profile and timeout changes invalidate the cached reuse hook. Replay verifies the original diagnosis admission and performs a read-only reuse check before reporting a parked candidate, preserving failed-intake and gate-disabled behavior without additional persisted state.
  
  Owner-approved configuration hardening: constructing CandidateIntakeService with both reuseRecommendation and reuseDecision now fails explicitly before either callback or any candidate mutation, instead of silently prioritizing the decision channel.

## 1.144.12

### Patch Changes

- 349b747: chore(deps): bump @fontsource/jetbrains-mono 5.2.8 -> 5.3.0 (pd-console，随 installer 分发)。
- 9fc1a31: chore(deps-dev): bump @types/node 26.6.1 -> 26.6.2 in create-principles-disciple.
- a438282: chore(deps): bump @principles/install-layout 0.2.4 -> 0.2.7 in create-principles-disciple（同步 cpd package-lock）。
- 47fad14: chore(deps-dev): bump vitest 5.0.1 -> 5.0.2 in create-principles-disciple.

## 1.144.11

### Patch Changes

- 25e8562: The Console's update page no longer reports "Request timeout" on a slow
  metadata host. `GET /api/update/check` refreshes the signed channel over the
  network — TUF metadata, the channel document and the release metadata, several
  sequential requests to the release metadata host — and it was running under the
  generic 10-second request budget. Measured against GitHub Pages from a CN
  network, the same request completes in ~1.2s most of the time and in ~12.5s
  about one run in five, so the page failed intermittently while the installation
  itself was healthy and already up to date.
  
  The check route now has its own 30-second budget, overridable with
  `PD_UPDATE_CHECK_TIMEOUT_MS` (milliseconds) exactly like the existing
  `PD_UPDATE_APPLY_FULL_TIMEOUT_MS` knob for slow disks and networks. A refused
  value falls back to the default with one observable log line. The check stays
  read-only: a timeout never leaves a partial update behind.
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

## 1.144.10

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

## 1.144.9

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

## 1.144.8

### Patch Changes

- e1fda67: The update chain now refuses a non-HTTPS release-asset URL outright, re-checks
  HTTPS on every redirect hop it follows (a carrier can no longer downgrade the
  delivery to plaintext with a 302), and publishes verified asset bytes to their
  canonical staging name only through a private, exclusively-created candidate
  plus an atomic rename, so a plaintext carrier can no longer poison every
  delivery and an unverified file can never be reachable under the name the
  installer deploys from (PRI-927).

## 1.144.7

### Patch Changes

- 1f4faf2: Update apply now survives a transient release-asset download failure (bounded
  retry with backoff) and recycles the transaction's staging directory when the
  journal reaches a terminal state, so failed and successful updates no longer
  leave ~1.3GB per attempt on the customer's disk (PRI-924).

## 1.144.6

### Patch Changes

- 12a5139: PRI-922: retire the previous.json ghost slot. The update-chain layout no longer
  declares a second pointer, recoverUnfinishedTransaction takes only the journal
  plus the active record, and the console recovery endpoint (bundled via this
  package) never reads previous.json. Production install/upgrade/rollback/repair
  behavior is unchanged for normal installation layouts, where the file has had
  no writer since 2026-08-26 and therefore never exists; on a machine with a
  leftover or hand-crafted previous.json, recovery decisions now deliberately
  ignore it (a fabricated record could previously sway them — closed by
  regression tests proving previous.json is not a recovery input).

## 1.144.5

### Patch Changes

- 4726620: feat(installer): PRI-912 canonical junction reconciliation for plugin @principles/core copies
  
  After all components deploy and before the journal 'staged' transition, the
  installer replaces a materialized <plugin>/node_modules/@principles/core
  copy with a junction (Windows) / relative symlink (Unix) to the runtime root
  core — only when the package identity, the plugin manifest's declared file:
  dependency resolving to the canonical core, and the full content digest all
  match. Gate failures skip with a structured reason; a failed conversion
  restores the copy; idempotent across repairs.

## 1.144.4

### Patch Changes

- 176a9a2: build: prune unused better-sqlite3 platform binaries from release assets
  
  Self-contained release assets now keep only the better-sqlite3 prebuild for
  the asset's own platform+arch (linux: musl detected from the build machine,
  which is also the target since cross-builds are refused). Foreign-platform
  `.node` files are removed from every materialized copy after staging and
  before `_release/manifest.json` is generated, so the signed manifest always
  describes the pruned tree. Measured saving on a real win32-x64 build:
  104,349,056 B (99.5 MiB) across 7 copies per platform asset; installer
  dependency resolution, package topology and runtime behavior are unchanged.

## 1.144.3

### Patch Changes

- 4ced615: OPT-002 (runtime-v2 barrel narrowing): the plugin's satellite bundles no longer pull the LLM SDK graph. Six shared plugin modules switched their VALUE imports from the `@principles/core/runtime-v2` barrel to the eight narrow leaf subpaths (type-only barrel imports unchanged; exported names unchanged), and `@principles/core` exports gained those additive subpaths (`./runtime-v2/store/workspace-leak-guard`, `./runtime-v2/feedback/redact-sensitive`, `./runtime-v2/types/event-types`, `./runtime-v2/trajectory-schema`, `./runtime-v2/internalization/{rule-host-input-builder,rule-context-v2,behavior-example-pack,tool-semantic-registry}`). governance-audit.js drops 2,783,013 → 70,786 bytes (−97.5%) and rulehost-evidence.js 2,826,401 → 60,244 bytes (−97.9%); bundle.js is byte-identical (4,151,557) — the main package keeps its LLM runtime through its own direct barrel import. `runtime-v2/index.ts` and all existing exports are untouched. A build-level satellite purity guard (`scripts/build/check-satellite-purity.mjs`, wired into `esbuild.config.js`) now fails any plugin bundle build that reintroduces pi-ai / pi-agent-core / anthropic / openai / genai / undici inputs into the satellite outputs, so the invariant no longer rests on discipline alone.

## 1.144.2

### Patch Changes

- fc1c9de: OPT-001 (artifact-size audit P1): releases now ship the production console web bundle. The pd-console `build` script (used by every official path — installer bundling, release-metadata, publish action, reproducibility, CI smokes) runs the UI step as `build:ui:production` (esbuild minify, no inline sourcemap): app.js drops from 8.6 MiB to 1.1 MiB, shrinking the installer payload by ~7.6 MiB. The bundler script additionally fails loud if a dev-mode app.js (sourceMappingURL marker) ever reaches the payload again. Local dev and console e2e keep using `build:ui` (dev) unchanged.
- c7453ea: PR #1844 follow-up: the Governance Focus prompt-injection forecast and the PRI-890 approve-time budget check now read `buildLivePromptInjectionProjection` (host-runtime), which follows the SAME injection route the agent uses — with `abstraction_layer_v1` off (the live default) the forecast replays the plugin's PromptActivationReader → trimToBudget chain instead of always rendering with the shared-path directive wrapper. Previously a saturated 2000-char budget was over-forecast (~3/11 principles "injected" vs the real 9/11), so the Focus page badge and approve warnings overstated budget pressure. Principle selection, FIFO ordering, injection behavior and the budget algorithm are unchanged; parity and boundary regression tests pin the projection to the live path.
- 38b86f6: PRI-889: Governance Focus now renders the existing PendingReviewCard (Wave 7 component with approve/reject/revise actions) for pending approval groups, giving Owners their first clickable activation-approval path in the browser. When grouped approvals data is available, activation_approval entries skip the legacy OwnerDecisionCard (its only affordance was a dead CTA); when unavailable, all entries keep rendering so decisions never silently disappear. The card honors the PRI-787 governance-readiness lock with a visible reason.
- 5fc33bd: PRI-890: approve now recomputes the production prompt injection projection (same FIFO + 2000-char budget logic the prompt hook uses) and surfaces a non-fatal warning when the freshly approved prompt-channel activation lands outside the budget — previously the approval silently never reached agent behavior when the budget was saturated (PRI-768 v6-02). Non-budget exclusions (artifact resolution failures) are reported with their own reason code, and the Governance Focus approve flow shows the warning toast so the Owner sees it at decision time.
- 84c7074: PRI-892: fixed the silent no-op of `npx create-principles-disciple` on Windows. Node resolves the main module through symlinks/junctions while `process.argv[1]` keeps the unresolved link path handed over by npm/npx `.bin` shims, so the raw `pathToFileURL(argv[1]) === import.meta.url` entry guard never matched and the CLI exited 0 with zero output (install / repair-update-chain / uninstall all dead). The guard now canonicalizes argv[1] with `realpathSync` before comparing (fail-safe: an unreadable entry is simply not the main module), keeps the cli-7 import-safety semantics (importing the module still never parses argv), and adds an rc-9 observable fallback: when the entry path unambiguously names this package's `dist/index.js` but canonicalization still misses, the CLI warns on stderr instead of saying nothing. The identical guard in the Codex `pd-hook` entry is fixed the same way (linked installs previously skipped `main()` silently). Regression tests spawn the built CLI and hook through a junction path and assert real output (red before the fix: empty stdout, exit 0).
- edaae75: Fix PRI-898: the global `pd` command is no longer gated on the npm-distributed payload mode, and the Windows shim set now reaches every shell.
  
  - Decoupling: self-contained release-asset installs (the recommended channel) now write the global `pd` shim into the PATH-managed npm global bin dir, so the host agent finds `pd` without manual PATH edits.
  - Windows coverage: in addition to `pd.cmd` (cmd) and `pd.ps1` (PowerShell), the installer writes an extensionless `pd` sh shim — Git Bash/MSYS does not apply PATHEXT, so a bare `pd` only resolves to that exact-named file. Without it a Git Bash host got command-not-found even with the `.cmd` on PATH.
  - Shim path quoting: the sh forwarding shim embeds its target path in POSIX single quotes, so an install directory containing spaces, `$`, backticks or an apostrophe resolves literally instead of being expanded or breaking out of the quote (the previous double-quote form only escaped `"`).
  
  Foreign-`pd` protection, rollback bookkeeping, the uninstaller scan (now also cleaning the extensionless `pd` on Windows), and the `PD_SKIP_GLOBAL_SHIM` smoke gate are unchanged; the pd-cli upgrade / dependency-resolution payload-mode gates stay where they belong.
- edbbcd9: RAH-3 (PRI-907): complete the release-artifact content boundary. @principles/install-layout and principles-disciple (openclaw-plugin) production builds now exclude compiled tests (tsconfig.build.json; plugin build:types declaration emit filtered too) with the same fail-loud dist hygiene assertion as RAH-1. The installer bundle script (create-principles-disciple) filters compiled test artifacts out of every payload copy AND asserts zero test artifacts across all payload components after materialization — test code can no longer reach user machines even if a future package forgets its build-boundary guard. A repo-level scan (check:workspace-artifacts, wired into verify:merge) backstops all workspace dist trees.
- 8b7b775: Security audit run-1 remediation (findings verified against eabbde6d, applied on ccc69252):
  
  - **RuleCode enforcement is now content-bound** (audit HIGH `rulecode-approval-content-unbound`): the production gate and the OpenClaw plugin RuleHost re-verify the current `pi_artifacts` row against the `activation_decisions.artifact_digest` recorded at Owner promotion time before compiling it. A workspace-local rewrite of `content_json` (or lineage fields) is now skipped with a structured `artifact_content_tampered` warning instead of silently executing unapproved code. Rows without a recorded decision (legacy activations) keep their prior behavior. Adds `mapPiArtifactRow`/`PiArtifactRow` exports (the single `pi_artifacts` row→snapshot mapping) so enforcement reproduces the promotion-time digest byte-for-byte.
  - **Replay evaluate is hard-bounded** (audit MEDIUM `rulecode.replay.in-process-evaluate-no-hard-timeout`): pre-activation replay runs each evaluate call through a precompiled vm script with a 2000ms hard timeout — a looping LLM-authored candidate now fails its replay case instead of hanging the console server, evaluator worker, or CLI process.
  - **Governance-store unavailability leaves a durable trace** (audit MEDIUM `gate-failopen-allow-on-state-corruption`): when `state.db` is missing or unreadable, the gate/plugin record a best-effort marker under `~/.pd/enforcement-health/` (outside the agent-writable workspace), and the console governance read model distinguishes "state.db deleted after initialization — enforcement degraded (fail-open)" from a never-initialized workspace.
  - **Console refuses unauthenticated non-loopback binds** (audit MEDIUM `pd-console-noauth-nonloopback-bind`): the loopback-only invariant now keys on the effective authentication state (token-less default included), not just the explicit `--no-auth` flag.
  - **Plugin honors an explicit conversation-access opt-out** (audit LOW `openclaw-plugin:conversation-access-autofix-overrides-explicit-owner-opt-out`): the auto-fix repairs only an absent `allowConversationAccess` flag; an explicit `false` (the documented turn-off) is preserved and surfaced as an honored Owner opt-out instead of being silently rewritten on every gateway start.
- Updated dependencies [edbbcd9]
  - @principles/install-layout@0.2.7

## 1.144.1

### Patch Changes

- 0d39045: chore(deps-dev): bump @types/node 26.5.1 -> 26.6.1 in create-principles-disciple.
- 6b05c87: chore(deps): bump @radix-ui/react-slot 1.3.0 -> 1.3.3 (pd-console, ships inside installer).
- 78a3564: chore(deps): bump js-yaml 5.4.1 -> 5.4.2 in create-principles-disciple (runtime dependency).
- 3587170: chore(deps): bump @radix-ui/react-dialog 1.1.15 -> 1.1.23 (pd-console, ships inside installer).
- 7f5558b: chore(deps-dev): bump vitest 5.0.0 -> 5.0.1 in create-principles-disciple.
- 76ed7d0: chore(deps): bump react/react-dom/@types to 19.3.0 (pd-console, ships inside installer). 单独 bump react-dom 会使 react<->react-dom 版本错配导致 Console 白屏（e2e useMemo of null），故本 PR 配对升级 react 与 @types/react.

## 1.144.0

### Minor Changes

- 8424d60: Baseline-cutover accounting for the unpublished source delta between the registry baseline (1.143.3, published from fb397452) and current main: the update-chain rework landed by PR #1768 (bootstrap executor, transaction journal, release-manager authority, dual-ABI payload application, embedded product identity stamp, public exports) plus the pd-console payload changes it ships (owner-decision UI and console surface updates). The version alignment to 1.143.3 is a starting point, not a claim this content shipped.

### Patch Changes

- 40de641: Owner-facing console fixes carried by PR #1789 (focus CTA deep-links), which merged after the Changesets cutover and was not yet in release accounting. The pd-console payload bundled by the installer now: deep-links owner-decision and grouped-approval CTAs to the specific Principle record instead of the generic review list (activation_approval inbox items carry a resolved `principleId`; on resolution failure they fall back to the prior un-deep-linked behavior, rc-9); re-applies the ledger-validation contract that was silently dropped when the shared artifact→principleId resolver was extracted (ERR-142); and escapes externally-supplied values interpolated into CSS deep-link selectors to close a selector-injection path (ERR-143). Installer bundle content is new, so the installer needs a release.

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
