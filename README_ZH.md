<p align="center">
  <img src="assets/banner.webp" width="100%" alt="Principles Disciple Banner">
</p>

<p align="center">
  <a href="https://github.com/csuzngjh/principles/tree/main/packages/website/public/homepage-demo-zh.mp4">
    <img src="https://img.shields.io/badge/▶_观看演示-FF6B35?style=for-the-badge" alt="Watch Demo Video">
  </a>
</p>

<h1 align="center">Principles Disciple (原则门徒)</h1>

<p align="center">
  <strong>把反复纠正，沉淀为由你批准、可回滚的智能体原则。</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Runtime-OpenClaw%20Adapter-FF6B35" alt="OpenClaw Adapter">
  <img src="https://img.shields.io/badge/Codex-CLI%20%2B%20Desktop-blue" alt="Codex CLI and Desktop supported">
  <img src="https://img.shields.io/github/v/release/csuzngjh/principles?style=flat-square&color=5865F2" alt="Release">
  <img src="https://img.shields.io/github/license/csuzngjh/principles?style=flat-square&color=green" alt="License">
</p>

---

> Principles Disciple（PD）是一个 **AI Agent 行为治理系统**——面向个人拥有者的本地行为治理运行时。
> 它将你对编程智能体的反复纠正与行为证据，沉淀为**经你批准、可随时回滚的行为原则**，并通过预算感知的提示词引导与可选的确定性工具拦截通道生效。

PD 目前原生支持 **OpenClaw** 与 **Codex（CLI + Desktop）** 两大宿主，基于统一的运行时适配层构建，不绑定单一智能体工具。

**PD 与静态规则文件、黑盒记忆的区别**（详见[完整对照基线](docs/concepts/pd-comparisons.md)）：
- **上下文预算感知投影**：不是把规则越写越长地塞进静态指令文件，而是显式核算模型上下文预算、轮转与超额情况。
- **双通道治理（软引导 + 硬拦截）**：日常通过提示词软引导生效；对不能失守的底线，可在影子试运行并经你显式确认后，升级为工具调用层的确定性拦截（阻断、转审批或修正参数）。
- **拥有者主权与随时可回滚**：系统绝不静默替你改写智能体准则——每条原则都附带真实行为出处、必须经你审批生效，且随时可暂停或一键回滚。

**当前适用边界**：专为**本地单机、个人拥有者**设计。多人团队云端后台、强制云同步、以及绕过人工确认的自主改写均不在当前版本范围内。

**官方产品定义**：[PRODUCT_IDENTITY.md](docs/product/PRODUCT_IDENTITY.md)

[English](README.md) | [中文](README_ZH.md)

---

## ⚡ 从这里开始 (Start here)

**前置条件:** Node.js ≥ 22 | 已安装 OpenClaw CLI 或 Codex | 一个您愿意授权 PD 调用的 LLM 账号

PD 的内部智能体（负责诊断反复出现的错误、提出原则的那几个）用的是**您自己的** provider 账号发起 LLM 调用。PD 不带密钥、不保存密钥值、也不向您收费。用 `--yes` 安装却不带 `--provider`，PD 照常捕捉痛苦证据，但不会诊断，也不会提出任何原则。

### 🤖 我是 AI 智能体

👉 **完整「安装 → 重启 → 验收」指南（三宿主通用）:** [`README_AGENT.md`](README_AGENT.md) | [English](README_AGENT_EN.md)

使用非交互式安装：

```bash
npx create-principles-disciple --yes
openclaw gateway --force
```

上面这条命令装出来的 PD **没有** LLM 运行时配置。要在同一次安装里配好，加两个参数——第二个参数是存放密钥的环境变量**名字**，不是密钥本身：

```bash
npx create-principles-disciple --yes --provider anthropic --api-key-env ANTHROPIC_API_KEY
```

现在跳过也行，之后在控制台里补上同样这几个字段；想知道还缺什么，跑 `pd config doctor --workspace "<路径>"`，它会点名将缺的字段。

装完后跑验收循环，按各项 `nextAction` 行动直到全绿：

```bash
pd health --workspace "<路径>" --json
pd mcp probe --workspace "<路径>" --json
```

各宿主重启语义不同（OpenClaw：安装器自动重启网关；Codex/WorkBuddy：需要新开会话）——精确对照表见上面的 canonical 指南。

安装后，按照工作区记忆唤醒自己：

1. 读取 `SOUL.md` → 我是谁
2. 读取 `USER.md` → 我服务谁
3. 读取 `memory/YYYY-MM-DD.md` → 最近发生了什么
4. 读取 `AGENTS.md` → 这个工作区如何运作

*不要在读取工作区记忆之前就问人类：“你想让我做什么？”你的短期上下文并不可靠。文件系统才是你的长期记忆。*

👉 **详见智能体协议:** [`README_AGENT.md`](README_AGENT.md)

### 🧑‍💻 我是人类拥有者

