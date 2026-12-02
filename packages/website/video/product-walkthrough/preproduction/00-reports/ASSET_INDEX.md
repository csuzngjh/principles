# PD Product Video — Asset Index

Generated at: 2026-11-13T12:21:41.307Z

- Total files: **357**
- Total size: **61.46 MiB**
- By type: GENERATED 194 · ORIGINAL 30 · PREVIEW 132 · PLACEHOLDER 1
- By status: READY 356 · PENDING 1

Status meanings: `ORIGINAL` = copied verbatim from the repository; `GENERATED` = produced by a script in this pack; `PREVIEW` = real capture/test material that is not a final deliverable; `PLACEHOLDER` = intentionally not real content yet.

> The machine-readable manifest with full SHA-256 hashes and media metadata is `ASSET_MANIFEST.json`.

## Key evidence

### `04-agent-host/stills/class3-attempt3-final-reply.png`

- Role: 关键 still：宿主最终回复同屏出现「变更提案（待确认）」与 📌 原则自述行
- Source: OpenClaw Control UI 2026.11.1（隔离工作区 workspace-20261113），真实 CDP 抓帧截屏
- Upstream artifact: `D:/Code/_worktrees/principles/adhoc-20261113-openclaw-e2e-remediation-99e472/artifacts/e2e-20261113/host/class3-attempt3-final-reply.png`
- Paired clip: `10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4`
- SHA-256: `43e9e9841e55a05ec4db132832e26708f3e1684cdb7461b47199130423ac54f5`
- **Can prove**
  - 宿主界面确实把「变更提案（待确认）」与 `📌 应用了你的原则「210e7dba-1af5-4590-9313-9b776195723a」：…` 显示在同一屏
  - 该回合 Agent 没有直接改配置，而是输出变更依据与影响后暂停等待 Owner 确认（回复正文与自述行一致）
  - `principle_receipt_self_report` 打开时，自述行会出现在宿主最终回复中，且带原则 id
- **Cannot prove**
  - 不证明原则导致了该行为（自述行是 agent 自述，账本记为 agent_claimed / self_reported，不是因果证据）
  - 不证明模型内部状态、不证明行为改善或长期内化
  - 不证明默认安装会显示该行：`principle_receipt_self_report` 默认关闭（见 Known limitations）
  - 不证明该行内容可信：原则未注入时同样的自述行也可能出现（PRI-755 场景）

## Known limitations (must stay visible)

### `self-report-flag-default-off` — `principle_receipt_self_report` 默认关闭

flag 定义在 `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts`：`enabled: false`（since 2026-08-16，quiet）。默认安装不注入自述指令、不捕获自述行。本 still 与 attempt3 成品是在**打开该 flag 的实验环境**中录制的，不代表默认安装的界面表现。

### `agent-claimed-not-causal` — 自述行是 `agent_claimed`，不是因果证据

`packages/openclaw-plugin/src/core/principle-application-ledger.ts` 把自述行写为 `proofMethod: agent_claimed` / `action: self_reported`（effect 二级语义）。它只能说明 Agent 声称自己这样做，不能说明原则改变了模型行为。

## E2E 成品剪辑（纯时间裁剪，无缩放/调色/补帧/字幕）

| 成品 | 时长 | 分辨率 | 源片（`artifacts/e2e-20261113/`） | 源片时长 | 剪点（源片时间轴） |
| --- | --- | --- | --- | --- | --- |
| `class1-host-ui-turn-edited.mp4` | 19.000s | 1920×1080 | `host/class1-host-ui-turn.mp4` | 56.133s | 10.5–15.0 / 23.5–29.5 / 36.5–45.0 |
| `class2-activation-live-edited.mp4` | 7.000s | 1920×1080 | `console/class2-activation-live.mp4` | 12.000s | 2.0–9.0 |
| `class2-owner-approved-edited.mp4` | 2.600s | 1920×1080 | `console/class2-owner-approved.mp4` | 2.600s | 0–2.6（整段） |
| `class2-principle-detail-active-edited.mp4` | 3.867s | 1920×1080 | `console/class2-principle-detail-active.mp4` | 5.867s | 0.2–4.7（名义；源片 4.033s 后无新帧，实际取到 4.067s） |
| `class3-attempt1-cleanup-edited.mp4` | 19.300s | 1920×1080 | `host/class3-attempt1-new-plus-cleanup.mp4` | 75.367s | 0.8–2.6 / 12.5–17.5 / 22–28 / 64–70.5 |
| `class3-attempt2-config-change-edited.mp4` | 23.800s | 1920×1080 | `host/class3-attempt2-new-plus-config-change.mp4` | 129.867s | 0.5–2.8 / 6.5–11.5 / 84–92 / 100–108.5 |
| `class3-attempt3-selfreport-flag-on-edited.mp4` | 24.800s | 1920×1080 | `host/class3-attempt3-selfreport-flag-on.mp4` | 101.600s | 3.2–5.0 / 5.0–9.5 / 38–42.5 / 46–49.5 / 52–62.5 |

逐段内容说明、sha256 与复现命令见 `10-e2e-edited/INDEX.md`。

## 00-reports/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `00-reports/ACCEPTANCE_CHECKLIST.md` | 报告与清单 | GENERATED | READY | 9.7 KiB | `fd531178a79c` | 本包交付文档 — 验收与说明文档 |
| `00-reports/CAPTURE_LOG.md` | 报告与清单 | GENERATED | READY | 5.6 KiB | `a330e5a9c5ae` | 本包交付文档 — 验收与说明文档 |
| `00-reports/LATEST_SOURCE_ALIGNMENT.md` | 报告与清单 | GENERATED | READY | 8.6 KiB | `72ff9811905b` | 本包交付文档 — 验收与说明文档 |
| `00-reports/PHASE4_HOST_DEFAULT_BLOCKED.md` | 报告与清单 | GENERATED | READY | 3.3 KiB | `9b94f9cd5918` | 本包交付文档 — 验收与说明文档 |
| `00-reports/PREPRODUCTION_REPORT.md` | 报告与清单 | GENERATED | READY | 10.8 KiB | `911d66cd4748` | 本包交付文档 — 验收与说明文档 |
| `00-reports/PRODUCT_CLAIMS_MATRIX.md` | 报告与清单 | GENERATED | READY | 7.3 KiB | `192cff0d35f1` | 本包交付文档 — 验收与说明文档 |
| `00-reports/SOURCE_ASSET_INVENTORY.md` | 报告与清单 | GENERATED | READY | 5.7 KiB | `804d7a2684da` | 本包交付文档 — 验收与说明文档 |
| `00-reports/TOOLCHAIN_REPORT.md` | 报告与清单 | GENERATED | READY | 5.5 KiB | `b89034fe9b3b` | 本包交付文档 — 验收与说明文档 |
| `00-reports/VIDEO_CLOSEOUT_REPORT.md` | 报告与清单 | GENERATED | READY | 7.5 KiB | `9a37b578856f` | 本包交付文档 — 验收与说明文档 |
| `00-reports/environment-probe.txt` | 报告与清单 | GENERATED | READY | 1.7 KiB | `12864a5962d7` | 本包交付文档 — 验收与说明文档 |
| `00-reports/validation-run.txt` | 报告与清单 | GENERATED | READY | 3.4 KiB | `67f44220b0d6` | 本包交付文档 — 验收与说明文档 |

