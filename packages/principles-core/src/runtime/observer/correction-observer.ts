import { Type, type Static } from '@sinclair/typebox';
import type { PDRuntimeAdapter } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import { PDRuntimeError } from '../error-categories.js';

// ── Schemas ──────────────────────────────────────────────────────────────────

export const CorrectionObserverPayloadSchema = Type.Object({
  parentSessionId: Type.String(),
  workspaceDir: Type.String(),
  keywordStoreSummary: Type.Object({
    totalKeywords: Type.Number(),
    terms: Type.Array(Type.Object({
      term: Type.String(),
      weight: Type.Number(),
      truePositiveCount: Type.Optional(Type.Number()),
      falsePositiveCount: Type.Optional(Type.Number()),
    })),
  }),
  feedbackCounts: Type.Optional(Type.Object({
    tp: Type.Number(), fp: Type.Number(), miss: Type.Number(), tn: Type.Number(),
  })),
  confirmedMissMessages: Type.Optional(Type.Array(Type.String())),
  recentMessages: Type.Array(Type.String()),
  trajectoryHistory: Type.Array(Type.Object({
    sessionId: Type.String(),
    timestamp: Type.String(),
    term: Type.String(),
    userMessage: Type.String(),
  })),
});

export type CorrectionObserverPayload = Static<typeof CorrectionObserverPayloadSchema>;

export const CorrectionObserverOutputV1Schema = Type.Object({
  updated: Type.Boolean(),
  updates: Type.Optional(Type.Record(Type.String(), Type.Object({
    action: Type.Union([Type.Literal('add'), Type.Literal('update'), Type.Literal('remove')]),
    weight: Type.Optional(Type.Number()),
    falsePositiveRate: Type.Optional(Type.Number()),
    reasoning: Type.String(),
  }))),
  fpTerms: Type.Optional(Type.Array(Type.String())),
  fpAnalysisStatus: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('skipped')])),
  summary: Type.String(),
});

export type CorrectionObserverOutputV1 = Static<typeof CorrectionObserverOutputV1Schema>;

// ── CorrectionObserver ─────────────────────────────────────────────────────────

export interface CorrectionObserverDeps {
  readonly runtimeAdapter: PDRuntimeAdapter;
}

export interface CorrectionObserverOptions {
  readonly timeoutMs?: number;
  readonly agentId?: string;
}

export class CorrectionObserver {
  /**
   * PRI-633: base-layer system prompt (role declaration). Previously the
   * first line of buildPrompt's message; now delivered via the system channel.
   */
  static readonly SYSTEM_PROMPT = 'You are a correction keyword optimizer.';

  private readonly runtimeAdapter: PDRuntimeAdapter;
  private readonly timeoutMs: number;
  private readonly agentId: string;

  constructor(deps: CorrectionObserverDeps, options?: CorrectionObserverOptions) {
    this.runtimeAdapter = deps.runtimeAdapter;
    this.timeoutMs = CorrectionObserver.effectiveTimeoutMs(options?.timeoutMs);
    this.agentId = options?.agentId ?? 'correction-observer';
  }

  /** One policy across host adapters; a valid explicit bound can only shorten
   * the existing default/profile limit. A caller's exhausted parent window
   * is a skip, not a zero/negative model timeout. */
  static effectiveTimeoutMs(profile?: number | null, caller?: number, remainingParent?: number): number {
    const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
    const profileMs = valid(profile) ? Math.max(1, Math.floor(profile)) : 30_000;
    const callerMs = valid(caller) ? Math.max(1, Math.floor(caller)) : Infinity;
    const parentMs = remainingParent === undefined ? Infinity : Number.isFinite(remainingParent) ? Math.max(0, Math.floor(remainingParent)) : 0;
    return Math.min(60_000,profileMs,callerMs,parentMs);
  }

