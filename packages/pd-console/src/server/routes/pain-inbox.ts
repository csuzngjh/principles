/**
 * Pain Inbox Console API Routes — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2.
 *
 * - GET  /api/pain-inbox              — list active Owner-confirmable Pain Inbox candidates
 * - POST /api/pain-inbox/:id/approve  — approve via W3 CAS state machine (or acknowledgeOnly)
 * - POST /api/pain-inbox/:id/dismiss  — dismiss candidate to terminal inbox_dismissed
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  admitOwnerApprovedInboxCandidate,
  dismissPainInboxCandidate,
  listPainInboxItems,
  type PainInboxHostKind,
} from '@principles/host-runtime';
import {
  sendBadRequest,
  sendError,
  sendMethodNotAllowed,
  sendNotFound,
  sendSuccess,
} from '../utils/response.js';

const MAX_BODY_SIZE = 1024 * 32;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length;
      if (totalSize > MAX_BODY_SIZE) {
        reject(new Error('Request body exceeds maximum allowed size'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalJsonObject(text: string): Record<string, unknown> | null {
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseHostFilter(req: IncomingMessage): PainInboxHostKind | undefined {
  try {
    const host = new URL(req.url ?? '/', 'http://localhost').searchParams.get('host');
    if (host === 'openclaw' || host === 'codex' || host === 'workbuddy') return host;
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

export async function handlePainInboxRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { workspaceDir: string; subPath: string },
): Promise<void> {
  const { workspaceDir, subPath } = ctx;
  const method = req.method ?? 'GET';

  // GET /api/pain-inbox
  if (subPath === '' || subPath === '/') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res);
      return;
    }
    const hostFilter = parseHostFilter(req);
    const result = listPainInboxItems({
      workspaceDir,
      ...(hostFilter !== undefined ? { hostFilter } : {}),
    });
    sendSuccess(res, result);
    return;
  }

  // POST /api/pain-inbox/:id/approve
  const approveMatch = /^\/([^/]+)\/approve$/.exec(subPath);
  if (approveMatch) {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    const itemId = decodeURIComponent(approveMatch[1] ?? '');
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = parseOptionalJsonObject(bodyText);
    if (body === null) {
      sendBadRequest(res, 'Body must be a JSON object');
      return;
    }
    const ownerNote = typeof body.ownerNote === 'string' ? body.ownerNote : undefined;
    const acknowledgeOnly = body.acknowledgeOnly === true;
    const result = await admitOwnerApprovedInboxCandidate({
      workspaceDir,
      itemId,
      ...(ownerNote !== undefined ? { ownerNote } : {}),
      ...(acknowledgeOnly ? { acknowledgeOnly: true } : {}),
    });
    if (!result.ok) {
      sendError(res, 500, 'inbox_approve_failed', result.reason, { nextAction: result.nextAction });
      return;
    }
    if (result.disposition === 'not_found') {
      sendNotFound(res, `Pain Inbox item ${itemId} not found`);
      return;
    }
    sendSuccess(res, result);
    return;
  }

  // POST /api/pain-inbox/:id/dismiss
  const dismissMatch = /^\/([^/]+)\/dismiss$/.exec(subPath);
  if (dismissMatch) {
    if (method !== 'POST') {
      sendMethodNotAllowed(res);
      return;
    }
    const itemId = decodeURIComponent(dismissMatch[1] ?? '');
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      sendBadRequest(res, 'Request body exceeds maximum allowed size');
      return;
    }
    const body = parseOptionalJsonObject(bodyText);
    if (body === null) {
      sendBadRequest(res, 'Body must be a JSON object');
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const result = dismissPainInboxCandidate({
      workspaceDir,
      itemId,
      ...(reason !== undefined ? { reason } : {}),
    });
    if (!result.ok) {
      sendError(res, 500, 'inbox_dismiss_failed', result.reason, { nextAction: result.nextAction });
      return;
    }
    if (result.disposition === 'not_found') {
      sendNotFound(res, `Pain Inbox item ${itemId} not found`);
      return;
    }
    sendSuccess(res, result);
    return;
  }

  sendNotFound(res, `Route /api/pain-inbox${subPath} not found`);
}
