/**
 * Shared Host Intervention Evidence Recorder — common observation-building,
 * timestamp clamping, content/activation ref resolution, and atomic batch
 * submission shared by the three native hosts (OpenClaw, Codex, WorkBuddy).
 *
 * Host adapters keep ownership of their probe-verified honesty boundaries:
 *   - capability declarations (SPEC §13.6)
 *   - adapterVersion, sourceKind, sourceLocatorPrefix
 *   - enforcementBoundary & action/result/observation summaries
 *   - host-exclusive channels (e.g. OpenClaw self-report)
 *
 * All writes still flow through the single shared ingress
 * (`getInterventionEvidenceIngress`, SPEC §13.7).
 */
import type {
  InterventionCapabilityDeclaration,
  InterventionEvidenceBatchInput,
  InterventionObservationInput,
} from '@principles/core/runtime';
import { getInterventionEvidenceIngress } from './intervention-evidence-ingress.js';

export type HostEvidenceWarn = (diagnosticLine: string) => void;

export type HostEvidencePrimarySourceKind =
  | 'openclaw_plugin_event_log'
  | 'codex_pd_hook_event_log'
  | 'workbuddy_pd_hook_event_log';

export interface HostEvidenceAdapterProfile {
  readonly hostKind: 'openclaw' | 'codex' | 'workbuddy';
  readonly sourceKind: HostEvidencePrimarySourceKind;
  readonly sourceLocatorPrefix: string;
  readonly adapterVersion: string;
  readonly capabilityDeclarations: () => InterventionCapabilityDeclaration[];
  /** Optional host label inserted into degraded-append diagnostics (e.g. 'codex', 'workbuddy'). */
  readonly appendDegradedLabel?: string;
  /** Label used in skipped prompt-delivery diagnostics (e.g. 'codex prompt delivery', 'prompt delivery'). */
  readonly promptSkippedLabel: string;
  /** Label used in skipped enforcement-chain diagnostics (e.g. 'codex deny chain', 'gate enforcement'). */
  readonly enforcementSkippedLabel: string;
}

export interface AppendHostEvidenceBatchInput {
  readonly workspaceDir: string;
  readonly profile: HostEvidenceAdapterProfile;
  readonly observations: InterventionObservationInput[];
  readonly warn?: HostEvidenceWarn;
  /** Override sourceKind for secondary host streams (e.g. OpenClaw self-report ledger). */
  readonly sourceKind?: InterventionEvidenceBatchInput['sourceKind'];
  /** Optional pre-computed UTC timestamp so occurredAt clamping matches batch.recordedAt. */
  readonly recordedAt?: string;
}

export interface HostPromptDeliveryEntry {
  readonly principleId: string;
  readonly activationId: string;
  readonly artifactId?: string;
}

export interface HostPromptDeliveryEvidenceInput {
  readonly profile: HostEvidenceAdapterProfile;
  readonly workspaceDir: string;
  readonly sessionId?: string;
  /** Codex turn_id or WorkBuddy generation_id carried as turnId in nativeRefs. */
  readonly turnId?: string;
  /** OpenClaw runId carried as runId in nativeRefs. */
  readonly runId?: string;
  /** Optional UTC hook-entry timestamp; clamped so occurredAt <= batch.recordedAt. */
  readonly occurredAt?: string;
  readonly injected: readonly HostPromptDeliveryEntry[];
  readonly warn?: HostEvidenceWarn;
}

export interface HostEnforcementEvidenceInput {
  readonly profile: HostEvidenceAdapterProfile;
  readonly workspaceDir: string;
  readonly sessionId?: string;
  /** OpenClaw runId carried on delivery/application/episode nativeRefs when present. */
  readonly runId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly activationId?: string;
  readonly principleId?: string;
  readonly action: 'tool_blocked' | 'auto_correct_applied';
  readonly enforcementBoundary: string;
  readonly actionSummary: string;
  readonly resultSummary: string;
  readonly observationSummary: string;
  readonly warn?: HostEvidenceWarn;
  readonly info?: HostEvidenceWarn;
  /** Optional diagnostic emitted via `info` when activationId or principleId is absent. */
  readonly missingAttributionInfo?: string;
  /** Diagnostic emitted via `warn` when per-call native toolCallId is missing/blank. */
  readonly missingToolCallIdWarn: string;
}

/**
 * Normalize an optional ISO occurredAt timestamp and clamp it so
 * `occurredAt <= recordedAtIso` (never in the future relative to the batch).
 */
