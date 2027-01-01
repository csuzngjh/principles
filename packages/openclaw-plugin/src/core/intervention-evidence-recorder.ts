/**
 * Intervention Evidence Recorder — the OpenClaw source adapter for the PD v2
 * Phase 1 evidence ledger (ADR-0027).
 *
 * Keeps OpenClaw's capability matrix, honesty boundaries, and self-report
 * channel while delegating shared prompt-delivery and enforcement-chain
 * observation assembly to `@principles/host-runtime`.
 */
import {
  appendHostEvidenceBatch,
  getInterventionEvidenceIngress,
  recordHostEnforcementEvidence,
  recordHostPromptDeliveryEvidence,
  type HostEvidenceAdapterProfile,
} from '@principles/host-runtime';
import type {
  InterventionActivationOccurrenceRef,
  InterventionCapabilityDeclaration,
  InterventionContentRef,
  InterventionObservationInput,
} from '@principles/core/runtime';

/** Evidence adapter surface version (major-series label; exact package version lives in package.json). */
export const OPENCLAW_EVIDENCE_ADAPTER_VERSION = 'openclaw-plugin@2';

type RecorderLogger = { warn?: (message: string) => void; info?: (message: string) => void } | undefined;

/**
 * OpenClaw capability matrix (SPEC §13.6). Declared explicitly — never
 * inferred from record absence. 'supported' entries carry the proof note the
 * contract requires; maxConfirmation states the strongest boundary OpenClaw
 * can actually prove per capability.
 */
function openclawCapabilityDeclarations(): InterventionCapabilityDeclaration[] {
  return [
    {
      hostKind: 'openclaw', capability: 'agent_context_delivery', status: 'supported',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'prompt',
      maxConfirmation: 'submitted',
      note: 'prompt hook returns the rendered principle block to the host; host consumption is not confirmable',
    },
    {
      hostKind: 'openclaw', capability: 'enforcement_delivery', status: 'supported',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'code_tool_hook',
      maxConfirmation: 'runtime_loaded',
      note: 'RuleHost evaluates live activations from state.db artifacts inside the gate path',
    },
    {
      hostKind: 'openclaw', capability: 'application_runtime_verified', status: 'supported',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'code_tool_hook',
      note: 'gate returns block:true to the host (pd_gate_block_returned_to_host boundary)',
    },
    {
      hostKind: 'openclaw', capability: 'application_self_report', status: 'supported',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'prompt',
      note: 'marker parse from llm_output, matched to a single persisted prompt submission for the native run',
    },
    {
      hostKind: 'openclaw', capability: 'behavior_observation', status: 'supported',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'code_tool_hook',
      note: 'tool request + gate outcome episodes on live-rule interventions',
    },
    {
      hostKind: 'openclaw', capability: 'outcome_observation', status: 'unknown',
      adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION, channel: 'console',
      note: 'task_outcomes keeps its original meaning; Phase 1 outcomes enter via Owner console input only',
    },
  ];
}

const OPENCLAW_EVIDENCE_PROFILE: HostEvidenceAdapterProfile = {
  hostKind: 'openclaw',
  sourceKind: 'openclaw_plugin_event_log',
  sourceLocatorPrefix: 'openclaw-plugin-event-log',
  adapterVersion: OPENCLAW_EVIDENCE_ADAPTER_VERSION,
  capabilityDeclarations: openclawCapabilityDeclarations,
  promptSkippedLabel: 'prompt delivery',
  enforcementSkippedLabel: 'gate enforcement',
};

export interface PromptInjectionEvidenceInput {
  workspaceDir: string;
  sessionId?: string;
  runId?: string;
  /** Optional UTC hook-entry timestamp; clamped so occurredAt <= recordedAt. */
  occurredAt?: string;
  /** Index-aligned per-principle injection facts (principle/activation/artifact). */
  injected: ReadonlyArray<{ principleId: string; activationId: string; artifactId?: string }>;
  logger?: RecorderLogger;
}

/**
 * Record one agent-context delivery attempt per injected principle. Written
 * at the point the hook has assembled the context it will return to the
 * host — confirmation 'submitted', outcome 'attempted' (delivery unknown).
 */
export function recordPromptDeliveryEvidence(input: PromptInjectionEvidenceInput): void {
  recordHostPromptDeliveryEvidence({
    profile: OPENCLAW_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    runId: input.runId,
    occurredAt: input.occurredAt,
    injected: input.injected,
    warn: input.logger?.warn ? (msg) => input.logger?.warn?.(msg) : undefined,
  });
}

