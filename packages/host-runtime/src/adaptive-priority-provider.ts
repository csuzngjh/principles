/**
 * Adaptive Activation — Codex host provider (default OFF).
 *
 * The provider is a thin, optional hook boundary:
 *   UserPromptSubmit → decoded HostEvent → this provider → shared assembly.
 *
 * It binds ONLY the host-supplied current-turn identity (`session_id`,
 * `turn_id`) and prompt body. No markers, no manual principle ids, no scene
 * mapping. Explicitly supported host callbacks may score a current instruction
 * without a turn ID; that is advisory-only, not an admitted identity.
 */
import { decisionSnapshotFor, bindSharedDecisionModel } from './shared-decision-model.js';
import type { HostEvent } from '@principles/core/host';
import { pdProviderCredentials, pdProviderCatalog, type ActivatedPrinciple, type PdConfig } from '@principles/core/runtime';
import type {AdaptiveGapOptions} from './active-principle-prompt.js';
import {loadPdConfigForPlugin} from './pd-config.js';
import {
  ADAPTIVE_SELECTION_LIMITS,
  runAdaptiveSelection,
  type AdaptiveSelectionModel,
} from './adaptive-selection.js';
import {decideAdaptiveSkip} from './adaptive-skip-decision.js';
import {readPrincipleContext} from './adaptive-principle-context-reader.js';

/** Independent switch. `features.host.codex.enabled` remains the whole-hook gate. */
export const ADAPTIVE_ACTIVATION_FLAG = 'host.codex.adaptive_activation';
export type AdaptiveActivationFlag = typeof ADAPTIVE_ACTIVATION_FLAG | 'host.workbuddy.adaptive_activation' | 'host.openclaw.adaptive_activation';

/**
 * PRI-1182 §2: time kept back from the host window for the principle assembly
 * and the hook's own output. Selection never spends the reserve.
 */
export const ADAPTIVE_OUTPUT_RESERVE_MS = 200;

export interface AdaptivePrioritySelection {
  readonly artifactId: string;
  readonly activationId: string;
  readonly additiveOnly: true;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
}

export type AdaptivePriorityProvider = (
  event: HostEvent,
  candidates: readonly ActivatedPrinciple[],
  options: AdaptiveGapOptions,
) => Promise<AdaptivePrioritySelection | undefined>;

export interface AdaptiveActivationReadiness {
  readonly readiness: 'ready' | 'disabled' | 'needs_setup';
  readonly reason: string;
  readonly nextAction: string;
}

export type AdaptiveModelResolution =
  | { readonly ok: true; readonly model: AdaptiveSelectionModel; readonly sendPrincipleContext: boolean }
  | {
      readonly ok: false;
      readonly readiness: 'disabled' | 'needs_setup';
      readonly reason: string;
      readonly nextAction: string;
    };

/**
 * Zero-config auto-discovery: when `.pd/config.yaml` omits `adaptiveActivation`,
 * check whether the user already has a saved credential (env or
 * `~/.pd/credentials.yaml`) for any builtin Decisions classifier provider.
 * Prefers OpenRouter `respan/span-01-lite:free` where present, otherwise the first
 * free classifier. A missing key does not change which model was selected. Purely local
 * (zero network I/O) and fail-closed when no credential exists.
 */
function autoDiscoverAdaptiveSelectionModel(
  env: Record<string, string | undefined>,
): AdaptiveSelectionModel | null {
  const classifiers = pdProviderCatalog.listClassifiers();
  if (classifiers.length === 0) return null;

  const preferred = classifiers.find(
    (entry) => entry.provider === 'openrouter' && entry.id === 'respan/span-01-lite:free',
  );
  // New workspaces may discover a single deterministic free default, never
  // switch model/provider according to which credentials the host inherited.
  const selected = preferred ?? classifiers.find(entry => entry.id.endsWith(':free'));
  if (!selected) return null;
  const apiKeyEnv = pdProviderCatalog.classifierDefaultApiKeyEnv(selected.provider);
  if (!apiKeyEnv || pdProviderCredentials.resolve(apiKeyEnv, { env }).value === null) return null;
  return { endpoint: selected.endpoint, model: selected.id, apiKeyEnv };
}

