# LATEST_SOURCE_ALIGNMENT — 最新源码与官网对齐核查

Task: `TASK-PD-VIDEO-PREPRODUCTION-CLOSEOUT-002`
Generated: 2026-11-13
Purpose: 在继续剪辑与补录之前，把素材包依据的**实现事实**与**对外表述**重新钉到最新 `origin/main` 上，并列出必须废弃或重录的历史画面。

> 本文件只记录核查结果与出处。任何"旧 SPEC 说已经实现"的推断都不得替代此处列出的代码证据。

## 1. 基线

| 项 | 值 |
| --- | --- |
| 核查时间 | 2026-11-13 |
| 本地 `main` HEAD | `3bb941adecccede0316e45c84168c7c89eea7929` |
| `origin/main` HEAD | `8582e5dde27a582c63f3ad6804675a84c0d0c11e`（`git fetch origin` 后重新读取） |
| 本地 main 与 origin/main 差距 | `3bb941a` 落后 12 个提交 |
| 运行用干净 Worktree | `D:\Code\_worktrees\principles\CLOSE-002-video-closeout`（branch `ai/CLOSE-002-video-closeout`，base = `8582e5dd`） |
| 主工作区状态 | 存在与本任务无关的未提交改动；**未执行** pull / reset / rebase / clean |

已合并且直接影响素材的相关 PR：

| PR | 标题 | 合并时间 | 对本任务的影响 |
| --- | --- | --- | --- |
| #2613 | `feat(pd-console): remove token auth, gate governance on Owner identity` | 2026-11-13 06:12 | Console 不再有 token 登录页；治理动作改为按 Owner 身份授权。所有旧"token 登录"画面作废 |
| #2614 | `fix(experiment): P0 isolation + P1 signal/identity remediation` | 2026-11-13 11:00 | 实验隔离路径与身份链路被修正；补录必须使用隔离根目录 |
| #2616 | `fix(pd-console): 今天入口无当天会话时开始判断，修复「继续判断」静默无响应` | 2026-11-13 08:51 | `/focus`（今天）在无当天会话时改为"开始判断"，旧版空状态截图不再准确 |

## 2. 实现事实（代码依据）

| 事实 | 代码/文档依据 | 结论 | 视频可用性 |
| --- | --- | --- | --- |
| Console 已移除 token 认证 | `packages/pd-console/src/ui/App.tsx`：`/login` → `<Navigate to="/focus" replace />`；`AuthenticatedShell` 只负责布局，不含鉴权 | 录屏**不得**再出现登录/Token 界面 | 可用（直接进入 `/focus`） |
| 治理动作按 Owner 身份授权 | `packages/pd-console/src/server/index.ts`：`resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir())`，`principal.kind = 'configured_owner'`，`authentication.method = 'local_owner_session'` | 审批必须来自已注册 Owner 身份；不得靠关闭校验"造成功" | 可用（在隔离根目录注册 Owner） |
| Owner 身份来源 | `packages/principles-core/src/runtime/owner-identity.ts`：`PD_OWNER_ID` + `PD_OWNER_CREDENTIAL_ID`（最高）→ `<home>/.pd/owner.json`；实验模式下 home 为实验根目录 | 隔离环境注册是受支持路径，不触碰 `~/.pd` | 可用 |
| `principle_receipt_self_report` 默认关闭 | `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts:375`：`enabled: false`，`since: '2026-08-16'` | attempt3 的 `📌` 行是**实验性自述**，不能代表默认安装 | 仅限"实验性自述机制"说明 |
| Console 路由 | `packages/pd-console/src/ui/App.tsx:186-218` | `/focus` `/workbench` `/pain` `/principles` `/principles/core` `/principles/:id` `/activation` `/debt` `/ingestion-status` `/examiner` `/examiner/configure` `/examiner/studies/:id` `/control-center` `/settings` `/update` `/report-problem` `/failed-tasks` `/intent` | 只能按此列表录制 |
| `/focus` 是"今天"入口，`/workbench` 是完整工作台 | `App.tsx:188-193` 注释（B2） | 历史截图里把 `/focus` 当成能力总览的表述需修正 | 可用 |
| 治理通道分四类 | `docs/audit/governance-runtime-map.md`：Prompt Channel（软）、Runtime Hook / RuleHost（硬）、Codex Host Channel（软+硬）、`defer_archive`（无运行时行为） | 讲解治理时必须说明"软/硬"区别，不能笼统说"拦截" | 可用（需准确旁白） |
| 产品定位（对外） | `docs/product/PRODUCT_IDENTITY.md:17-22`：`Principles Disciple is an AI Agent Governance System.`；技术定位 `Agent Governance Runtime` | 中文统一为「AI Agent 行为治理系统」 | 可用 |
| 产品边界 | 同上 `:35-49`：PD 不拥有任务执行、通用记忆、工具重试、无 Owner 的价值决策 | 视频不得宣称 PD 会"自动记住一切"或"自动修复" | 禁止类表述见 §5 |

