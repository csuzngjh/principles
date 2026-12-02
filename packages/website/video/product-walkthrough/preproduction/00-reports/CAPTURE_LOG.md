# Capture Log

Date: 2026-11-13 (Asia/Shanghai). Every entry below was executed on this
machine. Failed attempts are kept, not rewritten.

## 1. Environment and source video

| Time | Action | Result |
| --- | --- | --- |
| 16:1x | PATH restored per project rule; `git status` + tool probe | Git 2.40, Node 26.12.1, FFmpeg 8.1, Playwright 1.64.1 |
| 16:1x | `inspect-video.ps1 -DecodeCheck` on both homepage films | PASS; full decode, 1920×1080, 30 s, AAC 48 kHz mono; SHA-256 recorded in `02-existing-video/metadata/` |
| 16:1x | `extract-thumbnails.ps1` on both films | PASS; 2 contact sheets, 12 keyframes, 2 WAVs |
| 16:1x | First run of the scripts | FAIL: parameter named `$Input` collided with PowerShell's automatic pipeline variable, so the path arrived empty. Fixed by renaming to `-Path` with an `-Input` alias. No product code touched. |

## 2. Graphics

| Time | Action | Result |
| --- | --- | --- |
| 16:2x | `build-chapter-cards.mjs` | 24 HTML + 24 SVG card sources generated |
| 16:2x | `render-graphics.ps1` (first run) | FAIL at report merge: the renderer read the previous report as an array, but the writer stores `{ assets: [...] }`. Fixed; PNGs were already written. |
| 16:2x | `render-graphics.ps1` (final) | PASS: 28 canonical PNG + 24 SVG parity renders + 2 logo PNG |
| 16:2x | Visual review of chapter card and architecture diagram | PASS; one text line in the prompt channel was too wide and was shortened |
| 16:2x | `build-sample-videos.ps1` | PASS: 8 chapter clips, 5 s, 1920×1080, 30 fps, silent |
| 16:2x | `validate-video.ps1` on all 8 | PASS |
| 16:2x | `normalize-video.ps1` on `intro-preview.mp4` | PASS (silent path, no padding needed) |

## 3. Real Console

| Time | Action | Result |
| --- | --- | --- |
| 16:2x | `node scripts/dev/console-experiment.mjs --root .tmp/pd-video-console --no-auth --port 13100` | FAIL: `ERR_MODULE_NOT_FOUND ... @principles/core/dist/runtime/storage-paths.js` — workspace `dist` was stale |
| 16:2x | `npm run build --workspace=@principles/core` | PASS (generated dist only) |
| 16:2x | Retry Console | FAIL: `@principles/host-runtime` did not export `CONSOLE_REQUEST_BUDGET_MS` — its dist was stale too |
| 16:2x | `npm run build --workspace=@principles/host-runtime` | PASS |
| 16:2x | Retry Console | PASS; listening on `http://127.0.0.1:13100`, auth disabled, isolated PD home |
| 16:2x | First `capture-console.mjs` run | All five pages `http_error` 404. Cause: the Console uses HashRouter; `/#/focus` is required. This is test-error, not a product defect. |
| 16:2x | Second run with hash routes | PASS: 5 pages HTTP 200, screenshots written |
| 16:2x | `BrowserContext.recordVideo` | FAIL: `video.path()` returned a path but no file ever existed, before or after `browser.close()`. Minimal repro confirmed headed and headless. |
| 16:2x | Switched to CDP `Page.startScreencast` + FFmpeg concat | PASS: 5 MP4, 15 s, 1920×1080, H.264 |
| 16:2x | Recording modes | `focus` 902 frames; `control-center` 6 frames; `pain` / `principles` / `activation` 1 frame each because the empty state is shorter than the viewport, so scrolling produces no compositor frames. Those three are honest 15 s static holds of the real screenshot. |
| 16:2x | Page errors | Two `403` responses for `/api/governance/rule-candidate-bindings` on `focus` and one on `control-center`. The pages render; the endpoint is gated in the experiment profile. Not treated as a product bug and not hidden. |
| 16:2x | Console shutdown | Background process stopped; port 13100 verified free |

Resulting files:

- `03-console/screenshots/live-{focus,pain,principles,activation,control-center}.png` (1920×1080)
- `03-console/screenshots/live-*-full.png` (full-page evidence)
- `03-console/recordings/{focus,pain,principles,activation,control-center}.mp4`
- `03-console/metadata/capture-session.json`

Read-only guarantee: the script only navigates, waits, scrolls and screenshots.
It never clicks an approval, activation, rejection, or form control.

## 4. Host (Codex / OpenClaw)

| Time | Action | Result |
| --- | --- | --- |
| 16:3x | `codex --version`, `openclaw --version`, `pd --version` | PASS; output saved to `04-agent-host/metadata/host-cli-versions.txt` |
| 16:3x | Host task recording | NOT ATTEMPTED — would execute an agent against a working tree and could mutate files |
| 16:3x | Terminal B-roll via desktop capture | NOT PRODUCED — gdigrab records the whole desktop; privacy cannot be guaranteed. Documented manual procedure in `04-agent-host/MANUAL_CAPTURE.md` |

## 5. Desktop capture smoke test

| Action | Result |
| --- | --- |
| `capture-desktop.ps1 -AutoStopSeconds 3 -VideoSizeWidth 640 -VideoSizeHeight 360` | PASS; ffmpeg started, `q` sent to stdin, exit 0, MKV finalized and decoded |
| `normalize-video.ps1` on that MKV | PASS; 1920×1080 output with `#111827` padding, 30 fps |
| Cleanup | Both test files deleted after validation because the clip could contain unrelated screen content. Only the result is recorded here. |

## 6. Installation page

| Action | Result |
| --- | --- |
| `capture-webpage.mjs --url https://principles-website.pages.dev/install` | PASS; HTTP 200, title "Install Principles Disciple | Principles Disciple"; 3 segments + full page |
| Install execution | NOT PERFORMED — would modify the global npm prefix and user PD runtime |

## 7. Audio

| Action | Result |
| --- | --- |
| `build-audio-tests.ps1` | PASS: 5 s silence, 1 s 1 kHz tone at −18 dBFS, 30 s timing markers at 0/4/8/13/17/25 s; all 48 kHz / 24-bit / stereo |
| Voice-over / music | Not generated, not downloaded |

## 8. Manifest

| Action | Result |
| --- | --- |
| `generate-asset-manifest.mjs` | PASS; `00-reports/ASSET_MANIFEST.json` + `ASSET_INDEX.md` |
