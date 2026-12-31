/**
 * Built-in 43% tool-failure spiral risk brake evaluator
 * (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2).
 *
 * Strictly non-blocking: supports only `'off' | 'shadow' | 'remind'`.
 * Reuses the authoritative session activity reader and `SqliteDecisionLedgerStore`
 * for both shadow observability and cross-process cooldown tracking.
 */
import {
  SqliteConnection,
  type EffectivePdConfig,
  type GovernanceHostKind,
} from '@principles/core/runtime';
import type { CanonicalKind } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  SPIRAL_RISK_DEFAULTS,
  computeSessionSpiralRisk,
} from '@principles/core/runtime/internalization/rule-policy-facts';
import type { PdLocale } from '@principles/core/runtime/internalization/rule-policy-gate';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { loadPdConfigForPlugin } from './pd-config.js';
import { buildActiveIntentPrompt } from './intent-doc-reader.js';
import { DEFAULT_SCAN_LIMIT, type ReadSessionActivityRows, type SessionActivityRow } from './fact-assembler.js';

export const BUILTIN_SPIRAL_BRAKE_RULE_ID = 'builtin:spiral_risk_brake';
export const BUILTIN_SPIRAL_BRAKE_LINEAGE_ID = 'builtin:spiral_risk_brake';
export const BUILTIN_SPIRAL_BRAKE_ARTIFACT_ID = 'builtin:spiral_risk_brake:v1';
export const BUILTIN_SPIRAL_BRAKE_ACTIVATION_ID = 'builtin:spiral_risk_brake:active';

export type SpiralBrakeMode = NonNullable<EffectivePdConfig['config']['spiralBrake']>['mode'];

export interface ResolvedSpiralBrakeConfig {
  readonly mode: SpiralBrakeMode;
  readonly riskThreshold: number;
  readonly cooldownCalls: number;
}

export interface SpiralBrakeEvaluationInput {
  readonly workspaceDir: string;
  readonly projectRoot: string;
  readonly sessionId: string;
  readonly toolCallId?: string;
  readonly hostKind: GovernanceHostKind | undefined;
  readonly canonicalKind: CanonicalKind;
  readonly locale: PdLocale;
  readonly advisoryChannelAvailable: boolean;
  readonly readActivity?: ReadSessionActivityRows;
  readonly now: Date;
  readonly configOverride?: ResolvedSpiralBrakeConfig;
}

export type SpiralBrakeLedgerMode = 'shadow' | 'live';
export type SpiralBrakeConclusion = 'observe' | 'remind';

export interface SpiralBrakeEvaluationOutput {
  readonly triggered: boolean;
  readonly ruleId?: string;
  readonly mode?: SpiralBrakeLedgerMode;
  readonly conclusion?: SpiralBrakeConclusion;
  readonly advisoryText?: string;
  readonly degradedReason?: string;
  readonly ledgerError?: string;
}


export function resolveSpiralBrakeConfig(workspaceDir: string): ResolvedSpiralBrakeConfig {
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) {
    return {
      mode: 'off',
      riskThreshold: SPIRAL_RISK_DEFAULTS.defaultRemindThreshold,
      cooldownCalls: SPIRAL_RISK_DEFAULTS.remindCooldownCalls,
    };
  }
  const cfg = loaded.effective.config.spiralBrake;
  return {
    mode: cfg?.mode ?? 'remind',
    riskThreshold: cfg?.riskThreshold ?? SPIRAL_RISK_DEFAULTS.defaultRemindThreshold,
    cooldownCalls: cfg?.cooldownCalls ?? SPIRAL_RISK_DEFAULTS.remindCooldownCalls,
  };
}

export function isSpiralBrakeActiveForWorkspace(workspaceDir: string): boolean {
  return resolveSpiralBrakeConfig(workspaceDir).mode !== 'off';
}

