import { CORE_DISPLAY } from '../core-principles/core-display-policy.js';
/**
 * DiagRootCauseRunner — Stage A runner for the split diagnostician pipeline.
 *
 * Identifies the underlying cause of a pain signal using a 5-Whys causal
 * chain and categorises it into one of four root-cause categories.
 *
 * Extends BasePeerRunner following the DreamerRunner pattern (PRI-302).
 * The shared lease → buildContext → invoke → poll → fetch → validate →
 * succeed/fail pipeline is in the base class. This file only contains
 * Stage A–specific logic.
 *
 * Key constraints:
 *   - Uses PDRuntimeAdapter for all LLM execution (no direct SDK calls)
 *   - No plugin-layer imports (core is infrastructure-agnostic)
 *   - Uses RuntimeStateManager for all state operations
 *   - NO candidate commit — only writes PIArtifact (like DreamerRunner)
 *   - Core principle grounding is enabled unconditionally (Wave 2G)
 *
 * @see PRI-372
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */

import { createHash } from 'node:crypto';
import type { RunHandle, StartRunInput } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { DiagRootCauseOutputV1, DiagRootCauseValidator, IntentRelatedField } from '../diagnostician/diag-rootcause-output.js';
import type { DiagnosticianContextPayload, FullTracePayload, FullTracePayloadV2 } from '../context-payload.js';
import {
  denyAllSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
} from '../source-material-authorization.js';
import { assertPayloadSourceAuthorization } from './source-authorization-boundary.js';
import {
  parseIsoTimestampMs,
  type DeterministicEvidenceVisibilityEntry,
  type DeterministicEvidenceVisibilityRecord,
  type EvidenceSourceKind,
} from './formation-context.js';
import type { ContextAssembler } from '../store/context/context-assembler.js';
import type { TaskRecord } from '../task-status.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import type { IntentDocReader } from '../intent/intent-doc-reader-port.js';
import {
  analyzeIntentDocSections,
  deriveIntentDocDegradation,
  getIntentFilename,
  parseIntentDocSections,
  type IntentDocSections,
  type IntentLang,
} from '../intent/intent-doc.js';
import {
  buildIntentSnapshot,
  deriveAuthoredSnapshotSectionKeys,
  emptyIntentSnapshotSections,
  filterIntentSnapshotSections,
  hasAuthoredSnapshotSections,
  INTENT_SNAPSHOT_SECTION_MAX_CHARS,
  intentSnapshotToUnfilteredDocSections,
  renderIntentSnapshotDoc,
  type IntentSnapshot,
} from '../intent/intent-snapshot.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import {
  hydratePITaskRecord,
  mergePITaskMetadata,
  readPersistedIntentSnapshot,
  serializePITaskMetadata,
} from './pitask-metadata.js';
import { RootCausePromptBuilder } from '../diagnostician/rootcause-prompt-builder.js';
import {
  collectTrustedEvidenceRefs,
  conversationEvidenceRefs,
  findUnboundEvidenceRefs,
  formatUnboundEvidenceRefErrors,
} from '../diagnostician/evidence-ref-binding.js';
import { injectRunnerLineageIfAbsent } from './peer-runner-contracts.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type {
  PeerRunnerOptions,
  PeerRunnerDeps,
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';

// ── Stage A context ──────────────────────────────────────────────────────────

/** Context built by DiagRootCauseRunner.buildContext() and consumed by invokeRuntime(). */
interface DiagRootCauseContext {
  readonly contextHash: string;
  readonly contextRefs: string[];
  readonly painPayload: DiagnosticianContextPayload;
  readonly replayLocalIdentity?: { readonly painId: string; readonly mintedAt: number; readonly sourceRefs: readonly string[] };
  /**
   * SPEC-PD-STRATEGIC-INTENT-ANCHORING-001 v1.2 §6.3: the server-authored
   * strategic basis for THIS task. Resolved from the persisted task input when
   * present, otherwise captured once (and persisted before the model runs).
   *
   * Absent = no reader / no usable INTENT.md. The prompt then stays
   * unchanged without intent injection (EP-03: no silent fallback).
   */
  readonly intentSnapshot?: IntentSnapshot;
}

/** Read the persisted diagnostic JSON without assuming TaskRecord types it. */
function readDiagnosticJson(task: TaskRecord | null | undefined): string | null {
  if (!task) return null;
  const raw = task as Record<string, unknown>;
  const { diagnosticJson } = raw;
  return typeof diagnosticJson === 'string' ? diagnosticJson : null;
}

/** The reader returns an absolute path; its filename is the language witness. */
function resolveIntentLangFromPath(intentPath: string): IntentLang {
  return intentPath.includes(getIntentFilename('en')) ? 'en' : 'zh-CN';
}

// ── Dependencies ─────────────────────────────────────────────────────────────

export interface DiagRootCauseRunnerDeps extends PeerRunnerDeps {
  readonly validator: DiagRootCauseValidator;
  readonly contextAssembler: ContextAssembler;
  /**
   * PRI-468: Optional INTENT.md reader for Stage A intent tension check.
   *
   * When provided and an authored INTENT.md exists, the runner reads
   * INTENT.md and injects it into the Stage A prompt as reference context
   * for the LLM to optionally produce `intentTension`.
   *
   * When absent or no usable INTENT.md exists, the runner degrades cleanly
   * with zero error and zero intent injection (EP-03: no silent fallback).
   */
  readonly intentDocReader?: IntentDocReader;
  /**
   * PRI-1283 R2: latest-consent gate re-checked at the MODEL-CALL boundary
   * (SPEC-PD-FEEDBACK-RESILIENCE-001 TECH §2.2 ruling 5: a revocation landing
   * between assembly and the model call must block the model input). ABSENT =
   * fail-closed for governance-sourced material (deny-all): invoking a model
   * over consent-gated excerpts without an authorization check is the exact
   * R2 gap.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}

// ── Options ──────────────────────────────────────────────────────────────────

interface DiagRootCauseRunnerOptions extends PeerRunnerOptions {
  /** Effective PD config for feature flag resolution (PRI-371). */
  readonly effectiveConfig?: EffectivePdConfig;
}

