# Product Claims Matrix

Use this table before writing narration or overlaying text. A claim may only be
used at the evidence level shown. `FORBIDDEN` claims must not appear in any cut,
including B-roll captions.

| # | Claim | Evidence | Level | Allowed use |
| --- | --- | --- | --- | --- |
| C1 | PD captures Owner-relevant behavior evidence (pain) with traceable source | `docs/product/PRODUCT_IDENTITY.md`; Console `/pain`; `pd pain` CLI surface | PRODUCT DOC + PREVIEW UI | Explain the concept; do not claim a specific volume of evidence |
| C2 | PD produces a diagnosis and a reviewable principle proposal | Console `/principles`; `docs/audit/governance-runtime-map.md` | PRODUCT DOC + PREVIEW UI | Explain the loop |
| C3 | The Owner approves, edits, defers or rejects; nothing activates without review | PRODUCT_IDENTITY; Console `/activation`; review screenshots | PRODUCT DOC + PREVIEW UI | State explicitly; this is a core boundary |
| C4 | Activation is reversible and observable | governance-runtime-map; `pd activation` commands in the repo | PRODUCT DOC | Say "reversible and observable" |
| C5 | RuleHost starts in shadow and cannot block in shadow mode | `governance-runtime-map.md`; `packages/openclaw-plugin/src/core/rule-host.ts` | CODE-BACKED | Say "shadow observes only" |
| C6 | Runtime channels are fail-open: a PD failure returns allow | `governance-runtime-map.md`; rule-host/codex hooks snapshots | CODE-BACKED | Say "PD never blocks the host because PD itself failed" |
| C7 | Prompt governance is a soft channel and cannot block an action | governance-runtime-map | CODE-BACKED | Say "shapes attention, cannot block" |
| C8 | The 30 s homepage film is an illustrative mechanism explanation | `STORYBOARD.md`; existing film | PREVIEW | Use as visual reference only; label accordingly if reused |
| C9 | PD Console exists and renders Focus / Pain / Principles / Activation / Control Center | Real live capture on 2026-11-13 (empty states) | PREVIEW | Show real UI; do not imply populated data |
| C10 | The official install commands are `npx create-principles-disciple --yes`, `openclaw gateway --force`, `pd console open ...` | `InstallGuide.vue` lines 450–463; official page screenshot | VERIFIED SOURCE | Show as commands; do not claim the install succeeded unless recorded |
| C11 | Codex / OpenClaw / PD CLIs are installed on this machine | `host-cli-versions.txt` | LOCAL EVIDENCE | Use only as environment B-roll, never as PD product validation |
| C12 | PD "learns automatically" from every correction | none | FORBIDDEN | — |
| C13 | Every mistake becomes a principle | contradicted by PRODUCT_IDENTITY | FORBIDDEN | — |
| C14 | PD uses a fixed "three strikes" threshold | contradicted by product docs ("grouped, uncounted") | FORBIDDEN | — |
| C15 | PD automatically clusters similar problems by embedding similarity | not an implemented/verified feature | FORBIDDEN | — |
| C16 | PD trains or fine-tunes the model / changes model weights | contradicted by the architecture | FORBIDDEN | — |
| C17 | PD blocks all unsafe actions by default | contradicted by shadow-first and fail-open | FORBIDDEN | — |
| C18 | PD has been *validated* in a live host | one recorded host turn (2026-11-13) does not establish product-level validation | FORBIDDEN (as validation) | Say at most "one real host turn was recorded"; point at `04-agent-host/stills/class3-attempt3-final-reply.png` |
| C19 | The Console screenshots prove populated product behavior | they are empty states / historical review captures | FORBIDDEN (as proof) | Allowed only as UI preview |
| C20 | PD guarantees fewer repeated corrections | outcome not measured | FORBIDDEN as a guarantee | Allowed as brand wish only with "designed to" / no numeric claim |
| C21 | The host UI showed «变更提案（待确认）» and `📌 应用了你的原则「210e7dba-…」：…` in the same final reply | `04-agent-host/stills/class3-attempt3-final-reply.png`; `10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` | LOCAL EVIDENCE (single run, isolated workspace, self-report flag ON) | Show the still or clip; caption must state one run + flag enabled for the run |
| C22 | The `📌` line proves the principle caused the behaviour | no causal evidence; the line is `agent_claimed` / `self_reported` in `principle-application-ledger.ts` | FORBIDDEN | Never say "this proves the principle worked" |
| C23 | A default install shows the `📌` line | `principle_receipt_self_report` is `enabled: false` by default (`feature-flag-contract.ts`) | FORBIDDEN | Must state the flag was turned on for this capture |
| C24 | A missing `📌` line proves the principle did not apply (or: its presence proves it did) | the directive says to omit the line when nothing changed; omission is voluntary, presence is self-reported | FORBIDDEN as inference | Describe only what is on screen: "the line does not appear" / "the line appears" |
| C25 | These Console screens are the current product UI | `03-console/latest-20261113/` captured on `8582e5dd`, isolated root, commit recorded in metadata | LOCAL CAPTURE, EMPTY_STATE | Show with a persistent "空状态界面" label; never imply data flow |
| C26 | PD has a default-configuration host recording | Gate 4 BLOCKED — gateway port 19789 held by the real instance; no footage exists | FORBIDDEN (asset does not exist) | Do not substitute attempt3 or any other clip |
| C27 | The Chinese graphics are final-brand approved | rendered from `06-graphics/zh` with the approved copy, but no external brand sign-off was performed | GENERATED, READY | Use in the zh film; do not alter product-name casing |

## Language rules

- Prefer "designed to", "can", "lets the Owner" over "guarantees".
- Never attach a percentage, time saving, or error-reduction figure without a
  measured source.
- When showing the 30 s film or the animation cards, keep a visible
  `机制示意 / Illustrative` label in the edit decision list (not necessarily
  burned into the frame).
- When showing real Console captures, do not overlay invented data.

## Evidence map

| Document / path | Role |
| --- | --- |
| `docs/product/PRODUCT_IDENTITY.md` | Intent truth: what PD owns and does not own |
| `docs/audit/governance-runtime-map.md` | Implementation-backed runtime map, fail-open, shadow/live |
| `packages/openclaw-plugin/src/core/rule-host.ts` | Actual RuleHost surface |
| `packages/website/.vitepress/theme/components/InstallGuide.vue` | Shipped commands |
| `03-console/metadata/capture-session.json` | What was actually captured |
| `03-console/latest-20261113/metadata/*.json` | Latest-source capture: commit, owner=demo, evidence=EMPTY_STATE |
| `06-graphics/zh/rendered/` | Chinese-only cards, intro, outro |
| `07-audio/narration-zh-final.md` + `subtitles-zh.srt` | Approved zh wording and claim self-check |
| `00-reports/PHASE4_HOST_DEFAULT_BLOCKED.md` | Why the default-config host clip does not exist |
| `04-agent-host/stills/class3-attempt3-final-reply.png` | Host still: proposal block + `📌` line, one run, flag ON |
| `10-e2e-edited/` + `INDEX.md` | Seven E2E clips with source clip and cut points |
| `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts` | `principle_receipt_self_report` default-off |
| `packages/openclaw-plugin/src/core/principle-application-ledger.ts` | Self-report written as `agent_claimed` |
| `04-agent-host/metadata/host-cli-versions.txt` | Host versions, nothing more |
