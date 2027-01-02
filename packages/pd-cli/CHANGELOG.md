# @principles/pd-cli

## 5.4.5

### Patch Changes

- 46799df: Use the same bounded correction observer deadline on all supported hosts, honor shorter parent/caller budgets, and distinguish verified model timeouts from invalid or explicitly truncated outputs. Also recognize API keys saved in the PD Console through the same credential resolver used at model dispatch, without exposing key values.
- e3516cc: A missing keyword no longer rules out a correction. Sample retained, authorized Codex and WorkBuddy turns for bounded semantic review. Learn from event-bound verdicts without reprocessing unchanged inputs; preserve explicit opt-outs.
- Updated dependencies [46799df]
- Updated dependencies [e3516cc]
  - @principles/core@15.0.1
  - @principles/host-runtime@6.10.4
  - @principles/codex-adapter@0.20.4
  - @principles/workbuddy-adapter@0.13.7
  - principles-disciple@8.5.4

## 5.4.4

### Patch Changes

- 4dd229d: Replayed Codex transcript evidence rows no longer pass replay time off as event time: when a transcript record proves its own timestamp, a verified-outcome row inserted by a from-zero ingestion is stamped with that recorded event time (untrustworthy or absent timestamps keep the documented write-time stamp). Catch-up results now flag a from-zero live-root ingestion (`initial` plus the stable `transcript_initial_ingest` warning), so a re-read stays observable on the success path instead of being indistinguishable from live activity. (PRI-1378)
  
  Normalize credible recorded times to fixed UTC millisecond precision, fall back to write time when future/invalid, and expose successful initial catch-up counts in CLI, service status, and the existing bounded Console ingestion-health window without classifying success as a degradation.
- 6461341: Narrow the product `./runtime` export surface (PRI-1379, docs/architecture/PD-complexity-reduction-audit.md T5/C6): 40 lab-only symbols (synthetic baseline, proven-channel baseline, pain-flood simulation contracts) are removed from the `@principles/core/runtime` barrel. 31 of them are re-exposed through the new narrow `@principles/core/runtime/lab` subpath consumed by the pd-cli lab commands and their runner services; 9 symbols with zero production consumers are removed without re-export. `MVP_CHANNELS` stays on `./runtime` because pd-console production code (ApprovalsConsoleModel, approvals routes) consumes it. In-repo consumers are repointed in the same change; see the PRI-1379 records in export-admissions.json. pd-cli (import repoint only, CLI behavior unchanged) and the bundling installer are declared patch per the release-intent guard (N-3 / C4).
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
  - @principles/codex-adapter@0.20.3
  - @principles/workbuddy-adapter@0.13.6
  - principles-disciple@8.5.3
  - @principles/core@15.0.0

## 5.4.3

### Patch Changes

- 93a83c6: Keep Codex transcript ingestion moving when a turn holds several user messages or Codex archived an old rollout. A follow-up the user sends while a turn is still running is stored as an additional message of the turn instead of holding the checkpoint forever; a lineage conflict now names the exact record to quarantine; a rollout Codex compressed to `.jsonl.zst` is a closed transcript, no longer a permanent worker degradation.
- b2843d1: Complete SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 remediation: Rollout Reviewer recovery, `waiting_for_evidence` re-evaluation, OpenClaw Pain Inbox native turn/tool recovery, WorkBuddy behaviorEvidence wiring, `source_rule` diagnostic precision, truncation uniqueness guard, observation close verification, and unified Console/Companion/CLI disposition reporting.
- Updated dependencies [2839525]
- Updated dependencies [93a83c6]
- Updated dependencies [b2843d1]
- Updated dependencies [2b5e5a9]
- Updated dependencies [a164bdb]
- Updated dependencies [33b45ac]
  - @principles/host-runtime@6.10.2
  - @principles/codex-adapter@0.20.2
  - @principles/core@14.9.2
  - @principles/workbuddy-adapter@0.13.5
  - principles-disciple@8.5.2

## 5.4.2

### Patch Changes

- ebec7a1: Settle worker liveness for its own invocation, even when a cycle throws or the supervisor confirms termination. Do not clear a later cycle.
- b84e238: Give bounded Codex catch-up both checkpoint and live-root opportunities across worker restarts; report verified ingestion failures separately from ordinary lag.
- 01145e4: Group repeated Codex catch-up warnings from bounded workspace logs and retire alerts only after verified checkpoint advancement.
- c18f7ec: Bind Companion approval and rule notifications to the workspace and verified Console instance that actually produced them. Keep release monitoring independent of approval reads.
- fa698d0: Keep idle audit preparation, unique observation reservation, daily budget, transport attempts, verified results, and completion uncertainty distinct. All three hosts use the same bounded selection, dispatch deadline and authoritative read report. No new audit retry loop, model substitution, or permission layer.
- 95556da: Use the existing profile availability contract for explicit pre-response SDK transport exceptions in the Pi adapter, rather than repeatedly trying output formats on a known unavailable route. Preserve the authorized profile order and existing response, deadline, single-request, and nonavailability guards.
- d0615be: Restrict stall host-source citations to active (`operational`/`promoted`) observations, enable Windows `codex.cmd` version probing with `windowsHide`, filter first live-block evidence in SQLite without loading full history, and validate custom `PLUGIN_DATA` directories in Codex setup before runtime installation.
- 496a60e: <!-- coderabbit-ai-generated:v1 -->
  
  <!-- coderabbit-ai-generated-section:v1:fbace3bceae75c173af7d386ee04b49f6b6b7f37f1242828de8f3a20558085f2 -->
  
  Show Companion notices by default. First live blocks and host restrictions include the rule name and approval time. Workspace evaluation failures show a failure title without an approval time and open the enforcement status panel. Cite a unique native `tool_call:<id>` in diagnosis prompts, keep the host source on stall inbox admissions, keep Codex plugin bindings out of the trusted bundle, and refresh an existing OpenClaw plugin when the workspace schema upgrades.
  
  <!-- /coderabbit-ai-generated:v1 -->
- 5c0e654: Allow all three hosts to prepare source-linked rule review drafts through the ordinary authorized native replay path, without a pilot-only permit or fixed reviewed phrase. Preserve independently verified pilot reviews, exact source and approval checks, and shadow-before-enforcement.
- f1bcde7: Keep failed diagnosis recovery atomic and explicitly scoped. Preview the full current family, preserve completed stages, reject stale confirmations and unapproved attempt-budget extensions, and report the actual recovered members.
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
- Updated dependencies [cbbe6d7]
  - @principles/codex-adapter@0.20.1
  - @principles/workbuddy-adapter@0.13.4
  - principles-disciple@8.5.1
  - @principles/host-runtime@6.10.1
  - @principles/core@14.9.1

## 5.4.1

### Patch Changes

- 5fec1e8: Distinguish Codex plugin hook review records from the global feature switch and guide users to verify live hook execution.
- 441b369: 修复诊断父任务恢复后已耗尽额度的失败子环节仍无法运行的问题；控制台与 CLI 原子恢复失败环节，保留已成功环节及产物。
- 3832b66: 控制中心可为默认运行模型选择最多三个有序备用模型。仅在已授权默认绑定的模型不可用时且没有可用语义结果时切换；不重放已经提交的任务，不改变独立绑定或研究调用的授权。
- Updated dependencies [9cd86fe]
- Updated dependencies [441b369]
- Updated dependencies [21d5896]
- Updated dependencies [94cf544]
- Updated dependencies [29d2662]
- Updated dependencies [3832b66]
- Updated dependencies [1e3e9f4]
- Updated dependencies [3dc9c63]
- Updated dependencies [87518a1]
- Updated dependencies [68c706f]
- Updated dependencies [3e9210a]
- Updated dependencies [029f64a]
- Updated dependencies [8babe4e]
- Updated dependencies [1933f41]
- Updated dependencies [8dff84e]
- Updated dependencies [c4b9375]
- Updated dependencies [2124735]
  - @principles/codex-adapter@0.20.0
  - @principles/core@14.9.0
  - @principles/host-runtime@6.10.0
  - principles-disciple@8.5.0
  - @principles/workbuddy-adapter@0.13.3

## 5.4.0

### Minor Changes

- b598594: One Console for every workspace of an installation (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1/§4.0). `pd console open` with no `--workspace` — the Companion's entry — now opens the installation's aggregate Console instead of failing with `workspace_missing`. The launcher decides the scope before anything else (`--scope`, then `PD_CONSOLE_SCOPE`, then the default: aggregate in a normal install, single in an isolated one), reuses the running aggregate of this installation only after checking its installation, Owner, protocol, version and re-verified target list, starts one aggregate at a time under a per-installation launch lock, and records the instance's address so a later entry finds it whatever port it prefers. A `--workspace` opens that workspace's own target by a deep link (`/?workspaceRef=`); an instance that refuses to start has its reason and next step relayed instead of a bare exit code.
  
  The aggregate Console addresses every governance request to the workspace the request names (`x-pd-workspace-ref`, `x-pd-binding-revision` on writes) and serves none without one; the page that is opened offers the choice, enters a deep-linked target directly, and lets the Owner switch workspaces from the sidebar. An instance that names no workspace anchors at the first workspace it can verify, never the directory it was started from; with nothing verified it refuses to start. `@principles/install-layout` gains the opaque identities behind this (installation, workspace ref, binding revision, Owner scope) and the launcher ⇄ console protocol version.
  
  `pd console open --scope single` keeps the one-workspace behavior unchanged, exact-match reuse included.

### Patch Changes

- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE PR C (M1/M2/M3/M6 + §8/§9.1 negatives):
  
  - WorkBuddy 实时纠正识别实际开关一致性：`isWorkbuddyLiveKeywordPainActive`（host-runtime）成为 hook 预检与准入闸门的唯一判定（原先两种极性并存）；安装器升级不再覆盖 Owner 的显式 `enabled: true`；采集健康区分对话记录与独立实时识别的真实状态；卡片提供「开启实时识别」单一入口（复用既有注册旗标 PATCH，宿主集成关闭时 409 拒绝并给出 nextAction）。
  - Codex 卸载清理覆盖插件注册的每一个事件：`CODEX_EVENTS` 补上 `Stop`（修复卸载残留——PD 拥有的 Stop 组在卸载后仍每回合执行），并由「从真实插件清单生成夹具」的契约测试钉住。
  - §9.1 负例自动化：缺助手轮次（Stop 已到、助手轮未达——只存用户轮，绝不从 last_assistant_message 伪造；Stage-2 上下文以 0 为已证无前序助手轮）、停用中在途任务（禁用不被在途任务阻塞；迟到完成不复活；重复禁用收敛 409）。
  - M6 双宿主 TestDouble 全链：拒学（高置信 NONE 判定→resolved_none、零 Pain、不投毒后续纠正）与失败恢复（分类器失败→带尝试次数挂起→下一周期恰一次准入），两宿主各自经真实 hook+摄取+准入状态机验证。
- 09d431e: SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 PR D（§7.1 / §10 / M7 离线 / M8 回归钉住）：
  
  - 采集健康每宿主 16 环节可展开「管道链路」：每环节带 SPEC 五元组（最后成功时间/证据引用/当前原因/恢复动作/未验证提示），默认突出第一处断点；not_found 与 Owner 待决不算故障（§5.4）；工作区级事实显式标注 scope。`@principles/core` 的变更为 test-only（M7 离线三验），patch 声明仅用于通过发布意图守卫的显式声明。
  - §10 数据集交接只读映射：每条正式 Pain 一行，按原生 ID 定位宿主/版本/轨迹顺序/任务尝试/候选/批准/LEDGER 原则/激活版本/投递/后续机会/缺口/演练标记；五项消费者不变量（ID 冲突/时间错位/缺项/同源重复/测试污染）由构建器自检强制。
  - service-host 状态路由遵守 §7 单源预算（30s 串行等待 → 3s 有界，迟到值丢弃）。
  - M8 四回归中三项（缺序/开关实际关闭/分类积压）经链路环节钉住，版本不支持由 codex 版本分类器既有测试覆盖。
  
  - 修正宿主链路统计归属、待证与成功时间口径、OpenClaw 原生观测、WorkBuddy 实际识别开关及只读健康收集；真实路由和页面回归覆盖。
- 09d431e: Keep host-scoped evidence, failed-task pages and forward observation controls consistent across workspaces. Preserve native correction identity and candidate links during isolated PD Lab replay.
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
  - @principles/codex-adapter@0.19.2
  - @principles/workbuddy-adapter@0.13.2
  - principles-disciple@8.4.2

## 5.3.1

### Patch Changes

- 7f3583d: Upgrade both released state schema 004 variants to one strict 005 baseline within offline installer maintenance, preserving historical database rows and rollback evidence. Preserve actual runtime initialization failure diagnostics.
- Updated dependencies [9947584]
- Updated dependencies [76bede7]
- Updated dependencies [2e54fcd]
- Updated dependencies [dbaa7e6]
- Updated dependencies [425bd7e]
- Updated dependencies [7f3583d]
  - @principles/core@14.7.1

## 5.3.0

### Minor Changes

- 3d38a45: Upgrade mode declarations to Clean-Slate `ModeDeclarationV2` with embedded `decisionBasis`, add deterministic on-demand `evaluateDecisionConsistency`, wire read-only diagnosis evidence hints, and render 3-step causal summaries in `pd-console` (`SPEC-PD-RULE-POLICY-DECISION-CHAIN-001` v0.4). Removes `ModeDeclarationV1` and `validateModeDeclarationV1` from `@principles/core/runtime/internalization/rule-policy-modes`.
- 07416a9: Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.

### Patch Changes

- 5ba886e: Add read-only `pd principles list` and `pd principles show <principleId[@version]>` commands as the agent query prerequisite for retiring `.state/principle_training_state.json` (PRI-1361 P4-3c).
- 4f558fd: Read saved diagnosis and reuse decisions without invoking the model again. A finished reuse no longer reports a missing new principle, and rereading does not consume a candidate. `pd pain retry`, the OpenClaw pain hook and the Codex worker recognise a candidate that waits on the Owner for any recorded reason (not only a reuse park) and show its own guidance instead of a bare degraded status.
- 4a46995: Make rule-policy effects observable and recoverable: add a fail-closed independent-task follow-up section to the principle effectiveness report, bounded per-activation event drill-down in the decision ledger, host-compatible recovery for restricted Live rules, and a read-only CLI follow-up view.
- 07326b7: Finish transactional stage publication for Dreamer, Philosopher's downstream Scribe, Artificer, OwnerBrief and PolicyRefiner. Keep human-review refusal and fact requests in the same fenced settlement, retaining valid checkpoint recovery and eliminating the separate run-output success shortcut. Observer errors after committed verdicts no longer reverse their returned status.
- 31ff643: Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.
  
  Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.
  
  For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.
- Updated dependencies [a8985b4]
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
  - principles-disciple@8.4.0
  - @principles/core@14.7.0
  - @principles/host-runtime@6.8.0
  - @principles/workbuddy-adapter@0.13.0
  - @principles/codex-adapter@0.19.0

## 5.2.1

### Patch Changes

- b2005d1: Resume an approved candidate creation interrupted before consumption or its first Dreamer task, without repeating the Owner decision.
- e45acc7: Recover the original durable promotion receipt when an Owner retries the same decision after a lost response, without re-running promotion readiness or recording another decision. Conflicting requests and activation state changes still require a fresh review.
- de04442: Launch Windows scheduled PD service runs through a console-free Windows GUI launcher with a kill-on-close process job so the periodic task does not open a console window; retain task identity, cadence and exit status on refresh.
- Updated dependencies [09a2528]
- Updated dependencies [41f8a92]
- Updated dependencies [6f7c878]
- Updated dependencies [da80fd8]
- Updated dependencies [b101210]
- Updated dependencies [b2961cc]
- Updated dependencies [b2005d1]
- Updated dependencies [e45acc7]
- Updated dependencies [270e4fc]
- Updated dependencies [8c76b4d]
  - @principles/codex-adapter@0.18.2
  - @principles/host-runtime@6.7.1
  - @principles/core@14.6.1
  - principles-disciple@8.3.1

## 5.2.0

### Minor Changes

- ea26272: Add the read-only principle effectiveness report (PRI-1295). Core adds `readPrincipleEffectiveness` to the `./runtime` subpath; pd-cli adds `pd principles effectiveness --principle-id <id> [--json]`, which reports delivery, runtime-verified behavior evidence and same-anchor Pain recurrence for one principle without scoring, ranking or writing any state.

### Patch Changes

- Updated dependencies [dd294f7]
- Updated dependencies [d0087de]
- Updated dependencies [d0087de]
- Updated dependencies [ea26272]
- Updated dependencies [d0087de]
- Updated dependencies [afbc79b]
- Updated dependencies [2bb76b8]
  - @principles/codex-adapter@0.18.1
  - @principles/host-runtime@6.7.0
  - @principles/core@14.6.0

## 5.1.1

### Patch Changes

- 2072fb5: Make a rule's enforcement level honest about what it can do (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T01–T03). One shared check in core judges an enforcement start by where its rule is evaluated and by the channels the host has proven: it refuses `remind` and `block` on a `turn_end` rule, `pushback` anywhere else, `remind` on a host with no advisory channel, and every level on a rule that mixes turn-end and tool calls. Each Owner decision writer (continue observing, promotion, challenger start, approval and rollback, recovery) applies the evaluation-point half inside its own write transaction, and the readiness review, the CLI and the Console apply the host-capability half. The Console offers only the levels the server accepts and states why the others are not offered. Continuing an observation now keeps the approved level; changing it needs a new approval. At turn end a level that cannot act is no longer recorded as `block`: the rule keeps observing and the ledger row names the configured level and that nothing was done. The `rule-policy-gate` subpath adds `checkPolicyEnforcementCompatibility`, `policyEnforcementConstraintOf` and their two types.
- Updated dependencies [9373b22]
- Updated dependencies [f28b0ba]
- Updated dependencies [10304a6]
- Updated dependencies [8f299f6]
- Updated dependencies [463fdeb]
- Updated dependencies [2072fb5]
  - @principles/core@14.5.0
  - @principles/host-runtime@6.6.0

## 5.1.0

### Minor Changes

- cc8e0f5: Retire 12 legacy `gone` feature-flag tombstones and graduate 11 validated capabilities to built-in features without runtime feature flags (`correction_observer`, `signal_collector`, `internalization_auto_consumer`, `feedback_channel`, `codex_conversation_ingestion`, `intent_engineering`, `pain_diagnosis_persistence`, `principle_receipt_self_report`, `l2_dreamer`, `diagnostician_async_cli`, and `anonymous_product_telemetry`), preserving all consent, agent-enablement, runtime-profile, and environment eligibility guardrails. The now-unused public predicate `isIntentAnchoringEnabled` is removed from `@principles/core/runtime` together with the `intent_engineering` retirement.

### Patch Changes

- 7e95112: Enable `owner_brief_generation` and `host.workbuddy` feature flags by default while keeping both quiet and explicitly disableable via `.pd/config.yaml`.
  
  Aligns the installer's read-only `pd setup status` governance projection with the runtime's effective-flag resolution: an absent or malformed `host.workbuddy` key now falls to the registry default (ON), so status no longer reports OFF (or an enable hint) for a config the runtime already treats as ON; an explicit `enabled: false` opt-out is still reported as OFF. `pd health --host workbuddy` relabels the now-unreachable `DEFAULT_OFF` state (the state string itself is unchanged for JSON-contract stability). `@principles/pd-console` also changed in this PR, but it is a private package and therefore not changesets-managed.
- 7dbc2fc: Return the original receipt for an already completed Owner reuse decision, even after its principle is retired. New and pending reuse decisions still require an eligible current proposal.
- fbae4d4: Keep every Owner-approved prompt revision bound to the version it replaces, whichever producer created the approval target: a replacement now refuses with `prompt_replacement_reviewed_base_changed` when the live version was itself put in place by a replacement and the approved artifact's lineage does not reference it. Retrying an older decision can therefore no longer retire a newer explicitly approved version. Sibling replacements over a plain (never-replaced) live base keep their established same-principle contract, and a failed record commit now reports the persisted guard reason instead of an opaque failure.
- Updated dependencies [62b4674]
- Updated dependencies [57e0295]
- Updated dependencies [6285b07]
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
- Updated dependencies [f450050]
- Updated dependencies [590594c]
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
  - @principles/codex-adapter@0.18.0
  - @principles/workbuddy-adapter@0.12.0
  - principles-disciple@8.3.0

## 5.0.10

### Patch Changes

- 8c38d21: Count RulePolicy shadow evidence only for the resolved promotion host in Console and CLI. Evidence remains unavailable when the host is unresolved or the ledger cannot establish complete history.
- 9b8ee31: UX-12: Add lightweight interactive terminal review (`pd review`) so Owners can inspect, approve, or reject pending principle approvals directly from the CLI without switching to a browser.
- Updated dependencies [3093b4d]
- Updated dependencies [c4d290d]
- Updated dependencies [2222a49]
- Updated dependencies [197d380]
- Updated dependencies [2fb11b5]
- Updated dependencies [36c15a5]
- Updated dependencies [8c38d21]
  - @principles/core@14.3.0
  - @principles/host-runtime@6.4.2
  - principles-disciple@8.2.4
  - @principles/codex-adapter@0.17.15

## 5.0.9

### Patch Changes

- 49c6d22: Split `commands/candidate.ts` (2,927L) into 4 cohesive acyclic modules (`candidate-shared.ts`, `candidate-inspect.ts`, `candidate-internalize.ts`, `candidate-review-helpers.ts`) behind the verbatim `candidate.ts` facade (PRI-1359 P2-4). Zero public API or behavior changes.

## 5.0.8

### Patch Changes

- 7074ced: Guard PD-Lab generation requests at the CLI adapter boundary and refuse malformed revocation records.
  
  Bind authorized forward observations to clean Git revisions and native OpenClaw model evidence when available.
  
  Verify the Codex rollout version and expose a pre-gate observation boundary for authorized Lab snapshots.
