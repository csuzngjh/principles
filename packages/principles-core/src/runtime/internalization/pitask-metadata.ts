/**
 * PITaskMetadata — Persistence & Hydration (PRI-65)
 *
 * Provides the core-owned serialization/hydration contract for PITaskRecord metadata.
 *
 * Problem: PITaskRecord extends TaskRecord with internalization fields
 * (dependencyTaskIds, channel, timeoutMs, inputArtifactRefs, outputArtifactRefs),
 * but SqliteTaskStore only persists base TaskRecord fields + diagnostic_json.
 * There is no second task store — PI metadata must travel inside diagnosticJson.
 *
 * Solution: Store PI metadata in diagnosticJson using a namespaced JSON envelope.
 * This module provides:
 *   - serializePITaskMetadata  (PITaskMetadata → JSON string for diagnosticJson)
 *   - parsePITaskMetadata      (JSON string → PITaskMetadata | null, fail closed)
 *   - hydratePITaskRecord      (TaskRecord from store → PITaskRecord | null, fail closed)
 *   - createPITaskDiagnosticJson (alias for serialize, explicit name for adapter use)
 *
 * Design principles:
 *   - All functions are pure / total — no exceptions thrown
 *   - Fail closed: invalid/missing data → null, not error
 *   - Optional fields (parentTaskId, correlationId) must be non-empty string if present
 *   - Namespaced key avoids collision with other diagnosticJson uses
 *
 * @see ADR-0003 Section 3.4
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 */

import type { TaskRecord } from '../task-status.js';
import type {
  PITaskRecord,
  InternalizationChannel,
  PipelineTopologyMode,
  ArtifactRef,
} from './peer-runner-contracts.js';
import { isInternalizationChannel, isPipelineTopologyMode, isRunnerKind } from './peer-runner-contracts.js';
import type { BoundEvidenceManifestV1 } from './owner-decision-review.js';
import type { OwnerEvidenceSelection } from './evidence-readiness.js';
import { validateOwnerEvidenceSelectionShape } from './evidence-readiness.js';
import type { IntentSnapshot } from '../intent/intent-snapshot.js';
import { isValidIntentSnapshot } from '../intent/intent-snapshot.js';

/** Namespace key used inside diagnosticJson to isolate PI metadata. */
export const PI_METADATA_KEY = 'pi_metadata' as const;

/**
 * PRI-1293 R5: 幂等判定的唯一入口——cause 是否已被该任务消费。
 * 检查当前槽 (revisionCauseId, 兼容历史无 history 字段的旧行) 与
 * 持久消费历史 (consumedRevisionCauseIds)。任何 cause 幂等判定不得
 * 绕过本 helper 直读单槽——单槽会被独立因果流 (cascade/repair/owner)
 * 覆盖, 覆盖后旧 cause 的保护失效 (修复完成后旧级联重新传播,
 * 回滚修复成果)。
 */
export function hasConsumedRevisionCause(
  piTask: { readonly revisionCauseId?: string | undefined; readonly consumedRevisionCauseIds?: readonly string[] | undefined },
  causeId: string,
): boolean {
  if (piTask.revisionCauseId === causeId) return true;
  return piTask.consumedRevisionCauseIds?.includes(causeId) ?? false;
}

/**
 * PRI-1293 R5: reopen 写入时的历史折入——旧槽值 (代表已消费的 cause)
 * 与新 cause 一并并入, 去重保序 (最新在尾), 任务生命周期内不逐出。
 */
export function appendConsumedRevisionCause(
  piTask: { readonly revisionCauseId?: string | undefined; readonly consumedRevisionCauseIds?: readonly string[] | undefined },
  newCauseId?: string,
): readonly string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const c of piTask.consumedRevisionCauseIds ?? []) {
    if (!seen.has(c)) { seen.add(c); ordered.push(c); }
  }
  if (piTask.revisionCauseId !== undefined && piTask.revisionCauseId !== '' && !seen.has(piTask.revisionCauseId)) {
    seen.add(piTask.revisionCauseId);
    ordered.push(piTask.revisionCauseId);
  }
  if (newCauseId !== undefined && newCauseId !== '' && !seen.has(newCauseId)) ordered.push(newCauseId);
  return ordered;
}

/**
 * Evaluator repair payload (PRI-509).
 *
 * Carries the evaluator's structured feedback when decision === 'needs_revision'
 * so the seeded artificer repair task can address each required change instead
 * of regenerating blind. The metadata layer treats this as opaque; the
 * ArtificerRunner.buildContext reads it and constructs a pre-formatted
 * repairFeedback string for the prompt builder.
 *
 * Lineage (rc-6):
 *   - sourceArtificerArtifactId: the prior artificer artifact that was rejected
 *   - sourceEvaluatorTaskId: the evaluator task that returned needs_revision
 *
 * Loop state freshness (rc-7, EP-05, ERR-015/018/019):
 *   - repairIteration is written at task creation time, never inferred at read.
 *   - Round 1 = first repair (after initial evaluator needs_revision).
 *   - Round 2 = second repair (after first repair's evaluator needs_revision).
 *   - Max 2 rounds; a 3rd needs_revision fails loud via needs_human_review (EP-03).
 */
/** PRI-1299 OD-8: durable role marker for evaluator-seeded repair artificer tasks. */
export type RepairTaskRole = 'repair_artificer';

export interface RepairPayload {
  readonly requiredChanges: readonly string[];
  readonly concerns: readonly string[];
  readonly previousScore: number;
  readonly repairIteration: number;
  readonly sourceArtificerArtifactId: string;
  readonly sourceEvaluatorTaskId: string;
  /**
   * PRI-634 R4: 诊断性对抗重放 evidence（code-bearing + needs_revision 时
   * evaluator 已执行 deterministic replay）。replay 通过 ≠ 语义正确,因此
   * 不改变 verdict;但作为客观证据流入修复轮,下一轮 Artificer 可见
   * （formatRepairFeedback 渲染）。缺失 = 该轮未执行 replay（e.g. 非
   * code-bearing / gateDeps 未装配 / replay 未产出 adversarialResult）。
   */
  readonly diagnosticReplay?: {
    readonly ran: boolean;
    readonly passed: boolean;
    readonly failedCaseCount: number;
  };
  /**
   * PRI-758: the evaluator run that seeded this repair. Crash-resume
   * idempotency: a resume of the SAME evaluator run re-enters the seed
   * path; when an existing repair task already carries this runId the
   * seeder reuses it instead of incrementing the iteration (which would
   * double-seed two repair tasks for one verdict).
   */
  readonly sourceEvaluatorRunId?: string;
  /**
   * PRI-705 / PRI-703 Phase 2 (Owner 决策 2026-09-07): 修复轮失败归因 —
   * "哪里失败 / 为什么 / 下一步改哪里" 随载荷流动,修复 LLM 不再盲猜。
   * 仅在确定归因可得时携带 (evaluator 在 seed 时由确定性分类器填入):
   *   - attribution: 失败归属于哪一层 (FailureAttribution 词表)
   *   - outOfScopeCaseIds: 被判定为 test-out-of-scope 的 v2-context case
   *     (v1 通道结构性不可表达 — 修复轮不得尝试满足它们;纯 out-of-scope
   *     场景根本不会 seed 修复任务,本字段只在混合场景出现)
   *   - reason: 人类可读归因摘要 (有界)
   * 全部可选 — 旧载荷/未分类失败不受影响 (rc-9: 缺失不降级语义)。
   */
  readonly failureAttribution?: {
    readonly attribution: string;
    readonly outOfScopeCaseIds?: readonly string[];
    readonly reason: string;
  };
}

/**
 * PRI-718: the deterministic artificer-repair task id convention —
 * `artificer-repair-<sourceEvaluatorTaskId>-r<iteration>`.
 *
 * Single owner of the convention (P4): the two production seeders
 * (host-runtime consumer governance, pd-cli rulehost pipeline runner) and
 * the evaluator's durable-iteration probe all derive ids from here, so the
 * writer and the reader can never drift apart.
 */
export function artificerRepairTaskId(sourceEvaluatorTaskId: string, repairIteration: number): string {
  return `artificer-repair-${sourceEvaluatorTaskId}-r${repairIteration}`;
}

/**
 * 人工裁决上下文 (PRI-629): 任务进入 needs_human_review 时与 status 同一次
 * task-row mutation 原子落库的"为什么找人"事实。classification (owner_decision
 * vs recovery) 由此派生。缺失时不推断裁决权限，保留 recovery (fail closed)。
 */
export interface HumanReviewContext {
  /** 结构化原因码 (见 owner-review.ts 的 HUMAN_REVIEW_REASON;解析接受任意非空串以保持前向兼容) */
  readonly reasonCode: string;
  /** 产出待裁决 verdict 的 run */
  readonly sourceRunId: string;
  /** 该 run 的决策输出 artifact (evaluator/rollout 输出 artifact id) */
  readonly sourceArtifactId?: string;
  /** sourceArtifactId 内容的 sha256 hex — Owner decision 的 stale 防护输入 */
  readonly sourceArtifactHash?: string;
  /** 进入 needs_human_review 时的 revisionEpoch (= 当时 revisionCount) */
  readonly revisionEpoch: number;
  /**
   * PRI-634: 规范 reasonCode 之外的可诊断细节（面向 Owner 展示）。
   * 例：dispatch 被拒的具体 outcome.reason、候选解析被内容契约筛掉的产物清单。
   * 不参与 buildOwnerReviewKey —— 后者只绑定 7 个稳定事实，新增本字段不影响
   * 已有 pending resolution 的匹配。
   */
  readonly detail?: string;
  readonly createdAt: string;
}

/**
 * Owner 裁决动作 (PRI-629)。accept_current/reject_current 是 verdict override
 * (写 effectiveDecision,不改 runnerDecision);revise_once 授权一个额外
 * revision epoch (不开自动预算,repairIteration 不变)。
 */
export type OwnerResolutionAction = 'accept_current' | 'revise_once' | 'reject_current';

export type OwnerResolutionStatus = 'pending' | 'applied' | 'superseded';

/**
 * task-scoped Owner authority log (PRI-629)。不是第二状态源: 它只记录 Owner
 * 对某个人工裁决事实快照 (reviewKey) 的决定;effective decision 的唯一解析点
 * 是 resolveEffectiveRunnerDecision (owner-review.ts)。append-only: 保留历史
 * resolution,不覆盖;同一 reviewKey 至多一条 (CAS 写入保证)。
 */