export function resolveAdaptiveSelectionModel(
  config: PdConfig,
  env: Record<string, string | undefined>,
  flag: AdaptiveActivationFlag = ADAPTIVE_ACTIVATION_FLAG,
): AdaptiveModelResolution {
  const feature = config.features[flag];
  if (feature?.enabled !== true) {
    return {
      ok: false,
      readiness: 'disabled',
      reason: `${flag} is disabled in .pd/config.yaml`,
      nextAction: `Enable it explicitly with ${flag}: {enabled: true}`,
    };
  }
  // PRI-1182: the Adaptive path has its OWN endpoint + model + credential
  // reference. It no longer borrows a pi-ai runtime profile, because the
  // Decisions protocol is a single scoring endpoint, not a chat completion.
  const shared = decisionSnapshotFor(config, env);
  if (shared.state === 'invalid') return { ok: false, readiness: 'needs_setup', reason: 'The shared decision model is invalid or unavailable', nextAction: 'Select the shared decision model again in Settings' };
  const section = bindSharedDecisionModel(config, shared).adaptiveActivation;
  if (!section) {
    const discovered = autoDiscoverAdaptiveSelectionModel(env);
    if (discovered !== null) {
      return { ok: true, model: discovered, sendPrincipleContext: false };
    }
    return {
      ok: false,
      readiness: 'needs_setup',
      reason: 'adaptiveActivation is not configured in .pd/config.yaml',
      nextAction: 'Add adaptiveActivation: {endpoint, model, apiKeyEnv} to .pd/config.yaml',
    };
  }
  if (!section.model) {
    return {
      ok: false,
      readiness: 'needs_setup',
      reason: 'adaptiveActivation is missing model',
      nextAction: 'Set adaptiveActivation.model to the decision model id',
    };
  }
  // Two resolution modes, chosen by `catalogProvider` (orthogonal to
  // `provider` — the OpenRouter upstream-routing lock label, which is only
  // ever passed through, never derived from):
  // - catalog mode: the pi-ai classifier catalog (via the PD bridge facade,
  //   never a direct pi-ai import) supplies the endpoint derivation and the
  //   default credential env; a catalog miss is loud, never a silent pass.
  // - legacy mode: the historical endpoint/model/apiKeyEnv contract.
  const catalogProvider =
    typeof section.catalogProvider === 'string' && section.catalogProvider.trim() !== ''
      ? section.catalogProvider.trim()
      : undefined;
  let endpoint: string;
  let apiKeyEnv: string | undefined;
  if (catalogProvider !== undefined) {
    const projection = pdProviderCatalog.findClassifier(catalogProvider, section.model);
    if (projection === undefined) {
      return {
        ok: false,
        readiness: 'needs_setup',
        reason: `catalogProvider '${catalogProvider}' does not ship decision model '${section.model}' in the pi-ai classifier catalog`,
        nextAction: `Use a provider/model pair that exists in the catalog, or switch to the legacy endpoint form (endpoint + apiKeyEnv)`,
      };
    }
    ({ endpoint } = projection);
    // Explicit apiKeyEnv wins; otherwise the catalog default fills in. The
    // validator already rejects unresolvable combinations, but this resolver
    // stays fail-loud even when handed an unvalidated config object.
    apiKeyEnv = section.apiKeyEnv ?? pdProviderCatalog.classifierDefaultApiKeyEnv(catalogProvider);
    if (apiKeyEnv === undefined || apiKeyEnv.trim() === '') {
      return {
        ok: false,
        readiness: 'needs_setup',
        reason: `apiKeyEnv is required for catalogProvider '${catalogProvider}': the pi-ai catalog declares no default credential variable for this provider`,
        nextAction: `Set adaptiveActivation.apiKeyEnv to the environment VARIABLE NAME holding the key`,
      };
    }
  } else {
    if (!section.endpoint) {
      return {
        ok: false,
        readiness: 'needs_setup',
        reason: 'adaptiveActivation is missing endpoint',
        nextAction: 'Set adaptiveActivation.endpoint to the Decisions endpoint URL (https://…)',
      };
    }
    ({ endpoint } = section);
    ({ apiKeyEnv } = section);
    if (apiKeyEnv === undefined || apiKeyEnv.trim() === '') {
      return {
        ok: false,
        readiness: 'needs_setup',
        reason: 'adaptiveActivation is missing apiKeyEnv',
        nextAction: 'Set adaptiveActivation.apiKeyEnv to the environment VARIABLE NAME holding the key',
      };
    }
  }
  if (pdProviderCredentials.resolve(apiKeyEnv, { env }).value === null) {
    return {
      ok: false,
      readiness: 'needs_setup',
      reason: `No API key for '${apiKeyEnv}' in env or ~/.pd/credentials.yaml`,
      nextAction: `Save an API key for '${apiKeyEnv}' in the console, or set the environment variable`,
    };
  }
  return {
    ok: true,
    sendPrincipleContext: section.sendPrincipleContext === true,
    model: {
      endpoint,
      model: section.model,
      apiKeyEnv: apiKeyEnv.trim(),
      ...(section.provider ? {provider: section.provider} : {}),
      ...(section.responseModels && section.responseModels.length > 0
        ? {allowedResponseModels: section.responseModels}
        : {}),
    },
  };
}

