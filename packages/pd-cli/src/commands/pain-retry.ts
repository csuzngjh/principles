/**
 * pd pain retry command — Retry a failed diagnosis by pain ID.
 *
 * Looks up the diagnostician task for a given painId, validates retry eligibility,
 * then delegates to the existing diagnose run logic.
 *
 * Usage:
 *   pd pain retry --pain-id <painId> --workspace <path> --runtime <kind> [runtime flags] [--json] [--force]
 *
 * IMPORTANT: --runtime is required (no default). test-double would generate fake
 * candidates/ledger in a real workspace, so it must be explicitly requested.
 */
import {
  RuntimeStateManager,
  TestDoubleRuntimeAdapter,
  PiAiRuntimeAdapter,
  PDRuntimeError,
  isRuntimeConfigError,
  CandidateIntakeService,
  pendingOwnerDecision,
  validateRecommendationKind,
  run as diagnoseRun,
  SPLIT_PIPELINE_TOTAL_TIMEOUT_MS,
  resolveDiagnosticianCapability,
  PrincipleTreeLedgerAdapter,
  SqliteDeadLetterStore,
  PainSignalBridge,
  recoverFailedTask,
  persistPainDiagnosis,
  createBridgeTelemetryEventEmitter,
  createReuseRecommendationHook,
  pdProviderCredentials,
  type PainDetectedData,
  type PainSignalBridgeResult,
  type DeadLetterRow,
  // SPEC-PD-PIPELINE-SPINE-001 §4.3 (PRI-1292): the ONE cache-free diagnostician
  // runner assembly shared with the cached-bridge factory and `pd diagnose run`.
  createDiagnosticianRunnerBundle,
} from '@principles/core/runtime';
import type { PDRuntimeAdapter, RuntimeConfig } from '@principles/core/runtime';
import { resolveWorkspacePipelineHostDeps, isAutomaticPainSubmissionAuthorized } from '@principles/host-runtime';
import type { Command } from 'commander';
import { loadPdConfig, resolvePromptFullPipelineSeedMode } from '../services/pd-config-loader.js';
import { resolveRuntimeFromPdConfig } from '../services/resolve-runtime-from-pd-config.js';
import type { PDTaskStatus } from '@principles/core/runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { enforceFullAdmissionForWrite } from '../services/admission-write-gate.js';
import { checkAdmissionGate } from './admission-gate.js';
import * as path from 'path';

// ── Types ──────────────────────────────────────────────────────────────────────

interface PainRetryOptions {
  painId: string;
  workspace?: string;
  json?: boolean;
  force?: boolean;
  /** SPEC-CODEX-PAIN-CLOSURE-001 CR-06: explicit Owner statement for authorized recovery. */
  ownerStatement?: string;
  /** CR-06: zero-mutation recovery preview. */
  dryRun?: boolean;
  /** CR-06: explicit confirmation for the mutating statement-based recovery. */
  confirm?: boolean;
  runtime?: string;
  provider?: string;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  maxRetries?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

/** Allowed task statuses for retry without --force. */
const RETRYABLE_STATUSES: ReadonlySet<PDTaskStatus> = new Set([
  'retry_wait',
  'failed',
  'needs_human_review',
]);

/**
 * Resolve a painId to a diagnostician taskId.
 *
 * Convention: task_id = `diagnosis_<painId>` (see PainToPrincipleService).
 * If the painId already has the `diagnosis_` prefix, reject to avoid double-prefixing.
 */
function resolveTaskIdFromPainId(painId: string): { taskId: string } | { reason: string; nextAction: string } {
  if (painId.startsWith('diagnosis_')) {
    return {
      reason: `painId '${painId}' already has 'diagnosis_' prefix — this looks like a taskId, not a painId`,
      nextAction: `Use the raw painId (without 'diagnosis_' prefix), or use 'pd diagnose run --task-id ${painId}' directly`,
    };
  }
  return { taskId: `diagnosis_${painId}` };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return value as a non-blank string if it is one, otherwise null. */
function readNonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * Validate that an unknown value (read from dead_letter_pains.pain_data) has
 * the shape of PainDetectedData.
 *
 * rc-1: Treat parsed JSON as unknown.
 * rc-2: No `as` bypass — use typeof checks and literal narrowing.
 * rc-3: Required fields (painId, painType, source, reason) fail loud.
 * rc-5: Use Object.hasOwn for field presence checks on untrusted objects.
 */
function parsePainDetectedData(value: unknown):
  | { valid: true; data: PainDetectedData }
  | { valid: false; error: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {
      valid: false,
      error: `painData is not an object (got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value})`,
    };
  }
  const obj = value as Record<string, unknown>;

  // Detect dead-letter error envelopes from SqliteDeadLetterStore parse/serialize failures.
  if (Object.hasOwn(obj, '__deadLetterParseError') || Object.hasOwn(obj, '__deadLetterSerializeError')) {
    return {
      valid: false,
      error: `painData contains dead-letter error envelope: ${JSON.stringify(obj)}`,
    };
  }

  // Required string fields
  if (typeof obj.painId !== 'string' || obj.painId.trim().length === 0) {
    return { valid: false, error: `painData.painId is not a non-blank string (got ${JSON.stringify(obj.painId)})` };
  }
  if (typeof obj.source !== 'string') {
    return { valid: false, error: `painData.source is not a string (got ${JSON.stringify(obj.source)})` };
  }
  if (typeof obj.reason !== 'string') {
    return { valid: false, error: `painData.reason is not a string (got ${JSON.stringify(obj.reason)})` };
  }

  // painType: narrow to literal union without `as`.
  const painTypeRaw = obj.painType;
  if (painTypeRaw !== 'tool_failure' && painTypeRaw !== 'dispatch_error'
      && painTypeRaw !== 'subagent_error' && painTypeRaw !== 'user_frustration'
      && painTypeRaw !== 'principle_deviation' && painTypeRaw !== 'unclassified') {
    return { valid: false, error: `painData.painType is not a valid pain type (got ${JSON.stringify(painTypeRaw)})` };
  }
  // After the narrowing check above, TypeScript infers painTypeRaw as the literal union.
  const painType: PainDetectedData['painType'] = painTypeRaw === 'dispatch_error' ? 'tool_failure' : painTypeRaw;

  // Keep the same anchor invariant as the ingress parser: a principle deviation
  // must retain its principle reference, and no other pain type may carry one.
  let deviationAnchor: PainDetectedData['deviationAnchor'];
  if (Object.hasOwn(obj, 'deviationAnchor')) {
    if (painType !== 'principle_deviation') {
      return { valid: false, error: 'anchor_invalid: deviationAnchor is only allowed when painType is principle_deviation' };
    }
    const anchor = obj.deviationAnchor;
    if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) {
      return { valid: false, error: 'anchor_invalid: deviationAnchor must be an object' };
    }
    const anchorRecord = anchor as Record<string, unknown>;
    if (typeof anchorRecord.principleId !== 'string' || anchorRecord.principleId.length === 0
      || typeof anchorRecord.principleVersion !== 'string' || anchorRecord.principleVersion.length === 0) {
      return { valid: false, error: 'anchor_invalid: deviationAnchor requires non-empty principleId and principleVersion' };
    }
    deviationAnchor = {
      principleId: anchorRecord.principleId,
      principleVersion: anchorRecord.principleVersion,
    };
  } else if (painType === 'principle_deviation') {
    return { valid: false, error: 'anchor_invalid: principle_deviation requires deviationAnchor{principleId, principleVersion}' };
  }

  // Build the typed object field-by-field. Optional fields are added only when present and valid.
  const data: PainDetectedData = {
    painId: obj.painId,
    painType,
    source: obj.source,
    reason: obj.reason,
    ...(deviationAnchor ? { deviationAnchor } : {}),
  };