export interface OwnerResolutionRecord {
  readonly resolutionId: string;
  /** 绑定裁决事实快照的稳定 hash — POST 时服务端重读 durable facts 重算比对 */
  readonly reviewKey: string;
  readonly action: OwnerResolutionAction;
  readonly status: OwnerResolutionStatus;
  /** 服务端 auth context 推导的身份 (local_owner_session / operator_legacy；历史行含 console_token) */
  readonly ownerId: string;
  readonly credentialId?: string;
  readonly decidedAt: string;
  readonly appliedAt?: string;
  /** Present when a pending resolution was retired because its input artifact was superseded before application. */
  readonly supersededAt?: string;
  readonly supersededReason?: string;
  readonly sourceRunId: string;
  readonly sourceArtifactId: string;
  readonly sourceArtifactHash: string;
  readonly revisionEpoch: number;
  /** 机器原始判定 — 永久保留 (INV-03 machine verdict immutability) */
  readonly machineDecision: RunnerDecision;
  /** 仅 verdict override 动作有;revise_once 无 (新 epoch 由新 verdict 产生) */
  readonly effectiveDecision?: RunnerDecision;
  /** 仅 revise_once: 被 reopen 的修订目标任务 */
  readonly targetTaskId?: string;
  /** 仅 revise_once: reopen 使用的 epoch-aware causeId */
  readonly targetRevisionCauseId?: string;
  /** 仅 revise_once: 有界、已消毒的短指导 (仅作 revision feedback) */
  readonly ownerInstruction?: string;
  /** v1.2 evidence integrity receipt; absent only on pre-v1.2 legacy records. */
  readonly evidenceDigest?: string;
  readonly evidenceManifest?: BoundEvidenceManifestV1;
  readonly evidenceAcknowledgement?: {
    readonly kind: 'partial_evidence';
    readonly acknowledged: true;
    readonly note?: string;
  };
}

/**
 * PRI-700 因子 B (Owner 决策 2026-09-07): 上一次 attempt 的 validator 拒绝
 * 全文。由 base-peer-runner.handleValidationError 在每次 output-invalid 后
 * 写入 diagnosticJson 顶层（与 pi_metadata 信封并列的 lastValidatorErrors
 * 键，best-effort 持久化），下一次 attempt 的 runner prompt 从中回喂——
 * 修复 attempt N+1 不再与 attempt N 同 prompt 零新信息重试（18/18 死锁
 * 的结构性断路）。
 *
 * 生命周期：本 attempt 校验失败时被当次新错误覆盖（rc-7 loop state
 * freshness），成功时不清理（残留由读取侧 sourceAttemptCount 新鲜度判定
 * 屏蔽——只回喂 sourceAttemptCount === 当前 attempt-1 的记录）。
 */
export interface LastValidatorErrors {
  /** 持久化时间（ISO） */
  readonly recordedAt: string;
  /** 本 attempt 校验失败的错误类别（PDErrorCategory） */
  readonly errorCategory: string;
  /**
   * validator 拒绝错误（≥1 条）。持久化侧存全文；本（读取/回喂）侧有界：
   * ≤10 条、每条 ≤500 字符（rc-8，见 boundRefedErrors）。
   */
  readonly errors: readonly string[];
  /**
   * 写入时的 attempt 序号（= 写入侧 task.attemptCount）。读取侧做跨
   * attempt/跨进程新鲜度判定：仅当 === 当前 attempt-1 时回喂。评审
   * P1：运行时错误不清除本记录，无来源标识时 attempt N+2 或重启后的
   * 重试会复用 attempt N 的旧错误。
   */
  readonly sourceAttemptCount: number;
}

/**
 * rc-8 (评审 P2): 回喂进 prompt 的 validator 错误必须有界。错误字符串
 * 含被回显的 LLM 输出（可能极大——历史 incident 有 500KB 级 JSON 回显），
 * 无界回喂会把修复 attempt N+1 的 prompt 推过 MAX_PROMPT_CHARS 的抛掷
 * 边界，制造确定性 RangeError 重试循环。持久化侧保留全文（可观测性），
 * 只有回喂读取侧截断——截断以可见后缀标注（rc-9）。
 */
const REFED_ERROR_MAX_COUNT = 10;
const REFED_ERROR_MAX_CHARS = 500;

function boundRefedErrors(errors: readonly string[]): string[] {
  const capped: string[] = [];
  for (const error of errors) {
    if (capped.length >= REFED_ERROR_MAX_COUNT) {
      const omitted = errors.length - REFED_ERROR_MAX_COUNT;
      capped.push(`[+${omitted} more validation error(s) omitted for prompt budget]`);
      break;
    }
    capped.push(error.length > REFED_ERROR_MAX_CHARS
      ? `${error.slice(0, REFED_ERROR_MAX_CHARS)}…[truncated]`
      : error);
  }
  return capped;
}

/**
 * PRI-700 因子 B（评审 P1）: 回喂新鲜度判定——纯函数，供 runner 消费。
 * 仅当记录来自紧邻的上一个 attempt（sourceAttemptCount === 当前
 * attempt-1）且存在 lease 上下文时回喂；否则由调用方发 suppression
 * 事件（rc-9）。进程重启安全：判定只依赖持久化的 sourceAttemptCount
 * 与 lease 派生的 attempt 序号。
 */
export function isFreshForNextAttempt(
  record: LastValidatorErrors,
  currentLeasedAttempt: number | undefined,
): boolean {
  return currentLeasedAttempt !== undefined
    && record.sourceAttemptCount === currentLeasedAttempt - 1;
}

/**
 * Trust-boundary guard (rc-1, rc-4): diagnosticJson 顶层
 * lastValidatorErrors 是 untrusted runtime data。sourceAttemptCount 必填
 * 且为非负整数——缺来源标识的 legacy 记录返回 null（宁可少回喂一次，
 * 不回喂来源不明的旧错误）。
 */
export function parseLastValidatorErrors(diagnosticJson: string | null | undefined): LastValidatorErrors | null {
  if (!diagnosticJson || diagnosticJson.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  // rc-5: hasOwn, not in
  if (!Object.hasOwn(parsed, 'lastValidatorErrors')) return null;
  const value = (parsed as Record<string, unknown>).lastValidatorErrors;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.recordedAt !== 'string' || record.recordedAt.trim() === '') return null;
  if (typeof record.errorCategory !== 'string' || record.errorCategory.trim() === '') return null;
  if (!Array.isArray(record.errors) || record.errors.length === 0) return null;
  // rc-4: validate array element types
  for (const error of record.errors) {
    if (typeof error !== 'string' || error.trim() === '') return null;
  }
  if (typeof record.sourceAttemptCount !== 'number'
    || !Number.isInteger(record.sourceAttemptCount)
    || record.sourceAttemptCount < 0) {
    return null;
  }
  return {
    recordedAt: record.recordedAt,
    errorCategory: record.errorCategory,
    errors: boundRefedErrors(record.errors as string[]),
    sourceAttemptCount: record.sourceAttemptCount,
  };
}

/**
 * PRI-862 (CIL-006): canonical pain provenance seed.
 *
 * The dreamer seed writer (intake-to-internalization-bridge) stores the
 * authoritative pain id as a top-level `sourcePainId` key in
 * diagnosticJson — the same envelope position and trust posture as
 * lastValidatorErrors. This reader is the ONLY sanctioned way for the
 * dreamer runner to obtain that authority; the LLM-output
 * `sourcePainId` must never be trusted as provenance (ERR-004 lineage
 * discipline: resolved from the canonical chain, never invented).
 *
 * Fail-closed (rc-1/rc-5): malformed JSON, non-string, or blank values
 * return null — absence is a legitimate degraded state.
 */
