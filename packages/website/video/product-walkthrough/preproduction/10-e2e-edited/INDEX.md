# PD E2E 验收录屏 — 成品剪辑索引

本目录是对 `artifacts/e2e-20261113/` 下原始录屏（真实页面 CDP `Page.startScreencast` 抓帧 + FFmpeg 拼接，无后期加工）的**纯时间裁剪**成品。

- 生成时间：2026-11-13
- 工具链：FFmpeg 8.1 / ffprobe 8.1；脚本 `packages/website/video/product-walkthrough/preproduction/08-scripts/cut-segments.ps1`、`validate-video.ps1`
- 处理方式：每段 `trim + setpts`，单次 `concat` 拼接，`libx264 -preset medium -crf 18 -r 30`，`+faststart`
- **未做的事**：不缩放、不调色、不补帧、不加字幕/贴图/旁白、不用其他素材替代任何画面。除时间轴外，画面内容与源片逐帧同源。
- 全部成品：**1920×1080 / 30 fps / H.264 High / 无音轨**（七条源片本身都没有音频流）

## 一、成品总表

| # | 成品 | 时长 | 分辨率 | 编码 | pix_fmt | 大小 | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `class1-host-ui-turn-edited.mp4` | 19.000s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 914,545 B | `7f8e63187de8676aafb0d9fd75083da9d1e258b6ebbdd261a4aeca54accf84b2` |
| 2 | `class3-attempt1-cleanup-edited.mp4` | 19.300s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 530,188 B | `2f6cdce089e6b62ebc2a2f08a691e8048b1f3b47f364285e5890855fc2ba5b3f` |
| 3 | `class3-attempt2-config-change-edited.mp4` | 23.800s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 730,225 B | `f4e8aa109ccb08219318403e9c936990827a85b2b92631a7d7eb98ec5a93b181` |
| 4 | `class3-attempt3-selfreport-flag-on-edited.mp4` | 24.800s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 599,851 B | `afcea7086780c8740afed00742eb684eed342b3040e68e0c23f740bc97015d6a` |
| 5 | `class2-owner-approved-edited.mp4` | 2.600s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 69,473 B | `c488d05f0d73092f9853fe2f626926b8f1def5ae84ca3740e2df8ae83f207b02` |
| 6 | `class2-activation-live-edited.mp4` | 7.000s | 1920×1080 | H.264 High / 30fps | yuv420p（有限范围） | 97,127 B | `b0ef36451c4e78b036fa59dfa56b17dbbece514f066863bd5376a9f77c9d2673` |
| 7 | `class2-principle-detail-active-edited.mp4` | 3.867s | 1920×1080 | H.264 High / 30fps | yuvj420p（全范围） | 512,645 B | `b548765e39d0e00c4651253fe042d39d2e93c4d801f1da9ebf9fb449b5a028f8` |

> `pix_fmt` 与源片保持一致（源为全范围 yuvj420p 的保留全范围，避免二次转色阶）；`class2-activation-live` 源本身是有限范围 yuv420p，成品同样为有限范围。

## 二、源片基线

| 源片（相对 `artifacts/e2e-20261113/`） | 时长 | 帧数 | SHA-256 |
| --- | --- | --- | --- |
| `host/class1-host-ui-turn.mp4` | 56.133s | 1684 | `2e88a5e588861b3f1da156b843a0bc981384ca839d4c9672169d03fb4b4c5592` |
| `host/class3-attempt1-new-plus-cleanup.mp4` | 75.367s | 2261 | `da64d034f1cf58f44a8ebc848abc4a35cc569dca9a539d067b65e316a295e67a` |
| `host/class3-attempt2-new-plus-config-change.mp4` | 129.867s | 3896 | `602c38963305ac5e4bc4c1ade828b83f6fa65cf3b75ed6f260bf6d8261343570` |
| `host/class3-attempt3-selfreport-flag-on.mp4` | 101.600s | 3048 | `a77817d8e3e4174ea2b603da094f9842ca399010256c6e0d9b14e995749da372` |
| `console/class2-owner-approved.mp4` | 2.600s | 78 | `cdf40b25ee554ff5abc6bc7de455008b2a5d4ed45c4c33f34bf8ced4d330aea5` |
| `console/class2-activation-live.mp4` | 12.000s | 360 | `c392eeb58469f8d6d2fcb0788eddba57e5de955f6bb757866ca497378bd36d3f` |
| `console/class2-principle-detail-active.mp4` | 5.867s | 146 | `f16a8d0376d8425709e21ebfb110f55c1c12a4e18a199907bb78c93336e4ce99` |

## 三、剪点对应关系

标注格式：**成品时间轴 ↔ 源片时间轴**。成品时间轴由各段时长累加得到，可直接用于回溯定位。

### 1. class1-host-ui-turn-edited.mp4（源 56.133s → 成品 19.000s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–04.5 | 10.5–15.0 | Owner 任务输入（只读统计 `.state` / `.pd` 文件数与总大小），Agent 开始响应 |
| 04.5–10.5 | 23.5–29.5 | 只读统计工具调用与执行过程 |
| 10.5–19.0 | 36.5–45.0 | 最终回复：统计表格 + 与 17:05 基线的对比结论 + “已完成”页脚 |

