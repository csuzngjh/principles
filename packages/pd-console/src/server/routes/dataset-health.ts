import type { IncomingMessage, ServerResponse } from 'node:http';
import { localObservationPause, inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { readBody } from '../utils/request.js';
import { sendBadRequest, sendError, sendMethodNotAllowed, sendSuccess } from '../utils/response.js';

function observationCounts(workspaceDir: string) {
  try {
    const db = openSqliteDatabase(resolveTrajectoryDbPath(workspaceDir), { readonly: true });
    try {
      const rows = db.prepare(`SELECT host_kind AS host, COUNT(*) AS opportunities,
        COUNT(DISTINCT NULLIF(host_session_id,'')) AS sessions,
        MAX(pre_received_at) AS latest FROM observation_opportunities GROUP BY host_kind`).all();
      return rows;
    } finally { db.close(); }
  } catch {
    // The pause control remains usable when the trajectory is unavailable.
    return null;
  }
}

export async function handleDatasetHealth(req: IncomingMessage, res: ServerResponse, workspaceDir: string) {
  let paused: boolean | undefined;
  if (req.method === 'PATCH') {
    try {
      const body: unknown = JSON.parse(await readBody(req));
      if (!body || typeof body !== 'object' || !Object.hasOwn(body,'paused')
          || Object.keys(body).length !== 1 || typeof Reflect.get(body,'paused') !== 'boolean') {
        return sendBadRequest(res, 'Expected a boolean paused field.');
      }
      paused = Reflect.get(body,'paused');
    } catch { return sendBadRequest(res, 'Invalid pause request.'); }
  } else if (req.method !== 'GET') return sendMethodNotAllowed(res);
  try {
    const control = localObservationPause(workspaceDir, paused);
    const hosts = ['codex','workbuddy','openclaw'].map(host => {
      const scope = inspectForwardObservationAuthorization(workspaceDir,host);
      return {host, enabled:scope.ok, reason:scope.reason};
    });
    sendSuccess(res, {...control, hosts, counts:observationCounts(workspaceDir)});
  } catch {
    sendError(res,409,'observation_control_unavailable','Could not verify the local observation setting.',{
      nextAction:'Check the workspace state directory and process override, then refresh.',
    });
  }
}
