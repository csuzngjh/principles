/**
 * GET /api/ingestion/chain — SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1:
 * the per-host 16-stage expandable pipeline chain for 采集健康.
 *
 * Read-only; one CLI spawn per request (the `pd health` authority — same
 * contract as /api/health/ingestion) plus in-process store reads. Failure is
 * explicit (rc-9): an assembly error answers 500 with reason + nextAction,
 * never a partial chain that looks complete.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorMessage, sendError, sendMethodNotAllowed, sendSuccess } from '../utils/response.js';
import { computeHostChainHealth } from '../models/HostChainHealthModel.js';

export interface HostChainRouteContext {
  readonly workspaceDir: string;
}

export async function handleHostChainRoute(req: IncomingMessage, res: ServerResponse, ctx: HostChainRouteContext): Promise<void> {
  if (req.method !== 'GET') {
    sendMethodNotAllowed(res);
    return;
  }
  try {
    const view = await computeHostChainHealth({ workspaceDir: ctx.workspaceDir });
    sendSuccess(res, view);
  } catch (error) {
    sendError(res, 500, 'host_chain_error', errorMessage(error), {
      nextAction: 'Run `pd health --workspace <dir> --json` to see the structured ingestion section.',
    });
  }
}
