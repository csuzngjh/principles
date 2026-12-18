// The local CLI is the sender. A durable, bounded-lived private PREPARED
// file exists before calling Core; the existing managed scheduler can retry
// exactly this file, never regenerate a key from argv, text or host metadata.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isFeatureEnabled, PainToPrincipleService } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { acquireBackgroundExecutionCasLock, getInstallLayoutPaths, isPathWithinRoot } from '@principles/install-layout';
import { readManifest } from './service-host/coordinator-common.js';
import { resolveCoordinatorInstallIdentity, type InstallIdentity } from './service-host/install-identity.js';
import { projectWorkspaceOwnerAliases } from './service-host/owner-projection.js';
import { computeFlagsFromLoadResult, loadPdConfig } from './pd-config-loader.js';

type Prepared = NonNullable<ReturnType<typeof PainToPrincipleService.prepareLocalCliPain>>;
type Acceptance = Awaited<ReturnType<typeof PainToPrincipleService.acceptLocalCliPain>>;
type Refused = Extract<Acceptance, {status:'refused'}>;
const FILE = /^([1-9][0-9]{12}\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.json$/u;
const TEMP = /^\.tmp-([1-9][0-9]{12}\.[a-f0-9-]{36})-[a-f0-9-]{36}$/u;
// v1 has no proof of the original managed authority. Leave it wholly
// untouched; never migrate, infer, replay, or delete those old intents.
const JOURNAL = 'local-pain-journal-v2';
const MAX_BYTES = 4096;
const SCAN_LIMIT = 32;
const SELECTION = '.selection-v1';
const MAX_RECEIVE_ATTEMPTS = 2;

class PublishUnconfirmed extends Error {}

type DbScope = { workspaceDir: string; identity: string; journalDir: string; install: InstallIdentity };
type JobFile = { file: string; key: string; stat: fs.BigIntStats; operation: unknown; grant: string };
export type CliPainSendResult =
  | { readonly state: 'submitted'; readonly acceptance: Extract<Acceptance, {status:'accepted'|'already_accepted'}>; acknowledge(): void }
  | { readonly state: 'not_prepared' }
  | { readonly state: 'refused'; readonly reason: Refused['reason'] }
  | { readonly state: 'submit_unconfirmed' };

type ReplayState = 'idle' | 'settled' | 'awaiting_authority' | 'retry_later' | 'invalid_journal';
export type LocalPainReplay = { readonly state: ReplayState; readonly agedReportNeedsReview: boolean };

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT';
}

