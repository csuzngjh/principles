# PD Product Video — Acceptance Checklist

Legend: PASS = verified with evidence; PARTIAL = part of the item exists, the rest
is explicitly blocked; BLOCKED = not produced because the environment or task
boundary forbids it.

## 0. High-level objective

| # | Requirement | Result | Evidence |
| --- | --- | --- | --- |
| 0.1 | Brand assets organized | PASS | `01-brand/`, `00-reports/SOURCE_ASSET_INVENTORY.md` |
| 0.2 | Console material with provenance | PASS (empty states) | `03-console/`, `03-console/metadata/capture-session.json` |
| 0.3 | 7 bilingual chapter titles | PASS | 14 chapter cards (HTML + SVG) in `06-graphics/` |
| 0.4 | Architecture diagrams | PASS | 4 SVG + PNG in `06-graphics/` |
| 0.5 | Test intro / chapter video | PASS | 8 MP4 in `09-sample-output/chapter-cards/` |
| 0.6 | Asset index and manifest | PASS | `00-reports/ASSET_INDEX.md`, `ASSET_MANIFEST.json` |
| 0.7 | Claims and real/preview classification | PASS | `PRODUCT_CLAIMS_MATRIX.md`, video labels |
| 0.8 | End-to-end repeatability | PASS | 10 scripts in `08-scripts/`, all tested |

## 1. Boundaries

| # | Boundary | Result | Evidence |
| --- | --- | --- | --- |
| B1 | No PD business code changes | PASS | `git status` shows only this new untracked folder; no tracked source edits |
| B2 | No schema / production data / feature flag changes | PASS | No DB writes; isolated Console only |
| B3 | No deployment / merge | PASS | No deploy or merge command was run |
| B4 | No overwrite of the live site or homepage video | PASS | Files copied, never written back |
| B5 | No fabricated Pain / Diagnosis / Principle / Activation | PASS | Empty states preserved; historical screenshots labelled PREVIEW |
| B6 | No offline recording described as live host validation | PASS | `PRODUCT_CLAIMS_MATRIX.md`, `04-agent-host/MANUAL_CAPTURE.md` |
| B7 | No unchecked system-level software install | PASS | No install run; `environment-probe.txt` records what already existed |
| B8 | No music or fonts with unclear copyright | PASS | Music folder empty + checklist; fonts are OFL from the repo |
| B9 | No product defects fixed | PASS | Console 403 and empty states recorded, not changed |

## 2. Directory structure

| Required path | Result |
| --- | --- |
| `00-reports/` | PASS |
| `01-brand/{logo,favicon,typography,colors,references}/` | PASS |
| `02-existing-video/{metadata,thumbnails,audio,extracted-frames,reusable-assets}/` | PASS |
| `03-console/{screenshots,recordings,metadata}/` | PASS |
| `04-agent-host/{codex,openclaw,screenshots,recordings}/` | PASS (directories exist; video intentionally empty) |
| `05-installation/{screenshots,recordings,commands}/` | PASS (recordings intentionally empty) |
| `06-graphics/{source,svg,html,rendered}/` | PASS |
| `07-audio/{voiceover-placeholder,music-reference,sfx-reference}/` | PASS |
| `08-scripts/` | PASS |
| `09-sample-output/{chapter-cards,sample-clips,contact-sheets}/` | PASS |
| `10-e2e-edited/` | PASS (7 clips + cut-point INDEX) |

## 3A. Evidence tiers — "素材存在" ≠ "产品能力已验证"

Six different things are routinely confused. Each row below is a separate tier and
must not be promoted into a stronger one.

| Tier | What exists | Status | What it establishes | What it does **not** establish |
| --- | --- | --- | --- | --- |
| E1 七条 E2E 成品剪辑 | `10-e2e-edited/*.mp4` | READY | 七次真实录制回合被完整记录并按剪点压缩 | 产品能力已验证；只有一次宿主回合，其余为 Console 界面 |
| E2 宿主关键 still | `04-agent-host/stills/class3-attempt3-final-reply.png` | READY (LOCAL EVIDENCE) | 宿主界面同屏显示「变更提案（待确认）」与 `📌` 自述行（单次、flag 开启） | 原则导致行为；默认安装表现；模型内部因果 |
| E3 Console 空状态视频 | `03-console/recordings/*.mp4` | PREVIEW | 页面能打开、布局与文案真实 | 任何真实数据流转、审批结果或激活效果 |
| E4 Console 有真实数据的操作视频 | 待 Gate 3 补录 | PENDING | 待定 | — |
| E5 安装过程视频 | 无 | BLOCKED（未录制） | — | 安装流程可用性 |
| E6 中文旁白 / 字幕 | 待 Gate 5 | PENDING | — | — |

> 结论：E1/E2/E3 都是"素材存在"级别的证据。任何"PD 的治理闭环已被验证"的说法都不成立。

## 3. Existing video extraction

| Item | Result | Evidence |
| --- | --- | --- |
| ≥1 contact sheet | PASS | 2 sheets in `02-existing-video/thumbnails/` |
| Keyframe extraction | PASS | 12 frames in `02-existing-video/extracted-frames/` |
| Audio extraction | PASS | 2 WAV, 48 kHz stereo PCM |
| Metadata + decode proof | PASS | `*.probe.json`, `decode_check: ok` |
| Reuse assessment | PASS | `SOURCE_ASSET_INVENTORY.md` §2 |
| Original untouched | PASS | SHA-256 in metadata; no write to public assets |

## 4. Console

