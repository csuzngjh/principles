import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StoreEventEmitter, type TelemetryEvent } from '@principles/core/runtime';

/**
 * PRI-634 A3 — workspace-scoped durable observability for critical runner
 * telemetry (host-neutral; PRI-624 Slice C final integration).
 *
 * 背景：`StoreEventEmitter`（进程内单例）生产装配零订阅者、零持久化 ——
 * 关键 runner 事件发射即丢，事故（如
 * 48371236 链）无法从日志取证。
 *
 * 为什么不是「给全局 storeEmitter 挂落盘订阅者」：singleton 的 telemetry
 * payload 不含 workspaceDir，multi-workspace 进程下全局订阅者无法判断事件
 * 归属，会重演 SystemLogger PRI-504 修过的 cross-workspace log leakage
 * （ERR-092）。正确粒度是 **workspace-scoped**：本 emitter 在 consumer
 * cycle 的 per-wake 装配处构造，只经手本 workspace runner 发出的事件。
 *
 * 持久化策略：**allowlist**，只落盘 critical events（与 telemetry-event
 * schema 枚举同源），不做全量 telemetry 无差别写盘（日志量 + 隐私审计面
 * 无谓扩大）：
 *   - evaluator_prompt_code_artifact_ignored
 *   - evaluator_rule_assembly_failed
 *   - artificer_blocked_on_owner_evidence（PRI-982 / SPEC-PD-IAER-001
 *     FR-04：consumer evidence preflight 把任务原子转入 needs_human_review
 *     时的 Owner 恢复证据 — 稳定 reasonCode + nextAction + reviewPersisted。
 *     必须 crash 前落盘：进程内 storeEmitter
 *     生产装配零订阅者，事件丢失会让 NHR 任务变成「为什么被挡」的无头案
 *     （EP002-R3 类）。注意 readiness_checked 刻意不入列：它对每个 gate
 *     verdict 都发（含 ready），落盘会形成高频第二日志；blocked 才是
 *     Owner 必须能事后取证的判定点）
 *   - reuse_gate_triggered（PRI-939 Option A：Reuse Review Gate 挂起观察，
 *     Owner 复用闭环的入口证据）
 *   - reuse_evaluation_unavailable（PRI-939 Option A：语义评估降级信号 —
 *     Rule 4 降级放行 CREATE 时 Owner 必须能事后取证「复用保护为何没拦」。
 *     注意 reuse_evaluation_recommended 刻意不入列：recommended 已由
 *     candidateOutcomes / reuseEvidence 持久承载，落盘会形成第二决策日志）
 *   - diag_router_trusted_context_unavailable / replay_review_source_invalid
 *     （PRI-1146 P1-01：低频 skip/degradation 取证 — 前者记录 ledger 不可证明
 *     时 canonical association 为何保持 unresolved，后者是 replay review skip
 *     的唯一持久记录；见 Set 内注释）
 *   - diag_rootcause_intent_doc_template_only / diag_rootcause_intent_doc_read_failed
 *     （PRI-1287：Intent 链降级到 not_configured 的唯一可取证记录 — 无快照时
 *     relevance 恒为 not_configured；reason 区分「标题从未被识别」与「模板未
 *     填写」，两者需要完全相反的 Owner 动作）
 *   - evaluator_prompt_size（pipeline-prompt-capacity：评审提示词离有效上限
 *     多近、上限来自哪里；每次评审运行一行，容量失败前即可事后取证）
 *
 * 落点 `<workspaceDir>/.pd/telemetry/critical-events.jsonl`（JSONL，一行一
 * 事件，含完整 TelemetryEvent）。同步 append：事件量小（allowlist 限流），
 * 换取 crash 前落盘的 durable 语义。写失败绝不影响 runner —— 降级为
 * `onPersistFailure` 回调（宿主注入的结构化告警口；OpenClaw 是
 * SystemLogger，Service-Host 派生的 workspace worker 是自己的事件口）。
 */
