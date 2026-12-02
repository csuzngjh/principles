# TECHNICAL_REPORT — HyperFrames 35 秒样片

## 一、环境与版本（本机实测）

| 组件 | 版本 / 状态 | 来源 |
| --- | --- | --- |
| HyperFrames | **0.9.41** | 全局安装 `C:\Users\Administrator\AppData\Roaming\npm\hyperframes.ps1`，未升级、未重装 |
| GSAP | **3.15.0** | 取自 HyperFrames 内置 `dist/vendor/npm/gsap@3.15.0`，复制为工程内 `assets/vendor/gsap.min.js` |
| FFmpeg / ffprobe | 8.1 | 系统 PATH |
| Node.js | v26.12.1 | 系统 PATH |
| 浏览器 | 由 HyperFrames 探测到的 Chrome headless shell（硬件 GPU） | `hyperframes doctor` 全部通过 |
| 中文 TTS | **无可用许可明确项** | 本机只有 `edge-tts`（Edge 在线朗读接口的非官方客户端，无商用授权可引用），因此旁白保持 `PENDING_AUDIO` |
| 背景音乐 | 《数字暖流》WAV 母版（Owner 自制 Suno 曲目） | `preproduction/07-audio/`，只读复制进 `assets/audio/` |

## 二、依赖决策

- **没有新增任何 npm 依赖**，没有创建 `node_modules`，没有联网下载素材或字体。
- 唯一"新增依赖"是把 HyperFrames 自带的 GSAP 复制进工程，目的是满足"渲染期不访问 CDN"。
  官方模板默认从 `cdn.jsdelivr.net` 加载 GSAP；本工程改为本地相对路径。
- 中文字体使用系统 `NotoSansSC-VF.ttf`（SIL OFL 1.1，允许随工程分发），复制为 `assets/fonts/NotoSansSC-VF.ttf`。
- 未引入 Motion Canvas、Manim、Three.js、React Spring 等任何第三方动画框架。

## 三、工程实现要点

### 3.1 Composition 结构

`index.html` 为根 Composition，声明 `data-duration="35"`、`data-fps="30"`、`1920×1080`，
挂 5 个子 Composition（`data-start` 0 / 5 / 12 / 21 / 29）。每个子 Composition 可单独在 Studio 预览。

### 3.2 可寻址时间轴

- 每个 Composition 注册 `window.__timelines["<id>"] = gsap.timeline({ paused: true })`。
- 全部用 `fromTo` 显式声明起止值，任意时间点 seek 都能得到确定画面。
- 无 `Math.random()`、无 `Date.now()`、无 `setInterval`、无鼠标交互驱动、无运行时网络请求。
- 同一元素出现两次 `fromTo` 时，第二段加 `immediateRender: false`（避免回跳）。

### 3.3 视频素材的三种结构问题（本轮踩到并解决）

HyperFrames 对 `<video>` 的定时与可见性有明确约束，本轮遇到两个真实问题：

1. **`<video>` 放在定时容器里 → 从合成时间 0 开始播放**，不是从容器起点开始。
   lint 报 `nested_media_inside_timed_clip`。
2. **`<video>` 放在非定时容器里 → 不受 `data-start` / `data-duration` 的可见性门控**：
   同时段的多段录屏会一起渲染，后进入 DOM 的一段覆盖全部。

最终采用的结构（lint 0 error）：

```html
<!-- 定时媒体必须是场景根的直接子元素，自身带 data-start/duration/media-start -->
<video class="clip vid" id="s3-v1" data-start="5.62" data-duration="1.78"
       data-media-start="0.4" data-hf-media-start-basis="local" muted playsinline …></video>

<!-- 需要镜头运动时才加不带定时的整帧容器，与视频放进同一个 fromTo 的 target 数组 -->
<div class="cam" id="s4-cam" data-layout-allow-overflow>
  <video …></video>
</div>
```

场景 03 重构后**不再需要这层容器**：没有推近、没有平移，视频元素直接以 1.00× 呈现，
取景框也随之取消——因为只要存在镜头运动，任何画面内的框都会跟内容错位。

### 3.4 镜头数学

整帧元素的 transform-origin 为 50% 50%，缩放 s、希望源画面点 (cx, cy) 落在画面中心时：

```
x = -(cx - 960) * s
y = -(cy - 540) * s
```

并约束 `|x| ≤ 960·(s-1)`、`|y| ≤ 540·(s-1)`，否则画面边缘会露出背景（本轮第一版在
Activation 段就出现了 135 px 的顶部黑带，已修正）。

### 3.5 中文字幕与字体

