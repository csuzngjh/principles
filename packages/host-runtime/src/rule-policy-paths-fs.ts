import fs from 'node:fs';
import path from 'node:path';
import { toPolicyPathKey } from '@principles/core/runtime/internalization/rule-policy-paths';

export type PolicyRealPathResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'target_path_not_absolute' | 'target_path_unresolvable' };

/**
 * realpath for a path that may not exist yet: resolve the nearest existing
 * ancestor, then re-append the remaining segments. Callers feed the result to
 * `toPolicyPathKey` from `@principles/core` (pure; no I/O there).
 */
export function realPathForPolicyTarget(candidate: string): PolicyRealPathResult {
  if (!path.isAbsolute(candidate)) return { ok: false, reason: 'target_path_not_absolute' };
  let current = path.resolve(candidate);
  const suffix: string[] = [];
  for (;;) {
    try {
      const realCurrent = fs.realpathSync.native(current);
      return { ok: true, path: path.join(realCurrent, ...suffix.reverse()) };
    } catch (error: unknown) {
      // Only a missing path (or a non-directory ancestor) means "walk up to the
      // nearest existing ancestor". Any other failure (EACCES, ELOOP, invalid
      // argument) must not be canonicalized from a partially resolved prefix.
      const code: unknown = typeof error === 'object' && error !== null && Object.hasOwn(error, 'code') ? Reflect.get(error, 'code') : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return { ok: false, reason: 'target_path_unresolvable' };
      const parent = path.dirname(current);
      if (parent === current) return { ok: false, reason: 'target_path_unresolvable' };
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Re-derive already extracted policy target keys through realpath. The complete
 * set stays all-or-nothing: one symlink escape or unresolvable target makes the
 * set unproven (`undefined`), never a partial list. Shared by the production
 * gate and offline replay so both keep exactly one unproven-target semantic.
 */
export function canonicalPolicyTargetPaths(
  targetPaths: readonly string[] | undefined,
  projectRoot: string,
  platform: string,
): readonly string[] | undefined {
  if (targetPaths === undefined) return undefined;
  const root = realPathForPolicyTarget(path.resolve(projectRoot));
  if (!root.ok) return undefined;
  const keys: string[] = [];
  for (const key of targetPaths) {
    const real = realPathForPolicyTarget(path.resolve(projectRoot, ...key.split('/')));
    if (!real.ok) return undefined;
    const realKey = toPolicyPathKey(real.path, root.path, platform);
    if (realKey === null || realKey === '') return undefined;
    if (!keys.includes(realKey)) keys.push(realKey);
  }
  return keys;
}
