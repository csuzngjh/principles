# Console Recording Script

## 1. Start a safe Console

Never record against the Owner's production workspace without permission. Use
the repository's isolated experiment instance:

```powershell
cd D:\Code\principles
node scripts/dev/console-experiment.mjs `
  --root D:/Code/principles/.tmp/pd-video-console `
  --no-auth --port 13100
```

The launcher prints the isolated PD home, workspace and cache. Production state
is unreachable by construction.

Health check (expect HTTP 200):

```powershell
Invoke-WebRequest http://127.0.0.1:13100/api/health -UseBasicParsing
```

The UI is a HashRouter. `/#/focus` is correct; `/focus` returns 404 by design.

## 2. Automated read-only capture

```powershell
cd packages/website/video/product-walkthrough/preproduction/08-scripts
node ./capture-console.mjs --base-url http://127.0.0.1:13100 --hold 15
```

Outputs: `03-console/screenshots/live-*.png`, `03-console/recordings/*.mp4`,
`03-console/metadata/capture-session.json`.

The script never clicks an approval, activation, rejection, or form control.

## 3. Shot list

| # | Route | Duration | What must be visible | Safe interaction |
| --- | --- | --- | --- | --- |
| 1 | `/#/focus` | 15–20 s | Current focus / empty state, primary navigation | None or slow scroll |
| 2 | `/#/pain` | 15–20 s | Pain list or empty state, filter/count affordance | Scroll only |
| 3 | `/#/principles` | 15–20 s | Principle list, status chips | Scroll only |
| 4 | `/#/activation` | 15–20 s | Activation list, channel/status | Scroll only |
| 5 | `/#/control-center` | 15–20 s | Control center overview | Scroll only |

If a page shows a detail drawer with no write controls, opening it is allowed.
If it contains approve/edit/activate buttons, do not click them; hover only.

## 4. Production capture (Owner's own workspace)

Use only with the Owner present:

```powershell
pd console open --workspace "<owner-workspace>"
```

Then record with a dedicated desktop capture session:

```powershell
./capture-desktop.ps1 -Output ../../03-console/recordings/console-focus-raw.mkv
```

Normalize:

```powershell
./normalize-video.ps1 -Path ../../03-console/recordings/console-focus-raw.mkv `
  -Output ../../03-console/recordings/console-focus.mp4
```

## 5. Naming

```
03-console/
  screenshots/console-<page>-<state>-<yyyymmdd>.png
  recordings/console-<page>-<yyyymmdd>.mp4
  metadata/console-<page>-<yyyymmdd>.json
```

States: `empty`, `populated`, `detail`. Never name an empty state `populated`.

## 6. Forbidden

- Do not seed fake Pain/Diagnosis/Principle/Activation records.
- Do not click "approve", "activate", "reject", "delete" for a better shot.
- Do not use the Owner's real data without explicit permission.
- Do not label a historical screenshot as the current build.
- Do not record API keys, tokens, email addresses or machine paths in frame.
