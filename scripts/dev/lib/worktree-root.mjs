// Centralized worktree-root resolution (PRI-796, AGENTS.md §23A git-10).
//
// Before this module every task worktree landed as a SIBLING of the primary
// checkout (`<parent>/<repo>-<task>-<slug>`), which scattered the Windows
// multi-AI workstation into `D:\Code\principles-*` with no grouping, no
// uniform naming, and no way to tell a task slot from an arbitrary directory.
//
// The policy now: all task worktrees live in ONE pool, derived from the
// primary checkout — never from a hardcoded drive:
//
//   primary            D:\Code\principles
//   parent(primary)    D:\Code
//   pool root          D:\Code\_worktrees\principles
//   task worktree      D:\Code\_worktrees\principles\PRI-790-signal-confirmations
//
// `PD_WORKTREE_ROOT` overrides the pool root for advanced setups. It is
// CONFIGURATION, not state — nothing here is persisted, and git remains the
// only ownership registry (P4 One Source of Truth).
//
// Directory names deliberately do NOT repeat the repo name (`principles-`) or
// the branch namespace (`ai-`): the pool path already encodes the repository,
// and `git-11` keeps directory == task identity so `Task -> Branch -> Worktree`
// stays a single stable mapping across AI IDEs (SPEC D4).

import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

export const WORKTREE_ROOT_ENV = 'PD_WORKTREE_ROOT';
export const POOL_DIRNAME = '_worktrees';
export const TASK_BRANCH_PREFIX = 'ai/';
export const ADHOC_TASK = 'adhoc';

// Same constraints the create CLI already enforced; kept here so the resolver
// and the CLI cannot drift apart.
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

const WSL_WINDOWS_DRIVE_MOUNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/;

/**
 * True only for the default WSL Windows-drive mount shape: /mnt/<letter>/...
 * This is intentionally narrower than "any Linux absolute path" — a WSL-native
 * repository under /home is a legitimate checkout, while /mnt/<drive> is the
 * cross-boundary case that writes Windows-drive metadata with POSIX-shaped
 * absolute paths.
 */
export function isWslWindowsDriveMountPath(p) {
  return typeof p === 'string' && WSL_WINDOWS_DRIVE_MOUNT_RE.test(p);
}

/** WSL detection without shelling out: the distro env marker plus os.release fallback. */
export function isWslEnvironment(env = process.env, release = os.release()) {
  return Boolean(env && env.WSL_DISTRO_NAME) || /microsoft|wsl/i.test(String(release || ''));
}

/**
 * Return the first Windows-drive mount path that would cross the WSL/Windows
 * boundary. It is unsafe in WSL and also unsafe on Windows, where Node would
 * reinterpret the POSIX-shaped path beneath the current drive.
 */
export function findWslWindowsDriveMountPath(
  paths,
  env = process.env,
  release = os.release(),
  platform = process.platform
) {
  const wsl = isWslEnvironment(env, release);
  if (platform !== 'win32' && !wsl) return null;
  const windowsHost = platform === 'win32' && !wsl;
  for (const p of paths || []) {
    if (isWslWindowsDriveMountPath(p)) return p;
    if (typeof p !== 'string') continue;
    // On a real Windows host, leading //server/share is a native UNC path, not
    // a POSIX mount spelling. Never POSIX-normalize away that distinction.
    if (windowsHost && /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+(?:[\\/]|$)/.test(p)) continue;
    // posix.normalize is host-independent detection-only normalization: in a
    // real WSL process it matches what path.resolve returned, and on Windows it
    // still rejects a pasted POSIX-shaped override instead of letting drive
    // completion hide it. It is never used as the returned pool path.
    const normalized = path.posix.normalize(p);
    if (normalized !== p && isWslWindowsDriveMountPath(normalized)) return normalized;
  }
  return null;
}

function wslWindowsBoundaryError(badPath, source = 'primary') {
  const nextAction =
    source === 'override'
      ? 'Unset ' + WORKTREE_ROOT_ENV + ' or replace it with an absolute path native to the current host.'
      : 'Open Windows PowerShell on the Windows host and rerun the repository command there, or use a WSL-native clone inside the WSL filesystem.';
  const err = new Error(
    'WSL/Windows path boundary refused: ' +
      JSON.stringify(badPath) +
      ' is a Windows drive mount. ' + nextAction
  );
  err.code = 'WSL_WINDOWS_PATH_BOUNDARY';
  err.nextAction = nextAction;
  return err;
}

function invalidWorktreeRootOverrideError(trimmed) {
  const err = new Error(
    WORKTREE_ROOT_ENV + ' must be an absolute path for this platform (got ' + JSON.stringify(trimmed) + ')'
  );
  err.code = 'ENVIRONMENT_INVALID';
  err.nextAction = 'Unset ' + WORKTREE_ROOT_ENV + ' or replace it with an absolute path native to the current host.';
  return err;
}

/**
 * Resolve the pool root for a given primary checkout.
 *
 * Precedence: explicit `env[PD_WORKTREE_ROOT]` > derived `<parent>/_worktrees/<repo>`.
 * The override is resolved to an absolute path so callers never depend on cwd.
 *
 * @param {{primaryPath: string, env?: Record<string, string|undefined>}} opts
 * @returns {{root: string, source: 'env'|'derived', primaryPath: string}}
 */
