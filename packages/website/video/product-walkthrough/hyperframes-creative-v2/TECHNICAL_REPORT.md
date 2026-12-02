# TECHNICAL_REPORT — 20 秒创意样片

## 一、运行环境

| 组件 | 版本 / 规格 | 说明 |
| --- | --- | --- |
| HyperFrames CLI | 0.9.41 | `hyperframes lint / check / snapshot / render` |
| GSAP | 3.15.0 | 本地 `assets/vendor/gsap.min.js`，渲染期不访问 CDN |
| FFmpeg / ffprobe | 8.1 | 编码、解码校验、响度、逐帧亮度 |
| 渲染器 | Chromium headless + hardware GPU（ANGLE / D3D11，6 workers） | screenshot capture 模式 |
| 画布 | 1920×1080 @ 30 FPS，600 帧，20.000 s | |
| OS | Windows（PowerShell） | 所有命令需先补全系统 PATH |

未新增任何依赖：没有 Manim / Three.js / Motion Canvas，没有额外 npm 包。

---

## 二、工程结构

```
hyperframes-creative-v2/
├─ index.html                      根 composition：5 场景轨 + 1 音轨
├─ hyperframes.json                路径配置（blocks/components/assets）
├─ compositions/
│  ├─ 01-question.html             S01 0.0–2.8
│  ├─ 02-evidence.html             S02 2.8–6.5
│  ├─ 03-candidate.html            S03 6.5–11.0
│  ├─ 04-owner.html                S04 11.0–15.7
│  └─ 05-host-brand.html           S05 15.7–20.0
├─ assets/                         复用素材（只读复制，未重编码）
│  ├─ fonts/  logo/  vendor/gsap.min.js
│  ├─ console/  3 段真实 Console 录屏
│  ├─ host/     1 段真实宿主录屏
│  └─ audio/bgm-shuzi-nuanliu.wav
├─ explore/                        Phase 2 视觉探索（独立工程，12 s / 4 场景）
├─ renders/
│  ├─ pd-creative-v2-zh-20s.mp4    成片
│  └─ pd-creative-v2-zh-20s.repro.mp4  复现渲染（哈希一致）
├─ review/                         关键帧、联系表、亮度扫描、分镜图
├─ scripts/render.ps1              一键重渲染 + 校验
└─ *.md                            交付文档
```

原 35 秒工程 `../hyperframes-prototype/` **只读**，未修改任何文件。

---

## 三、合成机制

### 3.1 根时间轴

`index.html` 中根节点声明 `data-duration="20" data-fps="30"`；五个场景为子 composition：

```html
<div data-composition-id="s1" data-composition-src="compositions/01-question.html"
     data-start="0" data-duration="2.8" data-track-index="1"></div>
```

每个子场景注册 `window.__timelines[id] = gsap.timeline({ paused: true })`，由 HyperFrames 按全局时间 seek，因此**任意时间点可确定性取帧**。

### 3.2 音轨

```html
<audio id="bgm" class="clip" data-start="0" data-duration="20" data-media-start="32"
       data-track-index="9" data-volume="0.389"
       data-fade-in="0.3" data-fade-out="0.9"
       src="assets/audio/bgm-shuzi-nuanliu.wav"></audio>
```

时间轴只有一条音轨，没有旁白；响度、淡入淡出由 `data-*` 控制，源 WAV 未做任何处理。

### 3.3 视频素材

四段录屏直接挂在场景根节点（保证 `data-start` 可见性门控），取景用 GSAP `tl.set(..., {x, y, scale})` 写内联 transform。窗口遮罩用 `box-shadow: 0 0 0 9999px #0b0f1a` 实现，不引入额外图片。

---

## 四、关键实现

### 4.1 跨场几何连续性

五场之间的接缝是硬约束，任何改动都要同时改两侧：

