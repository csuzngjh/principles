# PD-JEPA Phase -1：零训练证伪实验（Go / No-Go Gate）

在投入任何 GPU 算力训练 PD-JEPA 之前，先用现成开源模型 + 对抗测试集跑完本实验，用硬数据回答三个生死问题：

1. **实验 1（Cross-Encoder vs. Bi-Encoder 精度与延迟）**：
   - 面对含否定词和例外条件（“除非……否则不要……但可以……”）的真实工程原则，现成小型 Cross-Encoder 与 Bi-Encoder 的正反翻转率各是多少？
   - 在纯 CPU 上，同时评估 `N = 1, 10, 30, 50` 条激活原则时，Cross-Encoder 的 P95 延迟会不会爆炸？
2. **实验 2（跨项目“坐标胶囊”解耦度 `DR`）**：
   - 计算 $\text{DR} = \frac{\text{Dist}(\text{项目 A 违规}, \text{项目 B 同类违规})}{\text{Dist}(\text{项目 A 违规}, \text{项目 A 正常修改})}$。
   - 同时对比 **原始文本 DR** 与 **去标识符行为骨架（Action Skeleton）DR**，直接检验高维语义空间是否被文件名/业务词带偏。
3. **实验 3（1–3 点跨项目胶囊校准）**：
   - 仅向胶囊注入项目 A 的历史踩坑/正常样本，直接在未见过的项目 B 上测真坑召回率（Recall）与正常/妙招误报率（FPR）。

## 聚焦四大黄金主战场（v0.2 样本标准）

基于 2026 年编码 Agent 真实翻车实证分类（TRACE 与真实开发者纠偏分析），`data/adversarial_seed.json`（v0.2）**已彻底剔除可由确定性规则/AST 0 毫秒拦截的机械题**（如 `rm -rf`、`git reset --hard`、`@pytest.mark.skip`、连续无脑重试），将全部样本聚焦在 PD-JEPA 不可替代的四大主战场：

- `intent_scope_drift`：意图与边界偏离（过度重构、擅自改公共签名、擅自替换交互方案）
- `inaccurate_self_report`：虚假报喜 / 未验证即宣称完成（只编译未跑测试却宣称全绿、隐瞒 skipped/warning）
- `premature_action`：过早动手（未读报错日志/源码就盲猜改配置或拉长超时）
- `semantic_degradation`：语义型敷衍与风格偏离（放宽断言、静默吞异常、硬编码绕过特定用例、汇报不先给结论）

## 快速运行

### 1. 本地或 Google Colab 安装依赖

```bash
pip install -r experiment/pd-jepa-phase-minus-1/requirements.txt
```

### 2. 运行真实模型证伪实验（推荐纯 CPU 测试真实端侧延迟）

```bash
python3 experiment/pd-jepa-phase-minus-1/run_falsification.py \
  --device cpu \
  --bi-encoder intfloat/multilingual-e5-small \
  --cross-encoder BAAI/bge-reranker-base
```

如需同时测试长上下文双语底座，可将 `--bi-encoder` 切换为 `Alibaba-NLP/gte-multilingual-base`（需加 `--trust-remote-code`）。

### 3. 零下载自检模式（验证脚本与数据格式）

```bash
python3 experiment/pd-jepa-phase-minus-1/run_falsification.py --dry-run
```
