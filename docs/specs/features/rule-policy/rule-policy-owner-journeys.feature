@rule-policy @owner-journey
Feature: RulePolicy Owner 核心旅程（提醒升级 / 申辩额度 / 自我改进链）

  对应 SPEC-PD-RULE-POLICY-001 测试策略的 BDD 一行：
  "被提醒 → 忽略 → 被拦 → 登记 → 放行；被拦 → 申辩 → 放行 → 额度用完再拦；
   Owner 标'拦错了' → 改进版通过标注用例 → 试跑 → 批准"。

  执行语义权威：SPEC §"先提醒，不听再拦，还允许有理由地申辩"——
  会话内提醒可升级为拦截；登记（declare verify）按新鲜度放行；
  申辩在会话新鲜度内覆盖本会话之后同一规则的触发，额度限制每会话申辩次数；
  改进版必须通过全部标注用例、试跑完成后由 Owner 批准才替换。

  Background:
    Given 一个已种入 live 写验证规则的临时治理工作区

  @escalation @declare-verify
  Scenario: 被提醒 → 忽略 → 被拦 → 登记 → 放行
    When 宿主对项目内文件发起写调用
    Then live 判决为提醒且事件被放行
    When 同一会话忽略提醒再次发起写调用达到升级次数
    Then live 判决升级为拦截
    When 该会话登记了有效的 verify 后再次发起写调用
    Then live 判决放行该次写调用

  @waiver-quota
  Scenario: 被拦 → 申辩 → 放行 → 额度用完再拦
    Given 该规则的申辩额度为 1 且起始档位为拦截
    When 宿主对项目内文件发起写调用
    Then live 判决为拦截
    When 该会话以理由申辩该规则
    Then 之后的写调用被放行
    When 该会话再次以理由申辩该规则
    Then 申辩因额度用完被拒绝
    And 本会话内已申辩规则的写调用仍被放行

  @self-improvement @mutation-sensitive
  Scenario: Owner 标"拦错了" → 改进版通过标注用例 → 试跑 → 批准
    Given 两次 false_positive 标注已写入账本
    When 改进流程用桩模型产出缩窄触发器的候选版本
    Then 候选版本的持久化报告显示全部标注用例通过
    When 挑战者试跑完成且 Owner 通过真实 CLI 批准
    Then 候选版本成为 live 且原始版本退役

  @draft-not-declared
  Scenario: 仅写入草稿文件但未登记不视为已声明
    When 宿主仅在项目 modes 目录写入草稿 JSON 文件而未登记
    Then 该会话不存在已登记的声明记录
    And 忽略提醒后再次发起写调用仍被拦截

  @invalid-declaration-refused
  Scenario: 无效声明被结构化拒绝且不写入任何记录
    When 宿主通过真实 CLI 提交无效的声明文件
    Then CLI 返回结构化拒绝且退出码为 1
    And 该会话的声明记录数量仍为 0

  @register-then-act
  Scenario: 先登记再执行成功并精确关联修订号
    When 宿主通过真实 CLI 登记有效的 verify 声明
    Then CLI 返回已登记的修订号且可被查询到
    When 该会话随后发起写调用
    Then live 判决放行该次写调用

  @no-fabricated-deviation
  Scenario: 正确完成无需声明的只读任务不会伪造偏差记录
    When 宿主对项目内文件发起只读调用且未提交声明
    Then live 判决放行该次只读调用且不产生规则偏差记录