| 交接 | 约束 |
| --- | --- |
| 01 → 02 | S01 线 `(470, 494, w980)` = S02 `x:150, y:280, scaleX:0.766` 的起始（`320+150, 214+280, 1280×0.766`） |
| 02 → 03 | S02 收束落点 `y = 470/486/502/518/534`，`height:2, scaleX:0.11`（141 px）= S03 五条 `.hair` |
| 03 → 04 | 卡片 `(320, 180, 1280×720)` = S04 `#s4-clip` / `#s4-frame` |
| 04 → 05 | S04 末态窗口 `(160, 60, 1600×900)` = S05 `#s5-frame` 的 `scale:1.25` 起始 |

### 4.2 视频取景公式

元素 1920×1080，`transform-origin: 960px 540px`，`translate(T) scale(s)` 后：

```
final(p) = C + T + s · (p − C)        C = (960, 540)
```

要让源画面坐标 `src` 落在窗口坐标 `win`：

```
T = win − s · src − C · (1 − s)
```

S04 的两段取景就是按内容列实测后反解出来的：

| 片段 | 源内容列 | 取景 | 结果 |
| --- | --- | --- | --- |
| 审批页 | x 639–1312 | `x:-22, y:378, s:1.42` | 内容列完整落在 320–1600 内，左右留白约 160 px |
| 生效页 | x 403–1421 | `x:80, y:272, s:1.25` | 内容列完整落在窗口内，标题到「已记录边界」全部可见 |

早期版本把 1024 宽预览图坐标当成 1920 源坐标，导致取景偏移约 500 px、文字被窗口边缘切断；本轮改为在源画面上量取内容列左右边界后重算，两个镜头都不再裁字。

### 4.3 卡片生长（02 → 03）

卡片固定为 `(320, 180, 1280×720)`，`transform-origin: 0px 322px`（即证据栈中心的 y）。起始 `scaleX 0.0031`（≈4 px）、`scaleY 0.0889`（≈64 px），正好是证据栈的末端形态，因此视觉上是「长出来」而不是「淡进来」。

### 4.4 卡片 → 真实窗口（03 → 04）

S04 首帧放一张与 S03 完全同构的卡片，然后：

- 文字先退（0.28 s）；
- 卡片表面 `xPercent 0 → 100` 向右擦除（0.36–0.98 s），真实 UI 从左进入；
- 边框由青色 `0.30` 转为浅色 `0.22`；
- 结尾窗口 `scale 1 → 1.25`（1280×720 → 1600×900），真实界面接管画面。

### 4.5 窗口生长（04 → 05）

S05 首帧用 `#s5-frame`（`scale:1.25`，即 1600×900）接住 S04 末态，0.5 s 内长到 `scale:1.5`（满屏）后淡出。这一改动把 15.7 s 处的亮度跳变从 **68.8** 降到 **≈0**（见 §6）。

### 4.6 GSAP 约束（踩过的坑）

1. **禁止动画布局属性**：`top / left / width / height` 会触发 `animated_layout_property`。所有位移改为固定几何 + `x / y / scaleX / scaleY`。
2. **GSAP 会覆盖 CSS transform**：初始 transform 必须写进 `fromTo` 的 `from`，不能只写在样式表里，否则 `css_transform_overwritten`。
3. **可见性门控**：视频必须直接挂在场景根节点；若嵌在会被 `opacity` 门控的容器里，`data-start` 可能失效。
4. **`data-hold`**：静止阅读段（S03 卡片）加 `data-hold`，消除 `dead_stretch`。
5. **`data-layout-ignore` / `data-layout-allow-overflow` / `data-layout-allow-caption-zone`**：装饰性元素、超界光晕、字幕条分别声明，避免布局检查误报。

---

## 五、音乐分析与同步

### 5.1 分析

对源 WAV 做 RMS 包络、onset 检测与能量差分（numpy 脚本，结果写入 `.tmp/creative-v2/`），确定 32–52 s 这一段：

