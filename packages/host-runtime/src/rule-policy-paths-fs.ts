import fs from 'node:fs';
import path from 'node:path';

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