- 0a1bf5f: Complete monorepo-wide SQLite connection consolidation across `@principles/core`, `@principles/pd-cli`, `@principles/pd-console`, and `principles-disciple` (39 raw call sites consolidated to canonical factories + permanent monorepo zero-raw guard test, PRI-1360 P3-3).
- b2b5fab: `pd runtime activation` rule-replacement handling no longer retires a newer shadow activation when an older, already-activated approval is retried; the superseded target must be an earlier revision of the approved artifact.
- Updated dependencies [9412fcd]
- Updated dependencies [51e91b7]
- Updated dependencies [7074ced]
- Updated dependencies [aa7621a]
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
- Updated dependencies [8ab3080]
- Updated dependencies [8ab3080]
  - @principles/core@14.2.0
  - @principles/host-runtime@6.4.1
  - principles-disciple@8.2.3
  - @principles/codex-adapter@0.17.14
  - @principles/workbuddy-adapter@0.11.13

## 5.0.7

### Patch Changes

- ac04466: Let PD Companion submit a locally confirmed feedback draft through the existing managed manual receipt path. Preserve the original operation after interruption, and keep clock rollback distinct from a genuinely expired report.
- Updated dependencies [125cf4b]
- Updated dependencies [0f32c4b]
- Updated dependencies [b617e4e]
- Updated dependencies [957b4e5]
- Updated dependencies [7e429f5]
- Updated dependencies [ea8814c]
- Updated dependencies [363a0bf]
- Updated dependencies [ac04466]
- Updated dependencies [e62275b]
- Updated dependencies [713147a]
  - @principles/host-runtime@6.4.0
  - @principles/core@14.1.1
  - principles-disciple@8.2.1
  - @principles/codex-adapter@0.17.13
  - @principles/workbuddy-adapter@0.11.12

## 5.0.6

### Patch Changes

- 11f122a: Fix the Console approval reading entries (Today, the compact reader, the full workbench): a sentence that merely mentions a technical identifier is no longer hidden, the original text is always expandable, and an approval that cannot be adopted says why and where to go next.
  
  Add the Owner approval brief behind the `owner_brief_generation` flag (default off, Console settings switch): each pending approval can show a plain-language brief of what happened, what the assistant will do, what adoption means and the risks, with every line resting on the original sentence it cites. The brief is bound to the exact approval revision, is revalidated against current material on every read, is replaced by excerpts when generation fails or the material changes, and is withdrawn when its source is revoked. Adopting or declining records which brief version was shown; a failure to record that is reported, never silent.
- 899d4b8: Provide the canonical workspace database path to a newly started Companion-managed console so its local feedback draft can stay scoped to the right workspace. This does not submit feedback or change launch output for ordinary clients.
- 4d14cd3: Resume an interrupted explicitly submitted asynchronous local Pain report only under its original managed workspace ownership. Preserve previous reports and leave unproved pending operations untouched.
- 6274301: Close the R5 idle-audit evidence gaps across Codex, WorkBuddy and OpenClaw: preserve head and tail tool-output evidence at the source, read structured host failure facts, share one evidence snapshot between priority triage and audit, bind principle visibility to the exact turn and immutable artifact version on every Scribe path, and persist explicit audit failure outcomes instead of no-finding.
- 8d48082: Recover a rule's verified source principle when its diagnosis was saved before the principle became available, including after a restart. If no exact relationship is supported, PD does not guess or ask the user to link it by hand. Preserve saved human decisions and the existing distinct approvals for observing and enabling a rule.
- 95c7ebf: Keep verified same-source rule relationships out of the routine manual-link queue. Allow the explicitly reviewed, recorded-write investigation contract to reach the existing Owner review flow only when independently supported by currently authorized, exactly matched observations. Preserve normal Owner approval and the separate activation decision. Unverified previously linked or unsupported rules do not receive automatic authority.
- 8cd189d: Consolidate argument error handling for Codex, WorkBuddy and OpenClaw workers while preserving their existing messages, output channels and exit codes.
- Updated dependencies [11f122a]
- Updated dependencies [67bdbed]
- Updated dependencies [689ef88]
- Updated dependencies [f12e3ef]
- Updated dependencies [4d14cd3]
- Updated dependencies [6274301]
- Updated dependencies [aeb1ed8]
- Updated dependencies [70c0940]
- Updated dependencies [8d48082]
- Updated dependencies [c267115]
- Updated dependencies [95c7ebf]
- Updated dependencies [c625e7e]
- Updated dependencies [de3674f]
- Updated dependencies [15a23db]
- Updated dependencies [ec12857]
- Updated dependencies [047b2ff]
- Updated dependencies [7cc0754]
- Updated dependencies [8c1c6f8]
- Updated dependencies [e69de05]
  - @principles/core@14.1.0
  - @principles/host-runtime@6.3.0
  - @principles/codex-adapter@0.17.12
  - @principles/workbuddy-adapter@0.11.11
  - principles-disciple@8.2.0
  - @principles/install-layout@0.12.2

## 5.0.5

### Patch Changes

- Updated dependencies [13502e0]
- Updated dependencies [209f40e]
- Updated dependencies [5914421]
- Updated dependencies [7fa9b0e]
  - @principles/core@14.0.0
  - principles-disciple@8.1.6
  - @principles/host-runtime@6.2.1
  - @principles/codex-adapter@0.17.11
  - @principles/workbuddy-adapter@0.11.10

## 5.0.4

### Patch Changes

- 3331edd: Console workspace identity (incident 2026-12-15): `/api/health` instance now reports the bound workspaceDir; `pd console open` never silently reuses a console bound to a different workspace or one that cannot prove its workspace — it binds a correct console on a fallback port instead; the console sidebar always shows which workspace it is bound to, with a plain-language hint when that workspace provably holds no conversation activity.
- 4449096: Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
- 9f1f7d6: Isolate live policy evaluation from oversized and excess shadow rules. Record applicable decisions and counters atomically, deduplicate delivery retries and use explicit neutral observations for first promotion. Challenger trials retain their own time and judgment limits.
  
  Let Owners review authorized behavior examples and resume a blocked task in Console. Surface evidence gaps, reminder settlements and disputed comparisons, and avoid rescheduling the same failed refinement solely because the day changed. Existing Owner approvals and promotion thresholds remain in force.
- Updated dependencies [a2a6992]
- Updated dependencies [4449096]
- Updated dependencies [587179a]
- Updated dependencies [a24e401]
- Updated dependencies [bb30d01]
- Updated dependencies [9f1f7d6]
  - @principles/core@13.2.0
  - @principles/host-runtime@6.2.0
  - principles-disciple@8.1.5

## 5.0.3

### Patch Changes

- c4c22a5: `pd activation approve` now upgrades the ledger principle behind the approved artifact to `active`, the same post-activation step the Console approve entry performs. Before, a CLI approval left `principle_training_state.json` at `candidate` while `activations` said live; a retry on an already-approved activation repairs such a ledger. A retry only repairs a ledger still waiting for that activation: if the Owner archived or deprecated the principle since, that later decision is kept and reported as a `ledgerWarning` instead of being silently overwritten. The ledger's `updatePrinciple` gained an optional `onlyFromStatus` precondition that is evaluated inside the single-writer lock, and the ledger adapter exposes it as `completeActivation`.
- c4c22a5: Pain evidence recovery: pains detected by the host hook or approved from the Pain Inbox (no `submit_pain` tool row) were refused on their first patrol attempt and parked unrecoverable. They now recover through the session PD's own capture bound them to; transcript reading admits every Owner turn of a long session; backfill recovers an Owner turn missed in the middle of a session and a message the host recorded twice; assistant chunks already contained in a captured reply are no longer re-inserted as new evidence (which re-opened completed diagnosis families). `pd pain recover-evidence` and the worker event report the recovered Owner turns.
  
  Review hardening of the same paths: a long captured message is matched by its full text (the reader returns every message live capture could have inlined uncut) and is no longer re-inserted as a copy; an assistant chunk counts as present only inside the reply of its own host run, so an independent reply — a later one, or one that merely repeats earlier text — keeps its own row and point in time; session turn lists present a recovered mid-session turn in event order; an unreadable store is retried on the next patrol cycle instead of being parked as a permanent verdict; and recovery no longer writes evidence behind a running diagnosis — it is deferred to the next cycle, and when a diagnosis wins the race for the family after evidence landed, a durable reopen request makes the next patrol cycle re-open the family over the recovered evidence. The patrol serves pending requests before every other pain, and recovery honors such a request before it resolves the session binding — a binding that has become unreadable on a later cycle no longer ends the request unfulfilled, and a request whose family is still in flight waits instead of being refused. The recovery ledger itself is written under the same cross-process lock the Principle Ledger uses, so a patrol bookkeeping write can no longer lose a reopen request the CLI just wrote. A message event without a timestamp of its own takes its time from the row (epoch milliseconds), so a recovered mid-session turn keeps its place in the evidence timeline; and with several agent stores the completeness probe asks every store for the session instead of taking the first store's zero for an answer.
- Updated dependencies [c4c22a5]
- Updated dependencies [c4c22a5]
- Updated dependencies [86fcc90]
  - @principles/core@13.1.6
  - @principles/host-runtime@6.1.6
  - principles-disciple@8.1.4

## 5.0.2

### Patch Changes

- d84f798: Share admission-refusal formatting across candidate intake, review and repair without changing command output or exit status.
- 0c835ad: Share service run-once refusal and lock-overlap handling across managed and dry-run modes without changing output or exit behavior.
- e124ed9: Approving a RulePolicy into shadow now records the Owner's digest-binding decision in the same transaction as the activation, so shadow rules are actually evaluated. Previously the approval path wrote only the activation row; the gate skipped every shadow rule with `policy_digest_unbound`. `pd runtime activation approve` and the Console approve route pass the authenticated Owner identity and refuse (rule approvals only, before any write) when none is registered. `pd activation list --json` now reports `evaluable` and, when false, `reason` for each rule activation.
- Updated dependencies [daec51b]
- Updated dependencies [cf6b4b0]
- Updated dependencies [e124ed9]
  - @principles/core@13.1.2
  - @principles/host-runtime@6.1.3

## 5.0.1

### Patch Changes

- 66cf5f4: Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.
- Updated dependencies [66cf5f4]
  - @principles/core@13.1.1
  - @principles/host-runtime@6.1.2
  - principles-disciple@8.1.2

## 5.0.0

### Major Changes

- 59a53c9: Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.

### Patch Changes

- Updated dependencies [0353dcb]
- Updated dependencies [59a53c9]
  - @principles/core@13.0.0
  - @principles/host-runtime@6.0.0
  - principles-disciple@8.0.0
  - @principles/codex-adapter@0.17.10
  - @principles/workbuddy-adapter@0.11.9

## 4.6.0

### Minor Changes

- 7e130de: RulePolicy first-live promotion path: shadow evidence is read from the production decision ledger instead of the legacy RuleCode event-log shape, so a RulePolicy that has completed Owner-approved shadow observation can be promoted through the authenticated Console activation route with real applicable-judgment, trigger-rate, unknown-rate and challenger-window evidence. CLI `pd activation promote` now refuses RulePolicy artifacts with `console_promotion_required` and directs the Owner to the Console activation page, while `pd activation approve --json` preserves dispatcher `reason`/`nextAction` diagnostics for invalid artifacts.

### Patch Changes

- cad5e0a: Improve RulePolicy generation replay evidence, revision feedback, and structured output contracts for redacted host trajectories.
- Updated dependencies [7e130de]
- Updated dependencies [cad5e0a]
- Updated dependencies [702121b]
  - @principles/core@12.4.0
  - @principles/host-runtime@5.7.1

## 4.5.0

### Minor Changes