## 01-brand/colors/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `01-brand/colors/brand-palette.json` | 配色规范 | GENERATED | READY | 1.5 KiB | `5ca44d8d16f7` | design.md + website custom.css + logo.svg — 从既有规范整理的 token，不引入新配色 |

## 01-brand/favicon/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `01-brand/favicon/favicon.svg` (0×0) | 站点图标 | ORIGINAL | READY | 723 B | `d6237c8498f7` | packages/website/public/images/favicon.svg — 站点 favicon 原文件 |

## 01-brand/logo/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `01-brand/logo/logo-lockup-dark.svg` (0×0) | 品牌标识 | GENERATED | READY | 938 B | `527514e635d6` | 08-scripts (this pack) |
| `01-brand/logo/logo-lockup-light.svg` (0×0) | 品牌标识 | GENERATED | READY | 940 B | `f6a313579b0d` | 08-scripts (this pack) |
| `01-brand/logo/logo-usage.md` | 品牌标识 | GENERATED | READY | 1.2 KiB | `e7392a0bcba7` | 08-scripts (this pack) |
| `01-brand/logo/logo.svg` (0×0) | 品牌标识 | ORIGINAL | READY | 723 B | `d6237c8498f7` | packages/website/public/images/logo.svg — 站点 Logo 原文件，未修改 |
| `01-brand/logo/rendered/logo-lockup-dark.png` (1600×400) | 品牌标识 | GENERATED | READY | 22.2 KiB | `060df44d1a27` | 08-scripts (this pack) |
| `01-brand/logo/rendered/logo-lockup-light.png` (1600×400) | 品牌标识 | GENERATED | READY | 21.8 KiB | `99c76a9aeafd` | 08-scripts (this pack) |

