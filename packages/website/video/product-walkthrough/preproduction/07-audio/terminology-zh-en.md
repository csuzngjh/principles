# PD Product Video — Bilingual Terminology

Use one term per concept in every language. Do not alternate synonyms inside the
same video. Chinese copy follows the product UI; English copy follows the
website.

| Concept | 中文 | English | Meaning in PD | Do not say |
| --- | --- | --- | --- | --- |
| Behavior pain | 行为痛点 | behavior pain | An Owner-relevant correction or failure that can be traced to evidence | "error score", "KPI" |
| Evidence | 行为证据 | behavior evidence | The captured record behind a pain: what the agent did, where, and when | "proof of intent" |
| Diagnosis | 诊断 | diagnosis | A root-cause hypothesis derived from evidence | "verdict", "blame" |
| Principle proposal | 原则建议 | principle proposal | A reviewable draft that may become a principle | "auto-fix", "learned rule" |
| Principle | 原则 | principle | An Owner-approved behavior rule | "system prompt", "memory" |
| Owner | 所有者 | Owner | The person who reviews, approves, rejects, defers and withdraws | "admin", "superuser" |
| Agent | 智能体 | Agent | The AI that executes tasks | "assistant" (when contrasting roles) |
| Activation | 启用 | activation | Making an approved principle influence runtime behavior | "training", "fine-tuning" |
| Shadow | 影子模式 | shadow mode | Observe only; records what a rule would do; cannot block | "dry run" (for runtime) |
| Live | 生效模式 | live mode | The rule can enforce after explicit Owner promotion | "enabled by default" |
| RuleHost | 规则宿主 | RuleHost | Runtime tool-call governance layer | "firewall" |
| Prompt governance | 提示治理 | prompt governance | Soft channel: approved principles injected as context | "hard enforcement" |
| Fail-open | 失败放行 | fail-open | If PD fails, the host continues; PD never blocks because of its own failure | "safe mode" |
| Rollback | 回滚 / 撤回 | rollback / withdraw | Reversible deactivation of an activated principle | "delete history" |
| Defer | 暂缓 | defer | Keep the proposal without activating it | "ignore" |
| Reject | 拒绝 | reject | Explicitly decline a proposal | "delete" |
| Observable | 可观察 | observable | The Owner can see what happened and why | "automatic" |

## Pronunciation and casing

- `PD` is read letter by letter: "P-D". Never "peed".
- `RuleHost` is one word, stress on "Rule".
- `OpenClaw` and `Codex` are product names; keep their casing.
- Chinese subtitle line breaks must not split a term ("原则 / 建议" is wrong).

## Forbidden claims in narration

- "PD trains the model." — PD never changes model weights.
- "PD automatically learns everything you correct." — grouping is bounded and
  reviewable, not universal.
- "Every mistake becomes a principle." — explicitly false.
- "Rules block by default." — RuleHost starts in shadow; live needs Owner
  promotion.
