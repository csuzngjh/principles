import type { IncomingMessage, ServerResponse } from 'node:http';
import { LedgerIntegrityError } from '@principles/core/principle-tree-ledger';
import { LifecycleConsoleModel } from '../models/LifecycleConsoleModel.js';
import { sendSuccess, sendError, sendNotFound, errorMessage } from '../utils/response.js';

const models = new Map<string, LifecycleConsoleModel>();

function getModel(workspaceDir: string): LifecycleConsoleModel {
  let model = models.get(workspaceDir);
  if (!model) {
    model = new LifecycleConsoleModel(workspaceDir);
    models.set(workspaceDir, model);
  }
  return model;
}

/* eslint-disable @typescript-eslint/max-params */
export async function handleLifecycleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceDir: string,
  subPath: string,
): Promise<void> {
  if (req.method !== 'GET') {
    sendNotFound(res, `Route /api/lifecycle${subPath} not found`);
    return;
  }

  // GET /api/lifecycle/principles/:principleId
  const principleMatch = /^[/]principles[/]([^/]+)$/.exec(subPath);
  if (principleMatch) {
    const [, rawId] = principleMatch;
    if (!rawId) {
      sendError(res, 400, 'invalid_encoding', 'Principle ID is missing');
      return;
    }
    let principleId: string;
    try {
      principleId = decodeURIComponent(rawId);
    } catch {
      sendError(res, 400, 'invalid_encoding', 'Principle ID contains invalid percent encoding');
      return;
    }
    const model = getModel(workspaceDir);
    try {
      const result = model.getLifecycleMetrics(principleId);
      if (!result) {
        // DEFECT-006 (PRI-515): A null result means the principle is not in the
        // lifecycle read model (recently created, no rules/implementations, or
        // the ledger does not exist yet). The frontend calls this endpoint for
        // every active principle on the activation page; returning 404 here
        // causes the browser to log a network console error that frontend
        // `try/catch` cannot suppress. Return 200 + insufficientData so the
        // frontend can render the "no lifecycle data yet" state cleanly.
        // EP-03 / ERR-002: graceful degradation carries a structured reason
        // via the `note` field — same shape as the model-layer insufficientData
        // branch, so the frontend needs only one rendering path.
        sendSuccess(res, {
          principleId,
          adherence: {
            insufficientData: true,
            rate: null,
            note: '该原则尚无规则，无法计算依从率',
          },
          ruleMetrics: [],
        });
        return;
      }
      sendSuccess(res, result);
    } catch (err: unknown) {
      if (err instanceof LedgerIntegrityError) {
        // The optional metrics panel can render a degraded answer, but an
        // unreadable ledger must not be mistaken for a principle with no rules.
        sendSuccess(res, {
          principleId,
          adherence: { insufficientData: true, rate: null, note: '原则账本暂时不可读取，无法计算依从率' },
          ruleMetrics: [],
        });
        return;
      }
      const message = errorMessage(err);
      sendError(res, 500, 'lifecycle_metrics_error', message);
    }
    return;
  }

  sendNotFound(res, `Route /api/lifecycle${subPath} not found`);
}

export function disposeLifecycleModels(): void {
  models.clear();
}