export function parseSeedSourcePainId(diagnosticJson: string | null | undefined): string | null {
  if (!diagnosticJson || diagnosticJson.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  // rc-5: hasOwn, not in
  if (!Object.hasOwn(parsed, 'sourcePainId')) return null;
  const value = (parsed as Record<string, unknown>).sourcePainId;
  if (typeof value !== 'string' || value.trim() === '') return null;
  return value.trim();
}

/**
 * PI-specific metadata stored inside TaskRecord.diagnosticJson.
 * All fields must be present except parentTaskId and correlationId (optional).
 */
export interface PITaskMetadata {
  dependencyTaskIds: string[];
  channel: InternalizationChannel;
  /**
   * PRI-720: explicit topology mode. New seeds always write it
   * ('standard' or 'full_chain') at seed time. ABSENT no longer implies
   * legacy full-chain (clean-slate Phase 3A): routing uses the channel-aware
   * default. Inherited unchanged by successor proposals.
   */
  pipelineMode?: PipelineTopologyMode;
  timeoutMs: number;
  inputArtifactRefs: ArtifactRef[];
  outputArtifactRefs: ArtifactRef[];
  parentTaskId?: string;
  correlationId?: string;
  rejectionCount?: number;
  /**
   * Prior adversarial replay failures to inject into a Round-2+ Artificer
   * prompt (RuleHost MVP, PRI-428). Set by runAdversarialLoop when a prior
   * Evaluator round returned needs_revision. Treated as opaque text by
   * the metadata layer; the ArtificerRunner forwards it to the prompt builder.
   */
  adversarialFeedback?: string;
  /**
   * Evaluator repair payload (PRI-509). Present only on artificer tasks seeded
   * by evaluator needs_revision. Carries the structured feedback
   * (requiredChanges/concerns/previousScore/repairIteration) so the artificer
   * can address each required change. Undefined on Round-1 artificer tasks.
   */
  repairPayload?: RepairPayload;
  /**
   * PRI-1299 OD-8: explicit durable role for evaluator-seeded repair work.
   * `repairPayload` carries the bounded-round payload; this field marks the
   * task's repair role so RuleHost recovery does not infer the role from
   * taskKind alone. Absent on ordinary artificer tasks; legacy repair rows are
   * CAS-backfilled by the repair lineage authority before adoption/reopen.
   */
  repairTaskRole?: string;
  /**
   * Runner 判定(evaluator / rollout_reviewer 的 LLM 决策),由 runner 在
   * succeedTask 收尾时写入。commitNextTaskProposal 依据它做单一迁移决策
   * (MVP_CORE_LOOP_CONTRACT INV-02: needs_revision 不得同时 seed 正常后继)。
   */
  runnerDecision?: RunnerDecision;
  /**
   * 该任务被 revision reopen 的次数(每次 reopen +1)。revision 有界性的
   * 一部分: 配合 rolloutRevisionPayload.revisionIteration / repairIteration
   * 构成 lineage 级 revision budget。
   */
  revisionCount?: number;
  /**
   * Rollout reviewer needs_revision 时注入到被 reopen 修订目标的反馈
   * (scribe / artificer 的 prompt 侧注入,由各 runner buildContext 消费)。
   */
  revisionFeedback?: string;
  /**
   * P0-4 revision identity: 触发本次 reopen 的稳定 cause 标识
   * (如 `repair-<repairTaskId>` / `rollout-<rolloutTaskId>-r<iteration>`)。
   * reopenTaskForRevision 对相同 causeId 的重放是真正 no-op。
   */
  revisionCauseId?: string;
  /**
   * PRI-1293 R5 (旧修订覆盖修复): 已消费 revision cause 的有界追加历史
   * (最新在尾, 任务生命周期内保留, 不做 FIFO 逐出)。
   * revisionCauseId 单槽会被**独立因果流**覆盖 (级联 wave 与 repair 轮
   * 写同一字段), 覆盖后旧 cause 的幂等重放保护失效——已传播的级联在
   * 修复完成后重扫时再次 reopen 目标, 把依赖与结论回滚到修复前。
   * 幂等判定必须读本历史 (hasConsumedRevisionCause), 不得只读单槽。
   * 每次 reopen 写入时把旧槽值与新 cause 一并折入 (旧槽值代表已消费
   * 的 cause, 丢失即重放)。
   */
  consumedRevisionCauseIds?: readonly string[];
  /** Execution budget receipt: one binding repair per candidate; not a relation authority. */
  ruleBindingRevisionCauseId?: string;
  /**
   * SPEC-PRI-1047 修复 B: 一次 Owner source-correction 的消费标记
   * （`rule-source-correction:<candidateId>:<bindingRevision>`）。与
   * binding revision、runner attempt、Rule 审批是互不相同的预算。
   */
  sourceCorrectionCauseId?: string;
  /** SPEC-PRI-1047 修复 B: 授权 + 消费回执（见 SourceCorrectionReceiptV1）。 */
  sourceCorrectionReceipt?: SourceCorrectionReceiptV1;
  /** Immutable consumption history; a new request/binding never replenishes an approved artifact. */
  approvedRuleRevisions?: readonly ApprovedRuleRevisionReceiptV1[];
  /**
   * Rollout reviewer needs_revision 的修订路由载荷: 记录修订目标 stage、
   * 迭代号与来源,保证 revision budget 可判定 (MVP_CORE_LOOP_CONTRACT INV-07)。
   */
  rolloutRevisionPayload?: RolloutRevisionPayload;
  /**
   * P0 (verdict drift): 一次 LLM verdict 的 durable completion intent。
   *
   * 与 runnerDecision 在同一次 metadata 写入中落库 (原子): intent 存在且
   * status='pending' ⇒ 该 verdict 的治理 transition 尚未完成。同一
   * execution epoch 内 crash/retry/restart 重跑时,run() 入口必须 RESUME
   * 该 intent (跳过 LLM,幂等重放 effects),禁止让新的 LLM 输出覆盖它
   * —— LLM 非确定性下,重问可能产生 approve/reject 漂移,与已发生的
   * side effect (activation / repair seed / validation) 形成治理矛盾。
   *
   * epoch 语义: revisionEpoch = 落库时的 revisionCount。真正的 revision
   * reopen 会递增 revisionCount 并清空本字段 (新 epoch 允许新 verdict);
   * epoch 不匹配的残留 intent 视为 stale,不得 resume。
   */
  completionIntent?: RunnerCompletionIntent;
  /**
   * PRI-629: 进入 needs_human_review 的结构化上下文 (与 status 原子同写)。
   * classification / capability / reviewKey 的权威输入;缺失 = legacy。
   */
  humanReviewContext?: HumanReviewContext;
  /**
   * PRI-629: task-scoped Owner 裁决 log (append-only,同一 reviewKey 至多一条)。
   * 不是状态源 — effective decision 由 resolveEffectiveRunnerDecision 唯一解析。
   */
  ownerResolutions?: readonly OwnerResolutionRecord[];
  /**
   * PRI-982 (SPEC-PD-IAER-001 FR-03): Owner 标注的证据选择（sourcePainId /
   * sourceNegativeToolCallId / positiveToolCallIds / ownerDesiredOutcome）。
   * 只能由经授权的 Owner 操作写入（B1 CLI 附加；内部代理绝不自行填写）。
   * ABSENT = Owner 尚未提供证据（consumer 前置拦截按 owner_evidence_required
   * 处理）；present-but-malformed 使整包 metadata 为 null（rc-3 fail-closed，
   * 与 completionIntent/humanReviewContext 同语义 — 损坏的 authority 记录必须
   * 浮出，而不是静默降级成"无选择"）。形状校验复用
   * validateOwnerEvidenceSelectionShape（与 readiness gate 单一权威）。
   */
  ownerEvidenceSelection?: OwnerEvidenceSelection;
  /**
   * PRI-991 (P1-03): durable audit facts of single-task failed→pending
   * recoveries, appended by the SAME conditional UPDATE that moves the task
   * to pending. Append-only across recoveries of the same task (r2 P1-02: a
   * second recovery must never destroy an unprojected prior fact); bounded
   * to the most recent FAILED_TASK_RECOVERY_RETENTION entries. This is the
   * crash-durable authority the JSONL projection (recovery_actions.jsonl)
   * is repaired from — the JSONL is a projection, never the recovery audit's
   * source of truth. Presence-but-malformed fails the whole metadata (rc-3,
   * same semantics as completionIntent/ownerEvidenceSelection).
   */
  failedTaskRecoveries?: readonly FailedTaskRecoveryAuditRecord[];
  /**
   * SPEC-RULECODE-QUALITY-001 A1 (PRI-995): versioned DERIVED evidence of the
   * deterministic intent-basis verification that ran before artificer
   * generation (code_tool_hook channel). Written only by
   * preflightArtificerIntentBasis on the executable verdict; binds the
   * material digests it verified (scribe artifact / intent contract /
   * execution conditions). It is evidence, NEVER a pass token — the
   * preflight re-derives the assessment from the scribe artifact on every
   * generation attempt, so any material change invalidates a prior record
   * (Q13/Q20). Present-but-malformed fails the whole metadata (rc-3, same
   * semantics as ownerEvidenceSelection).
   */
  intentBasisVerification?: IntentBasisVerificationRecordV1;
  /**
   * SPEC-RULECODE-QUALITY-001 §9 (PRI-995): bounded technical-retry state for
   * transient SOURCE faults (artifact/trajectory store I/O) on pre-model
   * gates — distinct from Owner-fault stop points. consecutiveFailures caps
   * at 3; after the 3rd consecutive fault the task leaves auto-retry via a
   * needs_human_review terminal with reasonCode source_fault_persistent
   * (never an Owner label). skipCycles decrements once per consumer-cycle
   * encounter (backoff 1 then 2 cycles), surviving restarts because it lives
   * in state.db. A later successful read clears the record (history stays in
   * telemetry events). Present-but-malformed fails the whole metadata (rc-3).
   */
  sourceFaultBackoff?: SourceFaultBackoffRecordV1;
  /**
   * SPEC-PD-STRATEGIC-INTENT-ANCHORING-001 v1.2 §6.6 / TECH v1.1 §3.5: the
   * Stage A strategic snapshot persisted as TASK INPUT.
   *
   * Written by `DiagRootCauseRunner.buildContext()` through the diagnostic-json
   * CAS before the model is invoked, so a failed attempt retries with the
   * ORIGINAL strategic basis instead of re-reading a possibly edited
   * INTENT.md. ABSENT = no snapshot (flag off, no reader, no usable INTENT, or
   * a legacy task). Present-but-malformed fails the whole metadata (rc-3): a
   * corrupted strategic input must surface, never silently re-capture.
   */
  intentSnapshot?: IntentSnapshot;
}

/**
 * SPEC-RULECODE-QUALITY-001 A1: the versioned derived verification record.
 * checkedBy is always the deterministic preflight — an agent/LLM semantic
 * judgment is NEVER recorded as the verifier of its own generation gate.
 */
export interface IntentBasisVerificationRecordV1 {
  readonly version: 1;
  readonly checkedAt: string;
  readonly checkedBy: 'deterministic-preflight';
  readonly sourceScribeArtifactId: string;
  /** sha256:<hex> over the scribe artifact contentJson as verified. */
  readonly scribeArtifactDigest: string;
  /** sha256:<hex> over the extracted intentContract (absent when the contract was absent). */
  readonly intentContractDigest?: string;
  /** sha256:<hex> over the extracted executionConditions (absent when no conditions declared). */
  readonly executionConditionsDigest?: string;
  readonly requiredFacts: readonly { readonly factKind: string; readonly resolution: TrustedFactResolutionKind }[];
  readonly result: 'executable';
}

/** SPEC 7.2 four-state trusted-fact resolution (fixed field meanings). */
export type TrustedFactResolutionKind = 'approved' | 'not_approved' | 'not_required' | 'unknown';

/**
 * SPEC-PRI-1047 修复 B: 一次 Owner source-correction 的授权 + 消费回执。
 * 归既有任务元数据 owner（scribe 任务的 pi_metadata），不是平行数据库。
 * 消费与 Scribe 重开是同一原子写：receipt 落库 = 该候选的一次源修订预算
 * 已消费；失败路径零写入零消费。reopenOutcome 由 orchestrator 的定点
 * CAS 续接分支在原 Artificer 重开完成后回填（undefined = 尚未处理）。
 */
export interface ApprovedRuleRevisionReceiptV1 {
  readonly version: 1;
  readonly activationId: string;
  readonly artifactId: string;
  readonly artifactDigest: string;
  readonly approvalId: string;
  readonly candidateId: string;
  readonly principleId: string;
  readonly bindingRevision: number;
  readonly bindingDecisionId: string;
  readonly controlVersion: number;
  readonly taskRevisionEpoch: number;
  readonly causeId: string;
  readonly requestId: string;
  readonly ownerId: string;
  readonly credentialId: string;
  readonly feedback: string;
  readonly consumedAt: string;
}

function isApprovedRuleRevisionReceipt(value: unknown): value is ApprovedRuleRevisionReceiptV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (Reflect.get(value, 'version') !== 1) return false;
  for (const key of ['activationId', 'artifactId', 'artifactDigest', 'approvalId', 'candidateId', 'principleId', 'bindingDecisionId', 'causeId', 'requestId', 'ownerId', 'credentialId', 'feedback', 'consumedAt']) {
    const field: unknown = Reflect.get(value, key);
    if (typeof field !== 'string' || field.trim() === '') return false;
  }
  const digest: unknown = Reflect.get(value, 'artifactDigest');
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) return false;
  for (const key of ['bindingRevision', 'controlVersion', 'taskRevisionEpoch']) {
    const field: unknown = Reflect.get(value, key);
    if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 1) return false;
  }
  return true;
}

