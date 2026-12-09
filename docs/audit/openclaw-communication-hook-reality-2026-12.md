# OpenClaw communication hook reality audit — 2026-12

> Status: evidence-only PR-A report. No production code is changed by this audit.
>
> OpenClaw source provenance: `D:\Code\openclaw`, commit `63fbea0c0fc` (`fix(usage): keep service-tier and Anthropic fast-mode costs accurate (#141059)`).
>
> Principles source provenance: this branch's `packages/openclaw-plugin` implementation and probe tests.
>
> Evidence level: **OpenClaw dispatch/block conclusion is source evidence only (仅源码证据).** The PD hook-attribution conclusion is supported by a temporary-workspace probe test. No real `~/.openclaw` or real workspace `.pd` was read or modified. No isolated live OpenClaw run was performed.

## 1. Questions and verdicts

| Question | Verdict | Evidence level |
|---|---|---|
| Are `message` and `progress_card` real OpenClaw agent tools? | **Yes**, when included by the relevant run/tool policy. | source evidence |
| Do those tools pass through the governed `before_tool_call` path on the normal agent tool-execution path? | **Yes, structurally.** They are assembled into the same tool list and wrapped by the shared before-tool wrapper before execution. | source evidence only |
| Does `block: true` prevent the tool implementation from executing? | **Yes, on the wrapped execution path.** The wrapper returns a blocked terminal result before invoking `tool.execute`; therefore `message` does not call its send action and `progress_card` does not call `progressCard.put`. | source evidence only |
| Which PD hook wrote trajectory rows such as `215`, `1686`, `1896`? | **`after_tool_call`.** PD's ordinary `tool_calls` rows are written only by the after-tool evidence path. `before_tool_call` evaluates but does not write `tool_calls`; `tool_result_persist` only appends staged policy text to a persisted tool result. | temporary-workspace probe + source evidence |
| Can PD's hook see complete invocation identity for these tools? | **Yes for the fields relevant to correlation.** OpenClaw's before-hook event carries `toolName`, `params`, optional `runId`, `toolCallId`, and tool-kind/input-kind metadata; PD's SDK surface accepts them. | source evidence |
| Is every user-visible message governed merely because the `message` tool is governed? | **No.** This audit covers the `message` and `progress_card` tool calls only. Automatic final assistant replies and other channel-specific delivery paths are separate product surfaces and are not proven by this report. | explicit limitation |

## 2. OpenClaw creation and assembly evidence

### 2.1 `message`

`createMessageTool` is defined in OpenClaw `src/agents/tools/message-tool-execution.ts:191`. `createOpenClawTools` constructs it at `src/agents/openclaw-tools.ts:238-249`, conditionally includes it through `includeMessageTool` at `openclaw-tools.ts:321`, and places it in the core tool list at `openclaw-tools.ts:422`.

The actual send happens inside the tool's `execute` implementation (`message-tool-execution.ts:303` onward); the send action is invoked through `runMessageActionForTool` at approximately `message-tool-execution.ts:600`. Therefore, if execution never starts, the send action is never invoked by this tool.

### 2.2 `progress_card`

`createProgressCardTool` is defined in `src/agents/tools/progress-card-tool.ts:30`. `createOpenClawTools` constructs it at `src/agents/openclaw-tools.ts:340` and includes it in the assembled core tool list. Its `execute` implementation calls the in-process gateway method `progressCard.put` at `progress-card-tool.ts:56`.

Therefore, if execution never starts, the progress-card gateway write is never invoked by this tool.

### 2.3 Shared wrapping of core and plugin tools

OpenClaw combines core tools and plugin tools into `allTools` at `src/agents/openclaw-tools.ts:645-655`. Unless `wrapBeforeToolCallHook === false`, each tool in that combined list is wrapped with `wrapToolWithBeforeToolCallHook` at `openclaw-tools.ts:668-690`.

`finalizeAgentTools` performs a second normalization/finalization pass in `src/agents/agent-tools.finalize.ts:28`; it re-wraps or wraps tools with the hook context at lines `42-47` unless wrapping is explicitly disabled. The normal coding-tool construction path calls `finalizeAgentTools` in `src/agents/agent-tools.ts:1118` and forwards the run's hook context.

The inner `createOpenClawTools` call sometimes passes `wrapBeforeToolCallHook: false` (for example around `src/agents/agent-tools.ts:955` and in mediated construction paths). Source inspection shows these are composition boundaries where an outer dispatcher/finalizer owns hook wrapping; they are not, by themselves, evidence that the final execution path is unwrapped. The final wrapper authority remains `finalizeAgentTools` / harness binding.

## 3. Before-hook execution and block semantics evidence

The before-hook contract is typed in OpenClaw `src/plugins/hook-types.ts:723`: `PluginHookBeforeToolCallEvent` carries `toolName`, `params`, optional `toolKind`, `toolInputKind`, `runId`, `toolCallId`, and `derivedPaths`.

`wrapToolWithBeforeToolCallHook` is defined in `src/agents/agent-tools.before-tool-call.wrapper.ts:293`. Its execution sequence is:

1. prepare the tool call;
2. invoke `runBeforeToolCallHook` at `agent-tools.before-tool-call.wrapper.ts:447`;
3. if `outcome.blocked` is true, return or throw a pre-execution failure at `agent-tools.before-tool-call.wrapper.ts:460` before execution;
4. only after the blocked branch and later guards does it invoke the original tool implementation at `agent-tools.before-tool-call.wrapper.ts:547` onward.

`runBeforeToolCallHook` maps a plugin hook result with `block: true` to `blocked: true`, `kind: "veto"`, `deniedReason: "plugin-before-tool-call"`, and the hook's `blockReason` in `src/agents/agent-tools.before-tool-call.policy.ts` around lines `371-382`.

