/**
 * InternalizationTransitionDecision — 单一迁移决策 (P0-D, MVP_CORE_LOOP_CONTRACT INV-02/INV-07)。
 *
 * 审计背景 (ISSUE-005): 修复前 auto-consumer 对 runResult.status === 'succeeded'
 * 一律 commitNextTaskProposal → evaluator needs_revision 也会 seed rollout_reviewer
 * (错误并行分支); 即使打开 PRI-509 repair flag, repair_seeded 仍 fall through 到
 * succeeded → 双播种。
 *
 * 语义: runner 输出内容(evaluation/review 的 verdict)与状态迁移必须经同一个
 * 纯决策函数仲裁。非终态必须满足 INV-07: 有自动 successor 或有 Owner action。
 *
 * P0-3: 决策型 runner 只采用任务元数据中的 durable verdict（含已应用 Owner 裁决）。
 * 缺少合法 verdict 时 fail-closed，禁止从 run output 推断可推进性。
 */

import type { PITaskRecord } from './peer-runner-contracts.js';
import { resolveEffectiveRunnerDecision } from './owner-review.js';

export type InternalizationTransitionDecisionKind =
  /** 正常推进: seed job-graph 后继 (或对 rollout_reviewer: 触发 activation dispatch) */
  | 'ADVANCE'
  /** needs_revision: 不 seed 正常后继; revision 机制已/将由 runner 侧执行 (repair seed / reopen 路由) */
  | 'REVISION_REQUIRED'
  /** artificer repair 任务完成: reopen 来源 evaluator 重跑修订轮 */
  | 'REOPEN_SOURCE_EVALUATOR'
  /** rejected: 终态拒绝, 不 seed 后继, 不入 approval */
  | 'TERMINAL_REJECT'
  /** needs_human_review: Owner 注意队列 (INV-03), 不 seed 后继 */
  | 'HUMAN_REVIEW_REQUIRED'
  /** 状态不可推进 (非 succeeded 等), 由既有 retry/fail 机制处理 */
  | 'NOT_ADVANCEABLE'
  /** P0-3: 决策型任务缺少合法 durable verdict — fail-closed 阻断 */
  | 'BLOCKED_MISSING_VERDICT';

export interface TransitionDecisionInput {
  taskKind: string;
  taskStatus: string;
  runnerDecision?: string;
  /** artificer 任务携带 repairPayload (PRI-509 repair 任务) */
  isRepairTask: boolean;
  revisionCount: number;
  /**
   * PRI-758: evaluator 的最新 succeeded run 中确定性对抗重放 ran 且 failed
   * (passed===false)。approved 语义判定 + 重放失败 = 不得 ADVANCE (规则工件
   * 未组装,修复环必须先行),转 REVISION_REQUIRED 阻断 rollout 后继播种。
   */
  adversarialReplayFailed?: boolean;
  /** System-owned completion intent requires Artificer regeneration before
   * an approved evaluator may advance (the LLM verdict stays unchanged). */
  ownerGoldenTraceProvenanceRecoveryRequired?: boolean;
}

export interface TransitionDecision {
  kind: InternalizationTransitionDecisionKind;
  reason: string;
}

const EVALUATOR_VERDICTS = new Set(['approved', 'needs_revision', 'rejected']);
const ROLLOUT_VERDICTS = new Set(['approve_rollout', 'needs_revision', 'reject']);

/**
 * 纯决策: 依据任务状态 + runner 判定,决定该任务完成后链上应发生什么。
 * 调用方 (orchestrator.commitNextTaskProposal) 是唯一后继播种漏斗。
 */
