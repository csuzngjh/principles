/**
 * Decision-only PreToolUse attestation primitive (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.7 §2.3).
 *
 * Strictly separate from Pain delivery attempts: stored under
 * `<governanceWorkspace>/.pd/decision-attestations/<host>/<key>.json`.
 * Never accepts model-supplied identity; callers must supply verified host
 * hook metadata and canonical workspace/project paths.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';

export const DECISION_ATTESTATION_VERSION = 'pd.decision-attestation.v1' as const;
export const DEFAULT_DECISION_ATTESTATION_TTL_MS = 60_000;
const ATTESTATION_MAX_BYTES = 4096;
const DIGEST_RE = /^[a-f0-9]{64}$/u;

export type DecisionAttestationHost = 'codex' | 'workbuddy' | 'openclaw';

export interface HostDecisionAttestation {
  readonly version: typeof DECISION_ATTESTATION_VERSION;
  readonly host: DecisionAttestationHost;
  readonly key: string;
  readonly projectRoot: string;
  readonly requestDigest: string;
  readonly preparedAt: number;
}

export type HostDecisionAttestationResult =
  | { readonly status: 'attested'; readonly attestation: HostDecisionAttestation }
  | { readonly status: 'absent' | 'expired' | 'conflict' | 'inconclusive' | 'unavailable' };

export interface AttestHostDecisionInvocationInput {
  readonly governanceWorkspace: string;
  readonly host: DecisionAttestationHost;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly callId: string;
  readonly projectRoot: string;
  readonly request: unknown;
  readonly nowMs?: number;
}

export interface ReadHostDecisionAttestationInput {
  readonly governanceWorkspace: string;
  readonly host: DecisionAttestationHost;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly callId: string;
  readonly request: unknown;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return isPlainRecord(error) && error.code === code;
}

function containsAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function boundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
    && value === value.trim() && !containsAsciiControl(value);
}

function isValidHost(value: unknown): value is DecisionAttestationHost {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

function canonicalizeForDigest(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return { __bigint: value.toString() };
  if (typeof value === 'undefined') return { __undefined: true };
  if (typeof value === 'symbol') return { __symbol: String(value) };
  if (typeof value === 'function') return { __function: value.name || 'anonymous' };
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return { __circular: true };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForDigest(item, seen));
    }
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a === b ? 0 : 1));
    const sorted: Record<string, unknown> = {};
    for (const key of keys) {
      let item: unknown;
      try {
        item = Reflect.get(value, key);
      } catch {
        item = { __getter_error: true };
      }
      if (item === undefined) continue;
      sorted[key] = canonicalizeForDigest(item, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

/**
 * Canonical sorted-key JSON SHA-256 hex digest for decision registration inputs.
 * Deterministic across object key orderings and safe on non-serializable values.
 */
export function digestDecisionRegistrationInput(input: unknown): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(canonicalizeForDigest(input, new WeakSet<object>()));
  } catch {
    encoded = JSON.stringify({ __unserializable: true, type: typeof input });
  }
  return createHash('sha256').update(encoded ?? 'null').digest('hex');
}

function privateEntry(stat: fs.BigIntStats, kind: 'directory' | 'file'): boolean {
  if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile()) || stat.isSymbolicLink() || stat.ino === 0n) {
    return false;
  }
  if (process.platform === 'win32') return true;
  const uid = process.getuid?.();
  return uid !== undefined && (stat.mode & 0o077n) === 0n && stat.uid === BigInt(uid);
}

function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function publishImmutable(directory: string, target: string, body: string): void {
  const temporary = path.join(directory, `.prepare-${randomUUID()}`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw error;
    }
    syncDirectory(directory);
    syncDirectory(path.dirname(directory));
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Ignore unlink failure on temp cleanup after publish.
    }
  }
}

interface AttestationLocation {
  readonly key: string;
  readonly directory: string;
  readonly file: string;
  readonly requestDigest: string;
  readonly host: DecisionAttestationHost;
}

function resolveLocation(input: {
  governanceWorkspace: string;
  host: DecisionAttestationHost;
  sessionId: string;
  turnId?: string;
  callId: string;
  request: unknown;
}): { ok: true; location: AttestationLocation } | { ok: false; status: 'unavailable' | 'inconclusive' } {
  if (!isValidHost(input.host) || !boundedId(input.sessionId) || !boundedId(input.callId)) {
    return { ok: false, status: 'inconclusive' };
  }
  if (input.turnId !== undefined && input.turnId !== '' && !boundedId(input.turnId)) {
    return { ok: false, status: 'inconclusive' };
  }
  if (typeof input.governanceWorkspace !== 'string' || !path.isAbsolute(input.governanceWorkspace)) {
    return { ok: false, status: 'unavailable' };
  }
  let governanceRoot: string;
  let dbPath: string;
  let identity: fs.BigIntStats;
  try {
    governanceRoot = fs.realpathSync.native(input.governanceWorkspace);
    const candidateDbPath = resolveStateDbPath(governanceRoot);
    if (!fs.existsSync(candidateDbPath)) {
      return { ok: false, status: 'unavailable' };
    }
    dbPath = fs.realpathSync.native(candidateDbPath);
    const relative = path.relative(governanceRoot, dbPath);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return { ok: false, status: 'inconclusive' };
    }
    identity = fs.statSync(dbPath, { bigint: true });
    if (!identity.isFile() || identity.ino === 0n) {
      return { ok: false, status: 'unavailable' };
    }
  } catch (error) {
    return { ok: false, status: isErrnoCode(error, 'ENOENT') ? 'unavailable' : 'inconclusive' };
  }
  const key = createHash('sha256')
    .update(JSON.stringify([
      DECISION_ATTESTATION_VERSION,
      input.host,
      governanceRoot,
      identity.dev.toString(),
      identity.ino.toString(),
      input.sessionId,
      input.turnId ?? '',
      input.callId,
    ]))
    .digest('hex');
  const directory = path.join(path.dirname(dbPath), 'decision-attestations', input.host);
  return {
    ok: true,
    location: {
      key,
      directory,
      file: path.join(directory, `${key}.json`),
      requestDigest: digestDecisionRegistrationInput(input.request),
      host: input.host,
    },
  };
}

