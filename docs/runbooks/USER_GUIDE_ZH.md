# Principles Disciple 用户操作手册

这份手册只写当前版本里真正需要用到的操作，不讲过时设计。版本号以安装包的 `package.json` 为准，本文不再标注固定版本。

## 这个系统现在负责什么

当前系统主要做两件事：

1. 在智能体执行任务时保护工作区。
2. 把反复出现的错误沉淀成原则、实现和回放评估结果，逐步内化成更稳定的行为。

你不需要理解全部架构，日常只要掌握下面这些命令。

### 原则生命周期

原则有四种状态：

| 状态 | 含义 |
|------|------|
| `candidate` | 新提案，尚未审核 |
| `probation` | 试用期 / 影子模式——已激活但仍在监控副作用 |
| `active` | 正式生效 |
| `archived` | 已归档，不再生效 |

## 开始之前：先给 PD 一个 LLM

PD 的内部智能体——diagnostician、dreamer、scribe、artificer、signal collector——用**您自己的** provider 账号发起 LLM 调用。PD 不带密钥，也不保存密钥值。

能不能跑起来，取决于 `<workspace>/.pd/config.yaml` 里 `pd.default` 这三个字段：

```yaml
runtimeProfiles:
  pd.default:
    type: pi-ai
    provider: anthropic            # 安装器接受 openai | anthropic | deepseek
    model: claude-3-5-haiku-latest
    apiKeyEnv: ANTHROPIC_API_KEY   # 存放密钥的环境变量“名字”，不是密钥
    # 可选的结构化输出路径。缺省时保持历史默认 tool_call_first。
    # 支持值：tool_call_first、json_mode_first、free_form_only。
    # 如果 provider 不能可靠遵守 tool_choice、但支持 OpenAI 兼容 JSON-schema 模式，
    # 可设为 json_mode_first。
    # outputPathStrategy: json_mode_first
```

也可以在安装时就指定：

```bash
npx create-principles-disciple --yes --provider anthropic --api-key-env ANTHROPIC_API_KEY
```

或者之后在控制台里设置：`pd console open --workspace "<路径>"` → 控制中心 → 运行时配置。

**跳过这一步会怎样**：痛苦信号照样捕捉、照样留存，但诊断不会运行，也不会提出任何原则。`pd config doctor --workspace "<路径>"` 会报 `needs_setup` 并点名将缺的字段；控制中心会把这一节标成「需配置」。

## 日常入口

在终端检查工作区健康或打开 Console。将占位符换成已核实的绝对工作区路径：

```bash
pd health --workspace "<path>" --json
pd console open --workspace "<path>"
```

需要在当前 OpenClaw 会话登记修正时，先取得 Owner 明确授权，再使用 `pd-pain-signal` Skill 和已配置、绑定当前会话的 MCP 工具 `pd_submit_pain`。工具不可用就如实说明，不要猜测会话、不改用其他写入路径冒充成功。对已经结束的会话，只有操作员可以按 Skill 文档处理已核实的会话；该 CLI 恢复流程不是锚点式 MCP 提交。

### 从旧 OpenClaw 命令迁移

| 过去要做的事 | 现行入口 |
| --- | --- |
| 查看状态或重置摩擦值 | 用 `pd health` 检查健康；旧的摩擦值重置没有替代操作。 |
| 在聊天里报告 Pain | 使用上面的会话绑定 MCP 工具；在 PD Console 查结果。 |
| 管理上下文和焦点 | 参照 [Principle Context 指南](../../packages/website/zh/docs/principle-context.md)，由 Owner 手工编辑已核实的 `CURRENT_FOCUS.md`。 |
| 样本、导出、原则和实现操作 | 在 PD Console 查看证据、处理待审的 Owner 决定，或通过可用控件管理现有激活。旧命令并无一一对应替代，不应假定旧实现或回放流程仍存在。 |

OpenClaw 插件不再注册聊天斜杠命令。见[现行入口](../../packages/website/zh/docs/slash-commands.md)。

## 如何理解内化路线建议

内化路线建议长这样：

- `prompt`
- `code_tool_hook` (RuleHost)
- `defer_archive`

它们的含义是：

- `prompt`：这个原则更适合先通过提示词 / SOP / 工作流来内化
- `code_tool_hook` (RuleHost)：这个原则更确定、风险更高，适合变成 code implementation
- `defer_archive`：当前证据还不够，先不要强行内化

这些只是建议，不会自动执行。

## 常见问题

### 安装或工作区看起来不健康

先运行 `pd health --workspace "<path>" --json`。用 `pd config doctor --workspace "<path>"` 检查配置前置条件；具体任务或决定到该工作区的 Console 核查。

### 治理变更还在等待评审

在 Console 打开相应项目，核对证据、判定和可用的 Owner 操作。缺少证据或没有相应操作时，不直接修改激活状态。

### 「痛苦信号一直在收，却从不提出原则」

这基本都是 LLM 运行时配置的问题，不是链路坏了。诊断和提出原则是用您自己的 provider 账号发起的 LLM 调用；`provider`、`model` 或 `apiKeyEnv` 缺任何一个，智能体就会停在 `needs_setup` 不再往下走。先跑 `pd config doctor --workspace "<路径>"`，它会点名将缺的字段；补齐办法见本手册开头的「开始之前：先给 PD 一个 LLM」一节。

## 使用 Examiner 评估一个原则

### Examiner 是做什么的

Examiner 是控制台里评估「某一条原则到底有没有产生行为效果」的地方。它把一条原则放进一组固定的对照用例里，跑一遍研究流程，再给出一份报告。

它评估的对象始终是**一条具体的 Principle**（通过 principle id 选定），不是整个原则库、也不是某次任务。

