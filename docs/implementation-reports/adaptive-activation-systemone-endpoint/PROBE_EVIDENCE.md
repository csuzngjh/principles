# Adaptive Activation 端点 wire 兼容性探针证据（/api/v1/systemone）

- **日期**：2026-12-15（13:2x CST）
- **目的**：闭环 PR #3071 独立评审 P1-1——「预设端点从 `/api/alpha/decisions` 切到 `/api/v1/systemone` 后，新端点是否说 PD 的 wire 协议」。PD 响应校验硬性要求 `model` 回显（`DECISION_MODEL_MISMATCH`），而 pi-ai 自己的 systemone 客户端不读 `model`，因此必须用 PD 自己的协议模块实证。
- **方法**：用 PD 生产协议模块（`packages/host-runtime/src/adaptive-decision-protocol.ts` 的 dist 构建）的 `buildDecisionRequest` 构造请求、`validateDecisionResponse` 校验响应——与生产发包/校验路径同源。单次 POST、`redirect:'error'`、64KB 封顶、10s 探针超时（生产为 2s）。免费模型 `respan/span-01-lite:free`，零费用。凭据只存在于 Authorization 头，本记录无凭据材料。

## 探针 A（正向）：PD 精确信封

请求（生产形状）：

```json
{
  "model": "respan/span-01-lite:free",
  "state": "<JSON string: currentInstruction/priorMessages/candidates>",
  "questions": {
    "candidate_probe-cand-a": {"type": "noul", "instructions": "…"},
    "candidate_probe-cand-b": {"type": "noul", "instructions": "…"},
    "insufficient_context": {"type": "noul", "instructions": "…"}
  },
  "provider": {"only": ["Respan"], "allow_fallbacks": false}
}
```

响应（实测）：

| 项 | 值 |
|---|---|
| HTTP | **200** |
| 响应字节 | 486（远低于 64KB 封顶） |
| 延迟 | 1913ms（单次观测；见下方运维注记） |
| `model` 回显 | `respan/span-01-lite-20260925` |
| `provider` 回显 | `Respan` |
| answers 键集 | 与请求问题集**完全一致**（3/3） |
| **PD `validateDecisionResponse`** | **`{ok: true}`**，scores 全部落在 [0,1] |

关键解读：

1. **model 回显 = 带日期的 canonical slug 别名**（`respan/span-01-lite-20260925`）。这正是 PD `isDecisionModelIdentity` 文档化的别名类：`<base>-YYYYMMDD` 精确匹配 `^respan/span-01-lite-\d{8}$` → 身份校验通过。端点不是"不回显 model"，而是回显 PD 别名类里的规范变体——校验契约在新端点上实证成立。
2. **provider 锁定生效**：请求 `provider:{only:['Respan'],allow_fallbacks:false}`，响应回显 `provider:"Respan"` → `DECISION_PROVIDER_MISMATCH` 不触发，上游路由锁定在新端点有效。
3. **问题集完整性 + noul 分值域**通过 → `DECISION_QUESTION_MISMATCH` / `DECISION_SCORE_INVALID` 不触发。

## 探针 B（负对照）：state 为对象（非协议字符串）

| 项 | 值 |
|---|---|
| HTTP | **400** |
| 提供方错误 | `Respan state must be a string or an object with only input (a message array) and output (a message), …` |

确认端点对信封形状严格校验——与调查期探针 ① 一致，错误来自上游而非 PD 构造。

## 与调查期 4 发探针的交叉印证

调查期（方案 A+ 决策依据）探针结论：① systemone+state 对象→400（本次探针 B 复现）；② systemone+PD 原始格式→200 且与 `validateDecisionResponse` 完全兼容（本次探针 A 复现并落档）；③④ provider 锁定在新端点生效且分值一致（本次探针 A 的 providerEcho + scores 印证）。

## 运维注记

单次观测延迟 1913ms，贴近生产 2s 超时预算。超时与宿主 deadline 联动、失败 fail-loud（协议码）是既有护栏行为；本记录仅提示：端点切换后的真实延迟分布需要在灰度观察，不构成契约违反。

## 结论

新端点 `/api/v1/systemone` 接受 PD 生产信封（字符串 state + provider 锁定），回显 PD 身份校验可接受的 model 别名、provider 标识与完整 noul 问题集，**PD 全部响应校验护栏在新端点实证通过**。评审 P1-1 的"仓库内 wire 兼容证据"缺口由本记录闭环。