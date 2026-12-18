/**
 * A Codex native tool invocation reservation is NOT a report, approval, or
 * source authorization. It joins the same physical native hook+MCP invocation
 * only. It never sends a call or infers a second invocation from equal text.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { defaultOwnerIdentityHomeDir, resolveOwnerIdentity } from '@principles/core/runtime';

export const CODEX_NATIVE_PAIN_DELIVERY_ABI = 'pd.codex-native-pain-delivery.v1' as const;
export const CODEX_NATIVE_PAIN_DELIVERY_ABI_ENV = 'PD_CODEX_NATIVE_PAIN_DELIVERY_ABI' as const;
export const CODEX_NATIVE_PAIN_DELIVERY_WORKSPACE_ENV = 'PD_CODEX_NATIVE_PAIN_DELIVERY_WORKSPACE' as const;
const VERSION = 'pd.codex.native-pain-attempt.v2';
const HOLD_MS = 24 * 60 * 60 * 1000;
const PROOF_MAX = 512;
const DIGEST = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

/**
 * Internal executable handoff from a validated Codex installation. The
 * request and native call id do not choose or register this protocol.
 */
export function matchesRegisteredCodexPainDelivery(workspaceDir: string, env: Record<string, unknown>): boolean {
  const registered = env[CODEX_NATIVE_PAIN_DELIVERY_WORKSPACE_ENV];
  if (env[CODEX_NATIVE_PAIN_DELIVERY_ABI_ENV] !== CODEX_NATIVE_PAIN_DELIVERY_ABI
    || typeof registered !== 'string' || !path.isAbsolute(registered)) return false;
  try {
    return fs.realpathSync.native(registered) === fs.realpathSync.native(workspaceDir);
  } catch { return false; }
}

export function resolveCodexNativePainOwner(env: Record<string, unknown>): { ownerId: string; credentialId: string } | null {
  try {
    const known: Record<string, string> = {};
    for (const key of ['PD_OWNER_ID', 'PD_OWNER_CREDENTIAL_ID', 'PD_EXPERIMENT_ROOT']) {
      if (!Object.hasOwn(env, key)) continue;
      const value = env[key];
      if (typeof value !== 'string') return null;
      known[key] = value;
    }
    const owner = resolveOwnerIdentity(known, defaultOwnerIdentityHomeDir(known));
    return owner.ownerId && owner.credentialId ? { ownerId: owner.ownerId, credentialId: owner.credentialId } : null;
  } catch { return null; }
}

export interface CodexPainInvocation {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
}

export interface CodexPainReservation {
  readonly version: typeof VERSION;
  readonly key: string;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly grantEpoch: string;
  readonly preparedAt: number;
}

type ReadResult = { status: 'reserved'; reservation: CodexPainReservation }
  | { status: 'expired'; observation?: CodexPainReservation }
  | { status: 'absent' | 'inconclusive' | 'conflict' | 'not_authorized' };
type AttemptInput = {
  readonly workspaceDir: string;
  readonly invocation: CodexPainInvocation;
  readonly request: unknown;
  readonly grantEpoch: string;
  readonly metadataGranted: () => boolean;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function containsAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function boundedId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
    && value === value.trim() && !containsAsciiControl(value) ? value : undefined;
}

/** This is just the claim on the native wire; a caller must still match the
 * locally stored, currently authorized reservation. No SDK-request ID. */
export function readCodexPainInvocation(meta: unknown): CodexPainInvocation | null {
  if (!record(meta) || !record(meta['x-codex-turn-metadata'])) return null;
  const threadId = boundedId(meta.threadId);
  const turnId = boundedId(meta['x-codex-turn-metadata'].turn_id);
  const callId = boundedId(meta.callId);
  return threadId && turnId && callId ? { threadId, turnId, callId } : null;
}

function hash(domain: string, value: string): string {
  return createHash('sha256').update(VERSION).update('\0').update(domain).update('\0').update(value).digest('hex');
}

type RequestField = readonly [string, string];

/** Canonicalizes a bounded MCP argument object independently of property
 * ordering. The tool's existing strict argument validation still owns
 * admission. The only nested field in the ordinary contract is hostSession. */
