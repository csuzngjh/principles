# TECHNICAL REPORT — Principles Disciple 正式产品视频（简体中文 · 1080p30）

> 第三轮（R2 整改后 + R2 定稿前最后 1 项样式修正）技术台账。范围：按评审 R2 的三条必改项
> 更新分章画面、旁白与合片；定稿前只修 CH02 那句说明的可读性（1 处样式），
> 未改声音引擎与 BGM，未重写产品代码。

---

## 1. 交付物

| 项 | 路径 |
| --- | --- |
| 成片 MP4 | `renders/principles-disciple-product-walkthrough-zh-1080p.mp4` |
| 整片字幕（SRT / ASS） | `SUBTITLES_ZH.srt` / `SUBTITLES_ZH.ass` |
| 分章画面 | `renders/chapters/ch01–ch08.video.mp4` |
| 旁白脚本 / 音频 | `NARRATION_ZH.md`、`VOICEOVER_ZH.json`、`assets/audio/vo/*.wav` |
| 一键重渲染 | `scripts/render-all.ps1` |
| 评审回应台账 | `review/QUALITY-REVIEW-R2-RESPONSE.md` |
| 中间件（不随交付） | `.tmp/render/_picture.mp4`、`.tmp/render/_mix.wav`、`.tmp/r3/` |

## 2. 成片规格（实测）

| 项 | 值 |
| --- | --- |
| 容器 | MP4（`+faststart`） |
| 视频 | H.264 **High@4.1**，1920×1080，`yuv420p`，30/1 fps，10,024 帧 |
| 视频码率 | 642,997 bit/s（crf 18，静态 UI + 暗底） |
| 音频 | AAC-LC，48,000 Hz，2 ch，196,637 bit/s |
| 时长 | **334.133 s（5:34.13）** |
| 目标（`timing.json.total`） | 334.175 s |
| 时长误差 | −0.042 s（−0.013 %，即 1.3 帧取整） |
| 体积 | 35,431,134 B |
| SHA-256 | `963A2E725831FD8800D0E5106660E7DF540F2FFD7E4B78D2A3DA2FEE2235524B` |
| MD5 | `281AECAFDFA945EBDA2E77065363619E` |

落在 5–6 分钟区间（5.57 min）。

## 3. 分章素材（本轮全部重验）

| 章 | 起始 | 时长 | 帧数 | 说明 |
| --- | --- | --- | --- | --- |
| ch01 | 0.000 | 36.593 | 1098 | 新增概念示意标签 |
| ch02 | 36.593 | 51.717 | 1551 | 取景/标签/新增说明条（定稿前修正该条的可读性）；旁白第 5 句改写（缩短约 0.7 s） |
| ch03 | 88.310 | 43.945 | 1318 | 未改画面 |
| ch04 | 132.255 | 33.949 | 1018 | 新增三段进度条 + 核对计数 |
| ch05 | 166.204 | 37.794 | 1134 | 授权标签移出页面 |
| ch06 | 203.998 | 42.373 | 1271 | 预算条填补中部 |
| ch07 | 246.371 | 38.102 | 1143 | 新增 ATTEMPT 卡、左栏遮罩、旁白口径改写 |
| ch08 | 284.473 | 49.702 | 1491 | sticky 标题修正、边界补充说明、片尾去重 |
| 合计 | — | 334.175 | **10,024** | 与成片帧数严格相等 |

> 注：`renders/chapters/ch0X.audio.m4a` 是旧流水线（逐章混音）的遗留文件，
> 时长与当前 `timing.json` 不一致，**不参与成片**。成片音频由
> `assets/audio/vo/*.wav` 一次性混合（见 §4）。

## 4. 合片流水线（`scripts/render-all.ps1`）

```
build-voiceover.ps1（SAPI，同一音色）→ build-subtitles.mjs（SRT + 1920×1080 ASS）→ build-index.mjs
        ↓
hyperframes render --start/--end（逐章；R2 重渲 ch01/02/04/05/06/07/08，定稿前仅重渲 ch02）
        ↓
① 画面：concat demuxer + -c copy（8 章编码参数一致，帧数守恒）
        ↓
② 声音：8 条 VO WAV 按绝对时间 concat + BGM 母带一次性 atrim 0..334.175，
        sidechaincompress（VO 压 BGM）→ amix → PCM s24 母带（整片只混一次）
        ↓
③ loudnorm 两遍法（先测后线性应用）
        ↓
④ 单次编码：ASS 烧字幕 + H.264 crf18 medium High@4.1 + AAC 192k + faststart
        ↓
⑤ 校验：ffprobe / 完整解码 / SHA-256
```