function isWithin(parent: string, file: string): boolean {
  const relative = path.relative(parent, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function dbScope(inputWorkspace: string, install: InstallIdentity): DbScope {
  const workspaceDir = fs.realpathSync(inputWorkspace);
  const db = fs.realpathSync(resolveStateDbPath(workspaceDir));
  if (!isWithin(workspaceDir, db)) throw new Error('workspace_database_outside_scope');
  // A configured workspace still cannot give this journal deployment authority.
  const { runtimeDir } = getInstallLayoutPaths(install.homeDir, {});
  let physicalRuntime: string;
  try { physicalRuntime = fs.realpathSync.native(runtimeDir); }
  catch (error) {
    if (!isMissing(error)) throw error;
    physicalRuntime = path.join(fs.realpathSync.native(install.pdHome), path.basename(runtimeDir));
  }
  if (isPathWithinRoot(physicalRuntime, db)) throw new Error('workspace_database_in_install_runtime');
  const stat = fs.statSync(db, {bigint:true});
  if (!stat.isFile() || stat.ino === 0n) throw new Error('workspace_database_unidentifiable');
  // Refuse replay into a rebuilt/replaced database even at the same path.
  // Do not store a path or treat a database identity as Owner authorization.
  const identity = createHash('sha256').update('pd.local-pain-db.v1\0' + stat.dev + ':' + stat.ino).digest('hex');
  return { workspaceDir, identity, journalDir: path.join(path.dirname(db), JOURNAL), install };
}

function dirAccess(scope: DbScope, create: boolean): boolean {
  if (create) {
    try { fs.mkdirSync(scope.journalDir,{ mode:0o700 }); }
    catch (error) {
      if (typeof error !== 'object' || error === null || Reflect.get(error,'code') !== 'EEXIST') throw error;
    }
  }
  try {
    const stat = fs.lstatSync(scope.journalDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()
      || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error('private_workspace_journal_unavailable');
    }
    return true;
  } catch (error) {
    if (isMissing(error) && !create) return false;
    throw error;
  }
}

/** Recheck the same existing capability, never grant it by discovering a
 * file. A broken config, a missing grant, and a revoked grant all deny. */
function currentLocalCliAuthority(workspace: string): boolean {
  const config = loadPdConfig(workspace);
  return config.ok && isFeatureEnabled(computeFlagsFromLoadResult(config), 'diagnostician_async_cli');
}

function isCurrentJournal(scope: DbScope): boolean {
  try {
    const current = dbScope(scope.workspaceDir, scope.install);
    return current.identity === scope.identity && current.journalDir === scope.journalDir
      && dirAccess(scope,false) && fs.realpathSync(scope.journalDir) === scope.journalDir;
  } catch { return false; }
}

function recheck(scope: DbScope, externalAuthority: () => boolean): boolean {
  try {
    return externalAuthority() && currentLocalCliAuthority(scope.workspaceDir) && isCurrentJournal(scope);
  } catch { return false; }
}

function canonicalIdentity(dir: string): string {
  const real = fs.realpathSync.native(dir);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** Existing managed ownership is the only restart authority. Its generation
 * is not a new permission to send host evidence or consume a legacy intent. */
function readManagedGrant(install: InstallIdentity, workspaceDir: string): string | null {
  try {
    const home = fs.realpathSync.native(install.pdHome);
    const manifestPath = path.join(home, 'install.json');
    if (!fs.lstatSync(manifestPath).isFile()) return null;
    const homeStat = fs.statSync(home, { bigint: true });
    if (homeStat.ino === 0n || !homeStat.isDirectory()) return null;
    const { manifest } = readManifest({ ...install, manifestPath });
    if (manifest === undefined) return null;
    const workspace = canonicalIdentity(workspaceDir);
    const aliases = (manifest.workspaces ?? []).filter((dir) => {
      try { return canonicalIdentity(dir) === workspace; } catch { return false; }
    });
    const owner = projectWorkspaceOwnerAliases(manifest, aliases);
    if (owner.state !== 'service_host_owned' || owner.effectiveOwner !== 'service_host'
      || !Number.isSafeInteger(owner.generation) || owner.generation < 1 || owner.updatedAt === null) {
      return null;
    }
    return createHash('sha256').update(JSON.stringify([
      'pd.managed-local-pain.v2', canonicalIdentity(home), homeStat.dev.toString(), homeStat.ino.toString(),
      workspace, owner.generation, owner.updatedAt,
    ])).digest('hex');
  } catch { return null; }
}

/** Unmanaged/manual installs keep the current one-shot CLI path. HOME,
 * experiment paths, command/model arguments never select an install grant. */
export function findManagedPainInstall(workspaceDir: string): InstallIdentity | null {
  const identity = resolveCoordinatorInstallIdentity(process.env, { canonicalHostRootsOnly: true });
  return identity.ok && readManagedGrant(identity.identity, workspaceDir) !== null ? identity.identity : null;
}

function acquireOriginalGrant(
  scope: DbScope, operation: string, current: () => boolean,
): (() => void) | null {
  let manifestPath: string;
  try { manifestPath = path.join(fs.realpathSync.native(scope.install.pdHome), 'install.json'); }
  catch { return null; }
  const lock = acquireBackgroundExecutionCasLock({
    manifestPath, operation, workspaceDir: scope.workspaceDir,
  });
  if (!lock.ok) return null;
  if (!current()) {
    lock.handle.release();
    return null;
  }
  return () => lock.handle.release();
}

function privateFile(stat: fs.BigIntStats): boolean {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.ino === 0n) return false;
  if (process.platform === 'win32') return true;
  const uid = process.getuid?.();
  return uid !== undefined && (stat.mode & 0o077n) === 0n && stat.uid === BigInt(uid);
}

// The hold name carries only existing digests and the bounded op key. A
// later status scan never needs to reopen a held report's body.
const agedPrefix = (scope: DbScope, grant: string): string => '.aged-' + scope.identity + '.' + grant + '.';
function agedFile(scope: DbScope, grant: string, key: string): string {
  return path.join(scope.journalDir, agedPrefix(scope, grant) + key + '.json');
}

function hasAgeHold(pathToHold: string): boolean {
  try {
    const stat = fs.lstatSync(pathToHold, { bigint: true });
    if (!privateFile(stat) || stat.size <= 0n || stat.size > BigInt(MAX_BYTES)) {
      throw new Error('invalid_age_hold');
    }
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    // An unreadable/colliding hold must not enable a fresh submission.
    throw error;
  }
}

function acceptUnderOriginalGrant(
  scope: DbScope, job: JobFile, outerAuthority: () => boolean,
): ReturnType<typeof PainToPrincipleService.acceptLocalCliPain> {
  const current = () => recheck(scope, () =>
    outerAuthority() && readManagedGrant(scope.install, scope.workspaceDir) === job.grant
      && !hasAgeHold(agedFile(scope, job.grant, job.key)));
  return PainToPrincipleService.acceptLocalCliPain({
    workspaceDir: scope.workspaceDir, operation: job.operation, isAuthorized: current,
    // Both the terminal hold and admission use this same manifest lock.
    // Recheck the hold while locked: an original paused sender may still
    // have the operation in memory after the service parks it.
    acquireCommitFence: () => acquireOriginalGrant(scope, 'managed-local-pain-receive', current),
  });
}

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function syncDirectory(directory: string): void {
  // Node on Windows cannot fsync a directory handle. File data is synced
  // and publication is still atomic across process crashes. This does not
  // promise Windows storage power-loss durability.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory,fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function removeExact(file: string, stat: fs.BigIntStats): void {
  try {
    const current = fs.lstatSync(file,{bigint:true});
    if (privateFile(current) && sameFile(current,stat)) fs.unlinkSync(file);
  } catch { /* No trust/state change: continue to use the original scoped key on replay. */ }
}

function publish(scope: DbScope, operation: Prepared, grant: string): JobFile {
  const file = path.join(scope.journalDir, operation.operationKey + '.json');
  const temporary = path.join(scope.journalDir, '.tmp-' + operation.operationKey + '-' + randomUUID());
  const content = JSON.stringify({ database:scope.identity, operation, grant });
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('journal_record_too_large');
  let written: fs.BigIntStats | undefined;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    written = fs.fstatSync(fd,{bigint:true});
    fs.writeFileSync(fd,content,'utf8');
    fs.fsyncSync(fd);
    // Publish without replacing an existing key. The file bytes and
    // directory entry are complete before Core can see the first request.
    fs.linkSync(temporary,file);
    try {
      syncDirectory(scope.journalDir);
      syncDirectory(path.dirname(scope.journalDir));
    } catch {
      // The final name might already exist durably. Report uncertainty
      // rather than telling the operator that a new submission is safe.
      throw new PublishUnconfirmed();
    }
    return { file, key: operation.operationKey, stat:written, operation, grant };
  } finally {
    fs.closeSync(fd);
    if (written !== undefined) removeExact(temporary,written);
  }
}

function readJob(scope: DbScope, file: string, expected: fs.BigIntStats): JobFile {
  const key = path.basename(file, '.json');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd,{bigint:true});
    if (!privateFile(stat) || !sameFile(expected,stat) || stat.size <= 0n || stat.size > BigInt(MAX_BYTES)) {
      throw new Error('invalid_private_journal_file');
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const len = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (len !== Number(stat.size)) throw new Error('journal_changed');
    const payload: unknown = JSON.parse(bytes.subarray(0,len).toString('utf8'));
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || Object.keys(payload).length !== 3
      || Reflect.get(payload,'database') !== scope.identity || !Object.hasOwn(payload,'operation') || !Object.hasOwn(payload,'grant')) {
      throw new Error('journal_database_mismatch');
    }
    const operation: unknown = Reflect.get(payload,'operation');
    if (typeof operation !== 'object' || operation === null || Reflect.get(operation,'operationKey') !== key) {
      throw new Error('journal_key_mismatch');
    }
    const grant: unknown = Reflect.get(payload, 'grant');
    if (typeof grant !== 'string' || !/^[a-f0-9]{64}$/u.test(grant)) throw new Error('journal_grant_missing');
    return { file, key, stat, operation, grant };
  } finally { fs.closeSync(fd); }
}

