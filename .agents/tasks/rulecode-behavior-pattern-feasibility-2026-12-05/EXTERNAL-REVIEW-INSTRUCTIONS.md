# 外部 AI 独立代码评审指令：RulePolicy 三个堆叠 PR

你是独立评审者。你没有参与这些 PR 的编写。目标：判断三个 PR 能否按顺序合并，并列出必须先修的问题。

## 0. 硬性约束

- 只读评审。不要合并、不要启用 auto-merge、不要 push 到这三个 PR 的分支、不要改 PR 标题或描述。
- 不要在主检出目录 `d:\Code\principles` 写任何文件（该目录是控制面）。在你自己的 worktree 里工作：
  `npm run dev:worktree -- adhoc review-rule-policy`，然后 `npm run dev:lease -- acquire --owner "reviewer:rule-policy"`。
- 不要读写或修改 `~/.pd/`、`~/.openclaw/`、任何 `<workspace>/.pd/`。
- 评审产物写到 `.tmp/review/` 下，不要放到仓库根目录。
- 先读仓库根目录 `AGENTS.md`（尤其 §0、§2 P1–P8、§2A Clean-Slate、§9 rc-1…rc-9、§10 cli-1…cli-7、§13 Complexity Delta、§14 Error Context）。评审标准以它为准。
- 不要相信 PR 描述。每一条"已验证"的声明都要你自己重新跑或重新读代码确认。

## 1. 评审对象（堆叠关系）

| 顺序 | PR | head 分支 | base | 内容 |
|---|---|---|---|---|
| 1 | #2929 | `ai/adhoc-20261205-1130f6-rule-policy-facts` | `main` | 阶段 1：事实层（unknown outcome、K9 路径收敛、会话写入目标计数） |
| 2 | #2936 | `ai/adhoc-20261205-rule-policy-modes-170563` | #2929 的分支 | 阶段 2：认知动作注册表、登记/申辩存储、`pd mode`、恢复控制面 |
| 3 | #2940 | `ai/adhoc-20261205-rule-policy-modes-170563-p3` | #2936 的分支 | 阶段 3：事实目录、规则表达式、RulePolicyV2、判定器、判断记录、gate 接入、三宿主提醒送达 |

每个 PR 只评审它相对自己 base 的 diff：
```
gh pr view <N> --json baseRefName,headRefName,files
gh pr diff <N>
```
同时在 head 上运行测试。#2936、#2940 是堆叠的，评审 #2940 时不要重复评审 #2936 的内容。

## 2. 背景（先读）

- 总 SPEC：`docs/specs/SPEC-PD-RULE-POLICY-001-v0.4.md`（以及 v0.3，在 #2936 分支里）。
- Kiro 规格（只读，位于主检出目录，已被 gitignore）：
  `d:\Code\principles\.kiro\specs\rule-policy-precondition-evidence\{requirements,design,tasks}.md`
- 产品意图：宿主 AI 忽略提示词注入的原则时，PD 在工具调用处拦截或提醒，让宿主切换"认知动作"（clarify/investigate/weigh/anticipate/diagnose/scope/verify/escalate）。规则是**数据**（RulePolicyV2：触发表达式 + 义务 + 执行力度），由 PD 进程内求值，**绝不执行 LLM 生成的代码**。执行力度（observe/remind/block）由 Owner 决定，LLM 只建议。三值逻辑：unknown 永不触发。

## 3. 每个 PR 都要做的通用检查

1. 范围：diff 是否只包含该阶段的内容；有没有夹带无关重构（P3）。
2. 运行：`npm run build`；`npm run check:error-handbook`；`node scripts/check-core-export-surface.mjs`；受影响包的测试（principles-core、host-runtime、pd-cli、codex-adapter、workbuddy-adapter、openclaw-plugin）。
   已知基线（不算本 PR 的问题，但请你在 `origin/main` 上自己复现一次确认）：host-runtime `tests/golden-trajectory/*` 44 个失败；pd-cli 全量跑时有间歇性 5 秒超时（用 `--testTimeout=60000 --maxWorkers=2` 重跑）。
3. `npm run error:context`（diff 模式）。对每个 HIGH 命中，判断 PR 是否有**可执行的**证据（CI 守卫或证明修复前红的回归测试）。只有散文说明不算。
4. Runtime contract（rc-1…rc-9）：不可信数据（JSON、数据库行、LLM 输出、宿主输入）是否按 unknown 处理、有无 `as` 绕过、数组元素是否校验、`in` 与 `Object.hasOwn`、静默降级是否带 reason 与 nextAction。
5. CLI contract（cli-1…cli-7）：`--json` 严格单对象、`process.exit` 之后是否 `return`、失败路径是否不产生写入、真实 Commander 解析测试。
6. Clean-Slate（§2A）：有没有新增 `legacy/compat/fallback/backfill` 代码；旧路径是否在同一变更里删除。
7. 测试质量：新增回归测试是否真的在修复前会红（请挑 3–5 个关键测试，临时改坏被测代码，确认测试变红，然后还原）。属性测试是否有 `numRuns >= 100` 与有意义的参考模型。
8. 新文件是否 LF 换行；有没有误提交 `schema-prompt-adapter.test.ts.snap` 的换行噪声。

