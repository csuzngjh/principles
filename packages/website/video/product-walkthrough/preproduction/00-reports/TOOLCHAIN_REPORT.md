# PD Product Video — Toolchain Report

Date: 2026-11-13
Machine probe: `environment-probe.txt` (same folder)

## 1. Verdict

The environment can produce and verify 1920×1080 / 30 fps H.264 video, real
Console screenshots, real Console screen recordings, editable SVG/HTML graphics,
and 48 kHz audio references. Two capabilities are absent by design: licensed
music and an automated, privacy-safe terminal-capture path for host B-roll.

No system-level software was installed for this task. No new npm dependency was
added.

## 2. Verified environment

| Item | Value | Status |
| --- | --- | --- |
| OS | Windows 11 Pro 10.0.26200 (build 26200) | OK |
| CPU / RAM | Intel i9-13900KF / 63.8 GiB | OK |
| Free space (D:) | ~1,041 GiB | OK |
| Shell | PowerShell 7.6.2 | OK |
| Git | 2.40.0.windows.1 | OK |
| Node | v26.12.1 | OK, see risk R1 |
| npm | 11.20.0 | OK |
| Python | 3.11.9 | Available, unused |
| FFmpeg / ffprobe | 8.1 essentials (gyan.dev) | OK |
| Playwright | 1.64.1 | OK |
| Chromium | 1248 (`%LOCALAPPDATA%\ms-playwright\chromium-1248`) | OK |
| Primary display | 2560×1440 | OK |
| ImageMagick | not installed | Not needed; Playwright rasterizes |
| OCR (tesseract) | not installed | Not used; OCR output would be unverified |
| TTS | not configured | Voice-over intentionally not synthesized |
| Licensed music | none | Deliberately absent |

## 3. FFmpeg capabilities actually used

- Encoders: `libx264`, `aac`.
- Filters: `fade`, `tile`, `fps`, `scale`, `pad`, `format`, `amix`, `adelay`,
  `volume`, `loudnorm` (available), `drawtext` (available, not used),
  `zoompan`/`xfade` (available, not used).
- Desktop input: `gdigrab`.
- Probes: `ffprobe -show_entries ... -of json`.

## 4. Toolchain scripts and test status

| Script | Purpose | Tested | Result |
| --- | --- | --- | --- |
| `08-scripts/inspect-video.ps1` | ffprobe metadata + full decode + SHA-256 | Yes | PASS on both 30 s films |
| `08-scripts/validate-video.ps1` | Delivery contract checks | Yes | PASS on 10 clips + FAIL path exercised implicitly |
| `08-scripts/normalize-video.ps1` | 1920×1080 / 30 fps / H.264 / AAC when present | Yes | PASS on a 640×360 MKV and a 5 s clip |
| `08-scripts/capture-desktop.ps1` | gdigrab + graceful `q` stop + MKV integrity | Yes | PASS (3 s, 640×360 smoke test) |
| `08-scripts/extract-thumbnails.ps1` | Contact sheet + keyframes + WAV | Yes | PASS on both films |
| `08-scripts/render-graphics.ps1` | HTML/SVG → 1920×1080 PNG | Yes | PASS (28 canonical PNG + 24 SVG parity renders + 2 logo PNG) |
| `08-scripts/build-sample-videos.ps1` | PNG → 5 s H.264 chapter clips | Yes | PASS (8 clips) |
| `08-scripts/build-audio-tests.ps1` | Silence, tone, timing-marker bed | Yes | PASS (48 kHz / 24-bit) |
| `08-scripts/capture-console.mjs` | Real Console screenshots + CDP recording | Yes | PASS (5 pages) |
| `08-scripts/capture-webpage.mjs` | Public page segmented screenshots | Yes | PASS (install page, HTTP 200) |
| `08-scripts/generate-asset-manifest.mjs` | Manifest + index with SHA-256 | Yes | PASS |

## 5. Decisions and substitutions

1. **Graphics rasterization** — no ImageMagick. HTML/SVG are rendered by the
   repository's existing Playwright Chromium at exactly 1920×1080. This also
   verifies that the HTML cards load the same local fonts as the site.
2. **Console recording** — `BrowserContext.recordVideo` produced no file at all
   (minimal repro, headed and headless). Replaced with CDP
   `Page.startScreencast` + FFmpeg concat. This is a real page capture, not a
   desktop capture. Pages that do not change (short empty states) are exported
   as an honest static 15 s hold.
3. **Desktop capture** — verified, but only with a 640×360 region for 3 seconds.
   The test files were deleted after validation because they could contain
   unrelated screen content.
4. **Fonts** — Inter 400/700 and JetBrains Mono 500 are loaded from the existing
   homepage-demo capture assets; Chinese uses the installed Noto Sans SC. No
   font is downloaded during rendering.
5. **Audio** — no voice-over and no music. Only synthetic test files (silence,
   1 kHz tone, timing markers) exist.

## 6. Known risks

| ID | Risk | Impact | Mitigation |
| --- | --- | --- | --- |
| R1 | Node 26 is newer than some project tooling expects | Console start required rebuilding `@principles/core` and `@principles/host-runtime` dist | Build only; no source changes. Use the repository's supported Node version for final capture |
| R2 | Playwright 1.64.1 video recording is broken in this environment | Cannot use `recordVideo` | CDP screencast path is implemented and documented |
| R3 | gdigrab captures the whole desktop | Privacy leakage in host/install recordings | Manual capture only, clean session, crop and blur |
| R4 | No licensed music | Final edit cannot be locked | Checklist + empty reference folder; do not use unlicensed tracks |
| R5 | Console screenshots show empty states | No product-data B-roll | Label PREVIEW; capture with the Owner's own workspace when available |

## 7. Reproduction

```powershell
cd packages/website/video/product-walkthrough/preproduction/08-scripts

./inspect-video.ps1 ../../public/homepage-demo-zh.mp4 -DecodeCheck
./extract-thumbnails.ps1 ../../public/homepage-demo-zh.mp4 -Name homepage-demo-zh -OutRoot ../02-existing-video
./render-graphics.ps1
./build-sample-videos.ps1
./build-audio-tests.ps1
node ./generate-asset-manifest.mjs
```

Console capture requires a running isolated Console (see `../00-reports/CAPTURE_LOG.md`) and is invoked with:

```powershell
node ./capture-console.mjs --base-url http://127.0.0.1:13100 --hold 15
```
