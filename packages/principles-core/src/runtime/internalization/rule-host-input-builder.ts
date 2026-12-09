/**
 * Rule Host Input Builder — Pure action snapshot construction (PRI-439 Phase 3)
 *
 * PURPOSE: Provide a single pure function that both Golden Trace replay and
 * the production OpenClaw Gate use to construct the `action` field of
 * RuleHostInput. This eliminates the divergence where Golden Trace produced
 * `normalizedPath: null` while production produced a non-null string.
 *
 * ARCHITECTURE: Pure logic — no node:path, no node:fs, no platform-dependent
 * APIs. Path normalization is implemented via manual string operations,
 * following the pattern established in correction-proposal.ts.
 *
 * The 6 path types handled:
 *   1. Absolute POSIX  (/project/src/index.ts, /project)
 *   2. Absolute Windows (D:\project\src\index.ts, D:\project)
 *   3. Relative bare    (src/index.ts, /project)
 *   4. Relative ./      (./src/index.ts, /project)
 *   5. Relative ../     (../src/index.ts, /project) — escapes project
 *   6. Empty/null       (null / '' / undefined, /project)
 */

import { identifyRecoveryControl } from './bash-risk.js';
import { classifyCommand } from './command-class.js';
import type { RuleHostInput } from './rule-host-contracts.js';
import type { CanonicalKind, RuleContextV2, RuleTargetEvidence } from './rule-context-v2.js';
import { toPolicyPathKey } from './rule-policy/rule-policy-paths.js';
import type { WritePayloadFormat } from './tool-semantic-registry.js';

// ── Path normalization (pure, no node:path) ─────────────────────────────────

interface ParsedPathRoot {
  kind: 'posix' | 'drive' | 'unc' | 'relative' | 'drive-relative';
  root: string;
  segments: string[];
}

function resolveSegments(path: string, preserveLeadingParents = false): string[] {
  const result: string[] = [];
  for (const segment of path.split('/').filter((value) => value.length > 0)) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (result.length > 0 && result[result.length - 1] !== '..') result.pop();
      else if (preserveLeadingParents) result.push('..');
    } else {
      result.push(segment);
    }
  }
  return result;
}

function parsePathRoot(path: string): ParsedPathRoot {
  const drive = /^([a-zA-Z]):(?:\/|$)/.exec(path);
  if (drive) {
    return {
      kind: 'drive',
      root: `drive:${(drive[1] ?? '').toUpperCase()}`,
      segments: resolveSegments(path.slice(2)),
    };
  }

  if (/^[a-zA-Z]:/.test(path)) {
    return { kind: 'drive-relative', root: path.slice(0, 2).toUpperCase(), segments: [] };
  }

  if (/^\/\/[^/]+(?:\/|$)/.test(path)) {
    const rawSegments = path.slice(2).split('/').filter((segment) => segment.length > 0);
    const server = rawSegments[0] ?? '';
    const share = rawSegments[1] ?? '';
    return {
      kind: 'unc',
      root: `unc:${server}/${share}`,
      segments: resolveSegments(rawSegments.slice(2).join('/')),
    };
  }

  if (path.startsWith('/')) {
    return { kind: 'posix', root: 'posix:/', segments: resolveSegments(path) };
  }

  return { kind: 'relative', root: '', segments: resolveSegments(path, true) };
}

function isSegmentPrefix(path: string[], project: string[], caseInsensitive: boolean): boolean {
  if (path.length < project.length) return false;
  return project.every((segment, index) => {
    const candidate = path[index] ?? '';
    return caseInsensitive
      ? candidate.toLowerCase() === segment.toLowerCase()
      : candidate === segment;
  });
}

function relativeSegments(from: string[], to: string[], caseInsensitive: boolean): string {
  let commonLength = 0;
  while (commonLength < from.length && commonLength < to.length) {
    const left = from[commonLength] ?? '';
    const right = to[commonLength] ?? '';
    const equal = caseInsensitive
      ? left.toLowerCase() === right.toLowerCase()
      : left === right;
    if (!equal) break;
    commonLength++;
  }
  const parts = [
    ...Array.from({ length: from.length - commonLength }, () => '..'),
    ...to.slice(commonLength),
  ];
  return parts.join('/') || '.';
}

function renderUnc(path: ParsedPathRoot): string {
  const [server, share] = path.root.slice('unc:'.length).split('/');
  const tail = path.segments.join('/');
  return `//${server ?? ''}/${share ?? ''}${tail ? `/${tail}` : ''}`;
}