export function resolveHostEvidenceOccurredAt(
  raw: string | undefined,
  recordedAtIso: string,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const recordedMs = Date.parse(recordedAtIso);
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return undefined;
  if (Number.isFinite(recordedMs) && parsedMs > recordedMs) return recordedAtIso;
  return new Date(parsedMs).toISOString();
}

/**
 * Append a normalized observation batch through the single shared ingress with
 * best-effort degradation diagnostics.
 */
export function appendHostEvidenceBatch(input: AppendHostEvidenceBatchInput): void {
  if (input.observations.length === 0) return;
  const ingress = getInterventionEvidenceIngress();
  const batch: InterventionEvidenceBatchInput = {
    evidenceScopeId: ingress.evidenceScopeIdFor(input.workspaceDir),
    sourceKind: input.sourceKind ?? input.profile.sourceKind,
    adapterVersion: input.profile.adapterVersion,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    observations: input.observations,
    capabilityDeclarations: input.profile.capabilityDeclarations(),
  };
  const result = ingress.appendObservationBatch({ workspaceDir: input.workspaceDir, batch });
  if (!result.ok) {
    const prefix = input.profile.appendDegradedLabel
      ? `[PD:Evidence] ${input.profile.appendDegradedLabel} append degraded`
      : '[PD:Evidence] append degraded';
    input.warn?.(`${prefix}: ${result.reason ?? 'unknown'}; next: ${result.nextAction ?? 'replay from durable source'}`);
  }
}

/**
 * Record one agent-context delivery attempt per injected principle —
 * confirmation `'submitted'`, outcome `'attempted'` (host consumption unproven).
 */
export function recordHostPromptDeliveryEvidence(input: HostPromptDeliveryEvidenceInput): void {
  if (input.injected.length === 0) return;
  const ingress = getInterventionEvidenceIngress();
  const recordedAt = new Date().toISOString();
  const occurredAt = resolveHostEvidenceOccurredAt(input.occurredAt, recordedAt);
  const sessionPart = input.sessionId ?? '-';
  const turnOrRunPart = input.turnId ?? input.runId ?? '-';
  const sourceLocator = `${input.profile.sourceLocatorPrefix}:${input.sessionId ?? 'no-session'}`;
  const observations: InterventionObservationInput[] = [];

  for (const entry of input.injected) {
    const observationKey = `${input.profile.hostKind}|delivery|agent_context|${sessionPart}|${turnOrRunPart}|${entry.activationId}`;
    const existing = ingress.existingObservationRefs(input.workspaceDir, {
      sourceKind: input.profile.sourceKind,
      sourceLocator,
      observationKey,
      principleId: entry.principleId,
      activationId: entry.activationId,
      ...(entry.artifactId ? { artifactId: entry.artifactId } : {}),
    });
    const activationRef = existing?.activationRef
      ?? ingress.resolveActivationOccurrenceRef(input.workspaceDir, entry.activationId);
    if (!activationRef) {
      input.warn?.(`[PD:Evidence] ${input.profile.promptSkippedLabel} skipped for activation ${entry.activationId}: occurrence snapshot unresolvable`);
      continue;
    }
    if (entry.artifactId !== undefined && activationRef.artifactId !== entry.artifactId) {
      input.warn?.(`[PD:Evidence] ${input.profile.promptSkippedLabel} skipped for activation ${entry.activationId}: source artifact does not match occurrence`);
      continue;
    }
    const contentRef = existing?.contentRef
      ?? ingress.resolveInterventionContentRef(input.workspaceDir, activationRef, entry.principleId);
    observations.push({
      observationKey,
      sourceLocator,
      kind: 'delivery',
      nativeRefs: {
        hostKind: input.profile.hostKind,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
      },
      principleId: entry.principleId,
      contentRef: {
        principleId: entry.principleId,
        ...(activationRef.artifactId ? { artifactId: activationRef.artifactId } : {}),
        ...(contentRef?.payloadDigest !== undefined ? { payloadDigest: contentRef.payloadDigest } : {}),
        // A stored contentRef is an OBJECT — its truthiness must not upgrade
        // resolution: 'resolved' without a payloadDigest is rejected by the
        // normalizer before the store's idempotent dedup branch can no-op the
        // replay. Only a digest-carrying reference counts as resolved.
        resolution: contentRef?.payloadDigest !== undefined ? 'resolved' : 'revision_reference_unresolved',
      },
      activationRef,
      ...(occurredAt !== undefined ? { occurredAt } : {}),
      payload: { targetKind: 'agent_context', confirmation: 'submitted', outcome: 'attempted' },
    });
  }

  appendHostEvidenceBatch({
    workspaceDir: input.workspaceDir,
    profile: input.profile,
    observations,
    warn: input.warn,
    recordedAt,
  });
}