## 3. 官网中文表述（对外文案基线）

| 位置 | 现有中文 | 用途 |
| --- | --- | --- |
| `packages/website/zh/index.md` frontmatter title | `Principles Disciple \| 让纠正变成 Agent 的下一次行为` | 中文主标题候选 |
| 同文件 description | 「PD 是一个 AI Agent 行为治理系统，以行为治理运行时（Agent Governance Runtime）的方式工作——把对 Agent 的反复纠正沉淀为经 Owner 审批、可审查、可回滚的行为原则，并通过多个治理通道应用。」 | 旁白与章节卡的事实边界 |
| `packages/website/zh/install.md` | title `安装 Principles Disciple`，正文 `<InstallGuide />` | 安装章节与旁白必须与组件内步骤一致 |
| `packages/website/.vitepress/theme/components/InstallGuide.vue` | 中文步骤：选择宿主 → 一键安装（`npx create-principles-disciple`）→ `openclaw gateway --force` → `pd console` → 健康检查 | 安装章节只能讲这些步骤 |

> 中文首页使用「AI Agent 行为治理系统」，与 PRODUCT_IDENTITY 的 Public Category 一致，可直接采用。视频里英文 `AI Agent Governance System` 必须改为中文。

## 4. 需要废弃或重新录制的历史画面

| 资产 | 问题 | 处理 |
| --- | --- | --- |
| `03-console/screenshots/` 中 53 张历史截图 | 早于 #2613 的登录/权限形态；部分为旧版页面结构 | **不得进入中文主片**；仅作历史参考，需标注版本 |
| 任何含 Token / 登录页的 Console 画面 | 认证已移除，画面已不存在 | 废弃 |
| `03-console/recordings/*.mp4`（5×15s） | 旧版 Console + 空状态；部分为静态 hold | 降级为 PREVIEW，不进入主片 |
| `09-sample-output/` 英文章节卡与样片 | 英文副标题、英文标题，与"简体中文主片"冲突 | 保留为历史素材，中文版另出 |
| `console/class2-owner-approved.mp4` 的"Owner 亲自点击"表述 | 源元数据 `not_owner_clicked: true` | 表述改为"经 Owner 授权，由自动化执行器在隔离演示环境完成审批" |
| `console/class2-activation-live.mp4` 若被标为"规则拦截" | 该页只展示提示词通道的激活状态 | 标注为"原则激活状态"，不得标注为 RuleHost 阻断 |
| `10-e2e-edited/` 中"六条"的旧描述 | 实际七条 | 已改为七条 |

## 5. 视频允许与禁止使用的产品声明

允许（须带限定语）：

- PD 把行为证据整理为可审查、可回滚的原则建议，由 Owner 决定是否采用。
- 原则可通过提示词通道（软治理）与运行时钩子/RuleHost（硬治理）等通道应用。
- Activation 页面可以展示"已激活几条原则、注入状态、可停用"。
- 本素材包记录了**一次**真实宿主回合；其中 `📌` 行是实验性自述（flag 默认关闭）。

禁止：

- PD 自动记住所有纠正；每次错误都会自动形成原则。
- PD 已证明减少某个百分比的错误；Examiner 已证明长期行为改善。
- PD 修改了基础模型权重。
- 所有规则默认阻断危险操作（RuleHost 有明确边界，且多数场景默认 observe）。
- Agent 自述原则被应用即证明行为改变。
- 默认安装即会在宿主里出现 `📌 应用了你的原则` 行。

## 6. 发现的不一致与解决结果

| # | 不一致 | 处理 | 状态 |
| --- | --- | --- | --- |
| A1 | `10-e2e-edited/INDEX.md` 有两处写"六条"，实际七条成品/七条源片 | 改为七条 | 已修正 |
| A2 | `PREPRODUCTION_REPORT.md` 写 260 files / 47.2 MiB | 改为 Manifest 实数：357 条目 / 359 文件 / 61.46 MiB / READY 356 | 已修正 |
| A3 | `class3-*.json` 的 `video.path` 指向 0 字节旧文件名 | 在衍生索引中给出实际文件名 + SHA-256；不改原始 JSON | 已说明 |
| A4 | `has_star_line` 被当作"有无原则提示"的判据 | 明确为历史字段（对应 `★`），不得用于判断 `📌` 行 | 已说明 |
| A5 | 审批片段被表述为 Owner 亲自点击 | 改为授权 + 自动化执行器 | 已修正 |
| A6 | Activation 片段可能被当作 RuleHost 阻断 | 增加"提示词通道激活状态"标签 | 已修正 |
| A7 | 旧 Console 截图含已移除的认证界面 | 标记为历史素材，禁入主片 | 已记录 |
| A8 | 中文首页与英文 Public Category 措辞不一致 | 中文统一「AI Agent 行为治理系统」 | 已对齐 |