  if (Object.hasOwn(obj, 'score')) {
    if (typeof obj.score !== 'number' || !Number.isFinite(obj.score)) {
      return { valid: false, error: `painData.score is not a finite number (got ${JSON.stringify(obj.score)})` };
    }
    data.score = obj.score;
  }
  if (Object.hasOwn(obj, 'sessionId')) {
    if (typeof obj.sessionId !== 'string') return { valid: false, error: 'painData.sessionId is not a string' };
    data.sessionId = obj.sessionId;
  }
  if (Object.hasOwn(obj, 'agentId')) {
    if (typeof obj.agentId !== 'string') return { valid: false, error: 'painData.agentId is not a string' };
    data.agentId = obj.agentId;
  }
  if (Object.hasOwn(obj, 'taskId')) {
    if (typeof obj.taskId !== 'string') return { valid: false, error: 'painData.taskId is not a string' };
    data.taskId = obj.taskId;
  }
  if (Object.hasOwn(obj, 'traceId')) {
    if (typeof obj.traceId !== 'string') return { valid: false, error: 'painData.traceId is not a string' };
    data.traceId = obj.traceId;
  }
  if (Object.hasOwn(obj, 'provenance')) {
    const prov = obj.provenance;
    // host_context_bound is the current value (SPEC §12); the legacy
    // openclaw_context_bound spelling remains valid for replay of old dead letters.
    if (prov !== 'host_context_bound' && prov !== 'openclaw_context_bound' && prov !== 'owner_reported_no_host_trace' && prov !== 'automatic_hook'
      && prov !== 'agent_reported_owner_approved') {
      return { valid: false, error: `painData.provenance is not a known literal (got ${JSON.stringify(prov)})` };
    }
    data.provenance = prov === 'openclaw_context_bound' ? 'host_context_bound' : prov;
  }
  if (Object.hasOwn(obj, 'evidence')) {
    if (!Array.isArray(obj.evidence)) {
      return { valid: false, error: 'painData.evidence is not an array' };
    }
    // Validate each entry has the PainEvidenceEntry shape { sourceRef: string, note: string }.
    const evidence: { sourceRef: string; note: string }[] = [];
    for (let i = 0; i < obj.evidence.length; i++) {
      const entry = obj.evidence[i];
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return { valid: false, error: `painData.evidence[${i}] is not an object` };
      }
      const e = entry as Record<string, unknown>;
      if (typeof e.sourceRef !== 'string' || typeof e.note !== 'string') {
        return { valid: false, error: `painData.evidence[${i}] missing string fields sourceRef/note` };
      }
      evidence.push({ sourceRef: e.sourceRef, note: e.note });
    }
    data.evidence = evidence;
  }

  return { valid: true, data };
}

/** Output a refused/not_found result, respecting --json mode. Exits with code 1. */
function refuseExit(opts: PainRetryOptions, payload: { status?: string; painId: string; taskId?: string; reason: string; message?: string; nextAction: string }): void {
  if (opts.json) {
    console.log(JSON.stringify({
      status: payload.status ?? 'refused',
      painId: payload.painId,
      taskId: payload.taskId ?? null,
      reason: payload.reason,
      ...(payload.message ? { message: payload.message } : {}),
      nextAction: payload.nextAction,
    }));
  } else {
    console.error(`error: ${payload.message ?? payload.reason}`);
    // PRI-638: the reason must be visible in text mode too — an Owner kill
    // switch (capability_disabled) must not read like a runtime fault.
    console.error(`reason: ${payload.reason}`);
    console.error(`nextAction: ${payload.nextAction}`);
  }
  process.exit(1);
}

// ── Handler ────────────────────────────────────────────────────────────────────

