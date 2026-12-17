/**
 * Local, unbound PD CLI receipt contract. It is deliberately unreachable
 * through MCP user arguments or request metadata. The caller supplies the
 * same verified workspace and live admission gate it owns for local work.
 */
import { createHash, randomUUID } from 'node:crypto';
import { evaluatePainIngress } from './pain-ingress.js';
import { createDiagnosticianTaskId, persistPendingPainSignal } from './pain-signal-bridge.js';
import { RuntimeStateManager, workspaceIdentityForComparison } from './store/runtime-state-manager.js';
import type { PDTaskStatus } from './task-status.js';

const CONTRACT = 'pd.local-cli-pain.v1' as const;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const KEY = /^([1-9][0-9]{12})\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/u;

export interface PreparedLocalCliPain {
  readonly version: typeof CONTRACT;
  readonly operationKey: string;
  readonly scope: string;
  readonly reason: string;
  readonly score: number;
}

/** Inside the existing pending root, never a second receipt database. */
export interface LocalCliPainReceiptMarker {
  readonly version: typeof CONTRACT;
  readonly scope: string;
  readonly keyDigest: string;
  readonly payloadDigest: string;
}

type Refusal = 'invalid_operation' | 'workspace_mismatch' | 'operation_expired' | 'not_authorized' | 'operation_conflict';
export type LocalCliPainAcceptance =
  | { readonly status: 'accepted' | 'already_accepted'; readonly painId: string; readonly taskId: string; readonly taskStatus: PDTaskStatus }
  | { readonly status: 'refused'; readonly reason: Refusal }
  | { readonly status: 'submit_unconfirmed' };

function digest(purpose: string, value: string): string {
  return createHash('sha256').update(CONTRACT).update('\0').update(purpose).update('\0').update(value).digest('hex');
}

function scopeDigest(workspaceDir: string): string {
  return digest('scope', workspaceIdentityForComparison(workspaceDir));
}

function hasShape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validReason(reason: unknown): reason is string {
  return typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 500;
}

function validScore(score: unknown): score is number {
  return typeof score === 'number' && Number.isInteger(score) && score >= 0 && score <= 100;
}

export function prepareLocalCliPain(workspaceDir: string, reason: string, score: number): PreparedLocalCliPain | null {
  if (!validReason(reason) || !validScore(score)) return null;
  // Each deliberate CLI action is a new operation. Reason/score never
  // select the identity, and an older key cannot acquire a later lifetime.
  return { version: CONTRACT, operationKey: Date.now() + '.' + randomUUID(), scope: scopeDigest(workspaceDir), reason, score };
}

function parseOperation(value: unknown): PreparedLocalCliPain | null {
  if (!hasShape(value, ['version', 'operationKey', 'scope', 'reason', 'score']) || value.version !== CONTRACT
    || typeof value.operationKey !== 'string' || !KEY.test(value.operationKey)
    || typeof value.scope !== 'string' || !/^[a-f0-9]{64}$/u.test(value.scope)
    || !validReason(value.reason) || !validScore(value.score)) return null;
  return { version: CONTRACT, operationKey: value.operationKey, scope: value.scope, reason: value.reason, score: value.score };
}

export function isExpiredLocalCliPainKey(key: string, now = Date.now()): boolean {
  const match = KEY.exec(key);
  if (match === null) return true;
  const preparedAt = Number(match[1]);
  return preparedAt > now || now - preparedAt >= MAX_AGE_MS;
}