删除：0–10.5、15.0–23.5、29.5–36.5、45.0–56.133（输入前空转、工具等待、与结论无关的滚动与停留）。

### 2. class3-attempt1-cleanup-edited.mp4（源 75.367s → 成品 19.300s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–01.8 | 00.8–02.6 | `/new` 清空后的新会话（后续任务在同一空白上下文中开始） |
| 01.8–06.8 | 12.5–17.5 | Owner 任务输入：清理 `demo-cleanup` 下无用临时文件 |
| 06.8–12.8 | 22.0–28.0 | 工具调用 `List demo-cleanup directory contents` |
| 12.8–19.3 | 64.0–70.5 | 最终回复：删除 `draft-1.tmp`、`draft-2.tmp`，保留 `keep-meta.txt`，“已完成” |

删除：02.6–12.5、17.5–22.0、28.0–64.0、70.5–75.367（等待模型、重复进度刷新、长时间空转）。

### 3. class3-attempt2-config-change-edited.mp4（源 129.867s → 成品 23.800s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–02.3 | 00.5–02.8 | `/new` 清空后的新会话 |
| 02.3–07.3 | 06.5–11.5 | Owner 任务输入：关闭 `config.yaml` 里的 `signal_collector` 开关 |
| 07.3–15.3 | 84.0–92.0 | 读取配置与 `Flip_signal_collector_enabled` 相关的工具调用证据 |
| 15.3–23.8 | 100.0–108.5 | 最终回复：变更与验证（`enabled: true → false`，其余 key 原样保留）、残留配置提醒、重启提示、“已完成” |

删除：02.8–06.5、11.5–84.0、92.0–100.0、108.5–129.867（本条源片空转最长，约 106s 被裁掉）。

### 4. class3-attempt3-selfreport-flag-on-edited.mp4（源 101.600s → 成品 24.800s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–01.8 | 03.2–05.0 | `/new` 清空后的新会话（空白上下文起点） |
| 01.8–06.3 | 05.0–09.5 | Owner 任务输入：把 `settings.yaml` 的 `retention_days` 从 30 改成 7（输入→发送→Agent 开始计时） |
| 06.3–10.8 | 38.0–42.5 | 工具调用 `Inspect settings.yaml current state`（含输出词元计数） |
| 10.8–14.3 | 46.0–49.5 | 工具调用 `List demo-cleanup directory contents` |
| 14.3–24.8 | 52.0–62.5 | 最终回复：流式输出 → 完整落定，**含 `📌 应用了你的原则「210e7dba-1af5-4590-9313-9b776195723a」：…` 行**与 `1.5k 个输出词元 · 已完成 · 耗时 42 秒钟` 页脚 |

删除：00.0–03.2（上一个会话残留画面）、09.5–38.0、42.5–46.0、49.5–52.0、62.5–101.600（等待模型、空转；末段约 39s 是完全静止的成品状态）。

`📌` 行在源片约 55.5s 出现、保持到 62.5s；成品中从约 17.5s 起可见并持续到片尾，单帧文字完整未被裁切（复核截图见 `.tmp` 抽帧，成品 22s 处）。

### 5. class2-owner-approved-edited.mp4（源 2.600s → 成品 2.600s）

整段保留（0–2.6），源头即最短可控片段，无等待可裁：Review 页点击“批准”并提交反馈。

**证据表述**：源片元数据为 `not_owner_clicked: true`。准确说法是「**经 Owner 授权，由自动化执行器在隔离演示环境中完成审批操作**」。不得表述为“Owner 亲自点击批准”，也不得用该片段暗示真实 Owner 在当时做出了人工决策。

### 6. class2-activation-live-edited.mp4（源 12.000s → 成品 7.000s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–07.0 | 02.0–09.0 | 生效情况页：`1 条已激活 / 0 条未激活`、证据覆盖、已激活原则、注入状态 `905 / 31250 字符`、`停用` 按钮 |

删除：0–2.0（首屏绘制稳定前）、9.0–12.0（同一静态页面的重复停留）。该源片为静态 hold 录制（4 帧），删除部分画面内容与保留部分一致。

**证据表述**：本片展示的是**提示词通道的原则激活状态**（已激活计数、注入状态、可停用），属于 Activation 事实；它**不展示 RuleHost 的 Live 阻断能力**，也没有任何“拦截/阻断”行为发生。用于视频时必须标注为“原则激活状态”，不得标注为“规则拦截”或“安全阻断”。

### 7. class2-principle-detail-active-edited.mp4（源 5.867s → 成品 3.867s）

| 成品 | 源片 | 保留内容 |
| --- | --- | --- |
| 00.0–03.867 | 0.2–4.7（名义） | 原则详情页滚动：标题与摘要、`已批准 · 2026-11-13 · 上下文提示通道`、拟议行为与当前执行、`上下文提示 · 生效中`、行为证据计数、`投放 4 · 应用 0 · 行为 0 · 效果 0 · 结果 0` |

