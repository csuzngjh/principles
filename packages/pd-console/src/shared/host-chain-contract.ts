/**
 * Shared contract for GET /api/ingestion/chain (SPEC-PD-MULTI-HOST-
 * GOVERNANCE-CONSOLE-001 §7.1 — 每宿主一条可展开的链路).
 *
 * Single source of truth for the server read model and the UI fetcher (same
 * discipline as principle-usage-contract). The contract carries states,
 * timestamps, counts and reason codes only — never session text, never
 * transcript content, never absolute paths (the ingestion G6 red line).
 *
 * Honesty rules encoded here:
 * - The SPEC's per-stage tuple is REQUIRED: 最后成功时间 (lastSuccessAt, null
 *   = no verified success timestamp — distinct from a zero count), 证据引用 (evidenceRef, a
 *   count/id summary string), 当前原因 (reasonCode), 恢复动作 (nextActionCode)
 *   and 未验证提示 (unverifiedHint).
 * - `not_collected` (this host never produces the fact) is NOT a breakpoint;
 *   `absent` / `unreadable` / a blocking reason on an observed stage IS.
 * - Workspace-owned facts (inbox, tasks, candidates, approvals, activations)
 *   have no per-host split in the stores — every host's chain shows the SAME
 *   workspace fact with `scope: 'workspace'` instead of inventing a split.
 * - firstBreakpoint is an index into `stages` (null = no breakpoint): the
 *   chain defaults to showing the FIRST place the pipeline actually stops.
 */

export type HostChainHostKind = 'openclaw' | 'codex' | 'workbuddy';

export const HOST_CHAIN_HOSTS: readonly HostChainHostKind[] = ['openclaw', 'codex', 'workbuddy'];

/** The 16 SPEC stages, in pipeline order. Stable ids — the UI/i18n key on them. */
export type HostChainStageId =
  | 'binding' // 绑定
  | 'plugin' // 插件（宿主集成与版本）
  | 'user_messages' // 用户消息
  | 'assistant_replies' // 助手回复
  | 'tools_and_order' // 工具与顺序
  | 'detection' // 识别
  | 'awaiting_evidence' // 待补证
  | 'stage2' // Stage-2
  | 'inbox' // 收件箱
  | 'formal_pain' // 正式 Pain
  | 'tasks' // 任务
  | 'candidates' // 候选
  | 'approvals' // 批准
  | 'activations' // 激活
  | 'delivery' // 实际执行（投递）
  | 'independent_behavior'; // 独立行为

export const HOST_CHAIN_STAGE_IDS: readonly HostChainStageId[] = [
  'binding', 'plugin', 'user_messages', 'assistant_replies', 'tools_and_order', 'detection',
  'awaiting_evidence', 'stage2', 'inbox', 'formal_pain', 'tasks', 'candidates', 'approvals',
  'activations', 'delivery', 'independent_behavior',
];

/** Reuses the principle-usage vocabulary so the two surfaces never diverge. */
export type HostChainStageState = 'observed' | 'not_found' | 'not_collected' | 'unreadable' | 'absent';

export interface HostChainStage {
  readonly id: HostChainStageId;
  readonly state: HostChainStageState;
  /** 最后成功时间 — null when no verified stage success timestamp is available (≠ a zero count). */
  readonly lastSuccessAt: string | null;
  /** 证据引用 — a count/id summary (e.g. "pain_events:3"), never content. */
  readonly evidenceRef: string | null;
  /** 当前原因 — present exactly when the stage is not healthy. */
  readonly reasonCode?: string;
  /** 恢复动作 — the operator's next action for an unhealthy stage. */
  readonly nextActionCode?: string;
  /** 未验证提示 — e.g. a workspace-level fact, or last success predates the current binding. */
  readonly unverifiedHint?: string;
  /** Whether this stage's fact is host-attributed or workspace-owned (no per-host split exists). */
  readonly scope: 'host' | 'workspace';
  /** Blocking stages are breakpoints; a blocking observed stage carries a reasonCode. */
  readonly blocking: boolean;
}

export interface HostChain {
  readonly hostKind: HostChainHostKind;
  /** All 16 stages, in HOST_CHAIN_STAGE_IDS order. */
  readonly stages: readonly HostChainStage[];
  /** Index of the first breakpoint in `stages`, or null when the chain is unbroken. */
  readonly firstBreakpoint: number | null;
}

export interface HostChainHealthView {
  readonly schemaVersion: 'pd.hostChain.v1';
  readonly generatedAt: string;
  readonly chains: Readonly<Record<HostChainHostKind, HostChain>>;
}
