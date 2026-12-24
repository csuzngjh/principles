@console @ingestion-usage
功能: 采集健康 — 原则使用与采集断点（按宿主）
  Owner 在"采集健康"页按宿主查看最近真实交互、注入（injection）、自报与可验证行为；
  内部会话单列且默认折叠；未采集（not_collected）与未发现（not_found）分开显示；注入不等于行为改善。

  背景:
    假如 一个隔离的合成工作区（临时目录，不读生产库）

  @usage-empty
  场景: 空库时用"未初始化"，不显示 0
    当 打开"采集健康"页的"原则使用与采集断点"分段
    那么 三张宿主卡都显示"未初始化"或"未采集"
    并且 不出现"0 次注入"作为"没有使用"的结论

  @usage-internal
  场景: 内部会话只进内部桶，合计只算其余会话
    假如 其余会话 2 次注入、内部会话 5 次注入
    当 读取该分段
    那么 "其余会话"为 2，内部会话为 5（默认折叠）
    并且 合计不包含内部会话

  @usage-not-collected
  场景: 宿主不产生的事实显示"未采集"而不是 0
    假如 Codex 的能力声明中自报（self_report）为 unsupported
    当 查看 Codex 卡片的自报一行
    那么 显示"未采集（该宿主不产生）"

  @usage-abandoned
  场景: 确认失败显示原因与数量
    假如 openclaw 有 3 条 abandoned 且原因是 attempts exhausted (5): classifier unavailable
    当 查看 OpenClaw 卡片的断点
    那么 显示 3 条"分类服务不可用"

  @usage-injection-note
  场景: 注入不被当作行为改善
    当 打开"采集健康"页的"原则使用与采集断点"分段
    那么 页面固定显示"注入不等于行为改变"的口径行
    并且 注入与可验证行为分两个段落展示，不合并、不评分
