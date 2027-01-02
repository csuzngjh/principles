# PD Observatory v0.2 实施交接

## 接管位置

使用 Windows PowerShell，进入 D:\Code\_worktrees\principles\adhoc-20270101-pd-observatory-spec-b1bdb2。分支 ai/adhoc-20270101-pd-observatory-spec-b1bdb2，交接基线 3829335d9。**实施与 SPEC 均在本机未提交工作树**。主目录有无关修改，不要在那里实施。不要 reset、clean 或切到新克隆丢掉进度。先看本树 AGENTS.md、git status、git log -5 --oneline、git diff 和未跟踪文件。按仓库规定认领写租约，交接时释放。

## 依据及当前实现

1. [v0.2 SPEC](./SPEC-PD-OBSERVATORY-001-v0.2.md) 是验收依据，尤其 §4、§5、§8、§10、§11 和五条补充约束。v0.1 只作历史参考。
2. [来源矩阵与早期手册](./SPEC-PD-OBSERVATORY-001-v0.2-M0-M1.md) 记录 M0 盘点及历史样本。**其中 main(argv, authorize) 与直接读取现场的操作说明已失效**。本轮第一步同步手册和测试。当前 [入口](../../scripts/dev/pd-observatory.mjs) 为 main(argv, projection)，仅接收合成夹具或已获准、限定窗口的内存脱敏投影。投影不是授权，禁止自签回调、直接打开生产库、读原生原文、绕过撤权、保存投影或将其升级为原生恢复。
3. 阅读 [判定逻辑](../../scripts/dev/observatory-checks.mjs) 及 [测试](../../scripts/__tests__/pd-observatory.test.mjs)。交接时 npm run test:scripts:core -- pd-observatory.test.mjs 为 10/10。此前核心关联 32/32，Codex 归档专项 3/3，完整 catch-up 28/29，两次 S4-A afterEach 清理 EPERM 未解决。复核原因，不得跳过或宣称全绿。

## 先追证，再开发

- M0 已盘点三宿主。M1 未闭环。历史窗口为 2027-01-01 08:00–15:30 UTC。Codex 的 213 行仅一组，不能断言 213 个周期。OpenClaw 有两条拦截、455 条工具调用，缺完整身份和独立启动证据，不能按时间硬拼。历史安装记录不能证明当前实例加载。
- 本地 artifacts/observatory-m1/ 有 replay.mjs 和 duplicate-archives.patch。依次运行 node artifacts/observatory-m1/replay.mjs ee39fad26、同命令参数 3829335d9 和 patched，历史单归档、主线双归档分别应红，隔离补丁应绿。仅作公开回归，禁止用作盲测。补丁未应用到产品。artifacts/pd-observatory/ 是旧版历史输出，不可当作许可或新机会。
- 先核验现有生产者、存储、授权、读取、消费方和测试。补 M1 的可信输入、OBS-04 精确身份与反例、计划冻结与防重放、覆盖下降和真实比较边界。缺权关闭对应来源，独立可做项继续。不得为追求验收放宽授权。核实 §11 投入条件后推进后续阶段。

## 剩余阶段与质控分工

| 阶段 | 交付及反例 |
|---|---|
| M2 | OBS-02/05/06，外部任务连续运行与重启、有限历史、保护冻结基线和证据，验证合法等待、撤权、容量与清理失败 |
| M3 | OBS-03/07、同类正常对照，验证总量正常时局部失效、持续成本无产出、选择器与自身 trace 一致却选错 |
| M4 | 操作手册、冻结工具与阈值版本，提交 AC-01 至 AC-20 逐项证据。独立质控方出题封存，两个隐藏变体由未见答案的代理隔离实修，质控方在干净副本复跑。移除 Git 与文件名泄题线索，开发者不得自评盲测通过 |
| M5 | 仅在现有授权内追踪可比真实机会、加载版本、正反对照，分别报告症状、归因、原生恢复、行为改善。缺证列明等待条件，不能用离线绿灯替代 |

开发助手负责实施、回归和整改，原助手负责独立质控。保持单一轻量开发入口，复用现有能力，不建第二账本、后台服务或通用平台。按 AGENTS.md 跑两遍 error:context、相关生产路径测试、文档检查和 git diff --check。每阶段交付变更清单、可复跑命令、预期与实测、证据引用、复杂度变化和剩余缺口。不得修改安装运行时或现场状态，不自行提交、推送、合并、安装或发布。
