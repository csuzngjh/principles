---
'@principles/core': minor
'@principles/host-runtime': minor
create-principles-disciple: patch
---

Adaptive Activation「方案 A+」：借力 pi-ai 分类器目录（catalogProvider 投影模式）

- @principles/core：新增分类器目录投影（listClassifierModels / findClassifierModel / classifierDefaultApiKeyEnv，经 pdProviderCatalog 门面暴露）；AdaptiveActivationConfig 新增 catalogProvider 字段与双模式校验（catalog 命中派生端点、endpoint 冲突硬报错、未命中硬报错、默认凭据 env 回退、present-but-invalid apiKeyEnv 硬报错）。
- @principles/host-runtime：resolveAdaptiveSelectionModel 接入目录解析；发包与仲裁护栏零改动（单次 POST、0 重试、2s 超时、64KB 封顶、redirect:error、provider 锁定、model 身份校验、本地阈值仲裁）。
- create-principles-disciple：installer payload 内的 pd-console 兼容改（catalog 感知配置态判定与投影显示、服务预设写入剔除 catalogProvider，形状稳定、无新 UI 字段）；决策端点常量随本 payload 切换为 /api/v1/systemone（wire 兼容性由 PD 协议模块实弹探针验证，见 docs/implementation-reports/adaptive-activation-systemone-endpoint/PROBE_EVIDENCE.md）。老配置 100% 向后兼容。