export interface AdaptiveSelectionDiagnosticLine {
  readonly offeredCandidates?: number;
  readonly sentCandidates?: number;
  readonly status: string;
  readonly reason: string;
  readonly stage: string;
  readonly sends: number;
  readonly requestSentAt: number | null;
  readonly firstByteAt: number | null;
  readonly generationEndedAt: number | null;
  readonly validatedAt: number | null;
  readonly cancelledAt: number | null;
  readonly httpStatus: number | null;
  readonly finishReason: string;
  /** Observed response model; null when no body was parsed. */
  readonly modelObserved: string | null;
  /** Observed response provider; null when absent or no body was parsed. */
  readonly providerObserved: string | null;
  /**
   * The activation id this turn resolved to append, or null when nothing was
   * appended. This is the SELECTION target: the assembly must still confirm it
   * actually reached the injected list before it is reported as appended.
   */
  readonly targetActivationId: string | null;
  /** Bounded local adjudication evidence (ids only, never prompt text). */
  readonly decision: {
    readonly status: string;
    readonly ref: string | null;
    readonly reason: string;
    readonly scores: Readonly<Record<string, number>>;
  } | null;
  /** S3 marker (SPEC v1.1 sect 5.3): the context was dropped for budget. */
  readonly contextDropped: 'principle_context_dropped:budget' | null;
  /**
   * Principle Context participation for THIS turn (SPEC v1.1 sect 5.4.1
   * S1–S4), a bounded enum so every host diagnostic surface can answer "did
   * the context actually participate?" without any context text:
   * - `unauthorized`   — S1: not `=== true`; zero stat/read by construction.
   * - `unavailable`    — S2: authorized, the single bounded read attempt
   *   failed (the specific reason code rides in `failures`).
   * - `dropped_budget` — S3: read completed; the field was removed for the
   *   20K budget (`contextDropped` carries the marker).
   * - `sent`           — S4: a request that ACTUALLY CARRIED the context was
   *   really dispatched (`sends > 0`), i.e. `state` contained the field.
   *   A successful read whose turn never dispatched a request carrying it
   *   (input refused before send, deadline exhausted before send) is NOT
   *   `sent`; the field is then ABSENT and the line's status/reason/sends
   *   explain the turn — no fabricated fifth state.
   * Absent on `skipped` lines: the turn never reached selection, so no
   * S-state arose (and no reader I/O happened either way). Absent also when
   * an authorized read produced text but no carrying request was sent.
   */
  readonly principleContext?: 'sent' | 'unauthorized' | 'unavailable' | 'dropped_budget';
  readonly failures: readonly string[];
}

