# Principles Disciple — 35 秒中文技术样片（HyperFrames）

用本机已安装的 **HyperFrames 0.9.41 + GSAP 3.15.0 + FFmpeg 8.1** 渲染的 35 秒中文产品样片。
全部画面由真实素材、真实 Console/宿主录屏与 HTML/SVG 动画组成，没有虚构界面、没有 AI 生成画面。

- 成片：`renders/pd-prototype-zh-35s.mp4`
- 规格：1920×1080 / 30 fps / H.264 High / yuv420p / 35.000 s（1050 帧）/
  AAC-LC 48 kHz 立体声（音乐床实测 −22.1 LUFS，真峰 −8.2 dBFS）
- 语言：简体中文（字幕与画面说明），产品名保留英文

> 本轮只交付**技术样片**：画面、字幕、镜头语言、音乐床与产品事实已可评价；
> 旁白为 `PENDING_AUDIO`（本机无许可明确的中文 TTS），字幕已烧录并另附 SRT。

## 目录

```text
hyperframes-prototype/
├── index.html                 根 Composition（35 s / 1050 帧 / 5 个场景轨）
├── compositions/
│   ├── 01-intro.html          00:00–00:05  品牌出场
│   ├── 02-governance-loop.html 00:05–00:12 治理生命周期
│   ├── 03-console-demo.html   00:12–00:21  案例讲解：一条原则的诞生
│   ├── 04-host-demo.html      00:21–00:29  真实 OpenClaw 宿主
│   └── 05-outro.html          00:29–00:35  品牌收尾
├── assets/                    logo / fonts / console / host / audio / vendor(gsap)
├── reviews/
│   ├── frames/                16 张关键时间点截图 + contact-sheet.png
│   └── browser/               浏览器端播放验收截图
├── scripts/render.ps1         一键校验 + 渲染脚本
├── STORYBOARD.md              分镜与时间轴
├── VOICEOVER_ZH.md            中文旁白脚本（待配音）
├── SUBTITLES_ZH.srt           中文字幕
├── SOURCE_MAP.md              素材来源、SHA-256 与证据等级
├── CLAIMS_REVIEW.md           逐镜头产品事实审查
├── TECHNICAL_REPORT.md        工具链、渲染与稳定性
└── ACCEPTANCE_REPORT.md       验收结论
```

## 重新生成视频

需要本机已安装 `hyperframes`（0.9.41）、`ffmpeg`、`ffprobe` 在 PATH 中。
**不要升级或重新全局安装 HyperFrames**，本工程按 0.9.41 的 CLI 行为编写。

```powershell
$p = "packages\website\video\product-walkthrough\hyperframes-prototype"

# 1. 结构检查（0 error）
hyperframes lint $p

# 2. 布局 / 可读性 / 媒体检查（浏览器实测）
hyperframes check $p --budget 240s

# 3. 关键时间点截图（可选，用于人工看片）
hyperframes snapshot $p --at "0,2,4.8,5.2,8,11.8,12.2,15.5,17.6,18.6,20.4,21.2,25,28.8,29.2,32,34.8" --no-end -o "$p\reviews\snapshots"

# 4. 渲染成片
hyperframes render $p -o "$p\renders\pd-prototype-zh-35s.mp4"
```

PowerShell 注意：`--at` 的值必须用引号包住，否则 PowerShell 会把逗号解析成数组、命令报参数错误。

一键版见 `scripts/render.ps1`（lint → check → render → ffprobe → 全量解码 → validate-video.ps1）。

## 音频

音乐床是 **Composition 内的独立音频轨**（`index.html` 里的 `<audio id="bgm">`），
`hyperframes render` 一次就会输出带声音的成片，**没有 FFmpeg 后处理混音步骤**，
重渲染后不需要额外补跑任何音频命令。

| 项 | 值 |
| --- | --- |
| 曲目 | 《数字暖流》，Owner 本人在 Suno 制作（作者 WryPitches527，clip `998e73d0…`） |
| 工程内文件 | `assets/audio/bgm-shuzi-nuanliu.wav`（源文件只读复制，未重编码） |
| 时间窗 | 源 32.0–67.0 s（`data-media-start="32"`，`data-duration="35"`） |
| 增益 | `data-volume="0.389"` ≈ −8.2 dB（源 −13.8 LUFS → 成片 −22.1 LUFS） |
| 淡入 / 淡出 | `data-fade-in="0.3"`、`data-fade-out="1"`（末尾 34–35 s） |
| 实测 | AAC-LC 48 kHz 立体声 / −22.1 LUFS / LRA 3.4 LU / 真峰 −8.2 dBFS |

选段理由：32 s 起进入能量平台，源 40 s 处的轻微下沉正好落在片子第 8 秒（场景 02 节点高亮段）；
50–85 s 的备选段整体更平，缺少这个与画面同步的呼吸点，因此未采用。

校验命令：

```powershell
ffprobe -v error -show_entries stream=codec_name,sample_rate,channels,duration -of default=nw=1 $p\renders\pd-prototype-zh-35s.mp4
ffmpeg -hide_banner -nostats -i $p\renders\pd-prototype-zh-35s.mp4 -map 0:a:0 -af ebur128=peak=true -f null -
```

## 单独预览某个场景

`hyperframes preview` 会打开 Studio；每个 `compositions/*.html` 都是独立 Composition，
可单独加载检查，但 `<template>` 子 Composition 不能直接 `render`，必须由 `index.html` 引用后渲染。

## 素材与事实边界

- 只复制了样片实际用到的 4 条录屏 + Logo + 字体 + GSAP，未复制整个素材库。
- 所有复制素材的 SHA-256 与原始文件一致（见 `SOURCE_MAP.md`）。
- 宿主片段开启了实验性「原则自述」开关，画面常驻标注；默认安装该开关是关闭的。
- Console 片段来自隔离演示环境的真实录屏，审批由**经 Owner 授权的自动化执行器**完成。

详见 `CLAIMS_REVIEW.md`。

## 已知限制

1. 无中文旁白（`PENDING_AUDIO`）：本机只有 `edge-tts`，它是 Microsoft Edge 在线朗读接口的
   非官方客户端，没有可引用的商用授权，因此不使用。背景音乐已就位，字幕已烧录并另附 SRT。
2. 本机无 Noto Sans SC 以外的品牌中文字库，中文使用 Noto Sans SC Variable（OFL，随工程分发）。
3. 录屏源本身为 1920×1080 的密集界面，镜头最大放大 1.92×，文字放大后仍在可读区间但非原生分辨率。
4. 音乐床只有 35 s 片段，若扩展到 5–6 分钟，需要重新取段并做旁白 ducking（当前无旁白，未做 ducking）。