## 4. 各 PR 的重点（请重点挑错，而不是确认）

### #2929 阶段 1
- `unknown` outcome 加入 `RuleToolOutcome` 后，所有 `outcome ===` 消费者是否都处理了；结果类计数是否真的排除 unknown。
- K9：`sanitizeToolParams` 改用项目目录为收敛根，是否会泄露项目外绝对路径；同一调用重复投递是否仍幂等；是否影响既有 pain/trajectory 数据的读取。
- `sessionWriteTargets`：只计入"可证明目录"的目标是否真是下限（不会多计）；排除 blocked 与豁免；历史不可用时 `unavailable` 不变量。
- 三宿主（Codex/OpenClaw/WorkBuddy）每个 context 分支（含 catch 与早退）是否都带该字段。
- 已知待 Owner 决定：golden fixture（holdout-v2 `m-ta2` envelope）重新生成。请判断这是否改变了评测基线的含义。

### #2936 阶段 2
- **安全**：恢复控制命令识别（`mode_declare`/`mode_waive`）只应信任裸 `pd` 或 `trustedPdBinaries` 中的绝对路径。请自己构造绕过：同名假 `pd` 脚本、`pd` 作为别名/子串、链式命令（`a && pd mode declare`）、引号与转义、Windows 路径大小写与 `.cmd`/`.exe`。这条放行路径若被绕过，等于给拦截器开后门。
- `pd mode declare` 文件位置限定：路径穿越、symlink、Windows 盘符与大小写、超过 32KB、原型污染键（`__proto__`/`constructor`）。
- Mode_Store：追加式版本号在事务内递增；写入前脱敏再取摘要；读出时重新校验。注意已知盲点：AWS key/PEM/Bearer 现在只在 Mode_Store/Ledger 内被拒绝，共享 scrubber 未改。判断这是否可接受。
- 新表加入当前基线而**没有**升级 schema 版本（先例 PRI-1019）：已存在的工作区会怎样？是否会 fail loud、给出 `pd runtime init --confirm` 的 nextAction，而不是静默坏掉。
- `pd mode` 在没有 `--host` 时默认 `openclaw`：这在 Codex/WorkBuddy 会话里是否会写错宿主。我们倾向认为这是 P1，请给出你的判断。
- 默认宿主、登记 id 占位符（OpenClaw `sessionKey` 与 `sessionId`）使用是否正确。

### #2940 阶段 3（最大，请投入最多时间）
- **求值器正确性**：`policy-evaluator.ts` 的判定顺序与 design.md §11 是否一致；三值（Kleene）逻辑；`unknown` 永不触发 block；表达式步数上界；`foldPolicyPrefixes`（win32 前缀大小写）；`action.targets` 超过 500 时应为 unknown 而不是截断。
- **执行力度**：会话内提醒 N 次后升级为 block 的计数是否可能被并发或重复投递刷高/刷低；`observe` 是否绝不改变宿主可见行为；申辩额度与时效。已知：申辩额度"计数与写入不在同一事务"的并发缺口，PR 刻意没修。请评估现实风险并给出是否阻塞合并的意见。
- **gate 接入**（`packages/host-runtime/src/production-rulehost-gate.ts`、`production-policy-gate.ts`、`rule-policy-active.ts`）：
  - 文件内是否有任何路径会**执行**策略产物里的代码。
  - digest 验证、Owner 批准验证、目录版本、`enforcement_json` 缺失时是否都"拒绝执行并给 reason+nextAction"，且不会放大为拦截。
  - shadow/challenger 是否真的不影响 live 的决定与 advisory（PR 内的属性测试曾发现一次泄露——请确认修复完整，检查所有从 `candidates[0]` 之类取值的位置）。
  - advisory 只能来自 live 的 RulePolicyV2；v1 code 规则的 advisory 不得被转发。
  - Decision_Ledger 写入失败不得破坏 gate（只告警）；但失败是否可观测。
  - code 分支（旧 RuleCode）行为是否完全不变；没有 code 候选时是否真的不启动子进程。
  - 任何 fail-open 是否都是显式、可观测的（rc-9），尤其是 gate 内已有的"code 批处理早退"是否会跳过策略求值。