- 每场景内烧录字幕（不是独立字幕轨）：底部 38 px，深色药丸底 + 30 px 白字，`data-layout-allow-caption-zone`。
- 第 05 场不叠字幕条，片尾大字即文案；场景 03 不用底部字幕条，信息由卡片与左下角标承载；SRT 仍给出对应条目。
- 所有中文用 `PD Sans`（Noto Sans SC Variable，100–900 可变字重），拉丁用 Inter，标签用 JetBrains Mono。
- 字幕文本与 `SUBTITLES_ZH.srt` 一一对应。

### 3.6 音乐床（Composition 内音频轨）

`index.html` 的根 Composition 里挂一条 `<audio>` 轨，与 5 个场景并列，`hyperframes render`
一次就输出带声音的成片，**没有 FFmpeg 后处理混音步骤**：

```html
<audio id="bgm" class="clip"
       data-start="0" data-duration="35" data-media-start="32"
       data-track-index="9" data-volume="0.389"
       data-fade-in="0.3" data-fade-out="1"
       src="assets/audio/bgm-shuzi-nuanliu.wav"></audio>
```

- 源片段 32–67 s 实测 −13.8 LUFS / 真峰 0.0 dBFS；`volume 0.389`（−8.2 dB）→ 成片 −22.1 LUFS / 真峰 −8.2 dBFS。
- `data-fade-in/out` 由渲染器施加：抽测 0–0.1 / 0.1–0.2 / 0.2–0.3 s 的 RMS 为 −31.4 / −29.6 / −28.1 dB，
  0.3 s 后进入平稳段；尾部 33.9–34.0 → 34.8–35.0 s 由 −25.2 dB 降到 −37.5 dB。
- 音画同步用「反相抵消」验证：把成片音轨与源 32.0 s 起、同样增益与淡入淡出的参考信号相减，
  残差 **mean −61.5 dB / max −24.8 dB**（相当于 AAC 量化底噪）；参考起点偏移 ±20 ms 时残差立刻升到
  −21 dB 量级，说明偏移为 0，且增益与包络都与声明一致。

## 四、渲染与验收数据

| 项 | 结果 |
| --- | --- |
| `hyperframes lint` | **0 errors, 0 warnings**（6 个文件） |
| `hyperframes check` | **Check passed**，0 error；Audio 分节 0 error / 0 warning；告警见第七节 |
| `hyperframes snapshot` | 关键时间点全部出图（含场景 03 的 17.60 / 17.63 / 17.66 / 17.70 过渡帧），人工逐帧查看 |
| 渲染耗时 | 单次约 36–39 s（1050 帧，screenshot capture 模式，含音频混流约 2 s） |
| 输出 | `renders/pd-prototype-zh-35s.mp4`，7,568,996 B |
| 规格 | 1920×1080 / 30 fps / H.264 High / yuv420p / 35.000 s / 1050 帧 / AAC-LC 48 kHz 立体声 193 kb/s / 35.000 s |
| SHA-256 | `13bda2a64f4135fb69c7c22edf6b74b1e2398166d16273b0396fea40da435a34` |
| 响度（ebur128） | Integrated **−22.1 LUFS**、LRA 3.4 LU、True peak **−8.2 dBFS** |
| `ffmpeg -f null -` 全量解码 | 退出码 0，无错误输出（视频 + 音频） |
| `validate-video.ps1` | **RESULT: PASS**（14 项全 PASS，含 aac / 48 kHz） |
| 音频来源 | **随 Composition 渲染**（`<audio data-volume/data-fade-in/out>`），非后处理混入 |

### 4.1 重复渲染稳定性

对同一份源码（2026-11-13 场景 03 重构后的最终版）独立渲染两次，比较：

```
video  SHA-256 = 13bda2a64f4135fb69c7c22edf6b74b1e2398166d16273b0396fea40da435a34  (A == B)
1050 帧 framemd5 逐帧比较 = 0 处差异
封装字节数 = 7,568,996 B（两次完全一致）
```

即整份 MP4 字节级相同：截图捕获、GSAP 时间轴、视频时间窗、音频混流都没有随机起点或抖动。

### 4.2 素材复用比例

- 现有 E2E 成品剪辑 7 条，本片使用 **3 条**（原则详情 / 激活 / 宿主），占 43%；
  `owner-approved.mp4` 在 2026-11-13 重构后未入片，仍作为备选留在 `assets/console/`。
- `preproduction/` 素材包共 359 个文件，本工程只复制 **11 个**（4 条视频 + Logo + 4 个字体文件 + GSAP + 1 条 BGM），
  没有整包复制；只取 BGM 的 32–67 s 一段，源文件保持完整。
- 中文字体 17.8 MB 与音乐母版 25.9 MB 合计占工程体积 97%，其余素材合计约 0.7 MB。

## 五、画面检查方法