export function preparedLocalPainClock(key: string): 'ahead' | 'expired' | 'current' {
  const now = Date.now();
  if (clockBehindKey(key, now)) return 'ahead';
  return PainToPrincipleService.isExpiredLocalCliPainKey(key, now) ? 'expired' : 'current';
}

/** Internal handoff only. This carries ordinary managed manual authority,
 * not an Owner or UI-origin claim. A future caller must privately persist the
 * returned plan before sending and never create a new one on uncertain retry. */
export interface PreparedManagedLocalPain {
  readonly database: string;
  readonly grant: string;
  readonly operation: Prepared;
}

export function prepareManagedLocalPain(
  workspaceDir: string,
  report: { reason: string; score: number },
  install: InstallIdentity,
): PreparedManagedLocalPain | null {
  try {
    const scope = dbScope(workspaceDir, install);
    const grant = readManagedGrant(install, scope.workspaceDir);
    if (grant === null || !currentLocalCliAuthority(scope.workspaceDir)) return null;
    const operation = PainToPrincipleService.prepareLocalCliPain(scope.workspaceDir, report.reason, report.score);
    return operation === null ? null : { database: scope.identity, grant, operation };
  } catch { return null; }
}

export async function sendPreparedManagedLocalPain(
  workspaceDir: string,
  plan: PreparedManagedLocalPain,
  install: InstallIdentity,
): Promise<CliPainSendResult> {
  let scope: DbScope;
  let job: JobFile;
  try {
    scope = dbScope(workspaceDir, install);
    const grant = readManagedGrant(install, scope.workspaceDir);
    if (grant === null || !currentLocalCliAuthority(scope.workspaceDir)) return { state:'submit_unconfirmed' };
    if (grant !== plan.grant || scope.identity !== plan.database) return { state: 'refused', reason: 'not_authorized' };
    const name = plan.operation.operationKey + '.json';
    if (!FILE.test(name)) return { state: 'refused', reason: 'invalid_operation' };
    const clock = preparedLocalPainClock(plan.operation.operationKey);
    if (clock === 'ahead') return { state: 'submit_unconfirmed' };
    if (clock === 'expired') return { state: 'refused', reason: 'operation_expired' };
    if (!dirAccess(scope, true)) return { state: 'not_prepared' };
    const current = () => recheck(scope, () => readManagedGrant(install, scope.workspaceDir) === grant);
    const release = acquireOriginalGrant(scope, 'managed-local-pain-receive', current);
    if (!release) return { state: 'submit_unconfirmed' };
    try {
      if (hasAgeHold(agedFile(scope, grant, plan.operation.operationKey))) {
        return { state: 'refused', reason: 'operation_expired' };
      }
      try {
        job = publish(scope, plan.operation, grant);
      } catch (error) {
        if (typeof error !== 'object' || error === null || Reflect.get(error, 'code') !== 'EEXIST') throw error;
        const file = path.join(scope.journalDir, name);
        job = readJob(scope, file, fs.lstatSync(file, { bigint: true }));
        if (job.grant !== grant || JSON.stringify(job.operation) !== JSON.stringify(plan.operation)) {
          return { state: 'refused', reason: 'operation_conflict' };
        }
        // A racing writer may not have completed publication's directory sync.
        syncDirectory(scope.journalDir);
        syncDirectory(path.dirname(scope.journalDir));
      }
    } finally {
      release();
    }
  } catch {
    // A previously submitted plan can already be committed; a fresh retry
    // is never implied by an inconclusive private journal read or failure.
    return { state: 'submit_unconfirmed' };
  }
  return settleLocalPain(scope, job);
}