function normalizeAbsoluteOrRelative(
  file: ParsedPathRoot,
  project: ParsedPathRoot,
  originalFile: string,
): string {
  if (file.kind === 'drive-relative') return originalFile;
  if (file.kind === 'unc' && file.root.endsWith('/')) return originalFile;

  if (file.kind !== 'relative') {
    const sameRoot = file.kind === project.kind && (
      file.kind === 'unc'
        ? file.root.toLowerCase() === project.root.toLowerCase()
        : file.root === project.root
    );
    if (!sameRoot) return file.kind === 'unc' ? renderUnc(file) : originalFile;
    if (!isSegmentPrefix(file.segments, project.segments, file.kind === 'drive' || file.kind === 'unc')) {
      return file.kind === 'unc' ? renderUnc(file) : originalFile;
    }
    return file.segments.slice(project.segments.length).join('/') || '.';
  }

  const resolved = [...project.segments];
  for (const segment of originalFile.split('/').filter((value) => value.length > 0)) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') resolved.pop();
      else if (project.kind === 'relative') resolved.push('..');
    } else {
      resolved.push(segment);
    }
  }

  const caseInsensitive = project.kind === 'drive' || project.kind === 'unc';
  if (isSegmentPrefix(resolved, project.segments, caseInsensitive)) {
    return resolved.slice(project.segments.length).join('/') || '.';
  }

  return relativeSegments(project.segments, resolved, caseInsensitive);
}

/**
 * Normalize a file path to a project-relative POSIX-style path.
 *
 * Returns '' for empty/null/undefined input.
 * Returns the normalized original path when it cannot be proven to belong to
 * the project directory. This is a lexical check only; it does not resolve
 * symlinks or other filesystem aliases.
 *
 * This function is deterministic — the same inputs produce the same output
 * regardless of the host platform.
 */
export function normalizePathPure(filePath: string | null | undefined, projectDir: string): string {
  if (!filePath || typeof filePath !== 'string') return '';

  const normalizedFile = filePath.replace(/\\/g, '/');
  const normalizedProject = projectDir.replace(/\\/g, '/');

  // Synthetic paths are labels, not filesystem paths.
  if (normalizedFile.startsWith('<tool:') && normalizedFile.endsWith('>')) return normalizedFile;

  let fileRoot = parsePathRoot(normalizedFile);
  const projectRoot = parsePathRoot(normalizedProject);

  // Preserve the established Windows-to-WSL mapping when only the file path
  // has a drive root. It remains external unless the POSIX workspace is under
  // the corresponding /mnt/<drive> path.
  if (fileRoot.kind === 'drive' && projectRoot.kind !== 'drive' && projectRoot.kind !== 'unc') {
    const driveLetter = fileRoot.root.slice(-1).toLowerCase();
    const wslPath = `/mnt/${driveLetter}/${fileRoot.segments.join('/')}`;
    fileRoot = parsePathRoot(wslPath);
    return normalizeAbsoluteOrRelative(fileRoot, projectRoot, wslPath);
  }

  return normalizeAbsoluteOrRelative(fileRoot, projectRoot, normalizedFile);
}

/**
 * The existing RuleCode risk fact for well-known POSIX system configuration
 * paths. The input must be the shared builder's normalizedPath so sandbox and
 * live evaluation classify the same action snapshot. This is lexical only.
 */
export function isSensitiveSystemPath(normalizedPath: string | null | undefined): boolean {
  if (typeof normalizedPath !== 'string' || normalizedPath.length === 0) return false;
  const parsed = parsePathRoot(normalizedPath.replace(/\\/g, '/'));
  return parsed.kind === 'posix' && parsed.segments[0]?.toLowerCase() === 'etc';
}

// ── File path extraction from tool params ────────────────────────────────────

const MAX_FILE_HEADER_PATCH_BYTES = 1024 * 1024;
const PATCH_FILE_TARGET_LINE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move (?:from|to): (.+)$/;

/** UTF-8 size predicate with an early exit; avoids copying attacker-controlled payload text merely to bound it. */
function exceedsUtf8ByteLimit(value: string, limit: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}

/**
 * Extract the lexical file targets declared by a `*** Begin Patch` payload.
 *
 * This is the shared host parameter projection for the ADR-0030
 * `file-header-patch` write encoding. Native Codex sends the body under
 * `command`; older/embedded callers use `input` or `patch`. The helper returns
 * the header paths in payload order without resolving or normalizing them:
 * production callers own workspace resolution, while replay/template callers
 * may need the lexical Owner-example target. `undefined` means the payload is
 * absent, oversized, malformed, or declares no usable target — never a guess
 * and never a silent first-target fallback for an unreadable body.
 *
 * This projection is deliberately separate from `buildRuleHostAction`'s
 * current-action `normalizedPath` semantics: a multi-file patch has no single
 * trustworthy resource identity and remains `<tool:...>` there. Consumers may
 * use a single extracted header only when their own contract requires one
 * target and can prove that exactly one header exists.
 */
