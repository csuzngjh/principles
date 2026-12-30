/**
 * Supported Codex ingestion version contract (Codex Governance Closure
 * Slice A; ADR-0020 §11.2 + G1 probe report §9).
 *
 * The G1 contract baseline is: minimum supported Codex 0.148.0, verified
 * on-device at 0.150.1, re-verified at 0.162.1 (PRI-953, 2026-10-13), and
 * re-verified again at 0.167.0-alpha.4.1 (2026-11-13): the installed adapter
 * decoded a real 4.4 MB rollout transcript (48 observations, including
 * assistant turns) and a real Stop payload from that device, and the
 * sanitized capture is pinned as
 * tests/fixtures/g1-contract/transcripts/v0.167.0-alpha.4.1-tool-final-turn.jsonl.
 * The transcript itself carries `session_meta.payload.cli_version`, which is
 * the version signal available inside a hook subprocess (hook payloads carry
 * no version field — G1 fixture contract).
 *
 * Version comparison is on the core `MAJOR.MINOR.PATCH` triplet only:
 * prerelease/build suffixes describe a distribution channel, not a different
 * record contract, and the contract itself is pinned by the fixture probe.
 * An unknown or malformed version must never silently guess record fields.
 * Adopting a newer Codex version requires re-running the contract probe and
 * refreshing the fixtures (G1 report §9 drift-detection boundary).
 */

export const CODEX_INGESTION_MIN_VERSION = '0.148.0';
export const CODEX_INGESTION_VERIFIED_VERSION = '0.167.0';

export type CodexVersionClassification =
  | { status: 'supported' }
  | { status: 'unsupported_below'; reason: 'unsupported_codex_version' }
  | { status: 'unverified_above'; reason: 'codex_version_unverified' }
  | { status: 'unknown'; reason: 'codex_version_unverified' };

export const CODEX_VERSION_NEXT_ACTION = 'rerun the Codex contract probe / update supported fixtures (docs/architecture/CODEX_G1_CONTRACT_PROBE_REPORT.md §9)';

interface Semver { major: number; minor: number; patch: number }

/** `1.2.3`, optional `-prerelease` / `+build`; anything else is not a version signal we trust. */
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(value: string): Semver | null {
  const match = SEMVER_PATTERN.exec(value.trim());
  if (match === null) return null;
  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Codex builds ABOVE the contiguous baseline. Each entry was verified on a
 * real device rollout before being listed — never a range guess:
 *
 * - `0.178.0-alpha.5`, `0.179.0-alpha.5.1` — Windows desktop probe, 2026-12-21.
 * - `0.180.0-alpha.5`, `0.180.0-alpha.5.1` — Windows desktop probe, 2026-12-28
 *   (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.2). The governance channels
 *   are byte-shape identical to 0.178.0-alpha.5: `event_msg item_completed`
 *   `UserMessage` (`client_id,content,id,type`), `AgentMessage`
 *   (`content,id,phase,type`) and `CommandExecution` (`exec-<uuid>` ids = the
 *   hook `tool_use_id` space). What changed is model-level only: shell calls
 *   arrive as `custom_tool_call name="exec"` (was `function_call
 *   exec_command`) and a new top-level `token_usage_record` appears; neither
 *   carries governance evidence and the decoder handles both. Sanitized
 *   capture: tests/fixtures/g1-contract/transcripts/v0.180.0-alpha.5.1-visible.jsonl.
 * - Stable CLI 0.180.0, four isolated Windows transcripts, 2026-12-30:
 *   item_completed UserMessage and phase-less AgentMessage, optional
 *   Reasoning and CommandExecution records. Transcript scope only.
 */
const PROBED_BUILDS = ['0.178.0-alpha.5', '0.179.0-alpha.5.1', '0.180.0-alpha.5', '0.180.0-alpha.5.1', '0.180.0'] as const;

export function classifyCodexVersion(cliVersion: string | null | undefined): CodexVersionClassification {
  if (typeof cliVersion !== 'string' || cliVersion.trim().length === 0) {
    return { status: 'unknown', reason: 'codex_version_unverified' };
  }
  if ((PROBED_BUILDS as readonly string[]).includes(cliVersion)) return { status: 'supported' };
  const version = parseSemver(cliVersion);
  const min = parseSemver(CODEX_INGESTION_MIN_VERSION);
  const verified = parseSemver(CODEX_INGESTION_VERIFIED_VERSION);
  if (!version || !min || !verified) return { status: 'unknown', reason: 'codex_version_unverified' };
  if (compareSemver(version, min) < 0) return { status: 'unsupported_below', reason: 'unsupported_codex_version' };
  if (compareSemver(version, verified) > 0) return { status: 'unverified_above', reason: 'codex_version_unverified' };
  return { status: 'supported' };
}