export interface GateEnforcementEvidenceInput {
  workspaceDir: string;
  sessionId?: string;
  runId?: string;
  toolCallId?: string;
  toolName: string;
  filePath?: string;
  activationId?: string;
  principleId?: string;
  ruleId?: string;
  reason?: string;
  decision: 'block' | 'auto_correct';
  logger?: RecorderLogger;
}

/**
 * Record the enforcement chain for one gated tool intervention: enforcement
 * delivery (runtime_loaded), runtime_verified application, behavior episode
 * and effect — one atomic batch with exact cross-references.
 */
export function recordGateEnforcementEvidence(input: GateEnforcementEvidenceInput): void {
  const summaryPath = input.filePath ?? '(no-path)';
  recordHostEnforcementEvidence({
    profile: OPENCLAW_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    runId: input.runId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    activationId: input.activationId,
    principleId: input.principleId,
    action: input.decision === 'block' ? 'tool_blocked' : 'auto_correct_applied',
    enforcementBoundary: input.decision === 'block'
      ? 'pd_gate_block_returned_to_host'
      : 'pd_gate_params_returned_to_host',
    actionSummary: `${input.toolName} on ${summaryPath}`,
    resultSummary: input.decision === 'block'
      ? `blocked by rule ${input.ruleId ?? 'unknown'}`
      : `params corrected by rule ${input.ruleId ?? 'unknown'}`,
    observationSummary: input.decision === 'block'
      ? `rule ${input.ruleId ?? 'unknown'} blocked ${input.toolName} on ${summaryPath}`
      : `rule ${input.ruleId ?? 'unknown'} corrected ${input.toolName} params on ${summaryPath}`,
    warn: input.logger?.warn ? (msg) => input.logger?.warn?.(msg) : undefined,
    info: input.logger?.info ? (msg) => input.logger?.info?.(msg) : undefined,
    missingAttributionInfo: '[PD:Evidence] gate enforcement skipped: decision carries no activation/principle attribution',
    missingToolCallIdWarn: '[PD:Evidence] gate evidence skipped: missing per-call native ID; runId alone cannot identify a tool call',
  });
}

export interface SelfReportEvidenceInput {
  workspaceDir: string;
  sessionId?: string;
  principleId: string;
  activationId?: string;
  claimText: string;
  deliveryRefs?: {
    activationRef: InterventionActivationOccurrenceRef;
    contentRef: InterventionContentRef;
  };
  occurredAt?: string;
  logger?: RecorderLogger;
}

/**
 * Record an agent self-report as an agent_claimed application — the Agent
 * made a claim; nothing here upgrades it to a runtime fact (ADR-0027 §2.3).
 */
export function recordSelfReportEvidence(input: SelfReportEvidenceInput): void {
  const ingress = getInterventionEvidenceIngress();
  const recordedAt = new Date().toISOString();
  // This is the durable source row's identity, not a hook-entry timestamp.
  // Replays compare it exactly, including after a small wall-clock rollback.
  const occurredAt = input.occurredAt;
  const activationRef = input.deliveryRefs?.activationRef ?? (input.activationId
    ? ingress.resolveActivationOccurrenceRef(input.workspaceDir, input.activationId)
    : null);
  const observation: InterventionObservationInput = {
    observationKey: `openclaw|application|agent_claimed|${input.sessionId ?? '-'}|${input.principleId}`,
    sourceLocator: `openclaw-application-ledger:${input.sessionId ?? 'no-session'}`,
    kind: 'application',
    nativeRefs: {
      hostKind: 'openclaw',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    principleId: input.principleId,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
    ...(input.activationId && !activationRef ? { activationId: input.activationId } : {}),
    ...(activationRef ? { activationRef } : {}),
    ...(input.deliveryRefs ? { contentRef: input.deliveryRefs.contentRef } : {}),
    payload: { proofMethod: 'agent_claimed', action: 'self_reported', claimText: input.claimText.slice(0, 200) },
  };
  appendHostEvidenceBatch({
    workspaceDir: input.workspaceDir,
    profile: OPENCLAW_EVIDENCE_PROFILE,
    observations: [observation],
    warn: input.logger?.warn ? (msg) => input.logger?.warn?.(msg) : undefined,
    sourceKind: 'openclaw_application_ledger',
    recordedAt,
  });
}