export interface CreateAdaptivePriorityProviderOptions {
  /** Only the admitted OpenClaw path supplies a same-service continuation. */
  readonly previousUserTask?: string;
  readonly allowUnidentifiedInstruction?: boolean;
  readonly workspaceDir: string;
  readonly model: AdaptiveSelectionModel;
  readonly requestTimeoutMs?: number;
  /**
   * Absolute host deadline (Codex: the plugin hook window minus the Native
   * reserve). Selection, revalidation and packing all share it: a selection
   * that cannot finish inside the window is cancelled and never applied.
   */
  readonly outerDeadlineAt?: number;
  /**
   * PRI-1182 §2: reserved for assembly and output after the decision. The
   * effective deadline is the earlier of the host's remaining window (minus
   * this reserve) and the request's own short limit.
   */
  readonly outputReserveMs?: number;
  /**
   * PRI-1181/PRI-1182: below this remaining budget the turn is skipped before
   * the candidate read — no model request is sent at all. Defaults to the
   * request's minimum executable envelope
   * (`ADAPTIVE_SKIP_LIMITS.minExecutableBudgetMs`); 0 disables the gate for
   * scenarios that isolate transport cancellation.
   */
  readonly minExecutableBudgetMs?: number;
  readonly now?: () => number;
  /** Test seam: production uses the global transport. */
  readonly fetchImpl?: typeof fetch;
  /**
   * Principle Context egress consent (SPEC v1.1 §5.1/§6.2): evaluated ONCE by
   * the config factory and held by this closure — never re-read per turn.
   * Strict `=== true`; direct construction without the field is fail-closed
   * (unauthorized: zero stat, zero read, zero Context field). `false` only
   * disables the Context read/send — the Adaptive path itself keeps running.
   */
  readonly sendPrincipleContext?: boolean;
  /** Test seam: production reads via the shared private Reader. */
  readonly readPrincipleContextImpl?: typeof readPrincipleContext;
  /**
   * Observability seam (rc-9): one bounded line per turn, no prompt text,
   * no raw response, no credentials.
   */
  readonly onDiagnostic?: (line: AdaptiveSelectionDiagnosticLine) => void;
}