1. `hyperframes snapshot --at "0,2,4.8,..."` 出图；
2. 成片渲染后再用 `ffmpeg -ss` 从 MP4 抽同一批时间点，确认"预览正确 ≠ 成片正确"；
3. 用带时间戳的 4×4 联系表（16 帧，`reviews/frames/contact-sheet.png`）整体看节奏；
4. 逐张人工查看，重点看：中文字形（无缺字/方框）、字幕与下三分之一是否互相遮挡、
   场景边界前后 0.2 s、聚焦框是否对准、放大后文字是否可读、有无黑边/闪白。

发现的真实缺陷（已修）：

| # | 现象 | 原因 | 处理 |
| --- | --- | --- | --- |
| 1 | Console 段第一段完全空白 | 视频嵌套在非定时容器里，未受窗口门控，被后一段覆盖 | 改为场景根直接子元素 |
| 2 | Activation 段顶部 135 px 黑带 | 镜头位移超出 `540·(s-1)` 上限 | 重新计算中心点，约束在边界内 |
| 3 | 原则详情段标题被裁掉 | 镜头向上位移过大 | 改为保持标题在画面内向下推近 |
| 4 | 宿主标注压住用户消息 | 标注卡在左上且高达 200 px | 保留左上，但缩短文案/控制高度，确认不压消息 |
| 5 | 04 场景聚焦框右缘压字 | 框宽 612 px 小于文本宽 | 扩到 664 px |
| 6 | 类型过小（18–24 px） | 初版按"卡片说明"排 | 节点说明删除、正文统一到 28 px |

## 六、产品真实性

见 `CLAIMS_REVIEW.md`。要点：

- Console 两段均为真实录屏，画面内的"空/0 计数"原样保留；
- 审批事实以文字标注呈现（"批准：由 Owner 授权的执行器完成"），不声称 Owner 亲手点击；
- 生效情况页标注"上下文提示通道 · 可停用"，不表述为 RuleHost 拦截；
- 宿主段常驻标注"已开启原则自述开关（默认关闭）"与"原则自述 ≠ 因果证据"。

## 七、check 告警（保真记录）

`hyperframes check` 为 **0 error / Check passed**，同时给出以下非阻塞告警：

| 告警 | 说明 | 处理 |
| --- | --- | --- |
| `first_frame_empty` | 检测器认为第 0 帧只有背景 | 实际第 0 帧已有品牌标记（80% 不透明度，见 `reviews/frames/t0.png`）；标记面积小，启发式未识别。保留淡入设计 |
| `line_unread` ×9 | 场景 02 一行 1.53 s；场景 03 八行 1.50–1.73 s，均低于"0.5 s + 0.3 s/词"的建议值 | 35 秒规格的硬约束：场景 03 只有 9 秒，要装 5 个步骤。已把最长停留给原则原文（3.44 s），并加 `data-hold` 声明这块静止是有意的；完整阅读时间放入 45–50 秒方案（`ACCEPTANCE_REPORT.md` 第七节） |

`film_silent` 已随音乐床加入而消失；`Audio` 分节现在为 **0 error / 0 warning**。

其余历史告警（对比度 4.14:1、5 处 18 px 说明文字、`02 / 治理生命周期` 22 px）已全部修复。

## 八、能否扩展到 5–6 分钟

结论：**可以，且不需要换工具链**。

可复用的部分：

- 5 个 Composition 的骨架、镜头函数（缩放/平移/聚焦框）、字幕组件、字体与配色；
- `hyperframes render` 的全自动渲染与 `check` 的布局/可读性回归；
- 4 条录屏已建立"素材 → 声明边界"的标注范式。

需要补的部分：

1. **时长**：5–6 分钟 = 9,000–10,800 帧，单次渲染时间线性增长（约 7–10 分钟/次），
   建议按章节分段渲染后在 FFmpeg 拼接，或直接一次渲染（当前管线已验证 1050 帧稳定）。
2. **素材缺口**：默认配置下的宿主录屏（Gate 4 BLOCKED）、安装流程录屏、更多 Console 页面
   （今天/Focus、Pain、Control Center、Examiner）尚未录制。
3. **音频**：音乐床已用 Composition 音频轨验证通过（−22.1 LUFS、淡入淡出、反相抵消同步）；
   仍需接入许可明确的中文 TTS 或真人配音，并在旁白下把音乐床 duck −12 ~ −18 dB。
4. **字体**：17.8 MB 的可变字体建议用 `pyftsubset` 子集化到实际用字。

## 九、遗留技术问题

1. `BeginFrame` 捕获在本机不可用，渲染回退到 screenshot capture（每帧截图再编码），
   这是渲染约 38–41 s 的主要原因；不影响输出质量，但会限制长片的渲染速度。
2. HyperFrames 0.9.41 对"视频 + 镜头变换"没有官方组合示例，本轮通过 lint 反馈反推结构；
   升级版本后需重跑 `lint` + 两次渲染比对。
3. `check` 的 `first_frame_empty` 启发式对"小面积品牌标记"不敏感，只能人工复核。
