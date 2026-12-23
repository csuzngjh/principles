Feature: Principle Receipt — 软原则自述行 (PRI-532, PRI-755 校验)
  原则指令块无条件要求 agent 在原则真正改变其行为时于回复末尾
  追加一行 📌 自述（引用 directive id）；llm_output / before_message_write
  捕获该标记并写入 self_reported 履历（每原则×会话去重）。
  诚实边界：自述是 agent 自述（probabilistic），标记文本按不可信数据处理；
  捕获侧在同工作区、同会话、同一个宿主运行中查找该原则唯一的 prompt 提交回执；
  未注入、缺少宿主运行标识、已超过原始证据保留期的提交回执或在同次运行出现多个版本时，不写新自述，只发告警；
  过时的 principle_receipt_self_report=false 配置不会关闭该内置能力。

  Scenario: 渲染原则指令块——默认包含自述要求
    When 渲染原则指令块
    Then 输出包含自述格式行「📌 应用了你的原则」
    And 输出包含"每原则每会话至多一行"约束
    And 输出指示使用 directive 的 id

  Scenario: 捕获标记行——id 在注入集合中，写入 self_reported 履历行
    Given 会话 sess-sr 已注入原则 princ-A
    When assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-sr）
    Then principle_applications 新增一行 kind=self_reported level=effect
    And 该行 principle_id=princ-A、session_id=sess-sr、digest 为自述内容的 sha256 指纹

  Scenario: 标记引用未注入的原则——不写履历、发告警
    Given 会话 sess-sr 已注入原则 princ-A
    When assistant 回复包含「📌 应用了你的原则「princ-B」：自称用了别的原则」（会话 sess-sr）
    Then principle_applications 没有新增任何 self_reported 行
    And 捕获侧发出未验证告警

  Scenario: 会话没有注入记录——标记不可验证，不写履历
    When assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-fresh）
    Then principle_applications 没有新增任何 self_reported 行
    And 捕获侧发出未验证告警

  Scenario: 迟到回调自报的是另一次运行注入的原则——本次运行无该原则的提交回执，不写履历、发告警
    Given 会话 sess-stale 已注入原则 princ-A
    And princ-A 的提交回执属于 sess-stale 的另一次宿主运行
    When assistant 回复包含「📌 应用了你的原则「princ-A」：上一轮用过」（会话 sess-stale）
    Then principle_applications 没有新增任何 self_reported 行
    And 捕获侧发出未验证告警

  Scenario: 同会话同原则重复标记——只记一行
    Given 会话 sess-dup 已注入原则 princ-A
    When 同一会话的两次 assistant 回复包含相同原则的标记行
    Then principle_applications 只有一行 kind=self_reported

  Scenario: 畸形标记——不写行、不抛错
    Given 会话 sess-bad 已注入原则 princ-A
    When assistant 回复包含空 id 与超长 id 的伪标记行
    Then principle_applications 没有新增任何 self_reported 行

  Scenario: 过时关闭配置不阻断已验证自述捕获
    Given 存在过时的 principle_receipt_self_report 关闭配置
    And 会话 sess-sr 已注入原则 princ-A
    When assistant 回复包含「📌 应用了你的原则「princ-A」：先读文档再动手」（会话 sess-sr）
    Then principle_applications 新增一行 kind=self_reported level=effect