function readAttestationFile(
  location: AttestationLocation,
  options: { readonly expectedProjectRoot?: string; readonly ttlMs?: number; readonly nowMs: number },
): HostDecisionAttestationResult {
  try {
    const parentDir = path.dirname(location.directory);
    const parentStat = fs.lstatSync(parentDir, { bigint: true });
    if (!privateEntry(parentStat, 'directory')) return { status: 'inconclusive' };
    const dirStat = fs.lstatSync(location.directory, { bigint: true });
    if (!privateEntry(dirStat, 'directory')) return { status: 'inconclusive' };
    const named = fs.lstatSync(location.file, { bigint: true });
    if (!privateEntry(named, 'file')) return { status: 'inconclusive' };
    const fd = fs.openSync(location.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (
        !privateEntry(info, 'file')
        || info.dev !== named.dev
        || info.ino !== named.ino
        || info.size <= 0n
        || info.size > BigInt(ATTESTATION_MAX_BYTES)
      ) {
        return { status: 'inconclusive' };
      }
      const buffer = Buffer.alloc(ATTESTATION_MAX_BYTES + 1);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (bytesRead !== Number(info.size)) return { status: 'inconclusive' };
      const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      if (
        !isPlainRecord(parsed)
        || Object.keys(parsed).length !== 6
        || parsed.version !== DECISION_ATTESTATION_VERSION
        || parsed.host !== location.host
        || parsed.key !== location.key
        || typeof parsed.projectRoot !== 'string'
        || !path.isAbsolute(parsed.projectRoot)
        || typeof parsed.requestDigest !== 'string'
        || !DIGEST_RE.test(parsed.requestDigest)
        || typeof parsed.preparedAt !== 'number'
        || !Number.isSafeInteger(parsed.preparedAt)
      ) {
        return { status: 'inconclusive' };
      }
      if (options.expectedProjectRoot !== undefined && parsed.projectRoot !== options.expectedProjectRoot) {
        return { status: 'conflict' };
      }
      if (parsed.requestDigest !== location.requestDigest) {
        return { status: 'conflict' };
      }
      const age = options.nowMs - parsed.preparedAt;
      if (age < 0) return { status: 'inconclusive' };
      if (options.ttlMs !== undefined && age > options.ttlMs) {
        return { status: 'expired' };
      }
      const attestation: HostDecisionAttestation = {
        version: DECISION_ATTESTATION_VERSION,
        host: location.host,
        key: location.key,
        projectRoot: parsed.projectRoot,
        requestDigest: parsed.requestDigest,
        preparedAt: parsed.preparedAt,
      };
      return { status: 'attested', attestation };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return { status: isErrnoCode(error, 'ENOENT') ? 'absent' : 'inconclusive' };
  }
}

/**
 * Atomically publish a PreToolUse attestation for a single physical decision tool call.
 * Idempotent for identical `(projectRoot, requestDigest)`; returns `conflict` on mismatch.
 */
export function attestHostDecisionInvocation(
  input: AttestHostDecisionInvocationInput,
): HostDecisionAttestationResult {
  const resolved = resolveLocation(input);
  if (!resolved.ok) return { status: resolved.status };
  const { location } = resolved;

  let projectRoot: string;
  try {
    if (typeof input.projectRoot !== 'string' || !path.isAbsolute(input.projectRoot)) {
      return { status: 'inconclusive' };
    }
    projectRoot = fs.realpathSync.native(input.projectRoot);
  } catch {
    return { status: 'inconclusive' };
  }

  const nowMs = input.nowMs ?? Date.now();
  const existing = readAttestationFile(location, { expectedProjectRoot: projectRoot, nowMs });
  if (existing.status !== 'absent') return existing;

  try {
    const parentDir = path.dirname(location.directory);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(location.directory, { recursive: true, mode: 0o700 });
    if (!privateEntry(fs.lstatSync(parentDir, { bigint: true }), 'directory')) {
      return { status: 'inconclusive' };
    }
    if (!privateEntry(fs.lstatSync(location.directory, { bigint: true }), 'directory')) {
      return { status: 'inconclusive' };
    }
    const payload: HostDecisionAttestation = {
      version: DECISION_ATTESTATION_VERSION,
      host: location.host,
      key: location.key,
      projectRoot,
      requestDigest: location.requestDigest,
      preparedAt: nowMs,
    };
    publishImmutable(location.directory, location.file, JSON.stringify(payload));
    return readAttestationFile(location, { expectedProjectRoot: projectRoot, nowMs });
  } catch {
    return { status: 'inconclusive' };
  }
}

/**
 * Read and strictly validate an attestation file for a single physical decision tool call.
 */
export function readHostDecisionAttestation(
  input: ReadHostDecisionAttestationInput,
): HostDecisionAttestationResult {
  const resolved = resolveLocation(input);
  if (!resolved.ok) return { status: resolved.status };
  const ttlMs = input.ttlMs ?? DEFAULT_DECISION_ATTESTATION_TTL_MS;
  const nowMs = input.nowMs ?? Date.now();
  return readAttestationFile(resolved.location, { ttlMs, nowMs });
}
