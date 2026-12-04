# src/core/ — Domain Core

OpenClaw workspace integration, configuration, trajectory evidence, and compatibility services.

## WHERE TO LOOK

| Task | File | Notes |
|------|------|-------|
| Trust permissions | `trust-engine.ts` | 4-stage model, score floor=30, cold-start grace |
| Core principle seeds | `init.ts`, `principle-tree-ledger.ts` | Fresh workspaces seed the canonical ledger, not the old training-state adapter |
| Legacy event stream | `evolution-reducer.ts` | Compatibility emitter and documented real-host validation input; not the current diagnosis or activation engine |
| Pain scoring | `pain.ts` | Tool failures + gate blocks → pain score |
| Config management | `config.ts`, `config-service.ts` | PainConfig, dot-notation `get()`, singleton factory |
| Trajectory analytics | `trajectory.ts` | SQLite (better-sqlite3), sessions/turns/tool_calls |
| Event logging | `event-log.ts` | JSONL buffered writes (20 entries or 30s flush) |
| Pain patterns | `dictionary.ts`, `dictionary-service.ts` | Regex + exact_match rules |
| Detection funnel | `detection-funnel.ts`, `detection-service.ts` | Text input queue |
| Session state | `session-tracker.ts` | Token usage, blocked attempts, injected principles, stuck loop detection |
| Central facade | `workspace-context.ts` | `WorkspaceContext.fromHookContext(ctx)` — all services flow through here |
| Path resolution | `paths.ts`, `path-resolver.ts` | `api.resolvePath()` is the only compliant entry |

## CONVENTIONS

- **Singleton factory**: `XxxService.get(stateDir)` — cached per stateDir
- **WorkspaceContext facade**: lazy-initializes workspace dependencies such as config, event log, dictionary, legacy reducer, and trajectory
- **Event sourcing**: EvolutionReducerImpl appends events → in-memory state update
- **File locking**: `withLock()` / `withLockAsync()` for critical state (evolution, trajectory, trust)
- **Buffered flush**: EventLog batches 20 entries or flushes every 30s

## ANTI-PATTERNS

- ❌ Never bypass WorkspaceContext — always go through the facade
- ❌ Never write to `.state/` files directly — use the service layer
- ❌ Never hardcode paths — use `paths.ts` / `path-resolver.ts`