const CRITICAL_EVENT_ALLOWLIST: ReadonlySet<string> = new Set([
  'evaluator_prompt_code_artifact_ignored',
  'evaluator_rule_assembly_failed',
  // PRI-982 (SPEC-PD-IAER-001 FR-04): Owner-recovery evidence for a task the
  // consumer evidence preflight just blocked into needs_human_review — stable
  // reasonCode + nextAction must survive a crash (EP002-R3 class;
  // justification in the header comment).
  'artificer_blocked_on_owner_evidence',
  'reuse_gate_triggered',
  'reuse_evaluation_unavailable',
  // PRI-1146 (P1-01 / rc-9): typed-unavailable diagnosis runs and replay-review
  // skips must be reconstructable after the fact. Both are low-frequency skip/
  // degradation evidence: the router event records WHY canonical associations
  // stayed unresolved when the ledger was unprovable (the receipt is the
  // primary proof; this line survives even if the artifact write later fails),
  // and the replay event records WHY a pending candidate was not reuse-reviewed
  // (its only durable record — the candidate row itself carries no skip reason).
  'diag_router_trusted_context_unavailable',
  'replay_review_source_invalid',
  // PRI-1287 (rc-9): the Intent chain's degradation evidence. Stage A has been
  // emitting these since #2663, but production runners ride the unsubscribed
  // storeEmitter singleton and the events were absent from this allowlist — an
  // emitted degradation and a silent one looked identical to the Owner. That is
  // how an entire Intent chain could degrade to `not_configured` for weeks
  // (found by PRI-1284) with nothing to inspect afterwards. Low frequency: at
  // most one line per diagnosis that could not anchor, plus its reason
  // (`no_parsed_section` vs `placeholder_only`) and nextAction.
  'diag_rootcause_intent_doc_template_only',
  'diag_rootcause_intent_doc_read_failed',
  // pipeline-prompt-capacity (Requirement 5): how close the evaluator prompt
  // was to its Effective_Cap and where that cap came from, visible BEFORE a
  // capacity failure (a `prompt_too_large` failure also leaves the sizes here).
  // Low frequency: one small bounded line (~6 scalar fields) per evaluator run
  // attempt; evaluator tasks are rare and each attempt costs a model call.
  'evaluator_prompt_size',
]);

export type WorkspaceTelemetryPersistFailureSink = (detailJson: string) => void;

export class WorkspaceTelemetryEmitter extends StoreEventEmitter {
  private readonly sinkFilePath: string;

  private readonly onPersistFailure: WorkspaceTelemetryPersistFailureSink;

  constructor(
    private readonly upstream: StoreEventEmitter,
    workspaceDir: string,
    onPersistFailure: WorkspaceTelemetryPersistFailureSink,
  ) {
    super();
    this.onPersistFailure = onPersistFailure;
    this.sinkFilePath = join(workspaceDir, '.pd', 'telemetry', 'critical-events.jsonl');
  }

  /**
   * Validate + persist (allowlist) + forward upstream. Never throws —
   * persistence errors degrade to the injected failure sink (the upstream
   * emit semantics are preserved unchanged).
   */
  emitTelemetry(event: TelemetryEvent): true {
    if (CRITICAL_EVENT_ALLOWLIST.has(event.eventType) ||
      (event.eventType === 'runtime_invocation_succeeded' || event.eventType === 'runtime_invocation_failed') && event.payload.runtimeProfileFailover === true) {
      this.persist(event);
    }
    return this.upstream.emitTelemetry(event);
  }

  private persist(event: TelemetryEvent): void {
    try {
      mkdirSync(dirname(this.sinkFilePath), { recursive: true });
      appendFileSync(this.sinkFilePath, `${JSON.stringify(event)}\n`, 'utf8');
    } catch (err) {
      // Non-fatal by contract: losing a telemetry line must never break the
      // runner. Surface once per occurrence through the injected host sink.
      this.onPersistFailure(JSON.stringify({
        eventType: event.eventType,
        sinkFilePath: this.sinkFilePath,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }
}
