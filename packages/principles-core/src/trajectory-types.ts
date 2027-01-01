/**
 * Trajectory database type definitions — SINGLE HOME (PRI-774).
 *
 * PURPOSE: Track task outcomes, trust changes, and evolution progress over time.
 * USAGE: Insights, trends, and Phase 3 supporting evidence (where explicitly allowed).
 * NOT FOR: Control decisions, Phase 3 eligibility, or real-time operations.
 *
 * Layering (PRI-753): trajectory.db stores session-evidence/history; state.db
 * stays the governance/task store. The openclaw-plugin re-exports these types
 * via a compatibility shim — do NOT re-copy them elsewhere.
 */

import type { Stage2AssistantTurnSummary } from './runtime/signal-collector/llm-stage.js';

export type CorrectionSampleReviewStatus = 'pending' | 'approved' | 'rejected';
export type CorrectionExportMode = 'raw' | 'redacted';

export interface TrajectoryDataStats {
  dbPath: string;
  dbSizeBytes: number;
  assistantTurns: number;
  userTurns: number;
  toolCalls: number;
  painEvents: number;
  pendingSamples: number;
  approvedSamples: number;
  blobBytes: number;
  lastIngestAt: string | null;
}

export interface TrajectoryAssistantTurnInput {
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  rawText: string;
  sanitizedText: string;
  usageJson: unknown;
  empathySignalJson: unknown;
  stopReason?: string | null;
  thinkingBlocksCount?: number | null;
  createdAt?: string;
}

export interface TrajectoryUserTurnInput {
  sessionId: string;
  turnIndex: number;
  rawText: string;
  correctionDetected: boolean;
  correctionCue?: string | null;
  referencesAssistantTurnId?: number | null;
  createdAt?: string;
}

export interface TrajectoryToolCallInput {
  sessionId: string;
  toolName: string;
  outcome: 'success' | 'failure' | 'blocked';
  durationMs?: number | null;
  exitCode?: number | null;
  errorType?: string | null;
  errorMessage?: string | null;
  paramsJson?: unknown;
  resultPreview?: string | null;
  createdAt?: string;
  /**
   * PD Phase 1.5 (SPEC R9): the host's own turn identifier — the SAME value
   * written to assistant_turns.run_id — so Turn→ToolCall is an exact join.
   * Omitted/undefined stays NULL: decoders never synthesize a turn id, and
   * historical rows are never backfilled by time-proximity guessing.
   */
  turnId?: string | null;
  /** Host-native tool call identifier for exact Pre/Post/correction correlation. */
  toolUseId?: string | null;
  /** Host kind attribution for multi-host trajectory isolation. */
  hostKind?: 'openclaw' | 'codex' | 'workbuddy' | null;
  /** Project directory root captured at tool call time. */
  projectDir?: string | null;
}

export interface TrajectoryPainEventInput {
  sessionId: string;
  source: string;
  score: number;
  reason?: string | null;
  severity?: string | null;
  origin?: string | null;
  confidence?: number | null;
  text?: string;
  createdAt?: string;
  /** PRI-406: Canonical pain identity (e.g. manual_<ts>_<hash> or pain_<ts>_<hash>). */
  canonicalPainId?: string;
  /** PRI-406: Runtime diagnostician task ID linked to this pain event. */
  runtimeTaskId?: string;
  /** PRI-640: Host attribution ('openclaw' | 'codex' | 'workbuddy'); omit for manual/legacy (persists NULL = unknown). */
  hostKind?: 'openclaw' | 'codex' | 'workbuddy';
}

export interface TrajectoryGateBlockInput {
  sessionId?: string | null;
  toolName: string;
  filePath?: string | null;
  reason: string;
  createdAt?: string;
}

type DailyMetricRow = {
  day: string;
  tool_calls: number;
  failures: number;
  user_corrections: number;
};

export interface TrajectoryTrustChangeInput {
  sessionId?: string | null;
  previousScore: number;
  newScore: number;
  delta: number;
  reason: string;
  createdAt?: string;
}

