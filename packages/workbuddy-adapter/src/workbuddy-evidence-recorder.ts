/**
 * WorkBuddy Evidence Recorder — the WorkBuddy source adapter for the PD v2
 * evidence ledger (ADR-0027; SPEC workbuddy-host-adapter §4.6). Keeps
 * WorkBuddy's probe-verified honesty boundaries while delegating observation
 * construction, timestamp clamping, and ingress submission to the shared
 * host-runtime recorder.
 */
import {
  recordHostEnforcementEvidence,
  recordHostPromptDeliveryEvidence,
  type HostEvidenceAdapterProfile,
  type HostEvidenceWarn,
} from '@principles/host-runtime';
import type { InterventionCapabilityDeclaration } from '@principles/core/runtime';

/** Evidence adapter surface version (matches the frozen core contract test expectations). */
export const WORKBUDDY_EVIDENCE_ADAPTER_VERSION = 'workbuddy-adapter@0.1.0';

export type EvidenceWarn = HostEvidenceWarn;

export function workbuddyCapabilityDeclarations(): InterventionCapabilityDeclaration[] {
  return [
    {
      hostKind: 'workbuddy', capability: 'agent_context_delivery', status: 'supported',
      adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:UserPromptSubmit',
      maxConfirmation: 'submitted',
      note: 'P04 probe: additionalContext verified in model-visible context as a hook system-reminder; stdout submission is the proof boundary',
    },
    {
      hostKind: 'workbuddy', capability: 'enforcement_delivery', status: 'supported',
      adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION, channel: 'code_tool_hook',
      maxConfirmation: 'runtime_loaded',
      note: 'P02 probe: PreToolUse deny verified to block tool execution (target file not written); v2 rules stay suspended (no context provider)',
    },
    {
      hostKind: 'workbuddy', capability: 'application_self_report', status: 'unsupported',
      adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook',
      note: 'no self-report capture channel exists on the WorkBuddy host; nothing is claimed',
    },
    {
      hostKind: 'workbuddy', capability: 'behavior_observation', status: 'unknown',
      adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:PostToolUse',
      note: 'tool episodes are recorded through the shared pain path; no automated outcome source exists yet',
    },
    {
      hostKind: 'workbuddy', capability: 'outcome_observation', status: 'unknown',
      adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION, channel: 'console',
      note: 'no automated outcome source; outcomes enter via Owner console input only',
    },
  ];
}

const WORKBUDDY_EVIDENCE_PROFILE: HostEvidenceAdapterProfile = {
  hostKind: 'workbuddy',
  sourceKind: 'workbuddy_pd_hook_event_log',
  sourceLocatorPrefix: 'workbuddy-pd-hook-event-log',
  adapterVersion: WORKBUDDY_EVIDENCE_ADAPTER_VERSION,
  capabilityDeclarations: workbuddyCapabilityDeclarations,
  appendDegradedLabel: 'workbuddy',
  promptSkippedLabel: 'workbuddy prompt delivery',
  enforcementSkippedLabel: 'workbuddy deny chain',
};

export interface WorkbuddyPromptDeliveryEvidenceInput {
  workspaceDir: string;
  sessionId: string;
  /** WorkBuddy generation_id as carried by the injected-event runId (optional). */
  turnId?: string;
  /** Optional UTC hook-entry timestamp; clamped so occurredAt <= recordedAt. */
  occurredAt?: string;
  /** Index-aligned per-principle injection facts from the injected event. */
  injected: readonly { principleId: string; activationId: string; artifactId?: string }[];
  evidenceEnabled: boolean;
  warn: EvidenceWarn;
}

/**
 * Record one agent-context delivery attempt per injected principle after the
 * raw injected-event line has been appended to the durable WorkBuddy event
 * log — confirmation 'submitted', outcome 'attempted' (submitted ≠ delivered,
 * SPEC §4.6).
 */
export function recordWorkbuddyPromptDeliveryEvidence(input: WorkbuddyPromptDeliveryEvidenceInput): void {
  if (!input.evidenceEnabled || input.injected.length === 0) return;
  recordHostPromptDeliveryEvidence({
    profile: WORKBUDDY_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    turnId: input.turnId,
    occurredAt: input.occurredAt,
    injected: input.injected,
    warn: input.warn,
  });
}

export interface WorkbuddyDenyEvidenceInput {
  workspaceDir: string;
  sessionId?: string;
  toolCallId?: string;
  toolName: string;
  activationId?: string;
  principleId?: string;
  ruleId?: string;
  reason?: string;
  evidenceEnabled: boolean;
  warn: EvidenceWarn;
}

/**
 * Record the enforcement chain for an ATTRIBUTED deny that was successfully
 * encoded to the WorkBuddy stdout channel. The proof boundary is the encoded
 * permissionDecision (probe P02 verified the host honors it by blocking the
 * tool) — PD claims exactly that, nothing broader.
 */
const WORKBUDDY_MISSING_TOOL_CALL_ID_WARN =
  '[PD:Evidence] workbuddy deny chain skipped: no toolCallId — episode identity would lack a native event key';

export function recordWorkbuddyDenyEvidence(input: WorkbuddyDenyEvidenceInput): void {
  if (!input.activationId || !input.principleId) return;
  if (!input.toolCallId) {
    input.warn(WORKBUDDY_MISSING_TOOL_CALL_ID_WARN);
    return;
  }
  if (!input.evidenceEnabled) return;
  recordHostEnforcementEvidence({
    profile: WORKBUDDY_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    activationId: input.activationId,
    principleId: input.principleId,
    action: 'tool_blocked',
    enforcementBoundary: 'workbuddy_permission_decision_encoded_p02_verified',
    actionSummary: `${input.toolName} denied by rule ${input.ruleId ?? 'unknown'}`,
    resultSummary: 'deny encoded to WorkBuddy permission decision (P02 verified blocking)',
    observationSummary: `rule ${input.ruleId ?? 'unknown'} denied ${input.toolName}`,
    warn: input.warn,
    missingToolCallIdWarn: WORKBUDDY_MISSING_TOOL_CALL_ID_WARN,
  });
}