export function extractFileHeaderPatchTargets(params: Record<string, unknown>): readonly string[] | undefined {
  const patch = typeof params.patch === 'string'
    ? params.patch
    : typeof params.input === 'string'
      ? params.input
      : typeof params.command === 'string' ? params.command : null;
  if (patch === null || exceedsUtf8ByteLimit(patch, MAX_FILE_HEADER_PATCH_BYTES)) return undefined;
  const targets: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = PATCH_FILE_TARGET_LINE.exec(line);
    if (!match) continue;
    const value = (match[1] ?? match[2] ?? '').trim();
    if (value.length === 0 || value.includes('\0')) return undefined;
    targets.push(value);
  }
  return targets.length > 0 ? targets : undefined;
}

export interface ExtractFilePathOptions {
  /** Whether the tool is a write/edit tool (triggers synthetic <tool:...> path). */
  isWriteTool?: boolean;
  /** Whether the tool is a bash tool (triggers command mutation regex). */
  isBashTool?: boolean;
  /** The tool name (used for synthetic path generation). */
  toolName?: string;
  /**
   * PRI-634-F: canonical kind from the ToolSemanticRegistry. When provided it
   * is the SOLE authority for extraction hints (execute→isBashTool,
   * write→isWriteTool) so extraction behavior is a pure function of
   * (toolName, params, projectDir, registry) — identical in replay and
   * production. Explicit isBashTool/isWriteTool hints are only consulted when
   * no canonicalKind is supplied (callers with no registry): letting a coarse
   * host Set override the registry made production disagree with replay (B2).
   */
  canonicalKind?: CanonicalKind;
  /** Absolute pd binaries the host/installer has already resolved as trusted recovery-entry shims. */
  trustedPdBinaries?: readonly string[];
}

interface ExtractedFilePathInput {
  value: string | null;
  /** False only when the extractor returns a whole command, not a path. */
  isPath: boolean;
  evidence: RuleTargetEvidence;
}

function extractFilePathInput(
  params: Record<string, unknown>,
  options: ExtractFilePathOptions,
): ExtractedFilePathInput {
  // 1. Direct path-like params. The established contract is explicit priority
  // order (file_path → path → file → target), so multiple string keys are not
  // an unresolved conflict. Malformed non-string values must not end lookup:
  // the legacy extractor fell through to later keys and the bash branch. If no
  // concrete fallback exists, their presence still makes target evidence
  // unproven rather than a clean no-target.
  let malformedDirectPathSeen = false;
  for (const key of ['file_path', 'path', 'file', 'target']) {
    if (!Object.hasOwn(params, key)) continue;
    const candidate = params[key];
    if (typeof candidate === 'string' && candidate.length > 0) {
      return { value: candidate, isPath: true, evidence: 'structured_path' };
    }
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      malformedDirectPathSeen = true;
    }
  }

  // 2. Bash command mutation regex. A regex hit is a heuristic candidate, not
  // positive resource evidence; the whole-command fallback is opaque text.
  if (options.isBashTool) {
    const command = String(params.command || params.args || '');
    if (command) {
      const mutationMatch =
        /(?:>|>>|sed\s+-i|rm|mv|mkdir|touch|cp)\s+(?:-[a-zA-Z]+\s+)*([^\s;&|<>]+)/.exec(command);
      if (mutationMatch && mutationMatch[1]) {
        return { value: mutationMatch[1], isPath: true, evidence: 'heuristic_path' };
      }
      return { value: command, isPath: false, evidence: 'opaque_command' };
    }
  }

  // 3. Synthetic label for pathless write tools. It remains a compatibility
  // display label but is explicitly not comparable resource evidence. A malformed
  // direct-path param degrades the provenance further: the synthetic label is
  // only a fallback display value, not proof that the tool had no intended file.
  if (options.isWriteTool && options.toolName) {
    return {
      value: `<tool:${options.toolName}>`,
      isPath: true,
      evidence: malformedDirectPathSeen ? 'unproven' : 'synthetic_tool_label',
    };
  }

  return { value: null, isPath: true, evidence: malformedDirectPathSeen ? 'unproven' : 'no_target' };
}