/**
 * Record the atomic 4-observation enforcement chain for an attributed live-rule
 * tool intervention: enforcement delivery (`runtime_loaded`), `runtime_verified`
 * application, closed behavior episode, and observed effect.
 */
export function recordHostEnforcementEvidence(input: HostEnforcementEvidenceInput): void {
  if (!input.activationId || !input.principleId) {
    if (input.missingAttributionInfo) {
      input.info?.(input.missingAttributionInfo);
    }
    return;
  }
  const toolKey = input.toolCallId;
  if (!toolKey?.trim()) {
    input.warn?.(input.missingToolCallIdWarn);
    return;
  }
  const ingress = getInterventionEvidenceIngress();
  const sessionPart = input.sessionId ?? '-';
  const deliveryKey = `${input.profile.hostKind}|delivery|enforcement|${sessionPart}|${toolKey}|${input.activationId}`;
  const sourceLocator = `${input.profile.sourceLocatorPrefix}:${sessionPart}`;
  const existing = ingress.existingObservationRefs(input.workspaceDir, {
    sourceKind: input.profile.sourceKind,
    sourceLocator,
    observationKey: deliveryKey,
    principleId: input.principleId,
    activationId: input.activationId,
  });
  const activationRef = existing?.activationRef
    ?? ingress.resolveActivationOccurrenceRef(input.workspaceDir, input.activationId);
  if (!activationRef) {
    input.warn?.(`[PD:Evidence] ${input.profile.enforcementSkippedLabel} skipped for activation ${input.activationId}: occurrence snapshot unresolvable`);
    return;
  }
  const episodeKey = `${input.profile.hostKind}|episode|${sessionPart}|${toolKey}`;
  const content = existing?.contentRef
    ?? ingress.resolveInterventionContentRef(input.workspaceDir, activationRef, input.principleId);
  const contentRef = {
    principleId: input.principleId,
    ...(activationRef.artifactId ? { artifactId: activationRef.artifactId } : {}),
    ...(content?.payloadDigest !== undefined ? { payloadDigest: content.payloadDigest } : {}),
    // Same constraint as prompt delivery: a stored object's truthiness must not
    // mint a digest-less 'resolved' reference.
    resolution: content?.payloadDigest !== undefined ? 'resolved' as const : 'revision_reference_unresolved' as const,
  };
  const sharedNativeRefs = {
    hostKind: input.profile.hostKind,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    toolCallId: toolKey,
    toolName: input.toolName,
  };
  const effectNativeRefs = {
    hostKind: input.profile.hostKind,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    toolCallId: toolKey,
    toolName: input.toolName,
  };
  const observations: InterventionObservationInput[] = [
    {
      observationKey: deliveryKey,
      sourceLocator,
      kind: 'delivery',
      nativeRefs: sharedNativeRefs,
      principleId: input.principleId,
      contentRef,
      activationRef,
      payload: { targetKind: 'runtime_enforcement', confirmation: 'runtime_loaded', outcome: 'delivered' },
    },
    {
      observationKey: `${input.profile.hostKind}|application|runtime_verified|${sessionPart}|${toolKey}|${input.activationId}`,
      sourceLocator,
      kind: 'application',
      nativeRefs: sharedNativeRefs,
      principleId: input.principleId,
      activationRef,
      episodeKey,
      payload: {
        proofMethod: 'runtime_verified',
        action: input.action,
        enforcementBoundary: input.enforcementBoundary,
      },
    },
    {
      observationKey: episodeKey,
      sourceLocator,
      kind: 'behavior_episode',
      nativeRefs: sharedNativeRefs,
      payload: {
        status: 'closed',
        actionSummary: input.actionSummary,
        resultSummary: input.resultSummary,
      },
    },
    {
      observationKey: `${input.profile.hostKind}|effect|${sessionPart}|${toolKey}|${input.activationId}`,
      sourceLocator,
      kind: 'effect',
      nativeRefs: effectNativeRefs,
      principleId: input.principleId,
      episodeKey,
      contentRef,
      activationRef,
      payload: {
        status: 'observed',
        observationSummary: input.observationSummary,
      },
    },
  ];
  appendHostEvidenceBatch({
    workspaceDir: input.workspaceDir,
    profile: input.profile,
    observations,
    warn: input.warn,
  });
}
