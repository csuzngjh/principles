---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/install-layout": patch
"@principles/pd-cli": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Clean-Slate Wave 1A dead code and overdue compatibility cleanup:

- Align `PD_ARCHITECTURE_OVERVIEW.md` §6.5 and `VERSIONING_AND_COMPATIBILITY.md` with `AGENTS.md` §2A Clean-Slate (marking post-GA compatibility/deprecation cycles suspended during Clean-Slate and updating stale `RUNTIME_V2_SCHEMA_VERSION` references).
- Re-point live RuleCode sandbox security and replay/live parity guards (`sandbox-escape-regression.test.ts`, `rulecode-replay-live-parity.test.ts`, `architecture-regression.test.ts`, `child-process-windows-hide.test.ts`) onto `@principles/host-runtime/src/rule-implementation-runtime.ts`, and delete the dead OpenClaw plugin copy (`rule-implementation-runtime.ts` + `node-vm-polyfill.ts`).
- Delete the obsolete zero-reference `runtime-barrel-surface.json` fixture.
- Remove the overdue Core 4.x `@principles/core/runtime-v2` fallbacks in the Codex plugin payload (`pd-setup.cjs`, `verify-pinned-runtime-capability.cjs`, with `.codex-plugin/plugin.json` bumped to `0.3.71`), retire deprecated zero-consumer compatibility aliases (`RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS`, `isRuntimeV2Exclusive` in `pd demo story-a --json`, `DEFAULT_CAS_LOCK_STALE_MS` / ignored `staleMs` on CAS transition options, and `getLedgerFilePath` in `openclaw-plugin`), and tighten `io-seam-registry.json` (`namingPolicy.exemptFiles` and `allowedIdentifiers`).