function digestRequest(request: unknown): string | null {
  if (!record(request) || Object.keys(request).length > 6) return null;
  const entries: (readonly [string, string | RequestField[]])[] = [];
  for (const key of Object.keys(request).sort()) {
    const val = request[key];
    if (typeof val === 'string' && val.length <= 2000) entries.push([key, val]);
    else if (key === 'hostSession' && record(val) && Object.keys(val).length <= 4) {
      const ids: RequestField[] = [];
      for (const name of Object.keys(val).sort()) {
        const id: unknown = val[name];
        if (!['threadId', 'sessionId', 'windowId', 'itemId'].includes(name) || typeof id !== 'string'
          || id.length === 0 || id.length > 200) return null;
        // The public optional legacy field does not trim these strings.
        ids.push([name, id]);
      }
      entries.push([key, ids]);
    } else return null;
  }
  const encoded = JSON.stringify(entries);
  return Buffer.byteLength(encoded) <= 12_288 ? hash('arguments', encoded) : null;
}

function missing(error: unknown): boolean {
  return record(error) && error.code === 'ENOENT';
}

function privateEntry(stat: fs.BigIntStats, kind: 'directory' | 'file'): boolean {
  if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink() || stat.ino === 0n) return false;
  if (process.platform === 'win32') return true;
  const uid = process.getuid?.();
  return uid !== undefined && (stat.mode & 0o077n) === 0n && stat.uid === BigInt(uid);
}

function attemptLocation(input: AttemptInput) {
  const { threadId, turnId, callId } = input.invocation;
  if (!(boundedId(threadId) && boundedId(turnId) && boundedId(callId) && UUID.test(input.grantEpoch))) return null;
  const requestDigest = digestRequest(input.request);
  if (requestDigest === null) return null;
  const root = fs.realpathSync.native(input.workspaceDir);
  const db = fs.realpathSync.native(resolveStateDbPath(root));
  const relative = path.relative(root, db);
  if (relative === '' || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  const identity = fs.statSync(db, { bigint: true });
  if (!identity.isFile() || identity.ino === 0n) return null;
  const key = hash('native-identity', JSON.stringify([
    root, identity.dev.toString(), identity.ino.toString(), threadId, turnId, callId,
  ]));
  const directory = path.join(path.dirname(db), 'codex-pain-attempts-v2');
  return {
    key, requestDigest, grantEpoch: input.grantEpoch, directory,
    file: path.join(directory, key + '.json'), terminal: path.join(directory, key + '.expired'),
  };
}

function readAttempt(location: NonNullable<ReturnType<typeof attemptLocation>>, now = Date.now()): ReadResult {
  try {
    if (!privateEntry(fs.lstatSync(location.directory, { bigint: true }), 'directory')) return { status: 'inconclusive' };
    try {
      const retired = fs.lstatSync(location.terminal, { bigint: true });
      return privateEntry(retired, 'file') && retired.size === 0n ? { status: 'expired' } : { status: 'inconclusive' };
    } catch (error) { if (!missing(error)) return { status: 'inconclusive' }; }
    const named = fs.lstatSync(location.file, { bigint: true });
    if (!privateEntry(named, 'file')) return { status: 'inconclusive' };
    const fd = fs.openSync(location.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (!privateEntry(info, 'file') || info.dev !== named.dev || info.ino !== named.ino
        || info.size <= 0n || info.size > BigInt(PROOF_MAX)) return { status: 'inconclusive' };
      const data = Buffer.alloc(PROOF_MAX + 1);
      const length = fs.readSync(fd, data, 0, data.length, 0);
      if (length !== Number(info.size)) return { status: 'inconclusive' };
      const stored: unknown = JSON.parse(data.subarray(0, length).toString('utf8'));
      if (!record(stored) || Object.keys(stored).length !== 6 || stored.version !== VERSION || stored.key !== location.key
        || typeof stored.operationId !== 'string' || !UUID.test(stored.operationId)
        || typeof stored.requestDigest !== 'string' || !DIGEST.test(stored.requestDigest)
        || typeof stored.grantEpoch !== 'string' || !UUID.test(stored.grantEpoch)
        || typeof stored.preparedAt !== 'number' || !Number.isSafeInteger(stored.preparedAt)) return { status: 'inconclusive' };
      if (stored.grantEpoch !== location.grantEpoch) return { status: 'not_authorized' };
      if (stored.requestDigest !== location.requestDigest) return { status: 'conflict' };
      const age = now - stored.preparedAt;
      if (age < 0) return { status: 'inconclusive' };
      const reservation: CodexPainReservation = {
        version: VERSION, key: location.key, operationId: stored.operationId,
        requestDigest: stored.requestDigest, grantEpoch: stored.grantEpoch, preparedAt: stored.preparedAt,
      };
      return age >= HOLD_MS ? { status: 'expired', observation: reservation } : { status: 'reserved', reservation };
    } finally { fs.closeSync(fd); }
  } catch (error) { return { status: missing(error) ? 'absent' : 'inconclusive' }; }
}

export function readCodexPainReservation(input: AttemptInput): ReadResult {
  try {
    const location = attemptLocation(input);
    if (location === null) return { status: 'inconclusive' };
    if (!input.metadataGranted()) return { status: 'not_authorized' };
    return readAttempt(location);
  } catch { return { status: 'inconclusive' }; }
}

function sameReservation(a: CodexPainReservation, b: CodexPainReservation): boolean {
  return a.version === b.version && a.key === b.key && a.operationId === b.operationId
    && a.requestDigest === b.requestDigest && a.grantEpoch === b.grantEpoch && a.preparedAt === b.preparedAt;
}

/** Revalidate an already-admitted request, without extending its admission
 * window. The persisted retirement and live Owner epoch can still veto it. */
export function isAdmittedCodexPainReservationCurrent(
  input: AttemptInput,
  admission: CodexPainReservation,
): boolean {
  try {
    const location = attemptLocation(input);
    if (location === null || !input.metadataGranted()) return false;
    // The expiry cutoff was checked at admission. Re-read immutable identity
    // and any retirement only, not a new elapsed-time admission decision.
    const current = readAttempt(location, admission.preparedAt);
    return current.status === 'reserved' && sameReservation(current.reservation, admission);
  } catch { return false; }
}

function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publishImmutable(directory: string, target: string, body: string): void {
  const temporary = path.join(directory, '.prepare-' + randomUUID());
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
    try { fs.linkSync(temporary, target); }
    catch (error) { if (!record(error) || error.code !== 'EEXIST') throw error; }
    syncDirectory(directory);
    syncDirectory(path.dirname(directory));
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(temporary);
  }
}

