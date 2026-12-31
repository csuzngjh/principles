# SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001 v0.1

**Title**: OpenClaw `appendContext` Dual-Slot Per-Turn Principle Injection & KV-Cache Layering
**Status**: Implemented (Default Enabled: `dualSlotAppendContext: 'on'`)
**Date**: 2026-12-30
**Parent / Split From**: `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4` (§1 Out-of-Scope #2, §9 Deferred Follow-ups #2)
**Primary Scope**: `packages/openclaw-plugin`, `packages/principles-core` (`prompt-builder/size-guard.ts`, `runtime/config/*`)

---

## 1. 背景与问题陈述

在既有 OpenClaw 宿主实现中（`packages/openclaw-plugin/src/hooks/prompt.ts`），所有 Owner 批准的运行时行为原则（无论每轮稳定不变的 `alwaysOn` 常驻原则，还是随当前用户输入动态召回的原则）都统一拼接到 `prependSystemContext`：

```ts
if (runtimePrincipleIds.size > 0 && sharedActivePrinciplePrompt) {
  if (adaptiveOutcome) adaptivePrefix = prependSystemContext;
  prependSystemContext += adaptiveDirectiveText ?? sharedActivePrinciplePrompt.additionalContext;
}
```

这一单槽位设计在 PR #3371（词法按轮召回）落地后暴露出两个结构性问题：

1. **KV Cache Prefix 失效**：动态召回原则每轮随用户 prompt 变化，直接修改 `prependSystemContext` 会使位于其后的 gateway system prompt、工具定义及长上下文前缀缓存每轮失效。
2. **注意力和职责混杂**：稳定不变的常驻约束（System-level invariants）与本轮任务相关的轻量提醒（Turn-level dynamic directives）没有物理隔离。

OpenClaw SDK 契约已原生声明 `appendContext?: string` 槽位（`packages/openclaw-plugin/src/openclaw-sdk.ts:250`），因此本规格正式接入双槽位分层，并升级 `SIZE GUARD` 为四槽位统一总预算控制。

---

## 2. 目标与非目标

### 2.1 目标（Goals）
1. **稳定与动态分离（双槽位分层）**：
   - `prependSystemContext`：仅放**跨轮稳定**的内容（固定身份提示词 + `alwaysOn` 常驻原则 + live 规则态势自评引导）。
   - `appendContext`：仅放非 `alwaysOn` 且明确由 Owner 批准的每轮动态原则。系统策略和授权来源未知的条目留在原系统槽，不标记为 Owner 批准。常驻名单使用激活 ID，须映射到对应的原则 ID 后再与渲染结果匹配。
2. **保持总预算与裁剪权威唯一**：将 `truncateInjectionToBudget` 升级为可选第四槽位（向后兼容旧三槽位调用方），确保总字符上限仍由 `resolveTotalInjectionBudgetChars` 统一控制，杜绝绕过 `SIZE GUARD` 的预算泄漏。
3. **保持取证链诚实且不回归**：被 `SIZE GUARD` 整条剔除的动态原则，同步从 `injectedExpectations`、`runtimePrincipleIds` 和取证记录中移除，杜绝假命中。
4. **默认开启、一键回退**：在 `.pd/config.yaml` 的 `contextInjection.dualSlotAppendContext` 中提供 `'on' | 'shadow' | 'off'` 三档开关，默认 `'on'`；配置 `'off'` 可立即回退至字节级一致的旧三槽位输出。

### 2.2 非目标（Non-Goals）
- 不修改 Codex / WorkBuddy 宿主注入路径（两宿主每轮独立进程，无 OpenClaw `appendContext` 契约）。
- 不调整词法打分器公式、钉选逻辑或同义词回填脚本（已由 PR #3371 交付）。
- 不涉及 43% 工具连败高风险刹车（已由 PR #3378 / `SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2` 交付）。

---

## 3. 实施前前置核验（Stage 0 实测结论 — 已完成）

已基于本机 OpenClaw 源码（`D:\Code\openclaw`）完成全部 3 项前置核验与 1 项预算护栏核验：

1. **宿主持久化语义核验（historyMessages 污染风险）→ ✅ 通过（不会污染会话历史）**
   - `src/agents/embedded-agent-runner/run/attempt-prompt-build.ts:293-313`：严格区分用于持久化的 `effectiveTranscriptPrompt` 与发往模型的 `effectivePrompt`（仅后者拼接 `promptBuildAppendContext`）。
   - `src/agents/embedded-agent-runner/run/attempt-prompt-submit.ts:289-325`：`appendContext` 通过 `installModelPromptProjection` 仅投影到当轮模型请求，`onFinalPromptText(transcriptPrompt)` 写入的仍是干净的用户原话。
   - `src/agents/embedded-agent-runner/embedded-agent-runner.prompt-cache.test.ts:127`：OpenClaw 官方缓存测试已用 `appendContext` 验证跨轮前缀缓存保持稳定。

2. **Prompt Injection 隔离边界核验 → ⚠️ 宿主不自动加标签（已由插件侧防护）**
   - `src/agents/embedded-agent-runner/run/attempt-prompt-build.ts:311-313`：宿主仅以 `\n\n` 直接拼接：`effectivePrompt = `${effectivePrompt}\n\n${promptBuildAppendContext}``，不会自动包裹 XML 标签或切换为 `system` 角色。
   - **实施约束**：插件向 `appendContext` 写入时必须包裹在 `<turn_dynamic_principles readonly="true" source="owner_approved">...</turn_dynamic_principles>` 中，且该槽位仅允许放入 Owner 批准的动态原则正文，严禁拼入未经转义的用户原话。

3. **PRI-1150 取证可见性核验 → ✅ 可观测（位于 `prompt` 字段，不在 `systemPrompt`）**
   - `src/agents/embedded-agent-runner/run/attempt-prompt-support.ts:366-380`：`runLlmInput` 同时传递 `systemPrompt: input.systemPromptForHook` 与 `prompt: input.llmBoundaryPromptForPrecheck`。

4. **附带发现（预算护栏重要性）**
   - `src/plugins/hook-prompt-context.ts:47-53`：OpenClaw 自身的 `createPluginSystemContextLimiter` 仅限制 `prependSystemContext` 和 `appendSystemContext`（各占 `25%` token 预算），**不限制 `appendContext`**。因此第 4.3 节的 `SIZE GUARD` 四槽位总预算裁剪是必须项。

---

## 4. 架构与接口设计

### 4.1 槽位职责矩阵

| 槽位 | 放置内容 | 跨轮稳定性 | KV Cache 影响 |
| --- | --- | --- | --- |
| `prependSystemContext` | 固定身份块 + `alwaysOn` 常驻原则 + 态势自评引导 | 高（仅原则库变更或钉选修改时变化） | 稳定前缀，保护缓存 |
| `prependContext` | 既有背景上下文（按原逻辑保持不变） | 中 | 不变 |
| `appendSystemContext` | `INTENT.md` 块（按原逻辑保持不变） | 中 | 不变 |
| `appendContext`（新增） | 本轮动态召回原则（非 `alwaysOn`、词法/续聊选中） | 低（随每轮用户输入变化） | 位于尾部，不破坏前序缓存 |

### 4.2 配置开关（Closed-World）

在 `.pd/config.yaml` 的 `contextInjection` 下新增可选配置项：
- `dualSlotAppendContext`: `'off' | 'shadow' | 'on'`（默认 `'on'`）
  - `'on'`（默认）：动态原则路由至 `appendContext`，`alwaysOn` 常驻原则保留在 `prependSystemContext`；当 `adaptiveOutcome` 接管或未启用 `tieredSelection` 时自动回退为单槽位以保持兼容性。
  - `'shadow'`：计算双槽位拆分结果并记录字节长度对比日志（不改变实际返回槽位）。
  - `'off'`：保持既有三槽位输出，字节级零变化。

### 4.3 `SIZE GUARD` 四槽位预算升级

升级 `packages/principles-core/src/prompt-builder/size-guard.ts` 中的 `truncateInjectionToBudget`：
- 第 4 参数 `options`（`SizeGuardOptions`）新增可选字段 `appendContext?: string`。
- 总长度计算：`totalSize = ps.length + pc.length + ac.length + appCtx.length`。
- 返回值 `TruncateResult` 新增可选字段 `appendContext?: string`（未传入时省略，保证既有三槽位测试零改动）。
- 裁剪优先级（超预算时）：
  1. `project_context`（既有）
  2. `intent_block`（既有）
  3. **`appendContext` 中的尾部低分动态原则**（新增：Step 1.75 按尾部 `<directive ...>...</directive>` 逐条整块剔除，绝不截断半条指令；全部剔除后清空空外壳）
  4. `thinking_os` / `reflection_log` / `reason` 截断（既有 `diagnosticianMode`）
  5. fallback 兜底（既有：仅替换 `appendSystemContext`，常驻 `prependSystemContext` 始终保留）

> 核心导出面门禁（`check-core-export-surface.mjs`）：仅在现有类型上做可选字段扩展，不新增任何 barrel 顶层导出符号（`+0 / -0`）。

### 4.4 `injectedExpectations` 与取证链同步

- 在 `SIZE GUARD` 执行完成后，若 `appendContext` 有动态原则被整条剔除，`syncPromptAfterDualSlotTruncation` 同步过滤 `sharedActivePrinciplePrompt` 中的 `principleIds`、`activationIds`、`artifactIds` 与 `injectedExpectations`，以及 `runtimePrincipleIds`。
- 被剔除的动态原则不会进入取证日志与预期集合。

---

## 5. 验收标准

- [x] 第 3 节 3 项前置条件与预算护栏核验均有 OpenClaw 真实源码实测记录。
- [x] `dualSlotAppendContext: 'off'` 下，OpenClaw `prompt.ts` 输出与改造前字节级一致。
- [x] `dualSlotAppendContext: 'on'`（默认）下，连续 2 轮不同输入且仅动态原则变化时，`prependSystemContext` 字节级完全一致（KV Cache 前缀稳定）。
- [x] 总字符超预算时，优先整条剔除尾部低分动态原则（不留半截文本），`alwaysOn` 常驻原则完整保留。
- [x] 被裁掉的动态原则同步从 `injectedExpectations` 与 `runtimePrincipleIds` 移除。
- [x] 对应包补充 `.changeset/*.md`，通过 `check-core-export-surface.mjs` 与 `check-pr-release-intent.mjs`。