- f5005ad: RulePolicy audit fixes (PRI-1342, R1 batch): the RuleHost gate recognises a `pd mode` / `pd activation` recovery command only behind the installer-owned absolute shim and reads it with the quoting rules of the shell that runs that shim. A Windows `.cmd` shim never treats a backslash as a quote escape, so `--reason "\"; <statement>; \""` is no longer exempted as a waiver; bare `pd activation list|deactivate` is no longer trusted. The declare/waive commands in a block message are rendered by the same core module that recognises them, so they pass the gate and run as printed on Windows (`& "<shim>"` when the path has a space). `cmd /c`, `powershell -Command`, `bash -c` and a backslash command path now classify as unparsed instead of an empty class list. `pd mode waive --reason-file <.principles/modes/*.txt>` carries a waiver reason whose punctuation a shell would act on; the block message's waive command uses it.
- b38b782: RulePolicy audit fixes (PRI-1342, R2 batch): the fixed evaluator case matrix now derives its action kind, freshness base and design-gate resolution from the rule instead of hard-coding write/2026-01-02, so execute-only, agent-only, time-freshAfter and escalate rules can be generated, refined and approved; a rule whose appliesTo names a kind no RuleHost input can carry (communicate, added to the schema vocabulary by #3005) is refused with `policy_kind_not_evaluable:<kind>` by the matrix, generation, refinement and challenger approval instead of passing every fixed case vacuously; rollback idempotency keys include the unique current activation id and the promotion replay verifies the promoted activation is still live, so ping-pong rollbacks can no longer report a false success; the Refiner no-regression gate refuses kill-switch `not(known(...))` triggers on facts no case carries, widened exempt prefixes, appliesTo changes, message edits, obligation weakening, whole-test edits, reserved `label_` test ids and vacuous label-case bypasses; the three host-facing rule texts (messages.why, obligation.label, customChecks question) are sanitized with one shared rule set (NFKC normalization, command/approval/instruction-override detection, angle brackets, format characters); and challenger approval payloads (CLI `pd rule challenger status` and the Console governance panel) now carry the old/new rule diff, the Refiner change summary and single-sided comparison counts.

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
  - principles-disciple@7.2.0
  - @principles/codex-adapter@0.17.9

## 4.4.0

### Minor Changes

- 675bd3a: SPEC-PD-RULE-POLICY-001 task 27.1 + 27.3 (PRI-1338): RulePolicy refinement runner, trigger scan, and queue/entry-point wiring.
  
  Adds the core `policy_refiner` calibration runner. It reads the current live policy fresh, invokes the model only through `PDRuntimeAdapter` with the P-11 contract, runs at most three revision rounds with fresh deterministic feedback, enforces the no-regression gate over permanent rule tests, Owner-labeled cases, the fixed matrix, replay, strictness budget, and `label_case_not_evaluable`, and writes only a pending candidate artifact — never activates or replaces the live policy. A valid `no_change` result writes no artifact.
  
  The host consumer cycle now scans live policies through the same metrics/trigger pure functions, deduplicates queued refinement work, and enqueues executable `policy_refiner` tasks. The shared executor and `pd runtime internalization run-once --runner policy_refiner` dispatch them; queue actionability and full-chain runner scope include the calibration kind. Host evidence assembly joins current artifact provenance, host capabilities, live-mode decisions, labels/cases, waiver reasons, replay timelines, and rendered rule cards without mutating governance state.
- 552d51c: SPEC-PD-RULE-POLICY-001 task 27.2 (PRI-1338): RulePolicy challenger trials, Owner approval/rejection, rollback, and rejection feedback.
  
  Adds the 7-day/50-applicable-judgment challenger trial contract, same-physical-call live/challenger comparison, automatic activation of pending Refiner candidates as non-enforcing challengers, Owner-approved atomic replacement through the existing Owner decision service, atomic challenger rejection with feedback into later Refiner input, rollback to previously approved versions through the same promotion authority, and `pd rule challenger status|approve|reject` plus `pd rule rollback` / `pd rule versions` operator surfaces. Challenger trials remain evidence-only until an authenticated configured Owner explicitly promotes them.
- f5fc0fd: SPEC-PD-RULE-PRECONDITION-EVIDENCE tasks 28/29: declaration credibility evidence, durable Fact_Request capture, and offline declaration audit inputs.
  
  Computes investigate/verify cross-check scores for `pd mode declare` from the same host-semantics/path normalization used by production evidence, persists them with the declaration, and returns them in the CLI result. Adds the durable `fact_requests` store keyed by normalized observe fingerprints, wires Artificer `fact_unavailable` and Refiner `no_change` fact requests into production runner assembly, and exposes a read-only list port for Console/Owner inspection. Adds the sampled offline `declaration_audit` scan using the verbatim P-12 judge prompt; it writes `offline_review` Policy_Label evidence only and never changes judgments, decisions, or activation state. `workspace.declarationAuditSampleRatio` controls sampling (default 0/disabled; set a value in `(0,1]` such as `0.2` to opt in).

### Patch Changes

- Updated dependencies [e3f55fd]
- Updated dependencies [675bd3a]
- Updated dependencies [552d51c]
- Updated dependencies [f5fc0fd]
- Updated dependencies [27f4b58]
  - @principles/core@12.2.0
  - @principles/host-runtime@5.6.0

## 4.3.1

### Patch Changes

- 2374aec: Re-anchor sentinel pain_events rows to the verified host session during evidence recovery (Owner decision 2026-12-08, option A). MCP-ingested pains whose host-session claim never verified at submit time kept the `cli`/`unknown` sentinel in `pain_events.session_id` forever — and the behavior-example pack assembler matches Owner-selected tool calls against exactly that field, so RuleCode evidence attach was structurally impossible for those pains (artificer permanently parked in needs_human_review). Recovery already correlates the real session first-party from the submit tool_call row; it now completes the capture record by re-anchoring sentinel rows — never overwriting real capture provenance (SQL-level guard + conflict surfacing), audited in recovery_actions.jsonl, idempotent, and independent of the diagnosis reopen discipline.
- Updated dependencies [2374aec]
  - @principles/host-runtime@5.5.2

## 4.3.0

### Minor Changes

- 5c33529: SPEC-PD-RULE-POLICY-001 tasks 25 + 26 (PRI-1338): Owner labels with generated test cases, and policy metrics with the refinement trigger.
  
  `pd rule label` records Owner labels through the existing Owner identity mechanism. Labels on a decision (`correct_block` / `false_positive`) generate test cases from the decision's fact snapshot; a `missed` label rebuilds the selected call's facts through the same trajectory reconstruction the replay engine uses; `substantive` / `perfunctory` / `unclear` register without a case. Label and case commit atomically — a refused or failed command writes no state. `pd runtime init --confirm --rebuild-preserve-data` is verified to preserve `policy_labels` / `policy_label_cases` rows unchanged.
  
  `computePolicyMetrics` / `shouldRefine` (core-internal for now; the Refiner batch consumes them) compute trigger, compliance and appeal rates plus false-positive and missed counts over a default 14-day window, and fire exactly on the design thresholds — suppressed while a challenger trial is active.

### Patch Changes

- Updated dependencies [5c33529]
  - @principles/core@12.1.0

## 4.2.1

### Patch Changes

- 6d27a95: SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001: worker-automatic pain evidence recovery (Owner directive 2026-12-07 — automation is the product; CLI is for host agents; pains never suspend). The OpenClaw worker cycle now patrols recent pipeline pains BEFORE the target-evidence reconcile: evidence incompleteness is detected from existing data (censored skeleton rows, unbound-but-correlatable submissions), at most one recovery executes per cycle through the single shared recovery authority (extracted into host-runtime `runPainEvidenceRecovery`; the CLI is now a thin wrapper), consent is re-read per attempt (fail-closed), retry budgets persist across worker restarts, and unrecoverable pains go to honest terminal states with structured reasons instead of silent limbo. Capture-blocked writes now emit bounded deduped observability events instead of returning silently.
- Updated dependencies [5654091]
- Updated dependencies [bddc08f]
- Updated dependencies [847b5c7]
- Updated dependencies [6d27a95]
- Updated dependencies [f0a3baa]
  - @principles/core@12.0.1
  - principles-disciple@7.1.0
  - @principles/host-runtime@5.5.0
  - @principles/codex-adapter@0.17.8
  - @principles/workbuddy-adapter@0.11.8

## 4.2.0

### Minor Changes

- 360b662: SPEC-PD-PAIN-EVIDENCE-RECOVERY-001: pain evidence recovery from the authorized host transcript. Adds `pd pain recover-evidence` (dry-run by default, --confirm executes): correlates the pain binding first-party from PD's own tool_calls rows, reads the single correlated session from the OpenClaw transcript store read-only/consent-gated/bounded, completes censored skeleton user turns and inserts missing assistant turns into trajectory.db with per-row audit provenance, writes the binding into the pain payload, and re-opens terminal diagnosis families through the CR-06 reopen authority. Reverses the SPEC TD section-1.3 absolute prohibition as deliberate posture change under the zero-config authorization model (Owner directive 2026-12-07).

### Patch Changes

- 5b9f568: Clean-Slate Wave 2I: retire the graduated `rulecode_context_v2` feature flag across Core, host adapters, CLI, and Console so Runtime Governance Context assembly and v2 RuleCode activation operate unconditionally while preserving Codex ingestion privacy gating and missing-fact suspension.
- 24eabf1: Remove the free-code RuleCode generation path for SPEC-PD-RULE-POLICY-001 task 21.2. `@principles/core` deletes the `ArtificerL2Adapter` generation assembly, the `artificer-l2-tool-contract` / `artificer-output-typebox` generation-side helpers, and the runner fallback that produced `implementationCode` when no policy evidence was wired; Artificer generation is now exclusively the RulePolicyV2 policy contract introduced in task 21.1. The `./runtime` entry point no longer exports the generation-only symbols `ArtificerL2Adapter`, `ArtificerL2AdapterConfig`, `ArtificerL2OutputCapture`, `ArtificerL2ToolContext`, `ARTIFICER_L2_TOOL_WHITELIST`, `buildArtificerL2Tools`, `ArtificerRuleOutputTypebox`, `ArtificerSourceTraceTypebox`, `GoldenTraceCaseInputTypebox`, and `RULECODE_SPEC_TEXT`. Existing code-bearing artifacts remain reviewable and activatable through the retained evaluation surfaces (`artificer-code-bearing` is intentionally kept until task 35); only the generation branch is removed. `@principles/host-runtime` and `@principles/pd-cli` rewire their internalization assembly and pipeline fixtures onto the policy evidence path with no operator-facing surface change. The telemetry union follows the deletion: `artificer_l2_turn`, `artificer_l2_complete`, `artificer_lineage_echo_corrected`, and `context_budget_trimmed` are pruned with their only emit sites, and the policy generation signals `artificer_policy_generation_unsupported` / `artificer_policy_lineage_artifact_invalid` are registered (PRI-1338); the durable workspace telemetry allowlist drops the dead `artificer_l2_complete` entry.
- Updated dependencies [5b9f568]
- Updated dependencies [dd67588]
- Updated dependencies [4b71d93]
- Updated dependencies [360b662]
- Updated dependencies [12c0476]
- Updated dependencies [24eabf1]
  - @principles/core@12.0.0
  - @principles/host-runtime@5.4.0
  - @principles/codex-adapter@0.17.7
  - @principles/workbuddy-adapter@0.11.7
  - principles-disciple@7.0.4

## 4.1.1

### Patch Changes

- c84698e: Clean-Slate Wave 2F: retire the graduated `principle_receipt_ledger` feature flag so receipt ledger and intervention evidence collection are always active without per-call flag gating.
- 9c727c7: Clean-Slate Wave 2G: retire the graduated `evaluator_artificer_repair_loop` and `diagnostician_core_grounding` feature flags so evaluator repair loop wiring and diagnostician core axiom grounding run unconditionally.
- 181442e: PRI-1338 task 22: add the shared RulePolicy artifact envelope and P-8 rule-card contract, route evaluator/owner approval review for policy artifacts through deterministic generation evidence while preserving legacy implementationCode artifacts, rerun policy tests and the fixed case matrix during rule activation, and surface policy shadow-evidence shape mismatch explicitly instead of as zero observations.
- 81a107d: Fix schema-004 data-preserving runtime rebuilds for same-version baseline drift. `pd runtime init --confirm --rebuild-preserve-data` now applies to any incompatible schema-004 `state.db` whose current baseline validation fails closed — including databases that already have `mode_declarations` but drifted on later objects such as `activation_decisions` — while healthy schema-004 databases are left untouched and non-004 databases still refuse rebuild. The core incompatibility error now carries a structured `state_schema_baseline_incompatible` reason code for the CLI repair path.
- Updated dependencies [f92d717]
- Updated dependencies [c84698e]
- Updated dependencies [9c727c7]
- Updated dependencies [d60bd6b]
- Updated dependencies [181442e]
- Updated dependencies [81a107d]
- Updated dependencies [463b762]
  - @principles/core@11.1.2
  - @principles/host-runtime@5.3.1
  - @principles/codex-adapter@0.17.6
  - @principles/workbuddy-adapter@0.11.6
  - principles-disciple@7.0.3

## 4.1.0

### Minor Changes

- eabffb3: Add SPEC-PD-RULE-POLICY-001 Requirement 14 offline RulePolicy testing and replay. `@principles/core` gains the pure policy test runner, fixed evaluator-behavior case matrix, and replay simulation/report contracts; the existing `rule-policy-gate` subpath minimally exposes the replay entry points used across packages. `@principles/host-runtime` gains a read-only trajectory timeline reader and production-parity reconstruction of decision-point actions and facts, sharing the same realpath/unproven-target canonicalizer as the live policy gate. `@principles/pd-cli` adds `pd rule replay`, a read-only replay command with strict single-object `--json` output, artifact/catalog validation, and before/after hash evidence for `trajectory.db` plus its `-wal` sidecar when present. Replay uses the artifact's suggested enforcement (or explicitly reported `observe` fallback), does not simulate reminder escalation, fixes mode state as absent, and writes no database or filesystem state.
- cafca15: Add the SPEC-PD-RULE-POLICY-001 phase 3 gate enforcement. `@principles/core` gains the RulePolicyV2 artifact and validator, the rule expression language with three-valued evaluation, the fact catalog and command classifier, the policy evaluator (obligations, enforcement levels, escalation from reminder to block, waivers), the policy message renderers, and an append-only decision ledger (`policy_decisions`, `policy_session_counters`, label tables) in the `state.db` baseline, plus the `rule-policy-facts` and `rule-policy-gate` subpaths. `RuleHostInput` carries `action.targetPaths` and `action.commandClasses`. `@principles/host-runtime` evaluates an Owner-activated RulePolicyV2 inside the production RuleHost gate in-process (no RuleCode subprocess), reads the enforcement from the activation decision (`enforcement_json`), verifies the approved artifact digest, keeps shadow and challenger policies out of the live decision, and writes one ledger row per judgment; it adds the fact assembler, mode-state facts and advisory delivery. `@principles/pd-cli` enforces the Owner-decided waiver quota in `pd mode waive`. Codex delivers reminders as PreToolUse `additionalContext`, OpenClaw through `tool_result_persist`; WorkBuddy has no advisory channel yet and degrades a reminder to observe with a recorded reason. The `openclaw-plugin` `rulehost-evidence` satellite size budget is rebaselined. Existing workspaces whose `004` database predates these tables fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which recreates the current baseline and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
- ef18c06: Add the SPEC-PD-RULE-POLICY-001 phase 2 mode surface. `@principles/core` gains the cognitive-act registry with verbatim prompts and output validators, mode declaration validators, and an append-only `mode_declarations` table in the `state.db` baseline and the new `@principles/core/runtime/internalization/rule-policy-modes` subpath. `@principles/host-runtime` gains the `rule-policy-paths-fs` subpath. `@principles/pd-cli` gains `pd mode declare|waive|show`. `mode_declare` and `mode_waive` become registered recovery control surfaces; the `pd` command recognizer accepts only an absolute executable path supplied through `trustedPdBinaries` (bare `pd` is not trusted), and the host-runtime recovery probe reports the two new capabilities, and the console activations model (shipped inside create-principles-disciple) lists them. The built-in exemption for rule-policy write targets moves to `.principles/modes/`. Existing `004` workspaces are not migrated automatically: they fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which archives the old database, recreates the current baseline, and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.

### Patch Changes

- 7ffd381: Clean-Slate Wave 1A dead code and overdue compatibility cleanup:
  
  - Align `PD_ARCHITECTURE_OVERVIEW.md` §6.5 and `VERSIONING_AND_COMPATIBILITY.md` with `AGENTS.md` §2A Clean-Slate (marking post-GA compatibility/deprecation cycles suspended during Clean-Slate and updating stale `RUNTIME_V2_SCHEMA_VERSION` references).
  - Re-point live RuleCode sandbox security and replay/live parity guards (`sandbox-escape-regression.test.ts`, `rulecode-replay-live-parity.test.ts`, `architecture-regression.test.ts`, `child-process-windows-hide.test.ts`) onto `@principles/host-runtime/src/rule-implementation-runtime.ts`, and delete the dead OpenClaw plugin copy (`rule-implementation-runtime.ts` + `node-vm-polyfill.ts`).
  - Delete the obsolete zero-reference `runtime-barrel-surface.json` fixture.
  - Remove the overdue Core 4.x `@principles/core/runtime-v2` fallbacks in the Codex plugin payload (`pd-setup.cjs`, `verify-pinned-runtime-capability.cjs`, with `.codex-plugin/plugin.json` bumped to `0.3.71`), retire deprecated zero-consumer compatibility aliases (`RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS`, `isRuntimeV2Exclusive` in `pd demo story-a --json`, `DEFAULT_CAS_LOCK_STALE_MS` / ignored `staleMs` on CAS transition options, and `getLedgerFilePath` in `openclaw-plugin`), and tighten `io-seam-registry.json` (`namingPolicy.exemptFiles` and `allowedIdentifiers`).
- 03c0c59: Require explicit Owner-confirmed Pain classifications at the MCP submission boundary, add the honest `unclassified` fallback across the shared Pain contract, and preserve principle-deviation anchors during dead-letter replay. Empty diagnostician run stubs no longer by themselves trigger governed-host source-material denial for unbound Pain diagnosis.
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
  - principles-disciple@7.0.1
  - @principles/codex-adapter@0.17.5
  - @principles/workbuddy-adapter@0.11.5

## 4.0.1

### Patch Changes

- fcf2e12: OpenClaw now reads tool-observation risk paths from the workspace's `.pd/config.yaml` (`profile.risk_paths`). The plugin and installer no longer ship or initialize `.principles/PROFILE.json` or its schema. If you want to keep settings from that legacy file, migrate the supported settings manually. `pd config doctor` detects the old file and shows the migration step without editing or deleting it.
- d631b67: Retire the OpenClaw-only `.state/pain_settings.json` config and template. Trajectory storage uses the runtime defaults, and the session loop detector uses an 8,000-token input threshold (the retired template used 4,000). No YAML keys are added for these internal values. `pd config doctor` reports an existing legacy file without modifying it; no migration is required.
- Updated dependencies [fcf2e12]
- Updated dependencies [10f729f]
- Updated dependencies [d631b67]
  - principles-disciple@7.0.0

## 4.0.0

### Major Changes

- ca7f260: Retire the deprecated workflow funnel loader, its runtime resolver exports, and the hidden pd runtime flow show command. Configure diagnostician runtime profiles in .pd/config.yaml; Doctor continues to flag the old file without loading it. Stop decoding retired OpenClaw assistant-output empathy markers without changing trajectory schema, consent checks, evidence sanitization, or signal collection.

### Patch Changes

- Updated dependencies [9ec6c8a]
- Updated dependencies [ca7f260]
  - @principles/host-runtime@5.2.0
  - @principles/core@11.0.0
  - principles-disciple@6.1.2
  - @principles/workbuddy-adapter@0.11.4
  - @principles/codex-adapter@0.17.4

## 3.0.0

### Major Changes

- a9e77ec: Retire the complete retired-RuleCode compatibility-scan chain under the Clean-Slate contract. RuleCode validation keeps its executable-text masking internally, but the legacy contract scanner, activation compatibility read model, hidden `pd runtime compatibility-scan` command, Console scan endpoint/display, host-runtime retired-symbol backstop, and installer upgrade preflight/visibility plumbing are removed as one current-path cleanup. Normal RuleHost admission evidence gates, live gate evaluation, and circuit behavior are unchanged.

### Patch Changes

- 7652549: Require a durable effective verdict for evaluator and rollout reviewer transitions. TransitionDecisionInput no longer accepts legacyRunnerDecision; transitionInputFromTask now takes replay options as its second argument. Malformed evaluator replay evidence no longer interprets sandbox errors as RuleHost decisions or infers an error classification from a decision. Existing task and artifact writers require no change. CLI promotion commands now describe the durable-verdict requirement rather than advertising a removed fallback.
- Updated dependencies [7652549]
- Updated dependencies [48d9593]
- Updated dependencies [a9e77ec]
- Updated dependencies [a8d4d29]
- Updated dependencies [b119a3f]
- Updated dependencies [a2c9a29]
- Updated dependencies [95edc68]
  - @principles/core@10.0.0
  - @principles/host-runtime@5.0.0
  - principles-disciple@6.0.0
  - @principles/codex-adapter@0.17.2
  - @principles/workbuddy-adapter@0.11.2

## 2.17.0

### Minor Changes

- 6fa3e0f: Add the E0 synthetic-fixture forward evidence collection boundary: schema v4 opportunity/provenance primitives, authorized host write paths, close/Pain invalidation coherence, operator migration validation, and the narrow public evidence/schema seams consumed by host adapters, OpenClaw, PD-Lab, and pd-cli.

### Patch Changes

- Updated dependencies [6fa3e0f]
  - @principles/core@9.1.0
  - @principles/host-runtime@4.12.0
  - @principles/codex-adapter@0.17.1
  - @principles/workbuddy-adapter@0.11.1
  - principles-disciple@5.1.0

## 2.16.0

### Minor Changes

- 0e015f6: Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R1: flip the four existing pain perception feature flags to default-on (zero new flags), add shared exclusive file locking and `grantConsentIfAbsent` to the v3 conversation-ingestion consent ledger (preserving W1 fail-closed WorkBuddy consent), add `Stage2ContextHydrator` for Codex/WorkBuddy Gate 3 context hydration, and add Console `/api/config/pain-perception` control and consent endpoints.

### Patch Changes

- e10536e: Retire disconnected or superseded internals across the OpenClaw plugin, the packaged installer update seam, and pd-cli: the plugin-local prompt activation reader duplicate and one-off measurement harness, the orphaned Console update-pipeline protectors, and four never-wired SPEC update decision modules superseded by the ADR-0024 journal-truth architecture. `pd version` now derives the last update transaction from the ReleaseManager transaction journals instead of a stream no production path ever wrote. Registered host hooks, Console APIs, CLI surfaces, installer runtime behavior, and data schemas are unchanged.
- Updated dependencies [e10536e]
- Updated dependencies [d0d5fc2]
- Updated dependencies [0e015f6]
- Updated dependencies [94b14d8]
- Updated dependencies [ee7602f]
- Updated dependencies [7e61ea5]
- Updated dependencies [bf11432]
- Updated dependencies [3c9b301]
- Updated dependencies [60d145f]
  - principles-disciple@5.0.0
  - @principles/core@9.0.0
  - @principles/host-runtime@4.11.0
  - @principles/workbuddy-adapter@0.11.0
  - @principles/codex-adapter@0.17.0

## 2.15.0

### Minor Changes

- 7f84ede: Pipeline convergence connection fixes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Steps 1–3):
  
  - Focus Dreamer exploration on the seeded candidate's persisted `sourceRecommendation` with observable degradation when absent.
  - Surface read-only shadow association suggestions (`diagnostician-association-shadow.ts`, `authorizesGeneration: false`) in PD Console rule-binding review without automatic writes.
  - Wire model-boundary source-material authorization re-verification (`assertArtifactEvidenceAuthorized`) into Dreamer, Philosopher, and Scribe runners and extend `formation-context.ts` + collection layer with deterministic `decisionBoundaryAt` / `visible_at_decision_time` / `post_hoc_owner_clarification` separation.
  - Review remediation (PRI-1332): the Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged or corrupt; the decision boundary is derived only from authenticated host-trajectory sources (never the diagnostician's own run records); only a credibly Owner-authored correction is a post-hoc Owner clarification; evidence time is never guessed from an identifier and stays unknown without a server-recorded classification.

### Patch Changes

- Updated dependencies [7f84ede]
- Updated dependencies [0cb8775]
- Updated dependencies [7d0ff42]
- Updated dependencies [196396c]
  - @principles/core@8.7.0
  - @principles/host-runtime@4.10.0
  - principles-disciple@4.7.0
  - @principles/codex-adapter@0.16.2
  - @principles/workbuddy-adapter@0.10.2

## 2.14.4

### Patch Changes

- 49ca316: Propagate the Clean-Slate Phase 3A retirement semantics through host installers, runtime workers, health commands, and successor enqueueing.
- Updated dependencies [49ca316]
- Updated dependencies [49ca316]
- Updated dependencies [49ca316]
- Updated dependencies [1830115]
- Updated dependencies [dd3e3cd]
  - @principles/core@8.6.0
  - @principles/host-runtime@4.9.4
  - @principles/codex-adapter@0.16.1
  - @principles/workbuddy-adapter@0.10.1

## 2.14.3

### Patch Changes

- 3d0034c: Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
- 3e69d97: PRI-1326 RuleCode evidence-compatibility remediation: fail-closed activation admission gate for the PRI-1324 evidence semantics (raw normalizedPath identity, paramsSummary fallback target proof, unverified call identity, hidden context reads), read-only evidence classification of validated rule artifacts in the compatibility read model (active AND historical; incomplete never masks as clean), operator-facing evidence section in `pd runtime compatibility-scan` and the console activation page, evidence-aware target-evidence adversarial replay matrix, and deterministic template path matching now gated on structured_path targetEvidence. Activation/promotion flow unchanged otherwise; no migration, no approval rewrite, no Shadow/Live expansion.
- Updated dependencies [3d0034c]
- Updated dependencies [3e69d97]
  - @principles/core@8.5.3
  - @principles/host-runtime@4.9.3
  - principles-disciple@4.6.4

## 2.14.2

### Patch Changes

- 5f4952c: Update archived documentation references embedded in source comments, test fixtures, feature-flag descriptions, and operator-facing next-action text after legacy specs and fix reports moved under docs/archive.
- 75f7541: Improve installation status clarity, Pain authorization visibility, and read-only service execution observability while preserving existing safety gates and runtime behavior.
- Updated dependencies [5f4952c]
- Updated dependencies [0906c31]
- Updated dependencies [75f7541]
  - @principles/host-runtime@4.9.2
  - principles-disciple@4.6.2
  - @principles/core@8.5.2

## 2.14.1

### Patch Changes

- 0a6cd2a: PRI-1325: harden the Windows Service Host scheduler run-once lifecycle. Windows scheduler registrations now use an explicit quiet batch mode that does not depend on interactive-console stdout, exits deterministically after the managed run has settled, and can refresh exact pre-quiet PD registrations without weakening foreign-task protection. Early lock-acquisition refusals now persist structured reason/nextAction diagnostics to run-once-status.json when the status location is writable, without fabricating discovery or execution evidence.
- Updated dependencies [316a743]
  - @principles/core@8.5.1
  - @principles/host-runtime@4.9.1
  - principles-disciple@4.6.1

## 2.14.0

### Minor Changes

- 67a1779: PRI-1319 evidence integrity hardening (SPEC v1.1): claim-aware admission gate with full check trail (additive optional admission_json fields; legacy confidence semantics and the 0.5 threshold unchanged; synthetic-only and lineage-only material now refused with dedicated reasons); OpenClaw session-binding claim verification and the governance trajectory reader can read the plugin's own user_turns/assistant_turns tables under the same consent gate (audit B-1/B-2); Stage A/B model inputs are persisted to runs.input_payload and the distiller/router outputs may carry optional parallel confidence dimensions; candidate internalize resolves split-pipeline lineage via the diag_router-<parent> fallback (real-pipeline defect: every MCP candidate was refused internalization).
- 1b50814: P0 consent re-audit remediation (Fix-A..H, 2026-11-29). OpenClaw: conversation body capture now requires BOTH the host flag (exactly true) and a granted consent ledger record through one fail-closed authority; the import-time allowConversationAccess auto-grant is removed. pd-cli gains `pd openclaw setup` (--accept/--decline/--show-disclosure) to record/revoke the OpenClaw consent ledger, and decline triggers the immediate source-revocation sweep, whose report now covers the newly swept trajectory turn rows, blob files, signal_confirmations excerpts, and per-host skipped steps (host-runtime Fix-E r2: file-first blob deletion, containment-checked refs, NOT NULL-safe assistant purge). Installer: legacy-worker process scan retries three times with a 60s PowerShell timeout, tokenizes command lines per Windows argv quoting rules before the bounded-marker check, recognizes --once/--status/--readiness as bounded invocations, persists scan evidence on pending provisioning records, and keeps an injected process-table failure fail-closed. Diagnostician pipeline (core): the one-shot stage budget is clamped to the remaining parent budget, and the router stage receives its own 1.5× budget with the parent budget re-derived as the sum of stage needs — fixing the deterministic router under-timeout observed in the 2026-11-29 real-pipeline acceptance.

### Patch Changes

- c748a69: PD Phase 1.5 evidence-infrastructure remediation (SPEC PD_PHASE_1_5 v1.0, 2026-11-29). Core: trajectory.db gains an additive `tool_calls.turn_id` column (the host's own turn identity — the same value as assistant_turns.run_id — giving an exact Turn→ToolCall join; legacy rows stay NULL and are never backfilled) and an immutable `environment_snapshots` table with an allow-listed writer `recordEnvironmentSnapshot` (secrets excluded by construction, payload bound by sha256, captureSchemaVersion pin). Host runtime: the shared after-tool-call handler persists turn_id from the host event context, captures one environment row per session via the new `afterToolCallEnvironment` option, converges the forward-evidence schema on every raw open path (production handler, governance admission), and exposes the capture facts to adapters. OpenClaw plugin: recordToolCall carries the event runId as turnId with a local additive-column guard. PD-Lab: the admission probe now declares the snapshot fidelity contract (pd-lab-snapshot.v1 manifest with FULL_FIDELITY/DB_ONLY modes, component digest binding, state.db verification, FULL_FIDELITY blob payload verification with honest integrity downgrade instead of silent pass), computes the report state model (executionStatus/admissionStatus/integrityStatus/authorizationStatus/redactionStatus/pathResults) with `ok` as an honest admission aggregate instead of a hardcoded true, verifies D6 decisions as structured owner-decision records (decisionId/purpose/validity window/approvalEvidence + git-protected revocation registry) with per-case grants bound to the dataset-level decision, recursively scans every dataset string leaf for redaction markers, reports a missing sessions row as a structured SOURCE_GAP instead of a silent skip, refuses a non-redacted dataset with neither --d6-decision nor --fixture at the entry, and discloses PIPELINE_REPLAY-READY-with-preview-only-outputs as a limitation; snapshot-and-discover emits the snapshot manifest at capture time and the A/B arm materializer initializes BOTH databases from the same controlled snapshot (HISTORICAL_REPLAY) instead of leaving state.db empty.
- Updated dependencies [c748a69]
- Updated dependencies [67a1779]
- Updated dependencies [1b50814]
  - @principles/core@8.5.0
  - @principles/host-runtime@4.9.0
  - principles-disciple@4.6.0

## 2.13.1

### Patch Changes

- e302023: PRI-1299 Phase 1: unify evaluator repair task creation behind the core `createRepairTask` authority. host-runtime and pd-cli repair seeders now share the same RepairSuccessorIdentity adjudication, exact payload/channel checks, lineage proof, CAS backfill, atomic insert, and UNIQUE-race re-arbitration instead of maintaining parallel creation implementations. R1/R2 identities remain distinct, same-identity repairs are adopted only when their complete persisted identity matches, malformed or conflicting repairs fail closed, and `repairTaskRole: repair_artificer` records the OD-8 dual-role transition durably rather than relying on implicit `taskKind` inference.
- Updated dependencies [e302023]
  - @principles/core@8.4.1
  - @principles/host-runtime@4.8.1
  - principles-disciple@4.5.1

## 2.13.0

### Minor Changes

- 2a5d707: BREAKING (PRI-1278): PD Service Host becomes the only background runtime. Companion loses all background execution capability (worker start/supervision/scheduling/respawn) and keeps UI/Control Plane only. The OpenClaw in-process auto-consumer, continuous worker modes, handover/rollback orchestration, shadow-run, and worker-drain machinery are deleted. New workspaces provision to `service_host_owned` only; bounded `--once` worker cycles run exclusively under Service Host management; `host=none` workspaces wait for host binding instead of falling back to any legacy consumer. No legacy-compatibility path is retained.

### Patch Changes

- e3ddf90: PRI-1299: unify successor lookup behind the core parent/kind/channel authority, push exact candidate filtering into TaskStore, and fail closed with complete structured conflict details when multiple persisted successors declare the same logical successor.
- 012adba: Repair task lineage validation + CAS backfill uplifted into `@principles/core` (PRI-1300). The new `validateAndBackfillRepairLineage` (@principles/core `./runtime` export, admitted) is the ONE write-side implementation of repair-lineage verification + missing parent/correlation backfill: it composes the existing `verifyRepairTaskIdentity` read-only authority with the six-precondition snapshot CAS (diagnosticJson + status/attemptCount/maxAttempts/leaseOwner/leaseExpiresAt/leaseGeneration) and returns a structured discriminated union instead of throwing host-shaped errors. The two evaluator repair seeders (host-runtime consumer governance + pd-cli rulehost pipeline runner) and the orchestrator `REOPEN_SOURCE_EVALUATOR` completion branch now share this single implementation — the per-host copies of hydrate + mergePITaskMetadata + full-snapshot CAS that drifted in parallel are deleted. The enumerated external contract is unchanged: host error string literals, throw/return shapes, terminal-status reuse refusal, telemetry/log lines, the CAS precondition set, and the zero-partial-write guarantee on concurrent modification are all preserved and pinned by the existing host/orchestrator suites plus new real-sqlite core tests. One deliberate hardening is review-visible: lineage backfill now replaces only the `pi_metadata` envelope and preserves unrelated root diagnostic keys (for example runner retry/validator evidence) instead of rebuilding the whole `diagnosticJson` document and silently dropping those keys.
- Updated dependencies [2a5d707]
- Updated dependencies [e3ddf90]
- Updated dependencies [012adba]
- Updated dependencies [a7a3479]
  - @principles/core@8.4.0
  - @principles/install-layout@0.12.0
  - principles-disciple@4.5.0
  - @principles/codex-adapter@0.16.0
  - @principles/workbuddy-adapter@0.10.0
  - @principles/host-runtime@4.8.0

## 2.12.2

### Patch Changes

- a0a390e: Pipeline Spine Phase 2B/3 (PRI-1293): ONE single-step runner executor and ONE authoritative PeerRunnerKind correlation lineage. `executeSelectedInternalizationTask` (@principles/host-runtime, SPEC-authorized new export, re-exported by the existing consumer-cycle barrel star) extracts in place the six Peer Runner constructions from the consumer cycle and collapses the six hand-rolled branches in `pd runtime internalization run-once`; hosts keep their own entry facts (adapter/L2 routing, Owner-evidence preflight, workspace-scoped evaluator telemetry, gateDeps provenance) as typed discriminated-union inputs, and the scribe/artificer/evaluator ledger identity wiring is assembled once from (workspaceDir, stateManager) instead of three inline copies per entry. `rulehost-pipeline-runner` stays an independent synchronous adversarial operator (whitelisted). Four construction-point whitelists (diagnostician runners, internalization peer runners, PainSignalBridge, PainToPrincipleService) land in architecture-regression with multiline-tolerant scans, positive non-vacuity pins and file:line violation messages.
  
  Phase 3 fail-closes PeerRunnerKind lineage: `resolveAuthoritativeCorrelationId` (core-internal `correlation-lineage.ts`, reached cross-package only through a read-only static on `InternalizationOrchestrator`) walks parentTaskId only (10-edge bound, visited-set cycle detection, dangling-parent refusal), requires chain-wide trimmed correlationId consistency, cross-checks the root dreamer's two independent persisted identities (taskId-derived vs seed candidateId — A/A passes, A/B refuses `conflicting_root_identity_sources`, single-side adopts, both-blind refuses), and never accepts a descendant claim without root-side corroboration. The gate is wired at the single write authorities: commitNextTaskProposal ADVANCE (new structured `lineage_refused` decision — zero successor creation), the reopen core shared by Owner revise_once / rollout needs_revision / repair-complete reopen / revision cascade (structured `lineage_refused:<reason>` refusal before any mutation, historical chains safely backfill the recovered id into the same atomic write), the source-correction CAS reopen, and both evaluator repair seeders (host-runtime governance + pd-cli rulehost), which now persist correlationId + parentTaskId=sourceEvaluatorTaskId on repair tasks so repair chains prove back to their root dreamer and the next evaluator inherits the same id through the existing metadata machinery. DiagnosticianStageKind subtasks keep their parentTaskId + dependencyTaskIds semantics — no correlationId gate. Diagnostician chain behaviors, MVP core-loop invariants, deterministic repair ids, causeId idempotency and lease/recovery mechanics are unchanged and pinned by the existing suites plus new unit/integration/parity tests (12 mandated lineage cases through real stores).
- Updated dependencies [a0a390e]
  - @principles/core@8.3.1
  - @principles/host-runtime@4.7.2
  - principles-disciple@4.4.1

## 2.12.1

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
  - principles-disciple@4.4.0
  - @principles/host-runtime@4.7.1
  - @principles/codex-adapter@0.15.1
  - @principles/workbuddy-adapter@0.9.1
  - @principles/install-layout@0.11.1

## 2.12.0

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
- Updated dependencies [c7b2856]
- Updated dependencies [d738de4]
- Updated dependencies [2b8ac42]
- Updated dependencies [49a7713]
- Updated dependencies [b99dc3d]
- Updated dependencies [db6fb22]
- Updated dependencies [c895c64]
  - principles-disciple@4.3.1
  - @principles/core@8.2.0
  - @principles/host-runtime@4.7.0
  - @principles/codex-adapter@0.15.0
  - @principles/workbuddy-adapter@0.9.0
  - @principles/install-layout@0.11.0

## 2.11.1

### Patch Changes

- 8b44fbf: pd console open: detect and evict stale console processes that still answer
  /api/health but can no longer serve the UI (deleted entry file or missing
  web bundle). The console health endpoint now reports an instance block
  (pid, serverEntry, webIndexExists); the launcher verifies the reported pid's
  live command line AND its ownership of the listen socket before terminating
  it (fail closed when unverifiable), then binds a healthy console on the
  preferred port. pd health reports the state as stale_running.
- Updated dependencies [bfe31e9]
  - @principles/core@8.1.1

## 2.11.0

### Minor Changes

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

- 00ec958: fix: `runtime internalization run-once` 新增 `--only-candidates <ids>` 选项，把 wakeOnce 的探测与派发选择限定在指定候选链内（实验分片隔离）；同时修复 `--reps`/`--formation-depth` 预算参数的校验与 ab-grid 分片转发。PRI-1284。
  
  风险对账（AGENTS.md §14，error:context EP-02/EP-04/EP-14 HIGH）：
  
  - **EP-02（真实生产入口消费）**：`--only-candidates` 由真实命令树 `buildPdProgram()` → `runtime internalization run-once` 注册并消费，测试文件 `runtime-internalization-run-once.cli-wiring.test.ts` 驱动真实 Commander parse，probe 与 dispatch 两层 wakeOnce 均断言携带候选过滤谓词。
  - **EP-04（CLI 边界）**：解析发生在 Commander 层而非仅 handler；`--reps`/`--formation-depth` 在 ab-run 与 ab-grid 两个入口均先做正整数校验再产生任何副作用（manifest、分片、记录），`--flag=value` 等号形式被规范化接受而非静默回退；恢复时预算不一致在写任何记录前拒绝。
  - **EP-14（跨包发布边界）**：`piTaskBelongsToCandidates` 通过 admission 记录从 `@principles/core` runtime barrel 导出（expires 2027-05-23），消费方为 pd-cli `runtime-internalization-run-once.ts`；barrel 冻结快照与 export-surface baseline 已同步重录，pd-cli 侧测试经真实 specifier 解析。
- Updated dependencies [00ec958]
- Updated dependencies [d2799f4]
- Updated dependencies [652409b]
- Updated dependencies [9eaa8a3]
- Updated dependencies [3a3b142]
- Updated dependencies [f1bb2fe]
  - @principles/core@8.1.0
  - @principles/host-runtime@4.6.0
  - @principles/codex-adapter@0.14.0
  - @principles/workbuddy-adapter@0.8.0
  - @principles/install-layout@0.10.0
  - principles-disciple@4.3.0

## 2.10.0

### Minor Changes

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
  - @principles/host-runtime@4.5.1
  - principles-disciple@4.2.1
  - @principles/codex-adapter@0.13.1
  - @principles/workbuddy-adapter@0.7.1
  - @principles/install-layout@0.9.1

## 2.9.1

### Patch Changes

- 0f949b7: Console 语言层收口 + 宽屏适配：`pd health` 的 openclaw 未接入行文案改为 Owner 视角（移除工单号/内部代号，事实不变）；控制台采集健康页的降级原因码与下一步指引按界面语言渲染（未知原文收进"技术详情"折叠），采集健康/控制中心等页面在大视口下多栏舒展（镜像原则库的 91rem 分档）。

## 2.9.0

### Minor Changes

- 9b63a24: PD Home 单一路径权威收敛（Workspace Layout Redesign）：三宿主配置根与治理工作区彻底隔离，备份根迁至 `<PD_HOME>/.pd/backups`。
  
  - **install-layout**: `PdHomePaths` 增加 `runtimeDir`/`pdRuntimeBackupsDir`/`openclawExtensionDir`/`codexWorkspaceDir`/`workbuddyConfigDir`/`workbuddyWorkspaceDir`；生产模式解析 `CODEX_HOME`/`WORKBUDDY_CONFIG_DIR` 覆盖，实验模式对其绝对性与边界 fail-closed（新增 `codex_home_not_absolute`/`codex_home_outside_experiment`/`workbuddy_config_dir_not_absolute`/`workbuddy_config_dir_outside_experiment`）；新增 `getInstallLayoutPathsFromPdHome()` 与 `getWorkbuddyHostConfigPathsFromPdHome()` 供已解析 PD Home 复用，消除同一操作内的双重解析。
  - **install-layout / mcp-binding**: `getHostDefaultWorkspaceDirs` 支持 `openclawHome`/`workbuddyConfigDir` 覆盖；launcher-only 拒绝理由新增 `experiment_host_config_invalid`/`openclaw_state_dir_not_absolute`；三份 launcher.cjs 与 `findForeignWorkspaceHost` 保持字节级同源判定。
  - **create-principles-disciple**: 备份 canonical 根从 `<openclawHome>/pd-backups` 迁至 `<PD_HOME>/.pd/backups`；`migrateLegacyPdBackups()` 由安装器显式搬迁两处遗留位置（旧 OpenClaw 备份根整体 + extensions/ 兄弟目录），返回可审计结果（保留原名、冲突加确定性后缀、失败保留原件、旧根仅在清空后移除）；卸载器 PD-owned 路径与 release-manager overlay 标记改经 PD Home 权威。
  - **pd-console**: 只使用 canonical 备份根；启动期隐式迁移逻辑移除（迁移职责归安装器，Console 不再在启动时搬迁 Owner 文件）。
  - **codex-adapter / workbuddy-adapter / host-runtime / pd-cli / pd-mcp-server**: 全部宿主 hook、ingestion、health、setup、worker、telemetry 与 MCP log 路径改经 `resolvePdHome()` 单一权威；实验环境读/写全部落在 lab 根内，非法配置 fail-closed（结构化 reason + nextAction，rc-9），无 os.homedir() 静默回退。
  - **core**: `runtime/storage-paths` 扩展为全量工作区相对路径契约（`PD_DIRS`/`PD_FILES`/`resolvePdPath`），openclaw-plugin 的私有副本改为 re-export 该单一权威；物理布局不变（ADR-0023 §2.6）。

### Patch Changes

- 09cba00: workspace 归属判定纳入宿主正式声明与 payload 绑定（PRI-1247 复验重开）：默认目录之外，`~/.openclaw/principles-disciple.json` 声明的非默认工作区、Codex PLUGIN_DATA 与 WorkBuddy marketplace 的 mcp-binding.json 绑定同样构成归属；launcher/pd-setup/安装器健康检查/`pd health`/Codex 工作区解析复用同一判定（按最终目录身份比较 junction/大小写），错绑在工具可用前被拒，修复 Codex 安装时不再选中他宿主声明的工作区（launcher 三副本随发）。同批：`pd candidate internalize` 写入口复用准入写门并在领取（wakeOnce）拦截未准入旧任务（PRI-1267）；入队写失败返回单一结构化 JSON 回执（PRI-1268）；链路追踪区分候选被拒/待审/已准入/真实存储失败，拒绝场景不再建议注定被拒的 internalize 命令（PRI-1263）。
  
  评审轮整改（2026-11-18）：跨宿主显式安装重定向到 Codex 自有默认工作区时先创建该目录（原先仅 `--host all` 非显式路径创建，重定向写出指向缺失目录的绑定后被自身健康检查判失败）；internalize 准入门自身写失败同样返回结构化 write_failed；`--dry-run` 预览以同一评估语义计算结论但不落盘（预览零写入，cli-4）；复用待审（admitted+awaiting_owner）在链路追踪中优先呈现为待 Owner 审查而非误报账目写失败。
  
  评审二轮整改（2026-11-18）：工作区声明改从宿主实际配置根读取——共享收集器、安装器 fallback 与 pd-setup 归属检查统一改用 `openclawHome`（即 launcher 依 `OPENCLAW_STATE_DIR`/`OPENCLAW_HOME` 解析的同一根），默认根声明在实际根被覆盖时不再被误用，消除"安装器放行、launcher 拒绝"的两侧分歧；Codex 工作区物化限定在本次安装目标或刷新目标含 Codex 的运行，物化失败归入 Codex 自身的安装/刷新结果而不再越过宿主错误隔离中止整体安装（仅安装 OpenClaw 且 Codex 目录不可写的形态已回归覆盖）。
- 85ec815: 宿主反馈证据链四项修复：`pd_submit_pain` 接受宿主会话声明并按本工作区授权轨迹校验（PRI-1260，verified 才写 sessionIdHint 与回执关联，未验明保留 unbound 合同并回报具体原因）；Codex live/catch-up 采集复用正式 v3 授权判定，缺失/撤回/失败记录在读转录前拒绝（PRI-1262）；超限完整 JSONL 记录由 pipeline 扫描跳过并留可追踪处置，检查点前进、与未完成尾部区分（PRI-1261，Codex+WorkBuddy 生产边界）；授权轨迹读取器接入 pd diagnose/pain retry 与 Codex/WorkBuddy worker/auto-run（PRI-1265，会话两种拼写匹配、过期档不可见）。
  
  评审轮整改（2026-11-18）：live 采集路径同样先过正式授权判定（撤回/缺失不再落 prompt）；超限跳过路径对 `compacted` 控制记录有界提取并应用 compaction（无法安全解析则不越过该记录）；轨迹读取只服务 `retention_class IN (operational, promoted)`、返回最新 N 条、精确 rollout_identity 优先（子代理原文不再混入父会话）、可选 host 隔离；会话校验排除 sentinel 值；过期行重放不再复活正文。
- 8afad8f: 宿主运行与诊断记录三项：父诊断运行记录实际执行 runtime 而非硬编码 openclaw（PRI-1266，历史行读取不变）；worker liveness 记录 lastCycleDriver，`pd codex worker --status` 区分 companion/manual 停滞原因并给出下一步，Companion 停滞转 Owner 通知+托盘，采集降级不阻塞领取钉为回归（PRI-1264）；`pd mcp probe` 对不可验证的同名注册不再拒绝握手（与 PR#2697 安装器姿态对齐，proven foreign 仍拒，PRI-1249 验收补口）。
  
  评审轮整改（2026-11-18）：不可验证注册降级为独立 warning、不再以 first-error 遮蔽后续层（版本不匹配等仍拒绝 probe 放行）；配置性暂停（host.codex 关闭）写入新鲜 paused 心跳，Companion 与 `pd codex worker --status` 不再将有意暂停误报为停滞；托盘新增"worker 周期停滞"持久分区（不复用重启耗尽文案，与 registry 降级去重）。
- Updated dependencies [bf0aa6c]
- Updated dependencies [d3f3dbb]
- Updated dependencies [95086f9]
- Updated dependencies [9b63a24]
- Updated dependencies [09cba00]
- Updated dependencies [85ec815]
- Updated dependencies [8afad8f]
- Updated dependencies [5f2378d]
- Updated dependencies [9b63a24]
- Updated dependencies [0d9a7e1]
  - @principles/core@8.0.0
  - principles-disciple@4.2.0
  - @principles/install-layout@0.9.0
  - @principles/host-runtime@4.5.0
  - @principles/codex-adapter@0.13.0
  - @principles/workbuddy-adapter@0.7.0

## 2.8.1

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
- Updated dependencies [9259474]
- Updated dependencies [8389a54]
  - @principles/install-layout@0.8.3
  - principles-disciple@4.1.8
  - @principles/workbuddy-adapter@0.6.7
  - @principles/core@7.10.1
  - @principles/host-runtime@4.4.0
  - @principles/codex-adapter@0.12.1

## 2.8.0

### Minor Changes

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

- 7d83c6a: 修复两处 CLI 语义缺陷（PRI-1221 / PRI-1222）：
  
  - `runtime internalization run-once` 省略 `--runner` 时不再只派发 dreamer，而是按 formation 顺序（dreamer→philosopher→scribe→…）逐 kind 只读探测，自动发现并执行下一个就绪的 peer 任务。手动驱动 formation 链不再在 dreamer 完成后卡死（philosopher/scribe 就绪任务此前被单 kind 过滤屏蔽）。探测仅覆盖本 CLI 可派发的 peer kind，不会选中 run-once 无法执行的 diagnostician 阶段任务（diag_rootcause/distiller/router）而空转遮蔽就绪任务。显式 `--runner` 行为完全不变；自动消费者始终显式传 `--runner`，不受影响。仅当显式 `--runner` 过滤掉其它 kind 的候选（`filtered_out`）时，输出携带明示的 nextAction。
  - `diagnose run` 的 `--json` 输出新增顶层 `diagnosisSucceeded` 布尔字段（成功、失败与执行异常三类诊断终态均携带），与候选 intake 状态解耦。诊断成功但候选被 admission gate 拒绝是合法终态（仍 exit 1），现在可与真正的诊断链失败区分。退出码保持不变（向后兼容），三态退出码语义写入命令帮助与代码注释。
  
  评审收敛（CodeRabbit 两轮）：
  
  - `diagnosisSucceeded` 改为"观察态"语义：诊断链成功后的后处理异常（候选读取/intake/种子）不再把它覆写为 false，异常终态如实上报（`status` 仍为 `failed`、仍 exit 1）。
  - run-once 自动发现升级为候选级排除：`InternalizationOrchestrator.wakeOnce` 新增可选 `options.skipCandidate` 谓词（additive），探测与派发两次 wake 传入同一过滤器——本 CLI 不可执行的 Code Rule（非 prompt 通道）Artificer 候选不再遮蔽同 kind 后面的可执行任务；全部候选被排除时 `no_ready_tasks.reason` 新增 `all_skipped_by_caller`（stderr 同步可观察）。未传过滤器的调用方（显式 `--runner`、自动消费者）行为逐字节不变。
  - intake 失败提示/退出码说明区分"admission gate 拒绝（合法终态）"与"intakeService 存储故障"；`exit 1 + diagnosisSucceeded:true` 的说明覆盖两种形态（intake 失败见 `intake.candidates[].error`；后处理异常见 `message` + `errorCategory`）。
- Updated dependencies [63e76a8]
- Updated dependencies [45a7fd7]
- Updated dependencies [7d83c6a]
- Updated dependencies [592f50b]
  - @principles/core@7.10.0
  - @principles/host-runtime@4.3.1
  - principles-disciple@4.1.6

## 2.7.0

### Minor Changes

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
- Updated dependencies [94591ce]
- Updated dependencies [9e53829]
- Updated dependencies [2225759]
  - @principles/core@7.9.0
  - principles-disciple@4.1.5
  - @principles/workbuddy-adapter@0.6.6
  - @principles/host-runtime@4.3.0
  - @principles/codex-adapter@0.12.0

## 2.6.1

### Patch Changes

- 32ebfa6: 控制台 LLM 配置改为「选供应商 → 选模型 → 贴密钥」：供应商地址与模型列表来自内置 pi-ai 目录（只读投影），自建端点收进高级设置；密钥写入 `~/.pd/credentials.yaml`（0600 / Windows icacls 尽力而为），环境变量优先，密钥不回显、不进日志与 URL；新增可选的连接测试（先试模型列表，再试极小 chat）并区分网络不可达、认证失败与上游错误。ADR-0016 §2.2/§5 与 ADR-0022 相应适用范围经 Owner 2026-11-14 授权修订（PRI-1213）。
- e1beb86: SIA v1.2（PRI-1214）：Stage A 捕获并持久化不可变 IntentSnapshot（服务端 hash、重试复用首快照），新增 IntentContract V2 与 relevance 唯一权威，审批写入新增服务端战略冲突门禁并只以可空 `intent_decisions.contract_digest` 绑定解决记录；pd-cli 的 internalization 运行入口传递同一 intent 上下文，不改变既有命令契约。
- Updated dependencies [5b0667c]
- Updated dependencies [32ebfa6]
- Updated dependencies [e1beb86]
  - @principles/install-layout@0.8.2
  - @principles/core@7.8.0
  - @principles/host-runtime@4.2.1

## 2.6.0

### Minor Changes

- f671c65: 让「哪些 pd 命令真的在被使用」第一次可以被回答，并堵住技能文档与真实命令树的漂移。
  
  - 记录：`pd` 进程入口新增一次调用记录（`cli_invocation`），写入 `<workspace>/.pd/telemetry/critical-events.jsonl` —— 该 sink 不轮转；`.pd/logs/events_*.jsonl` 7 天即删，无法承载趋势。记录失败被完全吞掉，绝不改变命令退出码；退出码无法确定时写 `UNKNOWN` 而不是 `0`。
  - 只读不破约：记录器只追加到 `pd runtime init` 已引导的 sink，绝不创建目录或文件 —— **未初始化**的工作区里，`pd pain recall` 这类只读命令仍让工作区逐字节不变。sink 已存在时会追加一行 `cli_invocation`（这是记录功能本身；命令 stdout 与退出码不受影响）。pain-recall golden 契约比较的是其 fixture 内既有文件的哈希与该 fixture 不新增文件/目录，而 fixture **不含 sink**，所以该契约不覆盖「已有 sink」的情形；另在 `cli-invocation-recording.production.test.ts` 增加了该情形的独立 characterization 测试，未放宽 golden 断言。
  - 来源：`PD_INVOCATION_SOURCE` 只在真实 spawn 点设置（console / companion / installer / plugin-script），缺省为 `human`。技能侧目前没有包装器会 spawn `pd`，因此没有 `agent-skill` 采集点 —— 不为打点改造调用协议。
  - 读取：新增只读命令 `pd runtime usage report --days N`，按命令 × 来源输出计数与退出码分布，并把无法解析的行、窗口外记录、缺失字段分别计入 coverage 与 `UNKNOWN` 桶（不静默丢弃、不当成 0）。
  - 漂移：用 `buildPdProgram()` 解析真实命令树，递归扫描全部语言模板 / pd-skills 单一源 / codex / workbuddy 技能树中的 `pd ...` 引用。首次全量扫描（24 个文档、114 处引用）发现 6 个投递文件与 core 三处 `nextAction` 引导了一个从未注册的命令 `pd principle list`。修法为改文档与引导（改为从工作区账本 `.state/principle_training_state.json` 的 `_tree.principles` 读取），不新增对外命令面。
  - CI：技能投递文件变更此前只触发 installer scope，契约测试不会运行；现在同时激活 `cli` scope，模板改动即触发该守卫。

### Patch Changes

- b0c5aad: Improve pipeline lease ownership, retry safety, and runtime observability.
- cda7c2f: Correct RuleHost telemetry time-window filtering and preserve degraded enforcement evidence.
- Updated dependencies [fac2efd]
- Updated dependencies [5bd8613]
- Updated dependencies [f671c65]
- Updated dependencies [7163c3b]
- Updated dependencies [b0c5aad]
- Updated dependencies [3e31f77]
- Updated dependencies [cda7c2f]
  - @principles/core@7.7.0
  - @principles/host-runtime@4.2.0
  - @principles/codex-adapter@0.11.0
  - principles-disciple@4.1.4
  - @principles/workbuddy-adapter@0.6.5

## 2.5.2

### Patch Changes

- b0e1b0c: E2E Closure Round 3：实验隔离与归因缺陷收口（P0 安全 + P1 可运行性）。
  
  - **实验工作区隔离（P0）**：`CorrectionObserverService` / `TrajectoryService` / `PDTaskService` 在 `start()` 最前置 `assertExperimentWorkspaceIsolation`，拒绝即 return（日志带 `reason=`）。新增 `declaredExperimentWorkspace()`：除"位于实验根内"外，还必须与显式声明的 canonical 工作区一致；新增 `workspace_missing` 与非存在目录、junction/realpath 越界的拒绝。生产模式（无 `PD_EXPERIMENT_ROOT`）行为不变。
  - **安装布局（P1）**：实验 canonical 布局复用既有 `collectLabModuleClosure` 从本轮源码物化 `console/lab`，修复 Examiner `503 examiner_lab_unavailable`；verify 阶段断言 payload 存在。
  - **CLI 健康（P1）**：`pd health` 新增 `resolveHealthHome()`：实验模式下无法解析 PD home 时改用空哨兵并在 MCP 段显式写入 `experiment_home_unresolved:*`；**生产模式保持历史 home 不变**，解析失败只补 `production_home_unresolved:*` 说明，不再让"MCP 未安装"顶替"home 解析失败"。
  - **跨轮纠正归因（P1）**：新增 `correction-anchor.ts`，纠正消息带回指时锚到最近一个"带写类工具调用"的 assistant turn；任一候选缺 `createdAt` 或无法确定时返回结构化 `unresolved`，不再默认最近一轮，也不会把缺时间戳的轮次当成执行轮。
  - **回归**：`experiment-workspace-isolation`、`correction-anchor`、`health`/`health-mcp`、`experiment-install-layout` 定向测试全绿；真实 launcher MCP 越界 exit 1；实验环境 `pd health` 输出 0 条生产路径。
- 93eaa26: 存储访问收口第一批（PRI-1207）：trajectory.db 读失败可判定，console 不再把“读不到”渲染成 0
  
  - core：`TrajectoryDbUnavailableError` 增加 `code`（file_missing / schema_missing / locked / corrupt / io_error），只读打开与查询失败统一分类，不再让调用方靠 message 猜原因；4 个只读 state.db read model 改走既有 `SqliteConnection`。
  - pd-console（随 create-principles-disciple 发布）：4 处 trajectory.db 直连改为既有 `openTrajectoryDbReadonly`；缺库/读失败产 degraded 信号，证据数与 gate 拦截数保持“未知”，不再悄悄显示 0。
  - **对外可观察契约变化（pd-console API）**：规则候选绑定的 `pain.source` 在 trajectory 库缺失或损坏时由 `"unknown"` 变为 `"unreadable"`。`"unknown"` 现在只表示“库可读、但该 pain 没有记录”；消费方若用 `source === 'unknown'` 判断“未记录”，必须区分这两种情况。这是本批次有意为之的语义修正（读不到 ≠ 未记录）。
  - host-runtime / pd-cli：剩余 `.pd/state.db`、`.state/trajectory.db` 路径字面量改走 `resolveStateDbPath` / `resolveTrajectoryDbPath`，解析结果逐字不变。
- Updated dependencies [b0e1b0c]
- Updated dependencies [f62d43a]
- Updated dependencies [fb2bcb1]
- Updated dependencies [93eaa26]
  - principles-disciple@4.1.2
  - @principles/host-runtime@4.1.2
  - @principles/workbuddy-adapter@0.6.4
  - @principles/codex-adapter@0.10.1
  - @principles/core@7.6.2

## 2.5.1

### Patch Changes

- 61c6091: `pd console open --json` reports `authenticationMode` again (always `no_auth`). Companion builds from before the token removal compare this field with their own expectation, so omitting it made them abort with `console_authentication_mode_mismatch: expected=no_auth, actual=unverified` after the Runtime had already been updated. The value is a verbatim echo of `/api/health` and is not used for any local decision.
- Updated dependencies [758dd2f]
  - @principles/core@7.6.1
  - @principles/host-runtime@4.1.1
  - @principles/install-layout@0.8.1
  - @principles/workbuddy-adapter@0.6.3
  - principles-disciple@4.1.1

## 2.5.0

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

- 531d336: PRI-1192: `pd runtime recovery failed-tasks --confirm --json` now emits a versioned (`runtime_recovery_failed_tasks.v1`), fixed-key-order pre-reset snapshot (`recoveredTaskIds` plus per-task `previousStatus` / `previousAttemptCount` / `previousLastError` / `reason`) so the batch recovery is traceable without a durable ledger. A mid-sweep failure no longer discards the tasks already reset: they stay in the output, the run reports `ok:false`, exits non-zero and gives a per-task retry `nextAction`. `detectFailedTasks()` now exposes the persisted `lastError` category to feed the snapshot.
- a6479aa: PRI-1193: `pd candidate review --decide create` now seeds the principle candidate's dreamer task after the ledger entry is written (and on idempotent re-runs), so `run-rulehost --pain-id` can no longer silently select the rule candidate's dreamer and skip approval enqueue. The JSON/ human output reports `dreamerStatus` / `dreamerTaskId` and an executable `nextAction` when seeding is not possible.
- Updated dependencies [a35c3a3]
- Updated dependencies [738f41b]
- Updated dependencies [6f1b469]
- Updated dependencies [3433a54]
- Updated dependencies [5126555]
- Updated dependencies [531d336]
- Updated dependencies [baea50e]
  - @principles/host-runtime@4.1.0
  - principles-disciple@4.1.0
  - @principles/codex-adapter@0.10.0
  - @principles/workbuddy-adapter@0.6.2
  - @principles/core@7.6.0

## 2.4.0

### Minor Changes

- 2ceca52: PRI-1171 P2 工单⑦：采集健康可观察。`pd health` 主报告内嵌三宿主对话摄取段（每宿主 hostFlag/ingestionFlag/consent 元数据/检查点水位 lastSuccessAt·checkpointOffset·lagBytes·lastDegradation/显式 live_only 会话列表——live 路径从不写 checkpoint，缺检查点是状态不是滞后异常；openclaw 为显式 not_wired 行，P3 工单⑨接线；全部降级带 reason+nextAction，cli-1/6 合规）。host-runtime 新增 `listGovernanceUncheckpointedSessions`（live_only 数据面，有界+截断标记）。workbuddy-adapter 导出 `locateWorkbuddyTranscriptBySessionIdentity`（采集写入者与健康读取者共用同一定位器）。宿主适配器在 pd-cli 内惰性加载（PRI-1061 宿主无关启动：`pd health --help` 在适配器缺失时仍可启动，缺失降级为结构化 host_adapter_unavailable）。Console 新增只读采集健康状态页（`/api/health/ingestion` 逐字透传 CLI 权威报告 + `/ingestion-status` 页面 + 工具导航项；G6 红线：状态视图，非轨迹浏览；pd-console 为私有包，其发布意图按 guard 指引落在 installer patch）。

### Patch Changes

- 40a8181: 实验实例隔离与证据可信度整改：
  
  - P0-1 实验环境隔离改为 fail-fast：启动器显式覆盖继承的 `PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `OPENCLAW_WORKSPACE_DIR` 并固定 `OPENCLAW_STATE_DIR`、`OPENCLAW_CONFIG_PATH`、`OPENCLAW_PROFILE`、`XDG_CACHE_HOME`、`PD_EXPERIMENT_ROOT`；workspace 越出实验根或落在生产目录时拒绝启动。`PD_EXPERIMENT_ROOT` 存在时 hook / command resolver 与 AutoConsumer 对越界 workspace 直接失败，不再只记 warning 后写入生产 `state.db` / `trajectory.db`。生产实例行为不变。
  - P0-2 实验模式 owner identity 落在 `<PD_EXPERIMENT_ROOT>/.pd/owner.json`；环境变量身份生效时不再读取生产 `owner.json`。
  - P1-1 / P1-2 证据链不再把 task-only 记录硬编码为 `manual`，`#/pain` 展示真实来源、原始纠正文本与逐字 Assistant 输出。
  - P1-3 diag_router 重试回喂上一次校验错误（按尝试新鲜度门控），Console 失败任务展示失败阶段、错误类型、最近错误、尝试次数、重试预算与下一步建议。
  - P1-3 终态保留：预算耗尽不再用 `max_attempts_exceeded` 覆盖真实分类错误（如 `output_invalid`），终态原因单独记录在 `diagnosticJson.terminal_failure`；每次尝试的校验错误按尝试累积到 `validator_error_history`；父任务投影失败子任务的 `taskKind` / `errorCategory` / 最近校验错误。
  - P1-3 契约纠正：`abstractedPrinciple` 保持结构可选（值来自 Stage B distiller，由 `DiagRouterRunner.postFetchTransform` 确定性注入），`DefaultDiagnosticianValidator` 仍作为非空最后一道闸；adapter 的语义化 union 报错会点名缺失字段。
- 5717fdf: Show the complete bundled release id in the `--version` short text. The generic 12-character prefix slice printed `bundled-2.8.` for bundled installs, hiding the digest and the patch version; raw hex ids are still abbreviated to 12 characters.
- Updated dependencies [9bb9127]
- Updated dependencies [3e1c29d]
- Updated dependencies [422f4e2]
- Updated dependencies [759be56]
- Updated dependencies [f504a7c]
- Updated dependencies [a3b6155]
- Updated dependencies [40a8181]
- Updated dependencies [755dd8f]
- Updated dependencies [4881436]
- Updated dependencies [c61f388]
- Updated dependencies [2ceca52]
- Updated dependencies [2a49e33]
- Updated dependencies [35fc780]
  - @principles/host-runtime@4.0.0
  - principles-disciple@4.0.0
  - @principles/core@7.5.0
  - @principles/workbuddy-adapter@0.6.1
  - @principles/codex-adapter@0.9.0

## 2.3.0

### Minor Changes

- 3c430fc: 轨迹库有界保留与在线瘦身（SPEC-PD-TR-001）：
  
  - 新增 `trajectoryRetention` 配置（默认 `enabled: true`，90 天 / 6 小时 / 每批 2000 行 / 单轮 3000 ms），按批删除严格早于 cutoff 的行，每批独立提交。
  - cutoff 每轮最多前进 7 天；marker 缺失或损坏时以库内最早记录为基线；**窗口外的 `lastCutoff`（未来时间或比当前窗口更靠近 now）一律归一化为 `null`**，不会删掉保留窗口内的数据。
  - 每批删除前把拟删集合写入 `.state/exports/trajectory-retention-<date>.jsonl`；写失败则该批不删（fail closed）。
  - 常规轮次只做只读索引存在性检查，缺索引时记录 `index_missing` 并去重告警；`CREATE INDEX` 只在显式的 `pd trajectory vacuum --yes` 执行，不再让 DDL 卡住宿主。
  - 新增 CLI：`pd trajectory maintain | retention status | vacuum`；`maintain` 仅在"该删而没删"时返回非 0。
  - `sessions` 本版不删除，只保留 50,000 行 tripwire。

### Patch Changes

- b33e51e: 修复官方安装器产出的 bundled 安装被永久判定为 `degraded`：`canonical-runtime` 不再要求 `~/.pd/releases/<id>/metadata.json`（该文件只由签名通道更新写入），改为校验 `bundled-<productVersion>-<digest[:12]>` 与 active 记录内部自洽（版本非空、digest 为 64-hex）。自洽即 `healthy`，不自洽为 `corrupt`；签名通道安装缺元数据仍为 `degraded`，判定未放宽。
- b7b1efd: 宿主工具语义声明升级到 v2，并补上写入载荷格式的单一真源（ADR-0030）。
  
  - `@principles/core`（minor）：新增对外能力——`WritePayloadFormat` 类型、`WRITE_PAYLOAD_FORMAT_VALUES`、`isWritePayloadFormat()`，`ToolSemanticMappingV1` 增加可选 `writePayloadFormat`，`ToolSemanticRegistry` 增加 `resolveWritePayloadFormat()`。只新增公开成员，既有 `lookup` / `resolve` / `hasHostTool` 与 `canonicalKind` 判定不变，属向后兼容的能力扩展。
  - `@principles/host-runtime`（minor）：声明契约版本 1 → 2，新增持久化字段 `writePayloadFormat`；工作区多宿主声明合并对该字段严格比对——相同则合并，一方缺省视为「声明为普通 content」并与 `file-header-patch` 冲突（fail loud，不静默择一）；v1 声明降级读取为缺省语义并返回 `warnings`，不再拒绝加载。`HostToolDeclaration.version` 扩为 `1 | 2`，解析/解析器结果类型新增 `warnings`；v1 读取路径保持可用。
  - `@principles/codex-adapter` / `@principles/workbuddy-adapter`（patch）：适配既有 v2 契约——`apply_patch` 继续声明 `file-header-patch`，声明写入改用 `HOST_TOOL_DECLARATION_VERSION`，并把降级 warning 透出到 stderr；无新增宿主可见能力。
  - `principles-disciple`（patch）：修复「Codex 与 OpenClaw 同工作区时声明合并失败」——OpenClaw 的 `apply_patch` 也声明 `file-header-patch`；写入风险家族按载荷编码拆分为普通 content 与 patch 两组，`LOW_RISK_WRITE_TOOL_NAMES` 集合内容不变，本包内暂无该字段的消费方，故按行为修复记 patch。
  - `@principles/pd-cli`（patch）：调试种子脚本跟随 v2 声明接口（版本常量替换），无 CLI 输出契约变化。
  - `create-principles-disciple`（patch）：安装器打包 OpenClaw 插件载荷（C4 装配边）；安装器侧无逻辑改动，仅随载荷刷新版本。
  
  级别判定理由：`@principles/core` 与 `@principles/host-runtime` 增加了对外公开的类型、方法与持久化 schema 字段（向后兼容），属于 semver 的 minor 能力扩展；其余包只是跟随该契约或修复既有合并失败，无新增宿主可见能力，按 patch 记录。
- 2103667: 修复 `pd` CLI 在"进程入口是包装器"形态下静默空转的问题（回归来自 #2555）：`argv[1] === import.meta.url` 的门闩对 loader shim（`import 'file://…/dist/index.js'`）不成立，子进程 exit 0 却什么都没执行，安装器的 WorkBuddy governance init 因此被误判为 `workbuddy_governance_init_incomplete`。命令树移到 `src/program.ts`（库，无副作用），`src/index.ts` 退回纯进程入口并无条件 `program.parse()`；"被当模块 import 不执行 CLI" 改由模块边界保证，不再依赖 argv[1] 路径比较。
- 028c0c5: 收敛 `mcp-binding.json` 的校验为单一声明。`@principles/install-layout` 新增 `mcp-binding-contract`：schema 常量、三宿主 canonical 入口、`validateMcpBinding` 形状校验、reason 码枚举与表驱动夹具。Codex 安装器的自愈判断与 `pd health` 的内部判定都改为复用该函数，不再各自维护一套更宽松的判据；launcher 仍是无依赖 `.cjs`，由 `pd-mcp-server` 的平价测试实跑真实 launcher 逐条比对各宿主的 reason 字符串（新增码无样例即红）。`pd health` 对外输出码保持不变（`binding_paths_not_absolute`、`server_entry_not_canonical` 等），映射留在 pd-cli 侧并有表征测试。`pd-mcp-server` 的 manifest 变化仅是测试期 `file:` devDependency（不进入运行时依赖图，发布产物不变）。路径比较按 launcher 的规则统一：win32 大小写不敏感、其他平台严格相等，`platform` 由调用方注入（不读 `process.platform`），因此该分支可在 Linux CI 上被覆盖。枚举守卫改为扫描真实产生路径（含 `fail(declared.reason, …)` 的动态 reason），声明表既不能漏码，也不能保留 launcher 不再产生的码。
- 4d1b89f: 修复 `pd health` 省略 `--host` 时 MCP 段恒读 OpenClaw binding、对 Codex/WorkBuddy 工作区输出误导诊断的问题（PRI-1186）：改为按各宿主安装器写入的 `mcp-binding.json` 的 `workspaceDir` 选出真正服务该工作区的宿主；唯一匹配即选该宿主，无匹配或多匹配时保留 openclaw 默认并明确披露原因（rc-9，不静默猜测）。选择依据新增于 JSON 顶层 `mcpHostSelection` 字段与文本 `mcp.hostSelection:` 行；显式 `--host` 行为不变。
- 8a5c1e8: WorkBuddy 对话采集端到端接通（PRI-1171 P2 工单④–⑥，本 PR 同时包含编码/解码、Owner 原话投影与运行时接线）。新增 `ingestion/` 模块：`encodeWorkbuddyCwd`（按盘上取证样本锁定的目录编码契约）、确定性转录定位/校验（hint 优先 + `<projects>/<encodeCwd(cwd)>/<sessionId>.jsonl` 推导，含穿越/包含/主会话形状/会话身份一致性校验）、六记录类型宽容解码（message/function_call/function_call_result/reasoning/file-history-snapshot/ai-title，另容忍 session-meta/fork/未知类型——跳过全部计数告警，不静默）、callId 工具配对（配对缺失侧 partial）、reasoning parentId 链归属（失败=partial+unattributed，不猜）、压缩标记只告警不传墓碑、checkpoint 种子合成序数、50MB 单会话告警。host-runtime：`GovernanceObservationKind` 联合增 `reasoning`；工具调用与结果共用 `call:<callId>` logical key，跨窗口完成时可合并工具事实（不再产生两条永不修复的 partial）；写入事务改用 `BEGIN IMMEDIATE`，并容忍并发 hook 争抢 journal_mode 切换。变体基线固化 fixtures + 契约/集成/E2E 测试。
  
  真实载荷保护（PR #2534 评审批次 A P0 修复）：WorkBuddy 的 `message/user` 记录在真实盘上是约 15KB 宿主 `<system-reminder>` 上下文 + 尾部 `<user_query>` 中的 Owner 原话。解码器改为 **fail-closed**：只从 `<user_query>` 结构化边界投影 Owner 原话，并过滤落在 `<system-reminder>` 区间内的伪造标签；无法确认边界时落 `partial` + `wb_user_context_unconfirmed` 告警且不写 `visibleText`——绝不把 AGENTS/身份文件/工具说明当 Owner 证据入库，也不存在"换个标签就整段放行"的 fail-open 通道。新增标签变体、上下文内伪造 `<user_query>`、纯上下文、未闭合等回归；裸明文被显式测试钉为 partial（契约变更，见测试内注释）。
  
  工单⑤⑥接线：新增 `workbuddy_conversation_ingestion`（quiet，默认关）与 lifecycle census 条目；`pd workbuddy setup` 是该开关 + v3 同意记录的**受支持入口**（约定，非强制边界：consent API 公开导出、ledger/config 均为普通文件）。`--accept` 在执行前展示披露（`--json` 时写 stderr 以保持 cli-1 严格 JSON）；先开 flag、成功后写 granted，失败时用**写入前捕获的原始字节**经 tmp+rename **原子回滚**（undo 路径同样原子）。运行时**真实读取** v3 consent ledger（Codex 路径仍硬编码 granted），撤销即时生效。WorkBuddy 插件注册 `Stop`（30s）→ decoder 映射 `turn_complete`（Stop 无 cwd，不伪造）→ `ingestWorkbuddyConversation` 把 snake_case `transcript_path` / `agent_transcript_path` 桥接到 `HookHints`；Stop 解码接受二者至少其一（官方 hooks reference 只列 `transcript_path`，仓库 capability matrix 写 `agent_transcript_path`，两者冲突且**尚无真实 Stop payload 取证（NOT_RUN）**，因此在拿到真实载荷前接受并集）。worker 增加按 durable checkpoint 精确 sessionId 定位的有界 catch-up，并打印 catch-up 行；reconcile 的 promotion recovery 参数按宿主绑定为 `codexConversationIngestionEnabled`，WorkBuddy worker 固定传 `false`——WorkBuddy 的同意绝不释放 Codex 证据。三层门（host.workbuddy + ingestion flag + consent=granted）任一关闭均零转录读取。
  
  真实回滚面：本 PR 不是"单 PR revert 即恢复原状"。仓库代码回退后，已安装插件清单里的 `Stop` 注册仍会存在，直到用户更新/卸载插件；workspace 中已写入的 `workbuddy_conversation_ingestion` flag 与 consent ledger 也是持久事实（回退后无读取方，属安全残留）。运行期关闭应按顺序使用 `pd workbuddy setup --decline`（撤销同意 + 关 flag）；恢复默认态需同时更新已安装插件。
- Updated dependencies [6000713]
- Updated dependencies [e872dbf]
- Updated dependencies [9c425d8]
- Updated dependencies [cb987f8]
- Updated dependencies [b7b1efd]
- Updated dependencies [31590c3]
- Updated dependencies [d46ab03]
- Updated dependencies [028c0c5]
- Updated dependencies [8a5c1e8]
- Updated dependencies [27ba1b9]
- Updated dependencies [054aca8]
- Updated dependencies [b0e601f]
- Updated dependencies [b18b10f]
- Updated dependencies [3c430fc]
  - @principles/host-runtime@3.5.0
  - @principles/core@7.4.0
  - @principles/codex-adapter@0.8.12
  - @principles/workbuddy-adapter@0.6.0
  - principles-disciple@3.3.0
  - @principles/install-layout@0.8.0

## 2.2.0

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
- Updated dependencies [0afc6b3]
- Updated dependencies [9ae1936]
- Updated dependencies [f1cf77b]
- Updated dependencies [f1cf77b]
- Updated dependencies [09a1205]
  - @principles/core@7.3.0
  - @principles/host-runtime@3.3.0
  - @principles/codex-adapter@0.8.9
  - principles-disciple@3.2.0

## 2.1.0

### Minor Changes

- 3f6ab0d: `pd runtime compatibility-scan` 支持新增的 `incomplete` 状态（5B-C）。
  
  - 文本输出在 `incomplete` 时不再打印"没有任何规则引用退役符号"这类等同
    clean 的结论，改为明写扫描不完整、相关规则兼容性未验证，并按 reason 列出
    `reason=count (sample: …)`。
  - 退出码保持 0：`incomplete` 是警告不是闸门（`ok` 仍为 true）；只有
    `legacy_dependency` / `scan_failed` 退 1。
  - `--json` 原样透传 `status=incomplete` 与 `skipped`。
  
  Minor：命令的机器可读输出契约里 `status` 是枚举，新增成员会让按枚举穷举解析
  的消费者失败（例如只接受 `clean | no_state_db` 的预检实现）；文本措辞变化本身
  只需 patch。

### Patch Changes

- 1042164: PRI-1165: make PD's `openclawHome` follow OpenClaw's explicit state dir, and move the experiment instance's runtime cache into its root.
  
  - `resolvePdHome()` now treats `OPENCLAW_STATE_DIR` as authoritative over `OPENCLAW_HOME` in production (matching OpenClaw) and requires it to stay inside the experiment root in experiment mode. A relative `OPENCLAW_STATE_DIR` is refused fail-closed (`openclaw_state_dir_not_absolute`); in experiment mode a value outside the root is refused (`openclaw_state_dir_outside_experiment`).
  - `pd config doctor` follows an explicit `OPENCLAW_STATE_DIR` for the OpenClaw home (instead of always `<home>/.openclaw`) and honours an explicit `OPENCLAW_CONFIG_PATH`.
  - `dev:console:experiment` now sets `XDG_CACHE_HOME=<root>/.cache` — OpenClaw's private SQLite snapshot staging root and rolling logs resolve through it instead of `%LOCALAPPDATA%\openclaw` — and `OPENCLAW_PROFILE=experiment` so the rolling log filename is namespaced. `%LOCALAPPDATA%\OpenClaw\locks` stays shared but is safe: lock files are keyed by the canonical state-db path.
- Updated dependencies [3f6ab0d]
- Updated dependencies [1042164]
  - @principles/core@7.2.0
  - @principles/install-layout@0.7.0
  - @principles/codex-adapter@0.8.8
  - @principles/host-runtime@3.2.2
  - @principles/workbuddy-adapter@0.5.10

## 2.0.2

### Patch Changes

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
- Updated dependencies [e2f667d]
- Updated dependencies [e93d3ea]
- Updated dependencies [ca055cf]
  - @principles/core@7.1.0

## 2.0.1

### Patch Changes

- Updated dependencies [93288c7]
  - @principles/install-layout@0.6.0
  - @principles/codex-adapter@0.8.7
  - @principles/host-runtime@3.2.1
  - @principles/workbuddy-adapter@0.5.9

## 2.0.0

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

### Patch Changes

- Updated dependencies [ddbd1cf]
  - @principles/core@7.0.0
  - @principles/host-runtime@3.2.0
  - @principles/codex-adapter@0.8.6
  - @principles/workbuddy-adapter@0.5.8

## 1.168.1

### Patch Changes

- Updated dependencies [8da2cdc]
- Updated dependencies [30ccf33]
- Updated dependencies [30ccf33]
  - @principles/core@6.0.0
  - @principles/host-runtime@3.1.0
  - principles-disciple@3.1.0
  - @principles/codex-adapter@0.8.5
  - @principles/workbuddy-adapter@0.5.7

## 1.168.0

### Minor Changes

- bbdcb50: Separate the four independent WorkBuddy host facts in `pd health --host workbuddy` — plugin registration (registry), plugin enablement (settings enabledPlugins), governance flag state (ENABLED / EXPLICITLY_DISABLED / DEFAULT_OFF / UNKNOWN, an explicit Owner opt-out is never folded into a generic OFF), and an explicit runtime boundary (RUNTIME_PROBE_NOT_PERFORMED + MODEL_TOOL_CALL_NOT_VERIFIED; pd health stays read-only, never starts the host or the MCP server). The registration/enablement judgment and the host config paths move to @principles/install-layout as the single authority (getWorkbuddyHostConfigPaths / interpretWorkbuddyPluginState) — installer, `status` and `pd health` now resolve the same paths and apply the same rules; the installer delegates instead of owning a second judgment. A complete MCP payload implies nothing about registration or enablement. Verified: a WorkBuddy-only machine reports INSTALLED at the top level (negative control included).

### Patch Changes

- Updated dependencies [20719c6]
- Updated dependencies [bbdcb50]
  - @principles/core@5.2.0
  - @principles/install-layout@0.5.0
  - @principles/codex-adapter@0.8.4
  - @principles/host-runtime@3.0.4
  - @principles/workbuddy-adapter@0.5.6

## 1.167.3

### Patch Changes

- ee9e62b: Consent-store single-format convergence + global control-state write mutex (PRI-1138, PRI-1104/5, PRI-1151).
  
  Single writable format (PRI-1138): `writeProductTelemetryControlState` refuses any non-current schemaVersion, so no code path can persist or regenerate a legacy v1 file; parsing converges into one `parseConsentState` entry with a single current-format whitelist; legacy v1 files remain readable through the strictly one-way, read-only migrator (`migrateLegacyConsentFile`), preserving consent/consentVersion/telemetrySecret verbatim.
  
  Global write mutex (PRI-1151): every control-state writer now serializes on ONE cross-process lock (`product-telemetry.json.state-lock`) via the new `withControlStateLock` transaction entry — the legacy v1→v2 migration write-back, `pd telemetry enable/disable/reset` (now async locked transactions awaited through the CLI), and workspace export bookkeeping merges. `readProductTelemetryControlState` is now a pure read (v1 parsed in memory, never written); persistence happens exclusively inside locked transactions, so no writer can build its write from a stale read — once disable succeeds, no concurrent migration/enable/reset/merge can restore the previous granted consent or secret. The lock uses an ownership-checked protocol (owner token in the lock body, atomic rename-claim for stale takeover and for release): a crashed holder is recovered after the stale threshold, a live holder's lock is never deleted by another process, a late release cannot delete a successor's lock, acquisition waits are bounded and fail loud (never degrading into lock-free writes). The per-workspace export lock adopts the same takeover/release protocol. Verified by real multi-process tests (deterministic stdio barriers): migration vs disable/reset/enable/workspace-merge races, 6-way cross-process mutual exclusion with zero lost updates, bounded-timeout loud failure, and stale-lock recovery. No wire values, snapshot payloads, or export behavior changed.
- Updated dependencies [ee9e62b]
  - @principles/host-runtime@3.0.2

## 1.167.2

### Patch Changes

- 6278ec3: core: `abstraction_layer_v1` is retired to a `gone` tombstone (PRI-1137). The flag ID stays in the contract, but a stale `enabled: true` in user config can no longer re-enable the legacy prompt route — it yields the existing "cannot be re-enabled" warning instead. No config migration is shipped and user `.pd/config.yaml` is never rewritten.
  
  host-runtime: **major** — the published barrel (`export *`) removes public API: `shouldUseSharedHostRuntime`-era helpers are gone from the plugin surface and the rotation signal changed shape (`productionRotates: boolean` → `productionRotation: 'rotates' | 'does_not_rotate' | 'unknown'`, `productionRouteRotates()` → `productionRouteRotationState()` / `hostRotationCapability()`), because a boolean could not express "no single host is bound" without lying that every host is FIFO. OpenClaw gains a single shared prompt route with an optional `roundKeyProvider` (PRI-1137); only OpenClaw injects a real session-turn ordinal and Codex/WorkBuddy remain FIFO without round authority. A round key is issued ONLY for a persisted user turn of this invocation (heartbeat/empty-message/resolution-failure/write-failure all degrade to `legacy_fifo_prefix_v1` observably); run retries replay their own persisted ordinal. The shared packer decides by exact additive arithmetic over per-block measurements (one render per pack instead of O(N²)) — output byte-identical. `checkPromptArtifactDeliverability` accepts an `authority` override (approve-time prechecks bill the `owner` annotation they stamp) and refuses `unconfirmed` when the authority join read breaks.
  
  pd-cli: `prompt-capacity-measurement.mjs` measures the same single production route; the per-budget oversized statistic now covers the whole corpus (FIFO's early stop hid later oversized candidates).
  
  principles-disciple: **major** — the plugin's public module surface removes the deleted route-gate exports (`shouldUseSharedHostRuntime`, `runtimeGateCache`, `runtimeGateFor`). The three prompt hooks no longer branch between plugin-local and shared rendering; every standard host goes through the shared runtime. Signal collection, adaptive activation, controlled admission, manual owner pain, prompt enrichment, receipts and delivery evidence are retained. Frozen wire literals (`legacy_fifo_prefix_v1`, `fair_rotation_v1`, `runtime_v2_prompt_activations_injected`, …) are unchanged. The after_tool_call adapter now forwards `toolArgs` (the SDK's after-event field) to the shared evidence kernel and surfaces its degradation (`trajectory_db_not_found` etc.) in logs and hook-execution records instead of recording a blind success.
  
  create-principles-disciple: bundles the plugin, so it follows the same version pass.
- Updated dependencies [6278ec3]
  - @principles/core@5.1.0
  - @principles/host-runtime@3.0.0
  - principles-disciple@3.0.0
  - @principles/codex-adapter@0.8.3
  - @principles/workbuddy-adapter@0.5.5

## 1.167.1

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
  - @principles/codex-adapter@0.8.2
  - @principles/workbuddy-adapter@0.5.3
  - principles-disciple@2.7.1

## 1.167.0

### Minor Changes

- 0f6a867: PRI-1114: 新增只读运行时行为证据关联读模型 `linkAdaptiveBehaviorEvidence`，以及 `pd activation link` 命令。
  按 run 级归属连接注入机会、工具调用、纠正与任务输出，只复用既有 journal / EventLog / trajectory 读取路径，
  不建表、不写库、不调用模型；缺证一律降级为 `unknown`，不推断送达先后或任务成功。

### Patch Changes

- Updated dependencies [0f6a867]
  - @principles/host-runtime@2.2.0

## 1.166.0

### Minor Changes

- 6696ca6: PRI-1109: add a read-only adaptive-delivery journal reconciler and the thin `pd activation journal` command. The command pairs recorded open/terminal states conservatively, reports coverage and truncation explicitly, and never writes logs or runs a model. `@principles/core` only gains a public export of the existing `canonicalStringify` (no behavior change).

### Patch Changes

- Updated dependencies [6696ca6]
  - @principles/core@4.1.0
  - @principles/host-runtime@2.1.0

## 1.165.0

### Minor Changes

- a710e8a: PD MCP now writes durable, sanitized JSONL evidence by default to `~/.pd/logs/mcp`
  (one file per process, 2 MiB/file, 64 MiB/directory, 14 days). Set `PD_MCP_LOG=0`
  to disable it with zero writes.
  
  Events: `launcher_start`, `startup`, `initialize`, `tools_list`, `tool_call`,
  `shutdown` and `startup_failure` (a pre-handshake exit now leaves PD-side
  evidence). Logging failures are swallowed: tool results, stdout protocol purity,
  the 32 KiB budget and the 10 s deadline are unchanged.
  
  New export command: `pd mcp logs export [--days 7] [--out <zip|dir>]` bundles the
  recent logs plus a README/manifest into one zip ≤20 MiB for offline analysis.

### Patch Changes

- efae469: PRI-1130: `pd health` now verifies that every file entry declared by the installed plugin payload actually exists — across OpenClaw/Codex/WorkBuddy manifests, `.mcp.json` and `hooks/hooks.json` (including the legal `hooks` field form that points to a custom hooks JSON file) — and reports `declared_entry_missing` with the concrete missing paths instead of trusting the declaration. Any non-neutral MCP status (`CONFIG_MISSING`, `CONFIG_DRIFT`, `VERSION_MISMATCH`, `RESTART_REQUIRED`, `HOST_RUNTIME_NOT_VERIFIED`) now exits non-zero, so exit-code-only automation can no longer treat a broken host install as healthy; `HOST_NOT_FOUND` and `NOT_INSTALLED` stay exit-code neutral.
  
  The WorkBuddy installer no longer enables the plugin on install: `enabledPlugins[key]` follows the manifest's declared `defaultEnabled` (PD declares `false`), an existing explicit Owner `true`/`false` always survives upgrade/reinstall/Repair, and the installer never overwrites the Owner's choice.
  
  The install summary now presents the THREE independent post-install facts separately, sourced from the host itself: registration (`installed_plugins.json`), host enablement (`settings.json` → `enabledPlugins`) and governance (`host.workbuddy`). `HostInstallResult.pluginState` carries those raw facts; the summary prints e.g. `WorkBuddy plugin … INSTALLED / DISABLED` alongside `WorkBuddy governance … ON` and states that hooks stay inactive and `PD记录痛苦：` is not delivered until the Owner enables the plugin. An unreadable registry is reported as `REGISTRY UNREADABLE / NOT VERIFIED` (never `INSTALLED`), and a failed install prints no success lines at all.
- 1c1b91f: WorkBuddy: automatic Pain detection/correction is unsupported (the ingress evidence gate has no persisted observation writer, so automatic candidates never become Pain rows). The installer no longer enables `workbuddy_live_keyword_pain`, and install/status/docs copy now points to the explicit `PD记录痛苦：` prefix only.
- Updated dependencies [a710e8a]
- Updated dependencies [2a7aec5]
- Updated dependencies [efae469]
- Updated dependencies [c1e7e1f]
- Updated dependencies [1c1b91f]
  - principles-disciple@2.6.1
  - @principles/workbuddy-adapter@0.5.2
  - @principles/host-runtime@2.0.1
  - @principles/core@4.0.1

## 1.164.0

### Minor Changes

- 46cbdab: Remove the Global Friction Index (GFI) mechanism end to end (SPEC `GFI_COMPLETE_REMOVAL_SPEC`).
  
  - BREAKING: friction scoring, mental mode / fatigue state, `GFI_SLICE_RESET` and the `tool_calls.gfi_before` / `gfi_after` columns are gone. `trajectory.db` is migrated when PD opens it: the two legacy columns are dropped and pending empathy confirmations are closed as `abandoned` / `gfi_removal`. A database whose legacy columns cannot be dropped now fails loudly (`trajectory_migration_failed:<reason>`) instead of being silently treated as canonical.
  - BREAKING: Rule Host input no longer carries `session.currentGfi`; `evolution.epTier` and `derived.bashRisk` enrichment are unchanged.
  - Owner-visible GFI surfaces are removed: `/pd-status reset`, `pd runtime health gfi`, the Console GFI health check and GFI status rows. Existing workspaces keep working after the automatic schema migration.

### Patch Changes

- Updated dependencies [46cbdab]
  - @principles/core@4.0.0
  - @principles/host-runtime@2.0.0
  - principles-disciple@2.6.0
  - @principles/codex-adapter@0.8.1
  - @principles/workbuddy-adapter@0.5.1

## 1.163.2

### Patch Changes

- Updated dependencies [dc1addd]
  - @principles/core@3.0.0
  - @principles/host-runtime@1.0.0
  - @principles/codex-adapter@0.8.0
  - @principles/workbuddy-adapter@0.5.0
  - principles-disciple@2.5.0

## 1.163.1

### Patch Changes

- f02aa73: PRI-1066 recalibrates the model-aware prompt injection budget (`model_aware_v1` → `model_aware_v2`): the baseline doubles from 2000 to 4000 chars at the 128K reference window (hard ceiling 16000 → 32000, fallback 2000 → 4000, total ceiling derived per model), so an Owner-approved principle set stops filling the injection slot after a handful of principles. It also adds the `pi_catalog_model_id` tier (a provider-less model id that the installed catalog answers unanimously derives a real window instead of silently using the fixed fallback), records policy-version-skewed events as `foreignPolicyEventsSkipped` instead of dropping them silently, and removes the standing Focus-page "budget full" nag: `truncated` is the normal rotation state, so the notice now appears only when a host cannot fit even one principle and carries an actionable next step.
- Updated dependencies [f02aa73]
  - @principles/core@2.1.1
  - @principles/host-runtime@0.15.1
  - @principles/workbuddy-adapter@0.4.1

## 1.163.0

### Minor Changes

- fb70a87: Gate 4 (PRI-1071): `pd health --host <codex|openclaw|workbuddy>` now reports read-only MCP lifecycle diagnostics for the shared `pd-recall` server — installed payload/entry presence, installed version vs Runtime Pin (Codex) or binding pin (OpenClaw/WorkBuddy), PD-owned `mcp-binding.json` schema/host/workspace/canonical-entry/symlink checks, host MCP config registration, and restart-required state. Unknown layers report `unverified` with a reason + next action; the command never spawns the server or executes a business Tool.

### Patch Changes

- d825694: Gate 4 (PRI-1071) third remediation round — context isolation, real rollback acceptance, and registration-conflict safety:
  
  - OpenClaw: the host-wide `mcp-binding.json` is written only from an explicitly declared PD workspace (`PD_WORKSPACE_DIR` / `OPENCLAW_WORKSPACE` / `principles-disciple.json`). Without one, the stale binding is removed and `pd-recall` fails closed (`binding_missing`) instead of binding the `main` agent's workspace for every agent. Per-agent hooks keep their existing workspace resolution.
  - WorkBuddy installer: unchanged transaction semantics, now proven by a real fault injection — a read-only `installed_plugins.json` fails the registration commit after the cache swap, and the previous cache/binding/settings/registry are restored byte-for-byte, after which the real launcher still completes initialize / tools/list / tools/call.
  - All three hosts: a same-name MCP registration owned by another server stops the install/setup BEFORE any config, binding, or cache write; a PD-owned same-name entry is reused idempotently; different names coexist; malformed or unattributable configs fail closed. `pd health` reports `CONFIG_DRIFT` with `mcp_same_name_conflict` / `mcp_registration_unverifiable`.
  - `pd-mcp-server` startup logs a workspace fingerprint (SHA-256 prefix, never the path) so operators and acceptance runs can prove which workspace a process bound.
- Updated dependencies [d825694]
- Updated dependencies [fb70a87]
- Updated dependencies [b37c67f]
- Updated dependencies [b37c67f]
  - principles-disciple@2.4.0
  - @principles/install-layout@0.4.1
  - @principles/workbuddy-adapter@0.4.0

## 1.162.9

### Patch Changes

- 4257de8: Phase B — Shared Correction Detection (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 / v0.3.1).
  
  Behavior contract changes (intentional, per the v0.3 spec):
  
  - Stage 1 (P-1): matched keywords inside paired quotes no longer constitute STRONG; third-person reported and negated contexts — and the downgraded colloquial terms `我说的是` / `都说了` — are Stage-2 candidates only. `他说这是错的` can no longer reach STRONG through the Codex bare-substring path.
  - P-2 (D5 reversal): LLM-learned keywords never earn `high` precision from TP/FP history; they only enter Stage 2. Owner-promoted and seed terms keep the weight-based rule.
  - P-3: a shared confidence gate (`evaluateStage2ConfidenceGate`) distinguishes CORRECTION / NONE / pending; low confidence and LLM errors are never a terminal NONE. Constants: 0.7 / 0.7, MAX_ATTEMPTS=5, TTL=72h.
  - Pending candidates: ambiguous Codex/WorkBuddy Stage-1 candidates are now persisted as `pending_llm_review` rows in the existing `governance_signal_admissions` table (zero DDL) instead of being silently dropped. New terminal decisions `resolved_none` / `abandoned`; `admitOne` returns the pending/terminal semantic instead of an empty `already_admitted` id. CAS claim/complete/settle, idempotent transitions, crash recovery, aggregate 60s / ≤2 candidates per worker cycle.
  - PainIngress: `ensureGovernanceDiagnosticianTask` derives provenance from `evaluatePainIngress` instead of hardcoding `host_context_bound`; `PainIngressCorrelationV1` gains a `workbuddy` variant; the diagnostician context assembler no longer drops `hostKind='workbuddy'`.
  
  Stage-2 classification is now constructed by one shared host-runtime factory (`createSignalClassifierForWorkspace` / `createSignalLlmClassifier`), used by both workers and the OpenClaw plugin; no second model runtime was added. `EARNED_PRECISION_MIN_TP` remains exported as a deprecated compatibility constant (no admission code consults it — D5 removed earned precision without breaking the public root export).
- Updated dependencies [4257de8]
  - @principles/core@2.1.0
  - @principles/host-runtime@0.15.0
  - @principles/codex-adapter@0.7.0
  - @principles/workbuddy-adapter@0.3.0
  - principles-disciple@2.3.0

## 1.162.8

### Patch Changes

- 5fa6fc9: **BREAKING CHANGE** — Pain Phase 0 safe cleanup (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 §6/§9, Phase 0). `@principles/core/runtime-v2` is a published subpath of the public npm package `@principles/core` (declared in `packages/principles-core/package.json` `exports`), and the following 13 symbols that were exported from it at baseline `9a2bd5efb` are **removed**. Any external consumer importing them must migrate; import sites inside this monorepo are zero (grep-verified) and none are re-added as deprecated stubs.
  
  Removed public exports:
  
  - Types: `AdmissionDecisionEvent`, `DiagnosisTaskCreatedEvent`, `EvidenceOnlyRecordedEvent`, `SkippedRefusedEvent`, `AdmissionEvent`
  - Functions: `createAdmissionDecisionEvent`, `createDiagnosisTaskCreatedEvent`, `createEvidenceOnlyRecordedEvent`, `createSkippedRefusedEvent`, `serializeAdmissionEvent`, `validateEventPrivacy`
  - Builders: `buildLlmDetectionObservation`, `buildEmpathyObservation`
  
  (All 13 were verified present in the `runtime-v2` barrel at the pre-change baseline; they had zero production consumers across the monorepo and no deprecated aliases are provided.)
  
  Behavioral retirement (same release): error is not Pain — the legacy Semantic Confusion detection execution path (llm.ts DetectionService funnel + detection-service.ts + detection-funnel.ts) and the LLM Paralysis trigger (stuckLoops branch) no longer create Pain events; the shared event-log/trajectory write points are now fed exclusively by the GFI branch, which is untouched (bounded retirement is Phase C; GFI differential behavior pinned by new tests). Fatal Intercept (before_compaction) no longer fabricates a tool_failure Pain with score 100 bypassing Evidence Triage/TriggerController; the safety interception and informational operational notes remain. Correction Sample Reject no longer produces host Pain from either writer (plugin TrajectoryDatabase + core trajectory-store mirror + the /pd-samples direct emit) — approve/reject, reason and sample_reviews audit rows are unchanged. The retired `thresholds.stuck_loops_trigger` and `scores.paralysis` pain_settings keys are removed from defaults (old files containing them still load — unknown keys are ignored). Historical pain_events rows (`llm_*`, `llm_paralysis`, `intercept_extraction`, `correction_rejected`) remain readable; no schema change, no new flags, no new abstractions. Net code deletion across 4 deleted modules; integrations unaffected beyond the removed imports.
- Updated dependencies [5fa6fc9]
  - @principles/core@2.0.0
  - principles-disciple@2.2.13
  - @principles/codex-adapter@0.6.3
  - @principles/host-runtime@0.14.5
  - @principles/workbuddy-adapter@0.2.17

## 1.162.7

### Patch Changes

- a625198: PRI-1069/1070 G1 reliability (installer + pd-console, shipped inside create-principles-disciple): installer console verification now binds each probe attempt to the launched child via a one-shot nonce (old-console/foreign/proxy healthy responses are rejected fail-closed) and records attempt-level diagnostics; the probe child is terminated with a real bounded exit join, and an unconfirmed child defers destructive restore (restore_deferred). Rollback no longer deletes the live tree before restoring the backup — same-volume rename-aside with per-tree outcomes, partial-backup compensation, and machine-readable restore_incomplete markers that the Console recovery surface reports as needsRecovery instead of skipping terminal failures.

## 1.162.6

### Patch Changes

- bf7191f: Extract the pain-recall service into @principles/core as the Pain Recall Read Model and add the od-a-v1 Capability Facade (PRI-1068, SPEC-PD-AGENT-CAPABILITY-API-001 v0.5, MCP Gate 3). The `recallPains()` service moves from `pd-cli/src/services/pain-recall.ts` to the dedicated `@principles/core/runtime-v2/pain-recall` subpath byte-identically (CLI golden equivalence proven against pre-migration outputs; the strict read-only WAL snapshot matrix migrates with it). The new `@principles/core/runtime-v2/pain-recall-capability` subpath exposes `recallPrinciplePainsCapability` — a protocol-independent `pd.capability.v1` envelope under the frozen od-a-v1 disclosure profile (construction-is-whitelist projection, per-call leaf-path self-check, fail-closed input validation, limit ∈ [1,10]) — as the sole future entry point for the Gate 4 MCP Adapter. The plugin and installer ship core bytes, so they release in the same cohort (PRI-1065 precedent). Gate 4 (MCP server, 32 KiB budget, 10 s deadline) is explicitly not included.
- Updated dependencies [bf7191f]
  - @principles/core@1.298.0
  - principles-disciple@2.2.11

## 1.162.5

### Patch Changes

- 0dc1272: Governance is ON by default at install time (an explicit enabled:false opt-out
  is preserved and stated), the install summary prints a first-class governance
  state line via the new optional HostInstallResult.governance field, pd-cli
  workspace discovery learns the WorkBuddy governance workspace, and the
  global-pd warning names the always-available node invocation. (PRI-1064)
- Updated dependencies [0dc1272]
  - @principles/core@1.297.11

## 1.162.4

### Patch Changes

- c2cf371: Make pd-cli startup host-agnostic: the Codex adapter is now imported lazily
  inside the pain-explicit and health-codex handlers (with an observable
  codex_adapter_unavailable degradation instead of a raw ERR_MODULE_NOT_FOUND),
  and classifyCodexVersion is injected into the install health module. A
  workbuddy-host install without @principles/codex-adapter can now run every
  command, including `pd --help`. (PRI-1061)

## 1.162.3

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
- Updated dependencies [7d30045]
  - @principles/core@1.297.6
  - principles-disciple@2.2.8

## 1.162.2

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
  - @principles/workbuddy-adapter@0.2.15
  - @principles/codex-adapter@0.6.1
  - principles-disciple@2.2.7

## 1.162.1

### Patch Changes

- 853f174: Fix: `pd pain recall` no longer creates or rewrites `-wal`/`-shm` sidecar files next to WAL-mode databases (the production resting state for both state.db and trajectory.db). Every WAL-mode database is now read through a fingerprint-verified staged snapshot in a private temp directory: the (main, `-wal`) pair is hashed before the copy, the staged copies must match, and the source pair is re-hashed after — any writer race rejects the source as unreadable instead of returning stale data. A non-empty `-wal` (live writer or crash residue) is recovered through the staged pair, so un-checkpointed commits stay visible. Rollback-journal databases keep the direct read-only open. CLI arguments, JSON schema, and exit codes are unchanged. (SPEC-PD-PAIN-RECALL-CLI-001 §6.1/§9.2; SPEC-PD-AGENT-CAPABILITY-API-001 v0.3 §10.3.1)
- Updated dependencies [5ad3954]
  - principles-disciple@2.2.6

## 1.162.0

### Minor Changes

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
- 4b925f3: PRI-1051：`pd version --delivery` 一次给出四个交付面（正式运行时 / OpenClaw 扩展 / Codex 插件 / Companion）的并列结论，让「发版完成」变成可机器判定的口径，而不是内部三链全绿。起因是 2026-10-27 的真实事故：正式运行时与 OpenClaw 扩展已是 core 1.297.2，Codex 插件运行时仍是 1.296.2，Owner 只能逐个核版本才发现。
  
  每面只读各自既有权威（`active.json` + 实时 `~/.pd/runtime` 清单、扩展 shell 的 `package.json`、marketplace pin + plugin data 运行时、Companion 独立发版轨道），不缓存、不落新状态、不访问网络（「是否有更新版本发布」仍归更新频道）。结论值：`ok` / `stale`（附刷新命令）/ `ready_needs_host_restart`（字节已新、宿主未重启；宿主启动时刻读不到时为 `unknown`）/ `not_applicable`（本机没装该宿主）/ `unknown`（带结构化 reason + nextAction）。`--json` 仍只输出一个 JSON 对象，`--delivery` 作为附加字段；任一必需面不是 `ok` 时退出码非 0。不带 `--delivery` 时默认输出与退出语义不变。回滚方式：撤回本改动（纯增量、无持久化）。

### Patch Changes

- Updated dependencies [07242b7]
- Updated dependencies [53a285f]
- Updated dependencies [eaaa2e9]
  - @principles/core@1.297.4
  - @principles/host-runtime@0.14.1
  - principles-disciple@2.2.5
  - @principles/workbuddy-adapter@0.2.14

## 1.161.0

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
  - @principles/codex-adapter@0.6.0
  - @principles/workbuddy-adapter@0.2.13

## 1.160.2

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
  - @principles/codex-adapter@0.5.14
  - @principles/host-runtime@0.13.5
  - @principles/workbuddy-adapter@0.2.12

## 1.160.1

### Patch Changes

- 004acb4: Unify the RuleCode textual-basis anchoring check (continuous verbatim span) across the scribe success boundary and the artificer intent preflight, feed scribe validator rejections back into the next model attempt with cross-epoch freshness, and add one bounded authenticated source-correction recovery per rule candidate that CAS-reopens the original needs_human_review artificer on the new scribe epoch. Leases now count attempts per revision epoch while run ordinals stay globally sequential, so reopened epochs actually receive their original maxAttempts. The bundled Console (ships inside create-principles-disciple) gains an authenticated source-correct-once entry whose receipt binds the Owner actor, binding revision, artifact digest and stop reason. Owner review R6: bash-command risk classification is unified across the host gate, the OpenClaw enrichment and golden-trace replay (git mutations and arbitrary code execution count as mutating); approval-gate rules must keep read-only investigation allowed under not_approved, verified by a system-generated counterfactual; the scribe success boundary rejects undeclared approval dependencies.
- Updated dependencies [004acb4]
- Updated dependencies [c7d3f29]
  - @principles/core@1.297.1
  - @principles/host-runtime@0.13.3
  - principles-disciple@2.2.3

## 1.160.0

### Minor Changes

- e1d6ffc: PRI-1023: retire the `openclaw-cli` sub-agent runtime backend (ADR-0029). pi-ai is now the only backend PD executes internal agents on; OpenClaw stays supported as a *host*, never as a delegated CLI agent session. Legacy `type: openclaw` profiles still parse, redact and list, but they are read-only: readiness always answers `needs_setup` with a pi-ai next action, `createAdapterConfigFromProfile` fails loud instead of producing an adapter, the console no longer offers, creates or updates the retired type (existing profiles stay listed and labelled retired, editable only by deleting and recreating them as pi-ai), and the `--openclaw-local` / `--openclaw-gateway` / `--agent` CLI flags are gone in favour of `reason: 'retired_runtime_kind'` refusals. Rollback is source-level: revert this PR.

### Patch Changes

- Updated dependencies [e1d6ffc]
  - @principles/core@1.297.0
  - @principles/host-runtime@0.13.2
  - principles-disciple@2.2.2

## 1.159.2

### Patch Changes

- 52d2c6a: Connect Owner-decided principle reuse to shared identity resolution, and add authenticated rule-candidate binding with one bounded revision. Preserve prior PI artifacts across revision epochs and reject stale or revoked binding receipts before generation and publication. The bundled Console exposes binding separately from rule approval and activation.
- Updated dependencies [52d2c6a]
  - @principles/core@1.296.2
  - @principles/host-runtime@0.13.1

## 1.159.1

### Patch Changes

- e060c56: PRI-1040：为 Companion 托管的 Codex/WorkBuddy worker 接通合作式发布交接，当前周期完成后才替换，无法安全交接时明确显示原因。Codex 插件发布后维护已发布包固定版本、递增插件缓存版本，并由真实 npm 能力探针保护交付。
- Updated dependencies [4922dda]
  - @principles/core@1.296.1

## 1.159.0

### Minor Changes

- 1b13597: SPEC-PD-PAIN-RECALL-CLI-001: new read-only `pd pain recall` command — recalls the historical pains a principle verifiably derives from, so a host Agent can check a principle's origin, trigger boundary, or current-situation fit on demand. Only two authoritative association edges are honored (`reuseEvidence[].painId`; `derivedFromPainIds` resolved through its production contract as candidate ids via `tasks.input_ref`), results dedup by real pain id while keeping every evidence ref, `--context` re-ranks deterministically without any model/network call, and per-source availability separates `not_recorded` from `unreadable` (`source_missing`/`source_unreadable` never masquerade as `no_matches`). All three hosts' `pd-cli-operator` skills (Codex plugin, OpenClaw en/zh templates, WorkBuddy adapter) now document when to call it, how to read the JSON contract, and the diagnosis-is-not-owner-statement rule.

### Patch Changes

- Updated dependencies [1b13597]
  - principles-disciple@2.2.1
  - @principles/workbuddy-adapter@0.2.11
  - @principles/codex-adapter@0.5.13

## 1.158.7

### Patch Changes

- 0f2d1fb: PRI-1020: Owner-declared context windows (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001). A new optional `promptBudget` section in `.pd/config.yaml` lets the Owner declare a model's real context window (`declaredContextWindowTokens` + optional per-host `hosts` overrides). It is tier 0 of the injection budget chain — outranking host-reported windows and the model catalog — and scales the budget with the same formula as #2093 (262144 tokens → 4096 chars, cap 16000). This unblocks Codex/WorkBuddy hosts whose adapters carry no window facts and whose custom model ids can never match the installed catalog (previously locked at the 2000-char fallback forever). Console surfaces forecast under the declared basis when no fresh runtime observation exists; a fresh observation still wins. Delete the section to roll back to the previous behavior. Config validation fails loud on malformed values (policy plausibility bounds, closed host set, unknown keys).
- Updated dependencies [0f2d1fb]
  - principles-disciple@2.2.0
  - @principles/core@1.296.0
  - @principles/host-runtime@0.13.0
  - @principles/codex-adapter@0.5.12
  - @principles/workbuddy-adapter@0.2.10

## 1.158.6

### Patch Changes

- 5c383e5: Unify PD host skills around four consistent capabilities, clarify Owner governance and evidence boundaries, and align the published skill bundles and Codex recovery guidance.
  
  Review-round additions: `pd run list/show` gain an optional `--workspace` (governance-workspace reads independent of cwd); Codex skills route every shipped script through `pd-locate.cjs --exec` — one authoritative locator that resolves the plugin root once, fails loud on marketplace ambiguity or a missing script instead of silently falling back to an older version; WorkBuddy near-miss explicit-statement prefixes get an actionable format notice; `pd-review` startup text no longer presents CLI approval as an agent fallback.
- Updated dependencies [5c383e5]
  - principles-disciple@2.1.12
  - @principles/workbuddy-adapter@0.2.8

## 1.158.5

### Patch Changes

- 765d5c4: Decouple the signal_confirmations batch consumer from the correction_observer flag (AUDIT-P2-04, 2026-10-21 remediation): the periodic cycle now starts when signal_collector is enabled (default on) even with correction_observer off (default), so persisted pending confirmations are consumed instead of remaining invisible permanent-pending records. Keyword optimization remains exclusively gated by correction_observer and is never silently enabled. Batch skips due to an unavailable classifier are now counted (stage2BatchSkipped) and pd config doctor classifies backlog-plus-skip as degraded with an actionable next action.
- d00ea5c: Signal detection sync-path and observability hardening (AUDIT-P2-01/P2-02, 2026-10-21 remediation): defer all health-counter file writes off the before_prompt_build synchronous call stack (degraded/zero-hit paths previously did a synchronous read-modify-write per message); add stage2Invocations and stage2BatchSkipped counters with backward-compatible signal-health parsing and pd config doctor display; add sync-path regression tests and a repeatable detectSync performance baseline. SQLite queue records stay synchronous by design.
- Updated dependencies [765d5c4]
- Updated dependencies [d00ea5c]
- Updated dependencies [222d9e0]
  - principles-disciple@2.1.11
  - @principles/core@1.295.2
  - @principles/host-runtime@0.12.1
  - @principles/workbuddy-adapter@0.2.7

## 1.158.4

### Patch Changes

- 48df168: PRI-1017: Console budget forecasts now run under the workspace's most recent runtime budget OBSERVATION, closing the SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.1 data-chain gap where the runtime injected under a model-aware budget (e.g. 256K window → 4000 chars) while the console still forecast under its own parameterless fixed 2000-char fallback (`1953/2000`).
  
  - Host-runtime adds a read-only observation model over the EXISTING injection events (`runtime_v2_prompt_activations_injected` JSONL): latest budget fact per host, untrusted-input discipline (closed-set validation, loud skip counts), workspace + host binding, 24h freshness bound, policy-version binding, and pre-policy events skipped rather than reinterpreted. No new database, no second budget state source, no event schema change.
  - The reader is bounded: at most the 7 most recent daily files in each candidate log directory (`.pd/logs` and `.state/logs` — a per-directory cap so a later directory can never be starved of the newest observation), and only the last 4 MiB of each file, so a large log can never stall the console; a cut line is dropped rather than half-parsed, and `truncatedFiles` reports the skip loudly. An observation that only exists in a skipped prefix is reported as absent (honest fallback), never reconstructed.
  - Console surfaces (approvals/grouped badge, activations status rows, post-approval warning) pass the observation-rebuilt `PromptBudgetResolution` into the same production projection; payloads carry `budgetObservedAt` so the UI labels the budget as the most recent runtime observation — never as a live confirmation. Per-host forecasts under an unconfirmed route each carry their own budget basis.
  - Honest degradation: no observation / stale observation (`runtime_budget_observation_stale` reason code) / host mismatch / untrusted event fields all fall back to the fixed budget with traceable reason codes; governance flows are untouched.
  - Also completes a PR #2093 review leftover: the focus-page budget fallback localization keys (10 reason codes + notes) now exist in both en and zh-CN, and the grouped API accepts `?host=workbuddy` like the focus page's host picker.
- Updated dependencies [48df168]
  - @principles/host-runtime@0.12.0
  - @principles/codex-adapter@0.5.10
  - @principles/workbuddy-adapter@0.2.6

## 1.158.3

### Patch Changes

- d3796e4: SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: model-context-aware prompt injection budget.
  
  - Core adds the single budget resolver `resolvePromptBudget` (pure policy, injectable Pi AI catalog): trusted host effective window (OpenClaw `contextTokenBudget` with model/modelsConfig/agentContextTokens provenance) → exact provider+modelId catalog match (host-declared provider) → legacy fixed 2000-char fallback with a bounded machine-readable reason code — provider-less name-only matches NEVER confirm (v0.2 trust amendment: a unanimous name cannot prove the deployment is not a custom endpoint). Budget formula `min(16000, max(1250, floor(2000 × W / 128000)))` in UTF-16 chars (NOT tokens). The 1250 floor is MEASURED (shared route full render of one minimum viable principle = 849/1204 chars with self-report off/on — lower floors re-create the audited 32K zero-injection defect); the 16000 cap is the Owner target upper bound (1M windows map to 15625).
  - Host-runtime resolves once per request through the real injection path (`HostEventContext.modelContext`) and the projection/precheck/status surfaces; approval-time deliverability is tier-honest (`model_dependent` for entries fitting the supported 1250..16000 range only on larger-context models — proceeds with a notice, never a refusal or a promise; `undeliverable` only beyond the 16000 max tier; cross-host aggregation is monotone — only ALL-hosts overflow brands an entry oversized everywhere); injection events carry budget provenance INCLUDING the bounded `budgetFallbackReason` code.
  - Adapters forward host model facts: OpenClaw hook context fields (type synced to the upstream enum), Codex validated `model` id, WorkBuddy observed-optional `model` (soft-consumed — dynamic only via unambiguous catalog match, honest fallback otherwise). CLI shows the model-dependent notice; Console surfaces tier fit and budget provenance.
  - Rollback: with no trusted capacity facts every path resolves to the historical fixed 2000-char budget (byte-identical legacy behavior); no schema migration, no new network calls, no per-turn catalog refresh.
- Updated dependencies [d3796e4]
  - @principles/core@1.295.0
  - @principles/host-runtime@0.11.0
  - @principles/codex-adapter@0.5.9
  - principles-disciple@2.1.10
  - @principles/workbuddy-adapter@0.2.5

## 1.158.2

### Patch Changes

- bf5aed3: Introduce an opt-in WorkBuddy native current-user keyword Pain path using the shared high-precision detector, canonical Pain admission and Diagnostician task continuation. Expose effective keyword detection status; leave the feature off by default and preserve Codex ingestion consent boundaries.
- Updated dependencies [bf5aed3]
  - @principles/core@1.294.1
  - @principles/host-runtime@0.10.4
  - @principles/workbuddy-adapter@0.2.4

## 1.158.1

### Patch Changes

- 1a127e2: 修复 RuleCode 新生成契约与路径事实，统一原则范围内的语义验收，并为经过逐规则复验的 Codex V2 规则接通运行上下文。
- Updated dependencies [1a127e2]
  - @principles/core@1.293.5
  - @principles/host-runtime@0.10.3
  - @principles/codex-adapter@0.5.8

## 1.158.0

### Minor Changes

- 574954a: PRI-990: single-task failed recovery — pd runtime recovery failed-task --task-id <exact> (dry-run default, CAS-guarded confirm, explicit --reset-budget for exhausted budgets, recovery_actions.jsonl audit with previousAttemptCount). Core: recoverSingleFailedTask + inspectFailedTaskRecovery strict path; legacy batch recoverFailedTask upgraded to the same CAS precondition with unchanged observable behavior.

### Patch Changes

- ded73b8: Prevent explicit --dry-run --repair-audit from re-projecting recovery audit JSONL. Conflicting flags now fail closed before any writes.
- 06152af: Connect Codex Owner-labelled behavior evidence to the shared internalization preflight. Reuse one validated assembler across OpenClaw, Codex and evidence attach/resume; read trajectory data without creating or migrating it and preserve host-specific semantics. Missing labels reach Owner review without model calls or attempts; missing/corrupt sources remain observable source faults.
- Updated dependencies [fec1306]
- Updated dependencies [574954a]
- Updated dependencies [06152af]
  - @principles/install-layout@0.4.0
  - @principles/core@1.293.0
  - @principles/host-runtime@0.10.0
  - @principles/codex-adapter@0.5.6
  - principles-disciple@2.1.6
  - @principles/workbuddy-adapter@0.2.2

## 1.157.0

### Minor Changes

- eaf52c4: feat(PRI-985): `pd runtime internalization audit-artificer-evidence` — SPEC-PD-IAER-001 FR-09 的只读历史审计命令。对 workspace `.pd/state.db` 以 readonly 连接（不 bootstrap、零写路径、无 --confirm）扫描 `pi-ai-l2`/`pi-ai` 两种 runtime_kind 下 reason 命中 `behavior_example_pack_missing` 的失败运行，按独立 Task ID 聚合（运行数 ≠ 任务数），每任务报告运行次数、失败分类计数、首次/末次时间、任务当前状态与 attempt/maxAttempts，并给出四类异常布尔标记（repeated_retry_consumption / succeeded_run_then_failed / has_governance_side_effects / pack_missing_failure，治理痕迹经 approvals ⋈ pi_artifacts.source_task_id 权威联查，源表缺失时如实标注 detection=unavailable）；汇总段含按 runtime_kind 与最终任务状态细分；每任务 nextAction 指向真实恢复入口（needs_human_review → `pd runtime internalization retry --confirm`，failed → `pd runtime recovery failed-tasks --confirm`，证据附加入口 PRI-983）。`--json` 严格单对象输出（cli-1），空结果为结构化空报告而非报错，DB 打不开/表缺失为结构化拒绝（exit 1，reason+nextAction，不做任何修复尝试）。

### Patch Changes

- eaf52c4: PRI-983 (SPEC-PD-IAER-001 FR-03/FR-06/FR-07): Owner evidence attach and controlled resume. New `pd runtime internalization evidence list|attach|resume` command group (all default dry-run, `--confirm` mutates): list surfaces Artificer tasks blocked on evidence (needs_human_review + stable FR-04 reasonCode) with pain linkage, missing fields and next actions; attach assembles through the production BehaviorExamplePackAssembler and persists the Owner selection into `pi_metadata.ownerEvidenceSelection` via the narrow diagnosticJson CAS with new provenance fields (revision, contentDigest, ownerOperation, attachedAt — ABSENT=legacy, single shape authority shared with the readiness gate); the task stays needs_human_review (attach never unblocks). resume re-assembles, verifies the stored sha256 contentDigest (mismatch → `owner_behavior_examples_stale`; cross-session → `owner_behavior_examples_scope_mismatch` via a new typed, structural scope-error classification in the plugin assembler — no message sniffing) and performs the atomic authority reset through the single recovery authority `ownerRetryNeedsHumanReviewTask`, which gains an optional CAS precondition (expected diagnosticJson + expected status) so at most one concurrent resume wins (T06); the attempt-budget reset is explicit, digest-verified and audited with previousAttemptCount in the existing `.state/recovery_actions.jsonl` append-only log. FR-07: the run-rulehost BEP gate and its confirm-time assembly now derive refusal reasons from the same shared Evidence Readiness judgment (`assessEvidenceReadiness`) the consumer preflight uses — identical inputs produce identical stable reason codes on both production entries, with no V1 fallback and unchanged command parameters. New telemetry events `artificer_owner_evidence_attached` / `artificer_owner_evidence_resumed` (bounded payloads, no raw trajectories).
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
- Updated dependencies [eaf52c4]
  - @principles/core@1.292.2
  - @principles/host-runtime@0.9.2
  - principles-disciple@2.1.5

## 1.156.1

### Patch Changes

- ccc04eb: Switch distributed PD packages to Apache License 2.0, ship matching LICENSE/NOTICE files, and preserve the historical MIT notice. This is a licensing and packaging release without runtime feature changes.
- Updated dependencies [ccc04eb]
  - @principles/codex-adapter@0.5.5
  - @principles/core@1.292.1
  - @principles/host-runtime@0.9.1
  - @principles/install-layout@0.3.1
  - @principles/workbuddy-adapter@0.2.1
  - principles-disciple@2.1.4

## 1.156.0

### Minor Changes

- 5e794be: New 'pd workbuddy worker' command group; pain-list/runtime-activation host filters accept workbuddy.

### Patch Changes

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
- Updated dependencies [5e794be]
- Updated dependencies [6e60d84]
- Updated dependencies [6e677f8]
- Updated dependencies [54d1380]
- Updated dependencies [0f94f8c]
- Updated dependencies [4ba83b7]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
- Updated dependencies [5e794be]
  - @principles/codex-adapter@0.5.4
  - @principles/core@1.292.0
  - @principles/host-runtime@0.9.0
  - principles-disciple@2.1.3
  - @principles/workbuddy-adapter@0.2.0
  - @principles/install-layout@0.3.0

## 1.155.4

### Patch Changes

- 69fa3f3: chore(deps): bump js-yaml 5.4.1 -> 5.4.3（#2011）。js-yaml 是 core / host-runtime / plugin / pd-cli / console 的运行时 dependency，console 随 installer 分发，故这 4 个可发布包与 installer 各声明 patch。
- 69c64e3: fix(PRI-957): `pd` 不带 `-w`/`PD_WORKSPACE_DIR` 时先在当前目录向上发现工作区（补 §11.2 承诺的解析步），空候选结果回显被查询的工作区绝对路径；读写共用同一条解析权威，因此「没人声明过的 cwd 推断目标」会在 stderr 说出被使用的工作区，「所在目录 ≠ 声明的 workspace.default」也显式告警；config **解析失败**不再被当作「未声明」——声明值未知时若无 `-w`/`PD_WORKSPACE_DIR` 覆盖则 fail-closed 报错，不再把脚下目录交给写命令（`pd pain record`），有显式覆盖时保留覆盖并说出采用的目标；`-w .` 这类等价相对路径不再误报分歧。杜绝多宿主下「查错库 = 查无候选」的假阴性与静默改目标。
- Updated dependencies [69fa3f3]
  - @principles/core@1.291.6
  - @principles/host-runtime@0.8.3
  - principles-disciple@2.1.2

## 1.155.3

### Patch Changes

- 4e56337: Derivation-fidelity obligations for the internalization chain (Phase 1 acceptance r6). Live-chain evidence (p1-final r4 chain, 2026-10-12) showed the chain dying on a rule demanded to read "Owner write-confirmation records" from `input.context` — a field the RuleHost stateless single-call contract does not carry — because (a) the Scribe promoted a diagnosis **implementation recommendation** (a design proposal for persisted confirmation records) into `intentContract` as if Owner-mandated while silently narrowing the Owner's "ALL protected/ access (including read-only) requires confirmation" to write-only gating, and (b) the judge, treating the contract as the definition of correctness, put the unexpressible check into `requiredChanges`. Two additive prompt-contract clauses, no schema/validator/oracle/replay/routing changes: Scribe `scribe-output-v1.prompt.v6` adds OWNER-SOURCE GROUNDING (contract requirements must be grounded in the diagnosis's Owner-attributed statements, never in implementation recommendations; carried derived mechanisms must be marked `derived_mechanism:` in risks; every Owner-attributed requirement not carried into the contract must be declared with a structured `owner_requirement_gap:` risks entry — silence about a dropped requirement is a fidelity defect). Evaluator `evaluator-output-v1.prompt.v9` adds RULEHOST EXPRESSIBILITY (requiredChanges may only demand behavior the stateless single-call contract can express; demands presupposing new input go to concerns). r6 review round (2026-10-12) then bumped both contracts again: scribe `scribe-output-v1.prompt.v7` moves gap disclosure into a STRUCTURED `ownerRequirementGaps` output field (validated, machine-consumed — the free-text risks prefix had no downstream consumer), and evaluator `evaluator-output-v1.prompt.v10` replaces the concerns-prefix mismatch protocol with a STRUCTURED `evaluation.mismatchFindings` field (the prefix scan mis-routed a negative-sentence mention to human review on a live chain) and separates four situations — a disclosed derived implementation choice is NOT a divergence; false attribution to the Owner and defeating Owner-attributed requirements are; RuleHost-inexpressible requirements follow the EXPRESSIBILITY path and route to the Owner through concerns and the pipeline's gap surface instead. scopePrecision is unchanged: a declared limitation never auto-passes misblock/miss checks. Obligation regressions were executed red against the pre-fix code, then green; internalization suite 80 files / 1190 tests PASS.
  
  **pd-cli (@principles/pd-cli)**: the rulehost pipeline reads the scribe's structured `ownerRequirementGaps` and carries them on EVERY post-scribe outcome — candidate-ready, text-principle-only, identity-unverified, enqueue-failed, and all post-scribe rejection paths (`RuleHostPipelineResult.ownerRequirementGaps`, via `withGaps`/`readScribeOwnerRequirementGaps`). Declared gaps therefore reach the Owner on any outcome and can never silently count as satisfied.
- Updated dependencies [4e56337]
  - @principles/core@1.291.5

## 1.155.2

### Patch Changes

- ec96a95: PRI-915: wire `ledgerIdentity.isAvailable` in the evaluator factory and both
  scribe wirings (rulehost pipeline + run-once) so an unreadable principle ledger
  surfaces as `identity_source_unavailable` instead of `invalid_identity` drift.
- Updated dependencies [ec96a95]
- Updated dependencies [ec96a95]
  - @principles/host-runtime@0.8.1
  - @principles/core@1.291.0

## 1.155.1

### Patch Changes

- a334874: PRI-936: `pd pain retry --pain-id` now makes the budget guard bypass observable. The family reset always passes `force=true` (an explicit retry IS the operator's recovery decision), but the `forceApplied` verdict returned by the single recovery authority (`recoverFailedTask`) was dropped — operators could not see which tasks had their attempt budget silently extended. `recoveredTasks` now carries `{taskId, forceApplied}` in the strict JSON output (same shape on the failed and succeeded branches, cli-1) and the text path annotates extended budgets as `(budget extended)` — the size of the extension is core-owned, so the CLI names no number — same-source as JSON.

## 1.155.0

### Minor Changes

- 0b981bb: 提示词容量与生效反馈修复（PD_PROMPT_CAPACITY_V1，阶段 A/B1/B2/C）：
  
  - core：`listEntryLine` 列表行格式单一权威；prompt 版本替换——dispatcher `supersedeActivationId` 通道 + state store 单事务 `replacePromptActivation`（新激活+不可变 supersede 决策+旧版停用，故障回滚不留双活）；`detectPromptReplacementTarget` / `buildOwnerRevisionArtifact`（复用真实 Scribe 内容合同）；Scribe prompt v5 正文最短充分要求。
  - host-runtime：宿主事实绑定的有效注入路由解析（声明∪pain_events，Codex 恒共享、OpenClaw 按 flag、未知不猜测）；投影合同扩展（unit/计费范围/超长透传/诊断截断标记）；单一 `checkPromptArtifactDeliverability` 写入前预检；激活级注入状态读取；注入事件诚实读模型（无日志=unknown 非零）。
  - pd-cli：`pd activation approve --target-host` + prompt 写入前容量门（拒绝零写入、单一 JSON、结构化 nextAction）。
  - console（随 create-principles-disciple 发布）：审批预检门与 422 拒绝、未确认宿主横幅与请求级目标宿主、激活页注入状态与「修改为可注入版本」入口、替换事务 UX。

### Patch Changes

- Updated dependencies [d5732f8]
- Updated dependencies [0b981bb]
- Updated dependencies [0b981bb]
  - @principles/core@1.290.0
  - @principles/host-runtime@0.8.0
  - principles-disciple@2.1.0
  - @principles/codex-adapter@0.5.0

## 1.154.3

### Patch Changes

- 9d44428: PRI-946 (accept-as-is) — clarify in `runtime-activation.ts` that the local activation path reads `PD_CONSOLE_TOKEN` from env only, by Owner decision: it adds no `~/.pd/owner.json`/store fallback of its own and trusts whatever the caller placed in env (the companion decrypts its stored token into env before spawning the CLI), degrading to break_glass when env has none. Comment-only; no behavior change.

## 1.154.2

### Patch Changes

- df2a1fb: R7 gate-bypass fix — `pd candidate intake`, `pd candidate repair` and
  `pd candidate internalization backfill` now construct their
  CandidateIntakeService through the same Reuse Review Gate assembly as
  `pd diagnose` / `pd pain retry` / the automatic bridge. Previously the three
  manual commands ran with `reuseCheck='not_configured'`, so a semantic
  duplicate the gate had parked (`reuse_review_required`) could be written into
  the Principle Ledger as a duplicate Principle with exit 0 (P0 bypass proven on
  shipped 2.2.0/2.2.1). A parked candidate now surfaces
  `status: review_required` (intake/repair) or a deferred result with a
  `pd candidate review --decide` next action (backfill), mutates nothing, and
  emits the `reuse_gate_triggered` telemetry event like every other path.
  `reuseEvaluation.enabled=false` still restores the exact pre-fix behavior.
- 4b18048: PRI-941 Option A — Codex CLI pain record consumes the already-authorized tool_calls failure evidence (PRI-624 tool-governance surface) from the workspace trajectory via a new scoped acquisition that NEVER queries conversation tables (user_turns / assistant_turns remain ingestion-exclusive) and never opens rollout transcripts. An empty failure set keeps the honest unavailable degradation with an accurate reason (empty_trajectory). PainProvenance, painIngress.v1, the admission gate, consent and the G2A disclosure are untouched.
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
- Updated dependencies [6365e2e]
  - @principles/core@1.289.2

## 1.154.1

### Patch Changes

- 0139c88: PRI-939 Option A — reuse gate degradation visibility. The semantic reuse evaluation's unavailable state is now Owner-visible: reuse_gate_triggered and reuse_evaluation_unavailable persist to the workspace critical-events.jsonl sink (recommended deliberately excluded — no second decision log), the four short-lived CLI commands (pain record / pain retry / diagnose / candidate review) emit through a workspace-scoped telemetry emitter instead of the unsubscribed singleton, the intake gate carries the hook outcome on the CREATE result so CLI outputs show why duplicate protection did not run, and `pd health` summarizes the last unavailable event. Gate behavior unchanged (Rule 4, park semantics, reuseDecision/reuseEvidence untouched).
- Updated dependencies [0139c88]
  - @principles/core@1.289.1
  - @principles/host-runtime@0.7.14

## 1.154.0

### Minor Changes

- df9e555: PRI-917 v0.3.3 (OD-PRI917-05): Reuse Review Gate — automatic candidate intake now consults the semantic reuse evaluation capability before creating a Principle.
  
  A `reuse` recommendation parks the candidate (`refused/reuse_pending_owner`): no Principle is written, no evidence is appended, the candidate stays pending for the Owner, and the bridge emits an observable `reuse_gate_triggered` event plus a `reuse_review_required` outcome pointing at `pd candidate review --decide reuse|create`. `create`/`uncertain` recommendations and every evaluation failure degrade to normal creation (learning never blocks). `reuseEvaluation.enabled=false` restores the exact pre-v0.3.3 behavior.
  
  Also fixes the R5 "two-heads-block" defect: `pd candidate review --decide reuse` no longer lets the PRI-442 admission pre-check reject low-confidence candidates — a reuse verdict creates nothing, so the ledger-quality gate does not apply (the `--decide create` pre-check is unchanged).
  
  PR review fixes (4×P2, PRI-938): the bridge cache key now folds in the reuse-gate switch so a long-lived host picks up `reuseEvaluation.enabled` toggles in both directions (T11 rollback without a restart); mixed batches and replays keep parked candidates visible (`reuse_review_required` degraded outcome, Codex worker `reuseReviewRequiredCandidateIds`, OpenClaw `PAIN_SERVICE_REUSE_REVIEW_REQUIRED` log gated on the park disposition); `pd diagnose` / `pd pain-retry` render parked candidates with review guidance and exclude them from `internalize` next-action lists.
  
  Follow-up review fixes: evaluation profile and timeout changes invalidate the cached reuse hook. Replay verifies the original diagnosis admission and performs a read-only reuse check before reporting a parked candidate, preserving failed-intake and gate-disabled behavior without additional persisted state.
  
  Owner-approved configuration hardening: constructing CandidateIntakeService with both reuseRecommendation and reuseDecision now fails explicitly before either callback or any candidate mutation, instead of silently prioritizing the decision channel.

### Patch Changes

- Updated dependencies [cee2304]
- Updated dependencies [df9e555]
  - @principles/codex-adapter@0.4.8
  - @principles/host-runtime@0.7.13
  - @principles/core@1.289.0
  - principles-disciple@2.0.8

## 1.153.1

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
- Updated dependencies [d37e61a]
  - @principles/core@1.288.1

## 1.153.0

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

### Patch Changes

- Updated dependencies [cc8c84a]
  - @principles/core@1.288.0

## 1.152.18

### Patch Changes

- 0939eac: fix: address PR 1900 review findings — admission gate bypass, reuse proposal validation, CLI contract hardening, and telemetry registration
- Updated dependencies [0939eac]
  - @principles/core@1.287.8

## 1.152.17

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
- Updated dependencies [7421049]
- Updated dependencies [b50ec74]
  - @principles/host-runtime@0.7.12
  - principles-disciple@2.0.7
  - @principles/core@1.287.7

## 1.152.16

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
  - @principles/host-runtime@0.7.10

## 1.152.15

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
  - @principles/host-runtime@0.7.9

## 1.152.14

### Patch Changes

- de38d90: Principle Ledger write boundary (Phase 1 / PR1): candidate-origin writes to the Principle Ledger now require a validated `recommendation_kind === 'principle'`. Unknown, missing, or malformed kinds are refused fail-closed and reported as an explicit disposition instead of silently collapsing into a principle; candidate persistence, kind routing, and defer handling are unchanged.
- Updated dependencies [4ced615]
- Updated dependencies [de38d90]
  - @principles/core@1.287.3
  - principles-disciple@2.0.4

## 1.152.13

### Patch Changes

- 99e6a8c: RAH-1 (PRI-905): production builds now exclude test code (tsconfig.build.json: *.test.*, __tests__/, __fixtures__/, *.spec.*), clean dist before building, and fail the build if compiled test artifacts appear in dist. Published dist shrinks accordingly (@principles/core tarball was ~57% test artifacts by size); runtime API, source layout and vitest behavior are unchanged. Test files are still type-checked via the new `typecheck` (tsc --noEmit) scripts, wired into verify:merge.
- 454eccf: RAH-2 (PRI-906): add a `files` publish whitelist (`dist`, `README.md`) to @principles/pd-cli. The package previously had no whitelist, so npm shipped the entire working tree: 111 uncompiled source files, the full 111-file test suite, and 2 development scripts alongside dist (~450 published files). Runtime surface (bin/exports/main → dist) is unchanged.
- Updated dependencies [c7453ea]
- Updated dependencies [84c7074]
- Updated dependencies [1ac725c]
- Updated dependencies [df43600]
- Updated dependencies [99e6a8c]
- Updated dependencies [edbbcd9]
- Updated dependencies [8b7b775]
- Updated dependencies [9d98f89]
- Updated dependencies [92074a0]
  - @principles/host-runtime@0.7.8
  - @principles/codex-adapter@0.4.7
  - principles-disciple@2.0.3
  - @principles/core@1.287.2
  - @principles/install-layout@0.2.7

## 1.152.12

### Patch Changes

- 75b4ac4: PRI-866 sourcePainId reader convergence: pd-cli's two inline sourcePainId parsers now delegate to the core canonical reader (exported from @principles/core/runtime-v2), and the rulehost pipeline dreamer-task lookup normalizes both sides at the comparison boundary — historical rows or queries carrying surrounding whitespace no longer miss their dreamer seed and are no longer rejected with a misleading no_dreamer_task_seeded.
- Updated dependencies [75b4ac4]
- Updated dependencies [8ae91f4]
  - @principles/core@1.287.1
  - @principles/codex-adapter@0.4.6

## 1.152.11

### Patch Changes

- 8424d60: Baseline-cutover dependency-contract fix: the internal dependency ranges now match the aligned component versions (principles-disciple ^2.0.1, @principles/host-runtime ^0.7.7, @principles/codex-adapter ^0.4.4). Without this, npm would nest stale registry copies inside the workspace after version alignment (ERR-131 single-copy violation; the 2026-09-19 release-train failure mode).
- Updated dependencies [8424d60]
- Updated dependencies [8424d60]
- Updated dependencies [8424d60]
  - @principles/codex-adapter@0.4.5
  - @principles/core@1.287.0
  - principles-disciple@2.0.2
