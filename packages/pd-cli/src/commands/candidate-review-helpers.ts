/**
 * Semantic reuse evaluation display and Dreamer-seed helpers for
 * `pd candidate review` extracted from `candidate.ts` (PRI-1359 P2-4).
 */
import {
  type finishOwnerCreateTail,
  ReuseEvaluationRunner,
  ReuseEvaluationError,
} from '@principles/core/runtime';
import { loadPdConfig } from '../services/pd-config-loader.js';
import { resolveRuntimeAdapterFromConfig } from '../services/runtime-adapter-resolver.js';


/**
 * PRI-917 v0.3.2 (Phase 3C-4): run the Semantic Reuse Evaluation Capability
 * against the lexical proposal and return a DISPLAY object.
 *
 * Display-only by construction:
 *   - the result is rendered for the Owner; nothing here persists, and the
 *     runner itself has no ledger path (Phase 3C-3);
 *   - the recommendation NEVER flows into an automatic decision — the Owner's
 *     `--decide` verdict is the only thing that reaches intake (T4);
 *   - any failure (capability disabled, profile unconfigured, LLM timeout,
 *     contract violation) degrades OBSERVABLY to `status: 'unavailable'`
 *     with the reason (SPEC §9) — the lexical proposal still shows, and the
 *     Owner can still decide (T5).
 *
 * Returns null when the capability is disabled in config (silent by design —
 * `pd config doctor` is the place that advertises the capability; a disabled
 * advisory stage should not add review noise).
 */
export type ReuseEvaluationDisplay =
  | { status: 'recommended'; recommendation: 'reuse' | 'create' | 'uncertain'; selectedPrincipleId?: string; rationale: string; confidence: number }
  | { status: 'unavailable'; reason: string };

export async function evaluateReuseProposal(
  workspaceDir: string,
  claim: { text: string; triggerPattern: string; action: string },
  entries: readonly {
    principleId: string;
    existingPrinciple: { text: string; triggerPattern: string; action: string; status: string };
  }[],
): Promise<ReuseEvaluationDisplay | null> {
  const configLoad = loadPdConfig(workspaceDir);
  const effective = configLoad.ok ? configLoad.effective : configLoad.defaults;
  const capability = effective.config.reuseEvaluation;
  if (!capability?.enabled) {
    return null;
  }
  if (entries.length === 0) {
    // Case A (SPEC §6): nothing credible was found — there is nothing to
    // evaluate, and intake proceeds to create without an Owner decision.
    return null;
  }

  // PRI-917 review (P2): timeout precedence — capability.timeoutMs wins,
  // otherwise the resolved PROFILE's own timeout (its documented default),
  // otherwise the runner's built-in default.
    const capabilityProfile = effective.config.runtimeProfiles[capability.runtimeProfile ?? ''];
  const profileTimeoutMs = capabilityProfile?.type === 'pi-ai' ? capabilityProfile.timeoutMs : undefined;
  try {
    const adapter = resolveRuntimeAdapterFromConfig({
      runtimeKind: 'config',
      workspaceDir,
      runtimeProfileId: capability.runtimeProfile,
    });
    const runner = new ReuseEvaluationRunner(
      { runtimeAdapter: adapter },
      { ...(capability.timeoutMs !== undefined ? { timeoutMs: capability.timeoutMs } : { ...(profileTimeoutMs !== undefined ? { timeoutMs: profileTimeoutMs } : {}) }) },
    );
    const output = await runner.recommend({
      candidate: claim,
      candidates: entries.map((entry) => ({
        principleId: entry.principleId,
        text: entry.existingPrinciple.text,
        triggerPattern: entry.existingPrinciple.triggerPattern,
        action: entry.existingPrinciple.action,
      })),
    });
    // PRI-917 review (P2): the validator deliberately does NOT check id
    // existence (INV-R08 lives one layer up, against the REAL shortlist).
    // This is that layer: a hallucinated/foreign id must not reach the Owner
    // as an executable-looking recommendation.
    if (output.recommendation === 'reuse') {
      const inShortlist = entries.some((entry) => entry.principleId === output.selectedPrincipleId);
      if (!inShortlist) {
        return {
          status: 'unavailable',
          reason: `selected_principle_not_in_shortlist:${output.selectedPrincipleId ?? '(absent)'}`,
        };
      }
    }
    return {
      status: 'recommended',
      recommendation: output.recommendation,
      ...(output.selectedPrincipleId !== undefined ? { selectedPrincipleId: output.selectedPrincipleId } : {}),
      rationale: output.rationale,
      confidence: output.confidence,
    };
  } catch (err: unknown) {
    const reason = err instanceof ReuseEvaluationError
      ? `${err.reason}: ${err.detail ?? err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
    return { status: 'unavailable', reason };
  }
}

type DreamerSeedReport = NonNullable<Awaited<ReturnType<typeof finishOwnerCreateTail>>>['dreamer'];

export function dreamerReport(report: DreamerSeedReport): Record<string, unknown> {
  return {
    dreamerStatus: report.status,
    ...(report.taskId ? { dreamerTaskId: report.taskId } : {}),
    ...(report.reason ? { dreamerReason: report.reason } : {}),
    ...(report.nextAction ? { nextAction: report.nextAction } : {}),
  };
}

export function printDreamerReport(report: DreamerSeedReport): void {
  if (report.taskId) {
    console.log(`  Dreamer Task: ${report.taskId} (${report.status})`);
  } else {
    console.log(`  Dreamer Task: not seeded — ${report.reason ?? 'unknown reason'}`);
  }
  if (report.nextAction) {
    console.log(`  Next Action:  ${report.nextAction}`);
  }
}