export interface SourceCorrectionReceiptV1 {
  readonly version: 1;
  readonly candidateId: string;
  readonly scribeTaskId: string;
  readonly artificerTaskId: string;
  /** 授权时点当前 scribe 工件（材料未变才允许重开——不空转调用模型）。 */
  readonly sourceArtifactId: string;
  readonly sourceArtifactDigest: string;
  readonly bindingRevision: number;
  readonly decisionId: string;
  /** 授权核验过的 Artificer 停点 reasonCode（续接时必须仍然匹配）。 */
  readonly expectedStopReasonCode: string;
  readonly reason: string;
  /** 真实 Owner actor 与请求 id（认证入口透传）。 */
  readonly actor: string;
  readonly requestId: string;
  readonly consumedAt: string;
  readonly status: 'consumed';
  readonly reopenOutcome?: {
    readonly kind: 'reopened' | 'reopened_earlier' | 'already_in_flight' | 'conflict' | 'task_missing';
    readonly recordedAt: string;
    readonly detail?: string;
  };
}

/** rc-1/rc-4: receipt 是 untrusted runtime data（diagnosticJson 反序列化侧）。 */
const SOURCE_CORRECTION_REOPEN_OUTCOME_KINDS: readonly string[] = [
  'reopened', 'reopened_earlier', 'already_in_flight', 'conflict', 'task_missing',
];
function isValidSourceCorrectionReceipt(value: unknown): value is SourceCorrectionReceiptV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.version !== 1) return false;
  for (const key of ['candidateId', 'scribeTaskId', 'artificerTaskId', 'sourceArtifactId', 'decisionId', 'expectedStopReasonCode', 'reason', 'actor', 'requestId', 'consumedAt'] as const) {
    if (typeof r[key] !== 'string' || r[key].trim() === '') return false;
  }
  // PRI-1047 Owner review R6 #6: NO implicit coercion — an ARRAY wrapping a
  // valid digest string previously passed `/regex/.test(array)` (String
  // coercion) and an array-wrapped kind passed `includes(String(kind))`.
  // Strict typeof gates first (rc-2: an `as` must never replace runtime
  // validation, including the regex/`includes` argument itself).
  if (typeof r.sourceArtifactDigest !== 'string') return false;
  if (!/^sha256:[0-9a-f]{64}$/.test(r.sourceArtifactDigest)) return false;
  if (typeof r.bindingRevision !== 'number' || !Number.isSafeInteger(r.bindingRevision) || r.bindingRevision < 1) return false;
  if (r.status !== 'consumed') return false;
  if (Object.hasOwn(r, 'reopenOutcome') && r.reopenOutcome !== undefined) {
    const outcome = r.reopenOutcome;
    if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) return false;
    const o = outcome as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !SOURCE_CORRECTION_REOPEN_OUTCOME_KINDS.includes(o.kind)) return false;
    if (typeof o.recordedAt !== 'string' || o.recordedAt.trim() === '') return false;
    if (Object.hasOwn(o, 'detail') && o.detail !== undefined && typeof o.detail !== 'string') return false;
  }
  return true;
}


/** SPEC-RULECODE-QUALITY-001 §9: bounded source-fault retry state (see PITaskMetadata.sourceFaultBackoff). */
export interface SourceFaultBackoffRecordV1 {
  readonly version: 1;
  readonly consecutiveFailures: number;
  readonly skipCycles: number;
  readonly lastReason: string;
  readonly updatedAt: string;
}

const TRUSTED_FACT_RESOLUTION_KINDS: ReadonlySet<string> = new Set<string>([
  'approved', 'not_approved', 'not_required', 'unknown',
]);

const SOURCE_FAULT_MAX_CONSECUTIVE_FAILURES = 3;

/** rc-1/rc-2: structural validation for the derived verification record. */
export function isValidIntentBasisVerificationRecord(value: unknown): value is IntentBasisVerificationRecordV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  if (record.checkedBy !== 'deterministic-preflight') return false;
  if (typeof record.checkedAt !== 'string' || record.checkedAt.trim() === '') return false;
  if (typeof record.sourceScribeArtifactId !== 'string' || record.sourceScribeArtifactId.trim() === '') return false;
  if (typeof record.scribeArtifactDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.scribeArtifactDigest)) return false;
  if (record.intentContractDigest !== undefined
    && (typeof record.intentContractDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.intentContractDigest))) return false;
  if (record.executionConditionsDigest !== undefined
    && (typeof record.executionConditionsDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.executionConditionsDigest))) return false;
  if (!Array.isArray(record.requiredFacts)) return false;
  for (const fact of record.requiredFacts) {
    if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) return false;
    const entry = fact as Record<string, unknown>;
    if (typeof entry.factKind !== 'string' || entry.factKind.trim() === '') return false;
    if (typeof entry.resolution !== 'string' || !TRUSTED_FACT_RESOLUTION_KINDS.has(entry.resolution)) return false;
  }
  if (record.result !== 'executable') return false;
  return true;
}

/** rc-1/rc-2: structural validation for the source-fault backoff state. */
export function isValidSourceFaultBackoffRecord(value: unknown): value is SourceFaultBackoffRecordV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  if (typeof record.consecutiveFailures !== 'number' || !Number.isInteger(record.consecutiveFailures)
    || record.consecutiveFailures < 1 || record.consecutiveFailures > SOURCE_FAULT_MAX_CONSECUTIVE_FAILURES) return false;
  if (typeof record.skipCycles !== 'number' || !Number.isInteger(record.skipCycles) || record.skipCycles < 0) return false;
  if (typeof record.lastReason !== 'string' || record.lastReason.trim() === '') return false;
  if (typeof record.updatedAt !== 'string' || record.updatedAt.trim() === '') return false;
  return true;
}

export const SOURCE_FAULT_PERSISTENT_REASON_CODE = 'source_fault_persistent';
export { SOURCE_FAULT_MAX_CONSECUTIVE_FAILURES };

/** PRI-991 (r2 P1-02): retention bound for durable per-task recovery facts. */
export const FAILED_TASK_RECOVERY_RETENTION = 5;

/** PRI-991 (P1-03): crash-durable single-task recovery audit fact. */
export interface FailedTaskRecoveryAuditRecord {
  /** Matches the recovery_actions.jsonl projection line's actionId. */
  readonly actionId: string;
  readonly recoveredAt: string;
  /** Operator-provided label (--decidedBy); NOT an authenticated identity. */
  readonly operator: string | null;
  readonly previousStatus: string;
  readonly previousAttemptCount: number;
  readonly previousMaxAttempts: number;
  readonly newMaxAttempts: number;
  readonly budgetResetApplied: boolean;
}

/** evaluator / rollout_reviewer 的合法 runner 决策值 */
export type RunnerDecision =
  | 'approved'
  | 'needs_revision'
  | 'rejected'
  | 'approve_rollout'
  | 'reject';

const RUNNER_DECISIONS: ReadonlySet<string> = new Set([
  'approved', 'needs_revision', 'rejected', 'approve_rollout', 'reject',
]);

/**
 * 一次 verdict completion 的 durable intent (P0 verdict drift 修复)。
 * effectPayload 语义按 decision 分派:
 *   - needs_revision (rollout): revisionIteration = 本次 completion 的修订轮号
 *     (record 时由已 APPLIED 的 rolloutRevisionPayload 计出并锁定,resume
 *     据此继续同一轮,消除"applied 载荷属于上一轮还是本轮"的歧义);
 *   - 其余 decision: 无 effect 载荷。
 */
export interface RunnerCompletionIntent {
  readonly decision: RunnerDecision;
  /** 产出该 verdict 的 run — resume 时从其 outputPayload 恢复已验证输出 */
  readonly sourceRunId: string;
  /** 落库时任务的 revisionCount — 同 epoch 才允许 resume */
  readonly revisionEpoch: number;
  readonly status: 'pending' | 'applied';
  readonly revisionIteration?: number;
  /**
   * P0-A (completion-intent 完整性): 该 completion 的效果类型。
   * - 'governance_transition' (缺省): 正常治理 transition (dispatch /
   *   revision routing / repair seed / validation),由 runner 的 effects 执行;
   * - 'needs_human_review': 终态人工裁决效果 (rollout budget exhausted 等)
   *   — crash resume 必须继续该效果 (重写 needs_human_review),禁止重问 LLM。
   */
  readonly effect?: 'governance_transition' | 'needs_human_review';
  /**
   * Round-2 R2 (Owner 指令 2026-09-08): deriveGovernanceEffect 从 durable 证据
   * 派生的选定治理效果（与 P0-A 的 effect 同义；写侧统一写本键）。
   * 'needs_human_review' ⇒ resume 必须恢复同一 NHR 效果（重写状态 +
   * reasonCode），禁止重新计算路由 / 重问 LLM / 再 seed repair。
   * 缺失 = governance_transition（旧行为）。解析层 effect 与本键同读。
   */
  readonly selectedEffect?: 'needs_human_review';
  /** System-selected repair routing when an approved V2 artifact lacks the
   * system-owned Owner-pack provenance required for independent replay.
   * The semantic verdict remains `decision`; this marker only makes the
   * existing bounded Artificer repair effect crash-resumable. */
  readonly transitionOverrideReason?: 'owner_golden_trace_provenance_missing';
  /**
   * Round-2 R2: selectedEffect 的结构化原因码（evaluator_test_out_of_scope /
   * evaluator_repair_budget_exhausted / evaluator_repair_seed_failed）。
   * resume 重放 NHR 时以本字段为准；缺失时兜底 evaluator_repair_seed_failed
   * （fail-closed 到 recovery 语义，绝不凭空升级为 decision-capable）。
   */
  readonly effectReasonCode?: string;
}

/** rollout needs_revision 的修订路由载荷 */
export interface RolloutRevisionPayload {
  readonly requiredChanges: readonly string[];
  readonly revisionIteration: number;
  readonly sourceRolloutTaskId: string;
  readonly sourceArtifactId: string;
  readonly targetTaskKind: 'scribe' | 'artificer';
  /**
   * B (最终复核) intent 状态机:
   * - 'pending': intent 已持久化,transition 尚未 materialize — crash/retry/
   *   restart 必须继续执行同一 iteration N,禁止自动 N+1;
   * - 'applied': reopen 已 materialize — 只有新的 needs_revision verdict 才
   *   能 N→N+1;budget 按 APPLIED 计数,不按 intent 写入次数计。
   * - undefined: 旧形状 (本状态机引入前) — 兼容视为 'applied'。
   */
  readonly status?: 'pending' | 'applied';
}

// ── Serialization ──────────────────────────────────────────────────────────────

/**
 * Serialize PITaskMetadata into a JSON string suitable for TaskRecord.diagnosticJson.
 * Uses a namespaced envelope: { "pi_metadata": { ... } }
 */
