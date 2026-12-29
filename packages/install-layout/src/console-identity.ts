/**
 * Opaque identities and the wire protocol of the multi-host Console
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0/§4.1).
 *
 * PD keeps no GUID install record: its installation identity IS its PD home
 * and the manifest inside it. These are stable digests of that identity — a
 * way to compare and address it, never a new registry.
 *
 * - `installationId`: one PD home. Two processes that resolve the same home
 *   derive the same id; an experiment home derives a different one.
 * - `workspaceRef`: one canonical workspace directory. Opaque on purpose: the
 *   public health payload and the browser never need the path to address a
 *   target, and the launcher matches its requested workspace by digest.
 * - `bindingRevision`: installation + hosts + canonical target + the binding
 *   records that tie them. It moves when a binding moves and stays put across
 *   heartbeats, so a stale write target can be refused before any mutation.
 * - `ownerScope`: the OS account a process runs as. The launcher and the
 *   console compare digests to prove they act for the same Owner without
 *   putting a user name on the wire.
 *
 * The protocol version lives here too: it is a contract between two packages
 * (the pd-cli launcher and the pd-console server) that must not import each
 * other, and this is the one package both already share for installation
 * facts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalizeDeepestExisting } from './pd-home.js';

/**
 * Version of the launcher ⇄ console aggregation protocol: the `instance`
 * block of `/api/health` and the `/api/console/targets` contract. Bumped when
 * either changes shape in a way the other side must know.
 */
export const CONSOLE_AGGREGATION_PROTOCOL_VERSION = 1;

function digest(label: string, value: string): string {
  return label + createHash('sha256').update(value).digest('hex').slice(0, 24);
}

/**
 * The shape of the two identities a request may carry. Whoever must judge a
 * reference before trusting it tests against these, so "a reference" means
 * one thing everywhere it is checked. (The browser bundle keeps a mirror of
 * the first — it cannot import this module — pinned to it by a test.)
 */
export const WORKSPACE_REF_PATTERN = /^ws_[0-9a-f]{24}$/;
export const BINDING_REVISION_PATTERN = /^bind_[0-9a-f]{24}$/;

/** Separator-normalized, case-folded (Windows) form of a path: one directory is one identity however it is spelled. */
function pathIdentity(p: string): string {
  const forward = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? forward.toLowerCase() : forward;
}

export interface WorkspacePathIdentityDeps {
  readonly platform: string;
  /** Realpath identity, or undefined when unresolvable. */
  realpath(target: string): string | undefined;
}

function defaultRealpath(target: string): string | undefined {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return undefined;
  }
}

/**
 * Workspace identity for dedupe and comparison: the resolved absolute path,
 * realpath when resolvable (junction/symlink aliases collapse onto the same
 * real directory), else the lexical form; Windows compares case-insensitively.
 *
 * The one rule shared by the Service Host discovery, the Console (which
 * derives a target's ref from the discovery's result) and the launcher (which
 * derives the ref of a requested `--workspace` the same way) — two spellings
 * of one directory meet in the catalog. Resolved with the HOST's path rules;
 * `platform` only decides whether case is folded.
 *
 * `background-execution-transition`'s ownership lookup still carries a
 * private copy of this rule with platform-parametrized path semantics; folding
 * it in is a named follow-up, not a license to add a third copy.
 */
export function canonicalWorkspacePath(value: string, deps: WorkspacePathIdentityDeps = { platform: process.platform, realpath: defaultRealpath }): string {
  const resolved = path.resolve(value);
  const real = deps.realpath(resolved) ?? resolved;
  return deps.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * The installation a PD home stands for. `pdHome` must already be resolved by
 * `resolvePdHome`.
 *
 * Realpath of the deepest EXISTING ancestor, then the missing tail: a home
 * that does not exist yet must hash the same before and after something
 * creates it. A plain realpath would not — the launcher computes the id
 * before it creates anything under the home, the server it starts computes
 * it after, and under a junction the two spellings would disagree and the
 * handshake would refuse the instance the launcher itself just started.
 */
export function deriveInstallationId(pdHome: string): string {
  const resolved = path.resolve(pdHome);
  return digest('inst_', pathIdentity(canonicalizeDeepestExisting(resolved) ?? resolved));
}

/**
 * The target a workspace directory stands for. `canonicalDir` must be the
 * discovery's canonical form (`canonicalWorkspacePath`); a spelling that
 * resolves to the same directory yields the same ref.
 */
export function deriveWorkspaceRef(canonicalDir: string): string {
  return digest('ws_', pathIdentity(path.resolve(canonicalDir)));
}

/** The ref the discovery will give this directory — what a caller looks up in the catalog for an explicit `--workspace`. */
export function deriveWorkspaceRefOfDirectory(dir: string): string {
  return deriveWorkspaceRef(canonicalWorkspacePath(dir));
}

export interface BindingRevisionInput {
  readonly installationId: string;
  readonly workspaceRef: string;
  readonly hostKinds: readonly string[];
  /**
   * The binding records that tie the hosts to the target, as the discovery
   * listed them (`source`, `host`, `via`, `path` per source). Whatever their
   * order, the same set is the same revision.
   */
  readonly bindings: readonly string[];
}

export function deriveBindingRevision(input: BindingRevisionInput): string {
  const bindings = [...input.bindings].sort().join('|');
  const hosts = [...input.hostKinds].sort().join(',');
  return digest('bind_', [input.installationId, input.workspaceRef, hosts, bindings].join('\n'));
}

export interface OwnerScopeIdentity {
  readonly platform: string;
  readonly uid: number;
  readonly gid: number;
  readonly username: string;
}

/** Digest of the OS account: equal digests mean both processes run as the same user on the same platform. */
export function deriveOwnerScope(identity: OwnerScopeIdentity): string {
  return digest('owner_', [identity.platform, identity.uid, identity.gid, identity.username].join('|'));
}

const UNSUPPORTED_ACCOUNT: OwnerScopeIdentity = { platform: process.platform, uid: -1, gid: -1, username: '' };

/**
 * The Owner scope of THIS process — read once per call, compared by the
 * launcher and the Console. An account that cannot be read yields a scope
 * nobody can match: the safe direction, since a mismatch only prevents reuse.
 */
export function processOwnerScope(): string {
  try {
    const info = os.userInfo();
    return deriveOwnerScope({ platform: process.platform, uid: info.uid, gid: info.gid, username: info.username });
  } catch {
    return deriveOwnerScope(UNSUPPORTED_ACCOUNT);
  }
}

/**
 * The per-installation launch lock (§4.0.3): one aggregate Console start at a
 * time. A transient file under the PD home — created exclusively by the
 * launcher, removed by it right after the new instance answered. It is not a
 * record: nothing is ever read from it except to tell a live holder from a
 * crashed one.
 */
export function consoleLaunchLockPath(pdHome: string): string {
  return path.join(pdHome, 'console-launch.lock');
}

/**
 * The installation's pointer to its aggregate Console (§4.0.3 "记录并复用"):
 * where the instance last answered. Verified against the live instance
 * before any use, rewritten after every successful launch, and ignored by
 * every reader when its installation or instance does not check out.
 */
export function consoleInstanceRecordPath(pdHome: string): string {
  return path.join(pdHome, 'console-instance.json');
}