/** Call only under the same SQLite authority fence used by Task commit.
 * Preserve an actual observed expiry; no future time recheck may undo it. */
export function retireObservedCodexPainReservation(input: AttemptInput, observation: CodexPainReservation): ReadResult {
  try {
    if (!input.metadataGranted()) return { status: 'not_authorized' };
    const location = attemptLocation(input);
    if (location === null) return { status: 'inconclusive' };
    const exact = readAttempt(location, observation.preparedAt);
    if (exact.status === 'expired' && exact.observation === undefined) return exact;
    if (exact.status !== 'reserved' || !sameReservation(exact.reservation, observation)) return { status: 'inconclusive' };
    if (!input.metadataGranted()) return { status: 'not_authorized' };
    publishImmutable(location.directory, location.terminal, '');
    const retired = readAttempt(location, observation.preparedAt);
    return retired.status === 'expired' && retired.observation === undefined ? retired : { status: 'inconclusive' };
  } catch { return { status: 'inconclusive' }; }
}

/** Reserve before transport, without recording a body, granting anything,
 * or marking an operation for unattended submission. */
export function reserveCodexPainInvocation(input: AttemptInput): ReadResult {
  try {
    if (!input.metadataGranted()) return { status: 'not_authorized' };
    const location = attemptLocation(input);
    if (location === null) return { status: 'inconclusive' };
    const prior = readAttempt(location);
    if (prior.status === 'expired' && prior.observation !== undefined) {
      return retireObservedCodexPainReservation(input, prior.observation);
    }
    if (prior.status !== 'absent') return prior;
    try { fs.mkdirSync(location.directory, { mode: 0o700 }); }
    catch (error) { if (!record(error) || error.code !== 'EEXIST') throw error; }
    if (!privateEntry(fs.lstatSync(location.directory, { bigint: true }), 'directory')) return { status: 'inconclusive' };
    if (!input.metadataGranted()) return { status: 'not_authorized' };
    const reservation: CodexPainReservation = {
      version: VERSION, key: location.key, operationId: randomUUID(), requestDigest: location.requestDigest,
      grantEpoch: input.grantEpoch, preparedAt: Date.now(),
    };
    publishImmutable(location.directory, location.file, JSON.stringify(reservation));
    return input.metadataGranted() ? readAttempt(location) : { status: 'not_authorized' };
  } catch { return { status: 'inconclusive' }; }
}
