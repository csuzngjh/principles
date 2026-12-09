/**
 * Installer-owned pd shim resolution for recovery-control recognition.
 *
 * The shell command text is untrusted agent input. A bare `pd` word can be
 * redirected by the agent's own filesystem/PATH manipulation, so it is never
 * treated as the recovery entry. Only the exact absolute shim owned by the
 * installer may be marked as trusted; when that shim cannot be proven to
 * exist, no trusted binary is returned and recovery commands fail closed.
 *
 * This module answers ONE question — which absolute shim may be trusted? — and
 * never spells shell text. When no shim is proven the gate prints no recovery
 * command at all; it used to print bare `pd`, which its own recogniser refused.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolvePdHome } from '@principles/install-layout';

export interface TrustedPdBinaryResolution {
  /** Absolute shim paths that may be trusted by `identifyRecoveryControl`. Empty when the shim is unproven. */
  readonly trusted: readonly string[];
  readonly source: 'installed_runtime' | 'path_lookup';
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(reason: string): TrustedPdBinaryResolution {
  return { trusted: [], source: 'path_lookup', reason };
}

/** Resolve the installer-owned pd shim read-only; never create or modify anything under the install directory. */
export function resolveTrustedPdBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): TrustedPdBinaryResolution {
  const home = resolvePdHome({ env });
  if (!home.ok) return unavailable(`pd_home_unresolved: ${home.reason}`);
  const shim = path.resolve(home.runtimeDir, 'bin', platform === 'win32' ? 'pd.cmd' : 'pd');
  try {
    if (!fs.statSync(shim).isFile()) return unavailable(`shim_not_found: ${shim} is not a file`);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'unreadable';
    return unavailable(`shim_not_found: ${shim} (${code})`);
  }
  // The raw absolute path: how a path is written into a command is owned by core's
  // recovery-command renderer, the same code that reads it back (RulePolicy audit R1).
  return { trusted: [shim], source: 'installed_runtime' };
}