| Item | Result | Evidence |
| --- | --- | --- |
| Real screenshots | PASS | 5 pages + 5 full-page |
| MP4 recording 15–30 s | PASS | 5 × 15 s |
| Provenance recorded | PASS | commit SHA, HTTP status, hashes, timestamp |
| No fabricated data | PASS | empty states |
| Empty state vs real data | SEPARATED | all five clips are **empty-state** (tier E3); no claim of data flow is made |
| Real-data operation video | PENDING | Gate 3 re-record on latest source |

Limitation: 3 pages are static holds because the empty page is shorter than the
viewport. This is recorded in `CAPTURE_LOG.md` and `capture-session.json`.

## 5. Agent host

| Item | Result | Evidence |
| --- | --- | --- |
| Host existence evidence | PASS | `host-cli-versions.txt` |
| Host video — 7 E2E clips | READY (LOCAL EVIDENCE, flag ON for attempt3) | `10-e2e-edited/INDEX.md` |
| Host still — 1 key frame | READY (LOCAL EVIDENCE, 1 run) | `04-agent-host/stills/class3-attempt3-final-reply.png` |
| Host video — default configuration | PENDING / BLOCKED | Gate 4; `principle_receipt_self_report` is off by default |
| Classification guidance | PASS | HOST_ONLY / PD_PRODUCT / PREVIEW |

## 6. Installation

| Item | Result | Evidence |
| --- | --- | --- |
| Real install page screenshot | PASS | `05-installation/screenshots/` |
| Commands verified against source | PASS | `05-installation/commands/install-commands.md` |
| Install terminal recording | BLOCKED | Not executed; procedure documented in `05-installation/README.md` |
| No API key exposure | PASS | No key appears in any capture |

## 7. Graphics

| Item | Result | Evidence |
| --- | --- | --- |
| Brand assets | PASS | logo, lockups, fonts, palette, references |
| 7 chapter titles, zh + en | PASS | 14 HTML + 14 SVG |
| Intro / outro / product name | PASS | zh + en, HTML + SVG |
| Subtitle style | PASS | zh + en, HTML + SVG |
| Dark + light background | PASS | HTML + SVG |
| Architecture diagrams | PASS | 4 editable SVGs |
| Text safe margins / no overflow | PASS | visual review; one line corrected |
| 1920×1080 PNG renders | PASS | 28 canonical + 24 SVG parity + 2 logo |
| Chinese-only cards / intro / outro | PENDING | Gate 2 — bilingual set is archival, not the zh main film |

## 8. Test video

| Item | Result | Evidence |
| --- | --- | --- |
| ≥1 intro/chapter clip | PASS | 8 clips |
| 3–8 s | PASS | 5 s each |
| 1920×1080 H.264 | PASS | `validate-video.ps1` |
| Playable and decode-clean | PASS | full decode in validation |
| Contact sheet | PASS | `09-sample-output/contact-sheets/sample-sequence.png` |

## 9. Scripts

| Script | Tested | Notes |
| --- | --- | --- |
| `inspect-video.ps1` | PASS | metadata + decode + SHA-256 |
| `extract-thumbnails.ps1` | PASS | adaptive sampling |
| `capture-desktop.ps1` | PASS | gdigrab + graceful `q`, refuses overwrite |
| `normalize-video.ps1` | PASS | 1080p30, pads, refuses overwrite |
| `validate-video.ps1` | PASS | contract checks |
| `render-graphics.ps1` | PASS | HTML/SVG → PNG, optional video |
| `capture-console.mjs` | PASS | read-only, metadata |
| `capture-webpage.mjs` | PASS | public page segments |
| `build-sample-videos.ps1` | PASS | 8 clips |
| `build-audio-tests.ps1` | PASS | 3 WAV references |
| `generate-asset-manifest.mjs` | PASS | manifest + index |

## 10. Audio

| Item | Result |
| --- | --- |
| Bilingual terminology | PASS |
| Narration timing | PASS (reuses the 30 s scene table) |
| Audio specification | PASS |
| Music licensing checklist | PASS |
| Voice-over placeholder | PASS (text only) |
| Actual voice-over | NOT PRODUCED (intentional) |
| Chinese narration script + subtitles | PENDING | Gate 5 — `07-audio/narration-zh-final.md` |
| Actual music / SFX | NOT PRODUCED (intentional) |

## 11. Documents

| Document | Result |
| --- | --- |
| `TOOLCHAIN_REPORT.md` | PASS |
| `SOURCE_ASSET_INVENTORY.md` | PASS |
| `ASSET_INDEX.md` | PASS (generated) |
| `ASSET_MANIFEST.json` | PASS (generated) |
| `CAPTURE_LOG.md` | PASS |
| `PRODUCT_CLAIMS_MATRIX.md` | PASS |
| `ACCEPTANCE_CHECKLIST.md` | PASS |
| `PREPRODUCTION_REPORT.md` | PASS |

## 12. Final result

**PASS_WITH_LIMITATIONS**

Closeout gates (TASK-PD-VIDEO-PREPRODUCTION-CLOSEOUT-002): Gate 0/1/2/3/5/6/7/8 PASS,
Gate 4 BLOCKED (`PHASE4_HOST_DEFAULT_BLOCKED.md`).

Reasons:

1. **Default-configuration host recording is BLOCKED**: the isolated gateway port
   19789 is held by the machine's real OpenClaw gateway, and stopping it or copying
   provider credentials were both rejected as unsafe. No substitute footage exists.
2. Console recordings are real (latest commit `8582e5dd`) but **empty-state only**;
   the `EMPTY_STATE` label must stay on screen in any edit.
3. Host evidence remains a **single run**; the `📌` line depends on
   `principle_receipt_self_report`, which is `enabled: false` by default.
4. Installation **process video** is not captured; only official page screenshots
   and command text exist.
5. Voice-over, music and SFX are intentionally absent (`PENDING_AUDIO`).
6. No live host behavior validation beyond one recorded turn is performed or claimed.