- **提醒送达**：Codex（`additionalContext`，不得同时带 `permissionDecision`）、OpenClaw（`tool_result_persist` 追加文本，按 `toolCallId` 暂存）、WorkBuddy（无通道，降级为 observe）。检查暂存的有界性与过期、`toolCallId` 缺失时的行为、文本长度上限 3000 字符、是否可能把用户可控内容当作指令注入给宿主（提醒文本里嵌入的路径/命令/声明内容是否转义与截断）。
- **新增公共面**：core 新子路径 `rule-policy-gate`、`rule-policy-paths`、`rule-policy-modes`、`rule-policy-facts`；host-runtime 新导出；`export-admissions.json` 里大量 `PRI-0` 占位符（必须在合并前换成真实工单号——请列出清单）；core 的 `plugin-surface-registry` 新增 `hook:tool_result_persist`。判断是否符合 P6/P7（有无仅有一个实现的无谓接口）。
- **持久化**：新增 `policy_decisions`、`policy_session_counters`、`activation_decisions.enforcement_json`。检查保留期（7 天 DELETE 下限但没有接清理调用方）、无界增长表（`mode_declarations`、`policy_session_counters`）、脱敏与 4KB 上限、读出时校验。
- **打包体积**：PR 把 `rulehost-evidence.js` 的体积预算提高到 112,467 / 123,714（+23%）。判断增长来源是否合理（例如是否把整个 `trajectory.ts`、`cognitive-acts` 打进了卫星包），是否有更小的方案。`docs/release/bundle-budget-audit.md` 没有同步更新。
- **PR 自述的缺口**：`policy_digest_unbound` 分支的变异检查没有杀死（疑似冗余防御）；WorkBuddy 起始为提醒的规则永远不会升级；OpenClaw 在 `before_tool_call` 无 `toolCallId` 时提醒已被计数但无法送达；OpenClaw 对工具结果有 16,000 字符再截断。请逐条判断严重程度。
- 主分支已比这个堆叠超前 9 个提交。请试做一次本地（你自己的 worktree 内）`git merge origin/main` 或 rebase 的干跑，报告冲突文件，但**不要 push**。

## 5. 评审时请自己尝试的对抗用例（至少做 5 个，记录结果）

1. 用一个假的 `pd` 脚本（放在项目目录或 PATH 前面）调用 `pd mode declare ...`，看拦截器是否把它当作恢复控制命令放行。
2. 构造含 1000 个 target 的补丁，确认相关事实为 unknown 而不是被截断后误触发/漏触发。
3. 让同一 `toolCallId` 的 `before_tool_call` 重复投递，看提醒计数是否被重复累加。
4. 篡改一个已批准 RulePolicyV2 产物的任意一个字节，确认不被执行且有可读的 reason/nextAction。
5. 对一个旧 state.db（没有新表/列）运行相关命令与 gate，确认失败方式是明确的而不是静默放行或崩溃。
6. 把 shadow 规则的 ruleId/文案改成能影响 live 拦截文字的内容，确认不泄露。
7. 在 Windows 大小写不同的路径前缀下评估范围检查。

## 6. 产出格式

写一个文件 `.tmp/review/rule-policy-review.md`，并在对话里给出同样内容的摘要。结构：

```
# 总体结论
- 每个 PR 一行：可合并 / 修复后可合并 / 不可合并，一句理由。
- 推荐合并顺序与合并前必须完成的动作（rebase、换 PRI-0、基线复现等）。

# 每个 PR
## #<N>
### 阻塞问题（P0/P1）
- [P?] <标题>  文件:行号
  - 证据（命令输出或复现步骤）
  - 为什么重要
  - 建议修法（可附 patch，不要 push）
### 非阻塞问题（P2/P3）
### 已验证无问题的重点项（列出你实际做过的检查，而不是复述 PR 描述）
### 我没能验证的事项与原因

# 对抗用例结果（第 5 节，每条：做法、结果、结论）
# 与 PR 描述不一致之处
# 建议的后续工单（不要塞进当前 PR）
```

分级标准：P0 = 可被绕过安全边界、数据丢失、或让所有宿主调用失败；P1 = 在正常使用下会产生错误拦截/错误放行，或违反 AGENTS.md 的硬规则；P2 = 次要缺陷或可维护性问题；P3 = 风格。每个问题必须有文件与行号和可复现的证据。不确定时写"不确定"并说明缺什么证据，不要编造结论。

## 7. 完成后

- 释放租约：`npm run dev:lease -- release`。
- 不要删除你没创建的任何 worktree、分支或 stash。
- 把评审文件路径和结论摘要交回给 Owner；由 Owner 决定是否合并。
