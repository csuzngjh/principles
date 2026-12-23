import {
  readPromptActivationCandidates,
  type PromptActivationCandidates,
} from './active-principle-prompt.js';
import type { ActivatedPrinciple } from '@principles/core/runtime';

export type AdaptivePrincipleReader = (input: { workspaceDir: string }) => Promise<PromptActivationCandidates>;

/**
 * F3 remediation (PR #3242 review): the three revalidation endings are distinct
 * facts. `invalid` folds revocation, revision, ambiguity and aborted reads;
 * `low_risk_unqualified` names ONLY the lost `risk_level='low'` + named-approver
 * qualification that gates an automatic rotation swap, so a risk upgrade is
 * never reported as ordinary content drift (rc-9).
 */
export type AdaptiveRevalidationOutcome = 'valid' | 'invalid' | 'low_risk_unqualified';

/**
 * Rechecks the rendered principle's identity, body, and authorization at the
 * adaptive-intervention return boundary. A full artifact digest is required;
 * legacy snapshots without it cannot certify a stable artifact revision.
 */
async function revalidateOutcome(
  input: { workspaceDir: string; expected: ActivatedPrinciple & {requireLowRisk?: boolean}; signal: AbortSignal },
  reader: AdaptivePrincipleReader,
): Promise<AdaptiveRevalidationOutcome> {
  const { workspaceDir, expected, signal } = input;
  if (signal.aborted || !expected.artifactContentSha256 || !/^[a-f0-9]{64}$/.test(expected.artifactContentSha256)) return 'invalid';

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  try {
    const result = await Promise.race([reader({ workspaceDir }), aborted]);
    if (!result || signal.aborted || result.aborted || result.warnings.length > 0) return 'invalid';

    const matches = result.principles.filter((candidate) =>
      candidate.artifactId === expected.artifactId && candidate.activationId === expected.activationId,
    );
    if (matches.length !== 1) return 'invalid';
    const [current] = matches;
    if (!current) return 'invalid';

    // Duplicate principle identity is ambiguous even if one activation pair matches.
    if (result.principles.filter((candidate) => candidate.principleId === expected.principleId).length !== 1) return 'invalid';
    const unchanged = current.principleId === expected.principleId
      && current.artifactContentSha256 === expected.artifactContentSha256
      && current.text === expected.text
      && current.authority === expected.authority
      && current.approvedBy === expected.approvedBy;
    if (!unchanged) return 'invalid';
    // The automatic rotation grant is positive evidence only. A lost low-risk
    // approval (e.g. risk_level raised after packing) is its own ending: the
    // caller must be able to tell a risk upgrade apart from content drift.
    if (expected.requireLowRisk === true && result.lowRiskArtifactIds?.has(expected.artifactId) !== true) {
      return 'low_risk_unqualified';
    }
    return 'valid';
  } catch {
    return 'invalid';
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Bind a test or host-specific reader while keeping the production call signature minimal. */
export function createAdaptivePrincipleRevalidator(
  reader: AdaptivePrincipleReader,
): (workspaceDir: string, expected: ActivatedPrinciple, signal: AbortSignal) => Promise<boolean> {
  return async (workspaceDir: string, expected: ActivatedPrinciple, signal: AbortSignal): Promise<boolean> =>
    (await revalidateOutcome({ workspaceDir, expected, signal }, reader)) === 'valid';
}

export function revalidateAdaptivePrinciple(
  workspaceDir: string,
  expected: ActivatedPrinciple & {requireLowRisk?: boolean},
  signal: AbortSignal,
): Promise<AdaptiveRevalidationOutcome> {
  const readWithAuthority: AdaptivePrincipleReader = ({ workspaceDir: currentWorkspaceDir }) =>
    readPromptActivationCandidates({ workspaceDir: currentWorkspaceDir, includeAuthority: true, noBusyWait: true });
  return revalidateOutcome({ workspaceDir, expected, signal }, readWithAuthority);
}