### 它和「查看原则详情」的区别

| | 原则详情 | Examiner |
|---|---|---|
| 回答的问题 | 这条原则写了什么、现在是什么状态 | 这条原则被注入后，行为是否真的改变 |
| 数据来源 | 账本与激活记录 | 冻结的实验输入 + 对照执行 + 统计 |
| 输出 | 事实与状态 | 结论、证据边界与下一步建议 |

Examiner 不做自动裁决，也不会修改任何原则状态。

### 什么时候需要用

- 新原则准备正式启用，想先看效果。
- 某条 active 原则上线后，没有看到预期效果。
- 怀疑这条原则带来了副作用。
- 修改过原则文本或规则后，需要重新评估。

### 第一次使用：从原则详情进入

1. 打开 Controls → Principles。
2. 选择一条 `active` 原则。
3. 点击「评估此原则的行为效果」。
4. 页面会跳到 Examiner，并自动选中这条原则。

非 `active` 状态的原则不会显示可执行入口，因为当前研究契约只接受 active 原则；先完成原则治理决策，再回来评估。

### 如何阅读生产证据

Examiner 首页会展示所选原则的生产证据：账本状态、运行时激活、生产提示注入投影、RuleCode 归属。

如果证据读取失败，页面会明确显示「读取失败」和重试按钮，而**不会**显示成「没有证据」。这两件事含义完全不同：前者是数据不可用，后者是确认没有数据。

### 如何判断一条原则能不能评估（Eligibility）

选好原则后，配置页会自动做一次**资格预检**，结果只有三种：

| 状态 | 含义 | 你能做什么 |
|---|---|---|
| `ELIGIBLE` | 可以创建评估 | 直接创建 Study |
| `DEGRADED` | 可以创建，但部分生产数据不可用 | 创建，同时记住哪些结论会受影响 |
| `BLOCKED` | 当前不能评估 | 按面板给出的原因和下一步处理 |

常见的阻塞原因：

- **原则状态不支持**：只有 active 原则可以评估。
- **干预不可识别**：工作区把某个 RuleCode 绑到了这条原则，但无法证明两者可以独立控制，因此不能把混合干预的效果归因给单一原则。
- **研究套件不可用**：所选套件无法编译。
- **研究目录不可写**：工作区的研究输出目录未通过隔离检查。

预检是只读的。它给出「能创建」时，真正创建时仍会在服务端重跑同一套检查；预检说不能创建时，创建接口也会拒绝。

### 如何创建 Study

1. 选择原则。
2. 选择实验模式：`isolated_principle`（只对比单条原则）或 `full_library_incremental`（保留原则库基线）。
3. 选择一个服务端固定的 Challenge Suite（`didactic-pair` 或 `calibration-core`）。
4. 点击创建。

创建成功后页面会显示 Study ID、生产快照差异标记和输入冻结信息。创建时的输入一旦冻结，后续运行不会重新读取生产数据。

### 如何运行 Preflight

Preflight 是执行前的完整性检查。它会列出所有 blocker 和 warning：

- blocker：必须先修，修不好不能执行。
- warning：可以执行，但结果需要带着这个限制去读。

### 如何运行 Offline Study

离线执行使用确定性的离线模拟器，**零模型调用**。它验证的是研究流程本身：输入冻结、对照分组、执行、统计、报告生成是否按契约完成。

它**不能**证明真实 Agent 的行为改善，也不能证明原则在生产环境产生了因果效果。

### 如何查看 Report V2

打开 Study 的报告页，第一屏是 Owner Summary：

- **评估结论**：一句话结论 + 状态标签。
- **本次确认了什么**：最多 3～5 条真正重要的事实。
- **尚不能证明什么**：当前证据边界。
- **证据完整性**：覆盖率、截止时间、未解析项、治疗保真度、运行时加载、对照污染、限制。
- **建议下一步**：补充证据、修复可识别性、完成人工 Gold 审核、继续 Host Readiness 检查、等待 F2 授权，或回到原则治理。

报告会明确标注本次是哪种执行方式：离线契约验证（offline-stub）、宿主准备检查（host-dry-run），还是真实宿主执行（f2-real-host）。

### 如何做 Owner Decision Handoff

报告页底部有回到原则治理的入口。它只做跳转：目标原则不变、报告 ID 与 Study ID 对应、不会修改原则状态，也不会创建第二套决策系统。

### 当前能力限制和安全边界

- 本轮所有离线评估都是**离线契约验证**，不是真实行为实验。
- **Host Dry-run** 检查的是宿主运行条件（CLI、隔离、授权文件），零模型调用，通过也不等于行为验证通过。
- **F2 真实宿主执行在控制台尚未开放**。按钮是禁用状态并会说明原因；即使绕过界面直接调用接口，服务端仍会执行 Stage R 与 Owner 授权检查。
- **独立人工 Gold 审核（Gate 1）尚未完成**。自动化测试通过不等于研究套件已获得人工 Gold 审核，因此在 Gate 1 解除前不会给出正式研究可信度的效果裁定。
- 评估结论只用于支撑 Owner 的下一步治理判断，不会自动晋升、归档或修改任何原则。

## 可视化控制台

如果你的部署暴露了插件 UI，可以打开：

```text
http://127.0.0.1:3100
```

或直接通过 CLI 启动：

```bash
pd console open --workspace "<path>"
```

控制台适合做：

- 看趋势和队列
- 看修正样本
- 看 principle / implementation 的整体活动情况

## 最后只记住这三件事

1. 用 `pd health` 检查工作区状态。
2. 用已授权、绑定当前会话的 MCP 工具登记修正。
3. 用 PD Console 审查证据及可用的 Owner 评审或激活操作。