export function resolveWorktreeRoot({ primaryPath, env = process.env } = {}) {
  if (!primaryPath) throw new Error('resolveWorktreeRoot requires primaryPath');
  // Fail loud on a path that is not absolute FOR THIS PLATFORM. On POSIX a
  // Windows-shaped path ('D:/Code/principles') is a RELATIVE path, so
  // `path.resolve` would silently prepend the cwd and hand back a fabricated
  // location — a wrong path that looks plausible. Every real caller passes git's
  // absolute `worktree list` path; anything else is a bug worth stopping.
  // (Found by CI: the Windows-only unit test passed locally and produced
  // `<cwd>/D:/Code/_worktrees/principles` on Linux.)
  if (!path.isAbsolute(primaryPath)) {
    throw new Error(
      "primaryPath must be an absolute path for this platform (got '" + primaryPath + "')"
    );
  }
  const primary = path.resolve(primaryPath);
  const override = env[WORKTREE_ROOT_ENV];
  const primaryBoundary = findWslWindowsDriveMountPath([primaryPath], env);
  if (primaryBoundary) throw wslWindowsBoundaryError(primaryBoundary, 'primary');
  let trimmedOverride = null;
  if (typeof override === 'string' && override.trim().length > 0) {
    trimmedOverride = override.trim();
    const overrideBoundary = findWslWindowsDriveMountPath([trimmedOverride], env);
    if (overrideBoundary) throw wslWindowsBoundaryError(overrideBoundary, 'override');
  }
  if (trimmedOverride !== null) {
    // PRI-796 review: same trap as primaryPath — a relative pool root resolves
    // against the CURRENT process directory, so one config value yields a
    // different pool from the primary checkout, a task worktree or a subdir.
    // The pool root must be an explicit absolute path.
    const trimmed = trimmedOverride;
    if (!path.isAbsolute(trimmed)) {
      throw invalidWorktreeRootOverrideError(trimmed);
    }
    return { root: path.resolve(trimmed), source: 'env', primaryPath: primary };
  }
  return {
    root: path.join(path.dirname(primary), POOL_DIRNAME, path.basename(primary)),
    source: 'derived',
    primaryPath: primary,
  };
}

/** UTC `YYYYMMDD` — the adhoc date stamp. Injectable for tests. */
export function utcDateStamp(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * 6 lowercase hex characters. SPEC §5.2 requires a random suffix so two agents
 * creating adhoc tasks on the same day cannot collide on the directory name.
 * Never derived from an IDE session id (that would make the identity depend on
 * which AI happened to be running — SPEC D4).
 */
export function shortRandom(bytes = 3) {
  return crypto.randomBytes(bytes).toString('hex').slice(0, 6);
}

/**
 * Compute the stable task identity shared by the branch and the directory, so
 * `Task -> Branch -> Worktree` cannot drift (SPEC D4).
 *
 *   normal   task=PRI-790 slug=signal-confirmations  -> PRI-790-signal-confirmations
 *   adhoc    slug=ref-investigation                  -> adhoc-20260914-ref-investigation-a31f8c
 *
 * The random suffix comes AFTER the slug so the human-readable part stays
 * readable and stable across the day; it exists only to stop two agents creating
 * the same adhoc task on the same date from colliding.
 *
 * @returns {{identity: string, branch: string, dirName: string, taskPart: string}}
 */
export function resolveTaskIdentity({ task, slug, now = Date.now(), random } = {}) {
  // Wording is preserved from the pre-PRI-796 CLI so operator-facing messages do
  // not change silently when they moved into this module.
  if (!TASK_ID_RE.test(String(task || ''))) {
    throw new Error("Invalid task id '" + task + "' (allowed: letters, digits, '.', '_', '-').");
  }
  if (!SLUG_RE.test(String(slug || ''))) {
    throw new Error("Invalid slug '" + slug + "' (allowed: lowercase letters, digits, '-').");
  }
  let identity;
  let taskPart;
  if (task === ADHOC_TASK) {
    const suffix = random || shortRandom();
    if (!/^[0-9a-f]{6}$/.test(suffix)) {
      throw new Error("invalid adhoc suffix '" + suffix + "' (expected 6 lowercase hex characters)");
    }
    taskPart = ADHOC_TASK + '-' + utcDateStamp(now);
    identity = taskPart + '-' + slug + '-' + suffix;
  } else {
    taskPart = task;
    identity = taskPart + '-' + slug;
  }
  return { identity, branch: TASK_BRANCH_PREFIX + identity, dirName: identity, taskPart };
}

/**
 * Absolute worktree path for a task identity inside the resolved pool root.
 * Pure — the caller decides when to create directories.
 */
export function worktreePathFor({ root, dirName }) {
  return path.join(path.resolve(root), dirName);
}

/**
 * Inverse mapping: the task identity a task branch encodes.
 * `ai/PRI-790-signal-confirmations` -> `PRI-790-signal-confirmations`.
 * Returns null for a branch outside the task namespace (e.g. `main`), which is
 * how the claim tool refuses to treat the control plane as a task slot.
 */
export function taskIdentityFromBranch(branch) {
  if (typeof branch !== 'string' || !branch.startsWith(TASK_BRANCH_PREFIX)) return null;
  const identity = branch.slice(TASK_BRANCH_PREFIX.length).trim();
  return identity.length > 0 ? identity : null;
}
