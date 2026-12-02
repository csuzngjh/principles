# SOURCE_MAP — 素材来源、哈希与证据等级

本工程只复制样片实际需要的素材（11 个文件 / 44.5 MiB，其中中文字体 16.9 MiB、音乐母版 24.7 MiB）。
所有素材为**只读复制**：源文件未被修改、未被重新编码；下表哈希与仓库内源文件逐字节一致。

---

## 一、视频素材

| 工程内文件 | 原始路径（仓库内） | 时长 | SHA-256 | 证据等级 | 是否入片 |
| --- | --- | --- | --- | --- | --- |
| `assets/console/owner-approved.mp4` | `preproduction/10-e2e-edited/class2-owner-approved-edited.mp4` | 2.600 s | `c488d05f0d73092f9853fe2f626926b8f1def5ae84ca3740e2df8ae83f207b02` | LOCAL_RUNTIME_EVIDENCE（元数据 `not_owner_clicked: true`，由 Owner 授权的执行器完成） | ✅ S04 0–2.32 s |
| `assets/console/activation-live.mp4` | `preproduction/10-e2e-edited/class2-activation-live-edited.mp4` | 7.000 s | `b0ef36451c4e78b036fa59dfa56b17dbbece514f066863bd5376a9f77c9d2673` | LOCAL_RUNTIME_EVIDENCE（上下文提示通道路径） | ✅ S04 2.32–4.70 s |
| `assets/host/host-change-proposal.mp4` | `preproduction/10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` | 24.800 s | `afcea7086780c8740afed00742eb684eed342b3040e68e0c23f740bc97015d6a` | LOCAL EVIDENCE（单次真实宿主回合，隔离工作区，`principle_receipt_self_report` 开启） | ✅ S05 0–3.92 s（源 18.6 s 起） |
| `assets/console/principle-detail-active.mp4` | `preproduction/10-e2e-edited/class2-principle-detail-active-edited.mp4` | 3.867 s | `b548765e39d0e00c4651253fe042d39d2e93c4d801f1da9ebf9fb449b5a028f8` | LOCAL_RUNTIME_EVIDENCE | ❌ 已复制未入片（20 秒版本改为概念卡 + 摘要，原文改由 S04 录屏承载） |

四段均为 1920×1080 / 30 fps / H.264 / 无音轨；本工程未做二次编码，只按时间窗播放并做 transform 取景。

---

## 二、品牌与字体

| 工程内文件 | 原始路径 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `assets/logo/logo.svg` | `preproduction/01-brand/logo/logo.svg` | `d6237c8498f7b9bcec8679b1dbb6a3eeee18a5b379e305242d0b936b26032c42` | 官方品牌标记（未重绘） |
| `assets/fonts/inter-400.woff2` | `preproduction/01-brand/typography/inter-400.woff2` | `dd05e326cf8eac3b55acecf29c842ed73e6e6dd06491cf47f7e8800680ab3e33` | 拉丁字族 |
| `assets/fonts/inter-700.woff2` | `preproduction/01-brand/typography/inter-700.woff2` | `aac638f7503cebb084ec494cf00f75f7d8260d50c2f4e7820bccabba09626a3a` | 拉丁字族 |
| `assets/fonts/jetbrains-mono-500.woff2` | `preproduction/01-brand/typography/jetbrains-mono-latin-500-normal.woff2` | `cb182feeed4d798ff6961d3c79f7026279448fca0676438aaecb21f3fc39553a` | 等宽标签 |
| `assets/fonts/NotoSansSC-VF.ttf` | `C:\Windows\Fonts\NotoSansSC-VF.ttf`（系统字体，SIL OFL 1.1） | `763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a` | 简体中文；随工程分发，可再子集化 |

---

## 三、音频素材

| 工程内文件 | 原始路径 | 规格 | SHA-256 | 授权与说明 |
| --- | --- | --- | --- | --- |
| `assets/audio/bgm-shuzi-nuanliu.wav` | `preproduction/07-audio/bgm-owner-suno-shuzi-nuanliu-998e73d0.wav` | 90.0135 s / 48 kHz / 24-bit / 立体声 | `56280301c48df6e50c5b81a078769fdc0e35bcc78ca2145dae6610cebd32b88a` | Owner 本人用 Suno 生成（《数字暖流》，作者 WryPitches527）；授权说明见同目录 `*.SOURCE.md`；商用档位由 Owner 自行确认 |

- 只读复制，**未重编码、未做响度归一化**；增益与淡入淡出在 Composition 中用 `data-volume` / `data-fade-in` / `data-fade-out` 施加。
- 本片只取源 **32.0–52.0 s**（`data-media-start="32"`），源文件保持完整。
- 源片段 −13.8 LUFS；取 `volume 0.389`（−8.2 dB）后成片 −22.6 LUFS / 真峰 −8.2 dBFS。
- 本片**没有**任何第三方音效文件；也未自行合成音效（见遗留限制）。

---

## 四、运行时依赖

| 文件 | 来源 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `assets/vendor/gsap.min.js` | HyperFrames 0.9.41 内置 `dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js` | `92bb9a96476f983d212a2bc4f54c889039c1696dd4461d40a736860938570fbb` | 本地引入，渲染期不访问 CDN |

---

## 五、成片

| 文件 | 规格 | SHA-256 |
| --- | --- | --- |
| `renders/pd-creative-v2-zh-20s.mp4` | 1920×1080 / 30 fps / H.264 High / yuv420p / 20.000 s / 600 帧 / AAC-LC 48 kHz 立体声 / 4,715,502 B | `8ee323cfdc7cf2f201b3c284c82bba473972e143fd22825a832a2f2ac56f20ad` |
| `renders/pd-creative-v2-zh-20s.repro.mp4` | 同上（独立第二次渲染） | 同上（逐字节一致） |
| 前作 `../hyperframes-prototype/renders/pd-prototype-zh-35s.mp4` | 1920×1080 / 30 fps / 35.000 s / 1050 帧 / 7,568,996 B | `13bda2a64f4135fb69c7c22edf6b74b1e2398166d16273b0396fea40da435a34`（未改动） |

---

## 六、没有使用的素材及原因

| 素材 | 原因 |
| --- | --- |
| `class2-principle-detail-active-edited.mp4` | 20 秒版本不再展示原则详情页滚动：03 场用候选卡承载摘要，04 场用生效情况页承载激活事实，再加入第三段 Console 会切碎节奏 |
| `class1-host-ui-turn`、`class3-attempt1`、`class3-attempt2` | 三者都没有「变更提案（待确认）」画面；只选一条宿主片段，避免混剪两次不同回合造成「同一次会话」错觉 |
| `03-console/latest-20261113/` 空状态截图 | 本片要求真实界面运动，改用同源录屏 |
| `06-graphics/zh/rendered/` 片头/片尾/章节卡 PNG | 复用其设计语言（配色、字阶、留白），画面改为 HTML/SVG 实时动画 |
| `07-audio/` 中文脚本、SRT、测试音轨 | 本片无旁白；测试音轨不可入片 |
| 任何第三方音效库 | 授权不明确；本轮未加音效 |

---

## 七、可追溯性

- `preproduction/` 下文件哈希在复制前后一致（上表即为校验值）。
- 原有 35 秒工程（`hyperframes-prototype/`）与其成片未被删除、覆盖、重编码或修改。
- 四段 E2E 原始剪辑未被改动；BGM 源文件同样未被修改或重编码。
- 渲染不依赖网络：GSAP、字体、logo、视频、音乐全部为工程内相对路径。