/** Every explicit CLI invocation remains a new report. Resume never calls
 * this function: it opens the previous record and performs the exact lookup. */
export async function sendNewLocalCliPain(
  workspaceDir: string,
  report: { reason: string; score: number },
  install: InstallIdentity,
): Promise<CliPainSendResult> {
  let scope: DbScope;
  let job: JobFile;
  try {
    scope = dbScope(workspaceDir, install);
    const grant = readManagedGrant(install, scope.workspaceDir);
    if (grant === null || !currentLocalCliAuthority(scope.workspaceDir)) return {state:'refused',reason:'not_authorized'};
    const operation = PainToPrincipleService.prepareLocalCliPain(scope.workspaceDir,report.reason,report.score);
    if (operation === null) return {state:'refused',reason:'invalid_operation'};
    if (!dirAccess(scope,true)) return {state:'not_prepared'};
    job = publish(scope,operation,grant);
  } catch (error) { return {state: error instanceof PublishUnconfirmed ? 'submit_unconfirmed' : 'not_prepared'}; }

  return settleLocalPain(scope, job);
}

async function settleLocalPain(scope: DbScope, job: JobFile): Promise<CliPainSendResult> {
  const acceptance = await acceptUnderOriginalGrant(scope, job, () => true);
  if (acceptance.status === 'submit_unconfirmed') return {state:'submit_unconfirmed'};
  if (acceptance.status === 'refused') {
    // Preserve the original private operation if grant or fence changed;
    // a racing/failed authorization check cannot prove safe disposal.
    if (acceptance.reason === 'not_authorized' || acceptance.reason === 'operation_expired') {
      return {state:'submit_unconfirmed'};
    }
    removeExact(job.file,job.stat);
    return {state:'refused',reason:acceptance.reason};
  }
  // The command emits the authoritative receipt first. If it dies before
  // removal, the next managed run will reconcile this exact record; the
  // receipt is not an instruction to resubmit or attach source material.
  return {state:'submitted',acceptance,acknowledge:() => {
    if (isCurrentJournal(scope)) removeExact(job.file,job.stat);
  }};
}