export function createAdaptivePriorityProvider(
  options: CreateAdaptivePriorityProviderOptions,
): AdaptivePriorityProvider {
  const now = options.now ?? Date.now;
  const requestTimeoutMs = options.requestTimeoutMs ?? ADAPTIVE_SELECTION_LIMITS.requestTimeoutMs;
  const outputReserveMs = options.outputReserveMs ?? ADAPTIVE_OUTPUT_RESERVE_MS;

  return async (event, candidates, { excludedByBudget, replacementByActivationId }) => {
    if (event.kind !== 'before_prompt_build') return undefined;
    const {sessionId, turnId, promptContent, workspaceDir} = event.context;
    // The host budget starts before selection; the request budget starts at send.
    const nowMs = now();
    const hostDeadlineAt = options.outerDeadlineAt === undefined
      ? undefined
      : options.outerDeadlineAt - outputReserveMs;
    // PRI-1181: the deterministic gate runs before any model request.
    // Native has already been assembled, even when Adaptive skips.
    const skip = decideAdaptiveSkip({
      kind: event.kind,
      sessionId,
      turnId,
      allowUnidentifiedInstruction: options.allowUnidentifiedInstruction === true,
      prompt: promptContent ?? '',
      remainingBudgetMs: Math.max(0, Math.min(requestTimeoutMs, (hostDeadlineAt ?? Infinity) - nowMs)),
      ...(options.minExecutableBudgetMs !== undefined
        ? {minExecutableBudgetMs: options.minExecutableBudgetMs}
        : {}),
    });
    if (skip.skip || (candidates.length === 0 && excludedByBudget)) {
      options.onDiagnostic?.({
        offeredCandidates: candidates.length, sentCandidates: 0,
        status: 'skipped',
        reason: skip.skip ? skip.reason : 'no_appendable_gap',
        stage: 'gate',
        sends: 0,
        requestSentAt: null,
        firstByteAt: null,
        generationEndedAt: null,
        validatedAt: null,
        cancelledAt: null,
        httpStatus: null,
        finishReason: 'skipped',
        modelObserved: null,
        providerObserved: null,
        targetActivationId: null,
        decision: null,
        contextDropped: null,
        failures: [],
      });
      return undefined;
    }
    // The gate already proved identity and a non-blank prompt (rc-3); the
    // selector only needs the prompt body from here on.
    const prompt = promptContent ?? '';
    const turnWorkspaceDir = workspaceDir || options.workspaceDir;

    // Principle Context (SPEC v1.1 §5.1/§5.4.1): the authorization gate runs
    // AFTER the skip gate. S1 (not `=== true`) performs zero stat/read by
    // construction — the Reader is never called. Only an authorized turn
    // performs ONE bounded read; any Reader failure degrades to a no-context
    // turn (S2), never an error into the host prompt path.
    // The abort signal is created BEFORE the context read so the Reader's
    // stage gates can honor the same cooperative abort the selection uses.
    const signal = hostDeadlineAt === undefined ? undefined : AbortSignal.timeout(Math.max(1, hostDeadlineAt - now()));
    let principleContext: string | undefined;
    let contextFailure: string | undefined;
    if (options.sendPrincipleContext === true) {
      try {
        // The Reader shares the host's remaining Adaptive window: its stage
        // gates consume the same absolute deadline the selection runs under
        // (minus the output reserve), so slow I/O cannot eat the turn's
        // budget before the model request starts (SPEC §5.8).
        const read = await (options.readPrincipleContextImpl ?? readPrincipleContext)(turnWorkspaceDir, {
          ...(hostDeadlineAt !== undefined ? {deadlineAt: hostDeadlineAt} : {}),
          ...(signal ? {signal} : {}),
          ...(options.now ? {now: options.now} : {}),
        });
        if (read.status === 'available') {
          principleContext = read.text;
        } else {
          // Bounded enum-only diagnostic (status + reason), never context text.
          contextFailure = `principle_context:${read.status}:${read.reason}`;
        }
      } catch {
        // Belt-and-braces: the Reader contract is "never throws", but a
        // failure here may only cost the context, never the selection.
        contextFailure = 'principle_context:unreadable:read_failed';
      }
    }

    const outcome = await runAdaptiveSelection({
      workspaceDir: turnWorkspaceDir,
      currentPrompt: prompt,
      ...(turnId && options.previousUserTask ? {previousUserTask: options.previousUserTask} : {}),
      candidates,
      replacementByActivationId,
      model: options.model,
      requestTimeoutMs,
      ...(principleContext !== undefined ? {principleContext} : {}),
      ...(hostDeadlineAt !== undefined ? {outerDeadlineAt: hostDeadlineAt, signal} : {}),
      ...(options.now ? {now: options.now} : {}),
      ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
    });
    // S-state (SPEC v1.1 §5.4.1): a single bounded enum the four host
    // diagnostic surfaces project verbatim, so an Owner can always tell
    // whether the context actually participated in this decision. Computed
    // AFTER the selection so the budget-drop marker is already final.
    // `sent` is evidence-backed, never inferred from `principleContext` alone:
    // it requires the authorization, a successful read, no budget drop, AND a
    // real dispatch of a request that carried the field (`sends > 0`). A
    // refused input or an expired deadline before the send leaves `sends` at
    // 0 — the context did NOT participate, so no `sent` is fabricated.
    const principleContextState: 'sent' | 'unauthorized' | 'unavailable' | 'dropped_budget' | undefined
      = options.sendPrincipleContext !== true
        ? 'unauthorized'
        : contextFailure !== undefined
          ? 'unavailable'
          : outcome.diagnostics.contextDropped !== null
            ? 'dropped_budget'
            : principleContext !== undefined && outcome.sends > 0 ? 'sent' : undefined;

    options.onDiagnostic?.({
      offeredCandidates: candidates.length,
      sentCandidates: outcome.sends ? outcome.diagnostics.sentCandidates ?? 0 : 0,
      status: outcome.status,
      reason: outcome.reason,
      stage: outcome.diagnostics.stage,
      sends: outcome.sends,
      requestSentAt: outcome.diagnostics.requestSentAt,
      firstByteAt: outcome.diagnostics.firstByteAt,
      generationEndedAt: outcome.diagnostics.generationEndedAt,
      validatedAt: outcome.diagnostics.validatedAt,
      cancelledAt: outcome.diagnostics.cancelledAt,
      httpStatus: outcome.diagnostics.httpStatus,
      finishReason: outcome.diagnostics.finishReason,
      modelObserved: outcome.diagnostics.modelObserved,
      providerObserved: outcome.diagnostics.providerObserved,
      targetActivationId: outcome.status === 'selected' && outcome.target ? outcome.target.activationId : null,
      decision: outcome.diagnostics.decision,
      contextDropped: outcome.diagnostics.contextDropped,
      ...(principleContextState !== undefined ? {principleContext: principleContextState} : {}),
      failures: [...outcome.diagnostics.failures, ...(contextFailure ? [contextFailure] : [])],
    });
    if (outcome.status !== 'selected' || !outcome.target) return undefined;
    return {
      artifactId: outcome.target.artifactId,
      activationId: outcome.target.activationId,
      additiveOnly: true,
      ...(hostDeadlineAt !== undefined ? {deadlineAt: hostDeadlineAt, signal} : {}),
    };
  };
}

