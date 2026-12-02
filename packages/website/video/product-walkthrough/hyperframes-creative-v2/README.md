# Principles Disciple — 20 秒创意样片（The Moment Before Action）

PD 产品的核心视觉样片：把「行为 → 证据 → 原则候选 → Owner 授权 → 回到宿主」压缩成 20 秒的连续视觉故事。

- 成片：`renders/pd-creative-v2-zh-20s.mp4`（1920×1080 / 30 FPS / 600 帧 / 20.000 s / H.264 yuv420p / AAC 48 kHz）
- 前作：`../hyperframes-prototype/renders/pd-prototype-zh-35s.mp4`（35 秒技术样片，**未改动**）
- 概念：一条「治理线」贯穿五场，含义随故事改变，位置始终连续

## 快速开始

```powershell
$machinePath = [Environment]::GetEnvironmentVariable('PATH','Machine')
$userPath    = [Environment]::GetEnvironmentVariable('PATH','User')
$env:PATH    = "$env:PATH;$machinePath;$userPath"

cd packages\website\video\product-walkthrough\hyperframes-creative-v2
.\scripts\render.ps1
```

脚本：`lint` → `check` → 渲染成片 → 再渲染一次比对 SHA-256 → `ffprobe` → 全量解码。单次渲染约 25 s。

## 目录

| 路径 | 内容 |
| --- | --- |
| `index.html` | 根 composition（5 场景轨 + 音轨，20 s / 600 帧） |
| `compositions/01-question.html` | 问题直接出现（0.0–2.8 s） |
| `compositions/02-evidence.html` | 行为成为证据（2.8–6.5 s） |
| `compositions/03-candidate.html` | 原则候选形成（6.5–11.0 s） |
| `compositions/04-owner.html` | Owner 决策与激活（11.0–15.7 s） |
| `compositions/05-host-brand.html` | 回到真实宿主 + 品牌签名（15.7–20.0 s） |
| `assets/` | 字体、logo、GSAP、3 段 Console 录屏、1 段宿主录屏、BGM |
| `explore/` | 视觉探索（4 个方向，独立 12 s 工程） |
| `review/final/` | 16 张关键帧、5 张分镜图、联系表、亮度扫描 |
| `renders/` | 成片与复现副本 |

## 文档

| 文件 | 内容 |
| --- | --- |
| `CREATIVE_CONCEPT.md` | 核心创意、情绪曲线、治理线隐喻、五场叙事 |
| `STORYBOARD.md` | 逐场分镜、时间轴、跨场几何约束 |
| `BEFORE_AFTER_REVIEW.md` | 旧版对照 + Creative Quality Gate 评分 |
| `CLAIMS_REVIEW.md` | 逐镜头产品事实与禁止表述自检 |
| `TECHNICAL_REPORT.md` | 合成机制、取景公式、音乐分析、校验结果 |
| `ACCEPTANCE_REPORT.md` | 任务逐条核对、交付清单、遗留限制 |
| `SOURCE_MAP.md` | 素材来源、SHA-256、证据等级 |

## 修改时的硬约束

1. 跨场几何必须两侧同时改（见 `STORYBOARD.md` 末表）。
2. 不要动画 `top/left/width/height`——用 `x/y/scaleX/scaleY`。
3. 初始 transform 必须写在 `fromTo` 的 `from` 里（GSAP 会覆盖 CSS transform）。
4. 视频直接挂场景根节点，否则 `data-start` 门控可能失效。
5. 真实录屏内的文字、数字、状态不得涂改或重绘。

## 事实边界

本片是机制解释，不是实验结论。不主张原则导致了行为改善；05 场宿主片段来自开启「原则自述」开关的单次隔离实验，画面全程标注「自述 ≠ 因果证据」。