export interface TrajectoryPrincipleEventInput {
  principleId?: string | null;
  eventType: string;
  payload: unknown;
  createdAt?: string;
}

export interface TrajectoryTaskOutcomeInput {
  sessionId: string;
  taskId?: string | null;
  outcome: string;
  summary?: string | null;
  principleIdsJson?: unknown;
  createdAt?: string;
}

export interface TrajectorySessionInput {
  sessionId: string;
  startedAt?: string;
}

// V2: Task kind and priority types for queue schema
export type TaskKind = 'pain_diagnosis' | 'sleep_reflection' | 'model_eval' | 'keyword_optimization';
export type TaskPriority = 'high' | 'medium' | 'low';

// V2: EvolutionTaskInput with all V2 fields
interface EvolutionTaskInputBase {
  taskId: string;
  traceId: string;
  source: string;
  reason?: string | null;
  score?: number;
  status?: string;
  enqueuedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  resolution?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface EvolutionTaskInputV2 extends EvolutionTaskInputBase {
  taskKind?: TaskKind;
  priority?: TaskPriority;
  retryCount?: number;
  maxRetries?: number;
  lastError?: string | null;
  resultRef?: string | null;
}

export type EvolutionTaskInput = EvolutionTaskInputV2;

export interface EvolutionEventInput {
  traceId: string;
  taskId?: string | null;
  stage: string;
  level?: string;
  message: string;
  summary?: string | null;
  metadata?: unknown;
  createdAt?: string;
}

export interface EvolutionTaskRecord {
  id: number;
  taskId: string;
  traceId: string;
  source: string;
  reason: string | null;
  score: number;
  status: string;
  enqueuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
  taskKind: TaskKind | null;
  priority: TaskPriority | null;
  retryCount: number | null;
  maxRetries: number | null;
  lastError: string | null;
  resultRef: string | null;
}

export interface EvolutionEventRecord {
  id: number;
  traceId: string;
  taskId: string | null;
  stage: string;
  level: string;
  message: string;
  summary: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface EvolutionTaskFilters {
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  offset?: number;
}

export interface AssistantTurnRecord {
  id: number;
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  rawText: string;
  sanitizedText: string;
  blobRef: string | null;
  stopReason: string | null;
  thinkingBlocksCount: number | null;
  createdAt: string;
}

export interface CorrectionSampleRecord {
  sampleId: string;
  sessionId: string;
  badAssistantTurnId: number;
  userCorrectionTurnId: number;
  recoveryToolSpanJson: string;
  diffExcerpt: string;
  principleIdsJson: string;
  qualityScore: number;
  reviewStatus: CorrectionSampleReviewStatus;
  exportMode: CorrectionExportMode;
  createdAt: string;
  updatedAt: string;
}

export interface TrajectoryExportResult {
  filePath: string;
  count: number;
  mode?: CorrectionExportMode;
}

export interface TrajectoryDatabaseOptions {
  workspaceDir: string;
  blobInlineThresholdBytes?: number;
  busyTimeoutMs?: number;
  orphanBlobGraceDays?: number;
  /** Allow this low-level store constructor to create a missing trajectory.db. Audited runtime entry points pass false. */
  bootstrapIfMissing?: boolean;
}

/**
 * Raw row from tool_calls for RuleContext v2 history assembly.
 * Fields are raw strings from SQLite — the assembler validates them as unknown.
 */
export interface RuleHostContextRow {
  readonly id: number;
  readonly toolName: string;
  readonly outcome: string;
  readonly paramsJson: string;
  /** Host-runtime-internal physical call id used only to derive relational identity evidence; never exposed to RuleCode. */
  readonly toolUseId?: string;
}

/** A single tool call selected by an Owner as labelled RuleHost evidence. */
export interface RuleHostEvidenceRow extends RuleHostContextRow {
  readonly sessionId: string;
}

/**
 * Result of getRuleHostContextRows: FIFO-ordered rows + truncated flag.
 * truncated=true when more than `limit` rows existed (limit+1 read trick).
 */
export interface RuleHostContextResult {
  readonly rows: readonly RuleHostContextRow[];
  readonly truncated: boolean;
}

export type { DailyMetricRow };

// ── PRI-788 G2: Stage2 待确认信号持久队列（signal_confirmations） ────────────

export type SignalConfirmationStatus = 'pending' | 'confirmed' | 'rejected' | 'abandoned';

/** 入队载荷（id 由 store 派生：sha256(sessionId:userTurnRowid) 前 12 位）。 */
export interface SignalConfirmationInput {
  readonly sessionId: string;
  /** Stage1 写入 user_turns 返回的 rowid（G1 回写寻址键；UNIQUE 幂等）。 */
  readonly userTurnRowid: number;
  /** 与 realtime 路径一致的 occurrence 身份（ADR-0020 §11.4，批量确认复现同一 canonical pain）。 */
  readonly occurrenceId: string;
  readonly excerpt: string;
  /**
   * Stage1 命中词（JSON 落库）。PRI-2053 归因不变量：只携带 Stage1 快照判定为
   * `correction` 类别的命中词。Stage2 确认「整条消息是纠正」不改变每个命中词
   * 当时的类别，因此 empathy 命中词不得作为纠正词证据持久化。
   */
  readonly terms: readonly string[];
  /** Stage1 建议类别：correction | empathy。 */
  readonly suggestedType: string;
  readonly createdAt: string;
  /**
   * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.3 — detection-time
   * snapshot. Batch confirmation must decide from these values, not from a
   * conversation that may have moved on since enqueue.
   *
   * All are optional so legacy callers keep working; absent means UNKNOWN,
   * never "zero turns".
   */
  readonly referencesAssistantTurnId?: number | null;
  /** Assistant turns that existed before this user turn at detection time. */
  readonly priorAssistantTurnCount?: number | null;
  /** True when `priorAssistantTurnCount` was actually measured at enqueue. */
  readonly assistantTurnCountKnown?: boolean;
  /**
   * Bounded, already-sanitized assistant-turn summaries captured at detection
   * time (oldest → newest). This is the minimum context the Stage-2 batch
   * classifier needs; the full conversation is never copied.
   */
  readonly recentAssistantTurns?: readonly Stage2AssistantTurnSummary[];
  readonly snapshotCapturedAt?: string;
  /** Version tag for the snapshot semantics (e.g. `stage2-snapshot-v1`). */
  readonly contextVersion?: string;
}

/** signal_confirmations 行（camelCase 投影）。 */
export interface SignalConfirmationRow {
  readonly id: string;
  readonly sessionId: string;
  readonly userTurnRowid: number;
  readonly occurrenceId: string;
  readonly excerpt: string;
  /** 纠正词归因证据（语义与验证状态见 termsVerified）。 */
  readonly terms: readonly string[];
  /**
   * PRI-2053 归因证据是否可信：
   * - `true`  → `terms` 是 enqueue 时按 Stage1 快照筛出的 correction 类命中词，
   *   可直接用作纠正词证据（correction_cue / TP / FP）；
   * - `false` → 旧格式队列项（terms_json 只存原始命中词，没有当时的类别快照），
   *   归因不可恢复。消费者必须保守降级：不得把其中任何词当作纠正词证据，
   *   只能保留消息级纠正事实（rc-9，降级可见）。
   */
  readonly termsVerified: boolean;
  readonly suggestedType: string;
  readonly status: SignalConfirmationStatus;
  readonly attempts: number;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolution: string | null;
  /**
   * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.3 — detection-time
   * snapshot. `null` means UNKNOWN (legacy row); it is never coerced to 0.
   */
  readonly referencesAssistantTurnId: number | null;
  readonly priorAssistantTurnCount: number | null;
  readonly assistantTurnCountKnown: boolean;
  readonly recentAssistantTurns: readonly Stage2AssistantTurnSummary[];
  readonly snapshotCapturedAt: string | null;
  readonly contextVersion: string | null;
}
