/**
 * The Console's own target list (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §4.0/§4.1) — the second half of the aggregation protocol:
 *
 *   GET  /api/console/targets          the trusted targets this instance serves
 *   POST /api/console/targets/refresh  re-sample now; answers AFTER the run
 *
 * `/api/health` says WHICH installation, protocol and scope an instance is;
 * this route says WHICH workspaces it can serve, and WHICH reads accept the
 * all-hosts scope. It sits behind the same loopback Host/Origin guard as
 * every `/api/*` route — the "existing local identity check" the SPEC keeps
 * the target list behind — and returns no path: a target is addressed by its
 * opaque `workspaceRef`.
 *
 * The GET never waits on the CLI: it answers with the current catalog and its
 * own status. `pending` is "not sampled yet", never "no targets"; `stale`
 * keeps the last verified targets for reads and names why the latest sample
 * failed; `unavailable` means nothing was ever verified.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { CONSOLE_AGGREGATION_PROTOCOL_VERSION } from '@principles/install-layout';
import { toPublicCatalog } from '../console-targets.js';
import type { ConsoleTargetCatalog, TargetCatalogManager } from '../console-targets.js';
import { MERGED_READS } from '../merged-read.js';
import { sendError, sendJson } from '../utils/response.js';

export interface ConsoleTargetsRouteOptions {
  readonly subPath: string;
  readonly catalog: TargetCatalogManager;
}

/** The catalog as the browser reads it: the targets, and the reads that take the all-hosts scope (one owner: the server). */
export function publicCatalog(catalog: ConsoleTargetCatalog): Record<string, unknown> {
  return { ...toPublicCatalog(catalog, CONSOLE_AGGREGATION_PROTOCOL_VERSION), allScopeReads: MERGED_READS.map((spec) => spec.path) };
}

export async function handleConsoleTargetsRoute(req: IncomingMessage, res: ServerResponse, options: ConsoleTargetsRouteOptions): Promise<void> {
  if (options.subPath === '/targets') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, 'method_not_allowed', 'GET only — the target list is read-only; re-sampling is POST /api/console/targets/refresh.');
      return;
    }
    sendJson(res, 200, { success: true, data: publicCatalog(options.catalog.current()) });
    return;
  }
  if (options.subPath === '/targets/refresh') {
    if (req.method !== 'POST') {
      sendError(res, 405, 'method_not_allowed', 'POST only — a refresh re-samples the bindings; it changes none of them.');
      return;
    }
    // A refresh READS the Service Host status; it starts nothing, writes
    // nothing and binds nothing (§4.1: discovery is read-only).
    const catalog = await options.catalog.refresh();
    sendJson(res, 200, { success: true, data: publicCatalog(catalog) });
    return;
  }
  sendError(res, 404, 'not_found', `Unknown console path: ${options.subPath}. Only /api/console/targets and /api/console/targets/refresh exist.`);
}
