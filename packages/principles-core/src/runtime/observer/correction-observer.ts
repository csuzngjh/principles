import { Type, type Static } from '@sinclair/typebox';
import type { PDRuntimeAdapter } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';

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
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.agentId = options?.agentId ?? 'correction-observer';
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
    const prompt = CorrectionObserver.buildPrompt(input);

    // One-shot start run
    const runHandle = await this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId: `corr_obs_${Date.now()}` },
      inputPayload: prompt,
      contextItems: [],
      outputSchemaRef: 'correction-observer-output',
      timeoutMs: this.timeoutMs,
      systemPrompt: CorrectionObserver.SYSTEM_PROMPT,
    });

    // Poll until terminal
    const deadline = Date.now() + this.timeoutMs;
    const pollIntervalMs = 500;
    let terminal = false;

    while (Date.now() < deadline) {
      const status = await this.runtimeAdapter.pollRun(runHandle.runId);
      if (status.status === 'succeeded') {
        terminal = true;
        break;
      }
      if (status.status === 'failed' || status.status === 'timed_out' || status.status === 'cancelled') {
        throw new Error(`CorrectionObserver run failed: ${status.status} | reason: ${status.reason ?? 'unknown'}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    if (!terminal) {
      let cancelReason = '';
      try {
        await this.runtimeAdapter.cancelRun(runHandle.runId);
      } catch (cancelErr) {
        cancelReason = ` | cancelFailed: ${String(cancelErr)}`;
      }
      throw new Error(`CorrectionObserver run timed out after ${this.timeoutMs}ms${cancelReason}`);
    }

    // Fetch and parse output
    const outputResult = await this.runtimeAdapter.fetchOutput(runHandle.runId);
    if (!outputResult?.payload) {
      throw new Error(`CorrectionObserver run yielded empty output`);
    }

    const payload = outputResult.payload as Record<string, unknown>;

    // Strict runtime schema verification
    const VALID_ACTIONS = new Set(['add', 'update', 'remove']);

    if (
      typeof payload.updated !== 'boolean' ||
      typeof payload.summary !== 'string'
    ) {
      throw new Error(`CorrectionObserver output validation failed: ${JSON.stringify(payload).substring(0, 200)}`);
    }

    if (payload.updates !== undefined && payload.updates !== null) {
      if (typeof payload.updates !== 'object' || Array.isArray(payload.updates)) {
        throw new Error(`CorrectionObserver output validation failed: updates must be a record, got ${typeof payload.updates}`);
      }
      for (const [key, val] of Object.entries(payload.updates as Record<string, unknown>)) {
        if (typeof val !== 'object' || val === null || Array.isArray(val)) {
          throw new Error(`CorrectionObserver output validation failed: updates["${key}"] must be an object, got ${typeof val}`);
        }
        const entry = val as Record<string, unknown>;
        if (!VALID_ACTIONS.has(entry.action as string)) {
          throw new Error(`CorrectionObserver output validation failed: updates["${key}"].action must be add|update|remove, got "${String(entry.action)}"`);
        }
        if (typeof entry.reasoning !== 'string') {
          throw new Error(`CorrectionObserver output validation failed: updates["${key}"].reasoning must be a string, got ${typeof entry.reasoning}`);
        }
      }
    }

    if (payload.fpTerms !== undefined && payload.fpTerms !== null) {
      if (!Array.isArray(payload.fpTerms)) {
        throw new Error(`CorrectionObserver output validation failed: fpTerms must be an array, got ${typeof payload.fpTerms}`);
      }
      for (let i = 0; i < payload.fpTerms.length; i++) {
        if (typeof payload.fpTerms[i] !== 'string') {
          throw new Error(`CorrectionObserver output validation failed: fpTerms[${i}] must be a string, got ${typeof payload.fpTerms[i]}`);
        }
      }
    }

    if (payload.fpAnalysisStatus !== undefined && payload.fpAnalysisStatus !== null) {
      if (payload.fpAnalysisStatus !== 'completed' && payload.fpAnalysisStatus !== 'skipped') {
        throw new Error(`CorrectionObserver output validation failed: fpAnalysisStatus must be completed|skipped, got "${String(payload.fpAnalysisStatus)}"`);
      }
    }

    return payload as CorrectionObserverOutputV1;
  }
}