export async function handlePainRetry(opts: PainRetryOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);

  // Step 1: Resolve painId → taskId
  const resolution = resolveTaskIdFromPainId(opts.painId);
  // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (taskId vs reason/nextAction)
  if ('reason' in resolution) {
    return refuseExit(opts, { painId: opts.painId, reason: resolution.reason, nextAction: resolution.nextAction });
  }

  const { taskId } = resolution;

  // PRI-638: the capability gate comes BEFORE runtime resolution. Previously an
  // Owner-disabled Diagnostician surfaced here as `missing_runtime` ("no
  // .pd/config.yaml runtime binding found"), which told the Owner their config
  // was broken when they had deliberately switched the agent off. This reads the
  // same canonical authority (`internalAgents.agents.diagnostician.enabled`) the
  // runtime factory uses — the CLI owns no kill switch of its own.
  const capability = resolveDiagnosticianCapability(
    (() => {
      const loaded = loadPdConfig(workspaceDir);
      return loaded.ok ? loaded.effective : loaded.defaults;
    })(),
  );
  if (!capability.available) {
    return refuseExit(opts, {
      painId: opts.painId,
      taskId,
      reason: capability.reason,
      message: capability.message,
      nextAction: capability.nextAction,
    });
  }

  // Step 2: Look up task and validate
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    let task = await stateManager.getTask(taskId);

    // Dead letter replay: when no task exists, check if the pain signal was
    // persisted to dead_letter_pains (rc-9: no silent failure in pain.ts).
    // If found, replay it through PainSignalBridge.onPainDetected.
    let deadLetterReplay: { data: PainDetectedData; row: DeadLetterRow } | null = null;
    if (!task) {
      const dlStore = new SqliteDeadLetterStore(stateManager.connection);
      const dlRow = dlStore.getByPainId(opts.painId);
      if (!dlRow) {
        return refuseExit(opts, {
          status: 'not_found',
          painId: opts.painId,
          taskId,
          reason: 'task_not_found',
          message: `No task found for painId '${opts.painId}' (looked for taskId '${taskId}') and no dead letter found`,
          nextAction: `Verify the painId is correct. Use 'pd task list --kind diagnostician' to see all diagnostician tasks.`,
        });
      }
      const parseResult = parsePainDetectedData(dlRow.painData);
      if (!parseResult.valid) {
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: 'dead_letter_corrupt',
          message: `Dead letter for painId '${opts.painId}' has corrupt painData: ${parseResult.error}`,
          nextAction: `The dead letter row cannot be replayed. Inspect the dead_letter_pains table directly: SELECT * FROM dead_letter_pains WHERE pain_id = '${opts.painId}'`,
        });
      }
      deadLetterReplay = { data: parseResult.data, row: dlRow };
      // B-class authorization (Pain Ingress SPEC §9.6): replaying an
      // automatic_hook dead letter re-runs the automatic submission chain —
      // the retry cannot upgrade it past the Workspace authorization gate.
      // Other provenances carry intrinsic Owner authorization.
      if (deadLetterReplay.data.provenance === 'automatic_hook'
        && !isAutomaticPainSubmissionAuthorized(workspaceDir)) {
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: 'auto_pain_unauthorized',
          message: 'dead letter is an automatic_hook submission and features.automatic_pain_submission is off',
          nextAction: 'Enable features.automatic_pain_submission in .pd/config.yaml to replay automatic-Pain submissions; the dead letter is kept.',
        });
      }
    }

    if (task && task.taskKind !== 'diagnostician') {
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: 'wrong_task_kind',
        message: `Task '${taskId}' is not a diagnostician task (taskKind='${task.taskKind}')`,
        nextAction: `pd pain retry only retries diagnostician tasks. Use 'pd diagnose run --task-id ${taskId}' for other task kinds.`,
      });
    }

    // For dead letter replay there is no prior task; synthesize a status so the
    // existing logging/output paths have a non-null value to print.
    const previousTaskStatus: PDTaskStatus | 'dead_lettered' = task ? task.status : 'dead_lettered';
    const previousLastError = task ? (task.lastError ?? null) : null;
    // Authorized statement-based recovery of a succeeded task (CR-06): set by
    // the pure-validation block above, applied ONLY after runtime/config/
    // material checks pass (review S2: never mutate-then-refuse).
    let recoveryPlanned: { statement: string; priorStatus: PDTaskStatus } | null = null;

    // SPEC-CODEX-PAIN-CLOSURE-001 CR-06: authorized bounded recovery with an
    // explicit Owner statement. The statement is validated the same way as
    // `pd pain record --owner-statement` (non-empty, ≤500 chars, REJECTED —
    // never truncated). --dry-run is a zero-mutation preview; the mutating
    // recovery of a succeeded task additionally requires --confirm.
    if (opts.ownerStatement !== undefined) {
      const MAX_OWNER_STATEMENT_CHARS = 500;
      if (opts.ownerStatement.trim().length === 0) {
        return refuseExit(opts, {
          painId: opts.painId, taskId,
          reason: 'owner_statement_empty',
          message: '--owner-statement must be non-empty',
          nextAction: 'Submit the Owner verbatim words, or omit the flag.',
        });
      }
      if (opts.ownerStatement.length > MAX_OWNER_STATEMENT_CHARS) {
        return refuseExit(opts, {
          painId: opts.painId, taskId,
          reason: 'owner_statement_too_long',
          message: `--owner-statement must be at most ${MAX_OWNER_STATEMENT_CHARS} characters (got ${opts.ownerStatement.length}); the Owner intent is never silently truncated`,
          nextAction: 'Shorten the statement and resubmit.',
        });
      }
      if (opts.dryRun === true) {
        // Zero governance mutation (A15 dry-run contract): report what exists
        // and what the recovery WOULD reference.
        const candidates = await stateManager.getCandidatesByTaskId(taskId);
        const candidatePreviews: Record<string, unknown>[] = [];
        for (const candidate of candidates) {
          const admission = await stateManager.getAdmissionDocument(candidate.candidateId);
          const document = admission.ok ? admission.document : null;
          const current = document !== null ? document.evaluations.find((e) => e.evaluationId === document.currentEvaluationId) : undefined;
          candidatePreviews.push({
            candidateId: candidate.candidateId,
            status: candidate.status,
            recommendationKind: candidate.rawRecommendationKind,
            admission: current !== undefined
              ? { decision: current.decision, reason: current.reason, evaluatedAt: current.evaluatedAt, policyVersion: current.policyVersion, ownerStatementPresent: current.ownerStatementPresent }
              : { recorded: false, note: '历史准入处置未记录（pre-CR-03 记录或处置未持久化）' },
            processing: document?.processing !== undefined ? { state: document.processing.state, attempts: document.processing.attempts } : { state: 'unknown' },
          });
        }
        const dryRunReport = {
          status: 'dry-run',
          painId: opts.painId,
          taskId,
          taskStatus: task ? task.status : 'dead_lettered',
          ownerStatement: { provided: true, chars: opts.ownerStatement.length, classification: 'owner_statement', channel: 'cli_owner_statement' },
          candidates: candidatePreviews,
          planned: [
            're-run the diagnosis with the Owner statement attached (new run/attempt lineage; the prior diagnosis, artifacts and admission history are preserved)',
            'append a NEW admission evaluation version keyed by the new material fingerprint (the previous decision stays queryable; currentEvaluationId moves forward)',
            'admitted candidates proceed through the unchanged reuse gate and type routing',
          ],
          governanceMutation: 'none',
        };
        if (opts.json) console.log(JSON.stringify(dryRunReport, null, 2));
        else console.log(JSON.stringify(dryRunReport, null, 2));
        return;
      }
      // SPEC review S2 fix: PURE validation only here — the task is NOT
      // mutated before runtime/config/material checks pass. The authorized
      // reopen happens after every check, at the family-recovery point below
      // (a failure must leave the original state and input untouched).
      if (task && task.status === 'succeeded') {
        if (opts.confirm !== true && opts.force !== true) {
          return refuseExit(opts, {
            painId: opts.painId, taskId,
            reason: 'recovery_confirmation_required',
            message: 'Statement-based recovery of a succeeded task is a governance mutation; explicit confirmation is required.',
            nextAction: `Preview with --dry-run first, then add --confirm: pd pain retry --pain-id ${opts.painId} --owner-statement <text> --confirm`,
          });
        }
        recoveryPlanned = {
          statement: opts.ownerStatement,
          priorStatus: task.status,
        };
      }
    }

    if (task && task.status === 'succeeded' && !opts.force && recoveryPlanned === null) {
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: 'already_succeeded',
        message: `Task '${taskId}' already succeeded. Use --force to re-run a succeeded task.`,
        nextAction: `Add --force to retry: pd pain retry --pain-id ${opts.painId} --force`,
      });
    }

    if (task && !RETRYABLE_STATUSES.has(task.status) && task.status !== 'succeeded' && recoveryPlanned === null) {
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: 'status_not_retryable',
        message: `Task '${taskId}' has status '${task.status}' which is not retryable. Retryable statuses: ${[...RETRYABLE_STATUSES].join(', ')}`,
        nextAction: `Wait for the task to reach a terminal state, or use 'pd diagnose run --task-id ${taskId}' directly.`,
      });
    }

    // Step 3: Resolve runtime kind

    // P1 fix: pd pain retry must NOT default to test-double.
    // This command is for real workspace pain fixes — test-double would generate
    // fake candidates/ledger in a real .pd/state.db. Require explicit --runtime
    // or fall back to .pd/config.yaml.
    let runtimeKind = opts.runtime;
    if (!runtimeKind) {
      const resolved = resolveRuntimeFromPdConfig(workspaceDir);
      if (!isRuntimeConfigError(resolved.result) && resolved.result.runtimeKind) {
        ({ runtimeKind } = resolved.result);
      }
    }

    if (!runtimeKind) {
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: 'missing_runtime',
        message: 'No --runtime specified and no .pd/config.yaml runtime binding found. pd pain retry must not default to test-double to prevent fake data in real workspaces.',
        nextAction: `Specify --runtime explicitly: pd pain retry --pain-id ${opts.painId} --runtime pi-ai --provider <provider> --model <model> --apiKeyEnv <ENV>`,
      });
    }

    // Step 4: Build runtime adapter
    let runtimeAdapter: PDRuntimeAdapter;

    if (runtimeKind === 'openclaw-cli') {
      // ADR-0029: the backend that spawned a host CLI agent session is retired.
      // Refuse rather than silently substituting pi-ai (rc-9, cli-5).
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: 'retired_runtime_kind',
        message: "The 'openclaw-cli' runtime backend is retired (ADR-0029): PD runs internal agents only on its own pi-ai runtime.",
        nextAction: 'Use --runtime pi-ai --provider <provider> --model <model> --apiKeyEnv <ENV>, or omit --runtime to resolve a pi-ai profile from .pd/config.yaml',
      });
    } else if (runtimeKind === 'test-double') {
      runtimeAdapter = new TestDoubleRuntimeAdapter({
        onPollRun: (_runId: string) => ({
          runId: _runId,
          status: 'succeeded',
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
        }),
        onFetchOutput: (_runId: string) => ({
          runId: _runId,
          payload: {
            // PRI-1146: V2 is the only accepted contract (closed root — no
            // taskId; every rec carries a unique artifact-local ref; the rule
            // rec carries a structured association).
            schemaVersion: 'diagnostician-output-v2',
            valid: true,
            diagnosisId: `diag-retry-${Date.now()}`,
            summary: 'CLI retry test diagnosis — validate tool arguments before execution',
            rootCause: 'Test root cause — missing argument validation',
            violatedPrinciples: [],
            evidence: [{ sourceRef: `pain://${taskId}`, note: 'CLI retry test evidence' }],
            recommendations: [
              { kind: 'principle', description: 'Always validate tool arguments before execution to prevent silent failures', recommendationRef: 'principle-1', abstractedPrinciple: 'Validate tool arguments before execution.' },
              { kind: 'rule', description: 'Use schema validation for external inputs', recommendationRef: 'rule-1', triggerPattern: 'external input', action: 'Run schema validation before use',
                principleAssociation: { status: 'linked', relation: 'implements', target: { type: 'recommendation_ref', recommendationRef: 'principle-1' }, rationale: 'Schema validation operationalizes argument validation.', evidenceRefs: [`pain://${taskId}`] } },
            ],
            confidence: 0.9,
          },
        }),
      });
    } else if (runtimeKind === 'pi-ai') {
      const resolved = resolveRuntimeFromPdConfig(workspaceDir);
      for (const w of resolved.legacyWarnings) console.warn(`[pd pain retry] ${w}`);

      let policyConfig: RuntimeConfig | null = null;
      if (!isRuntimeConfigError(resolved.result)) {
        policyConfig = resolved.result;
      } else {
        console.warn(`[pd pain retry] .pd/config.yaml resolution failed: ${resolved.result.message}. Using CLI flags if provided.`);
      }

      const provider = opts.provider ?? policyConfig?.provider;
      const model = opts.model ?? policyConfig?.model;
      const apiKeyEnv = opts.apiKeyEnv ?? policyConfig?.apiKeyEnv;
      const baseUrl = opts.baseUrl ?? policyConfig?.baseUrl;
      const maxRetries = opts.maxRetries ?? policyConfig?.maxRetries;
      const maxTokens = opts.maxTokens ?? policyConfig?.maxTokens;
      const effectiveTimeoutMs = opts.timeoutMs ?? policyConfig?.timeoutMs;
      const fallbackProfiles = opts.provider !== undefined || opts.model !== undefined || opts.apiKeyEnv !== undefined || opts.baseUrl !== undefined ? undefined : policyConfig?.fallbackProfiles;

      // Validate required string fields: must be non-blank strings
      const missing: string[] = [];
      if (readNonBlankString(provider) === null) missing.push('provider');
      if (readNonBlankString(model) === null) missing.push('model');
      if (readNonBlankString(apiKeyEnv) === null) missing.push('apiKeyEnv');
      if (missing.length > 0) {
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: `missing_required_config: ${missing.join(', ')}`,
          message: `Missing or blank required pi-ai config: ${missing.join(', ')}`,
          nextAction: `Pass via --flag or add to .pd/config.yaml. Example: pd pain retry --pain-id ${opts.painId} --runtime pi-ai --provider openrouter --model anthropic/claude-sonnet-4 --apiKeyEnv OPENROUTER_API_KEY`,
        });
      }

      // Validate numeric options: must be finite, integer, non-negative if provided
      const invalidNumeric: string[] = [];
      if (maxRetries !== undefined && maxRetries !== null && !(Number.isFinite(maxRetries) && Number.isInteger(maxRetries) && maxRetries >= 0)) {
        invalidNumeric.push(`maxRetries (got: ${maxRetries})`);
      }
      if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs !== null && !(Number.isFinite(effectiveTimeoutMs) && effectiveTimeoutMs > 0)) {
        invalidNumeric.push(`timeoutMs (got: ${effectiveTimeoutMs})`);
      }
      if (maxTokens !== undefined && maxTokens !== null && !(Number.isFinite(maxTokens) && maxTokens > 0)) {
        invalidNumeric.push(`maxTokens (got: ${maxTokens})`);
      }
      if (invalidNumeric.length > 0) {
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: `invalid_numeric_config: ${invalidNumeric.join(', ')}`,
          message: `Invalid numeric pi-ai config: ${invalidNumeric.join(', ')}. maxRetries must be a non-negative integer; timeoutMs and maxTokens must be positive numbers.`,
          nextAction: 'Fix the numeric values and retry.',
        });
      }

      // After validation, these are guaranteed non-blank strings.
      const validProvider = readNonBlankString(provider);
      const validModel = readNonBlankString(model);
      const validApiKeyEnv = readNonBlankString(apiKeyEnv);
      if (validProvider === null || validModel === null || validApiKeyEnv === null) {
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: 'internal_validation_error',
          message: 'Internal error: validated string fields became null after validation.',
          nextAction: 'This should not happen. Please report this bug.',
        });
      }

      const resolvedApiKey = pdProviderCredentials.resolve(validApiKeyEnv);
      if (resolvedApiKey.value === null && !fallbackProfiles?.length) {
        const detail =
          resolvedApiKey.error !== undefined ? ` (${resolvedApiKey.error})` : '';
        return refuseExit(opts, {
          painId: opts.painId,
          taskId,
          reason: 'missing_api_key',
          message: `API key for '${validApiKeyEnv}' is not set in env or ~/.pd/credentials.yaml${detail}`,
          nextAction: `Set ${validApiKeyEnv} in the environment, or save it in the console (writes ~/.pd/credentials.yaml)`,
        });
      }

      runtimeAdapter = new PiAiRuntimeAdapter({
        provider: validProvider,
        model: validModel,
        apiKeyEnv: validApiKeyEnv,
        baseUrl,
        maxRetries,
        maxTokens,
        timeoutMs: effectiveTimeoutMs,
        workspace: workspaceDir,
        runtimeProfileId: policyConfig?.runtimeProfileId, fallbackProfiles,
        onProfileFailover: event => console.warn(JSON.stringify({ runtimeProfileAttempt: event })),
        // PRI-633: profile systemPrompt rides as the append layer (config-only;
        // no CLI flag — same sourcing as the other profile fields' fallback).
        ...(policyConfig?.systemPrompt ? { systemPrompt: policyConfig.systemPrompt } : {}),
      });
    } else {
      return refuseExit(opts, {
        painId: opts.painId,
        taskId,
        reason: `unknown_runtime: '${runtimeKind}'`,
        message: `Unknown runtime kind '${runtimeKind}'`,
        nextAction: 'Supported runtimes: pi-ai, test-double',
      });
    }

    // Step 5: Build runner and execute (same as diagnose run)
    // BUG-1 (PRI-442): extract effectiveConfig so ADR-0019 LLM rate-limit
    // degradation (isDegradationEnabled in base-peer-runner) can read the
    // diagnostician_llm_degradation feature flag. Without this, the runners
    // receive no effectiveConfig and degradation silently never fires.
    // CR-1 (CodeRabbit P2, rc-9): warn when config load failed so the
    // fallback to defaults is observable — no silent degradation.
    const configLoadResult = loadPdConfig(workspaceDir);
    if (!configLoadResult.ok) {
      const errSummary = configLoadResult.errors
        .map((e) => `${e.path}: ${e.reason}`)
        .join('; ');
      console.warn(
        `[pd pain retry] .pd/config.yaml at ${configLoadResult.configPath} is malformed — falling back to default feature flags. Errors: ${errSummary}. Next action: ${configLoadResult.errors[0]?.nextAction ?? 'fix config errors and retry'}`,
      );
    }
    const effectiveConfig = configLoadResult.ok ? configLoadResult.effective : configLoadResult.defaults;

    // Stage A pain_diagnoses ledger persistence is unconditionally enabled.
    const diagnosisPersistenceEnabled = true;

    const resolvedKind = typeof runtimeAdapter.kind === 'function' ? runtimeAdapter.kind() : runtimeKind;
    // PRI-638: implementation selection is gone. The split pipeline is the only
    // Diagnostician implementation, so it always runs with its documented
    // 3-stage budget; `diagnostician_split_pipeline` no longer selects a runner
    // nor disables capability (the capability gate above owns that).
    const perStageTimeoutMs = SPLIT_PIPELINE_TOTAL_TIMEOUT_MS / 3;

    // SPEC-PD-PIPELINE-SPINE-001 §4.2/§4.3 (PRI-1292 Phase 2A): the ~100-line
    // hand-rolled Diag*Runner + SplitDiagnosticianRunner assembly is replaced
    // by the ONE cache-free bundle the cached-bridge factory and `pd diagnose
    // run` use. The five host collaborators come from the ONE workspace deps
    // resolver — the dead-letter bridge below reuses the SAME authorization
    // instance and telemetry sink. This command owns stateManager (created +
    // initialized above), so the bundle reuses its connection and dispose()
    // never closes it — the outer finally keeps the original ownership.
    // PRI-1146 (round 2, P1-01): the workspace-scoped sink persists allowlisted
    // runner events instead of dropping them in the unsubscribed singleton.
    // PRI-1232 / SPEC §9.2: the neutral host reader rides along so a task
    // WITHOUT a persisted snapshot may capture one when the flag is on; a task
    // WITH a snapshot keeps its original strategic basis (SPEC §6.6).
    const hostDeps = resolveWorkspacePipelineHostDeps({ workspaceDir, effectiveConfig });
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    const bundle = await createDiagnosticianRunnerBundle({
      workspaceDir,
      ledgerAdapter,
      owner: 'pd-cli-pain-retry',
      runtimeAdapter,
      runtimeKind: resolvedKind,
      stageTimeoutMs: perStageTimeoutMs,
      effectiveConfig,
      stateManager,
      intentDocReader: hostDeps.intentDocReader,
      trajectoryTurnReader: hostDeps.trajectoryTurnReader,
      sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
      decisionChainEvidenceReader: hostDeps.decisionChainEvidenceReader,
      telemetrySink: hostDeps.telemetrySink,
    });
    const { runner } = bundle;

    // ── Dead letter replay branch ──────────────────────────────────────────
    // When task was null but a dead letter was found, replay the pain signal
    // through PainSignalBridge.onPainDetected instead of calling diagnoseRun.
    // On success/failure, markRetried updates the dead_letter_pains row.
    if (deadLetterReplay) {
      const dlStore = new SqliteDeadLetterStore(stateManager.connection);
      if (!opts.json) {
        console.log(`\nReplaying dead letter pain: ${opts.painId}`);
        console.log(`  Task ID:        ${taskId}`);
        console.log(`  Dead Letter ID: ${deadLetterReplay.row.id}`);
        console.log(`  Failed At:      ${deadLetterReplay.row.failedAt}`);
        console.log(`  Retry Count:    ${deadLetterReplay.row.retryCount}`);
        console.log(`  Runtime:        ${runtimeKind}`);
        console.log(`  Workspace:      ${workspaceDir}\n`);
      }

      // The dead-letter branch reuses the SAME ledger adapter instance the
      // bundle above received (identical construction — one ledger authority
      // per command invocation).
      // PRI-917 v0.3.3 — auto-path Reuse Review Gate (dead-letter replay is an
      // automatic intake path too): inject the semantic reuse recommendation
      // hook. Undefined when reuseEvaluation.enabled=false → old behavior (T11).
      const dlConfigLoad = loadPdConfig(workspaceDir);
      const dlReuseRecommendation = createReuseRecommendationHook({
        effectiveConfig: dlConfigLoad.ok ? dlConfigLoad.effective : dlConfigLoad.defaults,
        workspaceDir,
        stateDir: path.join(workspaceDir, '.state'),
      });
      const intakeService = new CandidateIntakeService({
        stateManager,
        ledgerAdapter,
        ...(dlReuseRecommendation
          ? { reuseRecommendation: dlReuseRecommendation, reuseStateDir: path.join(workspaceDir, '.state') }
          : {}),
      });
      const bridge = new PainSignalBridge({
        stateManager: bundle.stateManager,
        runner,
        intakeService,
        ledgerAdapter,
        owner: 'pd-cli-pain-retry-dead-letter',
        workspaceDir,
        // PRI-935: dead-letter replays must record the pain_diagnoses
        // attribution ledger exactly like the production bridge — the flag
        // is derived from the same canonical authority as the normal branch.
        diagnosisPersistenceEnabled,
        // rc-9: same production degradation-telemetry wiring as the factory —
        // only persistence events reach the store emitter.
        // PRI-939 Option A: workspace-scoped sink persists allowlisted events
        // (reuse_gate_triggered) that the bare singleton would drop — the SAME
        // sink instance the bundle's runner telemetry uses.
        eventEmitter: createBridgeTelemetryEventEmitter(hostDeps.telemetrySink),
        // PRI-720: honor the Owner's full-prompt-pipeline switch on replay seeds.
        fullPipelinePromptSeeds: resolvePromptFullPipelineSeedMode(workspaceDir) === 'full_chain',
        // SPEC §9.6: lazy probe — the CLI pre-check above is the primary
        // refuse; this closes any residual bridge-level execution window
        // (e.g. a flag revoked between the check and onPainDetected).
        isAutoPainSubmissionAuthorized: hostDeps.isAutoPainSubmissionAuthorized,
      });

      let bridgeResult: PainSignalBridgeResult;
      try {
        bridgeResult = await bridge.onPainDetected(deadLetterReplay.data);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const markFail = dlStore.markRetried(opts.painId, false);
        if (opts.json) {
          console.log(JSON.stringify({
            status: 'failed',
            painId: opts.painId,
            taskId,
            source: 'dead_letter',
            deadLetterId: deadLetterReplay.row.id,
            runtimeKind,
            errorCategory: 'execution_failed',
            message: errorMessage,
            markRetriedOk: markFail.ok,
            // mvp-q-2: the dead-letter branch writes the ledger inside the
            // bridge, so report the same dispatched/observed semantics here.
            painDiagnosisLedgerWrite: diagnosisPersistenceEnabled ? 'attempted' as const : 'disabled' as const,
            nextAction: 'Replay threw; retry_count incremented. Adjust parameters and run pd pain retry --pain-id again.',
          }, null, 2));
        } else {
          console.error(`error: ${errorMessage}`);
          console.error(`nextAction: Replay threw; retry_count incremented. Adjust parameters and try again.`);
        }
        process.exit(1);
        return;
      }

      const success = bridgeResult.status === 'succeeded';
      const markResult = dlStore.markRetried(opts.painId, success);
      // mvp-q-2: the ledger write happens inside the bridge on this branch;
      // report the same dispatched/observed semantics as the other branches.
      const dlLedgerWrite = diagnosisPersistenceEnabled
        ? 'attempted' as const
        : 'disabled' as const;

      if (opts.json) {
        // PRI-917 v0.3.3 review fix (P2-4): parked candidates get review
        // guidance, never an internalize command that would bypass the Owner
        // decision. Dispositions come from the bridge's candidateOutcomes
        // (fresh and replayed paths both carry the parked subset now).
        const dlParkedIds = (bridgeResult.candidateOutcomes ?? [])
          .filter((o) => o.reason === 'reuse_review_required')
          .map((o) => o.candidateId);
        // A re-read of a completed diagnosis reports further Owner-side dispositions
        // (`owner_decision_pending`, `owner_create_tail_pending`; the fresh path emits
        // `owner_decision_pending` too). `reason` is the fact source on both bridge paths.
        // None may be suggested for internalize either, and each carries its own nextAction,
        // which is passed through instead of a reuse-review command.
        const dlOtherPending = (bridgeResult.candidateOutcomes ?? [])
          .filter((o) => o.reason === 'owner_decision_pending' || o.reason === 'owner_create_tail_pending');
        const dlHeldIds = [...dlParkedIds, ...dlOtherPending.map((o) => o.candidateId)];
        const dlInternalizableIds = bridgeResult.candidateIds.filter((id) => !dlHeldIds.includes(id));
        const dlPendingLines = dlOtherPending.map((o) => `${o.candidateId}: ${o.reason} — ${o.nextAction}`);
        const dlPendingNote = dlPendingLines.length > 0
          ? `${dlPendingLines.length} candidate(s) still await an Owner-side step:\n  ${dlPendingLines.join('\n  ')}`
          : '';
        // cli-1-strict-json: exactly one parseable JSON object on stdout.
        console.log(JSON.stringify({
          status: success ? 'succeeded' : 'failed',
          painId: opts.painId,
          taskId,
          source: 'dead_letter',
          deadLetterId: deadLetterReplay.row.id,
          runtimeKind,
          bridgeStatus: bridgeResult.status,
          candidateIds: bridgeResult.candidateIds,
          ledgerEntryIds: bridgeResult.ledgerEntryIds,
          markRetriedOk: markResult.ok,
          message: bridgeResult.message ?? null,
          painDiagnosisLedgerWrite: dlLedgerWrite,
          nextAction: success
            ? (dlInternalizableIds.length > 0
              ? `Dead letter replayed. Internalize candidates:\n  ${dlInternalizableIds.map((id) => `pd candidate internalize --candidate-id ${id} --workspace "${workspaceDir}"`).join('\n  ')}${dlParkedIds.length > 0 ? `\n${dlParkedIds.length} candidate(s) parked for reuse review — decide with: pd candidate review --candidate-id <id> --decide reuse|create` : ''}${dlPendingNote !== '' ? `\n${dlPendingNote}` : ''}`
              : dlParkedIds.length > 0
                ? `Dead letter replayed. ${dlParkedIds.length} candidate(s) parked for reuse review (suspected duplicates) — decide with:\n  ${dlParkedIds.map((id) => `pd candidate review --candidate-id ${id} --decide reuse|create`).join('\n  ')}${dlPendingNote !== '' ? `\n${dlPendingNote}` : ''}`
                : dlPendingNote !== ''
                  ? `Dead letter replayed. ${dlPendingNote}`
                  : 'Dead letter replayed. No candidates generated.')
            : dlParkedIds.length > 0
              ? `Replay parked ${dlParkedIds.length} candidate(s) for reuse review (suspected duplicates) — decide with: pd candidate review --candidate-id <id> --decide reuse|create. The dead letter remains available for future retry.`
              : dlPendingNote !== ''
                ? `Replay did not succeed (status=${bridgeResult.status}). ${dlPendingNote} The dead letter remains available for future retry.`
                : `Replay did not succeed (status=${bridgeResult.status}). The dead letter remains available for future retry.`,
        }, null, 2));
        if (!success) {
          process.exit(1);
        }
        return;
      }

      // Text output
      console.log(`\nReplay ${success ? 'succeeded' : 'failed'}:`);
      console.log(`  Pain ID:         ${opts.painId}`);
      console.log(`  Task ID:         ${taskId}`);
      console.log(`  Dead Letter ID:  ${deadLetterReplay.row.id}`);
      console.log(`  Bridge Status:   ${bridgeResult.status}`);
      if (bridgeResult.message) {
        console.log(`  Message:         ${bridgeResult.message}`);
      }
      if (dlLedgerWrite === 'attempted') {
        console.log(`  Diagnosis Ledger: pain_diagnoses write dispatched by the bridge (skips/failures surface as pain_diagnosis_persist_* events)`);
      } else {
        console.log(`  Diagnosis Ledger: skipped — no diagnosis output; no attribution row written`);
      }
      if (success) {
        console.log(`  Candidates:      ${bridgeResult.candidateIds.length}`);
        if (bridgeResult.candidateIds.length > 0) {
          console.log(`  Ledger Entries:  ${bridgeResult.ledgerEntryIds.length}`);
        }
      }
      console.log(`  Mark Retried:    ${markResult.ok ? 'ok' : `FAILED: ${markResult.error}`}`);
      if (!success) {
        console.log(`\n  Next Action:`);
        console.log(`  Replay did not succeed. The dead letter remains available for future retry.`);
        process.exit(1);
      }
      return;
    }

    // ── Normal retry branch ─────────────────────────────────────────────────
    if (!opts.json) {
      console.log(`\nRetrying diagnosis for pain: ${opts.painId}`);
      console.log(`  Task ID:  ${taskId}`);
      console.log(`  Previous: ${previousTaskStatus}${previousLastError ? ` (${previousLastError})` : ''}`);
      console.log(`  Runtime:  ${runtimeKind}`);
      console.log(`  Workspace: ${workspaceDir}\n`);
    }

    // PRI-934: a failed parent task can never re-acquire a lease —
    // DefaultLeaseManager accepts pending/retry_wait only — so retry died with
    // lease_conflict before doing anything. Recover the whole diagnostician
    // family (parent + the three split-pipeline stages) through the single
    // recovery authority (recoverFailedTask, shared with the sweep service)
    // BEFORE running. force=true is honest here: an explicit
    // `pd pain retry --pain-id` IS the operator's recovery decision, and the
    // stage tasks are typically budget-exhausted (recoverFailedTask would
    // otherwise throw input_invalid mid-family and leave a half-recovered
    // pipeline). Non-failed family members return null and are untouched
    // (cli-5-failure-no-mutation) — which is why the gate also accepts a
    // retry_wait PARENT: the parent itself can acquire a lease, but budget-
    // exhausted stage tasks stuck in failed still dead-end the split runner
    // with lease_conflict, and recoverFailedTask resets only the failed
    // stages while no-op'ing the retry_wait parent. needs_human_review /
    // live-lease states are deliberately NOT reset — the lease_conflict
    // nextAction below routes those to `pd runtime recovery`.
    const recoveredTasks: { taskId: string; forceApplied: boolean }[] = [];
    // CR-06 (review S2): the authorized reopen runs HERE — after every pure
    // validation (params/confirm/runtime/config/capability) has passed. The
    // statement becomes a NEW input-basis version on the preserved task
    // (prior runs/artifacts/admission history untouched; the re-evaluation
    // appends a new version keyed by the new material fingerprint), and the
    // diagnosis family is re-opened with fresh attempt budgets for this
    // authorized round — new runs/attempt rows carry the lineage.
    if (recoveryPlanned !== null && task !== null) {
      let payloadParsed: Record<string, unknown> = {};
      try {
        const raw: unknown = JSON.parse(task.diagnosticJson ?? '{}');
        if (isPlainRecord(raw)) payloadParsed = raw;
      } catch {
        payloadParsed = {};
      }
      payloadParsed.correctionEvidence = {
        text: recoveryPlanned.statement,
        classification: 'owner_statement',
        channel: 'cli_owner_statement',
        ...(typeof payloadParsed.sessionIdHint === 'string' ? { sessionId: payloadParsed.sessionIdHint } : {}),
      };
      const diagFamily = [
        `diag_rootcause-${taskId}`,
        `diag_distiller-${taskId}`,
        `diag_router-${taskId}`,
      ];
      // SPEC review round-3 P1: the whole family reopens in ONE transaction —
      // a crash can never leave a half-recovered family, and a live lease on
      // any member refuses the entire reopen (the running diagnosis wins).
      const reopen = await stateManager.reopenDiagnosticianFamilyAtomic({
        parentTaskId: taskId,
        stageTaskIds: diagFamily,
        parentPatch: { diagnosticJson: JSON.stringify(payloadParsed) },
      });
      if (!reopen.reopened) {
        return refuseExit(opts, {
          painId: opts.painId, taskId,
          reason: 'recovery_lease_conflict',
          message: `A live diagnosis lease holds: ${reopen.leased.join(', ')} — the authorized recovery was NOT applied (zero mutation).`,
          nextAction: 'Wait for the running diagnosis to finish, or route it to pd runtime recovery; then re-run this recovery.',
        });
      }
      for (const familyTaskId of diagFamily) {
        const stage = await stateManager.getTask(familyTaskId);
        if (stage !== null && stage.status === 'pending') recoveredTasks.push({ taskId: familyTaskId, forceApplied: true });
      }
      task = await stateManager.getTask(taskId);
      console.error(`[PD] owner statement attached to ${taskId}; authorized recovery re-opened the diagnosis family atomically`);
    } else if (task && (task.status === 'failed' || task.status === 'retry_wait')) {
      const diagFamily = [
        taskId,
        `diag_rootcause-${taskId}`,
        `diag_distiller-${taskId}`,
        `diag_router-${taskId}`,
      ];
      for (const familyTaskId of diagFamily) {
        const recovered = await recoverFailedTask(stateManager, familyTaskId, true);
        // PRI-936: forceApplied must survive to the operator — a silent
        // budget extension is observable grace, not a hidden mutation (rc-9).
        if (recovered) recoveredTasks.push({ taskId: recovered.taskId, forceApplied: recovered.forceApplied });
      }
    }

    // Neutral by design: the extension size is core-owned and attemptCount-
    // dependent (Math.max), so the CLI names no number (P4). One local
    // formatter keeps both text branches same-source (P3/P6).
    const formatRecoveredTasks = (tasks: typeof recoveredTasks): string =>
      tasks.map((r) => (r.forceApplied ? `${r.taskId} (budget extended)` : r.taskId)).join(', ');

    const result = await diagnoseRun({
      taskId,
      stateManager,
      runner,
    });

    if (result.status !== 'succeeded') {
      // PRI-934: lease_conflict survived the pre-run recovery, so it is
      // either a live worker holding the lease or a state pain retry must
      // not reset (needs_human_review). Name the authoritative tool.
      const leaseConflictNextAction = `A live worker holds the lease or the task is in a state pain retry must not reset. Wait for the lease to expire, or run: pd runtime recovery failed-tasks -w "${workspaceDir}" --confirm (then re-run pd pain retry --pain-id ${opts.painId}).`;
      if (opts.json) {
        console.log(JSON.stringify({
          status: 'failed',
          painId: opts.painId,
          taskId,
          runId: null,
          runtimeKind,
          previousTaskStatus,
          previousLastError,
          newTaskStatus: result.status,
          // Same shape as the succeeded branch (cli-1: consumers need not
          // special-case presence).
          recoveredTasks,
          errorCategory: result.errorCategory ?? null,
          failureReason: result.failureReason ?? null,
          nextAction: result.errorCategory === 'output_invalid'
            ? 'The LLM output failed validation. Try a different model or provider.'
            : result.errorCategory === 'lease_conflict'
              ? leaseConflictNextAction
            : 'Check the error category and retry with adjusted parameters.',
        }, null, 2));
      } else {
        console.log(`\nRetry failed:`);
        console.log(`  Status:         ${result.status}`);
        console.log(`  Task ID:        ${result.taskId}`);
        if (recoveredTasks.length > 0) {
          // Failure is exactly where the operator needs to know which tasks
          // were reset before the runner died (85273fa1 review §3).
          console.log(`  Recovered:       ${recoveredTasks.length} failed task(s) reset to pending: ${formatRecoveredTasks(recoveredTasks)}`);
        }
        if (result.errorCategory) {
          console.log(`  Error Category: ${result.errorCategory}`);
        }
        if (result.failureReason) {
          console.log(`  Failure Reason: ${result.failureReason}`);
        }
        if (result.errorCategory === 'lease_conflict') {
          // cli-6-output-next-action: the text path must name the same
          // authoritative recovery entry point as the JSON path.
          console.log(`  Next Action:    ${leaseConflictNextAction}`);
        }
        console.log('');
      }
      process.exit(1);
      return;
    }

    // Step 6: Intake candidates
    const candidates = await stateManager.getCandidatesByTaskId(taskId);

    // PRI-935: the CLI retry path must record the pain_diagnoses attribution
    // ledger like the production bridge does — before intake, mirroring the
    // bridge's persist-before-admission ordering (the attribution must not
    // depend on admission outcome). 'attempted' is honest: persistPainDiagnosis
    // degrades observably via pain_diagnosis_persist_* telemetry (rc-9) rather
    // than throwing, so this field reports "dispatched", not "row landed".
    // PRI-939 Option A + review fix (Codex P1): ONE workspace-scoped mapped
    // emitter shared by persistPainDiagnosis AND the direct intake loop, so
    // reuse-gate degradation/park events reach the durable sink here too (the
    // bridge path emits its own; this loop bypasses the bridge).
    const retryBridgeTelemetry = createBridgeTelemetryEventEmitter(hostDeps.telemetrySink);
    let painDiagnosisLedgerWrite: 'attempted' | 'disabled' = 'disabled';
    if (diagnosisPersistenceEnabled && result.output) {
      await persistPainDiagnosis(
        // Single rc-9 mapping authority shared with the production factory.
        { stateManager, eventEmitter: retryBridgeTelemetry },
        {
          // rc-6: same canonical lineage the bridge uses (task.inputRef),
          // not the CLI-supplied painId — they are equal by the
          // diagnosis_<painId> convention but the record is the authority.
          painId: typeof task?.inputRef === 'string' && task.inputRef.length > 0
            ? task.inputRef
            : opts.painId,
          taskId,
          diagnosticianOutput: result.output,
          artifactId: candidates[0]?.artifactId ?? null,
        },
      );
      painDiagnosisLedgerWrite = 'attempted';
    }

    const intakeResults: { candidateId: string; ledgerEntryId?: string; status: string; error?: string; nextAction?: string; ledgerWriteRefused?: string; reusedPrincipleId?: string; reuseRecommendation?: { status: 'recommended' } | { status: 'unavailable'; reason: string } }[] = [];
    let intakeFailed = false;

    // The intake loop reuses the SAME ledger adapter instance the bundle above
    // received (identical construction — one ledger authority per invocation).
    // PRI-917 v0.3.3 — auto-path Reuse Review Gate: inject the semantic reuse
    // recommendation hook. Undefined when reuseEvaluation.enabled=false →
    // intake behaves exactly as before (T11 rollback switch).
    const retryConfigLoad = loadPdConfig(workspaceDir);
    const reuseRecommendation = createReuseRecommendationHook({
      effectiveConfig: retryConfigLoad.ok ? retryConfigLoad.effective : retryConfigLoad.defaults,
      workspaceDir,
      stateDir: path.join(workspaceDir, '.state'),
    });
    const intakeService = new CandidateIntakeService({
      stateManager,
      ledgerAdapter,
      ...(reuseRecommendation ? { reuseRecommendation, reuseStateDir: path.join(workspaceDir, '.state') } : {}),
    });

    for (const candidate of candidates) {
      // PRI-503: admission gate check — refuse non-admitted candidates before
      // intake, mirroring candidate.ts (intake/repair/backfill). Without this,
      // `pd pain retry` could bypass the gate and intake unreviewed candidates.
      // cli-5-failure-no-mutation: refusal path does not call intake(), does
      // not update candidate status, does not write ledger.
      // cli-6-output-next-action: refusal result carries admissionBlock.nextAction.
      // SPEC review round-3 P1: the FULL write gate (persisted disposition /
      // re-evaluation), not the confidence/kind-only partial check — a
      // corrupted or stale admission document can never be intaked here.
      const admissionBlock = (await enforceFullAdmissionForWrite(stateManager, candidate.candidateId, { sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization, coordination: ledgerAdapter })) ?? checkAdmissionGate(candidate);
      if (admissionBlock) {
        intakeFailed = true;
        intakeResults.push({
          candidateId: candidate.candidateId,
          status: 'intake_failed',
          error: `Admission gate refused: ${admissionBlock.reason}`,
          nextAction: admissionBlock.nextAction,
        });
        continue;
      }
      try {
        const intakeResult = await intakeService.intake(candidate.candidateId);
        // PRI-917 v0.3.3: a parked candidate stays PENDING — no consumed
        // marking. The Owner resolves it via `pd candidate review --decide`.
        // Phase 7.2 B2: the intake service persists the park on the
        // candidate's admission processing; this telemetry stays
        // observability-only.
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
          const recommended =
            intakeResult.reuseRecommendation?.status === 'recommended' ? intakeResult.reuseRecommendation : undefined;
          // PRI-939 review fix (CodeRabbit): the park observation reaches the
          // durable sink on this direct-intake path too, mirroring the bridge.
          retryBridgeTelemetry.emitTelemetry({
            eventType: 'reuse_gate_triggered',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: {
              candidateId: candidate.candidateId,
              ...(recommended?.selectedPrincipleId !== undefined
                ? { selectedPrincipleId: recommended.selectedPrincipleId }
                : {}),
              ...(recommended ? { confidence: recommended.confidence, recommendation: recommended.recommendation } : {}),
            },
          });
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'review_required',
            reusedPrincipleId: recommended?.selectedPrincipleId,
            nextAction: recommended?.selectedPrincipleId
              ? `pd candidate review --candidate-id ${candidate.candidateId} --workspace "${workspaceDir}" --decide reuse --principle-id ${recommended.selectedPrincipleId} --reason "..."`
              : `pd candidate review --candidate-id ${candidate.candidateId} --workspace "${workspaceDir}" --decide reuse|create --reason "..."`,
          });
          continue;
        }
        // Invalid RAW kinds are durable Owner parks, not ordinary routing
        // refusals. Keep the candidate pending so the explicit recovery
        // command can validate and resume it after the source kind is repaired.
        if (intakeResult.outcome === 'refused' && (
          intakeResult.reason === 'unknown_kind'
          || intakeResult.reason === 'candidate_kind_recovery_required'
        )) {
          intakeFailed = true;
          const invalidKind = intakeResult.reason === 'unknown_kind';
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'refused',
            error: invalidKind ? 'candidate_kind_invalid' : 'candidate_kind_recovery_required',
            nextAction: `After restoring the intended RAW kind, obtain explicit Owner authorization: pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace "${workspaceDir}" --reason "<why this repair is safe>" --confirm.`,
          });
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'admission_document_unreadable') {
          intakeFailed = true;
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'intake_failed',
            error: 'admission_document_unreadable',
            nextAction: 'Inspect and repair the persisted admission_json; automatic intake failed closed and did not consume this candidate.',
          });
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'owner_decision_pending') {
          const admission = await stateManager.getAdmissionDocument(candidate.candidateId);
          const pending = pendingOwnerDecision(admission.ok ? admission.document ?? null : null);
          const decision = pending?.decision ?? (intakeResult.message.includes('--decide reuse') ? 'reuse' : 'create');
          const missingReuseTarget = decision === 'reuse' && !pending?.selectedPrincipleId;
          const principleArg = decision === 'reuse' && pending?.selectedPrincipleId
            ? ` --principle-id ${pending.selectedPrincipleId}`
            : '';
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'review_required',
            ...(missingReuseTarget ? { error: 'owner_decision_missing_principle_id' } : {}),
            nextAction: missingReuseTarget
              ? 'The persisted reuse decision has no selectedPrincipleId. Inspect and repair admission_json; do not invent a target principle.'
              : `Resume the SAME persisted Owner verdict: pd candidate review --candidate-id ${candidate.candidateId} --workspace "${workspaceDir}" --decide ${decision}${principleArg} --reason "...".`,
          });
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'candidate_changed_during_intake') {
          intakeFailed = true;
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'refused',
            error: intakeResult.reason,
            nextAction: intakeResult.message,
          });
          continue;
        }
        // Phase 1 / PR1: only validated ledger entries and legal non-principle
        // routing outcomes reach the legacy consumed-status transition.
        if (candidate.status !== 'consumed') {
          await stateManager.updateCandidateStatus(candidate.candidateId, { status: 'consumed' });
        }
        if (intakeResult.outcome === 'ledger_entry') {
          // PRI-939 review fix (Codex P1): an unavailable degradation on this
          // direct-intake path must reach the durable sink, mirroring bridge.
          if (intakeResult.reuseRecommendation?.status === 'unavailable') {
            retryBridgeTelemetry.emitTelemetry({
              eventType: 'reuse_evaluation_unavailable',
              traceId: candidate.candidateId,
              timestamp: new Date().toISOString(),
              payload: {
                candidateId: candidate.candidateId,
                reason: intakeResult.reuseRecommendation.reason.slice(0, 200),
              },
            });
          }
          intakeResults.push({
            candidateId: candidate.candidateId,
            ledgerEntryId: intakeResult.entry.id,
            status: 'consumed',
            ...(intakeResult.deduplicatedAgainst ? { reusedPrincipleId: intakeResult.deduplicatedAgainst } : {}),
            // PRI-939 Option A: surface the auto-path evaluation outcome so an
            // `unavailable` degradation is visible instead of a bare consumed.
            ...(intakeResult.reuseRecommendation !== undefined
              ? {
                  reuseRecommendation: intakeResult.reuseRecommendation.status === 'unavailable'
                    ? { status: 'unavailable' as const, reason: intakeResult.reuseRecommendation.reason.slice(0, 200) }
                    : { status: 'recommended' as const },
                }
              : {}),
          });
        } else if (intakeResult.reason === 'reuse_selected') {
          // PRI-917 PR3A (C3): a reuse resolution is a success with its own
          // fact — never reported as a refused ledger write.
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'consumed',
            reusedPrincipleId: intakeResult.selectedPrincipleId,
          });
        } else {
          intakeResults.push({
            candidateId: candidate.candidateId,
            status: 'consumed',
            ledgerWriteRefused: intakeResult.reason,
          });
        }
      } catch (intakeErr: unknown) {
        intakeFailed = true;
        const intakeErrorMessage = intakeErr instanceof Error ? intakeErr.message : String(intakeErr);
        intakeResults.push({
          candidateId: candidate.candidateId,
          status: 'intake_failed',
          error: intakeErrorMessage,
          nextAction: `pd candidate intake --candidate-id ${candidate.candidateId} --workspace "${workspaceDir}"`,
        });
      }
    }

    const candidateIds = candidates.map((c) => c.candidateId);
    const ledgerEntryIds = intakeResults
      .filter((ir): ir is { candidateId: string; ledgerEntryId: string; status: string } => ir.status === 'consumed' && typeof ir.ledgerEntryId === 'string')
      .map((ir) => ir.ledgerEntryId);

    // Only a successfully consumed, seedable, independently actionable
    // candidate can be offered internalization. Refused or parked candidates
    // retain their actual recovery guidance in both JSON and TTY.
    const internalizableCandidateIds = candidates.filter((candidate) => {
      const record = intakeResults.find((item) => item.candidateId === candidate.candidateId);
      const kind = validateRecommendationKind(candidate.rawRecommendationKind);
      return record?.status === 'consumed' && !record.reusedPrincipleId
        && (kind === 'principle' || kind === 'rule' || kind === 'prompt');
    }).map((candidate) => candidate.candidateId);
    const guidanceSections: string[] = [];
    if (internalizableCandidateIds.length > 0) {
      guidanceSections.push(`Candidates generated but internalization has NOT started automatically. To begin internalization, run:\n  ${internalizableCandidateIds.map((id) => `pd candidate internalize --candidate-id ${id} --workspace "${workspaceDir}"`).join('\n  ')}`);
    }
    for (const record of intakeResults) {
      if (record.status !== 'consumed') {
        guidanceSections.push(`${record.candidateId}: ${record.nextAction ?? record.error ?? 'Inspect the persisted candidate disposition before retrying.'}`);
      } else if (record.reusedPrincipleId) {
        guidanceSections.push(`${record.candidateId}: resolved onto existing Principle ${record.reusedPrincipleId}; no independent internalization is needed.`);
      }
    }
    const internalizeNextAction = guidanceSections.length > 0
      ? guidanceSections.join('\n\n')
      : candidateIds.length === 0
        ? 'No candidates were generated from this diagnosis.'
        : 'No independent internalization route is available for these candidates.';

    if (opts.json) {
      // Strict single JSON object output
      console.log(JSON.stringify({
        status: 'succeeded',
        painId: opts.painId,
        taskId,
        runId: null,
        runtimeKind,
        previousTaskStatus,
        previousLastError,
        newTaskStatus: 'succeeded',
        recoveredTasks,
        painDiagnosisLedgerWrite,
        candidateIds,
        ledgerEntryIds,
        intake: {
          candidates: intakeResults,
        },
        nextAction: internalizeNextAction,
      }, null, 2));
      if (intakeFailed) {
        process.exit(1);
      }
      return;
    }

    // Text output
    console.log(`\nRetry succeeded:`);
    console.log(`  Pain ID:         ${opts.painId}`);
    console.log(`  Task ID:         ${taskId}`);
    console.log(`  Previous Status: ${previousTaskStatus}${previousLastError ? ` (${previousLastError})` : ''}`);
    console.log(`  New Status:      succeeded`);
    if (recoveredTasks.length > 0) {
      console.log(`  Recovered:       ${recoveredTasks.length} failed task(s) reset to pending: ${formatRecoveredTasks(recoveredTasks)}`);
    }
    if (painDiagnosisLedgerWrite === 'attempted') {
      console.log(`  Diagnosis Ledger: pain_diagnoses write dispatched (skips/failures surface as pain_diagnosis_persist_* events)`);
    } else {
      console.log(`  Diagnosis Ledger: skipped — no diagnosis output; no attribution row written`);
    }
    console.log(`  Candidates:      ${candidateIds.length}`);
    if (result.contextHash) {
      console.log(`  Context Hash:    ${result.contextHash.substring(0, 16)}...`);
    }

    if (intakeResults.length > 0) {
      console.log(`\n  Candidate Intake:`);
      for (const ir of intakeResults) {
        if (ir.status === 'consumed') {
          if (ir.reusedPrincipleId) {
            console.log(`    ${ir.candidateId}: reused existing Principle ${ir.reusedPrincipleId} (evidence recorded on its reuseEvidence)`);
          } else {
            console.log(ir.ledgerEntryId
              ? `    ${ir.candidateId}: consumed (ledger: ${ir.ledgerEntryId})`
              : `    ${ir.candidateId}: consumed (Principle Ledger write refused: ${ir.ledgerWriteRefused})`);
          }
          // PRI-939 review fix (Codex P1): text-mode operators must also see
          // the degradation — previously only `--json` carried it.
          if (ir.reuseRecommendation?.status === 'unavailable') {
            console.warn(`      ⚠️  semantic reuse evaluation unavailable: ${ir.reuseRecommendation.reason} — learning proceeded without duplicate protection (Rule 4)`);
          }
        } else if (ir.status === 'refused') {
          console.log(`    ${ir.candidateId}: REFUSED — ${ir.error}`);
          console.log(`      Next action: ${ir.nextAction}`);
        } else if (ir.status === 'intake_failed') {
          console.log(`    ${ir.candidateId}: INTAKE FAILED — ${ir.error}`);
          console.log(`      Next action: ${ir.nextAction}`);
        } else if (ir.status === 'review_required') {
          // PRI-917 v0.3.3 review fix (P2-4): a parked candidate must be
          // visible with its review guidance, never silently absent.
          console.log(`    ${ir.candidateId}: REUSE REVIEW REQUIRED${ir.reusedPrincipleId ? ` — suspected duplicate of existing Principle ${ir.reusedPrincipleId}` : ' — suspected duplicate'}`);
          console.log(`      Next action: ${ir.nextAction}`);
        }
      }
    }

    console.log(`\n  Next Action:`);
    console.log(`  ${internalizeNextAction}`);
    console.log('');

    if (intakeFailed) {
      process.exit(1);
      return;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    let errorCategory = 'execution_failed';
    if (error instanceof PDRuntimeError) {
      errorCategory = error.category;
    }
    if (opts.json) {
      console.log(JSON.stringify({
        status: 'failed',
        painId: opts.painId,
        taskId: `diagnosis_${opts.painId}`,
        errorCategory,
        message,
        nextAction: 'Check the error message and retry with adjusted parameters.',
      }, null, 2));
    } else {
      console.error(`error: ${message} (${errorCategory})`);
    }
    process.exit(1);
    return;
  } finally {
    await stateManager.close();
  }
}

