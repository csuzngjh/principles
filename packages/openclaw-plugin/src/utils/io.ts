import * as path from 'path';
// Read-only OpenClaw satellites also use this module; keep the import on the leaf.
export { atomicWriteFileSync } from '@principles/host-runtime/atomic-write-file';

/** Narrow an unknown value to a non-null, non-array object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Canonical workspace Map key for in-process singleton registries and caches.
 *
 * Resolves relative paths, normalizes separators, strips non-root trailing
 * separators (regex-free to stay linear and avoid ReDoS), and case-folds
 * Windows paths so equivalent spellings of the same workspace never split
 * singleton maps or leave leaked handles behind.
 */
export function normalizeWorkspaceKey(
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (workspaceDir.trim().length === 0) return '';

  const isWinPath = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(workspaceDir) || workspaceDir.startsWith('\\\\');
  const resolved = isWinPath
    ? (platform === 'win32' ? path.win32.resolve(workspaceDir) : path.win32.normalize(workspaceDir))
    : path.resolve(workspaceDir);

  const minLen = isWinPath
    ? (/^[A-Za-z]:[\\/]/.test(resolved) ? 3 : 1)
    : 1;
  let end = resolved.length;
  while (end > minLen && (resolved[end - 1] === '/' || (isWinPath && resolved[end - 1] === '\\'))) {
    end -= 1;
  }
  const canonical = end === resolved.length ? resolved : resolved.slice(0, end);
  return isWinPath ? canonical.toLowerCase() : canonical;
}

export function normalizePath(filePath: string, projectDir: string): string {
  if (!filePath) return '';

  const projectIsWin = projectDir.includes('\\') || (projectDir.length >= 2 && projectDir[1] === ':');
  const fileIsWin = filePath.includes('\\') || (filePath.length >= 2 && filePath[1] === ':');

  let normalizedFilePath = filePath;
  if (projectIsWin !== fileIsWin) {
    if (fileIsWin) {
      // Basic WSL conversion D:\path -> /mnt/d/path
      normalizedFilePath = `/mnt/${filePath.charAt(0).toLowerCase()}${filePath.slice(2).replace(/\\/g, '/')}`;
    }
  }

  // POSIX absolute paths (e.g., /etc/passwd) are NOT recognized as absolute
  // by path.isAbsolute() on Windows. When both the project dir and the file
  // path are POSIX paths, use path.posix for relative computation.
  const isPosixAbsolute = normalizedFilePath.startsWith('/') && !fileIsWin;
  const projectIsPosix = !projectIsWin;

  let rel: string;
  if (projectIsWin) {
    const projectAbs = path.resolve(projectDir);
    if (isPosixAbsolute) {
      // POSIX absolute path on Windows project: cannot resolve relative to project,
      // return as-is (path is outside the project directory).
      rel = normalizedFilePath;
    } else {
      const fileAbs = path.isAbsolute(normalizedFilePath)
        ? normalizedFilePath
        : path.join(projectAbs, normalizedFilePath);
      rel = path.relative(projectAbs, fileAbs);
    }
  } else if (projectIsPosix && isPosixAbsolute) {
    // Both project and file are POSIX → use path.posix
    const projectPosix = projectDir.replace(/\\/g, '/');
    rel = path.posix.relative(projectPosix, normalizedFilePath);
  } else {
    const projectPosix = projectDir.replace(/\\/g, '/');
    const filePosix = path.isAbsolute(normalizedFilePath)
      ? normalizedFilePath
      : path.posix.join(projectPosix, normalizedFilePath.replace(/\\/g, '/'));
    rel = path.posix.relative(projectPosix, filePosix);
  }

  rel = rel.replace(/\\/g, '/');
  if (rel.startsWith('../')) {
    return normalizedFilePath;
  }
  return rel;
}

export function normalizeRiskPath(p: string): string {
  let normalized = p.replace(/\\/g, '/');
  if (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isRisky(relPath: string, riskPaths: string[]): boolean {
  if (!relPath || !riskPaths || riskPaths.length === 0) return false;

  const normalizedRel = normalizeRiskPath(relPath);
  for (const pattern of riskPaths) {
    const normalizedPattern = normalizeRiskPath(pattern);
    if (normalizedRel.startsWith(normalizedPattern)) {
      // If it starts with the pattern, and either they are exactly equal OR the next char is a slash
      // (prevents "src/db_backup" matching "src/db")
      if (normalizedRel === normalizedPattern || normalizedRel.charAt(normalizedPattern.length) === '/') {
          return true;
      }
    }
  }
  return false;
}

export function parseKvLines(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split('\n');
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx !== -1) {
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      result[key] = value;
    }
  }
  return result;
}

 
export function serializeKvLines(data: Record<string, any>): string {
  const lines: string[] = [];
  const keys = Object.keys(data).sort();
  for (const k of keys) {
    const v = data[k];
    // Skip empty/undefined values — prevents writing blank lines that cause
    // agent confusion (SKILL.md lists fields that aren't actually present on disk)
    if (v === '' || v === undefined || v === null) {
      continue;
    }
    if (Array.isArray(v)) {
      lines.push(`${k}: ${v.join(',')}`);
    } else if (typeof v === 'object') {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${k}: ${v}`);
    }
  }
  return lines.join('\n');
}

/**
 * Normalize command arguments from PluginCommandContext.args.
 * Handles string | string[] | undefined union by joining arrays with spaces.
 */
export function normalizeCommandArgs(args: string | string[] | undefined): string {
  if (args === undefined || args === null) return '';
  if (Array.isArray(args)) return args.join(' ');
  return args;
}