  /**
   * Replicates prompt construction from correctionObserverWorkflowSpec
   * (PRI-633: the role declaration moved to SYSTEM_PROMPT / the system channel;
   * this message carries only task data and protocol rules).
   */
  static buildPrompt(payload: CorrectionObserverPayload): string {
    const { keywordStoreSummary, recentMessages, trajectoryHistory } = payload;
    const MAX_TRAJECTORY_MESSAGE_LENGTH = 80;

    // PRI-812: hitCount removed from the payload — its only writer
    // (CorrectionCueLearner.recordHits) had zero production callers, so this
    // field was structurally always 0 and made the REMOVE rule fire on false
    // premises. TP/FP are the real, Stage2-confirmed counters.
    const termsList = keywordStoreSummary.terms
      .map(t => `  - term="${t.term}", weight=${t.weight}, TP=${t.truePositiveCount ?? 'unavailable'}, FP=${t.falsePositiveCount ?? 'unavailable'}`)
      .join('\n');

    const messages = recentMessages.length > 0
      ? recentMessages.map(m => `  - ${JSON.stringify(m)}`).join('\n')
      : '  (none)';

    const trajectory = trajectoryHistory.length > 0
      ? trajectoryHistory
        .map(t => `  - [${t.sessionId}] keyword="${t.term === '' ? '(none matched)' : t.term}" (${t.timestamp}): ${t.userMessage.substring(0, MAX_TRAJECTORY_MESSAGE_LENGTH)}`)
        .join('\n')
      : '  (none)';

    return [
      '## TASK',
      'Analyze the current correction keyword store and recent user messages.',
      'Recommend ADD actions to improve correction cue accuracy. Existing weights and cues are fixed until independently validated.',
      'Also identify terms that triggered false positives (correctionDetected fired but user message doesn\'t indicate actual frustration).',
      '',
      '## Current Keyword Store (' + keywordStoreSummary.totalKeywords + ' terms):',
      termsList,
      '',
      '## Independently confirmed host feedback:',
      payload.feedbackCounts ? JSON.stringify(payload.feedbackCounts) : '(unavailable)',
      'Counts describe classifications, not the identity or wording of any particular message; do not infer a term from counts alone.',
      '## Exact retained messages from independently confirmed missed corrections:',
      payload.confirmedMissMessages?.map(message => JSON.stringify(message)).join('\n') || '(none)',
      'Prefer these and confirmed trajectory examples over arbitrary ordinary conversation; do not infer a correction from a count alone.',
      '',
      '## Recent User Messages (' + recentMessages.length + ' messages):',
      messages,
      '',
      '## Correction Trajectory (recent confirmed corrections, D-40-08):',
      'Each line is one confirmed correction: the keyword that fired (or "(none matched)") plus the user text.',
      trajectory,
      '',
      '## Rules:',
      '- ADD: If a correction pattern is detected in messages but not in store',
      '  - PRI-788 G3: prefer CORRECTION-SEMANTICS phrasings (user telling the agent it did something wrong) over generic venting.',
      '    High-value patterns: corrective instructions and accountability ("我说的是…", "不是让你…", "谁让你…", "先确认再改", "又搞错了", "都说了…").',
      '    Low value: pure venting without a corrective point ("什么狗屎", "疯了") — those belong to empathy, not correction cues.',
      '  - Terms must be literal substrings as they appear in messages (matching is exact substring, lowercased).',
      '  - A term is a MATCHER, so it has to be able to recur: store the shortest distinctive fragment',
      '    ("改了个什么鬼", not "我不清楚你到底改了什么"). A full user sentence will never match again and is dead weight.',
      '  - Never copy a trajectory keyword="(none matched)" line or an LLM reason into a term: those are prose, not keywords.',
      '- Feedback counts are event-bound observations for this host. unavailable means unknown, not zero.',
      '- Do not change existing weights or remove any cue. Recent silence is not evidence of a false positive.',
      '- FALSE POSITIVE: Review hint only: If a term appears in trajectory but the user message doesn\'t actually express frustration (e.g., user said "wrong" but in a factual context, not emotional)',
      '- fpAnalysisStatus: set to "completed" if you performed trajectory analysis (even if no FPs found), or "skipped" if trajectory was empty/unavailable',
      '- In "updates", each KEY is a candidate term itself. Never put the action word in the key.',
      '- Keep reasoning concise (max 100 chars)',
      '- Weight range: 0.1-0.9',
      '',
      'Return strict JSON (no markdown):',
      '{"updated": boolean, "updates": {"<term>": {"action": "add", "weight": number, "reasoning": string}}, "fpTerms": ["term1", ...], "fpAnalysisStatus": "completed" | "skipped", "summary": string}',
      'Note: fpTerms is optional — only include if you identified clear false positives.',
    ].join('\n');
  }