// ── DiagRootCauseRunner ──────────────────────────────────────────────────────

/**
 * Stage A runner for the split diagnostician pipeline.
 *
 * Produces a DiagRootCauseOutputV1 containing the 5-Whys causal chain,
 * root cause classification, and evidence. Does NOT commit candidates —
 * that is the responsibility of Stage C (DiagRouterRunner).
 *
 * @see PRI-372
 */
export class DiagRootCauseRunner extends BasePeerRunner<DiagRootCauseContext, DiagRootCauseOutputV1> {
  private readonly validator: DiagRootCauseValidator;
  private readonly contextAssembler: ContextAssembler;
  private readonly intentDocReader?: IntentDocReader;
  private readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;

  constructor(deps: DiagRootCauseRunnerDeps, options: DiagRootCauseRunnerOptions) {
    super(deps, { ...options, coreGrounding: options.coreGrounding ?? CORE_DISPLAY.early }, {
      runnerName: 'diag_rootcause',
      expectedTaskKind: 'diag_rootcause',
      // Use 'main' (the default OpenClaw agent) for CLI invocation.
      // 'diagnostician' is a PD-internal constant (AGENT_IDS.DIAGNOSTICIAN),
      // not an OpenClaw-registered agent. The OpenClaw CLI rejects unknown
      // agent IDs with "Unknown agent id".
      // runnerName/expectedTaskKind still distinguish the stage internally;
      // outputSchemaRef still selects the correct output schema.
      defaultAgentId: 'main',
      resultRefPrefix: 'diag-rootcause',
      // ADR-0019: pass effectiveConfig so BasePeerRunner.isDegradationEnabled()
      // can read the diagnostician_llm_degradation feature flag.
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.contextAssembler = deps.contextAssembler;
    this.intentDocReader = deps.intentDocReader;
    this.sourceMaterialAuthorization = deps.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  }

  // ── Abstract implementations ───────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  // Keep each rendered prompt with its own invocation. The weak key
  // releases both message and evidence when the run context is discarded.
  private readonly invocations = new WeakMap<DiagRootCauseContext, {
    message: string;
    payload: DiagnosticianContextPayload;
    timePointProjectionDigest: string;
    sharedEvidenceDigest: string;
    finalRequestDigest: string;
    truncationWarnings: readonly string[];
  }>();

  private renderedPayload(context: DiagRootCauseContext): DiagnosticianContextPayload {
    const invocation = this.invocations.get(context);
    if (!invocation) {
      throw new PDRuntimeError('context_assembly_failed', 'diagnosis_prompt_unavailable: reassemble the authorized diagnosis input');
    }
    return invocation.payload;
  }

  async buildContext(taskId: string): Promise<DiagRootCauseContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    // SPEC v1.2 §6.6 / TECH v1.1 §5.4: capture → persist → THEN call the model.
    // Resolved before any expensive work so a failure here costs nothing and
    // can never leave an unpersisted snapshot behind a model invocation.
    const intentSnapshot = await this.resolveIntentSnapshot(task);

    const parentTaskId = task.inputRef || taskId;

    // Assemble pain signal context via ContextAssembler
    const painPayload = await this.contextAssembler.assemble(parentTaskId);

    // Compute contextHash from sourceRefs
    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];
    const contextRefs: string[] = [...painPayload.sourceRefs];

    // Include predecessor result refs
    if (deps.length > 0) {
      const results = await Promise.allSettled(
        deps.map((depId) => this.stateManager.getTask(depId)),
      );
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const depId = deps[i];
        if (!result || depId === undefined) continue;
        if (result.status === 'fulfilled' && result.value) {
          if (result.value.resultRef) {
            contextRefs.push(result.value.resultRef);
          }
          const depPiTask = result.value ? hydratePITaskRecord(result.value) : null;
          if (depPiTask?.outputArtifactRefs) {
            contextRefs.push(...depPiTask.outputArtifactRefs.map((a) => a.ref));
          }
        }
      }
    }

