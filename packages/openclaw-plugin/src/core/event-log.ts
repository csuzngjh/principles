
import * as fs from 'fs';
import * as path from 'path';
import { INTERVENTION_SHORT_SOURCE_RETENTION_DAYS } from '@principles/core/runtime/receipt-coverage';
import { validateAdaptiveDeliveryRecord, type AdaptiveDeliveryRecord } from '@principles/core/runtime/adaptive-delivery-record';
import { guardWorkspaceLeak } from '@principles/core/runtime/store/workspace-leak-guard';
import type {
  EventLogEntry,
  EventType,
  EventCategory,
  ToolCallEventData,
  PainSignalEventData,
  GovernanceActionEventData,
  HookExecutionEventData,
  GateBlockEventData,
  RuleEnforcedEventData,
  RuleHostEvaluatedEventData,
  RuleHostBlockedEventData,
  RuleHostRequireApprovalEventData,
  RuleHostAutoCorrectProposedEventData,
  RuleHostAutoCorrectAppliedEventData,
  RuntimePromptActivationsInjectedEventData,
  PromptPresenceObservedEventData,
  RuleHostUnhealthyEventData,
  RuleHostSkippedEventData,
  TrajectoryObservabilityFailureEventData,
} from '@principles/core/runtime/types/event-types';
import type { PluginLogger } from '../openclaw-sdk.js';
import { redactTelemetryString } from '@principles/core/runtime/feedback/redact-sensitive';

const EVENT_LOG_RETENTION_DAYS = INTERVENTION_SHORT_SOURCE_RETENTION_DAYS;

export class EventLog {
  private readonly logsDir: string;
  private readonly logger?: PluginLogger;

  private eventBuffer: EventLogEntry[] = [];
  private readonly maxBufferSize = 20;
  private readonly flushIntervalMs = 30000;
  private flushTimer?: ReturnType<typeof setInterval>;

  private currentEventsFile: string | undefined;
  private currentDate: string | undefined;

  constructor(stateDir: string, logger?: PluginLogger) {
    // Guard against mock-leak state paths (e.g. '/fake/state') that pollute
    // filesystem root on Windows. See workspace-leak-guard.ts.
    const safeStateDir = guardWorkspaceLeak(stateDir);
    this.logsDir = path.join(safeStateDir, 'logs');
    if (!fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }

    this.logger = logger;

    this.startFlushTimer();
  }

  private getEventsFile(date: string): string {
    return path.join(this.logsDir, `events_${date}.jsonl`);
  }

  private getTodayStr(): string {
    return new Date().toISOString().split('T')[0] ?? '';
  }

  private ensureEventsFile(): string {
    const today = this.getTodayStr();
    if (this.currentDate !== today || !this.currentEventsFile) {
      this.currentDate = today;
      this.currentEventsFile = this.getEventsFile(today);
      this.cleanupOldEventFiles(today);
    }
    return this.currentEventsFile;
  }