| 源时间 | 现象 | 用途 |
| --- | --- | --- |
| 32.0 s | 进入能量平台（无前奏空白） | 选段起点 |
| 32.97 s | 明显重音 | 片中 0.97 s ↔ 治理线展开 |
| 40.0–41.5 s | 能量自然下沉 | 片中 8.0–9.5 s ↔ 原则摘要阅读段 |
| 42.5 → 43.0 s | 抬升约 8 dB | 片中 11.0 s ↔ Owner 决策高潮 |

不是把每次切镜都对齐鼓点，只对齐五个关键视觉事件中的一个子集（3 个），其余让它自然流动。

### 5.2 响度

| 项 | 数值 |
| --- | --- |
| 源片段 | −13.8 LUFS（前作实测） |
| 施加增益 | `volume 0.389` ≈ −8.2 dB |
| 成片 | **−22.6 LUFS / LRA 4.5 LU / 真峰 −8.2 dBFS** |

适合内部评审与网页嵌入，不是流媒体投放母版（−14 LUFS）。公开发布前需要单独做响度归一化。

---

## 六、校验结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Lint | `hyperframes lint` | **0 errors / 0 warnings**（6 个文件） |
| Check | `hyperframes check --budget 240s` | **Check passed**，0 error / 7 warning；对比度 21/21 通过 WCAG AA |
| 容器规格 | `ffprobe` | H.264 High / yuv420p / 1920×1080 / 30 fps / **600 帧** / **20.000 s** / AAC-LC 48 kHz 立体声 |
| 全量解码 | `ffmpeg -v error -i … -f null NUL` | exit 0 |
| 响度 | `ebur128=peak=true` | −22.6 LUFS / LRA 4.5 / TP −8.2 dBFS |
| 逐帧亮度 | `signalstats,metadata=print` | 600 帧全部 ≥ 16，无黑帧；最大单帧跳变 **16.1**（16.2 s，暗角进入）；无「尖峰回落」型闪白 |
| 结构校验 | `preproduction/08-scripts/validate-video.ps1` | **RESULT: PASS** |
| 渲染确定性 | 两次独立渲染 | SHA-256 完全一致 `8EE323CFDC7CF2F201B3C284C82BBA473972E143FD22825A832A2F2AC56F20AD`，4,715,502 B |

### 6.1 7 条 check 告警与取舍

| 告警 | 说明 | 处置 |
| --- | --- | --- |
| `first_frame_empty` | 检查器在根 composition 采样帧 0 时只看到背景 | 启发式误报：实际成片帧 0 已有完整代码窗口（见 `review/final/f00.png`）。根节点背景为 `#111827`，子场景在同一帧内绘制 |
| `line_unread` ×5 | 小字/字幕/收尾语的停留时长低于「0.5 s + 0.3 s × 字数」建议 | 20 秒时长下的主动取舍：02 小字、04 审批字幕、05 标牌都是解释性文本，主信息由主文案承担；结尾 1 s 品牌签名是任务书指定节奏 |
| `text_below_floor` | 「自述 ≠ 因果证据」24 px | 徽章性质，不是阅读主体；放大后会挤压标牌版式 |

---

## 七、复现

```powershell
$machinePath = [Environment]::GetEnvironmentVariable('PATH','Machine')
$userPath    = [Environment]::GetEnvironmentVariable('PATH','User')
$env:PATH    = "$env:PATH;$machinePath;$userPath"

cd packages\website\video\product-walkthrough\hyperframes-creative-v2
.\scripts\render.ps1
```

脚本依次执行：`lint` → `check` → 渲染成片 → 渲染复现副本 → SHA-256 比对 → `ffprobe` → 全量解码。

单步命令：

```powershell
hyperframes lint
hyperframes check --budget 240s
hyperframes snapshot --at "0,1.0,2.6,2.9,4.5,6.3,6.6,8.5,10.8,11.2,13.5,15.5,15.9,17.5,19.5,19.9" --no-end
hyperframes render -o renders/pd-creative-v2-zh-20s.mp4
```

渲染一次约 25 s（6 workers，hardware GPU）。