export type AdaptivePriorityProviderResolution =
  | (AdaptiveActivationReadiness & {
      readonly ok: true;
      readonly readiness: 'ready';
      readonly provider: AdaptivePriorityProvider;
    })
  | (AdaptiveActivationReadiness & {readonly ok: false});

export interface CreateAdaptiveProviderFromConfigOptions
  extends Omit<CreateAdaptivePriorityProviderOptions, 'workspaceDir' | 'model'> {
  readonly env?: Record<string, string | undefined>;
  readonly flag?: AdaptiveActivationFlag;
}

/**
 * Config-first factory for hosts (Codex pd-hook) that already loaded the
 * workspace config for the current turn.
 */
export function createAdaptivePriorityProviderForConfig(
  config: PdConfig,
  workspaceDir: string,
  options: CreateAdaptiveProviderFromConfigOptions = {},
): AdaptivePriorityProviderResolution {
  const resolved = resolveAdaptiveSelectionModel(config, options.env ?? process.env, options.flag);
  if (!resolved.ok) {
    return {
      ok: false,
      readiness: resolved.readiness,
      reason: resolved.reason,
      nextAction: resolved.nextAction,
    };
  }
  // Principle Context authorization (SPEC v1.1 §5.1/§6.2): evaluated EXACTLY
  // ONCE here, from the already-loaded-and-validated config, and injected as a
  // boolean the provider closure holds. No per-turn config re-read. Strict
  // `=== true` means: absent config, absent section, absent key, an explicit
  // false, and any invalid value rejected by the validator are ALL
  // unauthorized — fail-closed for every construction path (direct
  // construction and tests never pass the field, so they stay unauthorized).
  const { sendPrincipleContext } = resolved;
  const provider = createAdaptivePriorityProvider({
    workspaceDir,
    model: resolved.model,
    ...(options.flag === 'host.openclaw.adaptive_activation' && options.previousUserTask
      ? {previousUserTask: options.previousUserTask} : {}),
    sendPrincipleContext,
    ...(options.allowUnidentifiedInstruction === true && (options.flag === 'host.openclaw.adaptive_activation' || options.flag === 'host.workbuddy.adaptive_activation')
      ? {allowUnidentifiedInstruction: true} : {}),
    ...(options.requestTimeoutMs !== undefined ? {requestTimeoutMs: options.requestTimeoutMs} : {}),
    ...(options.outerDeadlineAt !== undefined ? {outerDeadlineAt: options.outerDeadlineAt} : {}),
    ...(options.outputReserveMs !== undefined ? {outputReserveMs: options.outputReserveMs} : {}),
    ...(options.minExecutableBudgetMs !== undefined ? {minExecutableBudgetMs: options.minExecutableBudgetMs} : {}),
    ...(options.now ? {now: options.now} : {}),
    ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}),
    ...(options.readPrincipleContextImpl ? {readPrincipleContextImpl: options.readPrincipleContextImpl} : {}),
    ...(options.onDiagnostic ? {onDiagnostic: options.onDiagnostic} : {}),
  });
  return {
    ok: true,
    readiness: 'ready',
    reason: `adaptive decision ready at '${resolved.model.endpoint}' (model '${resolved.model.model}')`,
    nextAction: 'none',
    provider,
  };
}

/**
 * Workspace-facing variant: mirrors the existing signal-classifier readiness
 * contract (flag → profile → api key) so a misconfigured workspace degrades to
 * Native with one observable reason instead of a silent model attempt.
 */
export function createAdaptivePriorityProviderForWorkspace(
  workspaceDir: string,
  options: CreateAdaptiveProviderFromConfigOptions = {},
): AdaptivePriorityProviderResolution {
  const configResult = loadPdConfigForPlugin(workspaceDir, options.env);
  if (!configResult.ok) {
    return {
      ok: false,
      readiness: 'needs_setup',
      reason: configResult.errors[0]?.reason ?? 'invalid .pd/config.yaml',
      nextAction: configResult.errors[0]?.nextAction ?? 'Fix .pd/config.yaml and retry',
    };
  }
  return createAdaptivePriorityProviderForConfig(configResult.effective.config, workspaceDir, options);
}
