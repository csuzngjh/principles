# PD-CAE Stage 1A — Owner Decision Summary

> 基线：`655a074ce2dc4bf776885303e04776f60996099c`  
> 主报告：`docs/reviews/PD-CAE-STAGE1A-REPLAY-READINESS.md`  
> 本页是决策摘要，不是授权书。
> Post-evaluation status update（2026-11-30）：PR #2838 已在 `0906c318e5e200e75371861fa736c7ae068e8de9` 合并（head `bce15e0ba981d0193e9d0f132bd8a669364c04f0`，CI 绿）。这关闭了评估基线中的 malformed direct-path fallback 缺口，但不 retroactively 改变本报告对 `655a074ce` 的证据评级。

## 一句话结论

**Stage 1A 的离线评估任务可以完成；PD 的离线证据基础设施真实存在并且明显比 PRI-1313 时更保守、更可审计；但 PD 尚未具备生产级行为轨迹治理能力。**

## Owner 需要决策的问题

### 1. Stage 1A 是否完成？

**可以作为评估任务完成，结论为 PASS_WITH_LIMITATIONS。**

理由：fixture contract、golden trace、production assembly parity、mutation/holdout oracle、三宿主证据边界均已从评估时的 current main（`655a074ce`）重新核查和执行；限制被明确记录，而不是被测试绿色掩盖。

### 2. PD 当前具备哪些能力？

- 24 个 golden fixture 的离线 envelope/schema/evidence 验证；
- 真实 production provider / assembler / gate / RuleCode runtime 的离线 replay 边界；
- unavailable history 时暂停 history-dependent / generic context-v2 RuleCode evaluation（production 仅保留明确的 narrow designGate-only exception），并以可观测 warning/fault 记录；这不是 host block，实际执行仍是 neutral allow；在 history unavailable 路径不把 UNKNOWN 当 NO（但 OpenClaw dedupe collapse 仍登记 1 个已知生产限制）；
- structured-path-only 的 same-target 正证据约束；
- WorkBuddy 在严格身份与归因条件下的窄正控能力；
- digest-sealed mutation/holdout drift detection；
- 对 OpenClaw、Codex、WorkBuddy 证据能力差异的清晰刻画。

### 3. 哪些能力仍不能证明？

- 真实生产流量覆盖率、误拦率、漏拦率、unknown 比例、verified upgrade 比例；
- 动作发生顺序、失败先于重试、有效验证后重试 vs 盲目重试；
- 真实宿主 block/pause/correction application；
- 跨宿主泛化到生产任意工具形状；
- 既有生产 RuleCode 已全部遵守 F-1/F-2 evidence semantics；
- OpenClaw 的生产 behavior-evidence readiness。

### 4. 是否有资格进入 Stage 1B？

**只有在 Stage 1B 被定义为 offline/narrow hardening 时，才有条件进入。**

建议入口条件：

1. 确认 current main 已包含 PR #2838 的 direct-path fallback 修复（已完成：`0906c318e`），但不把它视为生产证据治理完成的证明；
2. 独立审计既有生产 RuleCode 是否仍直接比较 raw `normalizedPath`；
3. 继续只选择一个宿主、一个已核实调用形状做 offline replay/hardening；
4. 不启动生产 Shadow，不激活新规则，不扩大宿主拦截面。

如果 Stage 1B 的含义是 Shadow Trial：**不具备启动条件。**

### 5. 是否允许 Shadow？

**否。** 当前没有生产覆盖率分母、真实 host effect、causal ordering、误拦率或 OpenClaw 证据基础。offline gate decision 不能当作真实宿主执行拦截。

### 6. 是否允许 Live？

**否。** 没有任何证据支持 Live。

### 7. 是否需要生产窄修？

**评估时的最明确候选已经落地。** malformed direct-path fallback 缺陷在评估基线中复现；post-evaluation，PR #2838 已合并并关闭该窄缺口。仍需要 Owner 决策的是是否授权下一步 Production RuleCode Evidence Compatibility Audit；PRI-1314 未自行修改生产代码。

### 8. Owner 必须独立作出的决策

1. 是否授权 Production RuleCode Evidence Compatibility Audit；
2. 是否授权 outcome/ordering evidence-model hardening；
3. 是否将 OpenClaw identity/scope research 列为继续投入前置条件；
4. 是否授权未来设计隐私保护的生产 denominator telemetry 与 controlled host probes；
5. 是否接受“Stage 1B = offline hardening only”的边界定义。

## 最终提醒

**PRI-1314 完成，不代表 PD 已经具备生产级行为轨迹治理能力。** 当前最合适的下一步不是扩大治理范围，而是关闭证据语义缺口、审计既有 RuleCode，并继续离线验证。

