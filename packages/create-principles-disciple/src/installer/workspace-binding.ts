import { existsSync, readdirSync, realpathSync, statSync, readFileSync, type Stats } from 'fs';
import * as path from 'path';
import { checkOpenClawGateway, type OpenClawGatewayStatus } from '../utils/env.js';
import { getCodexHomeDir, getOpenClawDir, getInstallManifestPath, getPluginExtDir, getHomeDir } from '../mvp-config.js';
import { type HostSelection, type HostTarget } from '../installers/index.js';
import { errnoCode } from '../utils/config-file-io.js';
import { resolvePluginDataRoot } from '../installers/codex-host-installer.js';
import { findForeignWorkspaceOwner, type HostWorkspaceOwnershipOptions } from '../utils/host-workspace-ownership.js';
import { getWorkbuddyWorkspaceDir, readWorkspaceBackgroundOwnership, resolvePdHome, validateMcpBinding, getHostDefaultWorkspaceDirs } from '@principles/install-layout';
import { type ServiceHostBridgeProbes, type ServiceHostSchedulerOutcome } from '../service-host-bridge.js';
import { provisionFreshInstallWorkspace, scanRunningLegacyWorkerProcesses, type LegacyWorkerScan, type OpenClawGatewayQuiesce, type PendingProvisioningMarker } from '../service-host-provisioning.js';
import { shouldProvisionOnInstall, workspaceKey, mergeManifestProvisioningTargets, readManifestWorkspacesForProvisioning } from './manifest-and-hosts.js';
import type { ProvisioningTarget, ServiceHostProvisioningReport } from './manifest-and-hosts.js';
import { installsOpenClaw } from './host-target.js';
import { isUsableWorkspacePointer } from './workspace-paths.js';
import { OPENCLAW_PD_CONFIG_FILENAME, describeError, sameWorkspaceTarget, inspectOpenClawWorkspaceDeclaration } from './workspace-declaration.js';

/**
 * Workspace an UPDATE should install into, given the caller's workspace —
 * resolved FAIL-CLOSED.
 *
 * The caller's workspace is only "the workspace the initiator happens to
 * serve" (the Console can be bound to another host's workspace after the
 * three-host split), never proof of where OpenClaw lives. An update must keep
 * serving the workspace OpenClaw's own records pin:
 *
 *  1. `~/.openclaw/principles-disciple.json` (the declaration the plugin and
 *     pd-recall resolve) — `compatible`/`conflict` both adopt it, but only
 *     after the target is proven to still exist as a directory carrying PD
 *     workspace identity and claimed by no other host. A declaration pointing
 *     at a deleted directory must NOT silently re-initialize an empty
 *     workspace over it.
 *  2. When no declaration exists, only authorities that can PROVE an existing
 *     OpenClaw relationship qualify: the owner-declared env pointers the
 *     plugin itself honors (PD_WORKSPACE_DIR / OPENCLAW_WORKSPACE), the
 *     secondary `~/.principles/principles-disciple.json` declaration, the
 *     OpenClaw default workspace dirs, and `install.json` `workspaces`
 *     entries. Each candidate must exist, carry PD workspace identity, and
 *     be foreign-owned by nobody. Exactly one surviving candidate resolves;
 *     zero or several refuse — the caller's workspace is never the fallback.
 *  3. `invalid`/`unreadable` declarations refuse early rather than letting
 *     install() trip the same refusal after runtime side effects.
 *
 * Non-OpenClaw deployments keep their own resolvers untouched: this function
 * returns the caller's workspace and the host installers (Codex's
 * resolveCodexHostWorkspace/materializeCodexWorkspace, WorkBuddy's own
 * config) decide their targets downstream.
 */
export type UpdateWorkspaceResolution =
  | { readonly kind: 'resolved'; readonly workspaceDir: string; readonly source: UpdateWorkspaceSource }
  | {
      readonly kind: 'unresolved';
      readonly reason:
        | 'pd_home_unresolvable'
        | 'declaration_invalid'
        | 'declaration_unreadable'
        | 'target_missing'
        | 'target_not_directory'
        | 'target_unreadable'
        | 'target_foreign_owned'
        | 'target_no_pd_identity'
        | 'workspace_unresolved';
      readonly detail: string;
      readonly nextAction: string;
    };

export type UpdateWorkspaceSource =
  | 'caller'
  | 'openclaw_declaration'
  | 'pd_workspace_dir_env'
  | 'openclaw_workspace_env'
  | 'secondary_declaration'
  | 'openclaw_default'
  | 'install_manifest';

