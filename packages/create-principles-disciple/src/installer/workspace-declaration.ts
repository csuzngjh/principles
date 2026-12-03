import { existsSync, realpathSync, readFileSync } from 'fs';
import fse from 'fs-extra';
import * as path from 'path';
import { getOpenClawDir } from '../mvp-config.js';
import { isUsableWorkspacePointer, assertUsableWorkspaceDir } from './workspace-paths.js';

/**
 * Where the OpenClaw plugin (and therefore the MCP launcher) reads the
 * Owner-declared governance workspace. The gateway process, hook processes and
 * MCP children all run with different environments, and the MCP child has its
 * environment sanitized by the host (PD_WORKSPACE_DIR / HOME are stripped), so
 * this FILE is the only signal every one of them can see.
 */
export const OPENCLAW_PD_CONFIG_FILENAME = 'principles-disciple.json';

export interface OpenClawWorkspaceDeclarationInspection {
  readonly configPath: string;
  /**
   * absent      — no declaration yet (first install writes it)
   * compatible  — the existing declaration names this workspace (no write)
   * conflict    — the existing declaration names a DIFFERENT workspace
   * invalid     — the file exists but cannot be trusted as a declaration
   * unreadable  — the file exists but could not be read
   */
  readonly state: 'absent' | 'compatible' | 'conflict' | 'invalid' | 'unreadable';
  readonly declaredWorkspace?: string;
  readonly reason?: string;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Same-directory identity for a workspace pointer (real path; Windows is case-insensitive). */
export function sameWorkspaceTarget(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    let real: string;
    try {
      const candidate = realpathSync.native(resolved);
      real = typeof candidate === 'string' && candidate.length > 0 ? candidate : resolved;
    } catch {
      real = resolved;
    }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return normalize(left) === normalize(right);
}

/**
 * Read the existing declaration as UNTRUSTED input (it is a plain file on disk)
 * and classify it. Never overwrites and never silently repairs anything.
 */
export function inspectOpenClawWorkspaceDeclaration(workspaceDir: string): OpenClawWorkspaceDeclarationInspection {
  const configPath = path.join(getOpenClawDir(), OPENCLAW_PD_CONFIG_FILENAME);
  if (!existsSync(configPath)) return { configPath, state: 'absent' };

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (e) {
    return { configPath, state: 'unreadable', reason: describeError(e) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { configPath, state: 'invalid', reason: `it is not valid JSON (${describeError(e)})` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { configPath, state: 'invalid', reason: 'the root value is not a JSON object' };
  }
  const declaredRaw = Object.hasOwn(parsed, 'workspace') ? Reflect.get(parsed, 'workspace') : undefined;
  if (typeof declaredRaw !== 'string' || declaredRaw.trim().length === 0) {
    return { configPath, state: 'invalid', reason: 'it has no non-empty string "workspace" field' };
  }
  const declared = declaredRaw.trim();
  if (!isUsableWorkspacePointer(declared)) {
    return {
      configPath,
      state: 'invalid',
      declaredWorkspace: declared,
      reason: 'the "workspace" value does not name one fixed absolute directory',
    };
  }
  if (!sameWorkspaceTarget(declared, workspaceDir)) {
    return { configPath, state: 'conflict', declaredWorkspace: declared };
  }
  return { configPath, state: 'compatible', declaredWorkspace: declared };
}

function throwOnIncompatibleDeclaration(inspection: OpenClawWorkspaceDeclarationInspection, workspaceDir: string): void {
  if (inspection.state === 'absent' || inspection.state === 'compatible') return;
  if (inspection.state === 'conflict') {
    throw new Error(
      'An existing OpenClaw PD config declares a DIFFERENT workspace; it was left unchanged.\n' +
      `  Config:    ${inspection.configPath}\n` +
      `  Declared:  ${JSON.stringify(inspection.declaredWorkspace)}\n` +
      `  Requested: ${JSON.stringify(path.resolve(workspaceDir))}\n` +
      'The pd-recall MCP server can only serve the workspace declared in this file, so the installer\n' +
      'never overwrites it. Otherwise the host would report a successful install while recall served\n' +
      'another workspace.\n' +
      `  To keep the existing workspace, re-run with --workspace ${JSON.stringify(inspection.declaredWorkspace)}.\n` +
      `  To switch deliberately, back up ${inspection.configPath}, remove it, then re-run for the new workspace.`,
    );
  }
  throw new Error(
    `The existing OpenClaw PD config cannot be verified and was left unchanged (${inspection.reason}).\n` +
    `  Config: ${inspection.configPath}\n` +
    'Expected a JSON object with an absolute "workspace" string.\n' +
    '  Fix it manually, or back it up and remove it, then re-run the installer.',
  );
}

/**
 * Read-only preflight: refuse BEFORE any runtime mutation when the existing
 * declaration points somewhere else (or cannot be trusted). This is the check
 * that keeps an install from "succeeding" while pd-recall serves a different
 * workspace.
 */
export function assertOpenClawWorkspaceDeclarationCompatible(workspaceDir: string): void {
  throwOnIncompatibleDeclaration(inspectOpenClawWorkspaceDeclaration(workspaceDir), workspaceDir);
}

export interface OpenClawWorkspaceDeclarationWriteResult {
  readonly configPath: string;
  readonly action: 'created' | 'unchanged';
}

/**
 * Ensure the OpenClaw plugin can locate the governance workspace through the
 * file declaration. Idempotent: a compatible existing declaration is left
 * byte-identical (no rewrite, no installedAt churn). A conflicting/invalid one
 * fails loud and is never overwritten.
 */
export async function ensureOpenClawWorkspaceDeclaration(
  workspaceDir: string,
  channels: string[],
): Promise<OpenClawWorkspaceDeclarationWriteResult> {
  // Defense in depth: the same refusal the install entry makes, kept here
  // because this is the only writer of the pointer the plugin reads on every
  // hook, and other callers reach it without passing through install().
  assertUsableWorkspaceDir(workspaceDir);

  const inspection = inspectOpenClawWorkspaceDeclaration(workspaceDir);
  throwOnIncompatibleDeclaration(inspection, workspaceDir);
  if (inspection.state === 'compatible') {
    return { configPath: inspection.configPath, action: 'unchanged' };
  }

  const resolvedWorkspace = path.resolve(workspaceDir);
  const config: Record<string, unknown> = {
    workspace: resolvedWorkspace,
    state: path.join(resolvedWorkspace, '.state'),
    channels,
    installedAt: new Date().toISOString(),
    mvpFirst: true,
  };

  await fse.ensureDir(path.dirname(inspection.configPath));
  await fse.writeJson(inspection.configPath, config, { spaces: 2 });
  return { configPath: inspection.configPath, action: 'created' };
}
