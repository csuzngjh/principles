# src/hooks/ — OpenClaw Lifecycle Hooks

Hook handlers and helper modules for intercepting agent behavior at key moments: prompt building, tool calls, session lifecycle.

## WHERE TO LOOK

| Hook Event | File | What It Does |
|------------|------|--------------|
| `message_received` (WebChat only) | `webchat-adaptive-ingress.ts` | Companion to prompt selection: matches a bounded transient native inbound instruction; never uses transcript history |
| `before_prompt_build` | `prompt.ts` | Prompt context assembly: the shared cross-host Runtime `ACTIVE BEHAVIOR DIRECTIVES` block and explicit Intent Engineering context |
| `before_tool_call` | `gate.ts` | Security gate: trust stage checks, risk path blocking, bash security (Cyrillic de-obfuscation, command tokenization) |
| `after_tool_call` | `pain.ts` | Pain detection: failure → pain score → Runtime V2 `PainSignalBridge` |
| `before_compaction` | `lifecycle.ts` | Checkpoints state before context loss |
| `after_compaction` | `lifecycle.ts` | State recovery |
| `before_reset` / `session_*` | `lifecycle.ts` | Session lifecycle management |
| `llm_output` | `llm.ts` | Tracks usage and self-report receipts, and records consent-gated assistant turns and outcomes; no legacy tag detection |
| `before_message_write` | `message-sanitize.ts` | Strips sensitive data from messages |
| — | `trajectory-collector.ts` | Collects tool call trajectories for SQLite analytics |

## CONVENTIONS

- All hooks receive `HookContext` → use `WorkspaceContext.fromHookContext(ctx)` for services
- Gate hook is the most security-critical — handles trust stages 1-4, risk paths, bash security
- Pain hook routes through PainToPrincipleService. The Owner-manual path keeps its own event log and trajectory write; the shared observer handles other admitted signals.
- Prompt hook is the main injection point for agent context

## ANTI-PATTERNS

- ❌ Gate hook must fail-closed (invalid regex → block, not allow)
- ❌ Never modify hook return values after they're computed
- ❌ Pain hook must not throw — errors are logged, not propagated