/** Register the production `pd pain retry` command and its complete option contract. */
export function registerPainRetryCommand(
  painCmd: Command,
  handler: (opts: PainRetryOptions) => Promise<void> = handlePainRetry,
): Command {
  return painCmd
    .command('retry')
    .description('Retry a failed diagnosis by pain ID')
    .requiredOption('-p, --pain-id <painId>', 'Pain ID to retry diagnosis for')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('-r, --runtime <kind>', "Runtime kind: 'pi-ai', 'test-double' ('openclaw-cli' is retired, ADR-0029)")
    .option('--provider <name>', 'LLM provider (e.g., openrouter) — for pi-ai, falls back to policy')
    .option('--model <id>', 'Model ID (e.g., anthropic/claude-sonnet-4) — for pi-ai, falls back to policy')
    .option('--apiKeyEnv <name>', 'Env var name for API key — for pi-ai, falls back to policy')
    .option('--baseUrl <url>', 'Custom base URL — for pi-ai, falls back to policy')
    .option('--maxRetries <n>', 'Max retry attempts for LLM failures — for pi-ai, falls back to policy', parseInt)
    .option('--maxTokens <n>', 'Max output tokens (max_tokens) for pi-ai LLM calls — for pi-ai, falls back to policy', parseInt)
    .option('--timeoutMs <ms>', 'Timeout in milliseconds — for pi-ai, falls back to policy', parseInt)
    .option('--force', 'Allow retry of already-succeeded tasks')
    .option('--owner-statement <text>', 'SPEC-CODEX-PAIN-CLOSURE-001 CR-06: attach the Owner verbatim statement (max 500 chars, rejected when longer) to this pain for an authorized recovery run; for a succeeded task it requires --confirm and re-runs the diagnosis with the statement as the new input-basis version', undefined)
    .option('--dry-run', 'CR-06: zero-mutation preview of what the statement-based recovery would reference (no diagnosis, no writes)')
    .option('--confirm', 'CR-06: confirm the mutating statement-based recovery of a succeeded task (dry-run is the no-write preview)')
    .option('--json', 'Output raw JSON')
    .action(async (opts: PainRetryOptions) => {
      await handler(opts);
    });
}