export function serializePITaskMetadata(metadata: PITaskMetadata): string {
  return JSON.stringify({
    [PI_METADATA_KEY]: {
      dependencyTaskIds: metadata.dependencyTaskIds,
      channel: metadata.channel,
      pipelineMode: metadata.pipelineMode,
      timeoutMs: metadata.timeoutMs,
      inputArtifactRefs: metadata.inputArtifactRefs,
      outputArtifactRefs: metadata.outputArtifactRefs,
      parentTaskId: metadata.parentTaskId,
      correlationId: metadata.correlationId,
      rejectionCount: metadata.rejectionCount,
      adversarialFeedback: metadata.adversarialFeedback,
      repairPayload: metadata.repairPayload,
      repairTaskRole: metadata.repairTaskRole,
      runnerDecision: metadata.runnerDecision,
      revisionCount: metadata.revisionCount,
      revisionFeedback: metadata.revisionFeedback,
      revisionCauseId: metadata.revisionCauseId,
      consumedRevisionCauseIds: metadata.consumedRevisionCauseIds !== undefined ? [...metadata.consumedRevisionCauseIds] : undefined,
      ruleBindingRevisionCauseId: metadata.ruleBindingRevisionCauseId,
      sourceCorrectionCauseId: metadata.sourceCorrectionCauseId,
      sourceCorrectionReceipt: metadata.sourceCorrectionReceipt,
      approvedRuleRevisions: metadata.approvedRuleRevisions,
      rolloutRevisionPayload: metadata.rolloutRevisionPayload,
      completionIntent: metadata.completionIntent,
      humanReviewContext: metadata.humanReviewContext,
      ownerResolutions: metadata.ownerResolutions,
      ownerEvidenceSelection: metadata.ownerEvidenceSelection,
      failedTaskRecoveries: metadata.failedTaskRecoveries,
      intentBasisVerification: metadata.intentBasisVerification,
      sourceFaultBackoff: metadata.sourceFaultBackoff,
      intentSnapshot: metadata.intentSnapshot,
    },
  });
}

/** Alias for serializePITaskMetadata — explicit name for adapter/consumer use. */
export const createPITaskDiagnosticJson = serializePITaskMetadata;

/**
 * 从已 hydrate 的 PITaskRecord 重建可写 PITaskMetadata,浅覆盖指定字段。
 *
 * 单一重建点 (DRY): evaluator/rollout 的 verdict 记录、修订路由记录、
 * orchestrator 的 revision reopen 共用同一字段搬运逻辑——此前 4 处手写
 * 逐字段 spread,新增字段时容易漏抄 (Phase 3.5 consolidation)。
 * 注意: overrides 中显式 undefined 会覆盖为 undefined (serialize 时省略键),
 * 用于"清除旧 verdict"语义。
 */
export function mergePITaskMetadata(base: PITaskRecord, overrides: Partial<PITaskMetadata>): PITaskMetadata {
  const merged: PITaskMetadata = {
    dependencyTaskIds: base.dependencyTaskIds,
    channel: base.channel,
    pipelineMode: base.pipelineMode,
    timeoutMs: base.timeoutMs,
    inputArtifactRefs: base.inputArtifactRefs,
    outputArtifactRefs: base.outputArtifactRefs,
    parentTaskId: base.parentTaskId,
    correlationId: base.correlationId,
    rejectionCount: base.rejectionCount,
    adversarialFeedback: base.adversarialFeedback,
    repairPayload: base.repairPayload,
    repairTaskRole: base.repairTaskRole,
    runnerDecision: base.runnerDecision,
    revisionCount: base.revisionCount,
    revisionFeedback: base.revisionFeedback,
    revisionCauseId: base.revisionCauseId,
    consumedRevisionCauseIds: base.consumedRevisionCauseIds,
    ruleBindingRevisionCauseId: base.ruleBindingRevisionCauseId,
    sourceCorrectionCauseId: base.sourceCorrectionCauseId,
    sourceCorrectionReceipt: base.sourceCorrectionReceipt,
    approvedRuleRevisions: base.approvedRuleRevisions,
    rolloutRevisionPayload: base.rolloutRevisionPayload,
    completionIntent: base.completionIntent,
    humanReviewContext: base.humanReviewContext,
    ownerResolutions: base.ownerResolutions,
    ownerEvidenceSelection: base.ownerEvidenceSelection,
    failedTaskRecoveries: base.failedTaskRecoveries,
    intentBasisVerification: base.intentBasisVerification,
    sourceFaultBackoff: base.sourceFaultBackoff,
    intentSnapshot: base.intentSnapshot,
    ...overrides,
  };
  // PRI-1293 R5 write invariant (单一重建点执行): 任何写路径一旦 (重)写
  // revisionCauseId 槽——reopenTaskForRevision、source-correction 续接、
  // rule-binding、approved-rule-revision 等全部经本函数——旧槽值与新值
  // 必须折入持久消费历史,否则覆盖后旧 cause 的幂等重放保护失效
  // (已传播的级联在修复完成后重扫时再次 reopen,回滚修复成果)。
  // 调用方显式给 consumedRevisionCauseIds 时以调用方为准 (测试/迁移逃生门)。
  if (Object.hasOwn(overrides, 'revisionCauseId') && !Object.hasOwn(overrides, 'consumedRevisionCauseIds')) {
    merged.consumedRevisionCauseIds = appendConsumedRevisionCause(base, merged.revisionCauseId);
  }
  return merged;
}

// ── ArtifactRef validation ─────────────────────────────────────────────────────

/**
 * Validates a value is a valid ArtifactRef { artifactType: string, ref: string }.
 * artifactType is accepted as any string — runtime validation of PIArtifactKind
 * is the caller's responsibility when creating the record.
 */
function isValidArtifactRef(value: unknown): value is ArtifactRef {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return typeof r.artifactType === 'string' && r.artifactType.trim() !== '' &&
    typeof r.ref === 'string' && r.ref.trim() !== '';
}

/**
 * Validates a value is a valid RepairPayload (PRI-509).
 *
 * Trust boundary (rc-1, rc-2): repairPayload originates from evaluator LLM
 * output persisted into diagnosticJson. Treat as unknown and validate every
 * field before returning. No `as` casts that bypass validation.
 *
 * Validation rules:
 *   - requiredChanges: non-empty array of non-empty strings (rc-4)
 *   - concerns: array of non-empty strings (can be empty)
 *   - previousScore: finite number
 *   - repairIteration: positive integer, upper bound of 2 (rc-3 fail-closed
 *     at the trust boundary — the documented contract is "max 2 rounds"; a
 *     payload with repairIteration: 3 must be rejected here rather than
 *     relying on the runtime caller's priorRepairIteration >= 2 check)
 *   - sourceArtificerArtifactId: non-empty string
 *   - sourceEvaluatorTaskId: non-empty string
 *   - diagnosticReplay: optional object with ran (bool), passed (bool),
 *     failedCaseCount (non-negative integer). Absence is valid; presence
 *     validates all fields strictly (rc-1, rc-3).
 */
export function isValidRepairPayload(value: unknown): value is RepairPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  // rc-4: validate array elements are non-empty strings.
  if (!Array.isArray(p.requiredChanges) || p.requiredChanges.length === 0) return false;
  for (const c of p.requiredChanges) {
    if (typeof c !== 'string' || c.trim() === '') return false;
  }
  if (!Array.isArray(p.concerns)) return false;
  for (const c of p.concerns) {
    if (typeof c !== 'string' || c.trim() === '') return false;
  }
  if (typeof p.previousScore !== 'number' || !Number.isFinite(p.previousScore)) return false;
  // rc-3: enforce the documented max-2-rounds contract at the trust boundary.
  // repairIteration must be a positive integer in [1, 2]; reject 3+ here so
  // a malformed payload cannot bypass the runtime caller's max-iteration guard.
  if (typeof p.repairIteration !== 'number'
    || !Number.isInteger(p.repairIteration)
    || p.repairIteration < 1
    || p.repairIteration > 2) return false;
  if (typeof p.sourceArtificerArtifactId !== 'string' || p.sourceArtificerArtifactId.trim() === '') return false;
  if (typeof p.sourceEvaluatorTaskId !== 'string' || p.sourceEvaluatorTaskId.trim() === '') return false;
  if (p.sourceEvaluatorRunId !== undefined
    && (typeof p.sourceEvaluatorRunId !== 'string' || p.sourceEvaluatorRunId.trim() === '')) return false;
  // PRI-634 R4 (P1-2): optional diagnosticReplay — validate when present.
  if (p.diagnosticReplay !== undefined) {
    if (typeof p.diagnosticReplay !== 'object' || p.diagnosticReplay === null || Array.isArray(p.diagnosticReplay)) return false;
    const dr = p.diagnosticReplay as Record<string, unknown>;
    if (typeof dr.ran !== 'boolean') return false;
    if (typeof dr.passed !== 'boolean') return false;
    if (typeof dr.failedCaseCount !== 'number' || !Number.isInteger(dr.failedCaseCount) || dr.failedCaseCount < 0) return false;
  }
  // PRI-705 / PRI-703 Phase 2: optional failureAttribution — validate when
  // present (rc-1/rc-4; malformed attribution fails the payload loudly so a
  // corrupted attribution context can never silently steer the repair prompt).
  if (p.failureAttribution !== undefined) {
    if (typeof p.failureAttribution !== 'object' || p.failureAttribution === null || Array.isArray(p.failureAttribution)) return false;
    const fa = p.failureAttribution as Record<string, unknown>;
    if (typeof fa.attribution !== 'string' || fa.attribution.trim() === '') return false;
    if (typeof fa.reason !== 'string' || fa.reason.trim() === '') return false;
    if (fa.outOfScopeCaseIds !== undefined) {
      if (!Array.isArray(fa.outOfScopeCaseIds)) return false;
      for (const id of fa.outOfScopeCaseIds) {
        if (typeof id !== 'string' || id.trim() === '') return false;
      }
    }
  }
  return true;
}

const OWNER_RESOLUTION_ACTIONS: ReadonlySet<string> = new Set(['accept_current', 'revise_once', 'reject_current']);

/**
 * Type guard over the SINGLE selection shape authority (evidence-readiness.ts).
 * An empty problem list means the parsed value satisfies exactly the same
 * structural contract the readiness gate enforces — one definition of "a
 * usable Owner selection" (P4), no divergent metadata-local rules.
 */
function isValidOwnerEvidenceSelection(value: unknown): value is OwnerEvidenceSelection {
  return validateOwnerEvidenceSelectionShape(value).length === 0;
}


function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}
/** PRI-991 (P1-03): ERR-001-safe record narrowing for untrusted parsed JSON. */
function isRecordMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * PRI-991 (P1-03): trust boundary for the durable single-task recovery audit
 * fact read back from diagnosticJson (rc-1/rc-2 — type guard, no `as` bypass).
 */