// A clock step back is not evidence that a prepared record has expired.
function clockBehindKey(key: string, now = Date.now()): boolean { return Number(key.slice(0,13)) > now; }

function keyForName(name: string): string | undefined {
  return FILE.exec(name)?.[1] ?? TEMP.exec(name)?.[1];
}

/** One small private selection marker, not a receipt or authorization.
 * A missing or damaged marker safely restarts the deterministic walk. */
function selectionAfter(scope: DbScope): string | undefined {
  const file = path.join(scope.journalDir, SELECTION);
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd, {bigint:true});
      if (!privateFile(stat) || stat.size <= 0n || stat.size > 512n) return undefined;
      const buf = Buffer.alloc(513);
      const count = fs.readSync(fd, buf, 0, buf.length, 0);
      if (count !== Number(stat.size)) return undefined;
      const value: unknown = JSON.parse(buf.subarray(0,count).toString('utf8'));
      if (typeof value !== 'object' || value === null || Array.isArray(value)
        || Object.keys(value).length !== 2 || Reflect.get(value,'database') !== scope.identity) return undefined;
      const after: unknown = Reflect.get(value,'after');
      return typeof after === 'string' && keyForName(after) !== undefined ? after : undefined;
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}

function saveSelection(scope: DbScope, after: string): void {
  const key = keyForName(after);
  if (key === undefined) return;
  const temp = path.join(scope.journalDir, '.tmp-' + key + '-' + randomUUID());
  let written: fs.BigIntStats | undefined;
  try {
    const fd = fs.openSync(temp,'wx',0o600);
    try {
      written = fs.fstatSync(fd,{bigint:true});
      fs.writeFileSync(fd,JSON.stringify({database:scope.identity,after}),'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp,path.join(scope.journalDir,SELECTION));
    syncDirectory(scope.journalDir);
  } catch { /* Inconclusive progress: next run will retry the same scoped walk. */ }
  finally { if (written !== undefined) removeExact(temp,written); }
}

/** Preserve the same inode first, then retire only its live directory entry.
 * A crash between links leaves a terminal hold, not a second submission. */
function parkAgedJob(
  scope: DbScope, job: JobFile, current: () => boolean,
): void {
  const release = acquireOriginalGrant(scope, 'hold-aged-local-pain', current);
  if (release === null) return;
  try {
    if (clockBehindKey(job.key) || !PainToPrincipleService.isExpiredLocalCliPainKey(job.key)) return;
    const source = fs.lstatSync(job.file, { bigint: true });
    if (!privateFile(source) || !sameFile(source,job.stat)) return;
    const target = agedFile(scope, job.grant, job.key);
    try { fs.linkSync(job.file, target); }
    catch (error) {
      if (typeof error !== 'object' || error === null || Reflect.get(error,'code') !== 'EEXIST') throw error;
    }
    const saved = fs.lstatSync(target, { bigint: true });
    if (!privateFile(saved) || !sameFile(saved,job.stat)) return;
    syncDirectory(scope.journalDir);
    removeExact(job.file,job.stat);
  } finally { release(); }
}

function nextNames(scope: DbScope, after: string | undefined, grant: string): {
  names: string[]; heldName?: string;
} {
  // Directory order isn't stable across filesystems, processes or mutation.
  // Walk names only with fixed memory, taking a lexical window after the
  // marker (wrapping once). Unexpired incomplete files occupy no slots.
  // Opening records and touching SQLite stay strictly bounded below.
  const distance = (n: string): number => after === undefined || n > after ? 0 : 1;
  const compare = (a: string,b: string): number => distance(a)-distance(b) || (a < b ? -1 : a > b ? 1 : 0);
  const directory=fs.opendirSync(scope.journalDir);
  const names: string[] = [];
  const prefix = agedPrefix(scope, grant);
  let heldName: string | undefined;
  let firstAgedReady: string | undefined;
  try {
    for (let entry=directory.readSync(); entry!==null; entry=directory.readSync()) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(prefix) && FILE.test(entry.name.slice(prefix.length))) {
        heldName ??= entry.name;
        continue;
      }
      const match = FILE.exec(entry.name);
      if (match?.[1] !== undefined && !clockBehindKey(match[1])
        && PainToPrincipleService.isExpiredLocalCliPainKey(match[1])
        && (firstAgedReady === undefined || compare(entry.name, firstAgedReady) < 0)) {
        firstAgedReady = entry.name;
      }
      const temp = TEMP.exec(entry.name);
      if (!match && !(temp?.[1] && !clockBehindKey(temp[1]) && PainToPrincipleService.isExpiredLocalCliPainKey(temp[1]))) continue;
      const last = names.at(-1);
      if (names.length >= SCAN_LIMIT && last !== undefined && compare(entry.name,last)>=0) continue;
      names.push(entry.name);
      names.sort(compare);
      if (names.length > SCAN_LIMIT) names.pop();
    }
  } finally { directory.closeSync(); }
  // Reserve one bounded inspection so a continuing stream of fresh reports
  // cannot suppress the notice about an earlier report.
  if (firstAgedReady !== undefined) {
    const at = names.indexOf(firstAgedReady);
    if (at >= 0) names.splice(at,1);
    names.unshift(firstAgedReady);
    if (names.length > SCAN_LIMIT) names.pop();
  }
  return { names, ...(heldName === undefined ? {} : { heldName }) };
}

