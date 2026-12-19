# src/core/ — OpenClaw Workspace Integration

Use the [active PD architecture overview](../../../../docs/architecture/PD_ARCHITECTURE_OVERVIEW.md) for package ownership. This directory is not a second domain core.

| Task | Current entry | Boundary |
| --- | --- | --- |
| Workspace facade and paths | `workspace-context.ts`, `../utils/workspace-resolver.ts` (paths from `@principles/core/runtime/storage-paths`) | Resolve and scope OpenClaw workspace state; do not hardcode paths. |
| Workspace setup and ledger | `init.ts`, `principle-tree-ledger.ts` | Seed through the canonical Core ledger; no second ledger writer. |
| PD workspace configuration | `@principles/host-runtime` (`loadPdConfigForPlugin`, `loadFeatureFlagFromConfig`, `resolveObserverConfig`) | `.pd/config.yaml` is the only PD-owned workspace configuration. Tool observations use `profile:`; low-level trajectory and loop detection tuning uses runtime defaults. |
| Pain and trajectory evidence | `pain-service.ts`, `../hooks/pain.ts`, `trajectory.ts` | Host facts and normal Pain ingress; keep the SQLite evidence and receipt paths intact. |
| Workspace session and logs | `session-tracker.ts`, `event-log.ts` | Workspace-scoped session and evidence support. |
| Correction keyword learning and health | `signal-health.ts` (`CorrectionCueLearner` from `@principles/host-runtime`) | Thin delegation to `@principles/host-runtime`; it owns the shared learner and health store. |
| Keyword optimization and observer | `../service/keyword-optimization-service.ts`, `../service/correction-observer-service.ts` | Shared optimizer and single-cycle execution are in host-runtime. OpenClaw keeps its adapter, timer, epoch guards and confirmation consumer; the correction observer is not a general internalization scheduler. |

Use existing workspace services and named write boundaries. Keep consent and the configured model prerequisites intact for automatic learning. Do not write `.state/` files directly from hooks.

**Retired; do not restore or add compatibility callers:** old detection funnel/service, evolution reducer, principle compiler, plugin `pd-task-*` modules, OpenClaw chat slash commands and aliases, the PRI-1150 `llm_input` prompt-presence observer, and `PAIN_DICTIONARY`. The live Prompt injection, run/turn correlation and retained Core types are not those retired implementations.