function currentAuthority(read: () => boolean): boolean {
  try { return read() === true; } catch { return false; }
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function exactMarker(value: unknown, expected: LocalCliPainReceiptMarker): boolean {
  return hasShape(value, ['version', 'scope', 'keyDigest', 'payloadDigest'])
    && value.version === expected.version && value.scope === expected.scope
    && value.keyDigest === expected.keyDigest && value.payloadDigest === expected.payloadDigest;
}

class AuthorityChanged extends Error {}
export type LocalCliPainCommitFence = () => (() => void) | null;

// Initialization of a fresh connection itself can take a SQLite write lock.
// Starting another synchronous SQLite open in this process while a previous
// async transaction is active would block the event loop that must commit
// it. Serialize the local connection lifecycle per workspace; different
// processes still arbitrate solely on SQLite and the existing task PK.
const inProcessReceivers = new Map<string, Promise<void>>();
async function serializeWorkspace<T>(scope: string, action: () => Promise<T>): Promise<T> {
  const result = (inProcessReceivers.get(scope) ?? Promise.resolve()).then(action);
  const tail = result.then(() => undefined, () => undefined);
  inProcessReceivers.set(scope, tail);
  try { return await result; }
  finally {
    if (inProcessReceivers.get(scope) === tail) inProcessReceivers.delete(scope);
  }
}

/** No I/O, receipt disclosure, or creation until the local authority and scope
 * pass; the same gate is read again inside the transaction. Unknown outcomes
 * may only be resolved by reopening this exact operation. */
export async function acceptLocalCliPain(input: {
  readonly workspaceDir: string;
  readonly operation: unknown;
  readonly isAuthorized: () => boolean;
  readonly acquireCommitFence: LocalCliPainCommitFence;
}): Promise<LocalCliPainAcceptance> {
  if (!currentAuthority(input.isAuthorized)) return { status: 'refused', reason: 'not_authorized' };
  const op = parseOperation(input.operation);
  if (op === null) return { status: 'refused', reason: 'invalid_operation' };
  const workspace = workspaceIdentityForComparison(input.workspaceDir);
  if (op.scope !== scopeDigest(workspace)) return { status: 'refused', reason: 'workspace_mismatch' };
  if (isExpiredLocalCliPainKey(op.operationKey)) return { status: 'refused', reason: 'operation_expired' };

  const marker: LocalCliPainReceiptMarker = {
    version: CONTRACT, scope: op.scope, keyDigest: digest('operation', op.operationKey),
    // Canonical ordered business fields, not argv, clocks, host metadata,
    // presentation state, later target evidence or physical transport IDs.
    payloadDigest: digest('payload', JSON.stringify(['manual', 'user_frustration', op.reason, op.score])),
  };
  const painId = 'manual_' + op.operationKey.slice(0, 13) + '_' + marker.keyDigest.slice(0, 32);
  const taskId = createDiagnosticianTaskId(painId);
  const ingress = evaluatePainIngress({
    identity: { kind: 'manual_pain_id', painId },
    painType: 'user_frustration', source: 'manual', reason: op.reason, score: op.score,
    origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
    correlation: { status: 'unbound', reason: 'external_cli' },
    evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
  });
  if (ingress.action !== 'submit') return { status: 'refused', reason: 'invalid_operation' };

  return serializeWorkspace(op.scope, async (): Promise<LocalCliPainAcceptance> => {
    if (!currentAuthority(input.isAuthorized)) return { status: 'refused', reason: 'not_authorized' };
    if (isExpiredLocalCliPainKey(op.operationKey)) return { status: 'refused', reason: 'operation_expired' };
    const manager = new RuntimeStateManager({ workspaceDir: workspace, bootstrapIfMissing: false });
    const held: { release: (() => void) | null } = { release: null };
    try {
      await manager.initialize();
      // This receiver owns a fresh manager; it can never ACK an inner unit
      // of a transaction that somebody else might still roll back.
      return await manager.withWriteTransaction(async (): Promise<LocalCliPainAcceptance> => {
        held.release = input.acquireCommitFence();
        if (held.release === null || !currentAuthority(input.isAuthorized)) throw new AuthorityChanged();
        if (isExpiredLocalCliPainKey(op.operationKey)) return { status: 'refused', reason: 'operation_expired' };
        const prior = await manager.getTask(taskId);
        if (prior !== null) {
          if (!currentAuthority(input.isAuthorized)) throw new AuthorityChanged();
          let record: Record<string, unknown> | null = null;
          try { record = object(JSON.parse(prior.diagnosticJson ?? 'null')); } catch { /* Not an exact receipt. */ }
          if (record?.sourceRevocation !== undefined) throw new AuthorityChanged();
          if (prior.taskKind !== 'diagnostician' || prior.inputRef !== painId || record?.sourcePainId !== painId
            || record?.source !== 'manual' || record.workspaceDir !== workspace || !exactMarker(record.localCliReceipt, marker)) {
            return { status: 'refused', reason: 'operation_conflict' };
          }
          return { status: 'already_accepted', painId, taskId, taskStatus: prior.status };
        }

        if (!currentAuthority(input.isAuthorized)) throw new AuthorityChanged();
        await persistPendingPainSignal(manager, {
          painId, taskId, painType: 'user_frustration', source: 'manual', reason: op.reason, score: op.score,
          agentId: 'pd-cli', provenance: ingress.legacy.provenance, painIngress: ingress.painIngress,
        }, { workspaceDir: workspace, localCliReceipt: marker });
        // Refusal here rolls back the root and its receipt together. No host
        // source is claimed or projected by an unbound controlled report.
        if (!currentAuthority(input.isAuthorized)) throw new AuthorityChanged();
        return { status: 'accepted', painId, taskId, taskStatus: 'pending' };
      });
    } catch (e) {
      return e instanceof AuthorityChanged
        ? { status: 'refused', reason: 'not_authorized' }
        : { status: 'submit_unconfirmed' };
    } finally {
      // After COMMIT/ROLLBACK, never while the task write is still in flight.
      try { held.release?.(); }
      finally { await manager.close().catch(() => undefined); }
    }
  });
}