Consequence for the two communication tools:

- blocked `message`: `execute` is not invoked, so `runMessageActionForTool` is not reached and no tool-mediated send occurs;
- blocked `progress_card`: `execute` is not invoked, so `progressCard.put` is not reached and no tool-mediated card write occurs.

This is strong source-level evidence for the wrapped execution path. It is not a live end-to-end channel proof: this audit did not start a real isolated OpenClaw Gateway or verify a real external channel.

## 4. PD hook registration and trajectory attribution evidence

### 4.1 PD hook registration shape

In `packages/openclaw-plugin/src/index.ts`:

- `before_tool_call` is registered around lines `662-665` and delegates to `sharedHostRuntime.dispatchBeforeToolCall`;
- `tool_result_persist` is registered around lines `711-713` and delegates to `policyAdvisory.appendToToolResult`;
- `after_tool_call` is registered around lines `721-723` and delegates ordinary tool evidence to `sharedHostRuntime.dispatchAfterToolCall`.

The policy-advisory channel is intentionally split: `before_tool_call` stages a reminder for an allowed call, while synchronous `tool_result_persist` appends it to that call's own tool result. Neither operation writes a `tool_calls` trajectory row.

### 4.2 Writer of `tool_calls`

The default production route is the shared host-runtime pain-evidence kernel, not a separate plugin-local writer: `packages/host-runtime/src/production-pain-evidence.ts` inserts ordinary tool evidence into `tool_calls` with `session_id`, `tool_name`, outcome/duration/exit/error data, sanitized `params_json`, `result_preview`, `tool_use_id`, `host_kind`, and `turn_id` (notably the insert paths around lines `779-787`). The OpenClaw registered hook reaches this kernel through `sharedHostRuntime.dispatchAfterToolCall`.

The older OpenClaw helper functions `recordToolCallFailure` / `recordToolCallSuccess` in `packages/openclaw-plugin/src/hooks/after-tool-call-helpers.ts` document the same after-event evidence shape, but the current default path is the shared kernel. In both cases the semantic point is unchanged: `tool_calls` rows are post-execution evidence. A `tool_calls` row proves the completed call was observed after execution; by itself it does not prove that PD could have prevented the call before execution.

### 4.3 Probe result

Probe test: `packages/openclaw-plugin/tests/hooks/phase-a-default-production-path.test.ts`, test name:

> `PR-A probe: communication evidence is written by after_tool_call, while before_tool_call only evaluates`

The test registers the real plugin against a temporary isolated workspace and synthetic communication events. It proves:

1. invoking registered `before_tool_call` for `message` and `progress_card` leaves `tool_calls` empty;
2. invoking registered `after_tool_call` for the same calls writes exactly two `tool_calls` rows;
3. the rows preserve `tool_name` (`message`, `progress_card`), sanitized params, `tool_use_id`, `turn_id`, success outcome, and `host_kind = openclaw`.

Targeted run result: `20/20` tests passed in `phase-a-default-production-path.test.ts` plus `host-runtime-registration.test.ts`.

Because rows `215`, `1686`, and `1896` are `tool_calls` rows, this writer topology means their PD evidence rows are attributable to `after_tool_call`, not `before_tool_call` and not `tool_result_persist`. The audit did not read the real `.pd`; this conclusion is a topological inference from the row type and production writer path, plus the isolated probe.

## 5. Reality boundary for RulePolicyV2

The correct combined interpretation is:

1. **Hook reachability is not disproven.** Source evidence says the `message` and `progress_card` tools are part of the normal wrapped tool-execution path, so a governed before-tool hook can observe them before execution.
2. **Trajectory evidence is post-execution.** Existing PD `tool_calls` rows were written after execution and must not be cited as proof of pre-execution interception capability.
3. **Block is meaningful on the wrapped path.** A before-hook `block` prevents `tool.execute`, which is the point at which the tool-mediated send/write occurs.
4. **The remaining unproven link is live integration.** This report does not prove that the exact OpenClaw deployment/config used with PD always enables these tools, loads the PD plugin, preserves hook identity, or has no channel-specific path that bypasses the tool. Those are runtime configuration facts, not source facts.

## 6. Residual gaps and required follow-up

Before any production admission or stronger enforcement for communication policies, the following must be proven or designed:

1. A live isolated integration run with temporary `OPENCLAW_HOME`/workspace state proving that the installed PD plugin hook fires for `message` and `progress_card` in the exact deployment shape. This was not performed in PR-A.
2. Channel-level proof that no external user-visible send occurs when the hook blocks `message`. Source evidence covers the tool implementation boundary, not every downstream gateway/channel failure mode.
3. Explicit treatment of non-tool user-visible output (automatic final assistant messages), which this audit does not govern.
4. Runtime configuration proof that the relevant surfaces include `message`/`progress_card`; inclusion is conditional on run mode and tool policy.
5. Noise/oracle evidence before any production admission is opened.

## 7. PR-A conclusion

PR-A's minimum reality question is answered with a qualified yes:

> `message` and `progress_card` are real OpenClaw agent tools that structurally traverse the governed before-tool wrapper on the normal tool-execution path, and a `block` result prevents their implementations from executing on that path.

But the evidence must not be overstated:

> This is **source evidence only** for OpenClaw runtime behavior, plus an isolated PD probe proving post-execution trajectory attribution. It is not a live isolated end-to-end deployment proof.

Accordingly, PR-C may use this as a design input, but observe-only enforcement remains mandatory. Any future `remind`/`block` design requires the missing live proof and a SPEC revision.
