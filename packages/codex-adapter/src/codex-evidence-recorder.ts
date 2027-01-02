/**
 * Codex Evidence Recorder — the Codex source adapter for the PD v2 Phase 1
 * evidence ledger (ADR-0027). Keeps Codex's honesty boundaries while
 * delegating observation construction, timestamp clamping, and ingress
 * submission to the shared host-runtime recorder.
 */
import {
  recordHostEnforcementEvidence,
  recordHostPromptDeliveryEvidence,
  type HostEvidenceAdapterProfile,
  type HostEvidenceWarn,
} from '@principles/host-runtime';
import type { InterventionCapabilityDeclaration } from '@principles/core/runtime';

/** Evidence adapter surface version (major-series label; exact package version lives in package.json). */
export const CODEX_EVIDENCE_ADAPTER_VERSION = 'codex-adapter@2';

export type EvidenceWarn = HostEvidenceWarn;

/**
 * Codex capability matrix (SPEC §13.6) — declared, never inferred from
 * record absence. 'supported' requires a proof note; Unknown is an honest
 * state, not a failure (ADR-0027 §2.4).
 */
export function codexCapabilityDeclarations(): InterventionCapabilityDeclaration[] {
  return [
    {
      hostKind: 'codex', capability: 'agent_context_delivery', status: 'supported',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:UserPromptSubmit',
      maxConfirmation: 'submitted',
      note: 'additionalContext encoded into the hook stdout hookSpecificOutput; host consumption is not confirmable',
    },
    {
      hostKind: 'codex', capability: 'enforcement_delivery', status: 'unknown',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:PreToolUse',
      note: 'v2 rule context provider not injected (PRI-780); live rule enforcement stays suspended — no runtime_loaded claims',
    },
    {
      hostKind: 'codex', capability: 'application_runtime_verified', status: 'unknown',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:PreToolUse',
      note: 'an attributed deny would be recorded after successful stdout encoding; enforcement currently suspended (PRI-780)',
    },
    {
      hostKind: 'codex', capability: 'application_self_report', status: 'unsupported',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook',
      note: 'no self-report capture channel exists on the Codex host; nothing is claimed',
    },
    {
      hostKind: 'codex', capability: 'behavior_observation', status: 'unknown',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'pd-hook:PreToolUse',
      note: 'tool episodes are recorded only on attributed gate interventions, which are currently suspended (PRI-780)',
    },
    {
      hostKind: 'codex', capability: 'outcome_observation', status: 'unknown',
      adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION, channel: 'console',
      note: 'no automated outcome source; Phase 1 outcomes enter via Owner console input only',
    },
  ];
}

const CODEX_EVIDENCE_PROFILE: HostEvidenceAdapterProfile = {
  hostKind: 'codex',
  sourceKind: 'codex_pd_hook_event_log',
  sourceLocatorPrefix: 'codex-pd-hook-event-log',
  adapterVersion: CODEX_EVIDENCE_ADAPTER_VERSION,
  capabilityDeclarations: codexCapabilityDeclarations,
  appendDegradedLabel: 'codex',
  promptSkippedLabel: 'codex prompt delivery',
  enforcementSkippedLabel: 'codex deny chain',
};

export interface CodexPromptDeliveryEvidenceInput {
  workspaceDir: string;
  sessionId: string;
  /** Codex turn_id as carried by the injected-event runId (optional). */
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
 * raw injected-event line has been appended to the durable Codex event log —
 * confirmation 'submitted', outcome 'attempted'.
 */
export function recordCodexPromptDeliveryEvidence(input: CodexPromptDeliveryEvidenceInput): void {
  if (!input.evidenceEnabled || input.injected.length === 0) return;
  recordHostPromptDeliveryEvidence({
    profile: CODEX_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    turnId: input.turnId,
    occurredAt: input.occurredAt,
    injected: input.injected,
    warn: input.warn,
  });
}

export interface CodexDenyEvidenceInput {
  workspaceDir: string;
  sessionId?: string;
  toolUseId?: string;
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
 * encoded to the Codex stdout channel. The proof boundary is the encoded
 * permissionDecision — PD does not claim the host executed anything broader.
 */
const CODEX_MISSING_TOOL_USE_ID_WARN =
  '[PD:Evidence] codex deny chain skipped: no toolUseId — episode identity would lack a native event key';

export function recordCodexDenyEvidence(input: CodexDenyEvidenceInput): void {
  if (!input.activationId || !input.principleId) return;
  if (!input.toolUseId) {
    input.warn(CODEX_MISSING_TOOL_USE_ID_WARN);
    return;
  }
  if (!input.evidenceEnabled) return;
  recordHostEnforcementEvidence({
    profile: CODEX_EVIDENCE_PROFILE,
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    toolCallId: input.toolUseId,
    toolName: input.toolName,
    activationId: input.activationId,
    principleId: input.principleId,
    action: 'tool_blocked',
    enforcementBoundary: 'codex_permission_decision_encoded',
    actionSummary: `${input.toolName} denied by rule ${input.ruleId ?? 'unknown'}`,
    resultSummary: 'deny encoded to Codex permission decision',
    observationSummary: `rule ${input.ruleId ?? 'unknown'} denied ${input.toolName}`,
    warn: input.warn,
    missingToolCallIdWarn: CODEX_MISSING_TOOL_USE_ID_WARN,
  });
}