三条“不要退回”的约束保持不变：

1. 画面只用 `-c copy` 拼接，只多编码一次（烧字幕那次）。
2. 声音整片只混一次——逐章混音会让 `alimiter` 丢尾样本、累积音画偏移。
3. 字幕用 ASS（PlayRes 1920×1080），SRT 无 PlayRes 会被 libass 放大到约 157 px。

## 5. 全片校验

| 检查 | 方法 | 结果 |
| --- | --- | --- |
| 流参数 | `ffprobe -show_streams` | 见 §2 |
| 完整解码 | `ffmpeg -v error -i <final> -f null NUL` | stderr **0 字节** |
| 帧数守恒 | 10,024 = 1098+1551+1318+1018+1134+1271+1143+1491 | 通过 |
| 时长误差 | 334.133 vs 334.175 | −0.042 s |
| 黑帧 | `blackdetect=d=0.1:pix_th=0.02` | **0 段** |
| 静音异常 | `silencedetect=noise=-50dB:d=1.5` | **0 段** |
| 响度 | `loudnorm` 测量 | **I = −16.01 LUFS，TP = −2.01 dBTP，LRA = 2.10 LU** |
| 首末帧 | 抽帧 | 首帧 = 设计开场；末帧 = 品牌签名 |
| 静帧 | 1 fps 帧差（320×180 灰度，阈值 0.3） | ≥10 s 无变化区段 **0 处**（最长约 7 s；更细粒度的 4.2 s 仅内部参考，不作结论） |

## 6. 一键重渲染

```powershell
$env:PATH = "$env:PATH;" + [Environment]::GetEnvironmentVariable('PATH','Machine') + ";" + [Environment]::GetEnvironmentVariable('PATH','User')
cd packages/website/video/product-walkthrough/hyperframes-full

pwsh -File scripts/render-all.ps1                              # 全流程（重配旁白 + 重渲 8 章 + 合片）
pwsh -File scripts/render-all.ps1 -SkipVoice                   # 复用旁白，重渲画面并合片
pwsh -File scripts/render-all.ps1 -SkipVoice -SkipRender       # 只合片（复用现有分章画面）
pwsh -File scripts/render-all.ps1 -SkipVoice -Only ch05        # 只重渲单章（不触发合片）
```

> `-Only` 传多个章节时请用 `pwsh -Command "& 'scripts/render-all.ps1' -SkipVoice -Only @('ch02','ch05')"`；
> `pwsh -File` 不会把逗号分隔的字符串拆成数组。

## 7. 本轮改动文件

| 文件 | 改动 |
| --- | --- |
| `VOICEOVER_ZH.json` | CH02 第 5 句、CH07 第 1/2 句改写；CH08 末句恢复字幕 |
| `compositions/01-loop.html` | 新增右上「概念示意 · 非产品界面」标签 |
| `compositions/02-case.html` | 全览取景下移、顶部渐隐、来源标签合并、新增「仅此一次对话」说明条；**定稿前把该说明条由 24px/#e9cd94 改为 27px/近白 + 更实底色**（仅样式） |
| `compositions/04-candidate.html` | 新增「起草 / 待审查 / 由你决定」三段进度与「可核对项 3/3」 |
| `compositions/05-review.html` | 授权标签与第二条说明合并并移出页面底边 |
| `compositions/06-channels.html` | 预算条从 y=676 移至中部，硬通道入场时下移 |
| `compositions/07-host.html` | 新增左栏遮罩、第三张 ATTEMPT 卡、尝试卡提前入场 |
| `compositions/08-close.html` | sticky 标题下移、新增闭环说明、边界补充说明独立入场、删除重复中心句 |
| `.tmp/r3/**` | 本轮抽帧、静帧测量脚本与原始数据（临时件） |

未改动：`assets/**`、`index.html`（由脚本生成）、`STORYBOARD.md`、`SOURCE_MAP.md`、
`hyperframes-creative-v2`、`hyperframes-prototype`。

## 8. 环境注意

- `-movflags +faststart` 在 ffmpeg 退出前会重写 moov；该窗口内读取会短暂看到
  `moov atom not found`。终版已确认稳定（长度 / mtime / 时长 / 哈希一致）。
- 本轮共重渲 7 章（ch03 未动），每章 1–2 分钟，未做全量重跑；
  定稿前那次说明条样式修正只重渲 ch02（1m55s），随后 `-SkipVoice -SkipRender` 只合片。
- 定稿前修正未触碰声音层：8 条 VO WAV 与 BGM 母带输入未变，整片仍只混一次；
  帧数守恒仍为 10,024，音轨参数与响度与上一版一致（±0.01 LU 属测量噪声）。
