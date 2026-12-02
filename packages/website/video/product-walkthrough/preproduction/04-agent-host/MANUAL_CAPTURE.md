# Agent Host B-roll — Status and Manual Capture

## Status: BLOCKED for automatic host video (2026-11-13)

Real host CLIs are installed on this machine:

- `codex-cli 0.168.0`
- `OpenClaw 2026.11.1 (4ffdd20)`
- `Principles Disciple 2.8.6 (bundled-2.8.6-98b6a1af7008)`

Evidence: `metadata/host-cli-versions.txt`.

What is **not** possible safely in this task:

- Driving a real `codex exec` or OpenClaw task would execute an agent against a
  working tree and could mutate files. The task boundary forbids that.
- There is no scripted, read-only window-capture path for a terminal UI here.
  Desktop capture works (`capture-desktop.ps1` was verified), but it records the
  entire screen and cannot guarantee the absence of unrelated windows or
  secrets. Recording it for a deliverable would violate the "no sensitive
  information" boundary.

Therefore no host video was produced. Do not substitute a mock terminal.

## What to record manually

Use a dedicated, clean desktop session. Close mail, chat, password managers and
any window containing tokens.

1. Start capture:

   ```powershell
   cd packages/website/video/product-walkthrough/preproduction/08-scripts
   ./capture-desktop.ps1 -Output ../../04-agent-host/recordings/codex-host-raw.mkv
   ```

2. In a terminal, run only non-mutating commands for the "host exists" shot:

   ```powershell
   codex --version
   openclaw --version
   pd --version
   ```

3. For the real "host works" shot, use a disposable workspace **outside** this
   repository:

   ```powershell
   mkdir D:\pd-video-demo\workspace
   cd D:\pd-video-demo\workspace
   # run one small task in the host, e.g. create and verify a hello.txt
   ```

   Capture the host's own UI (Codex desktop or terminal), not a fabricated
   terminal skin.

4. Press ENTER in the capture terminal to stop. FFmpeg finalizes the MKV.

5. Normalize and validate:

   ```powershell
   ./normalize-video.ps1 -Path ../../04-agent-host/recordings/codex-host-raw.mkv `
     -Output ../../04-agent-host/recordings/codex-host.mp4
   ```

## Shot list

| Shot | Content | Classification | Minimum |
| --- | --- | --- | --- |
| H1 | Host version / identity | HOST_ONLY | 3 s |
| H2 | Task prompt typed by the human | HOST_ONLY | 5 s |
| H3 | Tool call / file write visible in host UI | HOST_ONLY | 8 s |
| H4 | Result and verification | HOST_ONLY | 5 s |
| H5 | PD governance surface, if visible in that host | PD_PRODUCT | 8 s |

## Classification

- `HOST_ONLY` — proves the host is real; says nothing about PD.
- `PD_PRODUCT` — shows PD behavior in a real host; must include the actual
  evidence, not a re-enactment.
- `PREVIEW` — UI/visual reference only.

Never label H1–H4 as PD behavior validation. The 30s homepage film is an
illustrative mechanism explainer (`PREVIEW`), not host validation.