export interface ResolveUpdateWorkspaceOptions {
  /** `install.json` `workspaces` entries — the installer's own registry record. */
  readonly manifestWorkspaces?: readonly string[];
  /** Injectable env surface for tests; defaults to process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Files/dirs the installer itself materializes inside a workspace root. */
const PD_WORKSPACE_IDENTITY_MARKERS: readonly string[] = [
  'config.yaml',
  '.principles',
  '.pd',
  '.state',
  'AGENTS.md',
  'SOUL.md',
  'USER.md',
];

function hasPdWorkspaceIdentity(dir: string): boolean {
  return PD_WORKSPACE_IDENTITY_MARKERS.some((marker) => existsSync(path.join(dir, marker)));
}

function workspaceDirIdentity(dir: string): string {
  let resolved: string;
  try {
    resolved = realpathSync.native(dir);
  } catch {
    resolved = path.resolve(dir);
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

type UpdateTargetVerdict =
  | { readonly ok: true; readonly dir: string }
  | {
      readonly ok: false;
      readonly reason: 'target_missing' | 'target_not_directory' | 'target_unreadable' | 'target_foreign_owned' | 'target_no_pd_identity';
      readonly detail: string;
    };

/**
 * Prove a candidate update target still names a LIVE OpenClaw PD workspace:
 * it exists as a directory, no other host claims it (defaults, formal
 * declarations, payload bindings — the declaration-aware verdict), and it
 * carries at least one identity marker the installer materialized. Realpath
 * is what the ownership verdict compares on, so a symlinked target is judged
 * by its final identity, never silently allowed.
 */
function validateUpdateWorkspaceTarget(
  dir: string,
  ownership: HostWorkspaceOwnershipOptions,
): UpdateTargetVerdict {
  const resolved = path.resolve(dir);
  let stat: Stats;
  try {
    stat = statSync(resolved);
  } catch (error) {
    const { code } = error as { readonly code?: unknown };
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { ok: false, reason: 'target_missing', detail: `the workspace directory no longer exists: ${resolved}` }
      : { ok: false, reason: 'target_unreadable', detail: `the workspace directory cannot be inspected: ${resolved} (${describeError(error)})` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: 'target_not_directory', detail: `the workspace path exists but is not a directory: ${resolved}` };
  }
  const foreign = findForeignWorkspaceOwner('openclaw', resolved, ownership);
  if (foreign.owners.length > 0) {
    return {
      ok: false,
      reason: 'target_foreign_owned',
      detail: `the workspace is already owned by ${foreign.owners.join('+')} (${foreign.via ?? 'default'} claim): ${resolved}`,
    };
  }
  if (!hasPdWorkspaceIdentity(resolved)) {
    return {
      ok: false,
      reason: 'target_no_pd_identity',
      detail: `the directory exists but carries no PD workspace identity marker (${PD_WORKSPACE_IDENTITY_MARKERS.join('/')}), so the update cannot prove it is still a PD workspace: ${resolved}`,
    };
  }
  return { ok: true, dir: resolved };
}

/** Read the secondary declaration at ~/.principles/principles-disciple.json with the same untrusted-input discipline as the primary. */
function readSecondaryOpenClawDeclaration(homeDir: string): { ok: true; workspace?: string } | { ok: false; detail: string } {
  const configPath = path.join(homeDir, '.principles', OPENCLAW_PD_CONFIG_FILENAME);
  if (!existsSync(configPath)) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    return { ok: false, detail: `secondary declaration ${configPath} is not valid JSON (${describeError(error)})` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, detail: `secondary declaration ${configPath} has no JSON-object root` };
  }
  const declaredRaw = Object.hasOwn(parsed, 'workspace') ? Reflect.get(parsed, 'workspace') : undefined;
  if (typeof declaredRaw !== 'string' || declaredRaw.trim().length === 0 || !isUsableWorkspacePointer(declaredRaw.trim())) {
    return { ok: false, detail: `secondary declaration ${configPath} has no usable absolute "workspace" field` };
  }
  return { ok: true, workspace: declaredRaw.trim() };
}

export type HostWorkspaceBindingSource = 'openclaw_declaration' | 'openclaw_mcp_binding' | 'codex_mcp_binding' | 'workbuddy_governance_dir';

/**
 * What the host itself records about the workspace it is bound to.
 *
 *  - bound         — a readable binding names an existing workspace;
 *  - unbound       — the binding is verifiably ABSENT (safe waiting state);
 *  - unverifiable  — a binding file exists but cannot be trusted (fail closed:
 *                    never rebind on refresh, never flip ownership on resume).
 */
export type HostWorkspaceBinding =
  | { readonly state: 'bound'; readonly workspaceDir: string; readonly source: HostWorkspaceBindingSource }
  | { readonly state: 'unbound'; readonly reason: string }
  | { readonly state: 'unverifiable'; readonly reason: string };

type CodexBindingFileState =
  | { readonly state: 'absent' }
  | { readonly state: 'bound'; readonly workspaceDir: string }
  | { readonly state: 'invalid'; readonly reason: string };

/**
 * Read ONE binding file in the layout the Codex launcher actually writes
 * (PRI-1248): `mcp-binding.json` beside the plugin data root, and as a legacy
 * mirror in the versioned payload. The old implementation scanned
 * `PLUGIN_DATA/runtime/<version>/`, a directory that only holds the runtime
 * dependencies — so a normally bound Codex was reported as "no binding" and a
 * plain `--yes` upgrade skipped its refresh entirely.
 */
function readCodexBindingFile(bindingPath: string): CodexBindingFileState {
  if (!existsSync(bindingPath)) return { state: 'absent' };
  let raw: string;
  try {
    raw = readFileSync(bindingPath, 'utf-8');
  } catch (error) {
    return { state: 'invalid', reason: `binding unreadable at ${bindingPath} (${describeError(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { state: 'invalid', reason: `binding is not valid JSON at ${bindingPath} (${describeError(error)})` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { state: 'invalid', reason: `binding at ${bindingPath} has no JSON-object root` };
  }
  if (Reflect.get(parsed, 'host') !== 'codex') {
    return { state: 'invalid', reason: `binding at ${bindingPath} does not declare host=codex` };
  }
  const workspace = Reflect.get(parsed, 'workspaceDir');
  if (typeof workspace !== 'string' || !isUsableWorkspacePointer(workspace.trim())) {
    return { state: 'invalid', reason: `binding at ${bindingPath} has no usable absolute "workspaceDir"` };
  }
  const resolved = path.resolve(workspace.trim());
  if (!existsSync(resolved)) {
    return { state: 'invalid', reason: `binding at ${bindingPath} names a workspace that does not exist (${resolved})` };
  }
  return { state: 'bound', workspaceDir: resolved };
}

/** Legacy payload-local mirror: `<codexHome>/plugins/cache/<marketplace>/principles-disciple/<version>`. */
function readCodexBindingFromPayloadCache(): CodexBindingFileState {
  const cacheRoot = path.join(getCodexHomeDir(), 'plugins', 'cache');
  let marketplaceDirs: string[];
  try {
    marketplaceDirs = readdirSync(cacheRoot);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { state: 'absent' };
    return { state: 'invalid', reason: `Codex plugin cache is unreadable at ${cacheRoot} (${describeError(error)})` };
  }
  const candidates: { readonly versionDir: string; readonly parts: readonly [number, number, number] }[] = [];
  for (const marketplace of marketplaceDirs) {
    const pluginRoot = path.join(cacheRoot, marketplace, 'principles-disciple');
    let versions: string[];
    try {
      versions = readdirSync(pluginRoot);
    } catch {
      continue;
    }
    for (const version of versions) {
      const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
      if (match === null) continue;
      const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
      if (!parts.every((n) => Number.isFinite(n))) continue;
      candidates.push({ versionDir: path.join(pluginRoot, version), parts });
    }
  }
  candidates.sort((a, b) => (b.parts[0] - a.parts[0]) || (b.parts[1] - a.parts[1]) || (b.parts[2] - a.parts[2]));
  let sawBinding = false;
  let firstInvalid: string | undefined;
  for (const candidate of candidates) {
    const state = readCodexBindingFile(path.join(candidate.versionDir, 'mcp-binding.json'));
    if (state.state === 'absent') continue;
    sawBinding = true;
    if (state.state === 'bound') return state;
    firstInvalid ??= state.reason;
  }
  return sawBinding
    ? { state: 'invalid', reason: firstInvalid ?? 'no readable Codex mcp-binding.json under the plugin cache' }
    : { state: 'absent' };
}

type OpenClawEvidenceState =
  | { readonly state: 'absent' }
  | { readonly state: 'bound'; readonly workspaceDir: string; readonly source: 'openclaw_declaration' | 'openclaw_mcp_binding' }
  | { readonly state: 'unverifiable'; readonly reason: string };

function readOpenClawDeclarationEvidence(): OpenClawEvidenceState {
  // Mirror the host resolver's persistent declaration precedence: the primary
  // declaration wins when usable; the legacy secondary file is consulted only
  // when the primary is absent. PD_WORKSPACE_DIR / OPENCLAW_WORKSPACE are
  // process-environment inputs inside OpenClaw-launched processes, not proof
  // that the installer process's own inherited environment is an OpenClaw
  // binding. A stale lower-priority record must not block migration, but
  // malformed effective evidence is unverifiable.
  const readOne = (configPath: string): OpenClawEvidenceState => {
    if (!existsSync(configPath)) return { state: 'absent' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configPath, 'utf-8'));
    } catch (error) {
      return { state: 'unverifiable', reason: `openclaw declaration unreadable/invalid at ${configPath} (${describeError(error)})` };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { state: 'unverifiable', reason: `openclaw declaration at ${configPath} has no JSON-object root` };
    }
    const declared = Object.hasOwn(parsed, 'workspace') ? Reflect.get(parsed, 'workspace') : undefined;
    if (typeof declared !== 'string' || !isUsableWorkspacePointer(declared.trim())) {
      return { state: 'unverifiable', reason: `openclaw declaration at ${configPath} has no usable absolute "workspace"` };
    }
    return { state: 'bound', workspaceDir: path.resolve(declared.trim()), source: 'openclaw_declaration' };
  };
  const primary = readOne(path.join(getOpenClawDir(), OPENCLAW_PD_CONFIG_FILENAME));
  if (primary.state !== 'absent') return primary;
  return readOne(path.join(getHomeDir(), '.principles', OPENCLAW_PD_CONFIG_FILENAME));
}

function readOpenClawPayloadBindingEvidence(): OpenClawEvidenceState {
  const bindingPath = path.join(getPluginExtDir(), 'mcp-binding.json');
  if (!existsSync(bindingPath)) return { state: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(bindingPath, 'utf-8'));
  } catch (error) {
    return { state: 'unverifiable', reason: `openclaw mcp-binding unreadable/invalid at ${bindingPath} (${describeError(error)})` };
  }
  const verdict = validateMcpBinding(parsed, 'openclaw', process.platform);
  if (!verdict.ok) {
    return { state: 'unverifiable', reason: `openclaw mcp-binding at ${bindingPath} is invalid (${verdict.reason})` };
  }
  const workspaceDir = path.resolve(verdict.binding.workspaceDir.trim());
  if (!existsSync(workspaceDir)) {
    return { state: 'unverifiable', reason: `openclaw mcp-binding at ${bindingPath} names a workspace that does not exist (${workspaceDir})` };
  }
  return { state: 'bound', workspaceDir, source: 'openclaw_mcp_binding' };
}

function readOpenClawWorkspaceBindingEvidence(): HostWorkspaceBinding {
  const declaration = readOpenClawDeclarationEvidence();
  const payload = readOpenClawPayloadBindingEvidence();
  if (declaration.state === 'unverifiable' || payload.state === 'unverifiable') {
    return {
      state: 'unverifiable',
      reason: [declaration, payload]
        .filter((entry): entry is Extract<OpenClawEvidenceState, { state: 'unverifiable' }> => entry.state === 'unverifiable')
        .map((entry) => entry.reason).join('; '),
    };
  }
  if (declaration.state === 'bound') {
    if (payload.state === 'bound' && !sameWorkspaceTarget(payload.workspaceDir, declaration.workspaceDir)) {
      return { state: 'unverifiable', reason: `conflicting OpenClaw workspace evidence: openclaw_declaration=${declaration.workspaceDir}; openclaw_mcp_binding=${payload.workspaceDir}` };
    }
    return { state: 'bound', workspaceDir: declaration.workspaceDir, source: 'openclaw_declaration' };
  }
  if (payload.state === 'bound') {
    // OpenClaw also supports an ENVIRONMENT-only workspace declaration: the
    // Gateway child inherits PD_WORKSPACE_DIR / OPENCLAW_WORKSPACE and its
    // health path then writes this OpenClaw-specific payload binding. The
    // installer's inherited environment is not independently sufficient (it
    // may belong to a Codex-only shell), but an exact env declaration ↔
    // OpenClaw-written binding match is verifiable host evidence. A payload
    // binding with no matching persistent or environment declaration remains
    // orphaned residue and fail-closed.
    const environmentDeclarations = [process.env.OPENCLAW_WORKSPACE, process.env.PD_WORKSPACE_DIR]
      .filter((value): value is string => typeof value === 'string' && isUsableWorkspacePointer(value.trim()))
      .map((value) => path.resolve(value.trim()));
    if (environmentDeclarations.some((workspaceDir) => sameWorkspaceTarget(workspaceDir, payload.workspaceDir))) {
      return { state: 'bound', workspaceDir: payload.workspaceDir, source: 'openclaw_mcp_binding' };
    }
    return { state: 'unverifiable', reason: `openclaw mcp-binding records ${payload.workspaceDir}, but no effective OpenClaw declaration anchors it` };
  }
  return { state: 'unbound', reason: 'OpenClaw declaration and mcp-binding are absent; no workspace is recorded' };
}

function hostDefaultClaimOptions(): { readonly homeDir: string; readonly codexHome: string; readonly openclawHome: string; readonly workbuddyConfigDir: string; readonly platform: string } {
  return {
    homeDir: getHomeDir(),
    codexHome: getCodexHomeDir(),
    openclawHome: getOpenClawDir(),
    workbuddyConfigDir: process.env.WORKBUDDY_CONFIG_DIR ?? path.join(getHomeDir(), '.workbuddy'),
    platform: process.platform,
  };
}

export function legacyLedgerHostDefaultWorkspaces(host: 'codex' | 'openclaw' | 'workbuddy'): readonly string[] {
  return getHostDefaultWorkspaceDirs(host, hostDefaultClaimOptions());
}

/** The workspace a host is ACTUALLY bound to, read from that host's own record. */
export function readHostWorkspaceBinding(host: 'codex' | 'openclaw' | 'workbuddy'): HostWorkspaceBinding {
  if (host === 'workbuddy') {
    return {
      state: 'bound',
      workspaceDir: getWorkbuddyWorkspaceDir(getHomeDir(), process.env.WORKBUDDY_CONFIG_DIR),
      source: 'workbuddy_governance_dir',
    };
  }
  if (host === 'openclaw') {
    return readOpenClawWorkspaceBindingEvidence();
  }

  // Codex: durable binding first, payload-local legacy second — the same
  // authority order the launcher and `pd health` use.
  const pluginDataRoot = resolvePluginDataRoot(getCodexHomeDir(), 'principles');
  const persistentPath = pluginDataRoot === undefined ? undefined : path.join(pluginDataRoot, 'mcp-binding.json');
  const persistent = persistentPath === undefined ? { state: 'absent' as const } : readCodexBindingFile(persistentPath);
  if (persistent.state === 'bound') {
    return { state: 'bound', workspaceDir: persistent.workspaceDir, source: 'codex_mcp_binding' };
  }
  if (persistent.state === 'invalid') return { state: 'unverifiable', reason: persistent.reason };
  const payload = readCodexBindingFromPayloadCache();
  if (payload.state === 'bound') return { state: 'bound', workspaceDir: payload.workspaceDir, source: 'codex_mcp_binding' };
  if (payload.state === 'invalid') return { state: 'unverifiable', reason: payload.reason };
  return { state: 'unbound', reason: 'no Codex mcp-binding.json records an existing workspace' };
}

/** Target-specific OpenClaw claim judgment: explicit evidence plus the host default workspaces. */
function openClawWorkspaceClaimState(workspaceDir: string): 'bound' | 'unbound' | 'unverifiable' {
  let binding: HostWorkspaceBinding;
  try {
    binding = readHostWorkspaceBinding('openclaw');
  } catch {
    return 'unverifiable';
  }
  if (binding.state === 'unverifiable') return 'unverifiable';
  if (binding.state === 'bound' && sameWorkspaceTarget(binding.workspaceDir, workspaceDir)) return 'bound';
  for (const candidate of getHostDefaultWorkspaceDirs('openclaw', hostDefaultClaimOptions())) {
    if (sameWorkspaceTarget(candidate, workspaceDir)) return 'bound';
  }
  return 'unbound';
}

/**
 * PRI-1278 Phase 5 review: a host that is REFRESHED (not explicitly selected)
 * must keep the workspace it is already bound to. Passing this run's target
 * workspace to a Codex plugin rebuild / OpenClaw declaration rewrite silently
 * moved the host to `~/pd-workspace` after a plain `npx create-principles-disciple
 * --yes` upgrade. The recorded binding is the authority; when it cannot be
 * read/validated the refresh is SKIPPED with an actionable warning instead of
 * guessing.
 */
export function resolveExistingHostWorkspaceForRefresh(
  host: 'codex' | 'openclaw' | 'workbuddy',
): { ok: true; workspaceDir: string; source: HostWorkspaceBindingSource } | { ok: false; reason: string; nextAction: string } {
  const binding = readHostWorkspaceBinding(host);
  if (binding.state === 'bound') {
    return { ok: true, workspaceDir: binding.workspaceDir, source: binding.source };
  }
  const nextAction = host === 'codex'
    ? 'Re-run the installer explicitly for Codex with its real workspace: npx create-principles-disciple install --host codex --workspace "<existing workspace>"'
    : host === 'openclaw'
      ? 'Re-run the installer explicitly for OpenClaw with the real workspace: npx create-principles-disciple install --host openclaw --workspace "<existing workspace>"'
      : 'Re-run the installer explicitly for WorkBuddy so it can restore its governance workspace.';
  return { ok: false, reason: binding.reason, nextAction };
}

/**
 * Verify a DEFERRED provisioning target against the host bindings that exist
 * NOW (not the `--host` this resume run happened to omit).
 *
 * - no binding at all          → `none` (a truthful waiting state);
 * - one/more verified bindings → probe the verified host(s) before the flip;
 * - an unreadable binding with
 *   nothing else verifiable    → refuse (never flip from an unverified state).
 */
export function resolveResumeProvisioningHost(
  markerHost: HostSelection,
  workspaceDir: string,
): { ok: true; host: HostSelection } | { ok: false; reason: string; nextAction: string } {
  const candidates = ['openclaw', 'codex', 'workbuddy'] as const;
  const bound: (typeof candidates)[number][] = [];
  const unverifiable: string[] = [];
  for (const host of candidates) {
    if (host === 'openclaw') {
      const claim = openClawWorkspaceClaimState(workspaceDir);
      if (claim === 'unverifiable') {
        unverifiable.push('openclaw: workspace claim evidence could not be verified');
      } else if (claim === 'bound') {
        bound.push(host);
      }
      continue;
    }
    let binding: HostWorkspaceBinding;
    try {
      binding = readHostWorkspaceBinding(host);
    } catch (error) {
      // A host root that cannot even be resolved is unverifiable, not absent.
      unverifiable.push(`${host}: ${describeError(error)}`);
      continue;
    }
    if (binding.state === 'unverifiable') {
      unverifiable.push(`${host}: ${binding.reason}`);
    } else if (binding.state === 'bound' && sameWorkspaceTarget(binding.workspaceDir, workspaceDir)) {
      bound.push(host);
    }
  }
  // Positive evidence for one host is not evidence that another host is
  // absent. Any unverifiable binding evidence keeps the migration fail-closed.
  if (unverifiable.length > 0) {
    return {
      ok: false,
      reason: unverifiable.join('; '),
      nextAction: 'Repair the host binding file(s) so the workspace ownership can be verified, then re-run this install.',
    };
  }
  if (bound.length === 0) {
    if (markerHost !== 'none') {
      return {
        ok: false,
        reason: `pending provisioning evidence names host "${markerHost}", but no current binding for that workspace could be verified`,
        nextAction: 'Repair or re-create the recorded host binding, or explicitly retire the legacy consumer before re-running this install. Absence of a binding is not proof that the recorded consumer is absent.',
      };
    }
    return { ok: true, host: 'none' };
  }
  if (bound.includes('openclaw') && bound.includes('codex')) return { ok: true, host: 'all' };
  if (markerHost !== 'none' && markerHost !== 'all' && bound.includes(markerHost)) {
    return { ok: true, host: markerHost };
  }
  return { ok: true, host: bound[0] ?? 'none' };
}

export interface ServiceHostInstallProvisioningInput {
  readonly pdHome: string;
  readonly freshInstall: boolean;
  readonly consentIntent: string;
  readonly consentSource: string;
  readonly scheduler: ServiceHostSchedulerOutcome;
  readonly runTargets: readonly ProvisioningTarget[];
  readonly pendingEntries: readonly PendingProvisioningMarker[];
  readonly manifestWorkspaces: readonly string[];
  readonly warn: (message: string) => void;
  readonly info?: (message: string) => void;
  /** Test seam for proving every install invocation performs a fresh scan. */
  readonly scanFn?: () => LegacyWorkerScan;
  /** Probe seam forwarded to the real provisioning pipeline. */
  readonly probes?: ServiceHostBridgeProbes;
  /** Installer-scoped proof collected before mutation for OpenClaw migration targets. */
  readonly openClawGatewayQuiesce?: OpenClawGatewayQuiesce;
  /** Production re-probe forwarded to the ownership-CAS boundary. */
  readonly openClawGatewayQuiesceFn?: () => Promise<OpenClawGatewayQuiesce> | OpenClawGatewayQuiesce;
}

/**
 * Production orchestration used by install() after the runtime transaction
 * commits. Existing-install migration candidates come ONLY from authoritative
 * install.json workspaces; pending entries supply per-workspace metadata but
 * never create targets. The heavy safety work remains inside the existing
 * provisioning pipeline (binding gate, scan gate, readiness, CAS, evidence,
 * first run-once).
 */
export async function provisionServiceHostInstallTargets(
  input: ServiceHostInstallProvisioningInput,
): Promise<ServiceHostProvisioningReport | null> {
  const targets = input.freshInstall
    ? input.runTargets
    : mergeManifestProvisioningTargets([], input.manifestWorkspaces);
  const registeredKeys = new Set(input.manifestWorkspaces.map((workspaceDir) => workspaceKey(workspaceDir)));
  const perTarget = [] as NonNullable<ServiceHostProvisioningReport['targets']>[number][];
  const scanFn = input.scanFn ?? scanRunningLegacyWorkerProcesses;
  let legacyWorkerScan: LegacyWorkerScan | undefined;
  for (const target of targets) {
    if (!existsSync(target.workspaceDir)) {
      input.warn(`Service Host provisioning skipped for ${target.workspaceDir}: the directory does not exist.`);
      continue;
    }
    const targetKey = workspaceKey(target.workspaceDir);
    const marker = input.freshInstall
      ? null
      : input.pendingEntries.find((entry) => workspaceKey(entry.workspaceDir) === targetKey) ?? null;
    const ownershipBefore = readWorkspaceBackgroundOwnership({
      manifestPath: getInstallManifestPath(),
      workspaceDir: target.workspaceDir,
    });
    const resume = shouldProvisionOnInstall({
      freshInstall: input.freshInstall,
      consentIntent: input.consentIntent,
      consentSource: input.consentSource,
      schedulerState: input.scheduler.state,
      workspaceRegistered: registeredKeys.has(targetKey),
      alreadyOwned: ownershipBefore.status === 'service_host_owned',
    });
    if (!resume) continue;
    if (!input.freshInstall && legacyWorkerScan === undefined) {
      legacyWorkerScan = scanFn();
      if (!legacyWorkerScan.ok) {
        input.warn(`The legacy worker process scan could not verify quiesce (${legacyWorkerScan.detail ?? 'scan failed'}); ownership hand-over stays pending for this run.`);
      }
    }
    let host: HostSelection = target.host;
    let bindingVerification: { ok: false; reason: string; nextAction: string } | undefined;
    if (!input.freshInstall) {
      const resolution = resolveResumeProvisioningHost(marker?.host ?? target.host, target.workspaceDir);
      if (resolution.ok) {
        ({ host } = resolution);
      } else {
        // A refusal must not erase the very historical evidence that caused it.
        // Manifest targets are host-neutral; writing that neutral default back
        // into pending would let the next retry fall through as `none`.
        host = marker?.host ?? target.host;
        bindingVerification = { ok: false, reason: resolution.reason, nextAction: resolution.nextAction };
      }
    }
    const outcome = await provisionFreshInstallWorkspace({
      pdHome: input.pdHome,
      workspaceDir: target.workspaceDir,
      host,
      scheduler: input.scheduler,
      ...(bindingVerification !== undefined ? { bindingVerification } : {}),
      ...(legacyWorkerScan !== undefined ? { legacyWorkerScan } : {}),
      ...(!input.freshInstall ? { legacyWorkerScanFn: scanFn } : {}),
      ...(!input.freshInstall ? { hostBindingReverification: () => resolveResumeProvisioningHost(marker?.host ?? target.host, target.workspaceDir) } : {}),
      ...(input.probes !== undefined ? { probes: input.probes } : {}),
      requireOpenClawGatewayQuiesce: !input.freshInstall,
      ...(input.openClawGatewayQuiesce !== undefined ? { openClawGatewayQuiesce: input.openClawGatewayQuiesce } : {}),
      ...(input.openClawGatewayQuiesceFn !== undefined ? { openClawGatewayQuiesceFn: input.openClawGatewayQuiesceFn } : {}),
      warn: input.warn,
      ...(input.info !== undefined ? { info: input.info } : {}),
    });
    perTarget.push({ host, workspaceDir: target.workspaceDir, outcome });
  }
  return perTarget.length > 0
    ? {
        targets: perTarget,
        pending: perTarget.some((entry) => entry.outcome.pendingProvisioning === true),
        nextAction: perTarget.map((entry) => entry.outcome.nextAction).join(' | '),
      }
    : null;
}

/**
 * Whether this run's explicit Service Host migration can affect the workspace
 * the OpenClaw declaration binds NOW. `--host` is not evidence on a deferred
 * resume: it may be omitted while install.json still authoritatively names
 * that bound workspace. This predicate is intentionally conservative and only
 * widens the existing gateway pre-flight; it never creates a migration target.
 */
/**
 * Translate a measured negative Gateway state into migration evidence. Only a
 * readable configured port with no listener is positive not-running evidence;
 * missing/unreadable configuration is unknown, never proof of quiescence.
 */
export function openClawGatewayQuiesceFromObservedStatus(
  status: OpenClawGatewayStatus,
  explicitOwnershipMigration: boolean,
): OpenClawGatewayQuiesce {
  return !explicitOwnershipMigration || status.observation === 'port_not_listening'
    ? { ok: true, evidence: 'not_running' }
    : {
        ok: false,
        reason: `OpenClaw Gateway state is unverifiable (${status.observation ?? 'observation unavailable'}); absence of a listener is not quiesce evidence`,
      };
}

export function openClawMigrationRequiresGatewayCheck(options: {
  readonly host: HostSelection;
  readonly workspaceDir: string;
  readonly enableServiceHost?: boolean;
  readonly serviceHost?: { readonly intent: string; readonly source: string };
  /** Sibling hosts this already-installed runtime will refresh in the same run. */
  readonly refreshTargets?: readonly HostTarget[];
}): boolean {
  if (installsOpenClaw(options.host) || options.refreshTargets?.includes('openclaw') === true) return true;
  const explicitEnable = options.serviceHost !== undefined
    ? options.serviceHost.intent === 'enable' && options.serviceHost.source === 'explicit_flag'
    : options.enableServiceHost === true;
  if (!explicitEnable) return false;
  const manifest = readManifestWorkspacesForProvisioning();
  const candidatePaths = [options.workspaceDir, ...manifest.workspaces];
  try {
    const binding = readHostWorkspaceBinding('openclaw');
    if (binding.state === 'unverifiable') return true;
    if (binding.state === 'bound') candidatePaths.push(binding.workspaceDir);
  } catch {
    // Unverifiable evidence must never become proof that no OpenClaw workspace is in scope.
    return true;
  }
  return candidatePaths.some((workspaceDir) => openClawWorkspaceClaimState(workspaceDir) !== 'unbound');
}

export async function probeOpenClawGatewayQuiesceForMigration(): Promise<OpenClawGatewayQuiesce> {
  try {
    return openClawGatewayQuiesceFromObservedStatus(await checkOpenClawGateway(), true);
  } catch (error) {
    return { ok: false, reason: `OpenClaw Gateway state could not be re-verified (${error instanceof Error ? error.message : String(error)})` };
  }
}

export function resolveUpdateWorkspaceDir(
  workspaceDir: string,
  host: HostSelection,
  options: ResolveUpdateWorkspaceOptions = {},
): UpdateWorkspaceResolution {
  if (!installsOpenClaw(host)) return { kind: 'resolved', workspaceDir, source: 'caller' };
  const env = options.env ?? process.env;
  const homePaths = resolvePdHome({ env: { ...env } });
  if (!homePaths.ok) {
    return {
      kind: 'unresolved',
      reason: 'pd_home_unresolvable',
      detail: `PD home resolution refused (${homePaths.reason}): ${homePaths.message}`,
      nextAction: homePaths.nextAction,
    };
  }
  const workbuddyOverride = typeof env.WORKBUDDY_CONFIG_DIR === 'string' && env.WORKBUDDY_CONFIG_DIR.trim().length > 0
    ? path.resolve(env.WORKBUDDY_CONFIG_DIR.trim())
    : path.join(homePaths.homeDir, '.workbuddy');
  const ownership: HostWorkspaceOwnershipOptions = {
    homeDir: homePaths.homeDir,
    codexHome: homePaths.codexHome,
    openclawHome: homePaths.openclawHome,
    workbuddyConfigDir: workbuddyOverride,
    platform: process.platform,
  };

  const inspection = inspectOpenClawWorkspaceDeclaration(workspaceDir);
  if (inspection.state === 'invalid' || inspection.state === 'unreadable') {
    return {
      kind: 'unresolved',
      reason: `declaration_${inspection.state}`,
      detail: `The OpenClaw workspace declaration cannot be trusted (${inspection.reason ?? inspection.state}) at ${inspection.configPath}; the update was refused before any runtime change.`,
      nextAction: `Fix ${inspection.configPath} manually (a JSON object with an absolute "workspace" string), or back it up and remove it, then retry the update.`,
    };
  }
  if (inspection.state === 'conflict' || inspection.state === 'compatible') {
    const verdict = validateUpdateWorkspaceTarget(inspection.declaredWorkspace ?? workspaceDir, ownership);
    if (!verdict.ok) {
      return {
        kind: 'unresolved',
        reason: verdict.reason,
        detail: `The OpenClaw declaration at ${inspection.configPath} pins ${JSON.stringify(inspection.declaredWorkspace)}, but ${verdict.detail}. The update was refused rather than re-initialize or repoint the workspace.`,
        nextAction: 'Restore the declared workspace, or repair the declaration file (back it up, remove it, then run the official installer for the workspace you actually use), then retry the update.',
      };
    }
    return { kind: 'resolved', workspaceDir: verdict.dir, source: 'openclaw_declaration' };
  }

  // absent: no declaration. Only authorities that can prove an existing
  // OpenClaw relationship qualify — the caller's workspace is NOT one.
  const candidates: { dir: string; source: UpdateWorkspaceSource }[] = [];
  const push = (dir: string | undefined, source: UpdateWorkspaceSource): void => {
    // isUsableWorkspacePointer, not bare path.isAbsolute: on Windows a
    // root-relative env value like `\workspace` resolves against the calling
    // process's drive — not a fixed directory.
    if (typeof dir === 'string' && isUsableWorkspacePointer(dir.trim())) {
      candidates.push({ dir: dir.trim(), source });
    }
  };
  push(env.PD_WORKSPACE_DIR, 'pd_workspace_dir_env');
  push(env.OPENCLAW_WORKSPACE, 'openclaw_workspace_env');
  const secondary = readSecondaryOpenClawDeclaration(homePaths.homeDir);
  if (!secondary.ok) {
    return {
      kind: 'unresolved',
      reason: 'declaration_invalid',
      detail: `The primary OpenClaw declaration is absent and the ${secondary.detail}; the update was refused before any runtime change.`,
      nextAction: 'Fix or remove the malformed secondary declaration, or restore the primary declaration, then retry the update.',
    };
  }
  push(secondary.workspace, 'secondary_declaration');
  push(path.join(homePaths.homeDir, 'clawd'), 'openclaw_default');
  push(path.join(homePaths.openclawHome, 'workspace'), 'openclaw_default');
  for (const ws of options.manifestWorkspaces ?? []) push(ws, 'install_manifest');

  const usable = new Map<string, { dir: string; source: UpdateWorkspaceSource }>();
  for (const candidate of candidates) {
    const verdict = validateUpdateWorkspaceTarget(candidate.dir, ownership);
    if (verdict.ok) usable.set(workspaceDirIdentity(verdict.dir), { dir: verdict.dir, source: candidate.source });
  }
  const [only] = [...usable.values()];
  if (usable.size === 1 && only !== undefined) {
    return { kind: 'resolved', workspaceDir: only.dir, source: only.source };
  }
  const consulted = candidates.length > 0
    ? ` Candidates checked: ${candidates.map((c) => `${c.dir} (${c.source})`).join(', ')}.`
    : '';
  return {
    kind: 'unresolved',
    reason: 'workspace_unresolved',
    detail: usable.size === 0
      ? `No OpenClaw workspace declaration exists at ${inspection.configPath} and no existing directory could be proven to be the OpenClaw workspace.${consulted} The update was refused before any runtime change; the caller's workspace was not adopted.`
      : `No OpenClaw workspace declaration exists at ${inspection.configPath} and ${usable.size} distinct directories qualify as possible OpenClaw workspaces: ${[...usable.values()].map((c) => c.dir).join(', ')}. The update was refused rather than guess.`,
    nextAction: 'Re-run the official installer (npx create-principles-disciple) against the workspace OpenClaw should use so its declaration is restored, then retry the update.',
  };
}