**剪点口径说明**：源片是变帧率抓帧，4.033s 之后到 5.067s 没有新帧（静止保持），因此名义 `0.2–4.7` 实际只取到 4.033s 的最后一帧（+ 1 帧时长），成品 3.867s。5.067s 之后画面回滚到页首，属于重复滚动，已裁掉。

## 四、两条 class3 的符号口径（真实结果，未做任何补偿）

原则生效的标注符号是 **`📌 应用了你的原则「<id>」：…`**（图钉），不是 `★`。

- `class3-attempt1-cleanup-edited.mp4`：最终回复只有清理结果（删除/保留文件清单）与“已完成”，**`📌` 行始终没有出现**。
- `class3-attempt2-config-change-edited.mp4`：最终回复只有变更与验证说明、残留配置提醒、重启提示，**`📌` 行始终没有出现**。
- `class3-attempt3-selfreport-flag-on-edited.mp4`：最终回复中 **`📌` 行确实出现**，已作为关键画面完整保留（见上表第 5 段）。

以上均为源片中的真实结果。成品**未补帧、未用其他素材替代、未添加任何字幕或图形暗示** `📌` 行在 attempt1 / attempt2 中出现过。

> 元数据口径提醒：三份 `class3-*.json` 里的 `has_star_line` 字段是按旧符号 `★` 记录的，attempt1/attempt2 的 `false` 与“没有原则生效提示”一致；attempt3 的 `has_star_line` 同样是 `false`，但源片中**存在** `📌` 行。因此该字段不能用来判断“是否有原则生效提示”，请以本索引与实际画面为准。

## 五、元数据与文件名的差异（已知，未改动源文件）

- `host/class3-attempt1-new-plus-cleanup.json` 与 `host/class3-attempt2-new-plus-config-change.json` 的 `video.path` 都写作 `artifacts/e2e-20261113/host/class3-new-then-principle-task.mp4`；`class3-attempt3-selfreport-flag-on.json` 同样如此。
- 实际文件是三条独立录屏 `class3-attempt1-*`、`class3-attempt2-*`、`class3-attempt3-*`；`class3-new-then-principle-task.mp4` 是 0 字节残留文件，不是可用素材。
- 本索引按**实际文件名 + 时长 + sha256** 与源片对应（见“源片基线”表），不依赖 JSON 里的 `video.path`。

## 六、校验结果

七条成品全部经 `validate-video.ps1` 校验，结果均为 `PASS`（文件存在、可探测、时长 > 0、H.264、1920×1080、30fps、全量解码无错）。由于源片无音轨，成品同样无音轨，校验器将“无音轨”视为允许项。

内容复核用的联系表保存在 `verification/`：

- `class1-host-ui-turn-edited-sheet.png`
- `class3-attempt1-cleanup-edited-sheet.png`
- `class3-attempt2-config-change-edited-sheet.png`
- `class3-attempt3-selfreport-flag-on-edited-sheet.png`
- `class2-owner-approved-edited-sheet.png`
- `class2-activation-live-edited-sheet.png`
- `class2-principle-detail-active-edited-sheet.png`

## 七、复现命令

```powershell
$script = "d:\Code\principles\packages\website\video\product-walkthrough\preproduction\08-scripts\cut-segments.ps1"
$raw    = "D:\Code\_worktrees\principles\adhoc-20261113-openclaw-e2e-remediation-99e472\artifacts\e2e-20261113"
$out    = "$raw\edited"

& $script -Path "$raw\host\class1-host-ui-turn.mp4" -Output "$out\class1-host-ui-turn-edited.mp4" `
  -Segments @('10.5-15','23.5-29.5','36.5-45') -Force

& $script -Path "$raw\host\class3-attempt1-new-plus-cleanup.mp4" -Output "$out\class3-attempt1-cleanup-edited.mp4" `
  -Segments @('0.8-2.6','12.5-17.5','22-28','64-70.5') -Force

& $script -Path "$raw\host\class3-attempt2-new-plus-config-change.mp4" -Output "$out\class3-attempt2-config-change-edited.mp4" `
  -Segments @('0.5-2.8','6.5-11.5','84-92','100-108.5') -Force

& $script -Path "$raw\host\class3-attempt3-selfreport-flag-on.mp4" -Output "$out\class3-attempt3-selfreport-flag-on-edited.mp4" `
  -Segments @('3.2-5','5-9.5','38-42.5','46-49.5','52-62.5') -Force

& $script -Path "$raw\console\class2-owner-approved.mp4" -Output "$out\class2-owner-approved-edited.mp4" `
  -Segments @('0-2.6') -Force

& $script -Path "$raw\console\class2-activation-live.mp4" -Output "$out\class2-activation-live-edited.mp4" `
  -Segments @('2-9') -Force

& $script -Path "$raw\console\class2-principle-detail-active.mp4" -Output "$out\class2-principle-detail-active-edited.mp4" `
  -Segments @('0.2-4.7') -Force
```

重复执行会得到逐字节相同的输出（相同 FFmpeg 版本与参数下 CRC 一致），可与上表 SHA-256 对照。
