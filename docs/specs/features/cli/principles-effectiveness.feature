@cli-contract @observability
Feature: CLI principles effectiveness 原则有效性只读报告命令

  对应 SPEC-PD-PIPELINE-SPINE-001 §6 Phase 5 / cli-1、cli-2、cli-5、cli-6、cli-7。
  pd principles effectiveness --principle-id <id> [-w <workspace>] [--json]
  是「这条原则送到了吗、有行为证据吗、老问题又出现了吗」的 Owner 可见只读出口
  （PRI-1295）。它只统计已有记录：不写入任何 PD 状态（账本、state.db、trajectory.db），
  不评分、不排名、不算成功率。与所有 pd 命令一样，命令行入口会在已有的遥测日志里
  追加一行调用记录；那是使用记录，不是 PD 状态，由 cli-invocation-log 自己的契约测试覆盖。
  以下场景在进程内直接调用命令处理函数，比对的是整个工作区目录。

  Background:
    Given 一个可用的 pd-cli 可执行文件

  @cli-1 @principles-effectiveness
  Scenario: --json 输出是严格的单一 JSON 对象
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <已激活原则> --json"
    Then stdout 是严格的单一 JSON 对象
    And 该 JSON 对象可以被 JSON.parse 解析
    And stdout 不包含任何 banner 或 heading
    And 退出码为 0

  @principles-effectiveness
  Scenario: 报告给出三组证据与一个如实结论，不含原则正文
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <已激活原则> --json"
    Then 该 JSON 对象的 schemaVersion 字段为 "pd.principle-effectiveness.v1"
    And 该 JSON 对象的 verdict 字段为 "insufficient_evidence"
    And 该 JSON 对象包含 delivery 证据组
    And 该 JSON 对象包含 behaviorEvidence 证据组
    And 该 JSON 对象包含 sameAnchorPainRecurrence 证据组
    And 该 JSON 对象的 missingEvidence 字段包含 "no_behavior_evidence"
    And 该 JSON 对象的 semantics 字段说明拦截记录不等于原则有效
    And 该 JSON 对象的 semantics 字段说明送达记录数与会话数口径不同
    And 该 JSON 对象不包含原则正文
    And 该 JSON 对象不包含任何分数或排名字段

  @cli-5 @principles-effectiveness
  Scenario: 命令处理函数不写入任何 PD 状态（账本与数据库零写入）
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <已激活原则> --json"
    Then 工作区文件在命令前后逐字节一致
    And 工作区目录清单在命令前后一致

  @cli-6 @principles-effectiveness
  Scenario: 缺少 --principle-id 时退出码为 1，并在 stderr 给出原因与下一步
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --json"
    Then 退出码为 1
    And stdout 为空
    And stderr 是包含 reason 与 nextAction 的单一 JSON 对象
    And 工作区目录清单在命令前后一致

  @cli-6 @principles-effectiveness
  Scenario: 原则不在账本时退出码为 1，报告说明原因与下一步
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <未知原则> --json"
    Then stdout 是严格的单一 JSON 对象
    And 该 JSON 对象的 status 字段为 "principle_not_found"
    And 该 JSON 对象包含 nextAction 字段
    And 退出码为 1

  @cli-6 @principles-effectiveness
  Scenario: 原则编号是对象继承来的名字（如 __proto__）时不是账本里的原则：退出码为 1
    Given 一个原则已激活但没有任何行为证据的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <继承来的名字> --json"
    Then stdout 是严格的单一 JSON 对象
    And 该 JSON 对象的 status 字段为 "principle_not_found"
    And 该 JSON 对象包含 nextAction 字段
    And 退出码为 1

  @cli-6 @principles-effectiveness
  Scenario: 缺少轨迹库时如实降级：status 为 degraded、说明下一步、退出码为 0
    Given 一个原则已激活且缺少轨迹库的临时工作区
    When operator 执行 "pd principles effectiveness --principle-id <已激活原则> --json"
    Then stdout 是严格的单一 JSON 对象
    And 该 JSON 对象的 status 字段为 "degraded"
    And 该 JSON 对象包含 nextAction 字段
    And 该 JSON 对象的 missingEvidence 字段包含 "trajectory_db_unavailable"
    And 退出码为 0