export function decideInternalizationTransition(input: TransitionDecisionInput): TransitionDecision {
  const {
    taskKind, taskStatus, runnerDecision: verdict, isRepairTask,
    revisionCount, adversarialReplayFailed, ownerGoldenTraceProvenanceRecoveryRequired,
  } = input;

  // 1. 状态门: 只有 succeeded 的任务参与推进仲裁
  if (taskStatus === 'needs_human_review') {
    return { kind: 'HUMAN_REVIEW_REQUIRED', reason: 'task_awaiting_owner_attention' };
  }
  if (taskStatus !== 'succeeded') {
    return { kind: 'NOT_ADVANCEABLE', reason: `task_status_${taskStatus}` };
  }

  // 2. Repair 任务 (artificer + repairPayload) 完成 → reopen 来源 evaluator,
  //    不走正常后继 seeding (evaluator 任务已存在于同 lineage, 稳定 id 会冲突)。
  if (isRepairTask && taskKind === 'artificer') {
    return { kind: 'REOPEN_SOURCE_EVALUATOR', reason: `repair_round_complete_revision_${revisionCount}` };
  }

  // 3. 决策型 runner: 缺少合法 durable verdict → 阻断 (P0-3)
  if (taskKind === 'evaluator') {
    if (verdict === undefined || !EVALUATOR_VERDICTS.has(verdict)) {
      return { kind: 'BLOCKED_MISSING_VERDICT', reason: 'evaluator_verdict_missing_durable' };
    }
    if (ownerGoldenTraceProvenanceRecoveryRequired === true) {
      return { kind: 'REVISION_REQUIRED', reason: 'evaluator_owner_golden_trace_provenance_recovery_required' };
    }
    // PRI-758: approved 但确定性重放失败 → 修复环必须先行,阻断 rollout 后继
    if (verdict === 'approved' && adversarialReplayFailed === true) {
      return { kind: 'REVISION_REQUIRED', reason: 'evaluator_approved_adversarial_replay_failed_repair_required' };
    }
    if (verdict === 'approved') {
      return { kind: 'ADVANCE', reason: 'evaluator_approved' };
    }
    if (verdict === 'needs_revision') {
      return { kind: 'REVISION_REQUIRED', reason: 'evaluator_needs_revision_repair_loop' };
    }
    return { kind: 'TERMINAL_REJECT', reason: 'evaluator_rejected' };
  }

  if (taskKind === 'rollout_reviewer') {
    if (verdict === undefined || !ROLLOUT_VERDICTS.has(verdict)) {
      return { kind: 'BLOCKED_MISSING_VERDICT', reason: 'rollout_verdict_missing_durable' };
    }
    if (verdict === 'approve_rollout') {
      // job-graph 终节点: ADVANCE 语义 = activation dispatch (runner 侧已内联执行)
      return { kind: 'ADVANCE', reason: 'rollout_approved_dispatch_activation' };
    }
    if (verdict === 'needs_revision') {
      return { kind: 'REVISION_REQUIRED', reason: 'rollout_needs_revision_routed_upstream' };
    }
    return { kind: 'TERMINAL_REJECT', reason: 'rollout_rejected_no_activation' };
  }

  // 4. 非决策型 runner (dreamer/philosopher/scribe/artificer 常规): 正常推进
  return { kind: 'ADVANCE', reason: `task_succeeded_${taskKind}` };
}

/**
 * 从 PITaskRecord 提取决策输入的便利投影。
 *
 * PRI-629: runnerDecision 一律取 effective decision (resolveEffectiveRunnerDecision
 * 的唯一解析点) — Owner applied override (accept_current/reject_current) 后,
 * 仲裁看到的是 effectiveDecision;机器原始 runnerDecision 永不改写 (INV-03)。
 */
export function transitionInputFromTask(
  piTask: PITaskRecord,
  extras?: { adversarialReplayFailed?: boolean },
): TransitionDecisionInput {
  return {
    taskKind: piTask.taskKind,
    taskStatus: piTask.status,
    runnerDecision: resolveEffectiveRunnerDecision(piTask),
    isRepairTask: piTask.repairPayload !== undefined || piTask.repairTaskRole !== undefined,
    revisionCount: piTask.revisionCount ?? 0,
    ...(extras?.adversarialReplayFailed ? { adversarialReplayFailed: true } : {}),
    ...(piTask.completionIntent?.transitionOverrideReason === 'owner_golden_trace_provenance_missing'
      ? { ownerGoldenTraceProvenanceRecoveryRequired: true }
      : {}),
  };
}
