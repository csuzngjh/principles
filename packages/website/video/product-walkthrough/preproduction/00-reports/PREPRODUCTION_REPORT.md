# PD Product Video — Preproduction Final Report

Date: 2026-11-13
Task: TASK-PD-VIDEO-PREPRODUCTION-001
Overall result: **PASS_WITH_LIMITATIONS**

---

## Owner Review Card

### 1. Problem

The product needs a verifiable video-production base, but the repository only had
a 30-second homepage explainer, scattered review screenshots, and no repeatable
capture / normalization / indexing workflow. Any new video made without this base
would mix real UI, historical screenshots, and invented data.

### 2. Before

- One 30 s film (zh/en), 1920×1080, used as the homepage demo.
- Console screenshots existed only inside a review folder, with no provenance
  metadata, no recordings, and no asset index.
- No bilingual chapter cards, no architecture diagrams, no video/audio
  validation scripts in this area.

### 3. After

- A **357-entry, 61.46 MiB** preproduction pack under
  `packages/website/video/product-walkthrough/preproduction/`.
- 24 bilingual card sources (HTML + SVG), 4 architecture diagrams, 28 rendered
  1920×1080 PNG, 2 brand lockups.
- 5 real Console screenshots + full-page evidence + 5 × 15 s real Console
  recordings, with commit SHA, HTTP status and hashes.
- 8 test chapter clips (5 s) and a 40 s concatenated sample, all validated.
- 10 repeatable scripts, all executed at least once on this machine.
- 8 reports including a claims matrix and a generated asset index/manifest.

### 4. Existing mechanism reused

- `packages/website/video/homepage-demo/design.md` and the existing 30 s film
  assets (palette, typography, timing, narration table).
- `scripts/dev/console-experiment.mjs` for an isolated, non-production Console.
- The repository's existing Playwright + Chromium and FFmpeg installations.
- `InstallGuide.vue` as the only source of install commands.
- `docs/product/PRODUCT_IDENTITY.md` and `docs/audit/governance-runtime-map.md`
  as claim authorities.

### 5. Complexity Delta

```
New durable source of truth: NO      (this pack is derived; product docs remain authoritative)
New persisted schema/state:  NO      (isolated .tmp experiment state only)
New subsystem/service:       NO
New public abstraction:      NO
New runtime feature flag:    NO
New cross-package dependency:NO      (no package.json change)
New host-specific behavior:  NO      (documentation only)
New external/network capability: YES (one read-only capture of the public install page)
```

The only `YES` is a read-only HTTP GET of
`https://principles-website.pages.dev/install`, used to capture the official
install page. It does not authenticate, install, or mutate anything. It can be
removed by deleting `05-installation/screenshots/`.

### 6. Design reason

The smallest coherent solution was to reuse existing assets and tooling rather
than create a video subsystem:

- Existing brand tokens and film metadata instead of a new design system.
- Existing Playwright/Chromium instead of ImageMagick.
- Existing FFmpeg for all video/audio work.
- The existing isolated Console launcher instead of touching production state.
- Plain HTML/SVG sources instead of a template engine or build system.

### 7. Verification

| Evidence | Command / file | Result |
| --- | --- | --- |
| Original film integrity | `inspect-video.ps1 -DecodeCheck` | PASS, full decode, SHA-256 recorded |
| Extracted material | `extract-thumbnails.ps1` | 2 contact sheets, 12 keyframes, 2 WAV |
| Graphics | `render-graphics.ps1` | 28 canonical PNG + 24 parity + 2 logo |
| Chapter clips | `build-sample-videos.ps1` + `validate-video.ps1` | 8/8 PASS, 1920×1080, 30 fps |
| Sample sequence | `validate-video.ps1` | PASS, 40.00 s, full decode |
| Console screenshots/recordings | `capture-console.mjs` | 5/5 HTTP 200, 5 × 15 s MP4 |
| Desktop capture | `capture-desktop.ps1` | PASS, MKV finalized, decoded, normalized |
| Audio references | `build-audio-tests.ps1` | PASS, 48 kHz / 24-bit / stereo |
| Install page | `capture-webpage.mjs` | PASS, HTTP 200 |
| No tracked source edits | `git diff --name-only` | empty |

### 8. Risk

- Console dist was stale; starting the Console required building
  `@principles/core` and `@principles/host-runtime`. Only generated `dist` was
  written, no source change. A future run with a stale build will fail the same
  way until rebuilt.
- Three Console pages are shorter than the viewport, so their recordings are
  honest 15 s static holds, not continuous motion.
- Console pages show empty states. They do not demonstrate populated product
  data, and must not be presented as such.
- Host material was captured outside this pack (E2E worktree, 2026-11-13) and is
  indexed here as LOCAL EVIDENCE: one still, seven clips. It is a single run in
  an isolated workspace with `principle_receipt_self_report` turned **on**; the
  flag is `enabled: false` by default. No causal or product-level validation is
  claimed.
- The 30 s film remains an illustrative mechanism explainer; it is not current
  build validation.

### 9. Rollback / recovery

- Delete `packages/website/video/product-walkthrough/preproduction/`.
- Delete `.tmp/pd-video-console/` and `.tmp/pd-video-frames/` if present.
- No database, schema, feature flag, production data, website page or homepage
  video was modified, so no data rollback is required.
- The local `dist` rebuild can be discarded by a clean rebuild; it is generated
  output, not a source change.

### 10. Follow-ups (deliberately excluded)

