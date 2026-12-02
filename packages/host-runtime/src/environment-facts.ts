import { createHash } from 'node:crypto';
import { canonicalStringify } from '@principles/core/runtime';

/** Allow-listed environment facts an adapter can prove for after-tool-call capture. */
export interface AfterToolCallEnvironmentFacts {
  hostVersion?: string | null;
  runtimeVersion?: string | null;
  agentConfigDigest?: string | null;
  modelConfigDigest?: string | null;
  repoCommit?: string | null;
  workspaceStateDigest?: string | null;
  featureFlagsDigest?: string | null;
}

/**
 * Digest one already allow-listed environment fact object. The input is never
 * persisted; only the digest leaves the process. canonicalStringify keeps key
 * order deterministic and marks oversized input explicitly inside the hashed
 * canonical form.
 */
export function digestEnvironmentFact(value: unknown): string {
  const canonical = canonicalStringify(value);
  return `sha256:${createHash('sha256').update(canonical.text, 'utf8').digest('hex')}`;
}

/** Missing facts stay NULL; present facts are represented only by their digest. */
export function environmentFactDigestOrNull(value: unknown): string | null {
  return value === undefined || value === null ? null : digestEnvironmentFact(value);
}
