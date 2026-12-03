import * as path from 'path';

/**
 * 验证路径是否在工作区目录内，防止路径遍历攻击
 */
export function validateWorkspacePath(targetPath: string, workspaceDir: string): void {
  const resolved = path.resolve(targetPath);
  const workspace = path.resolve(workspaceDir);

  if (!resolved.startsWith(workspace + path.sep) && resolved !== workspace) {
    throw new Error(`Security error: Path "${targetPath}" is outside workspace directory "${workspaceDir}"`);
  }
}

/**
 * Does this workspace pointer name one fixed directory in every process?
 *
 * Mirrors `isDriveQualifiedWorkspacePath` in the plugin's workspace-dir
 * validation (openclaw-plugin/src/core/workspace-dir-validation.ts), which is
 * the reading side. It is duplicated rather than imported because the installer
 * is the bootstrap package: it must not depend on the runtime it installs.
 * Keep the two in step.
 *
 * `path.isAbsolute` alone is not enough on Windows — it accepts root-relative
 * values like `\workspace`, which resolve against whatever drive the calling
 * process is on.
 */
export function isUsableWorkspacePointer(workspaceDir: string): boolean {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return false;
  if (!path.isAbsolute(workspaceDir)) return false;
  if (process.platform !== 'win32') return true;
  return /^[A-Za-z]:[\\/]/.test(workspaceDir) || /^\\\\[^\\/]/.test(workspaceDir);
}

/**
 * Fail loud on a workspace pointer that would make the installed config point
 * at a different directory depending on which process reads it. The message is
 * structured for an operator or agent: what is wrong, what was received, what
 * is expected, and what to re-run.
 */
export function assertUsableWorkspaceDir(workspaceDir: string): void {
  if (isUsableWorkspacePointer(workspaceDir)) return;
  throw new Error(
    'Workspace path must be an absolute path that names one fixed directory.\n' +
    `  Received: ${JSON.stringify(workspaceDir)}\n` +
    '  Expected: a drive-qualified path such as "D:\\.openclaw\\workspace",\n' +
    '            a UNC path such as "\\\\server\\share\\workspace",\n' +
    `            or on other platforms "/home/me/workspace"\n` +
    '  Rejected: relative paths, drive-relative paths ("D:workspace") and\n' +
    '            root-relative paths ("\\workspace") — each of these names a\n' +
    '            different directory depending on the calling process.\n' +
    '\n' +
    'Re-run with the path quoted, so the shell cannot strip its separators:\n' +
    '  --workspace "D:\\.openclaw\\workspace"',
  );
}
