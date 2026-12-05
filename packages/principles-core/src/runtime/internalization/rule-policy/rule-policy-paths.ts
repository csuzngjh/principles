/**
 * Pure path-key helpers for rule policy scope checks (Requirements 7.10, 7.11).
 *
 * No I/O and no node:path import: realpath resolution lives in the host
 * (`host-runtime/src/rule-policy-paths-fs.ts`). These functions only normalize
 * already-resolved absolute path strings into project-relative keys and compare
 * keys by whole path segments.
 */

type PolicyPlatform = string;

interface ParsedAbsolutePath {
  /** Filesystem anchor: '' for POSIX root, 'c:' for a drive, '//server/share' for UNC. */
  anchor: string;
  segments: string[];
}

function parseAbsolute(input: string, platform: PolicyPlatform): ParsedAbsolutePath | null {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) return null;
  const win = platform === 'win32';
  let text = input.replace(/\\/g, '/');
  let anchor: string;
  let rest: string;

  if (win) {
    if (text.startsWith('//?/')) {
      // Extended-length prefix: only the drive form is understood; \\?\UNC\ is refused.
      text = text.slice(4);
      if (!/^[A-Za-z]:\//.test(text)) return null;
    }
    const drive = /^([A-Za-z]):\//.exec(text);
    if (drive) {
      anchor = `${text.charAt(0).toLowerCase()}:`;
      rest = text.slice(3);
    } else if (text.startsWith('//')) {
      // UNC: //server/share/... Requires both server and share; anything else is refused.
      const parts = text.slice(2).split('/');
      const [server, share] = parts;
      if (!server || !share || server === '.' || server === '..' || share === '.' || share === '..') return null;
      anchor = `//${server.toLowerCase()}/${share.toLowerCase()}`;
      rest = parts.slice(2).join('/');
    } else {
      return null; // drive-relative, root-relative or relative
    }
  } else {
    if (!text.startsWith('/')) return null;
    anchor = '';
    rest = text;
  }

  const segments: string[] = [];
  for (const raw of rest.split('/')) {
    if (raw === '' || raw === '.') continue;
    if (raw === '..') {
      if (segments.length === 0) return null; // escapes the filesystem anchor
      segments.pop();
      continue;
    }
    segments.push(win ? raw.toLowerCase() : raw);
  }
  return { anchor, segments };
}

/**
 * Project-relative policy key for an absolute path, or null when the path is
 * relative, malformed, or not inside `projectRoot`. The root itself maps to ''.
 * Separators become '/', edge separators are dropped, win32 keys are lowercased.
 */
export function toPolicyPathKey(absPath: string, projectRoot: string, platform: PolicyPlatform): string | null {
  const target = parseAbsolute(absPath, platform);
  const root = parseAbsolute(projectRoot, platform);
  if (target === null || root === null) return null;
  if (target.anchor !== root.anchor) return null;
  if (target.segments.length < root.segments.length) return null;
  for (let i = 0; i < root.segments.length; i += 1) {
    if (target.segments[i] !== root.segments[i]) return null;
  }
  return target.segments.slice(root.segments.length).join('/');
}

/**
 * Whole-segment prefix test. An empty prefix (the project root) never matches:
 * scopes and exemptions must not be able to cover everything. Trailing '/' on
 * the prefix is ignored so directory exemptions can be written as `memory/`.
 */
export function isWithinPrefix(key: string, prefixKey: string): boolean {
  let p = prefixKey;
  while (p.length > 0 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
  if (p.length === 0) return false;
  return key === p || key.startsWith(p + '/');
}

export function matchesAnyPrefix(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => isWithinPrefix(key, prefix));
}

/**
 * Source text of `isWithinPrefix` for inlining into compiled rule code (task
 * 11.2). Maintained as a literal on purpose: the sandbox copy must not depend
 * on this module's compiled output. Kept behavior-equal to `isWithinPrefix` by
 * a test. Uses only string methods and no closures.
 */
export const IS_WITHIN_PREFIX_SOURCE = `function isWithinPrefix(key, prefixKey) {
  var p = prefixKey;
  while (p.length > 0 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
  if (p.length === 0) return false;
  return key === p || key.startsWith(p + '/');
}`;
