# Installation Commands (verified from the official site)

Every command below is copied from
`packages/website/.vitepress/theme/components/InstallGuide.vue`
(lines 450–463). Do not paraphrase flags in the video overlay.

## OpenClaw path

```powershell
npx create-principles-disciple --yes
openclaw gateway --force
pd console open --workspace "<your-workspace-path>"
pd runtime canary --workspace "<your-workspace-path>" --json
```

## Codex path

```powershell
codex plugin marketplace add csuzngjh/principles
codex plugin add principles-disciple@principles
pd health --host codex
```

If the `pd` CLI is missing:

```powershell
npm install -g @principles/pd-cli
```

## WorkBuddy path (not yet published)

The official page states that the npm package carrying `--host workbuddy` is not
published yet. Do not show these commands as runnable today.

```powershell
npx create-principles-disciple --host workbuddy --provider openai --api-key-env OPENAI_API_KEY
npx create-principles-disciple --host workbuddy --provider openai --api-key-env OPENAI_API_KEY --model <model-id> --base-url <openai-compatible-endpoint>
```

## On-screen rules

- Show the placeholder as `<your-workspace-path>` in the command, then replace it
  on screen with a neutral demo path such as `D:\pd-video-demo\workspace`.
- Never show a real API key, token, email address, or machine user name.
- Do not imply the command succeeded unless the terminal output is captured in
  the same take.
- `--yes` skips prompts; narrate what it accepts rather than implying it is
  risk-free.
- Blur or crop unrelated terminal history.
