/**
 * Shared pure primitives for host PostToolUse / after_tool_call structured
 * pain-receipt fallback (Option B convergence across Codex, WorkBuddy, and
 * OpenClaw).
 *
 * Host-specific contracts deliberately stay in each adapter:
 * - MCP tool-name namespace gates (probe-verified per host engine)
 * - MCP envelope parsers and transport-specific rejection codes
 * - Host turn-id semantics (submissionTurnId vs omitted vs targetTurnId)
 * - Prebound short-circuit policies and diagnostic line formats
 */
import * as path from 'node:path';
import {
  isSentinelSessionId,
  type SourceMaterialHostKind,
  type TargetTurnEvidenceRead,
} from '@principles/core/runtime';
import { listGovernanceConversationTextsForHostTurn } from './governance-observation-store.js';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';

export interface NormalizeHostEventIdInput {
  readonly value: unknown;
  readonly allowEmpty: boolean;
}

/**
 * Normalize a host-authoritative event id at the adapter boundary, matching
 * the trusted `_meta` reader. `null` means malformed; `undefined` means absent
 * (or an empty optional id when `allowEmpty` is true). Only the normalized
 * value may cross into Core.
 */
export function normalizeHostEventId(input: NormalizeHostEventIdInput): string | undefined | null {
  if (input.value === undefined) return undefined;
  if (typeof input.value !== 'string') return null;
  const id = input.value.trim();
  if (input.allowEmpty && id.length === 0) return undefined;
  return id.length > 0 && id.length <= 200 && !isSentinelSessionId(id) ? id : null;
}

export interface NormalizeReceiptWorkspaceDirInput {
  readonly workspaceDir: string;
  readonly parsedReceipt: unknown;
}

export interface NormalizedReceiptWorkspace {
  readonly workspaceDir: string;
  readonly receipt: unknown;
}

/**
 * Resolve host and receipt workspace spellings before exact validation — the
 * same directory written differently (`/w/p` vs `/w/p/.`) is the same
 * workspace; a genuinely different directory is still rejected by Core's exact
 * comparison. Empty `workspaceDir` strings are left untouched so `path.resolve`
 * never turns `''` into `process.cwd()`.
 */
export function normalizeReceiptWorkspaceDir(
  input: NormalizeReceiptWorkspaceDirInput,
): NormalizedReceiptWorkspace {
  const workspaceDir = path.resolve(input.workspaceDir);
  const { parsedReceipt } = input;
  if (
    typeof parsedReceipt !== 'object'
    || parsedReceipt === null
    || Array.isArray(parsedReceipt)
    || !Object.hasOwn(parsedReceipt, 'workspaceDir')
  ) {
    return { workspaceDir, receipt: parsedReceipt };
  }
  for (const [key, value] of Object.entries(parsedReceipt)) {
    if (key === 'workspaceDir' && typeof value === 'string' && value.length > 0) {
      return {
        workspaceDir,
        receipt: { ...parsedReceipt, workspaceDir: path.resolve(value) },
      };
    }
  }
  return { workspaceDir, receipt: parsedReceipt };
}

export interface ReadHostTargetTurnEvidenceInput {
  readonly workspaceDir: string;
  readonly hostKind: SourceMaterialHostKind;
  readonly sessionId: string;
  readonly turnId: string;
  /**
   * Optional override for the governance store reader (preserves caller-side
   * module mocks in adapter tests while defaulting to the direct store reader).
   */
  readonly listGovernanceTexts?: typeof listGovernanceConversationTextsForHostTurn;
}

/**
 * Consent-gated exact `(hostKind, rolloutIdentity, hostTurnId)` governance
 * store read (PRI-1273 / PRI-1283 R2 parity):
 * 1. Consults the source-material consent ledger FIRST — a denial returns
 *    `blocked_by_consent` before any store query.
 * 2. Queries the governance store for the exact `(sessionId, turnId)` turn —
 *    never a session scan or recent-turn fallback.
 * 3. Keeps the submit-time `governance_observation:<logicalKey>` sourceRef and
 *    2000-character excerpt cap.
 */
export function readHostTargetTurnEvidence(
  input: ReadHostTargetTurnEvidenceInput,
): TargetTurnEvidenceRead {
  const authorization = readSourceMaterialAuthorization({
    workspaceDir: input.workspaceDir,
    hostKind: input.hostKind,
  });
  if (authorization.status === 'blocked') {
    return { status: 'blocked_by_consent', reason: authorization.reason };
  }
  try {
    const listTexts = input.listGovernanceTexts ?? listGovernanceConversationTextsForHostTurn;
    const result = listTexts({
      workspaceDir: input.workspaceDir,
      hostKind: input.hostKind,
      rolloutIdentity: input.sessionId,
      hostTurnId: input.turnId,
      limit: 12,
    });
    if (!result.ok) {
      return { status: 'read_failed', reason: result.reason };
    }
    const entries = result.rows.map((row) => ({
      sourceRef: `governance_observation:${row.logicalKey}`,
      note: row.visibleText.slice(0, 2000),
    }));
    return entries.length > 0
      ? { status: 'available', entries }
      : { status: 'not_found' };
  } catch (error) {
    return {
      status: 'read_failed',
      reason: error instanceof Error ? error.message.slice(0, 120) : 'store_exception',
    };
  }
}
