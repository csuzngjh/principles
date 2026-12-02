# Installation Chapter — Capture Status

## What exists

- `screenshots/install-page-01..03.png` and `install-page-full.png`: real captures
  of `https://principles-website.pages.dev/install`, 1920×1080, HTTP 200,
  captured 2026-11-13. Metadata and hashes in `screenshots/install-page.json`.
- `commands/install-commands.md`: commands copied verbatim from the official
  InstallGuide component.

## What does not exist

- No install was executed against this machine. Installing the product would
  modify the global npm prefix and the user's PD runtime, which is outside this
  task's boundary.
- No installation terminal recording was produced. A real recording must show
  the command and its actual output in the same take. A fabricated terminal is
  forbidden.

## Manual capture checklist

1. Use a disposable Windows user profile or VM.
2. Record the screen with `capture-desktop.ps1` (see `04-agent-host/MANUAL_CAPTURE.md`).
3. Run the commands from `commands/install-commands.md` exactly.
4. Capture: install start → package download → gateway start → console opens →
   health check result.
5. Stop recording, normalize, validate.
6. Crop to 1920×1080; blur paths that reveal the machine user name.

## Claim boundaries

- The install page describes the current shipped flow. A screenshot of the page
  is **not** evidence that installation succeeded.
- WorkBuddy commands are explicitly "next release" on the page; do not present
  them as available.