/** Only called by the existing authorized, write-enabled managed Service
 * Host route. Walk a small private window, no new background consumer. */
export async function replayOneLocalCliPain(
  workspaceDir: string,
  install: InstallIdentity,
  { authority, canBeginReceive = () => true }: { authority: () => boolean; canBeginReceive?: () => boolean },
): Promise<LocalPainReplay> {
  const unsurfaced = (state: ReplayState): LocalPainReplay => ({ state, agedReportNeedsReview: false });
  let scope: DbScope;
  let originalGrant: string;
  try {
    // Ordinary managed workspaces without this journal do no extra work.
    try { fs.lstatSync(path.join(path.dirname(resolveStateDbPath(workspaceDir)), JOURNAL)); }
    catch (error) { if (isMissing(error)) return unsurfaced('idle'); throw error; }
    if (!authority() || !currentLocalCliAuthority(workspaceDir)) return unsurfaced('awaiting_authority');
    scope = dbScope(workspaceDir, install);
    const grant = readManagedGrant(install, scope.workspaceDir);
    if (!recheck(scope,authority) || grant === null) return unsurfaced('awaiting_authority');
    originalGrant = grant;
  } catch { return unsurfaced('invalid_journal'); }

  const stillOriginal = () => recheck(scope,authority) && readManagedGrant(install,scope.workspaceDir) === originalGrant;
  let agedReportNeedsReview = false;
  let last: string | undefined;
  let invalid = false;
  let retry = false;
  let attempts = 0;
  const done = (state: ReplayState): LocalPainReplay => {
    if (!stillOriginal()) return unsurfaced('awaiting_authority');
    if (last !== undefined) saveSelection(scope,last);
    return { state, agedReportNeedsReview };
  };
  try {
    const selected = nextNames(scope,selectionAfter(scope),originalGrant);
    if (selected.heldName !== undefined && stillOriginal()) {
      try { agedReportNeedsReview = hasAgeHold(path.join(scope.journalDir,selected.heldName)); }
      catch { invalid=true; }
    }
    for (const name of selected.names) {
      if (!stillOriginal()) return unsurfaced('awaiting_authority');
      const key = keyForName(name);
      if (key === undefined) continue;
      const file = path.join(scope.journalDir,name);
      let stat: fs.BigIntStats;
      try { stat = fs.lstatSync(file,{bigint:true}); }
      catch (error) { if (isMissing(error)) continue; throw error; }
      if (!privateFile(stat)) { last=name; continue; }
      if (clockBehindKey(key)) {
        retry=true;
        last=name;
        continue;
      }
      const expired = PainToPrincipleService.isExpiredLocalCliPainKey(key);
      if (!FILE.test(name)) {
        if (expired) removeExact(file,stat); // unpublished temporary names only
        last=name;
        continue;
      }
      try {
        if (hasAgeHold(agedFile(scope,originalGrant,key))) {
          // Both links can survive an interrupted park. Do not open the
          // report body or ever send it again, even after a clock rollback.
          agedReportNeedsReview=true; last=name; continue;
        }
      } catch { invalid=true; last=name; continue; }
      let job: JobFile;
      try { job = readJob(scope,file,stat); }
      catch (error) {
        if (isMissing(error)) continue;
        invalid = true;
        last=name;
        continue;
      }
      if (originalGrant !== job.grant) { invalid=true; last=name; continue; }
      try {
        if (expired) {
          agedReportNeedsReview=true;
          last=name;
          parkAgedJob(scope,job,stillOriginal);
          continue;
        }
      } catch { invalid=true; last=name; continue; }
      if (attempts >= MAX_RECEIVE_ATTEMPTS || !canBeginReceive()) return done(retry?'retry_later':'idle');
      // Do not advance past this operation if there is no budget/read
      // authority. Sync the publisher's final name before transport.
      if (!stillOriginal()) return unsurfaced('awaiting_authority');
      syncDirectory(scope.journalDir);
      syncDirectory(path.dirname(scope.journalDir));
      attempts++;
      const result = await acceptUnderOriginalGrant(scope, job, authority);
      if (result.status === 'refused' && result.reason === 'not_authorized') return unsurfaced('awaiting_authority');
      last=name;
      if (result.status === 'submit_unconfirmed') {
        retry=true;
        continue;
      }
      if (result.status === 'refused') {
        invalid=true;
        continue; // A refused file is neither accepted nor a fresh operation.
      }
      removeExact(job.file,job.stat);
      return done('settled');
    }
    return done(retry ? 'retry_later' : invalid ? 'invalid_journal' : 'idle');
  } catch { return done('invalid_journal'); }
}