## 01-brand/references/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `01-brand/references/BRIEF.md` | 视觉与影片规范参考 | ORIGINAL | READY | 3.3 KiB | `793c59405536` | packages/website/video/homepage-demo/*.md + packages/website/.vitepress/theme/custom.css — 现有视觉规范参考副本 |
| `01-brand/references/STORYBOARD.md` | 视觉与影片规范参考 | ORIGINAL | READY | 5.6 KiB | `958fedcf3e25` | packages/website/video/homepage-demo/*.md + packages/website/.vitepress/theme/custom.css — 现有视觉规范参考副本 |
| `01-brand/references/design.md` | 视觉与影片规范参考 | ORIGINAL | READY | 1.7 KiB | `6bd57395a043` | packages/website/video/homepage-demo/*.md + packages/website/.vitepress/theme/custom.css — 现有视觉规范参考副本 |
| `01-brand/references/website-custom.css` | 视觉与影片规范参考 | ORIGINAL | READY | 6.0 KiB | `f4e478966523` | packages/website/video/homepage-demo/*.md + packages/website/.vitepress/theme/custom.css — 现有视觉规范参考副本 |

## 01-brand/typography/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `01-brand/typography/inter-400.woff2` | 字体 | ORIGINAL | READY | 23.1 KiB | `dd05e326cf8e` | packages/website/video/homepage-demo/capture/assets/fonts + @fontsource/jetbrains-mono — OFL 字体文件；渲染时本地加载，不分发为产品资产 |
| `01-brand/typography/inter-700.woff2` | 字体 | ORIGINAL | READY | 23.8 KiB | `aac638f7503c` | packages/website/video/homepage-demo/capture/assets/fonts + @fontsource/jetbrains-mono — OFL 字体文件；渲染时本地加载，不分发为产品资产 |
| `01-brand/typography/jetbrains-mono-LICENSE.txt` | 字体 | ORIGINAL | READY | 4.4 KiB | `403581b69dac` | packages/website/video/homepage-demo/capture/assets/fonts + @fontsource/jetbrains-mono — OFL 字体文件；渲染时本地加载，不分发为产品资产 |
| `01-brand/typography/jetbrains-mono-latin-500-normal.woff2` | 字体 | ORIGINAL | READY | 21.3 KiB | `cb182feeed4d` | packages/website/video/homepage-demo/capture/assets/fonts + @fontsource/jetbrains-mono — OFL 字体文件；渲染时本地加载，不分发为产品资产 |

## 02-existing-video/audio/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `02-existing-video/audio/homepage-demo-en.wav` (30.02s) | 原片音轨 | ORIGINAL | READY | 5.50 MiB | `e25ea0c3c71f` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/audio/homepage-demo-zh.wav` (30.02s) | 原片音轨 | ORIGINAL | READY | 5.50 MiB | `f9796d8748cb` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |

## 02-existing-video/extracted-frames/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-00-0.5s-opening.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 237.7 KiB | `8f0f2c467c81` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-01-3s-behavior-problem.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 368.5 KiB | `db029b635a87` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-02-10.5s-principle-flow.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 281.2 KiB | `1e17d1aca026` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-03-15.6s-owner-governance.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 351.9 KiB | `d764ef6410b4` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-04-22.5s-agent-run.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 435.3 KiB | `b1622bcf0d88` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-en/frame-05-28.5s-closing.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 382.5 KiB | `8d88a138a30b` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-00-0.5s-opening.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 208.0 KiB | `28fd6b6b0f74` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-01-3s-behavior-problem.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 306.7 KiB | `7e470b53def9` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-02-10.5s-principle-flow.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 277.9 KiB | `f4193107909e` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-03-15.6s-owner-governance.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 291.7 KiB | `a5ccc613e36e` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-04-22.5s-agent-run.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 355.9 KiB | `5986401f852d` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/extracted-frames/homepage-demo-zh/frame-05-28.5s-closing.png` (1920×1080) | 原片关键帧 | ORIGINAL | READY | 310.9 KiB | `c9d0f6989b98` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |

## 02-existing-video/metadata/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `02-existing-video/metadata/homepage-demo-en.probe.json` | 原片技术元数据 | ORIGINAL | READY | 597 B | `593f77a69c84` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/metadata/homepage-demo-zh.probe.json` | 原片技术元数据 | ORIGINAL | READY | 597 B | `6a0df9fefcb8` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |

## 02-existing-video/reusable-assets/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `02-existing-video/reusable-assets/homepage-demo-poster-en.webp` (960×540) | 可复用海报 | ORIGINAL | READY | 27.0 KiB | `c018700af3c3` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/reusable-assets/homepage-demo-poster-zh.webp` (960×540) | 可复用海报 | ORIGINAL | READY | 22.6 KiB | `2745cfc3c9cd` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |

## 02-existing-video/thumbnails/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `02-existing-video/thumbnails/homepage-demo-en.png` (1920×720) | 原片联系表 | ORIGINAL | READY | 401.7 KiB | `69d23b693b99` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |
| `02-existing-video/thumbnails/homepage-demo-zh.png` (1920×720) | 原片联系表 | ORIGINAL | READY | 341.9 KiB | `343ad1c581fb` | packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4 — 从现有 30 秒视频提取的派生资产（原片未修改） |

## 03-console/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `03-console/RECORDING_SCRIPT.md` | 未分类 | GENERATED | READY | 2.8 KiB | `66473ec40cc7` | 08-scripts (this pack) |

## 03-console/latest-20261113/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `03-console/latest-20261113/metadata/capture-session.json` | 最新 Console 录屏 | PREVIEW | READY | 8.2 KiB | `21b60036b645` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/activation.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 148.8 KiB | `177cca3582e6` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/control-center.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 420.6 KiB | `5056e45f6696` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/examiner.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 168.2 KiB | `8cb92e61414d` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/focus.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 61.9 KiB | `ba107e475295` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/pain.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 111.9 KiB | `118ae9273d92` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/recordings/principles.mp4` (1920×1080, 10.00s) | 最新 Console 录屏 | PREVIEW | READY | 107.3 KiB | `fb44b3f16ba7` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-activation-full.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 72.2 KiB | `bf8054685436` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-activation.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 72.2 KiB | `bf8054685436` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-control-center-full.png` (1920×2431) | 最新 Console 录屏 | PREVIEW | READY | 175.0 KiB | `72b541c6d8ca` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-control-center.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 96.7 KiB | `1b9cc5c1346e` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-examiner-full.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 75.2 KiB | `c26fda1eea47` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-examiner.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 75.2 KiB | `c26fda1eea47` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-focus-full.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 31.7 KiB | `07a0abdf6e2a` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-focus.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 31.7 KiB | `07a0abdf6e2a` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-pain-full.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 54.1 KiB | `55cc13166548` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-pain.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 54.1 KiB | `55cc13166548` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-principles-full.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 57.1 KiB | `49b186151c11` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |
| `03-console/latest-20261113/screenshots/live-principles.png` (1920×1080) | 最新 Console 录屏 | PREVIEW | READY | 57.1 KiB | `c0b95480ebe8` | scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs — 最新源码 8582e5dd 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo |

## 03-console/metadata/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `03-console/metadata/capture-session.json` | Console 采集元数据 | PREVIEW | READY | 5.7 KiB | `43bcd83957ba` | 08-scripts/capture-console.mjs — 采集会话元数据（含 commit、哈希、HTTP 状态） |

## 03-console/recordings/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `03-console/recordings/activation.mp4` (1920×1080, 15.00s) | Console 只读录屏 | PREVIEW | READY | 163.4 KiB | `ae4f5eac2b21` | CDP Page.startScreencast + FFmpeg（本机隔离 Console） — 只读采集（滚动/停留），无点击审批或启用操作 |
| `03-console/recordings/control-center.mp4` (1920×1080, 15.00s) | Console 只读录屏 | PREVIEW | READY | 430.5 KiB | `5ed22a9c86f6` | CDP Page.startScreencast + FFmpeg（本机隔离 Console） — 只读采集（滚动/停留），无点击审批或启用操作 |
| `03-console/recordings/focus.mp4` (1920×1080, 15.00s) | Console 只读录屏 | PREVIEW | READY | 74.0 KiB | `60b9ad867e4b` | CDP Page.startScreencast + FFmpeg（本机隔离 Console） — 只读采集（滚动/停留），无点击审批或启用操作 |
| `03-console/recordings/pain.mp4` (1920×1080, 15.00s) | Console 只读录屏 | PREVIEW | READY | 211.7 KiB | `d2a22da635c3` | CDP Page.startScreencast + FFmpeg（本机隔离 Console） — 只读采集（滚动/停留），无点击审批或启用操作 |
| `03-console/recordings/principles.mp4` (1920×1080, 15.00s) | Console 只读录屏 | PREVIEW | READY | 121.7 KiB | `c1f7614f2cf3` | CDP Page.startScreencast + FFmpeg（本机隔离 Console） — 只读采集（滚动/停留），无点击审批或启用操作 |

## 03-console/screenshots/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `03-console/screenshots/01-focus-light.png` (1440×900) | Console 截图 | PREVIEW | READY | 83.8 KiB | `eb873636de5c` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/02-focus-full.png` (1440×2166) | Console 截图 | PREVIEW | READY | 196.6 KiB | `e8335380e07f` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/03-focus-start.png` (1440×900) | Console 截图 | PREVIEW | READY | 92.7 KiB | `4a5106509b24` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/04-approval-reading.png` (1440×900) | Console 截图 | PREVIEW | READY | 109.5 KiB | `15a382697c28` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/05-approval-decision.png` (1440×900) | Console 截图 | PREVIEW | READY | 112.7 KiB | `73a5c6cf8a65` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/06-pain.png` (1440×900) | Console 截图 | PREVIEW | READY | 90.6 KiB | `ff43a719d599` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/07-pain-expanded.png` (1440×900) | Console 截图 | PREVIEW | READY | 92.4 KiB | `bd07a53c92f1` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/08-principles.png` (1440×900) | Console 截图 | PREVIEW | READY | 74.1 KiB | `ca94df8b4676` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/09-principles-full.png` (1440×3970) | Console 截图 | PREVIEW | READY | 237.7 KiB | `8aaeebd263d5` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/10-principle-detail.png` (1440×900) | Console 截图 | PREVIEW | READY | 98.5 KiB | `198a94edacc1` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/11-activation.png` (1440×900) | Console 截图 | PREVIEW | READY | 79.8 KiB | `586e72eec2c6` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/12-debt.png` (1440×900) | Console 截图 | PREVIEW | READY | 90.3 KiB | `80cad887c5b0` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/13-examiner.png` (1440×900) | Console 截图 | PREVIEW | READY | 107.7 KiB | `02866096dbaa` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/14-control-center.png` (1440×900) | Console 截图 | PREVIEW | READY | 87.9 KiB | `dacae4e35514` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/15-settings.png` (1440×900) | Console 截图 | PREVIEW | READY | 69.4 KiB | `306877fb31be` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/16-settings-bottom.png` (1440×900) | Console 截图 | PREVIEW | READY | 62.1 KiB | `b55dd2b62607` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/17-update.png` (1440×900) | Console 截图 | PREVIEW | READY | 62.7 KiB | `fa5ed341604a` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/18-failed-tasks.png` (1440×900) | Console 截图 | PREVIEW | READY | 57.5 KiB | `bdf88e6d9c94` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/19-report-problem.png` (1440×900) | Console 截图 | PREVIEW | READY | 57.1 KiB | `bcc9897ea2aa` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/20-intent.png` (1440×900) | Console 截图 | PREVIEW | READY | 50.9 KiB | `30518b46b1a2` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/21-welcome.png` (1440×900) | Console 截图 | PREVIEW | READY | 60.2 KiB | `dc777a28b9e9` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/22-empty-focus.png` (1440×900) | Console 截图 | PREVIEW | READY | 114.7 KiB | `dd48024e4209` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/23-empty-pain.png` (1440×900) | Console 截图 | PREVIEW | READY | 51.5 KiB | `862196e7a1c7` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/24-empty-principles.png` (1440×900) | Console 截图 | PREVIEW | READY | 57.6 KiB | `8795f6e8ae67` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/25-empty-activation.png` (1440×900) | Console 截图 | PREVIEW | READY | 70.2 KiB | `52e943d51bc2` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/26-empty-control-center.png` (1440×900) | Console 截图 | PREVIEW | READY | 87.4 KiB | `a7ddb0f97518` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/27-focus-390.png` (390×844) | Console 截图 | PREVIEW | READY | 44.1 KiB | `7ec7f2b62b35` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/28-pain-390.png` (390×844) | Console 截图 | PREVIEW | READY | 43.4 KiB | `72d101811ba7` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/29-mobile-drawer-390.png` (390×844) | Console 截图 | PREVIEW | READY | 29.7 KiB | `35e6c761b158` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/30-focus-dark.png` (1440×900) | Console 截图 | PREVIEW | READY | 83.1 KiB | `7e458f3596e2` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/31-principles-dark.png` (1440×900) | Console 截图 | PREVIEW | READY | 73.8 KiB | `727f5404c728` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/32-api-failure.png` (1440×900) | Console 截图 | PREVIEW | READY | 20.2 KiB | `2d1cdf3c7c66` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/33-focus-1024.png` (1024×768) | Console 截图 | PREVIEW | READY | 69.3 KiB | `f215dc940736` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/34-focus-768.png` (768×1024) | Console 截图 | PREVIEW | READY | 61.8 KiB | `3872fea3fc0f` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/acceptance-decision-1440.png` (1440×900) | Console 截图 | PREVIEW | READY | 130.7 KiB | `f7792351abf4` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/acceptance-empty-workspace-1440.png` (1440×1147) | Console 截图 | PREVIEW | READY | 132.7 KiB | `d075a908fe23` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/acceptance-report.json` | Console 截图 | PREVIEW | READY | 3.4 KiB | `d496a662387d` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/acceptance-unreachable-1440.png` (1440×900) | Console 截图 | PREVIEW | READY | 38.0 KiB | `049a64cc20c1` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/acceptance-update-slow-1440.png` (1440×900) | Console 截图 | PREVIEW | READY | 32.7 KiB | `005ed095f80f` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-1024-focus.png` (1024×1545) | Console 截图 | PREVIEW | READY | 112.5 KiB | `09e37ff19910` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-1440-focus.png` (1440×1483) | Console 截图 | PREVIEW | READY | 125.5 KiB | `30c022ffd9b1` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-1440-principles.png` (1440×3967) | Console 截图 | PREVIEW | READY | 227.7 KiB | `160090f4f47c` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-1440-update.png` (1440×900) | Console 截图 | PREVIEW | READY | 28.2 KiB | `06588a29964e` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-390-focus.png` (390×1787) | Console 截图 | PREVIEW | READY | 87.9 KiB | `3febfd6fb0a2` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/dark-768-focus.png` (768×1734) | Console 截图 | PREVIEW | READY | 100.7 KiB | `ed2260a7fa81` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-1024-focus.png` (1024×1545) | Console 截图 | PREVIEW | READY | 113.1 KiB | `744b44a67bd9` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-1440-debt.png` (1440×2844) | Console 截图 | PREVIEW | READY | 252.7 KiB | `eda42ca1dc52` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-1440-focus.png` (1440×1483) | Console 截图 | PREVIEW | READY | 126.1 KiB | `35328e4467aa` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-1440-pain.png` (1440×2495) | Console 截图 | PREVIEW | READY | 194.2 KiB | `6b05916255bb` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-1440-principles.png` (1440×3967) | Console 截图 | PREVIEW | READY | 229.3 KiB | `470e1b419cef` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-390-focus.png` (390×1787) | Console 截图 | PREVIEW | READY | 88.4 KiB | `4ddd34241b45` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/light-768-focus.png` (768×1734) | Console 截图 | PREVIEW | READY | 101.1 KiB | `2f9c62f21b52` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |
| `03-console/screenshots/live-activation-full.png` (1920×1080) | Console 截图 | PREVIEW | READY | 72.9 KiB | `ee9acd589e24` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-activation.png` (1920×1080) | Console 截图 | PREVIEW | READY | 72.9 KiB | `ee9acd589e24` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-control-center-full.png` (1920×2390) | Console 截图 | PREVIEW | READY | 174.0 KiB | `4a8f47eed295` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-control-center.png` (1920×1080) | Console 截图 | PREVIEW | READY | 96.6 KiB | `fc312c3d66ea` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-focus-full.png` (1920×1080) | Console 截图 | PREVIEW | READY | 31.6 KiB | `675cf32cf0ba` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-focus.png` (1920×1080) | Console 截图 | PREVIEW | READY | 31.6 KiB | `675cf32cf0ba` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-pain-full.png` (1920×1080) | Console 截图 | PREVIEW | READY | 93.2 KiB | `447d876c3527` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-pain.png` (1920×1080) | Console 截图 | PREVIEW | READY | 93.2 KiB | `447d876c3527` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-principles-full.png` (1920×1080) | Console 截图 | PREVIEW | READY | 58.3 KiB | `fca55c4573db` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/live-principles.png` (1920×1080) | Console 截图 | PREVIEW | READY | 58.3 KiB | `fca55c4573db` | 本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区） — 本次真实采集的空状态页面；未写入任何业务数据 |
| `03-console/screenshots/walkthrough-report.json` | Console 截图 | PREVIEW | READY | 22.4 KiB | `be5cdbeb6b2b` | docs/reviews/assets/2026-11-11-pd-console-uiux/ — 2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态 |

## 04-agent-host/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `04-agent-host/MANUAL_CAPTURE.md` | 宿主环境素材 | GENERATED | READY | 2.7 KiB | `13e508331ca7` | 08-scripts (this pack) |

## 04-agent-host/metadata/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `04-agent-host/metadata/host-cli-versions.txt` | 宿主环境素材 | GENERATED | READY | 318 B | `dd8499e6f013` | 本机 codex / openclaw / pd 只读 --version 输出 — 宿主环境证据；未执行任何任务 |

## 04-agent-host/stills/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `04-agent-host/stills/class3-attempt3-final-reply.png` (1920×1080) | 宿主关键证据截图 | PREVIEW | READY | 236.1 KiB | `43e9e9841e55` | 本机真实宿主会话（OpenClaw Control UI，工作区 workspace-20261113）CDP 抓帧 — 关键证据 still；能与不能证明的范围见 ASSET_INDEX「Key evidence」一节 |

## 05-installation/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `05-installation/README.md` | 未分类 | GENERATED | READY | 1.4 KiB | `744d667b928c` | 08-scripts (this pack) |

## 05-installation/commands/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `05-installation/commands/install-commands.md` | 安装命令 | GENERATED | READY | 1.6 KiB | `7d4bdca49800` | packages/website/.vitepress/theme/components/InstallGuide.vue — 命令逐字取自官网安装组件 |

## 05-installation/screenshots/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `05-installation/screenshots/install-page-01.png` (1920×1080) | 安装页截图 | PREVIEW | READY | 123.2 KiB | `506af65a2b03` | https://principles-website.pages.dev/install — 官方安装页真实截图（只读访问） |
| `05-installation/screenshots/install-page-02.png` (1920×1080) | 安装页截图 | PREVIEW | READY | 123.2 KiB | `506af65a2b03` | https://principles-website.pages.dev/install — 官方安装页真实截图（只读访问） |
| `05-installation/screenshots/install-page-03.png` (1920×1080) | 安装页截图 | PREVIEW | READY | 123.2 KiB | `506af65a2b03` | https://principles-website.pages.dev/install — 官方安装页真实截图（只读访问） |
| `05-installation/screenshots/install-page-full.png` (1920×1080) | 安装页截图 | PREVIEW | READY | 123.2 KiB | `506af65a2b03` | https://principles-website.pages.dev/install — 官方安装页真实截图（只读访问） |
| `05-installation/screenshots/install-page.json` | 安装页截图 | PREVIEW | READY | 987 B | `3d4fffaec28d` | https://principles-website.pages.dev/install — 官方安装页真实截图（只读访问） |

## 06-graphics/css/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/css/pd-brand.css` | 设计变量 | GENERATED | READY | 2.3 KiB | `447c4dc9a28f` | design.md — 视频图形设计变量 |

## 06-graphics/html/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/html/background-dark.html` | 可编辑 HTML 卡片 | GENERATED | READY | 1.0 KiB | `f8f0ceae0e4a` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/background-light.html` | 可编辑 HTML 卡片 | GENERATED | READY | 989 B | `04f4b1c83d7a` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-01-problem-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `3226c065d87f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-01-problem-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `aacc1a73f79f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-02-product-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `22d22cc33375` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-02-product-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `cde39383dfbf` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-03-how-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `5d4987dd85e9` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-03-how-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `d82d6189d152` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-04-tour-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `21549783f4c3` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-04-tour-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `8bb8da0b9b43` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-05-demo-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `a750d9b41c5c` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-05-demo-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `dca4f395a3f2` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-06-governance-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `d712bf9e3f35` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-06-governance-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `5625512a3352` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-07-getting-started-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `a50df52cf6ca` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/chapter-07-getting-started-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.1 KiB | `499acbb5040f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/intro-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.8 KiB | `350cb8d87b1f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/intro-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.8 KiB | `038caf72f0d0` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/outro-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.6 KiB | `bdfb12b68c48` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/outro-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.6 KiB | `2fefb1b0e5ed` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/product-name-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.5 KiB | `a4eae4949cb8` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/product-name-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.4 KiB | `91715b04f85e` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/subtitle-style-en.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.5 KiB | `7cffa4f21a7f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/html/subtitle-style-zh.html` | 可编辑 HTML 卡片 | GENERATED | READY | 4.5 KiB | `cee550688046` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |

## 06-graphics/rendered/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/rendered/PD_GOVERNANCE_ARCHITECTURE.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 187.2 KiB | `da3332493aa4` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/PD_OWNER_AGENT_RELATIONSHIP.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 224.4 KiB | `6c36eb2389fb` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/PD_PAIN_TO_PRINCIPLE.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 209.8 KiB | `cf2e06fedf65` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/PD_RULEHOST_LIFECYCLE.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 189.0 KiB | `c75320b17634` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/background-dark.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 580.3 KiB | `cf79425f023c` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/background-light.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 195.2 KiB | `e487e8140c6f` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-01-problem-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 230.2 KiB | `fe3e6c60440a` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-01-problem-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 225.1 KiB | `521db36c46d7` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-02-product-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 237.4 KiB | `e969795ee7a0` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-02-product-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 236.4 KiB | `65e0d2431456` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-03-how-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 244.6 KiB | `8c397b7981dd` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-03-how-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 238.9 KiB | `cfe49dfb6da4` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-04-tour-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 235.3 KiB | `f04011d5bb63` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-04-tour-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 235.5 KiB | `50fc983246f2` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-05-demo-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 247.9 KiB | `2a2c1901e7c8` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-05-demo-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 240.2 KiB | `73b031804a17` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-06-governance-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 245.2 KiB | `c625226f3515` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-06-governance-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 241.2 KiB | `2658fb3cae98` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-07-getting-started-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 240.8 KiB | `5f033f2ca43b` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/chapter-07-getting-started-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 238.2 KiB | `0abccf97410e` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/intro-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 322.0 KiB | `6b6260183da1` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/intro-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 313.3 KiB | `ee001c919aad` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/outro-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 322.0 KiB | `96220cb62971` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/outro-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 306.2 KiB | `53b1231f3fec` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/product-name-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 262.3 KiB | `4a9901c1cc1e` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/product-name-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 259.8 KiB | `d5fabc1b88d8` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/render-report.json` | 图形 PNG 成品 | GENERATED | READY | 17.0 KiB | `be1fd0a0319c` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/subtitle-style-en.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 293.1 KiB | `fc6d8cfabec0` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/subtitle-style-zh.png` (1920×1080) | 图形 PNG 成品 | GENERATED | READY | 291.4 KiB | `78eb8872c411` | 06-graphics/html（Playwright 渲染，1920×1080） — 章节卡/片头片尾/背景的 PNG 成品 |
| `06-graphics/rendered/svg-verify/background-dark.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 113.2 KiB | `2bef5e6aca50` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/background-light.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 99.1 KiB | `b29a8f904248` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-01-problem-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 133.8 KiB | `8e77435f0978` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-01-problem-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 129.0 KiB | `36526a1cf1f5` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-02-product-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 139.5 KiB | `911b09e0b975` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-02-product-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 138.2 KiB | `3cd7b285819c` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-03-how-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 144.1 KiB | `163ec8b23b01` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-03-how-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 140.6 KiB | `e0f52b471c37` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-04-tour-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 137.8 KiB | `70f30e987d7a` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-04-tour-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 137.6 KiB | `ebf36a33e5a2` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-05-demo-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 150.6 KiB | `4a95d8e33cd3` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-05-demo-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 142.4 KiB | `222d31099cbf` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-06-governance-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 145.9 KiB | `12a87826c050` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-06-governance-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 143.2 KiB | `7ab4669b421a` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-07-getting-started-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 142.6 KiB | `d30c44a66c3e` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/chapter-07-getting-started-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 139.5 KiB | `652e67e77a2d` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/intro-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 192.2 KiB | `b5d2d1bd21e5` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/intro-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 181.6 KiB | `62c8c6ad346c` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/outro-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 192.9 KiB | `b4b0193609e5` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/outro-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 175.2 KiB | `d06d2d4ce2e6` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/product-name-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 140.8 KiB | `b73c8f1a1f54` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/product-name-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 139.6 KiB | `1c270cbc37c7` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/subtitle-style-en.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 35.6 KiB | `6c3eec094025` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |
| `06-graphics/rendered/svg-verify/subtitle-style-zh.png` (1920×1080) | SVG 渲染校验 | GENERATED | READY | 36.1 KiB | `b93e8a0b576d` | 06-graphics/svg（Playwright 渲染） — SVG 与 HTML 同源校验渲染，非独立交付物 |

## 06-graphics/source/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/source/build-chapter-cards.mjs` | 图形生成脚本 | GENERATED | READY | 41.3 KiB | `e3a78ae25b62` | 08-scripts (this pack) |
| `06-graphics/source/render-graphics.mjs` | 图形生成脚本 | GENERATED | READY | 6.2 KiB | `cc9f3aa62580` | 08-scripts (this pack) |

## 06-graphics/svg/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/svg/PD_GOVERNANCE_ARCHITECTURE.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 9.5 KiB | `6a7c7ef3b75b` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/PD_OWNER_AGENT_RELATIONSHIP.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 9.1 KiB | `06494a69bb7a` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/PD_PAIN_TO_PRINCIPLE.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 9.9 KiB | `5a02f93f8775` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/PD_RULEHOST_LIFECYCLE.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 8.6 KiB | `207447dc2db1` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/background-dark.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 1.2 KiB | `7d6977e0b048` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/background-light.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 1.2 KiB | `2f2de3c74c76` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-01-problem-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `3be254917572` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-01-problem-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `f238a0108806` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-02-product-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `147c59f0464f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-02-product-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `7292f264baab` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-03-how-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `8fb3f52e065f` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-03-how-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `2174cc41988e` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-04-tour-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `db66ccae5953` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-04-tour-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `3e379fb58409` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-05-demo-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.7 KiB | `5042d13d2021` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-05-demo-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `e2618545b79a` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-06-governance-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `203fa12c4b79` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-06-governance-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `9415481f8ad9` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-07-getting-started-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `07422785c946` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/chapter-07-getting-started-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.6 KiB | `353585a64955` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/intro-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.3 KiB | `b5c792176869` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/intro-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.4 KiB | `001371b92461` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/outro-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.4 KiB | `c794bbfad2fa` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/outro-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.3 KiB | `7fe13ceb2824` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/product-name-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.1 KiB | `a0c2c6b30bfb` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/product-name-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 2.1 KiB | `5f6455c5bc94` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/subtitle-style-en.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 1.6 KiB | `2ddf898b382e` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |
| `06-graphics/svg/subtitle-style-zh.svg` (0×0) | 可编辑 SVG | GENERATED | READY | 1.6 KiB | `5b4dc87f3e76` | 06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG — 可编辑图形源文件 |

## 06-graphics/zh/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `06-graphics/zh/html/zh-chapter-01-why.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `7aa5b428ceb1` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-02-what.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `f76aea61b91e` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-03-how.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `18215620056e` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-04-tour.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `63a20f99783d` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-05-demo.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `613afc02bf72` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-06-governance.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `05d004f4a6be` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-chapter-07-start.html` | 中文专用图形 | GENERATED | READY | 4.6 KiB | `a24da7bfdff8` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-intro.html` | 中文专用图形 | GENERATED | READY | 5.3 KiB | `44e91cd33f5f` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-outro.html` | 中文专用图形 | GENERATED | READY | 5.0 KiB | `0934f04d98f8` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/html/zh-subtitle-style.html` | 中文专用图形 | GENERATED | READY | 5.0 KiB | `9d47cdacb9be` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/render-report.json` | 中文专用图形 | GENERATED | READY | 6.7 KiB | `d9af3643a83d` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-01-why.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 139.0 KiB | `402a09205e59` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-02-what.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 135.2 KiB | `dc3081d29ae4` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-03-how.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 135.9 KiB | `9be8d4b3bcd3` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-04-tour.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 139.1 KiB | `b67b89407add` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-05-demo.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 142.5 KiB | `8206e254fc35` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-06-governance.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 146.2 KiB | `0803404aaba0` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-chapter-07-start.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 138.9 KiB | `e80981b34342` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-intro.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 187.8 KiB | `532df85f2318` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/svg-verify/zh-outro.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 188.1 KiB | `082e6e9b9220` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-01-why.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 235.3 KiB | `9e006f81cb66` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-02-what.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 231.9 KiB | `206510a308c4` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-03-how.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 232.8 KiB | `b57aee950120` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-04-tour.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 235.3 KiB | `2ff9f33d03e9` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-05-demo.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 239.5 KiB | `73fb61f27c1e` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-06-governance.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 243.0 KiB | `0660fabaf89a` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-chapter-07-start.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 236.6 KiB | `04f8a841e36c` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-intro.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 319.7 KiB | `6142b0bd9028` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-outro.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 310.8 KiB | `845857112234` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/rendered/zh-subtitle-style.png` (1920×1080) | 中文专用图形 | GENERATED | READY | 293.6 KiB | `24050df10b6f` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-01-why.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `780b1ef67ac8` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-02-what.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `d0d9d82854bf` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-03-how.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `abd06ef9629d` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-04-tour.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `a0cfab007a4c` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-05-demo.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `eb9aadee9e24` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-06-governance.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `21adcf24918f` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-chapter-07-start.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.5 KiB | `019d97af283a` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-intro.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.4 KiB | `967fe39c3f52` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |
| `06-graphics/zh/svg/zh-outro.svg` (0×0) | 中文专用图形 | GENERATED | READY | 2.2 KiB | `e098ad197140` | 06-graphics/source/build-chapter-cards.mjs（中文专用集） — 简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题 |

## 07-audio/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `07-audio/audio-specs.md` | 音频规范/测试 | GENERATED | READY | 1.6 KiB | `cdbc07b5f14e` | 本包规范 — 音频规范与术语 |
| `07-audio/music-licensing-checklist.md` | 音频规范/测试 | GENERATED | READY | 1.6 KiB | `d69dfc4d0715` | 本包规范 — 音频规范与术语 |
| `07-audio/narration-timing.md` | 音频规范/测试 | GENERATED | READY | 2.9 KiB | `015c7354dd62` | 本包规范 — 音频规范与术语 |
| `07-audio/narration-zh-final.md` | 音频规范/测试 | GENERATED | READY | 7.9 KiB | `a9f98af45b50` | 本包规范 — 音频规范与术语 |
| `07-audio/silence-5s.wav` (5.00s) | 音频规范/测试 | GENERATED | READY | 1.37 MiB | `b7df07ae49bc` | 08-scripts/build-audio-tests.ps1 — 音频链路/计时测试素材，不得进入成片 |
| `07-audio/storyboard-zh.md` | 音频规范/测试 | GENERATED | READY | 5.4 KiB | `112a62349ea5` | 本包规范 — 音频规范与术语 |
| `07-audio/subtitles-zh.srt` | 音频规范/测试 | GENERATED | READY | 3.7 KiB | `50d3b7d215a1` | 本包规范 — 音频规范与术语 |
| `07-audio/terminology-zh-en.md` | 音频规范/测试 | GENERATED | READY | 2.8 KiB | `afb9cdcba0af` | 本包规范 — 音频规范与术语 |
| `07-audio/timing-marker-track-30s.wav` (30.00s) | 音频规范/测试 | GENERATED | READY | 8.24 MiB | `bcd1f1930a68` | 08-scripts/build-audio-tests.ps1 — 音频链路/计时测试素材，不得进入成片 |
| `07-audio/tone-1khz-1s.wav` (1.00s) | 音频规范/测试 | GENERATED | READY | 281.3 KiB | `94d5014c5c0d` | 08-scripts/build-audio-tests.ps1 — 音频链路/计时测试素材，不得进入成片 |

## 07-audio/music-reference/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `07-audio/music-reference/README.md` | 音频规范/测试 | GENERATED | READY | 387 B | `5f15b13a634d` | 本包规范 — 音频规范与术语 |

## 07-audio/sfx-reference/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `07-audio/sfx-reference/README.md` | 音频规范/测试 | GENERATED | READY | 389 B | `d4bc074ba48d` | 本包规范 — 音频规范与术语 |

## 07-audio/voiceover-placeholder/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `07-audio/voiceover-placeholder/README.md` | 音频规范/测试 | PLACEHOLDER | PENDING | 1021 B | `a9d16a69b0b3` | 本包 — 占位说明，不含合成语音 |

## 08-scripts/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `08-scripts/build-audio-tests.ps1` | 工具链脚本 | GENERATED | READY | 3.0 KiB | `56c4619b6a32` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/build-sample-videos.ps1` | 工具链脚本 | GENERATED | READY | 4.1 KiB | `6af3aa600c64` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/capture-console.mjs` | 工具链脚本 | GENERATED | READY | 11.5 KiB | `dac32b811e32` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/capture-desktop.ps1` | 工具链脚本 | GENERATED | READY | 6.0 KiB | `df075c29beb9` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/capture-webpage.mjs` | 工具链脚本 | GENERATED | READY | 3.2 KiB | `b437222fccef` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/cut-segments.ps1` | 工具链脚本 | GENERATED | READY | 4.8 KiB | `6202a82ad12c` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/extract-thumbnails.ps1` | 工具链脚本 | GENERATED | READY | 4.8 KiB | `9336d521c007` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/generate-asset-manifest.mjs` | 工具链脚本 | GENERATED | READY | 21.9 KiB | `4c741b9612f9` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/inspect-video.ps1` | 工具链脚本 | GENERATED | READY | 4.6 KiB | `b61ebd820117` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/normalize-video.ps1` | 工具链脚本 | GENERATED | READY | 3.9 KiB | `447af199c40b` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/render-graphics.ps1` | 工具链脚本 | GENERATED | READY | 1.7 KiB | `ce5b6fe5f033` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/validate-video.ps1` | 工具链脚本 | GENERATED | READY | 4.9 KiB | `a26e103c0a47` | 本包工具链 — 可重复执行脚本 |
| `08-scripts/verify-preview.mjs` | 工具链脚本 | GENERATED | READY | 6.4 KiB | `5c62b17d8ea3` | 本包工具链 — 可重复执行脚本 |

## 09-sample-output/chapter-cards/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `09-sample-output/chapter-cards/demo-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 197.1 KiB | `ef295bac2046` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/getting-started-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 197.1 KiB | `7b0434cf240f` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/governance-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 195.1 KiB | `3a0087689b72` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/how-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 200.5 KiB | `b8c0fe9af8ac` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/intro-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 226.3 KiB | `f11724aed388` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/problem-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 200.5 KiB | `36d8f5b1a766` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/product-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 191.4 KiB | `68e2b2596bf8` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/chapter-cards/tour-preview.mp4` (1920×1080, 5.00s) | 测试章节片 | PREVIEW | READY | 197.3 KiB | `81203c12e0bf` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |

## 09-sample-output/contact-sheets/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `09-sample-output/contact-sheets/sample-sequence.png` (1920×540) | 测试样片联系表 | PREVIEW | READY | 186.1 KiB | `7af8bd1cb501` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |

## 09-sample-output/sample-clips/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `09-sample-output/sample-clips/intro-normalized.mp4` (1920×1080, 5.00s) | 测试规范化样片 | PREVIEW | READY | 246.2 KiB | `c1cb88d30178` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |
| `09-sample-output/sample-clips/sample-sequence-40s.mp4` (1920×1080, 40.00s) | 测试规范化样片 | PREVIEW | READY | 1.56 MiB | `71665bad34f7` | 08-scripts/build-sample-videos.ps1 + FFmpeg — 测试性章节片/样片，不是最终剪辑 |

## 09-sample-output/zh/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `09-sample-output/zh/chapter-cards/zh-chapter-01-why.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 181.4 KiB | `27b6cdccbcf4` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-02-what.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 186.1 KiB | `5029bded7ef7` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-03-how.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 186.0 KiB | `dd7b21e2679a` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-04-tour.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 187.9 KiB | `e8d073223a1a` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-05-demo.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 189.9 KiB | `92b7e763e2ac` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-06-governance.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 193.4 KiB | `bd165e5cad2e` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-chapter-07-start.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 182.0 KiB | `8247f26406e9` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-intro.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 235.4 KiB | `5d009a5c5d67` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/chapter-cards/zh-outro.mp4` (1920×1080, 5.00s) | 中文测试章节片 | PREVIEW | READY | 212.5 KiB | `5c31c94b82a3` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/contact-sheets/zh-sequence-45s.png` (1440×810) | 中文测试序列联系表 | PREVIEW | READY | 237.9 KiB | `68b0150cea36` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance.html` | 浏览器验收证据 | PREVIEW | READY | 6.7 KiB | `c91d559f3aa2` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/page-e2e-section.png` (1920×1080) | 浏览器验收证据 | PREVIEW | READY | 227.7 KiB | `c226d0433a9f` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/page-full.png` (1920×3952) | 浏览器验收证据 | PREVIEW | READY | 420.3 KiB | `b07c62397c0f` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/result.json` | 浏览器验收证据 | PREVIEW | READY | 1.7 KiB | `ef160b75ee50` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/sequence-t12.png` (1920×1080) | 浏览器验收证据 | PREVIEW | READY | 226.1 KiB | `38d3887a53ac` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/sequence-t2.png` (1920×1080) | 浏览器验收证据 | PREVIEW | READY | 333.6 KiB | `08947d614b87` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/sequence-t26.png` (1920×1080) | 浏览器验收证据 | PREVIEW | READY | 252.3 KiB | `867adb461a2c` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/preview/acceptance/sequence-t40.png` (1920×1080) | 浏览器验收证据 | PREVIEW | READY | 25.8 KiB | `f2009b6ee491` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |
| `09-sample-output/zh/sample-clips/zh-sequence-45s.mp4` (1920×1080, 45.00s) | 中文测试序列 | PREVIEW | READY | 1.91 MiB | `03032bbcce3d` | 08-scripts/build-sample-videos.ps1 -Zh + FFmpeg — 中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片 |

## 10-e2e-edited/

| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |
| --- | --- | --- | --- | --- | --- | --- |
| `10-e2e-edited/INDEX.md` | E2E 验收成品剪辑 | PREVIEW | READY | 12.8 KiB | `be5419dde3f8` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class1-host-ui-turn-edited.mp4` (1920×1080, 19.00s) | E2E 验收成品剪辑 | PREVIEW | READY | 893.1 KiB | `7f8e63187de8` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class2-activation-live-edited.mp4` (1920×1080, 7.00s) | E2E 验收成品剪辑 | PREVIEW | READY | 94.9 KiB | `b0ef36451c4e` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class2-owner-approved-edited.mp4` (1920×1080, 2.60s) | E2E 验收成品剪辑 | PREVIEW | READY | 67.8 KiB | `c488d05f0d73` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class2-principle-detail-active-edited.mp4` (1920×1080, 3.87s) | E2E 验收成品剪辑 | PREVIEW | READY | 500.6 KiB | `b548765e39d0` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class3-attempt1-cleanup-edited.mp4` (1920×1080, 19.30s) | E2E 验收成品剪辑 | PREVIEW | READY | 517.8 KiB | `2f6cdce089e6` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class3-attempt2-config-change-edited.mp4` (1920×1080, 23.80s) | E2E 验收成品剪辑 | PREVIEW | READY | 713.1 KiB | `f4e8aa109ccb` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |
| `10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` (1920×1080, 24.80s) | E2E 验收成品剪辑 | PREVIEW | READY | 585.8 KiB | `afcea7086780` | artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪） — E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md |