    const contextHash = BasePeerRunner.hashContextRefs(contextRefs);
    // The normal pd pain record CLI creates a new manual id per invocation.
    // Identify its own task/run refs through the actual parent task store,
    // never by collapsing arbitrary evidence refs or timestamps.
    const painId = painPayload.diagnosisTarget?.painId;
    const minted = typeof painId === 'string' ? /^manual_(\d+)_[a-z0-9]+$/u.exec(painId) : null;
    const replayLocalIdentity = minted && painId && painPayload.taskId === `diagnosis_${painId}`
      ? { painId, mintedAt: Number(minted[1]), sourceRefs: [painPayload.taskId,
          ...(await this.stateManager.getRunsByTask(parentTaskId)).map((run) => run.runId)] }
      : undefined;
    return {
      contextHash,
      contextRefs,
      painPayload,
      ...(replayLocalIdentity !== undefined ? { replayLocalIdentity } : {}),
      ...(intentSnapshot !== undefined ? { intentSnapshot } : {}),
    };
  }

  /**
   * Resolve the strategic basis for this task (SPEC v1.2 §6.3/§6.6).
   *
   * Order is the contract:
   *   1. persisted `pi_metadata.intentSnapshot` → use it, never touch INTENT.md
   *   2. corrupted persisted snapshot → fail closed (never silently re-capture)
   *   3. persisted snapshot with NO authored section → treated as not_configured
   *      (a template-only legacy capture is not Owner intent)
   *   4. absent + reader → capture, persist via CAS, then continue
   *   5. no authored section in the fresh capture → not_configured, not persisted
   *   6. anything else → no snapshot (degraded, no intent injection)
   *
   * Steps 3 and 5 are degradations, never silent ones: each records a
   * structured reason + nextAction (PRI-1287, rc-9).
   */
  private async resolveIntentSnapshot(task: TaskRecord): Promise<IntentSnapshot | undefined> {
    const persisted = readPersistedIntentSnapshot(readDiagnosticJson(task));
    if (persisted.state === 'corrupt') {
      // rc-3: a corrupted strategic input is a real fault. Re-reading the
      // current INTENT.md would silently substitute a different basis.
      throw new PDRuntimeError(
        'input_invalid',
        `Persisted intent snapshot for task ${task.taskId} is malformed: ${persisted.reason}`,
      );
    }
    if (persisted.state === 'valid') {
      if (hasAuthoredSnapshotSections(persisted.snapshot)) return persisted.snapshot;
      // Historical capture the trust boundary no longer accepts: keep the
      // record, stop using it as a strategic basis (SPEC §20.1 / §20.3).
      this.emitIntentDegradation(task.taskId, { source: 'persisted_snapshot' }, persisted.snapshot);
      return undefined;
    }

    // PRI-468 semantics preserved: no reader wired is a startup-time factory
    // issue, not a per-task degradation event.
    if (!this.intentDocReader) return undefined;

    const readResult = this.intentDocReader.readIntentDoc();
    if (!readResult.ok || !readResult.doc) {
      // EP-03 / ERR-002: degrade gracefully but observably.
      this.emitEvent('intent_doc_read_failed', task.taskId, {
        reason: readResult.reason ?? 'unknown',
        nextAction: readResult.nextAction ?? 'Check INTENT.md configuration.',
        flagEnabled: readResult.flagEnabled,
        found: readResult.found,
      });
      return undefined;
    }

    const {doc} = readResult;
    const snapshot = buildIntentSnapshot({
      raw: doc.raw,
      contentHash: doc.contentHash,
      capturedAt: new Date().toISOString(),
      lang: resolveIntentLangFromPath(doc.path),
    });

    if (!hasAuthoredSnapshotSections(snapshot)) {
      // SPEC §20.1 / §20.3 / TECH §4.3: a template-only document is
      // `not_configured`. It is neither injected nor persisted — persisting it
      // would let the template questions masquerade as a fixed strategic basis
      // on every retry.
      this.emitIntentDegradation(
        task.taskId,
        { source: 'fresh_read', docPath: doc.path, untruncatedSections: parseIntentDocSections(doc.raw) },
        snapshot,
      );
      return undefined;
    }

    if (snapshot.sections.some((section) => section.truncated === true)) {
      this.emitEvent('intent_snapshot_truncated', task.taskId, {
        sectionKeys: snapshot.sections.filter((s) => s.truncated === true).map((s) => s.key),
        maxChars: INTENT_SNAPSHOT_SECTION_MAX_CHARS,
        nextAction: 'Shorten the oversized INTENT.md section(s) so the full strategic basis is preserved.',
      });
    }

    if (task.attemptCount > 1) {
      // SPEC §6.6: crashing between read and persist leaves no artifact, so a
      // retry MUST re-capture. That is legitimate but never silent.
      this.emitEvent('intent_snapshot_capture_incomplete', task.taskId, {
        attemptCount: task.attemptCount,
        reason: 'no_persisted_snapshot_on_retry',
        nextAction: 'Stage A re-captured INTENT.md because the previous attempt did not persist a snapshot.',
      });
    }

    return await this.persistIntentSnapshot(task, snapshot);
  }

  /**
   * Record WHY the Intent chain degraded to `not_configured` (PRI-1287).
   *
   * `not_configured` is a verdict, not an explanation: an unreadable document
   * (headings never recognised) and an unanswered template both stop the chain,
   * but they require opposite Owner actions. The event type keeps its
   * historical name so existing telemetry queries stay valid; `reason` +
   * `nextAction` now carry the distinction.
   *
   * Observability is part of the contract: host-runtime allowlists this event
   * into the workspace's durable critical-events sink. Before that, the emit
   * existed only on the unsubscribed storeEmitter singleton in production, so
   * "an event is emitted" and "the Owner can see it" were different claims.
   */
  private emitIntentDegradation(
    taskId: string,
    origin: {
      readonly source: 'persisted_snapshot' | 'fresh_read';
      readonly docPath?: string;
      readonly untruncatedSections?: IntentDocSections;
    },
    snapshot: IntentSnapshot,
  ): void {
    const { untruncatedSections, ...eventOrigin } = origin;
    let degradation = deriveIntentDocDegradation(
      intentSnapshotToUnfilteredDocSections(snapshot),
      snapshot.lang,
    ) ?? {
      // Defensive only: the caller just proved hasAuthoredSnapshotSections=false,
      // so classification cannot find an authored section. If it ever does, the
      // record must still carry a structured reason instead of throwing.
      reason: 'no_authored_section' as const,
      parsedSectionCount: snapshot.sections.filter((section) => section.missing !== true).length,
      nextAction: 'Fill in at least one INTENT.md section with your own content; template text is not treated as Owner intent.',
    };
    if (
      origin.source === 'fresh_read'
      && untruncatedSections !== undefined
      && snapshot.sections.some((section) => section.truncated === true)
    ) {
      const untruncatedAnalyses = analyzeIntentDocSections(untruncatedSections, snapshot.lang);
      if (untruncatedAnalyses.some((analysis) => analysis.state === 'authored')) {
        degradation = {
          reason: 'authored_content_truncated',
          parsedSectionCount: untruncatedAnalyses.filter((analysis) => analysis.state !== 'missing').length,
          nextAction:
            'INTENT.md contains Owner-authored content, but template or TODO material before it fills the per-section snapshot limit, so Stage A cannot see the answer. Shorten the section or move the answer ahead of the draft/template text, then retry diagnosis.',
        };
      }
    }
    this.emitEvent('intent_doc_template_only', taskId, {
      ...eventOrigin,
      reason: degradation.reason,
      nextAction: degradation.nextAction,
      parsedSectionCount: degradation.parsedSectionCount,
      contentHash: snapshot.contentHash,
    });
  }

  /**
   * Persist the captured snapshot as TASK INPUT before the model call.
   *
   * Uses the existing diagnostic-json CAS so a concurrent writer's fields
   * (validator history, revision routing, …) are never clobbered. A lost race
   * is not fatal: the winner's durable snapshot IS the input of record, so we
   * adopt it instead of calling the model with an unpersisted value.
   */
  private async persistIntentSnapshot(
    task: TaskRecord,
    snapshot: IntentSnapshot,
  ): Promise<IntentSnapshot> {
    const piTask = hydratePITaskRecord(task);
    if (!piTask) {
      throw new PDRuntimeError(
        'context_assembly_failed',
        `Task ${task.taskId} has no PI metadata; the intent snapshot cannot be persisted before the model call`,
      );
    }

    const nextDiagnosticJson = serializePITaskMetadata(
      mergePITaskMetadata(piTask, { intentSnapshot: snapshot }),
    );
    const updated = await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(
      task.taskId,
      readDiagnosticJson(task),
      { diagnosticJson: nextDiagnosticJson },
    );
    if (updated) return snapshot;

    // CAS lost — re-read and adopt whatever snapshot the winner persisted.
    const reread = await this.stateManager.getTask(task.taskId);
    const winner = readPersistedIntentSnapshot(readDiagnosticJson(reread));
    if (winner.state === 'valid') {
      this.emitEvent('intent_snapshot_cas_conflict', task.taskId, {
        attemptCount: task.attemptCount,
        adoptedContentHash: winner.snapshot.contentHash,
        nextAction: 'A concurrent writer persisted the task input first; its snapshot is the input of record.',
      });
      return winner.snapshot;
    }
    if (winner.state === 'corrupt') {
      throw new PDRuntimeError(
        'input_invalid',
        `Concurrent write left a malformed intent snapshot on task ${task.taskId}: ${winner.reason}`,
      );
    }

    // No durable snapshot anywhere: the model must NOT run on an unpersisted
    // strategic basis (SPEC §6.6). Retryable — the next attempt re-reads.
    this.emitEvent('intent_snapshot_capture_incomplete', task.taskId, {
      attemptCount: task.attemptCount,
      reason: 'cas_conflict',
      nextAction: 'Retry the stage; no model call was made without a persisted snapshot.',
    });
    throw new PDRuntimeError(
      'context_assembly_failed',
      `Intent snapshot CAS conflict on task ${task.taskId}; the attempt is retried without invoking the model`,
    );
  }

  async invokeRuntime(taskId: string, context: DiagRootCauseContext): Promise<RunHandle> {
    // PRI-1283 R2 — the LAST authorization check before the model call (TECH
    // §2.2 ruling 5). The payload was assembled moments earlier; a consent
    // revocation landing in that window must BLOCK the model input here, not
    // silently ship pre-revocation material. Re-reads the port live, never a
    // cached verdict.
    this.invocations.delete(context);
    assertPayloadSourceAuthorization(context.painPayload, this.sourceMaterialAuthorization, taskId);
    // PRI-1365: evidence-integrity gate. The ticket's hold conditions
    // (关键证据缺失 / 跨会话未验证 / 来源不明 / 被截断 / 固定回复缺失或不完整)
    // are evidence-bundle states the assembler declares through ambiguityNotes;
    // the runner enforces them fail-closed BEFORE the model call — same seam,
    // error shape and observable failureReason as correction_target_unavailable.
    // Emitter discipline: `marker: detail; recovery instruction`, so a held run
    // stays re-runnable after the evidence is restored, and with no artifact
    // written nothing downstream can consume it as a confirmed incident.
    const evidenceIntegrityBlockers = [
      'correction_target_unavailable:',
      'correction_target_incomplete:',
      'critical_evidence_missing:',
      'cross_session_unverified:',
      'unknown_provenance:',
      'evidence_truncated:',
    ] as const;
    const missing = context.painPayload.ambiguityNotes?.find(note =>
      evidenceIntegrityBlockers.some((marker) => note.startsWith(marker)));
    if (missing) throw new PDRuntimeError('context_assembly_failed', missing);

    // Core principle grounding: option-driven with the production default of
    // true (the retired `internalization_core_grounding` flag is NOT revived —
    // this honors the constructor option the base resolver already carries).
    // CORE-10 experiment arm builds (SPEC-PD-LAB-CORE-10-v0.2 §4.1) pass
    // `coreGrounding: false` for E-suppressing arms; production callers never
    // set it, so the shipped prompt stays byte-identical.
    const coreGrounding = this.resolvedOptions.coreGrounding ?? true;
    // Evidence First Attribution rules in the Stage A prompt (always enabled).
    const evidenceFirstAttribution = true;

    // SPEC v1.2 §6.6 / TECH v1.1 §5.4 step 5: the prompt is rebuilt from the
    // SNAPSHOT resolved in buildContext(). INTENT.md is never read a second
    // time, so a retry cannot switch to a newer strategic basis.
    const {intentSnapshot} = context;
    const intentDoc = intentSnapshot
      ? {
          raw: renderIntentSnapshotDoc(intentSnapshot),
          contentHash: intentSnapshot.contentHash,
          path: `.principles/${getIntentFilename(intentSnapshot.lang)}`,
        }
      : undefined;

    const builder = new RootCausePromptBuilder();
    const { message, systemPrompt, promptInput, renderedContext } = builder.buildPrompt(context.painPayload, {
      outputLanguage: this.resolvedOptions.outputLanguage,
      coreGrounding,
      intentGrounding: intentSnapshot !== undefined,
      intentDoc,
      evidenceFirstAttribution,
    });

    const target = context.painPayload.diagnosisTarget;
    if (target?.hostKind === 'openclaw' && target.source === 'user_correction'
      && target.correctionEvidence?.referencesAssistantTurnId !== undefined) {
      // The assembler places the named reply last. Both entry clipping and
      // total-message limits can still remove evidence during rendering.
      const original = context.painPayload.conversationWindow.at(-1);
      const rendered = renderedContext.conversationWindow.at(-1);
      if (original?.role !== 'assistant' || !original.text?.trim()
        || rendered?.role !== 'assistant' || rendered.ts !== original.ts || rendered.text !== original.text) {
        throw new PDRuntimeError('context_assembly_failed',
          'correction_target_incomplete: restore the complete authorized reply within the diagnosis budget before retrying');
      }
    }
    const request: StartRunInput = {
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: message,
      contextItems: [],
      outputSchemaRef: 'diag-rootcause-output',
      // R1 (see diag-router-runner): clamp the one-shot request budget to the
      // remaining parent budget — Infinity when standalone (unchanged).
      timeoutMs: Math.min(this.resolvedOptions.timeoutMs, this.remainingParentBudgetMs()),
      systemPrompt,
    };
    // Hash the exact adapter request, not run identifiers or a configuration
    // proxy. The shared evidence projection excludes orchestration identity
    // and protocol/instruction text, but retains the actual rendered facts.
    const digest = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`;
    const evidence = (payload: DiagnosticianContextPayload) => {
      const local = context.replayLocalIdentity;
      const notes = (input: readonly string[]) => local === undefined ? input : input.map((note) => {
        // Only generated diagnostic annotations are normalized. Never replace
        // strings inside actual conversation turns or evidence excerpts.
        let normalized = note;
        for (const id of [local.painId, ...local.sourceRefs]) normalized = normalized.replaceAll(id, '<replay-local>');
        return normalized;
      });
      const evidenceTarget = payload.diagnosisTarget;
      const stableEvidenceRefs = new Set(evidenceTarget?.evidence?.map((item) => item.sourceRef) ?? []);
      const sourceRefs = local === undefined ? payload.sourceRefs : payload.sourceRefs.filter(
        (ref) => stableEvidenceRefs.has(ref) || !local.sourceRefs.includes(ref),
      );
      const fullTrace = payload.fullTrace ?? null;
      let traceEvidence: unknown = fullTrace;
      if (local !== undefined && fullTrace !== null) {
        const isV2Trace = (trace: FullTracePayload | FullTracePayloadV2): trace is FullTracePayloadV2 => Object.hasOwn(trace, 'sourcePainId');
        if (isV2Trace(fullTrace)) {
          if (fullTrace.sourcePainId === local.painId) {
            const { capturedAt: _capturedAt, ...rest } = fullTrace;
            traceEvidence = { ...rest, sourcePainId: '<replay-local>', ambiguityNotes: notes(rest.ambiguityNotes) };
          }
        } else if (fullTrace.painContext.painId === local.painId) {
          traceEvidence = { ...fullTrace, painContext: { ...fullTrace.painContext, painId: '<replay-local>' } };
        }
      }
      const anchor = payload.triggerBoundaryAnchor;
      // CLI replay ingress independently stamps its acceptance wall clock.
      // Retain actual source-bound earlier time, session and native ordinal.
      const localAcceptanceTime = local !== undefined && anchor?.triggeredAt !== undefined
        && Date.parse(anchor.triggeredAt) >= local.mintedAt;
      const anchorEvidence = localAcceptanceTime
        ? { sessionId: anchor?.sessionId, maxTurnIndex: anchor?.maxTurnIndex ?? null }
        : anchor ?? null;
      return {
        diagnosisTarget: evidenceTarget && local !== undefined && evidenceTarget.painId === local.painId
          ? { ...evidenceTarget, painId: '<replay-local>' } : evidenceTarget,
        conversationWindow: payload.conversationWindow,
        sourceRefs,
        ambiguityNotes: notes(payload.ambiguityNotes ?? []),
        fullTrace: traceEvidence,
        decisionChainEvidence: payload.decisionChainEvidence ?? null,
        triggerBoundaryAnchor: anchorEvidence,
      };
    };
    this.invocations.set(context, {
      message, payload: renderedContext,
      timePointProjectionDigest: digest(evidence(context.painPayload)),
      sharedEvidenceDigest: digest(evidence(renderedContext)),
      finalRequestDigest: digest(request),
      truncationWarnings: promptInput.truncationWarnings ?? [],
    });
    return this.runtimeAdapter.startRun(request);
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  protected override boundsInvocationInputPayload(): boolean {
    return true;
  }

  /** PRI-1319 (SPEC v1.1 §8.1) + dataset v0.2 S1: Stage A input auditability via runs.input_payload. */
  protected override getInvocationInputPayload(context: DiagRootCauseContext): string | undefined {
    const entry = this.invocations.get(context);
    if (!entry) return undefined;
    const { message } = entry;
    try {
      const parsed: unknown = JSON.parse(message);
      const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
      if (isRecord(parsed)) {
        const orderedEvidenceIds = [...collectTrustedEvidenceRefs(entry.payload)];
        const notes = Array.isArray(entry.payload.ambiguityNotes) ? entry.payload.ambiguityNotes : [];
        const exclusionReasons = [...new Set([...notes.filter((n) => typeof n === 'string' && (n.includes('truncat') || n.includes('excluded') || n.includes('boundary'))), ...(entry.truncationWarnings ?? [])])];
        const requestDigest = `sha256:${createHash('sha256').update(message, 'utf8').digest('hex')}`;
        const agentId = typeof this.resolvedOptions.agentId === 'string' ? this.resolvedOptions.agentId : null;
        const targetAnchor = entry.payload.triggerBoundaryAnchor;
        return JSON.stringify({
          ...parsed,
          orderedEvidenceIds,
          exclusionReasons,
          agentId,
          modelVersion: null,
          templateVersion: null,
          ...(targetAnchor !== undefined ? { triggerBoundaryAnchor: targetAnchor } : {}),
          requestDigest,
          timePointProjectionDigest: entry.timePointProjectionDigest,
          sharedEvidenceDigest: entry.sharedEvidenceDigest,
          finalRequestDigest: entry.finalRequestDigest,
        });
      }
    } catch {
      // Non-JSON message: preserve exact string verbatim.
    }
    return message;
  }

  async validateOutput(output: unknown, taskId: string, context: DiagRootCauseContext): Promise<PeerRunnerValidationResult> {
    const result = await this.validator.validate(output, taskId);

    // PRI-1059: structure is not provenance. Bind every cited evidence ref to
    // the context this run actually received; a copied prompt example (or any
    // fabricated reference) must fail before it can become a PIArtifact.
    const trustedRefs = collectTrustedEvidenceRefs(this.renderedPayload(context));
    const unbound = findUnboundEvidenceRefs(output, trustedRefs);
    const bindingErrors = formatUnboundEvidenceRefErrors(unbound);

    return {
      valid: result.valid && bindingErrors.length === 0,
      errors: [...result.errors, ...bindingErrors],
      errorCategory: (result.errorCategory as PDErrorCategory | undefined)
        ?? (bindingErrors.length > 0 ? 'output_invalid' : undefined),
      warnings: result.warnings,
    };
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: DiagRootCauseOutputV1,
    task: TaskRecord,
    contextHash: string,
    context: DiagRootCauseContext,
  ): Promise<PeerRunnerResult<DiagRootCauseOutputV1>> {
    const painPayload = this.renderedPayload(context);
    // Prepare lineage before the atomic publication (no candidate commit).
    let lineageArtifactIds: string[] = [];
    let lineageHasRejected = false;
    try {
      const lineageResult = await this.resolveLineageArtifactIds(taskId);
      lineageArtifactIds = lineageResult.ids;
      lineageHasRejected = lineageResult.hasRejected;
    } catch (lineageErr) {
      this.emitEvent('lineage_resolve_failed', taskId, {
        runId,
        errorMessage: lineageErr instanceof Error ? lineageErr.message : String(lineageErr),
      });
    }

    if (lineageHasRejected) {
      this.emitEvent('lineage_partial', taskId, {
        runId,
        resolvedCount: lineageArtifactIds.length,
        warning: 'Some dependency artifact queries were rejected; lineage may be incomplete',
      });
    }

    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    const resultRef = `${this.config.resultRefPrefix}://${runId}`;
    try {
      await this.stateManager.commitPIArtifactAndFinalize({
        fence: this.requireLeaseFence(),
        runId,
        resultRef,
        outputPayload: JSON.stringify(output),
        artifact: {
          artifactId,
          artifactKind: 'principle',
          sourceTaskId: taskId,
          lineageArtifactIds,
          validationStatus: 'pending',
          // SPEC v1.2 §6.3: `intentSnapshot` is a SERVER-authored sibling key of
          // the model output — the model schema has no such field, so it can
          // neither produce nor overwrite it.
          contentJson: JSON.stringify(this.composeArtifactContent({
            taskId,
            output,
            snapshot: context.intentSnapshot,
            painPayload,
          })),
          createdAt: now,
          updatedAt: now,
        },
      });
    } catch (artifactErr) {
      if (artifactErr instanceof PDRuntimeError && artifactErr.category === 'lease_conflict') throw artifactErr;
      this.emitEvent('artifact_write_failed', taskId, {
        runId,
        errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr),
      });
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'artifact_commit_failed',
        failureReason: `PIArtifact write failed: ${artifactErr instanceof Error ? artifactErr.message : String(artifactErr)}`,
      });
    }

    // 4. Emit diag_rootcause_task_succeeded telemetry
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: task.attemptCount,
      resultRef,
      rootCauseCategory: output.rootCauseCategory,
      causalChainDepth: output.causalChain.length,
    }, true);

    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: task.attemptCount,
    };
  }

  // ── Optional hooks ─────────────────────────────────────────────────────────

  /**
   * Compose the Stage A artifact body (SPEC v1.2 §6.3, TECH v1.1 §3.4,
   * unification SPEC §20.1 / §20.3, TECH §4.5.1 / §4.5.2).
   *
   * The model output is preserved EXCEPT for the two strategic keys, which are
   * server-owned:
   *   - `intentSnapshot`: the captured strategic basis, narrowed to the
   *     OWNER-AUTHORED sections the model declared relevant;
   *   - `intentTension`: kept only when it can be grounded in an authored
   *     section; `intentTension.intentDocHash` is ALWAYS the server hash.
   *
   * Both are removed entirely when the server holds no usable strategic basis
   * (flag off, template-only, or no snapshot). A model cannot anchor itself.
   */
   
  /**
   * Step 3 (Exp-2): server-computed deterministic evidence visibility map.
   * A pure RECORD of what the context assembler classified (`decisionBoundaryAt`,
   * per-turn and per-evidence `visibility`) — never from LLM output claims and
   * never re-derived here.
   */
  private static buildServerEvidenceVisibility(
    painPayload: DiagnosticianContextPayload,
  ): DeterministicEvidenceVisibilityRecord | undefined {
    const target = painPayload?.diagnosisTarget;
    const decisionBoundaryAt = parseIsoTimestampMs(target?.decisionBoundaryAt) !== null
      ? target?.decisionBoundaryAt?.trim()
      : undefined;
    const bySourceRef: Record<string, DeterministicEvidenceVisibilityEntry> = Object.create(null) as Record<
      string,
      DeterministicEvidenceVisibilityEntry
    >;

    // P2-2: the correction statement is an Owner clarification only when the
    // assembler stamped it as one (its verdict is `isOwnerManualCorrectionEvidence`).
    if (target?.correctionEvidence?.visibility === 'post_hoc_owner_clarification') {
      const occurredAt = parseIsoTimestampMs(target.correctionEvidence.occurredAt) !== null
        ? target.correctionEvidence.occurredAt?.trim()
        : undefined;
      bySourceRef.owner_correction = {
        visibility: 'post_hoc_owner_clarification',
        ...(occurredAt !== undefined ? { capturedAt: occurredAt } : {}),
        sourceKind: 'owner_correction',
      };
    }

    // Index conversationWindow turns using the exact evidence-ref-binding.ts
    // citation conventions plus `<sourceKind>:<ts>` so Stage A citations (including
    // non-Z timezone offsets) are deterministically anchored server-side.
    //
    // P1-1 / P2-2: the temporal classification of each turn is RECORDED from
    // the assembled context, never re-derived here. The context assembler is
    // the one authority that knows which timeline a turn belongs to (the
    // diagnostician's own run history is never classified) and which user turn
    // carries a credibly Owner-authored correction. Re-deriving from role +
    // timestamp alone used to label ordinary user turns as Owner
    // clarifications and run-history stubs as decision-time evidence.
    const window = painPayload?.conversationWindow ?? [];
    const refs = conversationEvidenceRefs(window);
    for (const [i, turn] of window.entries()) {
      const bindingRef = refs[i];
      const turnTs = parseIsoTimestampMs(turn.ts) !== null ? turn.ts.trim() : undefined;
      if (bindingRef === undefined || turnTs === undefined || turn.visibility === undefined) continue;
      const roleSourceKind: EvidenceSourceKind =
        turn.role === 'user' ? 'user_turn'
          : turn.role === 'assistant' ? 'assistant_turn'
            : turn.role === 'tool' ? 'tool_call'
              : 'system';
      // A user turn the assembler classified as post-hoc IS the Owner's
      // correction turn: carry the trusted classification, not `user_turn`.
      const sourceKind: EvidenceSourceKind =
        turn.visibility === 'post_hoc_owner_clarification' && roleSourceKind === 'user_turn'
          ? 'owner_correction'
          : roleSourceKind;
      const recordEntry: DeterministicEvidenceVisibilityEntry = {
        visibility: turn.visibility,
        capturedAt: turnTs,
        sourceKind,
      };
      if (!Object.hasOwn(bySourceRef, bindingRef)) bySourceRef[bindingRef] = recordEntry;
      // The role-kind alias stays the citation convention the model is told to
      // use; it resolves to the same trusted classification.
      const altRef = `${roleSourceKind}:${turnTs}`;
      if (!Object.hasOwn(bySourceRef, altRef)) bySourceRef[altRef] = recordEntry;
    }

    for (const entry of target?.evidence ?? []) {
      if (Object.hasOwn(bySourceRef, entry.sourceRef)) continue;
      // Recorded from the assembler's verdict (never re-derived here).
      if (entry.visibility === undefined) continue;
      const capturedAt = parseIsoTimestampMs(entry.capturedAt) !== null ? entry.capturedAt?.trim() : undefined;
      bySourceRef[entry.sourceRef] = {
        visibility: entry.visibility,
        ...(capturedAt !== undefined ? { capturedAt } : {}),
        sourceKind: 'evidence',
      };
    }

    // No third pass over the model's own citations (PR #2865 remediation,
    // P1-1 §5 / P2-1): re-deriving a classification from a timestamp embedded
    // in a cited ref used to label entries the context assembler had
    // deliberately left UNCLASSIFIED — the diagnostician's own run-history
    // stubs, or evidence whose explicit capture time is post-boundary. An
    // entry the assembler did not classify is unknown, full stop.

    if (decisionBoundaryAt === undefined && Object.keys(bySourceRef).length === 0) {
      return undefined;
    }
    return {
      ...(decisionBoundaryAt !== undefined ? { decisionBoundaryAt } : {}),
      bySourceRef: { ...bySourceRef },
    };
  }

  private composeArtifactContent(params: {
    readonly taskId: string;
    readonly output: DiagRootCauseOutputV1;
    readonly snapshot: IntentSnapshot | undefined;
    readonly painPayload: DiagnosticianContextPayload;
  }): Record<string, unknown> {
    const { taskId, output, snapshot, painPayload } = params;
    const serverEvidenceVisibility = DiagRootCauseRunner.buildServerEvidenceVisibility(painPayload);
    // P0 anti-spoofing: project model evidence entries strictly to `{ sourceRef, note }`
    // so LLM-authored `capturedAt` / `visibility` fields never survive into artifacts.
    const sanitizedEvidence = Array.isArray(output.evidence)
      ? output.evidence.map((entry) => ({ sourceRef: entry.sourceRef, note: entry.note }))
      : output.evidence;
    if (!snapshot) {
      // REVIEW FIX (PR #2652 P0-5) + P0-2: `intentSnapshot` AND `intentTension`
      // are server-authored. The output schema is permissive about extra keys,
      // so a model that emits its own strategic anchor must never have it
      // persisted as if the server had captured it. Dropping the tension is
      // what makes downstream relevance deterministically `not_configured`
      // instead of a fabricated `confirmed` conflict.
      const content: Record<string, unknown> = { ...output, evidence: sanitizedEvidence };
      delete content.intentSnapshot;
      delete content.intentTension;
      delete content.evidenceVisibility;
      delete content.decisionBoundaryAt;
      if (serverEvidenceVisibility !== undefined) {
        content.evidenceVisibility = serverEvidenceVisibility;
      }
      return content;
    }

    const authoredKeys = deriveAuthoredSnapshotSectionKeys(snapshot);
    const modelReportedHash = output.intentTension?.intentDocHash;
    // REVIEW FIX (PR #2652 P0-7, SPEC §9.6): a hash mismatch is not a cosmetic
    // replacement. The model judged a DIFFERENT document version, so its
    // strategic fields (`relatedIntentFields` included) are not evidence about
    // the current Owner intent. The tension is dropped, which makes the
    // downstream relevance derivation fall back to `insufficient_evidence`
    // instead of presenting another version's judgment as this version's.
    const hashMismatch = typeof modelReportedHash === 'string' && modelReportedHash !== snapshot.contentHash;
    if (hashMismatch) {
      this.emitEvent('intent_hash_mismatch', taskId, {
        snapshotContentHash: snapshot.contentHash,
        modelReportedHash,
        nextAction: 'The server-computed hash is authoritative; the model-reported value was discarded and the strategic judgment was downgraded to insufficient_evidence.',
      });
    }

    const declared = hashMismatch
      ? []
      : (output.intentTension?.relatedIntentFields ?? []).filter(
          (section): section is IntentRelatedField => typeof section === 'string',
        );
    const accepted = declared.filter((section) => authoredKeys.has(section));
    const rejected = declared.filter((section) => !authoredKeys.has(section));

    if (rejected.length > 0) {
      // SPEC §20.1: an invalid reference is refused, and the refusal is
      // observable. A partial refusal keeps only the grounded part.
      this.emitEvent('intent_sections_rejected', taskId, {
        rejectedSectionKeys: rejected,
        acceptedSectionKeys: accepted,
        authoredSectionKeys: [...authoredKeys],
        nextAction: 'Only Owner-authored INTENT.md sections can support a strategic judgment; fill in the rejected sections or drop them from the claim.',
      });
    }

    // SPEC §20.1: all references rejected → no grounded tension at all. Removing
    // it is what yields `insufficient_evidence` downstream (`not_applicable`
    // would falsely claim the model deliberately found no relation).
    const droppedNoValidSections = declared.length > 0 && accepted.length === 0;
    if (droppedNoValidSections) {
      this.emitEvent('intent_tension_dropped_no_valid_sections', taskId, {
        declaredSectionKeys: declared,
        authoredSectionKeys: [...authoredKeys],
        nextAction: 'The model grounded its tension only in missing/template sections; the judgment was discarded and relevance degrades to insufficient_evidence.',
      });
    }

    const intentTension = hashMismatch || droppedNoValidSections
      ? undefined
      : output.intentTension
        ? { ...output.intentTension, relatedIntentFields: accepted, intentDocHash: snapshot.contentHash }
        : undefined;

    const result: Record<string, unknown> = {
      ...output,
      evidence: sanitizedEvidence,
      ...(intentTension !== undefined ? { intentTension } : { intentTension: undefined }),
      // A declaration whose references were ALL rejected must stay explicitly
      // empty — falling back to the full capture would re-admit the very
      // sections the server just refused.
      intentSnapshot: droppedNoValidSections
        ? emptyIntentSnapshotSections(snapshot)
        : filterIntentSnapshotSections(snapshot, accepted),
    };
    delete result.evidenceVisibility;
    delete result.decisionBoundaryAt;
    if (serverEvidenceVisibility !== undefined) {
      result.evidenceVisibility = serverEvidenceVisibility;
    }
    return result;
  }

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown): void {
    injectRunnerLineageIfAbsent(untrustedOutput, 'taskId', taskId);
  }

  protected override emitSuccessTelemetry(taskId: string, output: DiagRootCauseOutputV1, _context: DiagRootCauseContext): void {
    this.emitEvent('rootcause_completed', taskId, {
      rootCauseCategory: output.rootCauseCategory,
      causalChainDepth: output.causalChain.length,
    });
  }
}