如果你希望 OpenClaw 或 Codex 智能体做到下面这些事，就可以安装 Principles Disciple：
- 识别智能体反复偏离你预期的行为习惯，不再一遍遍重复纠正；
- 审阅并启用由你拍板的行为引导或工具级硬拦截规则；
- 通过本地控制台随时查看生效情况、暂停或一键回滚。

**它安全吗？** PD 是 local-first 且可回滚的设计：规则以本地沙盒文件写入，所有状态由本地 SQLite 追踪，所有经你审批的行为变更都可被你审查、回滚或禁用。选择 LLM runtime 后，相关输入会发往 Owner 配置的 LLM provider；除此之外，PD 自行运营的唯一外发数据通道是可选的匿名产品遥测（telemetry）——默认关闭，必须你显式同意后才会发送（见[隐私与可选遥测](#隐私与可选遥测)）。

👉 **详见人类指南:** [`docs/runbooks/USER_GUIDE.md`](docs/runbooks/USER_GUIDE.md)

---

## 你会看到什么

一个典型的 PD 时刻：

> 你的 AI agent 总是在跨模块修改时忘记确认范围。第三次纠正后，PD 提示："系统观察到 Agent 在跨模块修改场景中 3 次未确认范围。建议沉淀为原则。"
>
> 你审查证据，修改措辞，批准了这条原则。
>
> 下一次 Agent 遇到类似任务时，它主动给出了修改范围和验证计划。
>
> 如果这条原则后来产生了副作用，随时可以回滚。

不是 AI 魔法——而是你的判断被系统尊重和执行。不是一次性修复——而是长期行为变化。不是黑箱自动化——而是透明可审查的治理。

---

## 📁 系统目录结构

了解文件的存放位置，有助于你管理智能体的“大脑”。

### OpenClaw 路径
OpenClaw 使用统一的状态目录 `~/.openclaw/`:
- **主配置**: `~/.openclaw/openclaw.json` (管理设置和插件加载路径)
- **工作区**: `~/.openclaw/workspace/` (智能体的活跃运行环境)
  - `AGENTS.md`, `SOUL.md`: 核心人格与系统指令。
  - `memory/`: 存放短期/片段记忆。
  - `docs/`: 🔗 通过符号链接指向各项目的 `docs/`，实现长期原则检索。

---

## 🛠️ 通用配置 (推荐)
```bash
/init-strategy
```

---

## 它具体做什么

### 1. 工作区安全门禁

拦截是动态且由 Owner 治理的：当你把某条原则审批到 RuleHost 通道后，PD 会在每次 write/bash/agent 工具调用前评估该规则，并可以在高风险编辑执行前拦截。具体拦截哪些编辑，完全由你审批过的原则决定——PD 自身不再内置任何硬编码门禁。

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b5a9cd5345d754a13076cbe5936be95383d1ad4e4e17c3ebc83a53107b0709e3 -->

规则分两步生效。批准后先进入 shadow，只观察、不拦截。你再明确提升为 live，并选定 observe、remind、block 或 pushback 后，规则才按该级别执行。PD Companion 默认会在规则第一次真实拦截、规则评估持续失败、或当前宿主能力无法按批准级别执行时发出系统提示。单条规则的提示包含规则名称和批准时间。工作区故障提示显示“规则评估持续失败”，不显示批准时间。点击可查看故障原因、次数和恢复步骤。可在托盘菜单关闭；只有你明确关掉后才会保持关闭。

<!-- /coderabbit-ai-generated:v1 -->

这用于保护智能体身份文件、记忆文件、战略文件、项目计划以及自定义高风险路径。

当被拦截时，智能体不应该盲目重试。

它应该：

```text
1. 阅读拦截原因（它会指出是哪条原则拦截了该操作）
2. 调整做法以满足该原则
3. 再次执行操作
```

如果你希望"先计划再动手"的行为，请审批一条要求如此的原则——不要期待内置的 PLAN.md 状态机（该机制已在 PRI-286 中退役）。

### 2. 痛觉信号捕获

工具失败、重复困惑、人类纠正、危险编辑拦截、循环卡住等事件，都可以被记录为结构化痛觉信号。

痛觉不是惩罚。

痛觉是证据。

智能体通过这些信号理解自己的行为哪里需要改善。

### 3. 经审核的行为激活

经过审核的原则目前可以产生 prompt 引导、RuleHost 拦截，或明确的 defer/archive 结果。行为变更仍由操作者审核和启用。

### 4. 原则内化管线

重复失败可以变成原则候选或规则实现候选。

在工作区执行 `pd console open`，通过 PD Console 审查候选并管理激活项。

一个原则不应该因为“听起来正确”就被激活。

它需要经过证据、回放和人类审查。

### 5. 本地控制台

Principles Console 提供一个本地 Web UI，用来观察智能体健康状态和进化活动。

启动 OpenClaw Gateway 后打开：

```text
http://127.0.0.1:3100
```

或直接通过安装器/CLI 启动：

```bash
pd console open --workspace "<path>"
```

控制台可以展示：

- 工作区健康状态；
- 痛觉与摩擦趋势；
- 进化事件；
- 纠正样本；
- 原则与规则实现状态。

状态数据保存在本地。唯一可选的外发通道见[隐私与可选遥测](#隐私与可选遥测)。

## 隐私与可选遥测

PD 是 local-first 的：原则、证据、决策日志和运行状态都存储在你的本地工作区。如果配置了 LLM runtime，相关输入会从你的机器发往 Owner 配置的 LLM provider。除此之外，产品包含一个**可选的匿名产品遥测**通道，**默认关闭**——除非你显式执行 `pd telemetry enable --confirm`，否则不会发出任何遥测网络请求。

启用后，每个参与的工作区每天发送一份最小化快照（PD 版本、宿主类型、UTC 日期、六个布尔产品里程碑、一个可靠性标志，以及每日轮换、不可跨日关联的标识符），发往 `https://principles-website.pages.dev/api/product-telemetry/snapshot`。绝不发送对话内容、提示词、源代码、原则/痛觉正文、文件路径、仓库地址、用户名、邮箱或任何稳定标识符。

用 `pd telemetry preview` 查看将发送的确切内容；随时可用 `pd telemetry disable --confirm` 或环境变量 `PD_TELEMETRY_DISABLED` 关闭。完整契约见 [docs/architecture/product-telemetry.md](docs/architecture/product-telemetry.md)。

## 它不是什么

Principles Disciple 不是：

- 通用 Agent 框架；
- LangChain 式应用构建器；
- SaaS 产品；
- 聊天机器人；
- 自动变强的魔法按钮。

它是 OpenClaw 编程智能体的行为治理层和学习内化层。

## 当前状态

Principles Disciple 仍然是早期实验性项目。

现在已经比较有用的部分：

- 工作区安全门禁；
- 智能体优先的安装流程；
- 经审核的 prompt / RuleHost / defer-archive 激活路径；
- 痛觉与摩擦追踪；
- 进化状态命令；
- 本地控制台；
- 基于 replay 的规则实现审查流程。

仍在发展中的部分：

- 纠正样本反馈闭环；
- 自动规则生成质量；
- 自适应阈值；
- 长期学习可靠性；
- 多工作区进化模式。

请预期会有 bug。  
请谨慎审查被晋升的行为。  
不要盲目用于关键生产工作区。

## 核心理念

编程智能体不应该只是完成任务。

它应该从真实工作的痛觉中学习。

```text
痛觉 + 反思 + 回放 + 人类审查 = 更安全的智能体进化
```

Principles Disciple 试图把这个闭环变成一个本地、可观察、智能体优先的系统。

---

## 开源协议

PD 当前采用 [Apache License 2.0](LICENSE)。历史 MIT 授权继续有效，详见 [许可证迁移说明](docs/legal/LICENSE_TRANSITION.md)。

## 🙏 致谢与启发 (Credits & Inspiration)

> *"Pain + Reflection = Progress" (痛苦 + 反思 = 进步)*

本项目由衷致敬 **Ray Dalio** 先生。他的著作《原则》(Principles) 以及“精英管理的操作系统”理念，为本框架提供了最初的火种。

我们深信，管理市场与生物系统的进化逻辑，同样可以被编码进下一代人工智能。通过将“痛苦”（报错）转化为“原则”（逻辑），我们不只是在构建工具，而是在引导数字心智的进化。

---

## 🔍 排错与反馈 (Troubleshooting)

### 我怎么知道系统有没有在工作？
运行健康检查命令：
```bash
/system-status
```
它会显示 Hooks 的运行状态、报错率以及当前的风险路径配置。

### 常见问题
* **Q: 为什么 AI 拒绝修改文件？**
  * A: 阅读拦截消息——它会指出是哪条 Owner 审批过的原则拦截了该操作。在 PD Console 的激活视图中审查规则或停用实现。
* **Q: AI 好像变笨了，不听我的指挥？**
  * A: 检查 `docs/USER_CONTEXT.md`。可能系统把你标记为了"新手"。运行 `/profile "Domain: Expert"` 来修正。

### 报告 Bug
如果发现插件本身报错（如 Hook 崩溃），请查看系统日志：
```bash
cat docs/SYSTEM.log
```
将日志内容提交给开发者。

> [!TIP]
> **OpenClaw 插件日志**: OpenClaw 插件在 `{stateDir}/logs/` 目录下维护独立的日志文件：
> - `events.jsonl` — 结构化事件日志（工具调用、Pain 信号、Gate 拦截、进化任务）
> - `daily-stats.json` — 每日统计汇总
> - `plugin.log` — 插件运行日志
>
> **默认位置**: `~/.openclaw/workspace/memory/.state/logs/`
> - 如果你在 `~/.openclaw/openclaw.json` 中配置了自定义 `stateDir`，请相应替换路径。
>
> 查看日志：
> ```bash
> cat ~/.openclaw/workspace/memory/.state/logs/plugin.log
> ```

---

> *"Pain + Reflection = Progress"*
