# PD Architecture Simplification & Legacy Code Retirement

2026-12-03 · 基线 `d0d5fc27144c1ba9b2934771e9145d0ae60afbb1` · Dot Cloud Computer

## Owner Review Card

1. **问题：** 五个私有生产源码模块没有活动入口，但仍进入源码树、开发编译或独立专测；BDD 基础设施有多份同源实现，测试包还会跨进 Core 或 CLI 的私有测试目录。
2. **改前：** OpenClaw 存在一份无调用者的 enforcement marker writer；旧 Phase 3 输入分类、会话键解析和旧 Console read-model 辅助代码只剩定义或孤立测试。BDD parser、Vitest 注册和通用 repo-root 定位分别有 4、3、3 份实现。
3. **改后：** 移除这五个实现及四套只测试孤立实现的专测；通用 BDD 三项各一份，使用者统一依赖仓库级 test-only 支撑。Companion 的独立受限路径策略和 Console 的 Playwright runner 保留。
4. **复用：** Host Runtime 仍独占活动的 durable enforcement writer；Console 仍通过原路由及 read model 读证据；BDD 沿用原 Core 实现和现有 Cucumber/Vitest 依赖。
5. **复杂度：** 不增加事实源、持久化状态、服务、公开接口、运行时开关、package 依赖、宿主行为或网络能力。
6. **范围：** 只删有运行入口反证的实现，不借清理改写行为原则、安装器、授权检查或宿主路由。
7. **验收：** 以文末区分的离线、浏览器和未执行证据为准，不能把这次验收解读为真实宿主或全量测试全部通过。
8. **回滚：** 以逆序 revert 报告提交、BDD 收敛提交、源码清理提交。无 DB 迁移、配置回填或生产状态需要恢复。
9. **后续：** 优先验证真正的运行时循环与 installer payload 依赖；不按相似代码行数合并不同宿主契约。

## 1. 基线与历史清理

在 Dot 云端 Linux 使用 Bash、Git 2.56.1 和 Node 24.22.3；单独克隆公开仓库，从远程 main 开独立 worktree 和有写租约的分支。依赖由该工作树自己的 `npm ci` 安装，不共享 `node_modules`；基线、候选均完成了根 build。没有使用用户电脑、Codex 任务或 ChatGPT Work。