/**
 * Extract the file path from tool call params, using the same heuristic
 * as the production OpenClaw Gate (gate.ts).
 *
 * Extraction order:
 *   1. params.file_path || params.path || params.file || params.target
 *   2. Bash command mutation regex (for bash tools without a file_path)
 *   3. Synthetic <tool:${toolName}> (for write tools without any path)
 *
 * Returns null if no path can be extracted.
 */
export function extractFilePathFromParams(
  params: Record<string, unknown>,
  options: ExtractFilePathOptions = {},
): string | null {
  return extractFilePathInput(params, options).value;
}

// ── Action snapshot builder ──────────────────────────────────────────────────

export interface BuildRuleHostActionOptions extends ExtractFilePathOptions {
  /**
   * Host-declared write payload format of the tool (registry
   * `resolveWritePayloadFormat`). `'file-header-patch'` makes `targetPaths`
   * come from every patch file header; absent means a single-file write tool.
   */
  writePayloadFormat?: WritePayloadFormat;
  /** Platform used for policy path keys; defaults to `process.platform`. */
  platform?: string;
  /**
   * Absolute path of the installed `pd` shim, already resolved by the host
   * (never taken from tool params). A command whose executable is exactly that
   * path is recognised as a `pd mode` / `pd activation` recovery control. Absent —
   * or a bare `pd` on the command line — recognises nothing: the shell resolves a
   * bare word, which may be a same-named script.
   */
  trustedPdBinaries?: readonly string[];
}

/**
 * Policy key of one raw write target, or null when the target cannot be proven
 * to be a file inside `projectDir`: synthetic/redacted labels, drive-relative
 * paths, anything resolving outside the project, and the project root itself.
 */
function provablePolicyKey(target: string, projectDir: string, platform: string): string | null {
  if (target.length === 0 || target.includes('\0')) return null;
  if (target.startsWith('<') && target.endsWith('>')) return null;
  if (/^[A-Za-z]:(?![\\/])/.test(target)) return null;
  const absolute = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(target);
  const key = toPolicyPathKey(absolute ? target : `${projectDir}/${target}`, projectDir, platform);
  return key === null || key === '' ? null : key;
}

/**
 * Complete write-target set as policy keys, or undefined when ANY target is
 * unproven. All-or-nothing on purpose: a partial list would let a rule treat
 * an unproven target as exempt.
 */
interface TargetPathsInput {
  params: Record<string, unknown>;
  rawTarget: string | null;
  evidence: RuleTargetEvidence;
  projectDir: string;
  platform: string;
  payloadFormat: WritePayloadFormat | undefined;
}