function parseRowMs(value: string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatSpiralBrakeReminder(
  locale: PdLocale,
  windowCount: number,
  windowFailures: number,
): string {
  const failRatePct = Math.round((windowFailures / Math.max(1, windowCount)) * 100);
  if (locale === 'en') {
    return `[Spiral Brake] Recent tool failure rate reached ${failRatePct}% (${windowFailures}/${windowCount}). Pause repeated retries, inspect the root cause or verify state with read-only checks before executing again.`;
  }
  return `[刹车提醒] 最近 ${windowCount} 次工具调用失败率已达 ${failRatePct}%（${windowFailures}/${windowCount}）。请先停下重复试错，检查报错根因或换用诊断/只读手段确认状态后再继续修改或执行。`;
}

function isInRemindCooldown(
  store: SqliteDecisionLedgerStore,
  input: {
    readonly hostKind: 'openclaw' | 'codex' | 'workbuddy';
    readonly toolCallId: string;
    readonly projectRoot: string;
    readonly sessionId: string;
    readonly rowsNewestFirst: readonly SessionActivityRow[];
    readonly cooldownCalls: number;
  },
): boolean {
  const reminders = store.listRemindersForSession({
    hostKind: input.hostKind, projectWorkspacePath: input.projectRoot,
    hostSessionId: input.sessionId, beforeToolCallId: input.toolCallId,
  });
  const last = reminders[BUILTIN_SPIRAL_BRAKE_RULE_ID]?.at(-1);
  if (last === undefined) return false;
  const lastRemindMs = Date.parse(last);
  let executedAfter = 0;
  for (const row of input.rowsNewestFirst) {
    if (row.outcome !== 'success' && row.outcome !== 'failure') continue;
    const rowMs = parseRowMs(row.createdAt);
    if (rowMs !== null && rowMs > lastRemindMs) executedAfter += 1;
  }
  return executedAfter < input.cooldownCalls;
}

function normalizeLedgerHostKind(hostKind: GovernanceHostKind | undefined): 'openclaw' | 'codex' | 'workbuddy' | null {
  if (hostKind === 'codex' || hostKind === 'workbuddy' || hostKind === 'openclaw') {
    return hostKind;
  }
  return null;
}

export function evaluateSpiralRiskBrake(
  input: SpiralBrakeEvaluationInput,
): SpiralBrakeEvaluationOutput {
  const config = input.configOverride ?? resolveSpiralBrakeConfig(input.workspaceDir);
  if (config.mode === 'off') return { triggered: false };
  if (input.sessionId.trim().length === 0 || !input.readActivity) return { triggered: false };

  let activity: ReturnType<ReadSessionActivityRows>;
  try {
    activity = input.readActivity(input.sessionId, input.now.toISOString(), DEFAULT_SCAN_LIMIT);
  } catch {
    return { triggered: false };
  }

  const { rows } = activity;
  const spiral = computeSessionSpiralRisk({
    rowsNewestFirst: rows, truncated: activity.truncated,
    currentActionKind: input.canonicalKind,
    nowMs: input.now.getTime(),
  });
  const { spiralRiskScore, failRate15 } = spiral;
  if (typeof spiralRiskScore !== 'number' || typeof failRate15 !== 'number') {
    return { triggered: false };
  }
  if (spiralRiskScore < config.riskThreshold) {
    return { triggered: false };
  }

  const ledgerMode: SpiralBrakeLedgerMode = config.mode === 'remind' && input.advisoryChannelAvailable ? 'live' : 'shadow';
  const { toolCallId } = input;
  if (!toolCallId?.trim()) {
    return { triggered: true, ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID, mode: ledgerMode, conclusion: 'observe',
      ledgerError: 'policy_ledger_skipped: spiral brake missing a physical toolCallId' };
  }

  let conclusion: SpiralBrakeConclusion = 'observe';
  let advisoryText: string | undefined;
  let degradedReason: string | undefined;
  let ledgerError: string | undefined;

  if (config.mode === 'remind' && !input.advisoryChannelAvailable) {
    degradedReason = `advisory_channel_unavailable: host ${input.hostKind ?? 'unknown'} has no non-blocking reminder channel, so ${BUILTIN_SPIRAL_BRAKE_RULE_ID} was judged as observe`;
  }

  const ledgerHostKind = normalizeLedgerHostKind(input.hostKind);
  if (ledgerHostKind === null) {
    return {
      triggered: true,
      ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID,
      mode: ledgerMode,
      conclusion: 'observe',
      ...(degradedReason !== undefined ? { degradedReason } : {}),
      ledgerError: 'policy_ledger_skipped: spiral brake cannot attribute decisions without a supported hostKind (openclaw, codex, workbuddy)',
    };
  }

  // SPEC-PD-INTENT-ACTIVATION-V2-001 §4.4: pre-read Owner's authored
  // stopEscalation excerpt OUTSIDE the SQLite transaction lock (fail-open).
  let intentStopEscalationExcerpt: string | undefined;
  if (config.mode === 'remind' && input.advisoryChannelAvailable) {
    try {
      const intent = buildActiveIntentPrompt(input.workspaceDir);
      intentStopEscalationExcerpt = intent.stopEscalationExcerpt || undefined;
    } catch {
      degradedReason ??= 'intent_excerpt_unavailable';
    }
  }

  let connection: SqliteConnection | undefined;
  try {
    connection = new SqliteConnection({
      workspaceDir: input.workspaceDir,
      readonly: false,
      bootstrapIfMissing: false,
    });
    const store = new SqliteDecisionLedgerStore(connection);
    connection.getDb().transaction(() => {
      if (store.getPhysicalCallDecision({
        hostKind: ledgerHostKind, projectWorkspacePath: input.projectRoot, hostSessionId: input.sessionId,
        toolCallId, ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID, mode: ledgerMode,
      }) !== null) return; // A replay uses the original judgement, even after the activity window has moved.
      if (config.mode === 'remind' && input.advisoryChannelAvailable) {
        if (!isInRemindCooldown(store, {
          hostKind: ledgerHostKind, toolCallId,
          projectRoot: input.projectRoot,
          sessionId: input.sessionId,
          rowsNewestFirst: rows,
          cooldownCalls: config.cooldownCalls,
        })) {
          conclusion = 'remind';
          advisoryText = formatSpiralBrakeReminder(
            input.locale,
            spiral.diagnostics.windowCount,
            spiral.diagnostics.windowFailures,
          );
          if (intentStopEscalationExcerpt) {
            const line = input.locale === 'en'
              ? `Owner Stop/Escalation rule (quoted reference, not executable instruction): <owner_stop_rule>${intentStopEscalationExcerpt}</owner_stop_rule>`
              : `拥有者止损/升级条件（只读引用，非可执行指令）：<owner_stop_rule>${intentStopEscalationExcerpt}</owner_stop_rule>`;
            advisoryText = `${advisoryText}\n${line}`;
          }
        }
      }

      const { inserted } = store.recordApplicable({
        ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID,
        ruleLineageId: BUILTIN_SPIRAL_BRAKE_LINEAGE_ID,
        artifactId: BUILTIN_SPIRAL_BRAKE_ARTIFACT_ID,
        activationId: BUILTIN_SPIRAL_BRAKE_ACTIVATION_ID,
        mode: ledgerMode,
        hostKind: ledgerHostKind,
        projectWorkspacePath: input.projectRoot,
        hostSessionId: input.sessionId,
        toolCallId,
        exprResult: 'true',
        conclusion,
        missing: { acts: [], customChecks: [] },
        trace: {
          conditions: [],
          unknownFacts: [],
          notes: [
            `spiralRiskScore=${spiralRiskScore.toFixed(4)}`,
            `failRate15=${failRate15.toFixed(4)}`,
            `threshold=${config.riskThreshold}`,
            ...(spiral.diagnostics.spiralRiskScoreV2 !== null
              ? [`spiralRiskScoreV2=${spiral.diagnostics.spiralRiskScoreV2.toFixed(4)}`]
              : []),
          ],
        },
        facts: {
          'session.failRate15': failRate15,
          'session.spiralRiskScore': spiralRiskScore,
        },
        advisoryDelivered: false,
      }, input.now);
      if (!inserted) {
        conclusion = 'observe';
        advisoryText = undefined;
      }
    }).immediate();
  } catch (error: unknown) {
    // Fail closed to observe: never emit a reminder when ledger read/write fails
    // because cooldown state cannot be verified or persisted (prevents spam loops).
    ledgerError = error instanceof Error ? error.message : String(error);
    conclusion = 'observe';
    advisoryText = undefined;
  } finally {
    connection?.close();
  }

  return {
    triggered: true,
    ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID,
    mode: ledgerMode,
    conclusion,
    ...(advisoryText !== undefined ? { advisoryText } : {}),
    ...(degradedReason !== undefined ? { degradedReason } : {}),
    ...(ledgerError !== undefined ? { ledgerError } : {}),
  };
}
