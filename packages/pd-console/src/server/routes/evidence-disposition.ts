/**
 * Read-only route: GET /api/governance/evidence-disposition
 *
 * Exposes the single shared `projectWorkspaceEvidenceDisposition` projection
 * (SPEC-PD-EVIDENCE-RECOVERY-001 FR-07 / FR-08) with optional
 * `?includeRecoveryPreview=true` and `?surface=companion`.
 *
 * Strictly read-only: zero DB mutations, zero LLM calls.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { projectWorkspaceEvidenceDisposition } from '@principles/host-runtime';
import { sendSuccess, sendError, sendMethodNotAllowed, errorMessage } from '../utils/response.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

export interface EvidenceDispositionRouteContext {
  readonly workspaceDir: string;
}

export function handleEvidenceDispositionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: EvidenceDispositionRouteContext,
): void {
  if (req.method !== 'GET') {
    sendMethodNotAllowed(res);
    return;
  }
  try {
    const urlStr = req.url ?? '/';
    const qIdx = urlStr.indexOf('?');
    const params = qIdx >= 0 ? new URLSearchParams(urlStr.slice(qIdx + 1)) : new URLSearchParams();
    const includeRecoveryPreview = params.get('includeRecoveryPreview') === 'true';
    const surface = params.get('surface');
    const report = projectWorkspaceEvidenceDisposition({
      workspaceDir: ctx.workspaceDir,
      includeRecoveryPreview,
      busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
    });
    if (surface === 'companion') {
      sendSuccess(res, {
        checkedAt: report.checkedAt,
        summary: report.summary,
        attention: report.companionAttention,
        unavailable: report.unavailable,
      });
      return;
    }
    sendSuccess(res, report);
  } catch (err) {
    sendError(res, 500, 'evidence_disposition_error', errorMessage(err), {
      nextAction: 'Inspect .pd/state.db readability and retry.',
    });
  }
}