  /**
   * Run the simplified one-shot Correction Observer.
   */
  async run(input: CorrectionObserverPayload): Promise<CorrectionObserverOutputV1> {
    // A blocking provider startRun is part of the SAME invocation budget as
    // fallback, polling and output reads. Use the monotonic clock; never
    // restart the deadline after the provider returns.
    const deadline = performance.now() + this.timeoutMs;
    const prompt = CorrectionObserver.buildPrompt(input);
    let runId: string | undefined;
    let expired = false;
    let cancelled = false;
    function deadlineError(): PDRuntimeError {
      expired = true;
      return new PDRuntimeError('timeout','CorrectionObserver run timed out at its bounded deadline',{observerDeadlineExceeded:true});
    }
    const cancelKnown = () => {
      if (runId === undefined || cancelled) return;
      cancelled = true;
      // Best-effort cancellation must not itself extend this deadline.
      try {void this.runtimeAdapter.cancelRun(runId).catch(() => undefined);} catch { /* adapter cancellation unavailable */ }
    };
    const withinDeadline = async <T>(work: () => Promise<T>): Promise<T> => {
      const left = Math.floor(deadline - performance.now());
      if (left <= 0) throw deadlineError();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadlinePromise = new Promise<never>((_resolve,reject) => {
          timer = setTimeout(() => reject(deadlineError()),left);
        });
        const value = await Promise.race([work(),deadlinePromise]);
        if (performance.now() >= deadline) throw deadlineError();
        return value;
      } finally {clearTimeout(timer);}
    };
    let outputResult: Awaited<ReturnType<PDRuntimeAdapter['fetchOutput']>>;
    try {
      const runHandle = await withinDeadline(() => this.runtimeAdapter.startRun({
        agentSpec: { agentId: this.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
        taskRef: { taskId: `corr_obs_${Date.now()}` },
        inputPayload: prompt,
        contextItems: [],
        outputSchemaRef: 'correction-observer-output',
        timeoutMs: Math.max(1,Math.floor(deadline - performance.now())),
        systemPrompt: CorrectionObserver.SYSTEM_PROMPT,
      }).then(handle => {
        runId = handle.runId;
        // Some transports return their handle after the outer deadline.
        if (expired || performance.now() >= deadline) cancelKnown();
        return handle;
      }));
      while (true) {
        const status = await withinDeadline(() => this.runtimeAdapter.pollRun(runHandle.runId));
        if (status.status === 'succeeded') break;
        if (status.status === 'timed_out') throw new PDRuntimeError('timeout','CorrectionObserver provider reported timed_out');
        if (status.status === 'failed' || status.status === 'cancelled') {
          // The human reason may contain private provider output.
          throw new Error(`CorrectionObserver run failed: ${status.status}`);
        }
        await withinDeadline(() => new Promise<void>(resolve => setTimeout(resolve,Math.min(500,Math.max(1,Math.floor(deadline-performance.now()))))));
      }
      outputResult = await withinDeadline(() => this.runtimeAdapter.fetchOutput(runHandle.runId));
    } catch(error) {
      if (expired || error instanceof PDRuntimeError && error.category === 'timeout') cancelKnown();
      throw error;
    }

    if (!outputResult?.payload || typeof outputResult.payload !== 'object' || Array.isArray(outputResult.payload)) {
      throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: missing object');
    }
    const payload = outputResult.payload as Record<string, unknown>;

    // Strict runtime schema verification
    const VALID_ACTIONS = new Set(['add', 'update', 'remove']);

    if (
      typeof payload.updated !== 'boolean' ||
      typeof payload.summary !== 'string'
    ) {
      throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: invalid updated/summary');
    }

    if (payload.updates !== undefined && payload.updates !== null) {
      if (typeof payload.updates !== 'object' || Array.isArray(payload.updates)) {
        throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: updates must be a record');
      }
      for (const val of Object.values(payload.updates as Record<string, unknown>)) {
        if (typeof val !== 'object' || val === null || Array.isArray(val)) {
          throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: updates entry must be an object');
        }
        const entry = val as Record<string, unknown>;
        if (!VALID_ACTIONS.has(entry.action as string)) {
          throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: updates entry action must be add|update|remove');
        }
        if (typeof entry.reasoning !== 'string') {
          throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: updates entry reasoning must be a string');
        }
      }
    }

    if (payload.fpTerms !== undefined && payload.fpTerms !== null) {
      if (!Array.isArray(payload.fpTerms)) {
        throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: fpTerms must be an array');
      }
      for (let i = 0; i < payload.fpTerms.length; i++) {
        if (typeof payload.fpTerms[i] !== 'string') {
          throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: fpTerms entry must be a string');
        }
      }
    }

    if (payload.fpAnalysisStatus !== undefined && payload.fpAnalysisStatus !== null) {
      if (payload.fpAnalysisStatus !== 'completed' && payload.fpAnalysisStatus !== 'skipped') {
        throw new PDRuntimeError('output_invalid','CorrectionObserver output validation failed: fpAnalysisStatus must be completed|skipped');
      }
    }

    return payload as CorrectionObserverOutputV1;
  }
}
