/**
 * Principle Usage Route — PRI-1371 (Pain B2).
 *
 * GET /api/ingestion/principle-usage
 *
 * Read-only, single-workspace, fixed 7-day window. Non-GET → 405.
 * The view carries counts, timestamps, IDs and reason codes only —
 * never session text, never raw confirmation resolutions.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { computePrincipleUsage } from '../models/PrincipleUsageConsoleModel.js';
import { sendMethodNotAllowed, sendSuccess } from '../utils/response.js';

export function handlePrincipleUsageRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { workspaceDir: string },
): void {
  if ((req.method ?? 'GET') !== 'GET') {
    sendMethodNotAllowed(res);
    return;
  }
  sendSuccess(res, computePrincipleUsage(ctx.workspaceDir));
}
