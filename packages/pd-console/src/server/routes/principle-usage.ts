/**
 * Principle Usage Route — PRI-1371 (Pain B2), extended by PRI-1376.
 *
 * GET /api/ingestion/principle-usage
 *
 * Read-only, single-workspace, fixed 7-day window. Non-GET → 405.
 * The view carries counts, timestamps, IDs and reason codes only —
 * never session text, never raw confirmation resolutions.
 *
 * PRI-1376: the Codex host's hooks-trust verdict comes from the ONE CLI
 * authority (`pd health --host codex` via CodexGovernanceHealthModel,
 * cache-shared with the health route) and is passed into the read model as
 * an external input, so the Codex card can carry the persistent
 * `hooks_not_trusted` / `hooks_not_arriving` breakpoints. The collector is
 * injected by the server wiring (production) or by tests (a stub) — the
 * route itself never spawns a subprocess or re-derives trust.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { computePrincipleUsage } from '../models/PrincipleUsageConsoleModel.js';
import type { CodexHooksTrustReading } from '../models/PrincipleUsageConsoleModel.js';
import { sendMethodNotAllowed, sendSuccess } from '../utils/response.js';
import type { CodexHealthResult } from './health.js';

export function handlePrincipleUsageRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    workspaceDir: string;
    /** The cached CLI-authority collector (production) or a test stub. */
    collectCodexGovernance: (workspaceDir: string) => Promise<CodexHealthResult>;
  },
): Promise<void> {
  return (async (): Promise<void> => {
    if ((req.method ?? 'GET') !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    let codexHooksTrust: CodexHooksTrustReading | undefined;
    try {
      const codexGovernance = await ctx.collectCodexGovernance(ctx.workspaceDir);
      // The result union has two 'ok' shapes (bare health, or {health}) —
      // unwrap the one that carries the health object. `in` here is typed-union
      // narrowing over our own authority's return shapes, not an untrusted
      // membership probe (rc-5 targets untrusted objects).
      if (codexGovernance.status === 'ok') {
        // eslint-disable-next-line no-restricted-syntax -- typed-union narrowing, see comment above
        const health = 'health' in codexGovernance ? codexGovernance.health : codexGovernance;
        const { trusted, detectable } = health.hooksTrust;
        codexHooksTrust = { detectable, ...(trusted !== undefined ? { trusted } : {}) };
      }
      // A collection failure (status 'unknown') contributes no trust verdict:
      // no hooks breakpoint is fabricated from "could not determine" (rc-9).
    } catch {
      codexHooksTrust = undefined;
    }
    sendSuccess(res, computePrincipleUsage(ctx.workspaceDir, new Date(), { codexHooksTrust }));
  })();
}