export function isValidFailedTaskRecoveryAuditRecord(value: unknown): value is FailedTaskRecoveryAuditRecord {
  if (!isRecordMap(value)) return false;
  const r = value;
  if (!isNonEmptyString(r.actionId)) return false;
  if (!isNonEmptyString(r.recoveredAt)) return false;
  if (!(r.operator === null || typeof r.operator === 'string')) return false;
  if (typeof r.previousStatus !== 'string') return false;
  if (typeof r.previousAttemptCount !== 'number' || !Number.isSafeInteger(r.previousAttemptCount) || r.previousAttemptCount < 0) return false;
  if (typeof r.previousMaxAttempts !== 'number' || !Number.isSafeInteger(r.previousMaxAttempts) || r.previousMaxAttempts < 1) return false;
  if (typeof r.newMaxAttempts !== 'number' || !Number.isSafeInteger(r.newMaxAttempts) || r.newMaxAttempts < 1) return false;
  if (typeof r.budgetResetApplied !== 'boolean') return false;
  return true;
}

/**
 * Trust boundary (rc-1/rc-2): humanReviewContext 从 diagnosticJson (DB 行) 读回,
 * 按未知值逐字段校验。reasonCode 接受任意非空串 (前向兼容: 分类侧对未知码
 * fail closed 到 recovery),结构性损坏则整体 fail closed。
 */
function isValidHumanReviewContext(value: unknown): value is HumanReviewContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  if (!isNonEmptyString(c.reasonCode)) return false;
  if (!isNonEmptyString(c.sourceRunId)) return false;
  if (c.sourceArtifactId !== undefined && !isNonEmptyString(c.sourceArtifactId)) return false;
  if (c.sourceArtifactHash !== undefined && !isNonEmptyString(c.sourceArtifactHash)) return false;
  if (typeof c.revisionEpoch !== 'number' || !Number.isInteger(c.revisionEpoch) || c.revisionEpoch < 0) return false;
  if (!isNonEmptyString(c.createdAt)) return false;
  // PRI-634: detail 是 trust boundary 内的可选字段 —— 一旦存在必须是 non-empty
  // string。省略该检查会让 DB 中的 { detail: {...} } / 数组 / 数字静默穿过
  // 校验,hydrate 成静态类型声称 detail?: string 的对象,下游 .trim()/.slice()
  // 直接打崩展示路径 (rc-1/rc-2 runtime validation)。
  if (c.detail !== undefined && !isNonEmptyString(c.detail)) return false;
  return true;
}

/**
 * Trust boundary (rc-1/rc-2/rc-4): ownerResolutions 是治理 authority log,
 * 每条记录逐字段严格校验;resolutionId / reviewKey 在数组内必须唯一 (重复 =
 * authority 腐坏,fail closed 整条 metadata,禁止静默取第一条)。
 */
function isValidOwnerResolutions(value: unknown): value is readonly OwnerResolutionRecord[] {
  if (!Array.isArray(value)) return false;
  const seenResolutionIds = new Set<string>();
  const seenReviewKeys = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const r = item as Record<string, unknown>;
    if (!isNonEmptyString(r.resolutionId) || !isNonEmptyString(r.reviewKey)) return false;
    if (typeof r.action !== 'string' || !OWNER_RESOLUTION_ACTIONS.has(r.action)) return false;
    if (r.status !== 'pending' && r.status !== 'applied' && r.status !== 'superseded') return false;
    if (!isNonEmptyString(r.ownerId)) return false;
    if (r.credentialId !== undefined && !isNonEmptyString(r.credentialId)) return false;
    if (!isNonEmptyString(r.decidedAt)) return false;
    if (r.appliedAt !== undefined && !isNonEmptyString(r.appliedAt)) return false;
    if (r.supersededAt !== undefined && !isNonEmptyString(r.supersededAt)) return false;
    if (r.supersededReason !== undefined && !isNonEmptyString(r.supersededReason)) return false;
    if (!isNonEmptyString(r.sourceRunId)) return false;
    if (!isNonEmptyString(r.sourceArtifactId)) return false;
    if (!isNonEmptyString(r.sourceArtifactHash)) return false;
    if (typeof r.revisionEpoch !== 'number' || !Number.isInteger(r.revisionEpoch) || r.revisionEpoch < 0) return false;
    if (typeof r.machineDecision !== 'string' || !RUNNER_DECISIONS.has(r.machineDecision)) return false;
    if (r.effectiveDecision !== undefined
      && (typeof r.effectiveDecision !== 'string' || !RUNNER_DECISIONS.has(r.effectiveDecision))) return false;
    if (r.targetTaskId !== undefined && !isNonEmptyString(r.targetTaskId)) return false;
    if (r.targetRevisionCauseId !== undefined && !isNonEmptyString(r.targetRevisionCauseId)) return false;
    if (r.ownerInstruction !== undefined && !isNonEmptyString(r.ownerInstruction)) return false;
    if (r.evidenceDigest !== undefined && !isNonEmptyString(r.evidenceDigest)) return false;
    // Manifest validation is declared below with the other v1.2 evidence guards.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    if (r.evidenceManifest !== undefined && !isValidEvidenceManifest(r.evidenceManifest)) return false;
    if (r.evidenceAcknowledgement !== undefined) {
      if (typeof r.evidenceAcknowledgement !== 'object' || r.evidenceAcknowledgement === null
        || Array.isArray(r.evidenceAcknowledgement)) return false;
      const acknowledgement = r.evidenceAcknowledgement as Record<string, unknown>;
      if (acknowledgement.kind !== 'partial_evidence' || acknowledgement.acknowledged !== true) return false;
      if (acknowledgement.note !== undefined && !isNonEmptyString(acknowledgement.note)) return false;
    }
    if (seenResolutionIds.has(r.resolutionId) || seenReviewKeys.has(r.reviewKey)) return false;
    seenResolutionIds.add(r.resolutionId);
    seenReviewKeys.add(r.reviewKey);
  }
  return true;
}

function isValidEvidenceManifest(value: unknown): value is BoundEvidenceManifestV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const manifest = value as Record<string, unknown>;
  if (manifest.schemaVersion !== 'owner-review-evidence-v1' || manifest.digestAlgorithm !== 'sha256') return false;
  if (!Array.isArray(manifest.sources) || manifest.sources.length > 16) return false;
  for (const source of manifest.sources) {
    if (typeof source !== 'object' || source === null || Array.isArray(source)) return false;
    const record = source as Record<string, unknown>;
    if (!isNonEmptyString(record.role) || !isNonEmptyString(record.stableId) || !isNonEmptyString(record.contentHash)) return false;
  }
  if (typeof manifest.semanticFacts !== 'object' || manifest.semanticFacts === null
    || Array.isArray(manifest.semanticFacts)) return false;
  const semantic = manifest.semanticFacts as Record<string, unknown>;
  if (semantic.completeness !== 'complete' && semantic.completeness !== 'partial'
    && semantic.completeness !== 'insufficient') return false;
  if (!Array.isArray(semantic.deterministicStatuses) || semantic.deterministicStatuses.length > 16) return false;
  for (const status of semantic.deterministicStatuses) {
    if (typeof status !== 'object' || status === null || Array.isArray(status)) return false;
    const record = status as Record<string, unknown>;
    if (!isNonEmptyString(record.check)
      || (record.status !== 'passed' && record.status !== 'failed'
        && record.status !== 'not_run' && record.status !== 'unavailable')) return false;
  }
  if (!Array.isArray(semantic.offeredActions)
    || !semantic.offeredActions.every((action) => typeof action === 'string' && OWNER_RESOLUTION_ACTIONS.has(action))) return false;
  if (!isNonEmptyString(semantic.acceptRequirement) || !isNonEmptyString(semantic.briefSemanticHash)) return false;
  return true;
}

// ── Parsing ─────────────────────────────────────────────────────────────────────

/**
 * Parse a diagnosticJson string into PITaskMetadata.
 * Returns null on any parse/validation failure (fail closed).
 *
 * Validation rules:
 *   - Must be valid JSON
 *   - Must contain pi_metadata key with all required fields
 *   - channel must be a valid InternalizationChannel
 *   - parentTaskId / correlationId if present must be non-empty strings
 */
