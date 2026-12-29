---
"@principles/install-layout": minor
"@principles/pd-cli": minor
"create-principles-disciple": patch
---

One Console for every workspace of an installation (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1/§4.0). `pd console open` with no `--workspace` — the Companion's entry — now opens the installation's aggregate Console instead of failing with `workspace_missing`. The launcher decides the scope before anything else (`--scope`, then `PD_CONSOLE_SCOPE`, then the default: aggregate in a normal install, single in an isolated one), reuses the running aggregate of this installation only after checking its installation, Owner, protocol, version and re-verified target list, starts one aggregate at a time under a per-installation launch lock, and records the instance's address so a later entry finds it whatever port it prefers. A `--workspace` opens that workspace's own target by a deep link (`/?workspaceRef=`); an instance that refuses to start has its reason and next step relayed instead of a bare exit code.

The aggregate Console addresses every governance request to the workspace the request names (`x-pd-workspace-ref`, `x-pd-binding-revision` on writes) and serves none without one; the page that is opened offers the choice, enters a deep-linked target directly, and lets the Owner switch workspaces from the sidebar. An instance that names no workspace anchors at the first workspace it can verify, never the directory it was started from; with nothing verified it refuses to start. `@principles/install-layout` gains the opaque identities behind this (installation, workspace ref, binding revision, Owner scope) and the launcher ⇄ console protocol version.

`pd console open --scope single` keeps the one-workspace behavior unchanged, exact-match reuse included.