[历史 PR #1360](https://github.com/csuzngjh/principles/pull/1360) 已于 2026-08-20 合并（`ccceca96e5bf`）。当次检查 `git ls-remote` 无 `refs/heads/chore/legacy-retirement`；本轮未复用。旧 2026-09 审计中的 RuntimeSelector、常驻 workspace guidance migration、旧 evolution worker、OpenClaw workflow-funnel 副本也不可按旧报告原样重做；当前源码和架构守卫已记录相应退役。最新基线自身刚合入 [#2877](https://github.com/csuzngjh/principles/pull/2877) 的 V1 empathy 路径清理。本轮无二次删除或重建。

## 2. 架构与依赖图

箭头指向依赖方所消费的 package。表由 13 份 workspace manifest 生成，包含 dev/optional/peer 边；旁注来自 import、打包入口和运行注册核对。

| Package | Workspace 依赖 | 架构职责及非显式生产边 |
|---|---|---|
| `principles-core` | 无 | 价值对齐、原则生命周期、行为证据、RuleCode、核心存储/契约；不是 Skills 商品层 |
| `install-layout` | 无 | PD Home、安装布局、绑定和执行过渡契约 |
| `host-runtime` | core、install-layout | 跨宿主 hook 分派、RuleHost、证据摄取、activation、共享 pipeline/worker 协作 |
| `openclaw-plugin` | dev: core、host-runtime、install-layout | production esbuild 将共享依赖打入宿主插件；OpenClaw manifest 指向 `dist/bundle.js`，显式注册 hooks/commands |
| `codex-adapter` | core、host-runtime、install-layout | Codex envelope/CLI hook/worker；`plugins/principles-disciple` manifest、hooks JSON、launcher/Skills payload |
| `workbuddy-adapter` | core、host-runtime、install-layout | WorkBuddy envelope/CLI hook/worker；自身 plug-in manifest、hooks JSON、launcher/Skills payload |
| `pd-mcp-server` | core、host-runtime；dev: install-layout | MCP STDIO/transport、结构化工具、admission 和现有 binding |
| `pd-cli` | core、host-runtime、install-layout、两 adapter、OpenClaw plugin | 公开命令注册在 `src/program.ts`；Service Host 调度/worker 选择/进程边界 |
| `create-principles-disciple` | install-layout | installer/update authority、宿主专属 install/uninstall、打包交付。Core Host 类型引用编译擦除；release 产物仍包含多个 workspace 组件 |
| `pd-console` | core、host-runtime、install-layout、installer、OpenClaw plugin | HTTP 路由/Read models/UI、Owner 决策、Examiner；动态加载经校验的 study 文件与执行模块 |
| `pd-companion` | install-layout | Electron/系统托盘、启动/观察服务状态 |
| `pd-skills` | 无 | canonical Skills 及生成/交付检查；渲染到各宿主 payload 的边不在 npm 图中 |
| `website` | dev: core | 公开站点、构建和遥测契约；不是生产 PD 主链 |

**前后差别：** 13 个 package 的 manifest 与锁文件字节不变，四类依赖边均无环；工作区 symlink 全部落在候选 checkout。生产 `src` TypeScript/JavaScript 列举由 1,139 到 1,134；相对字面引用边由 3,456 到 3,455；OpenClaw → host-runtime 源码 import 由 34 到 33，移除的是不可达模块的引用。测试依赖由“进入另一个产品 package 的测试实现”转为“依赖仓库级 test-only 实现”。这并不是一个 npm 依赖删减 PR。

源模块扫描用 TypeScript `preProcessFile` 枚举 git-tracked `packages/**/src`，排除专测，解析已知相对 specifier 后用 Tarjan 求强连通分量。13 个源码强连通分量前后不变，最大分量 31 个模块。此数包含类型引用，不是 13 个已证实的运行时故障。例如 Console feedback 的一条反向边是 `import type`；而 install-layout 的 background transition→index→re-export，以及 Host Runtime 的 activation read↔revalidate 有值引用，值得做窄范围初始化/打包验证。Core 最大分量涉及 activation、store 和证据类型，先拆分运行时/类型边再定方向，不把其作为本轮重写目标。另列举 7 个非字面加载候选，核对了 installer/uninstaller 的执行器和 Codex wrapper、Console Examiner 的 fixture/ledger/gate 加载；Core normalizer 的扫描命中不是新注册入口。manifest 级 DAG 不用于替代源码图、打包图或宿主运行图。

### 真实装载链路

- **OpenClaw：** `openclaw.plugin.json`、package 的 `setupEntry/extensions` 与 `esbuild.config.js` 对齐；`src/index.ts` 注册 `before_tool_call`，`src/host-runtime/openclaw-host-runtime.ts` 适配后 dispatch shared runtime；活动 marker 在 `host-runtime/src/production-rulehost-gate.ts` 写入，由 CLI health 和 Console 读取。
- **Codex / WorkBuddy：** 分别由宿主清单、`hooks/hooks.json`、`.mcp.json` 和安装解析绑定调用既有入口；查看 standalone bundle、launcher、worker 和 Installer 的 payload 清单，而不是假设 package import 覆盖宿主可达性。内容协议虽有相同工具名，但授权/事件身份取值不相同。
- **MCP / Skills：** host launcher 副本是自足的交付入口；MCP 工具、binding、legacy/Modern MCP 兼容和 canonical Skills 渲染未改变。默认不能把独立 payload 换成指向仓库相对路径的共享 import。
- **安装/发布：** `packages/create-principles-disciple/scripts/bundle-plugin.mjs` 及各 package `files`、`exports`、`prepack` 与发布工作流决定实际交付范围。OpenClaw 的 npm 入口/专用 satellites 不包含已删路径；Console 是 private package，删除文件均无导出或路由注册。保留 release intent，以 plugin/installer patch 声明将来进入正常发布链，本轮不发布。
- **保护：** Examiner Preregistration、Ledger/Freeze、Report/Scorer、`RUNTIME_LOADED`、锁内 Preflight 和 RuleCode 证据逻辑没有源码变更。Workspace containment、ownership marker、授权、Installer/Service Host/Worker 未改行为或读写路径。

## 3. 候选分类与证据

| 类 | 模块 | 旧职责 / 引用、运行面与处置 |
|---|---|---|
| A | `openclaw-plugin/src/core/degraded-enforcement-marker.ts` | 旧 marker writer；`recordDegradedEnforcement` 与 `markerPathFor` 在插件内只命中定义，文件路径另外只在两份库存守卫。注册 hook 走 shared host gate，活动 writer/reader 和 marker 格式保持；保留并跑 shared marker/gate 及 OpenClaw parity 专测。 |
| A | `openclaw-plugin/src/service/phase3-input-filter.ts` | 旧 evolution Phase 3 分类；唯一 importer 为 `tests/service/phase3-input-filter.test.ts`，无 manifest、已注册 service 或 bundle 入口。仅删旧分类和针对它的专测，不删 active auto-consumer 或实验资产。 |
| A | `openclaw-plugin/src/utils/session-key.ts` | 旧的 agent ID 字符串解析；只由 `tests/utils/session-key.test.ts` 调用；当前宿主身份与 session resolution 不走此文件。保留 host context/身份生产路径。 |
| A | `pd-console/src/server/utils/diagnostic-parser.ts` | 旧诊断展示兼容解析与缺省填充；五个导出仅在本文件及 `tests/utils/diagnostic-parser.test.ts`。当前诊断与证据通过显式路由及对应 model，未替换其 validator。 |
| A | `pd-console/src/ui/pages/pain/PainEvidenceValidators.ts` | 从旧 principles list 推导行为证据的前端旁路；仅 `tests/ui/pain-evidence-validators.test.ts` importing，路由加载的是 `PainPage.tsx` 并消费已脱敏 EvidenceChain read model。删旧推导不删 Pain UI/API 或 guard。 |
| B | 各包 `tests/bdd/support` 同源实现 | 迁移三份已有实现至 `tests/bdd/support/`，删除 7 份通用副本。调整 Vitest/Playwright 和多个跨包测试 import，保留任何 `.feature`、步骤逻辑、断言、skip 规则与 Companion repo-root 严格规则。Console E2E 的独立 path filter 加上共享支撑路径。 |
| C | Public CLI `runtime flow show` / Core `WorkflowFunnelLoader` | workflow policy 生产面已统一为 `.pd/config.yaml`，但显式旧文件 inspection 命令与 Core 出口仍在；保留。 |
| C | 三份 `mcp/launcher.cjs`；三宿主 Pain receipt handlers | launcher 文件内容一样，但各宿主独立安装/发现；receipt 文本/namespace 及身份来源不同，不抽象为同一授权通道。 |
| C | RuleCode legacy compatibility scanner；ownership；prereg/freeze/scorer；installer/service host | 低频不等于废弃。持久化升级、失效模式、运行版本和 Owner 权限仍实际消费这些接口。 |
| D | `pd-console/src/server/utils/update-links.ts` | 现仅发现专测，但维护者需要追溯阶段化更新 authority、外部调用和 pack/release 布局，并先把版本兼容回归迁到活动替代入口；本轮不删。 |
| D | 内部循环、CLI/Console bounded Intent 重复、广泛 barrel 公开面、实验 runners | 值/类型耦合、文件边界或兼容面需要专项证明；不因重复、体量或低引用直接处理。 |

出处复查命令：在基线执行 `git grep -nE 'phase3-input-filter|PainEvidenceValidators|diagnostic-parser|session-key\.ts|degraded-enforcement-marker' -- ':!*.md' ':!docs/**' ':!package-lock.json'`，再以各模块所有导出符号搜索全树（例如 `evaluatePhase3Inputs|extractAgentIdFromSessionKey|derivePainEvidenceFromPrinciplesList|recordDegradedEnforcement`）；需要区分同名的 shared marker。对候选子路径再检查 `packages/*/package.json`、插件 manifest、`scripts/`、`.github/`、`plugins/`、esbuild entry map 及带计算式的 import 入口。SCC 只用作风险排序，不用作删除证明。逆向复核：没有删除生产路径上的 caller、公开 export、注册项、现场配置或 workspace 数据；库存守卫仍比较实际与预期清单，不以扩大豁免使测试过绿。

## 4. 验证报告

| 验证 | 基线 / 候选 | 关键行为 |
|---|---|---|
| 根 `npm run build` | 通过 / 通过 | 11 个按根脚本顺序构建的 runtime/payload workspace；从独立安装生成，不以他处 dist 作为测试输入 |
| package lint | 候选 13/13；有既有警告，无错误 | `node scripts/lint-by-package.mjs`；改动文件还经过提交时 lint |
| 类型检查 | 候选 7/7 | Core、Install Layout、CLI、Console、OpenClaw、Companion、PD-Lab；宿主 adapter/MCP 的 TS 编译由根 build 覆盖 |
| 受控离线回归 | 各 848 通过 / 各 1 个现有 skip | 12 个 package 和 Examiner Lab 的显式文件 allowlist；脚本使用空白测试 HOME，未带 provider credentials；不是全量通过 |
| Chromium E2E | 各 10/10 | 真实浏览器 + 本地 Console + 夹具 SQLite：原则列表、Gold 门禁、配置错误恢复、冻结、Preflight、离线运行、Report、历史资产只读、真实调用拒绝、RuleCode break-glass |
| 发布产物与 guards | 候选 PASS | OpenClaw 生产 bundle / satellites purity，workspace 和 release artifact hygiene，installer lock specs、runtime writers、naming、tool semantics 与 release intent |
| Workspace 图与装载 | 前后同一 manifest 图；候选 13 个本地解析通过 | 无循环 package 依赖、无 manifest / lockfile 变更、无生产工作区读取；CI Impact 触发受影响主套件，Console E2E 另有共享目录触发项 |

同一选择在两份 checkout 独立执行；每个包用 `vitest run --maxWorkers=1` 调用下表路径（相对各自包），Lab 从 `scripts/` 执行。未把被删四份专测计入可比较总数。

| 检查组 | 两边各自通过 | 测试选择 |
|---|---:|---|
| Core | 335 | `tests/bdd/__tests__`；`src/runtime/__tests__/architecture-regression.test.ts`；涵盖双语 parser、步骤、repo-root、真实架构清单 |
| Host Runtime | 36 | `tests/degraded-enforcement-marker.test.ts`、`tests/production-rulehost-gate-marker.test.ts`、`tests/semantics/rulehost-differential.test.ts`；活动 marker 读写、治理状态退化和冻结语义 |
| OpenClaw | 25 | `tests/core-anti-growth.test.ts`、`tests/host-runtime-registration.test.ts`、`tests/hooks/gate-legacy-contract-compatibility.test.ts`、`tests/bdd/openclaw-shared-host-runtime-parity.steps.test.ts` |
| Codex adapter | 18 | `tests/pd-hook.production.test.ts`；调用编译后的 PD hook，不启动 Codex 代理 |
| WorkBuddy adapter | 5 | `tests/tool-semantics.test.ts`；工具路由/语义，未运行外部模型 learning 流程 |
| CLI | 62 | `tests/bdd`、`tests/services/service-host/worker-env.test.ts`、`tests/services/service-host/service-run-lock.test.ts`；命令外部契约、环境与锁 |
| Console | 26 + 1 skip | `tests/bdd/examiner-journey.steps.test.ts`、`tests/bdd/rulecode-owner-live-decision.steps.test.ts`、`tests/server/routes/examiner-path-boundary.test.ts` |
| MCP | 56 | `src/__tests__/mcp-binding-contract-parity.test.ts`；绑定和传输约束 |
| Installer | 82 | `tests/release-target-matrix.test.ts`、`tests/host-workspace-ownership.test.ts`、`tests/cross-host-skill-parity.test.ts` |
| Companion | 31 | `tests/bdd`；启动结果、退化、通知、监督/版本语义 |
| Install Layout / Skills | 74 / 12 | `tests/mcp-binding-contract.test.ts`；`tests/render.test.ts`、`tests/host-config.test.ts` |
| Examiner Lab | 86 | `__tests__/principle-learning-lab-examiner-v09.test.ts`；Preregistration/Freeze、离线注入证据、包含资格判定、Report V2、ITT 和 fidelity |

Chromium 入口：在 Console package 执行 `playwright test --workers=1 --retries=0 e2e/examiner-journey.spec.ts e2e/rulecode-owner-live-decision.spec.ts`。云沙箱禁止 tsx CLI 的 Unix IPC；只在测试进程环境将 runner 的 `npx tsx` 调用等价切到 `node --import tsx`，使用相同 seed、server、spec 与 loopback，不改仓库，不绕过任何外发限制。下载 Playwright 期望版本的 Chromium headless shell / FFmpeg 后，两边均通过。Console 全套发现 115 项，10 项真实执行，其余不宣称通过。

**未通过或未执行：**

- `npm run verify:merge` 到达网站相关步骤后失败：当前工作树媒体仍是 LFS 指针，且缺少 `pwsh`；在未改 main 上按同样的三个网站契约复跑得到同类失败。网站不在本轮源码变更范围；根 build、lint、类型检查等独立执行。不得宣称 merge gate 全绿。
- 未筛选的测试矩阵已停止：自动审查识别到有测试可能向外部生成式 AI API 发送测试输入，当前授权不覆盖此类调用。不重试这条外部模型路径，也没有可验证的全量结果。真实宿主进程、真实模型、生产安装与在线更新未执行；本地 hook、规则评估、ownership 和打包契约测试不能替代它们。
- 云环境 Node 24 与 GitHub 主门禁使用的 Node 22 不相同。实际 CI 状态保留为独立信号；未以测试子集替代仓库分支保护。

## 5. Follow-ups / 回滚边界

1. 优先验证真正需要打破的值循环：install-layout 回引 barrel、Host Runtime activation 的读取/复验边。用冷启动、直接子路径导入、打包后的真实 consumer 验证，再决定是否拆分；大型 Core SCC 先剥除 type-only 边。
2. 对 Console 旧 update-links 追溯 installer authority 与旧部署快照，把 PRI-711 的 staged-link 回归迁到实际入口后再退役。CLI 和 Console 的 Intent bounded reader 可另查共享边界，但不要同步改两端错误表现或授权。
3. 保持宿主 payload 独立和 host-specific envelope 检查独立；只在能证明打包自足的前提下考虑源文件生成收敛。
4. 以 git revert 回滚，不操作安装、托管分支或工作区数据。不自动合并；发布仅走既有 Changesets 流程。

## 6. Follow-up: disconnected Console UI components

Baseline: `60d145f32` (includes #2883). The Console has no production imports or by-path registration for the following files under `packages/pd-console/src/ui/components`:

| Files | Decision and verification |
|---|---|
| `language-switcher.tsx`, `theme-toggle.tsx` | Retire the old standalone controls. The live controls in `layout/app-sidebar.tsx` remain unchanged; Chromium verified language and theme switching and persistence after reload. |
| `ui/charts.tsx` | Retire the old chart components and `tests/components/charts.test.ts`, which only imports the orphan `computeValueBuckets` helper. Existing charts, data models, and routes are unchanged. |
| `ui/input.tsx`, `ui/markdown.tsx`, `ui/progress-bar.tsx`, `ui/select.tsx`, `ui/separator.tsx`, `ui/tooltip.tsx` | Retire the unused wrappers and renderers. Do not remove shared dependencies or equivalent live controls. The existing Markdown/progress tests are not deleted: they do not import these wrappers. |

The two independent production builds emitted 3,663 and 3,645 regular files across the root build's 11 workspaces. Only the nine disconnected compiled modules and their declarations disappeared, and only `pd-console/dist/web/assets/app.css` differed among surviving files. All 3,644 other shared files, including the browser JS and Console server artifacts, were byte-identical. Tailwind scans source files independently of the JS import graph: the generated CSS dropped 67 selector/context combinations. An isolated Chromium check tested eight Console routes in English/dark and Chinese/light, finding no matching removed class in the rendered DOM. This is targeted evidence, not an exhaustive visual claim. Chromium Examiner and RuleCode suites passed 10/10 on both trees, including Freeze, Preflight, offline report, live-execution refusal and Owner break-glass. The changeset targets the installer that distributes the private Console.

No public exports, dependency edges, runtime registrations, configuration, migrations, authorization, or persisted data changed. Retain the Codex background selector and Console successor (spawned by path); leave legacy update and OpenClaw modules for separate verification. Revert the cleanup commit if needed; no data recovery step is required.

## 7. Follow-up: disconnected OpenClaw internals

Baseline: `64e8cc5b6` (includes #2885). This slice removes two private modules with no production consumers, preserving the actual Pain hook/command and all active retry policies.

| Item | Decision and verification |
|---|---|
| `packages/openclaw-plugin/src/core/pain.ts` | Retire the orphan keyword-based `trackPrincipleValue` implementation. No caller or export-map entry. Both the registered Pain hook and command still call `createPluginPainToPrincipleService` in `core/pain-service.ts`. Both inventory guards still reject unclassified files; only their exact legacy entry and its count are adjusted. |
| `packages/openclaw-plugin/src/utils/retry.ts` | Retire the legacy timing, retry and adaptive-timeout helper. The only importing consumers were three colocated-in-package unit suites; retire those suites with it. No active retry call site is changed. |
| Console `update-links.ts`, `cli-smoke.ts` | Keep. The historical Console caller was replaced when the old updater was retired (`4bb835813`), and the current Console uses the bootstrap executor. The old tests still encode PRI-711 invariants. Prove candidate-manifest linking and CLI startup with the current executor on an isolated N−1 → N fixture before retiring that coverage. |
| `runtime-prompt-activation-reader.ts` | Keep **in that slice only**. Section 8 completes the required end-to-end prompt-path trace and retires the module after migrating its executable evidence to the shared host-runtime reader. |

No references by path were found for the two deleted modules in hook registration, plugin manifests, build inputs, npm exports or installer scripts. Independent workspace builds passed before and after. The common 316 core architecture tests and 35 OpenClaw tests passed on each tree in an isolated HOME: inventory and public API, Pain entry and factory, hook registration, shared runtime parity, and RuleHost/legacy compatibility. These are targeted suites, not all workspace tests.

Clean OpenClaw production build, declaration emission, satellite and package guards passed on both trees. The two npm tarballs had 243 and 241 regular files: all 241 retained files were byte-identical, including every runtime JavaScript entry, the manifest, worker, satellites and Skills. Only the two unexported `.d.ts` files disappeared. In a separate consumer fixture, the tarballs were extracted, connected only to their declared runtime dependencies from the lockfile install, and imported through the manifest and every public export; neither required a separately installed host-runtime and the two deep paths remained unexported. A separate registry-backed clean consumer install was blocked by DNS/cache availability; no real OpenClaw Gateway or production upgrade was started. GitHub CI remains separate. Revert the cleanup commit to restore the exact files and inventory; no migration or state repair.

## 8. Follow-up: shared prompt activation authority and reachability audit

Baseline: `3c9b30162` (includes #2886). This slice performs the end-to-end trace that section 7 explicitly deferred. It does not continue the broad barrel deletion experiment: the architecture-regression suite proved those barrels are intentional internal compatibility/contract surfaces, so they were restored and are classified as retained.

### Evidence method

The scratch scanner in `.tmp/architecture-audit/scan-architecture.mjs` enumerates git-tracked production sources, literal TypeScript import edges, package `main`/`exports`/`bin` entries and explicit dynamic entries. It is not a deletion proof by itself. Statically weak files were cross-checked against process spawning, URL-constructed module paths, OpenClaw/Codex/WorkBuddy registration, installer/update execution, Console process entry, package manifests, and architecture-regression contracts.

After adding the real Console production entry (`pd-console/src/server.ts`) and removing only the retired plugin-local reader, the scan reports 13 packages, 1,148 production source files, 4,146 literal production edges, 57 entries, 1,119 reachable files, 29 unreachable candidates, and 12 multi-node source SCCs. Before this follow-up the comparable scan had 1,149 files, 56 entries, 1,118 reachable files and 31 unreachable candidates; the entry correction and the single deletion are intentionally not conflated as one dependency-improvement claim.

### A/B/C/D ledger delta

| Class | Item | Evidence and decision |
|---|---|---|
| A | `packages/openclaw-plugin/src/core/runtime-prompt-activation-reader.ts` | **Retired.** It had zero production importers and zero package/manifest/bin/build entry evidence. `hooks/prompt.ts` states that PRI-1137 retired the plugin-local activation reader and that the shared runtime is the only ordinary Runtime principle authority, with no local fallback. The live path is `openclaw-plugin/src/index.ts` → `createOpenClawHostRuntime` → `host-runtime/src/active-principle-prompt.ts` → `handleBeforePromptBuild(..., activePrinciplePrompt)`. The deleted file was therefore a second, disconnected activation-reading implementation, not a low-frequency production path. |
| B | Prompt activation tests | **Merged onto the authoritative implementation rather than deleted.** The integration and triple-proof tests now call `readPromptActivationCandidates` from `@principles/host-runtime`; stale mocks of the removed module were removed. Owner/system-policy authority, deactivation, validation-state exclusion, malformed config warnings, restart persistence, real SQLite activation rows, real JSONL injection evidence, budget and rotation assertions remain executable. |
| C | `packages/codex-adapter/src/background-selection.ts` | **Retained.** Statically unreachable but dynamically spawned: `ingestion/adaptive-append-state.ts` resolves `../background-selection.js` with `import.meta.url` and spawns it detached with `windowsHide`. This is a real child-process entry. |
| C | `packages/pd-console/src/server.ts` | **Retained.** It is the packaged Console entry (`dist/server.js`) and explicitly starts the server; the scan now seeds it as a production entry. |
| C | Core store/internalization/correction/writer barrel modules | **Retained.** They looked like shallow unreferenced barrels in the first scan, but `architecture-regression.test.ts` contains explicit contract tests pinning their presence and export boundaries. They are intentional internal compatibility/module-boundary surfaces, not safe deletions. The experimental deletion was reverted before commit. |
| C/D | Console `update-links.ts` and `cli-smoke.ts` | **Retained pending proof.** They remain outside the current production Console path, but their tests encode PRI-711 update invariants. They must be migrated or disproved against the current bootstrap executor with an isolated N−1 → N fixture before retirement. |
| C | Installer/update bootstrap chain | **Retained.** `bootstrap-entry.ts`, `bootstrap-executor.ts` and `bootstrap-protocol.ts` are part of the installer/update execution boundary. Static graph reachability does not model release payload invocation or update-chain execution; ERR-137/ERR-197 make this a safety-critical boundary. |
| D | `create-principles-disciple` skill catalog/parity, channel promotion, data compatibility, release metadata publisher, rollback policy, update history | **Needs further validation.** Current incoming edges are test-only or within a statically disconnected update subgraph. Release tooling, update fixtures, payload layout and external invocation must be traced before any deletion. |
| D | `openclaw-plugin/src/core/bootstrap-rules.ts`, `hooks/prompt-presence-measure.mts`, Core `router-context-reconstruction.ts` | **Needs further validation.** They have no demonstrated production caller in this scan, but bootstrap, measurement/evidence and post-restart router verification paths can be registration- or consumer-mediated. No deletion was attempted. |

### Protected-core assessment

No production activation logic, approval semantics, evidence writing, RuleCode path, preregistration/freeze/scorer chain, ownership check, installer/write boundary, host registration, MCP/Skills contract, Service Host, Worker, or workspace isolation mechanism was removed. The only production source deletion is the disconnected duplicate reader. Runtime activation behavior continues to use the shared host-runtime implementation with `includeAuthority: true`; the tests still prove owner approval identity, system-policy fallback, deactivation rollback, validation gating and restart persistence.

### Verification in this slice

| Check | Result | Scope |
|---|---|---|
| `npm run typecheck --workspace @principles/core` | PASS | Core compile-time contract after the audit edits |
| `npm run build --workspace @principles/core` | PASS | Clean Core dist and dist hygiene |
| `npm run build --workspace @principles/host-runtime` | PASS | Shared runtime TypeScript build |
| `npm run build --workspace principles-disciple` | PASS | OpenClaw TypeScript build and dist hygiene; confirms the deleted module is not required for compile |
| `npm run build:production --workspace principles-disciple` | PASS | Production esbuild bundle, satellite purity, dependency budget, manifest/templates/skills artifact verification |
| OpenClaw `host-runtime-registration` + shared-host-runtime parity steps | PASS — 16/16 | Production hook registration and shared-runtime parity seam after removing the plugin-local reader |
| OpenClaw `runtime-prompt-activation.test.ts` + `runtime-prompt-triple-proof.test.ts` | PASS — 87/87 | Shared activation candidate authority, validation/deactivation/restart persistence, real SQLite/event-log triple proof, prompt injection, adaptive path, budget/rotation/evidence behavior |
| OpenClaw `prompt-intent-injection`, `prompt-golden`, `core-principles-injection`, `core-anti-growth` | PASS — 26/26 | Stale-mock removal, prompt integration fixtures, and plugin-core inventory guard |
| Core `pitask-metadata.test.ts` | PASS as part of the targeted Core run | PI task metadata persistence/hydration; internalization barrel restored after regression evidence |
| Core `architecture-regression.test.ts` | PASS — 316/316 | Plugin-core inventory count, retained barrel contracts, architecture guards and historical layout expectations |
| `npx eslint src/runtime/__tests__/architecture-regression.test.ts` in Core | PASS — 0 findings | The edited architecture-guard file itself |
| `npm run lint --workspace principles-disciple` | PASS — 0 errors, 5 pre-existing warnings | OpenClaw production-source lint after deleting the module |
| `npm run lint --workspace @principles/core` | FAIL — pre-existing unrelated lint debt | The package-wide Core lint currently reports 24 errors/75 warnings in files outside this diff; the edited Core file is clean. This is recorded honestly and not represented as a green full-package lint. |

Not run: full `verify:merge`, full workspace test matrix, real OpenClaw/Codex/WorkBuddy host processes, production install, online update, external-model paths, or browser E2E. Those are not claimed. Local Node in this environment may differ from CI; CI remains an independent signal.

### Rollback

Revert this follow-up commit. No schema, configuration, persisted-state, release-manifest, public-package-export, host-registration or dependency-edge migration is required. The retired reader can be restored byte-for-byte from git if review disproves the evidence; the migrated tests should still be preferred because they exercise the live shared authority.

## 9. Follow-up: second-pass unreachable-candidate audit

Baseline: `0e015f674` (includes #2884). This pass re-examined every remaining statically unreachable candidate from the section-8 scan with string-level evidence across all git-tracked files, npm scripts, esbuild entries, release tooling and inventory guards.

| Class | Item | Evidence and decision |
|---|---|---|
| A | `packages/openclaw-plugin/src/hooks/prompt-presence-measure.mts` | **Retired.** One-off PRI-1150 measurement harness. Its own header states the numbers are machine-dependent and were recorded in the PR that produced them. Zero importers, zero npm-script/esbuild/manifest/CI references, the only `.mts` in any production `src/`, and no inventory guard covers it. Nothing runs it, so it cannot function as regression protection; per §2A.3 ephemeral measurement evidence belongs in the PR, and git history preserves the harness if re-measurement is ever needed. |
| C | `openclaw-plugin/src/core/bootstrap-rules.ts` | **Retained.** Real tooling entry: esbuild entry `core/bootstrap-rules` (`esbuild.config.js:89`), npm script `bootstrap-rules` → `scripts/bootstrap-rules.mjs` imports `dist/core/bootstrap-rules.js`, listed as maintainer script in `bundle-plugin.mjs`. The scanner simply could not see esbuild entries. |
| C | Installer `channel-promotion.ts`, `data-compatibility.ts`, `release-metadata-publisher.ts`, `rollback-policy.ts`, `update-history.ts`, `bootstrap-protocol.ts` | **Retained.** All are imported by `packages/create-principles-disciple/scripts/release-manager-payload.mjs` (plus `generate-trust-root.mjs` / `publish-release-metadata.mjs` for the publisher) — the release-manager payload assembly tooling. `update-history` is additionally consumed by live Console routes (`server/routes/update-history.ts`, `update.ts`). Static src-graph reachability does not model release `.mjs` tooling. |
| C | `skill-catalog.ts` + `skill-delivery-parity.ts` + `skill-catalog.json` | **Retained.** Although production callers are test-only, the cross-host parity test is a live guard enforcing the Owner's skill-delivery invariant (active skills must ship to every host; retired skills to none; non-retirable skills can never retire). Deleting the guard logic would weaken governance. A future relocation to test-support is a cosmetic option, not a correctness cleanup. |
| C | Core `router-context-reconstruction.ts` | **Retained.** Single export consumed by the restart-recovery integration test that proves persisted router evidence can be reconstructed by a new process and pass full `verifyRouterContextReceipt` (SPEC-PD-RULE-ASSOCIATION-005). This is evidence-chain verification machinery inside the protected Report/Scorer evidence scope — exactly the category the Owner instructed not to delete on low-reference evidence. |
| C | `pd-cli` demo/samples modules, `story-a-demo.ts`, `experiment-workspace-guard.ts` | **Retained, out of scope.** Names match measure/bench/demo heuristics but they are deliberate product surfaces (demo commands, sample review) or live guards; no orphan evidence. |

**Result of this pass:** one deletion (`prompt-presence-measure.mts`). Everything else that survived the first two pruning rounds now has affirmative retain evidence — dynamic spawn, esbuild/script entry, release tooling, live guard logic, or protected evidence-chain scope. The unreachable-candidate list is no longer a source of high-confidence deletion candidates; further reduction would require behavioral rewrites, not retirement of dead code.

### Verification in this slice

| Check | Result | Scope |
|---|---|---|
| `npm run build --workspace principles-disciple` | PASS | OpenClaw TypeScript build + dist hygiene after deleting the only `.mts` file |
| OpenClaw `prompt-presence-registry` + `prompt-presence-lite` + `core-anti-growth` | PASS — 33/33 | Presence registry/lite consumers untouched; no test referenced the deleted harness; inventory guard green |

Rollback: revert the slice commit; the harness is byte-recoverable from git history in any case.

---

## 10. Round 3 — Console update-pipeline orphans retired after architectural proof (2026-12-03, this branch)

### 10.1 Retired modules

| File | Prior role | Evidence class |
| --- | --- | --- |
| `packages/pd-console/src/server/utils/update-links.ts` | PRI-711 data-driven `file:` link derivation for the old full-update pipeline | A — retired |
| `packages/pd-console/src/server/utils/cli-smoke.ts` | PRI-711 post-apply CLI smoke for the old full-update pipeline | A — retired |
| `packages/pd-console/tests/server/utils/update-links.test.ts` | orphan-only coverage of the module | retired with the module |
| `packages/pd-console/tests/integration/update-links-codex-adapter.test.ts` | orphan-only integration coverage (1.231.2 codex-adapter signature) | retired with the module |
| `packages/pd-console/tests/integration/cli-smoke.test.ts` | orphan-only real-subprocess coverage | retired with the module |

### 10.2 Why the failure mode no longer exists

The modules protected against one specific failure mode of the RETIRED update architecture: the deployed console performed full updates with update logic baked into its own dist — one generation behind — swapping component dists WITHOUT npm install, so a newly introduced internal `file:` dependency produced missing `node_modules` links and a bricked CLI (PRI-561, 2026-08-29 install-layout gap, PRI-711 / 1.231.2 codex-adapter).

The current architecture (PRI-698 / ADR-0024) eliminates every element of that failure mode:

1. Updates apply a TUF-signed **self-contained release asset**; `release-asset-manifest.ts` verifies the whole payload digest file-by-file and **forbids symlinks** — there are no `file:` links to derive or maintain.
2. Deployment is performed by **installer re-run** (real install logic), orchestrated by ReleaseManager as one journaled transaction — not by generation-lagged component copying.
3. The bootstrap executor is deployed fresh per release, so the updater is never one generation behind the payload it installs.
4. `selectReleaseAsset` refuses platform/arch/node-ABI mismatches before any mutation.

Both modules had **zero production callers** since `4bb835813` retired the console updater — the only references were the three orphan tests, which exercise the modules in isolation, not any live update path (verified by repo-wide string search for `update-links`, `cli-smoke`, `collectFileDepLinkSpecs`, `runPostUpdateCliSmoke`). Per ERR-024 an unwired validator protects nothing; keeping them produced false confidence in a protection that was never executed.

If post-apply health verification is desired for the new pipeline, that is a NEW feature to wire into ReleaseManager/apply-payload — recorded as a follow-up candidate, not a reason to keep orphaned code.

### 10.3 Verification for round 3

| Check | Result | Note |
| --- | --- | --- |
| `@principles/core` build | PASS | rebuilt after rebase (see 10.4) |
| `@principles/host-runtime` build | PASS | rebuilt after rebase |
| `@principles/pd-console` build incl. dist hygiene | PASS | 0 errors |
| Console `update-history` route + `tests/server/utils` suite | PASS — 50/50 (5 files) | confirms no collateral coupling |

### 10.4 Process note — stale dist after rebase (ERR-166 instance)

The first console build after the rebase failed in `src/server/routes/config.ts` (`CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST` missing) — NOT caused by this deletion: host-runtime dist had been built before the rebase onto `0e015f674` (#2884 consent ingestion). Rebuilding core → host-runtime → console in dependency order resolved it. Recorded as a live instance of the stale-dist verification hazard.

---

## 11. Round 4 — Installer update decision modules: disconnected-flow finding, NOT deleted (2026-12-03, this branch)

### 11.1 Scanner correction

Re-running the updated scanner shows the round-2/3 "unreachable" list is now fully explained: `demo-story-a`, `samples*`, `experiment-workspace-guard` were stale-scan false positives — all are statically imported by live entries (`pd-cli/src/program.ts`, `openclaw-plugin/src/index.ts`, and seven production files respectively). The Console onboarding UI also references the demo chain. All are LIVE; no action.

### 11.2 The remaining prod=0 cluster is a wiring gap, not dead code

Four SPEC-designed update decision modules in `create-principles-disciple/src/update/` have zero production importers, zero `.mjs` runtime consumers, and test-only usage. **CORRECTED in §11.5: they are NOT payload entries — the script lists them as deliberate exclusions.** (Round 4 originally misread them as entries:)

| Module | Export | Production reality |
| --- | --- | --- |
| `update-history.ts` | appends to `<pdHome>/logs/history.jsonl` | **never invoked** in production. **RETRACTED in §11.5**: the round-4 claims of a permanently empty Console history and disconnected stores were wrong — the Console history works via journal reconciliation. The smaller `pd version` null-reading gap stands. |
| `data-compatibility.ts` | `evaluateDataCompatibility` (SPEC §10) | release-manager.ts implements the compatibility preflight INLINE (PRI-853 "live-run fix", `parseProductVersion`/`compareProductVersions` on `dataSchemaForwardReadableFrom`) instead of calling the SPEC module. Parallel implementations. |
| `rollback-policy.ts` | `decideHostCoordination` | **no host-coordination rollback decision exists anywhere in production** — neither wired nor inlined. Potential protection gap. |
| `channel-promotion.ts` | `planChannelPromotion` | no release script or production path consumes it. SPEC artifact, never wired. |

Historical evidence: production wiring existed in `e26c97bdb` (transactional release system) and was removed around `4bb835813` (legacy updater retirement, which gutted 2424 lines of the Console update route).

### 11.3 Why these are class-D, not deletions

Two coherent but mutually exclusive resolutions exist, both with product/safety impact on the installer boundary (ERR-137 area):

1. **Wire them** (P2.1 Connection-Before-Creation): connect ReleaseManager to the tested decision modules and unify the two history stores — the Console history page and `pd version` report would start working, and host-coordination rollback protection would exist for the first time.
2. **Retire them**: if update-history visibility and host-coordination rollback are out of MVP scope, delete the modules + the Console read surface + the version-report reader + the payload bundle entries together.

The choice is an Owner product decision (mvp-q-2 how-observed), not an agent judgment call. Deleting the carefully tested SPEC decision logic would destroy the design assets needed for option 1; wiring them autonomously would expand scope and change update-pipeline safety behavior. **Recorded, not touched.** The same applies to `release-metadata-publisher.ts` being LIVE (dynamically imported by `publish-release-metadata.mjs` line 239) — confirmed retained.

### 11.4 Action items for the Owner/maintainer

- Decide wire-vs-retire for the four modules above; either resolution should also update `release-manager-payload.mjs` bundle entries.
- If wiring: pick ONE history store (the workspace-local JSON the Console reads, or the pdHome JSONL the CLI reads) and make writer/reader agree.
- If retiring: the Console UpdatePage history section and the `pd version` history reading are the coupled surfaces to remove in the same change.


### 11.5 Independent-review corrections (2026-12-03, codex CLI cross-examination)

Three independent read-only reviews (codex CLI, prompted to hunt counter-evidence) re-examined every round-4 claim. Two statements above are **wrong** and are retracted:

1. **"Console UpdatePage history permanently empty" — RETRACTED.** The reviewer inspected the Owner machine's real installation and found 5 live history rows (4 reconciled from transaction journals, matching `confirmed` journals by transactionId) served with HTTP 200 by the installed handler. The chain is fully wired: `appendUpdateHistory` is called by the live update route for refusal/failure branches; `reconcileUpdateHistoryFromJournals` runs at Console startup (`server/index.ts:378`) deriving rows from the same `<pdHome>/transactions/` the ReleaseManager writes; real transaction ids pass the domain filter; the UI renders `/api/update/history`. Known limitation: a transaction terminating after the current Console start only appears at the next startup reconcile.
2. **"modules bundled into the release-manager payload as entries" — RETRACTED.** `release-manager-payload.mjs:43-51` lists them in the EXCLUSION set — the bundler fails the build if they enter the payload closure. They are deliberately kept OUT of the executor payload, not shipped in it.

Nuanced verdicts on the remaining claims:

- **`pd version` lastTransaction**: confirmed no production writer of `<pdHome>/logs/history.jsonl` exists, so the field is null in practice. Impact is smaller than stated: the default text output of `pd version` does not even render lastTransaction — only `--json` exposes it. Journals can answer "last update" but with a coverage caveat: refusals/failures BEFORE the transaction opens leave no journal.
- **`rollback-policy.ts`**: the "protection entirely absent" claim was overstated. Deployment-level rollback DOES exist in production (installer restores runtime + OpenClaw extension from backup, Gateway restart in finally, WorkBuddy plugin-cache/registry restore, console handover rejoin). What is genuinely missing is only the SPEC module's specific layer: cross-host handshake coordination, unified revert-to-last-confirmed, and at-most-once auto-rollback circuit breaking.
- **`data-compatibility.ts`**: not a careless duplicate. Git history shows the module was wired into `apply()` (e0bc71a63) and then deliberately replaced the SAME DAY (509fda79b) by the active-version inline logic (PRI-853 live-run fix). The inline version is the intentional survivor; their input semantics diverge (module: previous release metadata, null passes; inline: active.json version, missing record refuses).
- **`channel-promotion.ts`**: confirmed never wired, but current CI already advances signed channel pointers via `buildReleasePublication` with each full release. The independent promote-without-rebuild flow is a commercial-SPEC future feature (SPEC §13/§18.8), not required by ADR-0023/0024 — a future product decision, not a current gap.

Revised assessment: the four modules are closer to *superseded or premature design assets* than *missing wiring*. Wire-vs-retire remains an Owner decision, but the evidence no longer supports treating their absence as a live defect except for the rollback-coordination layer.

---

## 12. Round 5 — `pd version` lastTransaction wired to the journal truth (2026-12-03, this branch)

Owner decision after the §11.5 corrections: implement only the small fix — make `pd version` report the last update. The rollback-coordination layer and module retirements stay open.

### 12.1 Change

`packages/pd-cli/src/services/version-report.ts`: `readLastTransaction` now derives the last update transaction from the ReleaseManager transaction journals under `<pdHome>/transactions/` — the same durable fact stream the Console history reconciles from (ADR-0024, P4 one-truth) — instead of reading `logs/history.jsonl`, which no production path ever wrote. Derivation: scan update-domain journals (`^update-[0-9]+-[a-z0-9]{8}$`, mirroring the owning contract in release-manager.ts; restated locally because pd-cli must not depend on the installer graph), select latest by first-line fact time, map terminal state in the Console vocabulary (confirmed→update/succeeded, rolled_back→rollback/succeeded, failed→failure/failed, refused→refusal/refused), non-terminal→`incomplete` (honest interruption signal for a diagnostic command). Torn final lines are tolerated — a crash mid-append is a normal journal artifact, not corruption. Honest limit documented in the code: pre-transaction refusals leave no journal and stay invisible.

### 12.2 Verification

| Check | Result |
| --- | --- |
| `version.test.ts` — migrated fixtures + new derivation coverage (mapping ×3, incomplete, torn-line tolerance, domain filter, fact-time ordering) | PASS 22/22 |
| pd-cli `tsc` typecheck + build + dist hygiene | PASS |
| ESLint both modified files | 0 findings |
| **Real-machine end-to-end**: repo-built `pd version --json` against the Owner\x27s live `~/.pd` | `lastTransaction = update-1795879572620-06fbd44a / update / succeeded` — cross-validated: that journal exists, is the newest of 64, first line `planned` 2026-11-28T15:26Z, terminal `confirmed` |

Not run: full workspace matrix, real update E2E. CI remains the independent signal.

### 12.3 Rollback

Revert this round\x27s commit; the previous behavior is a null `lastTransaction` — no data or state migration involved either way.

---

## 13. Round 6 — Superseded update decision modules retired (2026-12-03, this branch)

Owner-approved retirement after the independent-review evidence (§11.5) and a dedicated deletion-safety investigation. `rollback-policy.ts` stays untouched pending a separate Owner decision on the coordination-protection feature.

### 13.1 Retired

| File | Retirement evidence |
| --- | --- |
| `src/update/channel-promotion.ts` + `tests/channel-promotion.test.ts` | Never wired anywhere; CI already advances signed channel pointers via `buildReleasePublication` with every release; independent promote-without-rebuild is a commercial-SPEC future feature. Recoverable from git history if ever needed. |
| `src/update/update-history.ts` (SPEC §12 stream) | Superseded by the ADR-0024 journal-truth architecture: Console history reconciles from transaction journals (verified alive on the Owner machine), and `pd version` now derives from the same journals (§12). The stream was never written by any production path. |
| `src/update/data-compatibility.ts` | Wired into `apply()` on 2026-09-19 (e0bc71a63) and deliberately replaced the same day (509fda79b) by the active-version inline logic — the maintainer\x27s intentional survivor. The inline implementation keeps its own production-path coverage in `release-manager-apply.test.ts` / `release-upgrade-gate.test.ts`. |

### 13.2 Coupled test surgery (PRI-738 precedent: unwired-module scenarios retire with the module)

- `tests/rollback-policy.test.ts`: removed the `data compatibility window` describe block (it tested the deleted module directly) and the import; the rollback-policy tests themselves are untouched.
- `tests/bdd/update-system.steps.ts`: removed the dead `readHistoryEvents` import and the direction-classification steps exercising the deleted module.
- `docs/specs/features/update/commercial-update-system.feature`: removed the `@update-history` scenario testing the deleted module\x27s phantom behavior (same pattern as PRI-738 removing the unwired-migrator scenarios).

### 13.3 Why production cannot break

- Zero production importers across the monorepo, verified by the architecture scanner AND repo-wide string search AND re-verified after deletion (no stale references).
- `release-manager-payload.mjs` lists all three in `RELEASE_MANAGER_KNOWN_ORPHANS` — deliberate payload-trim guards from the 2026-11-02 baseline audit; the modules never shipped in the executor payload. The orphan entries stay in place deliberately: they remain cheap resurrection guards costing nothing.
- The bootstrap executor\x27s protocol ops (ping/inspect/check/apply) never reach them — verified in the independent review.

### 13.4 Verification

| Check | Result |
| --- | --- |
| create-principles-disciple build (tsc) | PASS |
| typecheck:tests (tsc -p tsconfig.tests.json) | PASS, clean |
| tests/rollback-policy.test.ts (post-surgery) | 6/6 PASS |
| tests/release-manager-payload-closure.test.ts | 6/6 PASS |
| tests/bdd/update-system.steps.ts | 9/10 PASS — the single failure (apply refuses with update_workspace_unresolved instead of metadata_refresh_failed) is pre-existing and environment-dependent: a stash experiment reproduced the identical failure on the unmodified baseline, so it is unrelated to this round |
| repo-wide stale-reference scan after deletion | no stale production refs |
| create-principles-disciple broad vitest suite (test:fast) | see PR body |

### 13.4a Pre-existing failure disclosure

The BDD apply-refusal-ordering failure predates this branch: in this workspace the apply path refuses at workspace resolution before metadata refresh is ever reached. It was reproduced byte-identically with all of this round's changes stashed away. It is recorded here so the red test is not misattributed to the retirement; fixing the environment-dependent workspace-resolution ordering is out of scope (P3).

### 13.5 Rollback

`git revert` this round\x27s commit restores every file byte-identically; no state, schema, or runtime migration is involved since nothing in production ever executed these modules.

## 14. Round 7 — rollback-policy.ts retired with explicit Owner decision (2026-12-04, this branch)

The last surviving SPEC update decision module. In round 6 it was deliberately retained because deletion-vs-wiring was an open Owner product decision. The Owner has now decided: **retire it**. The basic failure recovery in production (installer restores runtime/plugin from backup, gateway restarts, WorkBuddy self-recovery — verified in the independent review) remains the active protection; the coordinated cross-host rollback layer was never wired into any production path and is recoverable from git history if the feature is ever approved as new work.

### 14.1 Retired

| File | Evidence |
| --- | --- |
| `src/update/rollback-policy.ts` | Never wired into any production path since creation; no inline equivalent exists because the coordination feature itself does not exist in production. Zero production importers re-verified after deletion. |
| `tests/rollback-policy.test.ts` | Dedicated test file exercising only the deleted module. |
| 3 BDD scenarios (`@update-rollback-once`, `@update-rollback-breaker`, `@update-rollback-environmental`) + their step definitions + the `hostObservation` helper | PRI-738 precedent: unwired-module scenarios retire with the module. They exercised the decision logic in isolation, never a production path. |

### 14.2 Coupled adjustment — payload closure probe retargeted

`tests/release-manager-payload-closure.test.ts` used `rollback-policy.js` as the example orphan in its resurrection-guard probe. The probe now uses `release-metadata-publisher.js` — an orphan that still exists in dist — so the test continues to exercise the orphan-guard mechanism itself (file resolves, closure grows, guard throws) rather than passing incidentally through the missing-module error. The `RELEASE_MANAGER_KNOWN_ORPHANS` entry for `dist/update/rollback-policy.js` stays deliberately, same as round 6: a zero-cost resurrection guard.

### 14.3 Verification

| Check | Result |
| --- | --- |
| Symbol scan for decideHostCoordination / rollback-policy across packages/ | zero references except the deliberate payload guard entry |
| create-principles-disciple build (tsc) | PASS |
| typecheck:tests | PASS, clean |
| tests/bdd/update-system.steps.ts | 6/7 PASS — the single failure is the same pre-existing environment-dependent refusal-ordering scenario already twice reproduced on the unmodified baseline |
| tests/release-manager-payload-closure.test.ts | 6/6 PASS incl. the retargeted probe |

### 14.4 Rollback

`git revert` this round's commit restores everything byte-identically. If the cross-host coordination protection is ever wanted, it should be specified and wired as a new feature — the retired module remains available in git history as a design reference.