export function parsePITaskMetadata(diagnosticJson: string): PITaskMetadata | null {
  // Guard: must be non-empty string after trim
  const trimmed = diagnosticJson.trim();
  if (!trimmed) return null;

  let parsed: Record<string, unknown>;  
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rawMeta = parsed[PI_METADATA_KEY];
  if (rawMeta === null || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return null;

  const m = rawMeta as Record<string, unknown>;

  // Required fields
  if (!Array.isArray(m.dependencyTaskIds)) return null;
  for (const id of m.dependencyTaskIds) {
    if (typeof id !== 'string') return null;
  }
  if (typeof m.channel !== 'string') return null;
  if (!isInternalizationChannel(m.channel)) return null;
  // pipelineMode (PRI-720): optional literal union in stored metadata.
  if (Object.hasOwn(m, 'pipelineMode') && m.pipelineMode !== undefined) {
    if (!isPipelineTopologyMode(m.pipelineMode)) return null;
  }
  if (typeof m.timeoutMs !== 'number') return null;
  if (!Number.isFinite(m.timeoutMs) || m.timeoutMs <= 0) return null;
  if (!Array.isArray(m.inputArtifactRefs)) return null;
  if (!Array.isArray(m.outputArtifactRefs)) return null;

  // Validate each ArtifactRef element
  for (const ref of m.inputArtifactRefs) {
    if (!isValidArtifactRef(ref)) return null;
  }
  for (const ref of m.outputArtifactRefs) {
    if (!isValidArtifactRef(ref)) return null;
  }

  // Optional fields: if present, must be non-empty strings (null is not accepted)
  if (Object.hasOwn(m, 'parentTaskId') && m.parentTaskId !== undefined) {
    if (typeof m.parentTaskId !== 'string') return null;
    if (m.parentTaskId.trim() === '') return null;
  }
  if (Object.hasOwn(m, 'correlationId') && m.correlationId !== undefined) {
    if (typeof m.correlationId !== 'string') return null;
    if (m.correlationId.trim() === '') return null;
  }

  let rejectionCount = 0;
  if (Object.hasOwn(m, 'rejectionCount') && m.rejectionCount !== undefined) {
    if (typeof m.rejectionCount !== 'number' || !Number.isFinite(m.rejectionCount) || m.rejectionCount < 0) return null;
    rejectionCount = Math.floor(m.rejectionCount);
  }

  // adversarialFeedback (PRI-428): optional, non-empty string if present.
  if (Object.hasOwn(m, 'adversarialFeedback') && m.adversarialFeedback !== undefined) {
    if (typeof m.adversarialFeedback !== 'string') return null;
    if (m.adversarialFeedback.trim() === '') return null;
  }

  // repairPayload (PRI-509): optional, must pass full validation if present.
  // rc-3: if the key is present but the value is malformed, fail loud (return null)
  // rather than silently dropping the field — the caller will see a null metadata
  // and treat the task as non-PI, which surfaces the corruption.
  let repairPayload: RepairPayload | undefined;
  if (Object.hasOwn(m, 'repairPayload') && m.repairPayload !== undefined) {
    if (!isValidRepairPayload(m.repairPayload)) return null;
    ({ repairPayload } = m);
  }

  // repairTaskRole (PRI-1299 OD-8): optional string. Non-string values are
  // malformed metadata; a well-formed but wrong role is preserved so repair
  // identity/transition callers can classify repair_role_mismatch explicitly
  // instead of collapsing it into unreadable metadata.
  let repairTaskRole: string | undefined;
  if (Object.hasOwn(m, 'repairTaskRole') && m.repairTaskRole !== undefined) {
    if (typeof m.repairTaskRole !== 'string') return null;
    ({ repairTaskRole } = m);
  }

  // runnerDecision (transition control, INV-02): optional literal union.
  if (Object.hasOwn(m, 'runnerDecision') && m.runnerDecision !== undefined) {
    if (typeof m.runnerDecision !== 'string' || !RUNNER_DECISIONS.has(m.runnerDecision)) return null;
  }

  // revisionCount: optional non-negative integer.
  if (Object.hasOwn(m, 'revisionCount') && m.revisionCount !== undefined) {
    if (typeof m.revisionCount !== 'number' || !Number.isInteger(m.revisionCount) || m.revisionCount < 0) return null;
  }

  // revisionFeedback / revisionCauseId: optional non-empty strings.
  if (Object.hasOwn(m, 'revisionFeedback') && m.revisionFeedback !== undefined) {
    if (typeof m.revisionFeedback !== 'string' || m.revisionFeedback.trim() === '') return null;
  }
  if (Object.hasOwn(m, 'revisionCauseId') && m.revisionCauseId !== undefined) {
    if (typeof m.revisionCauseId !== 'string' || m.revisionCauseId.trim() === '') return null;
  }
  if (Object.hasOwn(m, 'consumedRevisionCauseIds') && m.consumedRevisionCauseIds !== undefined) {
    if (!Array.isArray(m.consumedRevisionCauseIds)
      || !m.consumedRevisionCauseIds.every((c) => typeof c === 'string' && c.trim() !== '' && c.length <= 512)) return null;
  }
  if (Object.hasOwn(m, 'ruleBindingRevisionCauseId') && m.ruleBindingRevisionCauseId !== undefined) {
    if (typeof m.ruleBindingRevisionCauseId !== 'string' || !m.ruleBindingRevisionCauseId.startsWith('rule-binding:') || m.ruleBindingRevisionCauseId.length > 512) return null;
  }
  if (Object.hasOwn(m, 'sourceCorrectionCauseId') && m.sourceCorrectionCauseId !== undefined) {
    if (typeof m.sourceCorrectionCauseId !== 'string' || !m.sourceCorrectionCauseId.startsWith('rule-source-correction:') || m.sourceCorrectionCauseId.length > 512) return null;
  }
  let sourceCorrectionReceipt: SourceCorrectionReceiptV1 | undefined;
  if (Object.hasOwn(m, 'sourceCorrectionReceipt') && m.sourceCorrectionReceipt !== undefined) {
    if (!isValidSourceCorrectionReceipt(m.sourceCorrectionReceipt)) return null;
    ({ sourceCorrectionReceipt } = m);
  }

  let approvedRuleRevisions: readonly ApprovedRuleRevisionReceiptV1[] | undefined;
  if (Object.hasOwn(m, 'approvedRuleRevisions') && m.approvedRuleRevisions !== undefined) {
    if (!Array.isArray(m.approvedRuleRevisions) || !m.approvedRuleRevisions.every(isApprovedRuleRevisionReceipt)) return null;
    ({ approvedRuleRevisions } = m);
  }
  // rolloutRevisionPayload: optional, full validation (rc-1/rc-4).
  let rolloutRevisionPayload: RolloutRevisionPayload | undefined;
  if (Object.hasOwn(m, 'rolloutRevisionPayload') && m.rolloutRevisionPayload !== undefined) {
    const p = m.rolloutRevisionPayload;
    if (typeof p !== 'object' || p === null || Array.isArray(p)) return null;
    const r = p as Record<string, unknown>;
    if (!Array.isArray(r.requiredChanges) || r.requiredChanges.length === 0) return null;
    for (const c of r.requiredChanges) {
      if (typeof c !== 'string' || c.trim() === '') return null;
    }
    if (typeof r.revisionIteration !== 'number' || !Number.isInteger(r.revisionIteration)
      || r.revisionIteration < 1 || r.revisionIteration > 2) return null;
    if (typeof r.sourceRolloutTaskId !== 'string' || r.sourceRolloutTaskId.trim() === '') return null;
    if (typeof r.sourceArtifactId !== 'string' || r.sourceArtifactId.trim() === '') return null;
    if (r.targetTaskKind !== 'scribe' && r.targetTaskKind !== 'artificer') return null;
    // B: 可选 intent 状态,缺失视为旧形状 (=applied)
    let intentStatus: 'pending' | 'applied' | undefined;
    if (r.status !== undefined && r.status !== 'pending' && r.status !== 'applied') return null;
    if (r.status === 'pending' || r.status === 'applied') intentStatus = r.status;
    rolloutRevisionPayload = {
      requiredChanges: r.requiredChanges as string[],
      revisionIteration: r.revisionIteration,
      sourceRolloutTaskId: r.sourceRolloutTaskId,
      sourceArtifactId: r.sourceArtifactId,
      targetTaskKind: r.targetTaskKind,
      status: intentStatus,
    };
  }

  // completionIntent: optional, full validation (rc-1/rc-4). Malformed intent
  // invalidates the whole metadata (fail-closed) — a corrupted authority
  // record must never silently degrade into "no intent, re-ask the LLM".
  let completionIntent: RunnerCompletionIntent | undefined;
  if (Object.hasOwn(m, 'completionIntent') && m.completionIntent !== undefined) {
    const p = m.completionIntent;
    if (typeof p !== 'object' || p === null || Array.isArray(p)) return null;
    const r = p as Record<string, unknown>;
    if (typeof r.decision !== 'string' || !RUNNER_DECISIONS.has(r.decision)) return null;
    if (typeof r.sourceRunId !== 'string' || r.sourceRunId.trim() === '') return null;
    if (typeof r.revisionEpoch !== 'number' || !Number.isInteger(r.revisionEpoch) || r.revisionEpoch < 0) return null;
    if (r.status !== 'pending' && r.status !== 'applied') return null;
    let revisionIteration: number | undefined;
    if (r.revisionIteration !== undefined) {
      if (typeof r.revisionIteration !== 'number' || !Number.isInteger(r.revisionIteration)
        || r.revisionIteration < 1 || r.revisionIteration > 2) return null;
      ({ revisionIteration } = r);
    }
    // P0-A: 可选效果类型,缺失 = governance_transition
    // Round-2 R2: 旧 'effect' 键与新的 selectedEffect 同义——两者都读，冲突
    // 不可能由合法写入产生（写侧只写 selectedEffect + effectReasonCode）。
    let effect: 'governance_transition' | 'needs_human_review' | undefined;
    const rawEffect = r.effect !== undefined ? r.effect : r.selectedEffect;
    if (rawEffect !== undefined && rawEffect !== 'governance_transition' && rawEffect !== 'needs_human_review') return null;
    if (rawEffect === 'needs_human_review') effect = 'needs_human_review';
    // Round-2 R2: effectReasonCode — 非空字符串,缺失容忍 (resume 兜底)。
    let effectReasonCode: string | undefined;
    if (r.effectReasonCode !== undefined) {
      if (typeof r.effectReasonCode !== 'string' || r.effectReasonCode.trim() === '') return null;
      ({ effectReasonCode } = r);
    }
    let transitionOverrideReason: 'owner_golden_trace_provenance_missing' | undefined;
    const { transitionOverrideReason: rawTransitionOverrideReason } = r;
    if (rawTransitionOverrideReason !== undefined) {
      if (rawTransitionOverrideReason !== 'owner_golden_trace_provenance_missing') return null;
      transitionOverrideReason = rawTransitionOverrideReason;
    }
    completionIntent = {
      decision: r.decision as RunnerDecision,
      sourceRunId: r.sourceRunId,
      revisionEpoch: r.revisionEpoch,
      status: r.status,
      revisionIteration,
      ...(effect !== undefined ? { effect } : {}),
      ...(effectReasonCode !== undefined ? { effectReasonCode } : {}),
      ...(transitionOverrideReason !== undefined ? { transitionOverrideReason } : {}),
    };
  }

  // humanReviewContext (PRI-629): optional, full validation; malformed fails
  // the whole metadata (authority record corruption must surface, not degrade).
  let humanReviewContext: HumanReviewContext | undefined;
  if (Object.hasOwn(m, 'humanReviewContext') && m.humanReviewContext !== undefined) {
    if (!isValidHumanReviewContext(m.humanReviewContext)) return null;
    ({ humanReviewContext } = m);
  }

  // ownerResolutions (PRI-629): optional, full validation (rc-1/rc-4).
  let ownerResolutions: readonly OwnerResolutionRecord[] | undefined;
  if (Object.hasOwn(m, 'ownerResolutions') && m.ownerResolutions !== undefined) {
    if (!isValidOwnerResolutions(m.ownerResolutions)) return null;
    ({ ownerResolutions } = m);
  }

  // ownerEvidenceSelection (PRI-982 FR-03): optional, full shape validation
  // via the SINGLE selection authority (evidence-readiness.ts). A corrupted
  // authority record fails the whole metadata (fail-closed) — it must never
  // silently read as "Owner has not provided evidence".
  let ownerEvidenceSelection: OwnerEvidenceSelection | undefined;
  if (Object.hasOwn(m, 'ownerEvidenceSelection') && m.ownerEvidenceSelection !== undefined) {
    if (!isValidOwnerEvidenceSelection(m.ownerEvidenceSelection)) return null;
    ({ ownerEvidenceSelection } = m);
  }

  // failedTaskRecoveries (PRI-991 P1-03, r2 P1-02): optional append-only
  // array, full shape validation on EVERY element (rc-3/rc-4) — a corrupted
  // recovery audit fact fails the whole metadata, never a silent "this task
  // was never recovered". Bounded retention; over-long arrays fail closed.
  const { failedTaskRecoveries } = m;
  if (failedTaskRecoveries !== undefined) {
    if (!Array.isArray(failedTaskRecoveries)) return null;
    if (failedTaskRecoveries.length > FAILED_TASK_RECOVERY_RETENTION) return null;
    for (const record of failedTaskRecoveries) {
      if (!isValidFailedTaskRecoveryAuditRecord(record)) return null;
    }
  }

  // SPEC-RULECODE-QUALITY-001 A1/§9: both new authority-adjacent records are
  // optional, present-but-malformed fails the whole metadata (rc-3 — a
  // corrupted verification record or retry state must surface, never
  // silently read as "never verified" / "no retry state").
  let intentBasisVerification: IntentBasisVerificationRecordV1 | undefined;
  if (Object.hasOwn(m, 'intentBasisVerification') && m.intentBasisVerification !== undefined) {
    if (!isValidIntentBasisVerificationRecord(m.intentBasisVerification)) return null;
    ({ intentBasisVerification } = m);
  }
  let sourceFaultBackoff: SourceFaultBackoffRecordV1 | undefined;
  if (Object.hasOwn(m, 'sourceFaultBackoff') && m.sourceFaultBackoff !== undefined) {
    if (!isValidSourceFaultBackoffRecord(m.sourceFaultBackoff)) return null;
    ({ sourceFaultBackoff } = m);
  }

  // SPEC-PD-STRATEGIC-INTENT-ANCHORING-001 v1.2 §6.6: the persisted Stage A
  // strategic snapshot. Optional; present-but-malformed fails the whole
  // metadata (rc-3) — a corrupted strategic input must surface instead of
  // silently re-capturing the current INTENT.md.
  let intentSnapshot: IntentSnapshot | undefined;
  if (Object.hasOwn(m, 'intentSnapshot') && m.intentSnapshot !== undefined) {
    if (!isValidIntentSnapshot(m.intentSnapshot)) return null;
    ({ intentSnapshot } = m);
  }

  return {
    dependencyTaskIds: m.dependencyTaskIds as string[],
    channel: m.channel,
    pipelineMode: isPipelineTopologyMode(m.pipelineMode) ? m.pipelineMode : undefined,
    timeoutMs: m.timeoutMs,
    inputArtifactRefs: m.inputArtifactRefs as ArtifactRef[],
    outputArtifactRefs: m.outputArtifactRefs as ArtifactRef[],
    parentTaskId: typeof m.parentTaskId === 'string' ? m.parentTaskId : undefined,
    correlationId: typeof m.correlationId === 'string' ? m.correlationId : undefined,
    rejectionCount,
    adversarialFeedback: typeof m.adversarialFeedback === 'string' ? m.adversarialFeedback : undefined,
    repairPayload,
    repairTaskRole,
    runnerDecision: typeof m.runnerDecision === 'string' && RUNNER_DECISIONS.has(m.runnerDecision)
      ? m.runnerDecision as RunnerDecision
      : undefined,
    revisionCount: typeof m.revisionCount === 'number' ? m.revisionCount : undefined,
    revisionFeedback: typeof m.revisionFeedback === 'string' ? m.revisionFeedback : undefined,
    revisionCauseId: typeof m.revisionCauseId === 'string' ? m.revisionCauseId : undefined,
    consumedRevisionCauseIds: Array.isArray(m.consumedRevisionCauseIds) ? [...(m.consumedRevisionCauseIds as string[])] : undefined,
    ruleBindingRevisionCauseId: typeof m.ruleBindingRevisionCauseId === 'string' ? m.ruleBindingRevisionCauseId : undefined,
    sourceCorrectionCauseId: typeof m.sourceCorrectionCauseId === 'string' ? m.sourceCorrectionCauseId : undefined,
    sourceCorrectionReceipt,
    approvedRuleRevisions,
    rolloutRevisionPayload,
    completionIntent,
    humanReviewContext,
    ownerResolutions,
    ownerEvidenceSelection,
    failedTaskRecoveries,
    intentBasisVerification,
    sourceFaultBackoff,
    intentSnapshot,
  };
}

/**
 * SPEC-PD-STRATEGIC-INTENT-ANCHORING-001 v1.2 §6.6: classify the persisted
 * Stage A snapshot WITHOUT letting any other metadata field decide the answer.
 *
 * `parsePITaskMetadata()` fails the whole record on any malformed field, which
 * cannot tell "no snapshot" apart from "corrupted snapshot". Stage A needs that
 * distinction: absent → capture once; corrupt → fail closed (never re-read the
 * current INTENT.md as a silent repair).
 */
export type PersistedIntentSnapshotState =
  | { readonly state: 'absent' }
  | { readonly state: 'valid'; readonly snapshot: IntentSnapshot }
  | { readonly state: 'corrupt'; readonly reason: string };

export function readPersistedIntentSnapshot(
  diagnosticJson: string | null | undefined,
): PersistedIntentSnapshotState {
  if (!diagnosticJson || diagnosticJson.trim() === '') return { state: 'absent' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    // Not a snapshot problem — the whole input is unreadable; hydration
    // already fails closed on this, so Stage A treats it as "no snapshot".
    return { state: 'absent' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { state: 'absent' };

  const rawMeta = (parsed as Record<string, unknown>)[PI_METADATA_KEY];
  if (typeof rawMeta !== 'object' || rawMeta === null || Array.isArray(rawMeta)) return { state: 'absent' };

  const meta = rawMeta as Record<string, unknown>;
  if (!Object.hasOwn(meta, 'intentSnapshot') || meta.intentSnapshot === undefined) {
    return { state: 'absent' };
  }
  if (!isValidIntentSnapshot(meta.intentSnapshot)) {
    return { state: 'corrupt', reason: 'pi_metadata.intentSnapshot failed shape validation' };
  }
  return { state: 'valid', snapshot: meta.intentSnapshot };
}

// ── Hydration ───────────────────────────────────────────────────────────────────

/**
 * Hydrate a raw TaskRecord (as returned by SqliteTaskStore.getTask or listTasks)
 * into a PITaskRecord by reading and parsing its diagnosticJson.
 *
 * Fail-closed: returns null for any non-RunnerKind taskKind
 * even if diagnosticJson contains valid pi_metadata. This prevents the
 * InternalizationOrchestrator from treating a non-PI task as a PITaskRecord.
 *
 * Returns null if:
 *   - taskKind is not a valid RunnerKind (PeerRunnerKind or DiagnosticianStageKind)
 *   - diagnosticJson is missing or whitespace
 *   - diagnosticJson is not valid JSON
 *   - pi_metadata key is missing or invalid
 *   - Any required PI field fails validation
 *   - Optional field present but not a non-empty string
 */
export function hydratePITaskRecord(task: TaskRecord): PITaskRecord | null {
  // Guard: reject non-runner task kinds — lineage/kind invariant
  // Accept both PeerRunnerKind and DiagnosticianStageKind
  if (!isRunnerKind(task.taskKind)) return null;

  // Read diagnosticJson from the runtime object (not typed on TaskRecord)
  const raw = task as Record<string, unknown>;
  const {diagnosticJson} = raw;
  if (!diagnosticJson || typeof diagnosticJson !== 'string') return null;

  const meta = parsePITaskMetadata(diagnosticJson);
  if (!meta) return null;

  // Merge base TaskRecord with PI metadata → PITaskRecord
  // Cast through unknown to satisfy TypeScript's spread-overlap rules
  return {
    ...task,
    dependencyTaskIds: meta.dependencyTaskIds,
    channel: meta.channel,
    pipelineMode: meta.pipelineMode,
    timeoutMs: meta.timeoutMs,
    inputArtifactRefs: meta.inputArtifactRefs,
    outputArtifactRefs: meta.outputArtifactRefs,
    parentTaskId: meta.parentTaskId,
    correlationId: meta.correlationId,
    rejectionCount: meta.rejectionCount ?? 0,
    adversarialFeedback: meta.adversarialFeedback,
    repairPayload: meta.repairPayload,
    repairTaskRole: meta.repairTaskRole,
    runnerDecision: meta.runnerDecision,
    revisionCount: meta.revisionCount,
    revisionFeedback: meta.revisionFeedback,
    revisionCauseId: meta.revisionCauseId,
    consumedRevisionCauseIds: meta.consumedRevisionCauseIds,
    ruleBindingRevisionCauseId: meta.ruleBindingRevisionCauseId,
    sourceCorrectionCauseId: meta.sourceCorrectionCauseId,
    sourceCorrectionReceipt: meta.sourceCorrectionReceipt,
    approvedRuleRevisions: meta.approvedRuleRevisions,
    rolloutRevisionPayload: meta.rolloutRevisionPayload,
    completionIntent: meta.completionIntent,
    humanReviewContext: meta.humanReviewContext,
    ownerResolutions: meta.ownerResolutions,
    ownerEvidenceSelection: meta.ownerEvidenceSelection,
    failedTaskRecoveries: meta.failedTaskRecoveries,
    intentBasisVerification: meta.intentBasisVerification,
    sourceFaultBackoff: meta.sourceFaultBackoff,
    // REVIEW FIX (PR #2652 P1-1): dropping this field made hydrate → merge →
    // serialize lossy, so an Owner retry silently discarded the captured
    // INTENT snapshot and Stage A re-read whatever INTENT.md exists NOW.
    intentSnapshot: meta.intentSnapshot,
  } as unknown as PITaskRecord;
}

/**
 * PRI-991 (P1-02): recovery metadata guard — the recovery qualification
 * contract over the task's diagnostic payload. This is a STRUCTURAL check
 * only; the governance judgment itself stays with the ONE hydration
 * authority (hydratePITaskRecord) — no second parser, no second truth.
 *
 *   'absent'  — no payload or valid JSON without the `pi_metadata` key:
 *               legal legacy shape (production: failed diagnostician tasks).
 *               A completion intent cannot exist where there is no PI
 *               metadata, so recovery may proceed (batch parity, T02-F).
 *   'valid'   — `pi_metadata` present and hydrates through the single
 *               authority; the completionIntent guard is meaningful.
 *   'invalid' — unparseable JSON, or `pi_metadata` present but failing
 *               hydration: a corrupted governance record must fail CLOSED
 *               (`invalid_task_metadata`), never read as "no intent" (T02-A/B/C).
 */
type RecoveryMetadataGuard =
  | { state: 'absent' }
  | { state: 'valid'; piTask: NonNullable<ReturnType<typeof hydratePITaskRecord>> }
  | { state: 'invalid' };

export function assessRecoveryMetadataGuard(task: TaskRecord): RecoveryMetadataGuard {
  const raw = task.diagnosticJson ?? null;
  if (raw === null || raw.trim() === '') return { state: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'invalid' };
  }
  const hasPiMetadata = typeof parsed === 'object'
    && parsed !== null
    && !Array.isArray(parsed)
    && Object.hasOwn(parsed, 'pi_metadata');
  if (!hasPiMetadata) return { state: 'absent' };
  const piTask = hydratePITaskRecord(task);
  if (piTask === null) return { state: 'invalid' };
  return { state: 'valid', piTask };
}