1. Record further host sessions (Codex / OpenClaw) in disposable workspaces.
2. Capture a populated Console with the Owner's permission.
3. Record Chinese and English voice-over from `07-audio/narration-timing.md`.
4. License music/SFX and archive the license files.
5. Edit the full 6–9 minute walkthrough and 2–3 minute cutdown.
6. Optional 4K / 60 fps variant.
7. Fix or explain the `403` on `/api/governance/rule-candidate-bindings` in the
   experiment profile (recorded, not fixed here).

---

## 1. Deliverables

```
packages/website/video/product-walkthrough/preproduction/
├── 00-reports/            8 reports + probe + generated manifest/index
├── 01-brand/              logo, favicon, typography, colors, references
├── 02-existing-video/     metadata, contact sheets, keyframes, audio, posters
├── 03-console/            5 real screenshots + 10 evidence shots, 5 recordings, metadata
├── 04-agent-host/         host version evidence, manual capture procedure, 1 key still
├── 05-installation/       official page captures + verified commands
├── 06-graphics/           24 HTML + 28 SVG sources, 28 PNG + 24 parity renders
├── 07-audio/              terminology, timing, specs, checklist, test WAVs
├── 08-scripts/            11 tested scripts
├── 09-sample-output/      8 chapter clips, 40 s sample, contact sheet
└── 10-e2e-edited/         7 E2E clips (7 files) + cut-point INDEX.md
```

## 2. Graphics produced

| Group | Count | Notes |
| --- | --- | --- |
| Chapter cards | 7 × 2 languages | HTML + SVG, 1920×1080 |
| Intro / outro | 2 × 2 languages | "Fewer repeated corrections. More certainty." / "You stay in control." |
| Product name card | 2 languages | Reviewable · Reversible · Observable |
| Subtitle style | 2 languages | Includes subtitle safe-area guide |
| Backgrounds | dark + light | Grid + glow, no content |
| Architecture diagrams | 4 | Governance loop, RuleHost lifecycle, Owner/Agent relationship, Pain→Principle |
| Brand lockups | 2 | Dark and light, 1600×400 |

## 3. Real vs Preview vs Blocked

| Material | Class | Evidence |
| --- | --- | --- |
| 2026-11-11 Console review screenshots | PREVIEW (historical) | Copied, provenance recorded |
| 2026-11-13 Console screenshots/recordings | PREVIEW (real, empty state) | `capture-session.json` |
| Official install page captures | PREVIEW (real page) | HTTP 200 |
| Host CLI versions | LOCAL EVIDENCE | `host-cli-versions.txt` |
| Host behavior still + E2E clips | LOCAL EVIDENCE (1 run, self-report flag ON) | `04-agent-host/stills/`; `10-e2e-edited/INDEX.md` |
| 30 s homepage film | PREVIEW (illustrative) | Not treated as validation |
| Chapter clips | TEST OUTPUT | 5 s cards, not final edit |

## 4. Limitations

1. **Host coverage is one run, not validation.** One still and seven clips come
   from a single isolated-workspace session with `principle_receipt_self_report`
   **on** (default: off). The `📌` line is `agent_claimed`, so it does not prove
   causality. See `PRODUCT_CLAIMS_MATRIX.md` C21–C24.
2. **No installation video.** Installing would modify the machine's global npm
   prefix and PD runtime. Commands are verified, installation is not performed.
3. **Console is empty-state.** Real UI, real capture, no seeded data.
4. **Three recordings are static holds** because the pages are shorter than the
   viewport. This is recorded, not hidden.
5. **No voice-over, music or SFX.** Only timing references and specifications.
6. **No 4K / 60 fps.** The delivery contract is 1920×1080 / 30 fps.
7. **One API endpoint returned 403** in the experiment profile. The pages render;
   the cause was not investigated because product defects are out of scope.

## 5. Next steps (in order)

1. Owner approves the visual direction and the claims matrix.
2. Capture further host B-roll; `04-agent-host/MANUAL_CAPTURE.md` still applies.
3. Capture populated Console screens (Owner's workspace, explicit permission).
4. Record zh/en voice-over.
5. License music and SFX.
6. Edit the full walkthrough and cutdown.
7. Re-run `validate-video.ps1` on every export and regenerate the manifest.

## 6. Reproduction

```powershell
cd packages/website/video/product-walkthrough/preproduction/08-scripts
./inspect-video.ps1 ../../public/homepage-demo-zh.mp4 -DecodeCheck
./extract-thumbnails.ps1 ../../public/homepage-demo-zh.mp4 -Name homepage-demo-zh -OutRoot ../02-existing-video
./render-graphics.ps1
./build-sample-videos.ps1
./build-audio-tests.ps1
node ./generate-asset-manifest.mjs
```

Console capture:

```powershell
cd D:\Code\principles
node scripts/dev/console-experiment.mjs --root D:/Code/principles/.tmp/pd-video-console --no-auth --port 13100
# in another terminal:
cd packages/website/video/product-walkthrough/preproduction/08-scripts
node ./capture-console.mjs --base-url http://127.0.0.1:13100 --hold 15
```

## 7. Boundary compliance

- No PD business code, schema, production data or feature flag changed.
- No deployment, PR creation or merge.
- No overwrite of the official site or the homepage video.
- No fabricated Pain / Diagnosis / Principle / Activation data.
- No offline recording presented as live host validation.
- No system-level software installed.
- No music or fonts with unclear copyright.
- Product defects were recorded, not fixed.

## 8. Final conclusion

**PASS_WITH_LIMITATIONS**

All deliverables that do not require human-driven capture or licensing are
complete and verified. The missing pieces are explicitly listed, with executable
manual procedures, and are not disguised as completed work.
