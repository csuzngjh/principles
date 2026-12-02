# PD Product Video — Source Asset Inventory

Date: 2026-11-13. Hashes and byte counts for every copied file are in
`ASSET_MANIFEST.json`; this document explains what each source is and whether it
may be used.

## 1. Brand sources

| Asset | Repository source | Copy in this pack | Spec | Use | State |
| --- | --- | --- | --- | --- | --- |
| Logo mark | `packages/website/public/images/logo.svg` | `01-brand/logo/logo.svg` | 723 B SVG | Chapter top bar, intro, outro | ORIGINAL, unmodified |
| Favicon | `packages/website/public/images/favicon.svg` | `01-brand/favicon/favicon.svg` | 723 B SVG | End card / site reference | ORIGINAL |
| Dark lockup | generated from the mark + wordmark | `01-brand/logo/logo-lockup-dark.svg` + PNG | 1600×400 | Chapter and end-card lockup | GENERATED, on-brand |
| Light lockup | generated from the mark + wordmark | `01-brand/logo/logo-lockup-light.svg` + PNG | 1600×400 | Light inserts only | GENERATED |
| Inter 400 / 700 | `homepage-demo/capture/assets/fonts/` | `01-brand/typography/` | 23.7 / 24.4 KB WOFF2 | Display and body | ORIGINAL (OFL) |
| JetBrains Mono 500 | `node_modules/@fontsource/jetbrains-mono` | `01-brand/typography/` | 21.8 KB WOFF2 | Labels, chapter index | ORIGINAL (OFL) |
| Noto Sans SC | Windows system font | not copied | system | Chinese text | System dependency |
| Palette | `design.md` + `.vitepress/theme/custom.css` | `01-brand/colors/brand-palette.json` + CSS | tokens | All graphics | GENERATED from existing tokens |

Typography note: Inter is not installed system-wide. HTML cards load it via
`@font-face` from the pack; SVG sources embed the same `@font-face` URLs. Renders
are produced through a local HTTP server so fonts resolve exactly.

## 2. Existing film (do not reuse as the product intro)

| Asset | Specification | Notes |
| --- | --- | --- |
| `packages/website/public/homepage-demo-zh.mp4` | 1920×1080, H.264, 30.00 s, AAC 48 kHz mono, 1,297,926 B | Homepage explainer; illustrative mechanism, not host validation |
| `packages/website/public/homepage-demo-en.mp4` | 1920×1080, H.264, 30.00 s, AAC 48 kHz mono, 1,399,217 B | Same film, English |
| `homepage-demo-poster-zh.webp` | 960×540, 23,094 B | Poster frame |
| `homepage-demo-poster-en.webp` | 960×540, 27,686 B | Poster frame |

Derived material:

- `02-existing-video/metadata/*.probe.json` — duration, codecs, SHA-256, full
  decode result.
- `02-existing-video/thumbnails/*.png` — 3×2 contact sheets (6 samples across
  the full duration).
- `02-existing-video/extracted-frames/*/` — six keyframes at 0.5 / 3.0 / 10.5 /
  15.6 / 22.5 / 28.5 s, original resolution.
- `02-existing-video/audio/*.wav` — 48 kHz stereo PCM extracted from the mono
  source (upmixed, not an improvement in source quality).
- `02-existing-video/reusable-assets/*.webp` — posters.

Reuse decision: usable as `PREVIEW` mechanism explanation and as poster/B-roll
texture. **Not** usable as the new product intro, not as evidence of host
behavior, and not as evidence that the current build behaves the same way.

## 3. Console

| Asset | Source | Count / spec | State |
| --- | --- | --- | --- |
| Historical screenshots | `docs/reviews/assets/2026-11-11-pd-console-uiux/` | 53 PNG, ~5.99 MB total | PREVIEW; real review captures from 2026-11-11, not the current build |
| Live screenshots | isolated Console, this task | 10 files (5 viewport + 5 full-page), 1920×1080 | PREVIEW; real empty-state pages, captured 2026-11-13 |
| Live recordings | CDP screencast + FFmpeg | 5 MP4, 15 s each, 1920×1080, H.264 | PREVIEW; read-only scroll/hold, no approvals |
| Capture metadata | `03-console/metadata/capture-session.json` | commit SHA, HTTP status, hashes, page errors | GENERATED |

Coverage: `/focus`, `/pain`, `/principles`, `/activation`, `/control-center`
(HashRouter URLs `/#/...`). No data was seeded or fabricated; empty states are
kept as empty states.

## 4. Host and installation

| Asset | Source | State |
| --- | --- | --- |
| Host CLI versions | local `codex`, `openclaw`, `pd` | `04-agent-host/metadata/host-cli-versions.txt`; GENERATED evidence |
| Host material | E2E worktree run, 2026-11-13 (isolated workspace) | 1 key still + 7 clips in `04-agent-host/stills/` and `10-e2e-edited/`; LOCAL EVIDENCE, single run, self-report flag ON |
| Install page screenshots | `https://principles-website.pages.dev/install` | 3 segments + full page, HTTP 200; PREVIEW |
| Install commands | `InstallGuide.vue` lines 450–463 | `05-installation/commands/install-commands.md`; VERIFIED against source |

Host versions observed:

- `codex-cli 0.168.0`
- `OpenClaw 2026.11.1 (4ffdd20)`
- `Principles Disciple 2.8.6 (bundled-2.8.6-98b6a1af7008)`

## 5. Specification sources (read, not copied in full)

| Document | What it establishes |
| --- | --- |
| `docs/product/PRODUCT_IDENTITY.md` | product boundary, Owner governance, what PD does not own |
| `docs/audit/governance-runtime-map.md` | lifecycle, channels, fail-open, shadow/live |
| `packages/openclaw-plugin/src/core/rule-host.ts` | actual RuleHost enforcement surface |
| `packages/website/video/homepage-demo/design.md` | palette, typography, motion, audio intent |
| `packages/website/video/homepage-demo/STORYBOARD.md` | scene timing and copy |
| `packages/website/video/homepage-demo/voiceover/scenes.json` | exact 30 s narration timings |
| `packages/website/.vitepress/theme/components/InstallGuide.vue` | shipped install commands |

## 6. Assets deliberately not produced

- No voice-over or TTS.
- No licensed music or SFX.
- No fabricated Console data (Pain, Diagnosis, Principle, Activation).
- No fake terminal recording for Codex / OpenClaw.
- No AI-generated "product screenshot" images.
- No modification of the website, the homepage film, production data, schemas or
  feature flags.
