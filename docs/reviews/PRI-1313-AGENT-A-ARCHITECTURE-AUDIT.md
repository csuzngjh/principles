# PRI-1313 Agent A — Architecture & Production Evaluator Audit (READ-ONLY)

> 状态: FINAL · 日期: 2026-11-30 · 审计对象: worktree `ai/PRI-1313-pd-cae-stage-1a-07`（HEAD 9843effa8 + PRI-1313 test-only 增量）
> 审计方式: 只读调查，未修改任何生产源码。全部结论均带 file:line 引证。
> 本报告是 `docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md` 的实现侧补充证据，供 PRI-1313 Evaluation Oracle 设计与 Agent C 复审使用。

## 1. 真实 RuleCode evaluator 执行链（生产事实）

### 1.1 生产执行器: createNodeRuleImplementationRuntime（child-process vm）

文件: `packages/host-runtime/src/rule-implementation-runtime.ts`

- 定义 93–120; executor 机制 = spawnSync 子进程 node + node:vm 沙箱（`spawnSync(process.execPath, ['--max-old-space-size=32', '-e', EVALUATION_PROCESS_SOURCE], …)` 96–99）。
- evaluateBatch 签名 74: `evaluateBatch(rules, input, timeoutMs): RuleBatchEvaluation`; 批级 timeout = min(timeoutMs, 2500ms)（cap line 3）; 子进程内每脚本 compile/bootstrap/evaluate 各 1000ms; 输出上限 64KiB（line 4, 106）; 输入经 JSON 字符串原语跨界（child source 33–44，realm 内重建 5-getter helpers，阻断 .constructor.constructor 逃逸 27–32）。
- 错误语义: per-rule 失败 → `{ok:false, error:500字符预览}`（48–50）; 父进程严格 shape 校验（77–91）, 偏差 → `{ok:false, reason:'rule_batch_failed'}`。
- Result shape: `{ok, results?: [{ok, result?, error?}], reason?, detail?}`（64–71）。

### 1.2 生产 gate 内的完整执行路径（production-rulehost-gate.ts）

1. gate 入口 `createProductionRuleHostGate(options)` 294/336; 默认 implementationRuntime = createNodeRuleImplementationRuntime()（295）。
2. readToolInput 340（165–172）: 要求 `{toolInput:{toolName, params}}`; 非法 → allow + warning `tool_input_invalid`（341–343）。
3. routing 345: resolve canonicalKind; 仅 `write|execute|agent` 可评（`isRuleHostEvaluableKind` rule-host-input-builder.ts:312–314）; 其余 allow + `evaluatedLiveRules: 0` 且无 evaluations 键（352）；无路径 → allow + `evaluatedLiveRules: 0`（360）。
4. action snapshot 355 = buildRuleHostAction。
5. context 获取 395–417: provider 失败分类 `provider_absent/returned_undefined/invalid/failed`（400–416）。
6. gate deadline 3000ms（40, 420–426, 869–871）3s 预算。
7. activation 读取 437: readonly SqliteConnection over `<workspaceDir>/.pd/state.db`（storage-paths.ts:105/111）。全局 pause 440–450; dangling activation 459–489; 候选查询 `activations ⋈ pi_artifacts JOIN control_states` `channel='code_tool_hool` + `deactivated_at IS NULL`, `LIMIT 33`（490–506, MAX 32 rule-implementation-runtime.ts:7）。
7a. 内容预算: envelope ≤512KiB（41）, per-rule ≤64KiB, batch ≤256KiB（612–677）。
7b. 控制态: enforcement='eligible' 才进入（538–510/538–547）; digest 复验 `verifyPiArtifactRowDigest`（646, tampered/unverifiable → skip with fault, 不执行）647–662; 模式由 row.action: live_activate → live; shadow → 观察不并入 merge（574–579, 894–954）。
8. 共享输入装配 `buildRuleHostInput`（848–855; builder 338–350）。
9. **执行调用 = 生产调用点**: `implementationRuntime.evaluateBatch(liveCandidates…)`（872–8 child-process vm）。shadow 独立 batch（902–906）防 shadow 超时压制 live。
10. 结果摄取 normalizeRuleHostResult 977 → invalid → fail-closed requireApproval + degraded（973–985）。
11. mergeDecisions 993–995: **block > auto_correct > requireApproval > allow**（rule-host-evaluator.ts:46–159; 首个 matched block 短路 81–84）。
12. deny 映射 1025–1031: merged block + 非空 reason → HostEventResult.decision='deny'; requireApproval → gate allow（见 §4）。