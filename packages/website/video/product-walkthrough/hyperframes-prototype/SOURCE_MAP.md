# SOURCE_MAP — 素材来源、哈希与证据等级

本工程只复制样片实际用到的素材（11 个文件 / 43.1 MiB，其中中文字体 16.9 MiB、音乐母版 24.7 MiB）。
所有素材为**只读复制**：源文件未被修改、未被重新编码；下表哈希与源文件逐字节一致。

## 一、视频素材

| 工程内文件 | 原始路径（仓库内） | 时长 | SHA-256 | 证据等级 |
| --- | --- | --- | --- | --- |
| `assets/console/principle-detail-active.mp4` | `preproduction/10-e2e-edited/class2-principle-detail-active-edited.mp4` | 3.867 s | `b548765e39d0e00c4651253fe042d39d2e93c4d801f1da9ebf9fb449b5a028f8` | LOCAL_RUNTIME_EVIDENCE（隔离演示环境，真实页面 CDP 抓帧） |
| `assets/console/owner-approved.mp4` | `preproduction/10-e2e-edited/class2-owner-approved-edited.mp4` | 2.600 s | `c488d05f0d73092f9853fe2f626926b8f1def5ae84ca3740e2df8ae83f207b02` | LOCAL_RUNTIME_EVIDENCE（`not_owner_clicked: true`）· **未入片**：2026-11-13 场景 03 重构后改为文字陈述，文件保留作备选 |
| `assets/console/activation-live.mp4` | `preproduction/10-e2e-edited/class2-activation-live-edited.mp4` | 7.000 s | `b0ef36451c4e78b036fa59dfa56b17dbbece514f066863bd5376a9f77c9d2673` | LOCAL_RUNTIME_EVIDENCE（提示词通道路径） |
| `assets/host/host-change-proposal.mp4` | `preproduction/10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` | 24.800 s | `afcea7086780c8740afed00742eb684eed342b3040e68e0c23f740bc97015d6a` | LOCAL EVIDENCE（单次真实宿主回合，隔离工作区，`principle_receipt_self_report` 开启） |

四段均为 1920×1080 / 30 fps / H.264 / 无音轨；本工程未做任何二次编码，只按时间窗播放。
当前成片使用前两条中的 `principle-detail-active` 与 `activation-live`，另加宿主片段，共 3 条入片。

## 二、品牌与字体

| 工程内文件 | 原始路径 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `assets/logo/logo.svg` | `preproduction/01-brand/logo/logo.svg` | `d6237c8498f7b9bcec8679b1dbb6a3eeee18a5b379e305242d0b936b26032c42` | 官方品牌标记（未重绘） |
| `assets/fonts/inter-400.woff2` | `preproduction/01-brand/typography/inter-400.woff2` | `dd05e326cf8eac3b55acecf29c842ed73e6e6dd06491cf47f7e8800680ab3e33` | 拉丁字族 |
| `assets/fonts/inter-700.woff2` | `preproduction/01-brand/typography/inter-700.woff2` | `aac638f7503cebb084ec494cf00f75f7d8260d50c2f4e7820bccabba09626a3a` | 拉丁字族 |
| `assets/fonts/jetbrains-mono-500.woff2` | `preproduction/01-brand/typography/jetbrains-mono-latin-500-normal.woff2` | `cb182feeed4d798ff6961d3c79f7026279448fca0676438aaecb21f3fc39553a` | 等宽标签 |
| `assets/fonts/NotoSansSC-VF.ttf` | `C:\Windows\Fonts\NotoSansSC-VF.ttf`（系统字体，SIL OFL 1.1） | `763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a` | 简体中文；随工程分发，可再子集化 |

## 三、音频素材

| 工程内文件 | 原始路径 | 时长 / 规格 | SHA-256 | 授权与说明 |
| --- | --- | --- | --- | --- |
| `assets/audio/bgm-shuzi-nuanliu.wav` | `preproduction/07-audio/bgm-owner-suno-shuzi-nuanliu-998e73d0.wav` | 90.0135 s / 48 kHz / 24-bit / 立体声 | `56280301c48df6e50c5b81a078769fdc0e35bcc78ca2145dae6610cebd32b88a` | Owner 本人用 Suno 生成（《数字暖流》，作者 WryPitches527），授权说明见同目录 `*.SOURCE.md`；使用档位的商用范围由 Owner 自行确认 |

- 只读复制，**未重编码、未做响度归一化**；成片内的增益与淡入淡出在 Composition 中通过
  `data-volume` / `data-fade-in` / `data-fade-out` 施加。
- 本片只取源 32.0–67.0 s 这一段（`data-media-start="32"`），源文件本身保持完整。
- 源片段实测 −13.8 LUFS / 真峰 0.0 dBFS；取 `volume 0.389`（−8.2 dB）后成片 −22.1 LUFS / 真峰 −8.2 dBFS。

## 四、运行时依赖

| 文件 | 来源 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `assets/vendor/gsap.min.js` | HyperFrames 0.9.41 内置 `dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js` | `92bb9a96476f983d212a2bc4f54c889039c1696dd4461d40a736860938570fbb` | 本地引入，渲染期不访问 CDN |

## 五、成片

| 文件 | 规格 | SHA-256 |
| --- | --- | --- |
| `renders/pd-prototype-zh-35s.mp4` | 1920×1080 / 30 fps / H.264 High / yuv420p / 35.000 s / 1050 帧 / AAC-LC 48 kHz 立体声 / 7,568,996 B | `13bda2a64f4135fb69c7c22edf6b74b1e2398166d16273b0396fea40da435a34` |

## 六、没有使用的素材及原因

| 素材 | 原因 |
| --- | --- |
| 七条 E2E 剪辑中的 `class1-host-ui-turn`、`class3-attempt1`、`class3-attempt2` | 三者都没有「变更提案（待确认）」画面；本轮只选一条宿主片段，避免混剪两次不同回合造成“同一次会话”的错觉 |
| `03-console/latest-20261113/` 空状态截图 | 只用于静态报告；本片要求真实界面运动，改用同源的 Console 录屏 |
| `06-graphics/zh/rendered/` 片头/片尾/章节卡 PNG | 复用其**设计语言**（配色、字阶、留白），画面改为 HTML/SVG 实时动画，避免静态图片轮播 |
| `07-audio/` 中文脚本与 SRT | 作为文案参考；本片字幕按 35 秒时长重新压缩撰写 |
| `07-audio/` 的 `narration-zh-final.md`、`timing-marker-track-30s.wav`、`tone-1khz-1s.wav`、`silence-5s.wav` | 旁白仍为 `PENDING_AUDIO`，测试音轨不可入片；只用 `bgm-owner-suno-shuzi-nuanliu.wav` 做音乐床 |

## 七、可追溯性

- 原始素材未改动：`preproduction/` 下文件哈希在复制前后一致（上表即为校验值）。
- 七条 E2E 原始剪辑未被删除、覆盖或重新编码；BGM 源文件同样未被修改或重编码。
- 渲染不依赖网络：GSAP、字体、logo、视频、音乐全部为工程内相对路径。