function resolveTargetPaths(input: TargetPathsInput): readonly string[] | undefined {
  const { params, rawTarget, evidence, projectDir, platform, payloadFormat } = input;
  let rawTargets: readonly string[];
  if (payloadFormat === 'file-header-patch') {
    const headers = extractFileHeaderPatchTargets(params);
    if (headers === undefined) return undefined;
    rawTargets = headers;
  } else {
    if (evidence !== 'structured_path' || rawTarget === null) return undefined;
    rawTargets = [rawTarget];
  }
  const keys: string[] = [];
  for (const target of rawTargets) {
    const key = provablePolicyKey(target, projectDir, platform);
    if (key === null) return undefined;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * PRI-634-F Phase 2: derive extraction hints from a canonical kind.
 * execute → bash-tool extraction; write → write-tool synthetic path; all
 * other kinds → no tool-specific extraction. Pure, total.
 */
export function deriveToolHintsFromCanonicalKind(
  canonicalKind: CanonicalKind,
): { isBashTool: boolean; isWriteTool: boolean } {
  return {
    isBashTool: canonicalKind === 'execute',
    isWriteTool: canonicalKind === 'write',
  };
}

/**
 * PRI-1184 / F3': the RuleHost gate evaluates only the write, execute and
 * agent families. Read/search and every other canonical kind are allowed
 * without touching the RuleCode engine.
 *
 * This predicate is the single semantic authority for that routing contract.
 * It mirrors the OpenClaw host declaration (`OPENCLAW_TOOL_SEMANTIC_MAPPINGS`)
 * and `validateRuleReliability`, both of which already treat read/search names
 * as non-dispatchable. Do not replace it with a tool-name allowlist.
 *
 * Deliberately NOT re-exported from the runtime/internalization barrels: the
 * frozen barrel surface (PRI-775) exists to stop ghost exports, and the only
 * consumer is the production gate, which imports it from this deep path
 * alongside `isSensitiveSystemPath`.
 */
export function isRuleHostEvaluableKind(canonicalKind: CanonicalKind): boolean {
  return canonicalKind === 'write' || canonicalKind === 'execute' || canonicalKind === 'agent';
}

/**
 * PRI-1208 Stage 2: the ONE RuleHostInput assembly contract.
 *
 * The runtime gate and Golden Trace replay previously each assembled the
 * non-action fields by hand. That let a rule read a different
 * `workspace.isRiskPath` in validation than at enforcement. This builder is
 * the single derivation point; callers still own the explicit policy values
 * (`epTier`, `bashRisk`, `estimatedLineChanges`) so no host default is
 * silently changed here.
 */
// Intentionally NOT exported: no package imports this type (callers pass
// object literals). Exporting it would add a public symbol with no consumer,
// which the core export-surface gate rejects.
interface RuleHostInputDraft {
  action: RuleHostInput['action'];
  sessionId?: string;
  epTier: number;
  bashRisk: RuleHostInput['derived']['bashRisk'];
  estimatedLineChanges: number;
  context?: RuleContextV2;
}

export function buildRuleHostInput(draft: RuleHostInputDraft): RuleHostInput {
  return {
    action: draft.action,
    workspace: { isRiskPath: isSensitiveSystemPath(draft.action.normalizedPath) },
    session: { sessionId: draft.sessionId },
    evolution: { epTier: draft.epTier },
    derived: {
      estimatedLineChanges: draft.estimatedLineChanges,
      bashRisk: draft.bashRisk,
    },
    ...(draft.context !== undefined ? { context: draft.context } : {}),
  };
}

function withDerivedHints(options: BuildRuleHostActionOptions): BuildRuleHostActionOptions {
  if (options.canonicalKind === undefined) return options;
  // B2: the registry kind is the single authority. An explicit hint is the
  // coarse host-Set classification ("does this enter the gate at all"); when
  // both are present the registry wins, otherwise production would extract a
  // different path than replay resolves from the same event.
  const derived = deriveToolHintsFromCanonicalKind(options.canonicalKind);
  return {
    ...options,
    isBashTool: derived.isBashTool,
    isWriteTool: derived.isWriteTool,
  };
}

/**
 * Build the `action` field of RuleHostInput — the unified snapshot used by
 * both Golden Trace replay and the production OpenClaw Gate.
 *
 * This function combines file path extraction + path normalization into a
 * single pure call, ensuring both paths produce the same `normalizedPath`.
 * When `options.canonicalKind` is provided it is echoed onto the action
 * snapshot and drives hint derivation (see ExtractFilePathOptions).
 */
// eslint-disable-next-line @typescript-eslint/max-params
export function buildRuleHostAction(
  toolName: string,
  params: Record<string, unknown>,
  projectDir: string,
  options: BuildRuleHostActionOptions = {},
): RuleHostInput['action'] {
  const effectiveOptions = withDerivedHints(options);
  const extractedPath = extractFilePathInput(params, { ...effectiveOptions, toolName });
  const normalizedPath = extractedPath.isPath
    ? normalizePathPure(extractedPath.value, projectDir)
    : extractedPath.value;
  const command = params.command ?? params.args;
  const recoveryControl = effectiveOptions.isBashTool && typeof command === 'string'
    // trustedPdBinaries is host/installer evidence: bare `pd` deliberately stays unmarked.
    ? identifyRecoveryControl(command, effectiveOptions.trustedPdBinaries)
    : undefined;
  // Requirement 7.7: write-target and command-class evidence. Conditional spreads
  // keep every call that needs neither field byte-identical to before.
  const targetPaths = effectiveOptions.isWriteTool
    ? resolveTargetPaths({
      params,
      rawTarget: extractedPath.value,
      evidence: extractedPath.evidence,
      projectDir,
      platform: effectiveOptions.platform ?? process.platform,
      payloadFormat: effectiveOptions.writePayloadFormat,
    })
    : undefined;
  const classification = effectiveOptions.isBashTool && typeof command === 'string'
    ? classifyCommand(command)
    : undefined;
  // Discriminated-union narrowing on a closed internal type, not untrusted-key membership.
  // eslint-disable-next-line no-restricted-syntax
  const commandClasses = classification !== undefined && 'classes' in classification
    ? classification.classes
    : undefined;
  return {
    toolName,
    normalizedPath,
    targetEvidence: extractedPath.evidence,
    ...(recoveryControl ? { recoveryControl } : {}),
    ...(targetPaths !== undefined ? { targetPaths } : {}),
    ...(commandClasses !== undefined ? { commandClasses } : {}),
    paramsSummary: { ...params },
    ...(effectiveOptions.canonicalKind !== undefined
      ? { canonicalKind: effectiveOptions.canonicalKind }
      : {}),
  };
}