  private cleanupOldEventFiles(_today: string): void {
    if (EVENT_LOG_RETENTION_DAYS <= 0) return;

    try {
      const cutoffMs = Date.now() - EVENT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const files = fs.readdirSync(this.logsDir);

      for (const file of files) {
        if (!file.startsWith('events_') || !file.endsWith('.jsonl')) continue;

        const filePath = path.join(this.logsDir, file);
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(filePath);
        }
      }
    } catch (err) {
      this.logger?.debug?.(`[PD] Event file cleanup failed (non-blocking): ${String(err)}`);
    }
  }
  
  recordToolCall(sessionId: string | undefined, data: ToolCallEventData): void {
    const category = data.error || (data.exitCode !== undefined && data.exitCode !== 0) ? 'failure' : 'success';
    this.record('tool_call', category, sessionId, data);
  }
  
  recordPainSignal(sessionId: string | undefined, data: PainSignalEventData): void {
    this.record('pain_signal', 'detected', sessionId, data);
  }

  recordGovernanceAction(data: GovernanceActionEventData, opts?: { flushImmediately?: boolean }): void {
    this.record('governance_action', 'approved', undefined, data);
    if (opts?.flushImmediately) {
      this.flushEvents();
    }
  }
  
  recordHookExecution(data: HookExecutionEventData, opts?: { flushImmediately?: boolean }): void {
    const category = data.error ? 'failure' : 'success';
    this.record('hook_execution', category, undefined, data);
    if (opts?.flushImmediately) {
      this.flushEvents();
    }
  }

  /** Durable invocation journal in the existing raw stream, separate from hook success statistics. */
  recordAdaptiveDelivery(sessionId: string | undefined, data: AdaptiveDeliveryRecord): void {
    const validation = validateAdaptiveDeliveryRecord(data);
    if (!validation.ok) throw new Error(`Invalid adaptive delivery record: ${validation.errors.join('; ')}`);
    // A closed/reconciled record is a journal fact, never a delivery success category.
    this.record('adaptive_delivery', 'written', sessionId, data);
    this.flushEvents();
  }
  
  recordGateBlock(sessionId: string | undefined, data: GateBlockEventData): void {
    this.record('gate_block', 'blocked', sessionId, data);
  }

  recordRuleEnforced(data: RuleEnforcedEventData): void {
    this.record('rule_enforced', 'matched', undefined, data);
  }

  recordRuleHostEvaluated(data: RuleHostEvaluatedEventData): void {
    this.record('rulehost_evaluated', 'evaluated', undefined, data);
  }

  recordRuleHostBlocked(data: RuleHostBlockedEventData): void {
    this.record('rulehost_blocked', 'blocked', undefined, data);
  }

  recordRuleHostRequireApproval(data: RuleHostRequireApprovalEventData): void {
    this.record('rulehost_requireApproval', 'requireApproval', undefined, data);
  }

  recordRuleHostAutoCorrectProposed(data: RuleHostAutoCorrectProposedEventData): void {
    this.record('rulehost_auto_correct_proposed', 'auto_correct', undefined, data);
  }

  recordRuleHostAutoCorrectApplied(data: RuleHostAutoCorrectAppliedEventData): void {
    this.record('rulehost_auto_correct_applied', 'auto_correct', undefined, data);
  }

  recordRuntimeActivationsInjected(data: RuntimePromptActivationsInjectedEventData): void {
    this.record('runtime_v2_prompt_activations_injected', 'injected', data.sessionId, data);
    // Flush immediately so fast exits/restarts do not drop injection provenance
    // required by idle-turn audits (SPEC-PD-EVIDENCE-RECOVERY-001 FR-05).
    this.flushEvents();
  }

  /**
   * PRI-1150: fact-only post-assembly presence observation (PD-self Path A).
   * Boundary is fixed at post_assembly_system_prompt_via_llm_input; this event
   * never asserts the actual request, delivery, adherence or D/confirmed.
   * Data carries no body text — containment facts only.
   *
   * PRI-1152: written at record time, like recordAdaptiveDelivery. A one-shot
   * host exits on its own before the unref'd flush timer fires and nothing
   * flushes the buffer at exit, so a buffered observation would be lost. A
   * failed write keeps the usual flushEvents semantics (logged, stays buffered).
   */
  recordPromptPresenceObserved(data: PromptPresenceObservedEventData): void {
    this.record('runtime_v2_prompt_presence_observed', 'injected', data.sessionId, data);
    this.flushEvents();
  }

  /**
   * PRI-437: Record that an approved rule failed to compile or load.
   *
   * This is NOT just a logger.warn — the unhealthy state is persisted to EventLog
   * so it's visible to CLI (pd runtime health) and Console API.
   *
   * ERR-002: degradation includes a reason and nextAction (not silent).
   */
  recordRuleHostUnhealthy(data: RuleHostUnhealthyEventData): void {
    this.record('rulehost_unhealthy', 'failure', undefined, data);
  }

  /**
   * PRI-491: Record that an active activation was skipped at load time for a
   * structured reason (flag-off v2, unsupported action, unsupported context
   * version, missing target_ref). Unlike rulehost_unhealthy (compile/load
   * failures), these are configuration/flag issues — the RuleCode itself may
   * be valid, but the runtime chose not to execute it.
   *
   * ERR-002: degradation/suspension includes reason + nextAction (rc-9).
   */
  recordRuleHostSkipped(data: RuleHostSkippedEventData): void {
    this.record('rulehost_skipped', 'failure', undefined, data);
  }

  /**
   * PRI-647: trajectory observability side-channel failed (closed/disposed
   * SQLite connection) while the prompt build continued (fail-open). Recorded
   * as a structured event so the unavailable state stays observable via the
   * existing events read model — never logged silently.
   */
  recordTrajectoryObservabilityFailure(data: TrajectoryObservabilityFailureEventData): void {
    this.record('trajectory_observability_failure', 'failure', data.sessionId, data);
  }

  /**
   * Redact telemetry-sensitive string values in event data before persistence.
   * Applies redactTelemetryString to known high-risk fields (filePath, command,
   * reason, args, new_string, old_string, text, paramsSummary values) and to all
   * string values in tool_call/rulehost_* data as a safety net.
   *
   * ERR-002: never throws; returns data unchanged on error.
   * ERR-045/046: covers composite command strings, Authorization headers, env vars.
   */
  private redactEventData(
    type: EventType,
    data: Record<string, unknown>
  ): Record<string, unknown> {
    try {
      // Known high-risk event types — telemetry that carries tool commands / paths
      const telemetryTypes: Set<EventType> = new Set([
        'tool_call',
        'rulehost_evaluated',
        'rulehost_blocked',
        'rulehost_requireApproval',
        'rulehost_auto_correct_proposed',
        'rulehost_auto_correct_applied',
        'rulehost_skipped',
        'trajectory_observability_failure',
        'rule_enforced',
        'hook_execution',
        'gate_block',
        'gate_bypass',
      ]);

      if (!telemetryTypes.has(type)) return data;

      const redacted: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'string') {
          redacted[key] = redactTelemetryString(value);
        } else if (Array.isArray(value)) {
          // Recurse into arrays (e.g. correctedFields with original/applied)
          redacted[key] = value.map((item: unknown) => {
            if (typeof item === 'string') {
              return redactTelemetryString(item);
            }
            if (typeof item === 'object' && item !== null) {
              const nested: Record<string, unknown> = {};
              for (const [nk, nv] of Object.entries(item as Record<string, unknown>)) {
                nested[nk] = typeof nv === 'string' ? redactTelemetryString(nv) : nv;
              }
              return nested;
            }
            return item;
          });
        } else if (typeof value === 'object' && value !== null) {
          // Recurse one level for nested objects (e.g. paramsSummary)
          const nested: Record<string, unknown> = {};
          for (const [nk, nv] of Object.entries(value as Record<string, unknown>)) {
            if (typeof nv === 'string') {
              nested[nk] = redactTelemetryString(nv);
            } else {
              nested[nk] = nv;
            }
          }
          redacted[key] = nested;
        } else {
          redacted[key] = value;
        }
      }
      return redacted;
    } catch (e) {
      // ERR-002: fail safe — never write raw payload on redaction failure.
      // Return a masked payload with context so downstream knows what happened.
      const errStr = e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200);
      const masked: Record<string, unknown> = {
        redactionFailure: true,
        redactionStatus: 'failed',
        'redaction.status': 'failed',
        redactionReason: errStr || 'unknown error',
        redactionDataDropped: true,
        originalType: type,
        originalSessionId: data.sessionId ?? null,
      };
      return masked;
    }
  }

  private record(
    type: EventType, 
    category: EventCategory, 
    sessionId: string | undefined, 
    data: object
  ): void {
    const now = new Date();
    const date = this.formatDate(now);
    
    const redactedData = this.redactEventData(type, data as Record<string, unknown>);
    
    const entry: EventLogEntry = {
      ts: now.toISOString(),
      date,
      type,
      category,
      sessionId,
      data: redactedData,
    };
    
    this.eventBuffer.push(entry);
    
    if (this.eventBuffer.length >= this.maxBufferSize) {
      this.flushEvents();
    }
  }

  private formatDate(date: Date): string {
    return date.toISOString().split('T')[0] ?? '';
  }

  private startFlushTimer(): void {
    this.flushTimer = setInterval(() => this.flush(), this.flushIntervalMs);
    this.flushTimer.unref();
  }

  flush(): void {
    this.flushEvents();
  }

  getBufferedEvents(): EventLogEntry[] {
    return this.eventBuffer.map((entry) => ({ ...entry, data: { ...entry.data } }));
  }

  private flushEvents(): void {
    if (this.eventBuffer.length === 0) return;

    const eventsFile = this.ensureEventsFile();
    const lines = this.eventBuffer.map(e => JSON.stringify(e)).join('\n') + '\n';
    try {
      fs.appendFileSync(eventsFile, lines, 'utf-8');
      this.eventBuffer = [];
    } catch (e) {
      if (this.logger) this.logger.error(`[PD] Failed to flush events: ${String(e)}`);
    }
  }

  dispose(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flush();
  }
}

export class EventLogService {
  private static readonly instances: Map<string, EventLog> = new Map();
  
  static get(stateDir: string, logger?: PluginLogger): EventLog {
    let instance = this.instances.get(stateDir);
    if (!instance) {
      instance = new EventLog(stateDir, logger);
      this.instances.set(stateDir, instance);
    }
    return instance;
  }
  
  static flushAll(): void {
    for (const instance of this.instances.values()) {
      instance.flush();
    }
  }

  static disposeAll(): void {
    for (const instance of this.instances.values()) {
      instance.dispose();
    }
    this.instances.clear();
  }
}
