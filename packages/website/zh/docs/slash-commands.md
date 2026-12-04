---
title: 斜杠命令参考
description: Principles Disciple 所有可用斜杠命令的完整参考,含用法、参数、示例和工作流。
---

# 斜杠命令参考

PD 通过 OpenClaw 斜杠命令与你交互。本文档列出所有可用的命令,并给出通俗易懂的用法说明。

::: tip 阅读建议
第一次使用?先看[用户指南](./user-guide)了解 PD 的核心概念,然后回到本页查阅具体命令。
:::

## 命令速查表

所有命令都以 `/pd-` 开头(短别名以 `/pd` + 单字母开头),不会与 OpenClaw 内置命令冲突。

| 命令 | 简写 | 类别 | 一句话用途 |
|------|------|------|-----------|
| [`/pd-init`](#pd-init) | `/pdi` | 设置 | 访谈并整理 Principle Context 三节草案 |
| [`/pd-bootstrap`](#pd-bootstrap) | `/pdb` | 设置 | 扫描本地工具链(rg/sg/fd 等) |
| [`/pd-research`](#pd-research) | `/pdr` | 设置 | 让 Agent 调研工具升级方案 |
| [`/pd-help`](#pd-help) | `/pdh` | 设置 | 在会话中查看命令列表 |

---

## 设置类命令

### `/pd-init`

**简写**:`/pdi`

初始化一个新工作区。命令本身只输出一段指导文本,真正的初始化工作由 Agent 根据指导完成——它会深度访谈你,建立项目的战略焦点。

**用法**

```
/pd-init
```

**会发生什么**

1. 命令告诉 Agent 去读取 `OKR/` 目录下的现有上下文
2. Agent 会采访你:长期背景、重要约束、当前长期方向分别是什么?
3. Agent 整理出 Principle Context 三节草案(长期背景/重要约束/当前方向)并展示——由 Owner 自行复制或手动编辑 `CURRENT_FOCUS.md`,命令本身不写文件

**什么时候用**

- 第一次在一个新工作区使用 PD 时
- 项目方向发生重大调整,需要重新对齐时

::: tip
`/pd-init` 不会直接生成 `PRINCIPLES.md` 或 `THINKING_OS.md`——这些文件由 PD 后台服务在首次需要时自动创建。
:::

---

### `/pd-bootstrap`

**简写**:`/pdb`

扫描你的本地环境,检测哪些开发工具已安装(rg、sg、fd、qmd、ast-grep、shellcheck),并把结果写入 `.state/SYSTEM_CAPABILITIES.json`。

**用法**

```
/pd-bootstrap
```

**输出示例**

```
🔍 Environment perception complete.
**Detected tools:** `rg`, `fd`, `ast-grep`
**Platform:** win32
Capabilities saved to `.state/SYSTEM_CAPABILITIES.json`.
```

**什么时候用**

- 安装 PD 后第一次使用
- 新装了工具(比如刚装了 ast-grep)想让 PD 感知到

---

### `/pd-research`

**简写**:`/pdr`

让 Agent 用 web search 调研某一类工具的最新方案,并输出一份"工具升级提案"。纯文本输出,无副作用。

**用法**

```
/pd-research [类别]
```

**参数**

| 参数 | 必填 | 说明 |
|------|------|------|
| `类别` | 否 | 要调研的工具类别,默认是 "modern high-performance CLI tools for coding and architecture" |

**示例**

```
/pd-research
/pd-research fast code search tools
```

**什么时候用**

- 想了解某类工具(如代码搜索、文档生成)的最新进展
- `/pd-bootstrap` 显示缺少某工具,想找替代方案时

---

### `/pd-help`

**简写**:`/pdh`

在会话中快速查看所有 PD 命令。由于 OpenClaw 的 `/help` 不会自动列出插件命令,PD 提供了自己的帮助命令。

**用法**

```
/pd-help
```

::: tip
记不住命令?随时输入 `/pdh` 就能看到所有命令的速查表。
:::

## OpenClaw 聊天之外的操作入口

- 在工作区终端执行 `pd health --json` 检查 PD 健康状态。
- 执行 `pd console open` 审查证据并管理激活项。
- 在当前会话中记录一次纠正时，使用 `pd-pain-signal` 技能及会话绑定的 MCP 工具 `pd_submit_pain`。先取得 Owner 明确授权，仅在工具返回真实记录凭据后报告成功。
