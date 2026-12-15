/**
 * Real-home write guard for installer/update tests (issue: 2026-11-19 —
 * `1.230.2` in the Owner console's version history).
 *
 * Root cause of that incident: `installer-active-record.test.ts` pinned only
 * `process.env.HOME`, while several home consumers in the installer family
 * read `os.homedir()` (USERPROFILE on Windows) with no HOME-first indirection
 * (`agent-skill.ts`, `installers/index.ts`, `workspace-divergence.ts`, …).
 * On Windows a HOME-only sandbox therefore left those consumers pointed at the
 * REAL user profile, and a fixture-built payload identity
 * (`productVersion: 1.230.2`) reached the real `~/.pd/active.json`, where the
 * console reads it as the installed product version.
 *
 * Two complementary guarantees live here:
 *
 *  1. `pinInstallerSandboxTo()` redirects BOTH home authorities (`HOME` and
 *     `USERPROFILE`) and removes ambient host/workspace overrides that can
 *     outrank those homes (`OPENCLAW_STATE_DIR`, `WORKBUDDY_CONFIG_DIR`, ...).
 *     `pinHomeTo()` remains the smaller primitive for tests that only exercise
 *     home-derived paths.
 *  2. `snapshotRealHomeState()` / `assertRealHomeStateUnchanged()` are a
 *     sentinel over the REAL home's PD identity and guarded host files. A leak
 *     turns CI red at the point of the write instead of silently corrupting the
 *     machine's deployment identity and being discovered weeks later in the UI.
 *
 * The sentinel is deliberately read-only and never creates, repairs or deletes
 * anything: it reports a violation, it does not fix one.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SANDBOX_HOST_ENV_OVERRIDE_KEYS,
  SANDBOX_PINNED_ENV_KEYS,
  sandboxPinnedEnvValues,
} from '../../../../scripts/test/host-env-overrides.mjs';

/**
 * Redirect every home authority the installer family reads.
 *
 * Returns a handle whose `restore()` puts the previous raw values back
 * (including "was unset"), so a test cannot leak the sandbox into the next
 * file in the same worker.
 */
export interface HomePin {
  /** Absolute sandbox home both env keys now point at. */
  readonly home: string;
  restore(): void;
}

export function pinHomeTo(homeDir: string): HomePin {
  const home = path.resolve(homeDir);
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  let released = false;
  return {
    home,
    restore(): void {
      if (released) return;
      released = true;
      restoreKey('HOME', previous.HOME);
      restoreKey('USERPROFILE', previous.USERPROFILE);
    },
  };
}

/**
 * Environment overrides that can point installer/update workspace resolution
 * back at the real host even after HOME and USERPROFILE are sandboxed. The
 * OpenClaw update resolver consults the workspace declarations first and the
 * host-home overrides when deriving default candidates; an ambient experiment
 * root is likewise host state, never part of a fixture's sandbox contract.
 */
export const INSTALLER_SANDBOX_ENV_KEYS: readonly string[] = Object.freeze([
  // PD_EXPERIMENT_ROOT is deliberately installer-specific: the package opts
  // out of experiment mode so tests exercise production-default resolution.
  // The shared host override list must remain usable by suites that keep the
  // injected experiment root.
  'PD_EXPERIMENT_ROOT',
  ...SANDBOX_HOST_ENV_OVERRIDE_KEYS,
  ...SANDBOX_PINNED_ENV_KEYS,
]);

/**
 * Pin the complete installer-test environment: both home authorities plus
 * every ambient workspace/host override that can reintroduce the real machine
 * into workspace resolution. Tests may still set one of these keys AFTER
 * pinning when the key itself is the behavior under test.
 */
export function pinInstallerSandboxTo(homeDir: string): HomePin {
  const homePin = pinHomeTo(homeDir);
  const previous = new Map<string, string | undefined>();
  for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(sandboxPinnedEnvValues(homePin.home))) {
    process.env[key] = value;
  }

  let released = false;
  return {
    home: homePin.home,
    restore(): void {
      if (released) return;
      released = true;
      for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
        restoreKey(key, previous.get(key));
      }
      homePin.restore();
    },
  };
}

function restoreKey(key: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

export interface HomeEntryWatchDetails {
  readonly byteLength?: number;
  readonly sha256?: string;
  readonly sectionNames?: readonly string[];
  readonly mcpServersSha256?: string;
  readonly hasTestArtifactMarker?: boolean;
}

export interface HomeEntrySnapshot {
  /** Absolute path inspected. */
  readonly path: string;
  /** `absent`, `unreadable`, a content/structure fingerprint, or a directory listing digest. */
  readonly state: string;
  /** Fingerprint contract used for the snapshot when the target needs bounded or volatile-aware watching. */
  readonly watchMode?: WatchMode;
  /** Structured details used by live-host-aware comparisons; `state` remains the concise failure output. */
  readonly details?: HomeEntryWatchDetails;
}

export interface RealHomeSnapshot {
  /** Every home root the installer family can resolve through. */
  readonly roots: readonly string[];
  readonly entries: readonly HomeEntrySnapshot[];
}

type WatchMode = 'full' | 'shallow' | 'volatile-names' | 'payload-full' | 'volatile-sqlite' | 'host-toml-config';

interface WatchedTarget {
  readonly path: string;
  readonly watchMode?: WatchMode;
}

interface DescribedWatchedPath {
  readonly state: string;
  readonly details?: HomeEntryWatchDetails;
}

type WatchTargetInput = string | WatchedTarget;

/**
 * Home roots that must never be written to by a test: the OS account home
 * (`os.homedir()` = USERPROFILE on Windows) plus whatever `HOME` /
 * `USERPROFILE` the process inherited. Deduplicated and sorted so two
 * snapshots of the same environment compare equal.
 */
export function realHomeRoots(): string[] {
  const candidates = [os.homedir(), process.env.HOME, process.env.USERPROFILE];
  const roots = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    roots.add(path.resolve(trimmed));
  }
  return [...roots].sort();
}

/**
 * The PD identity state a fixture must never leak into. Content digests cover
 * the identity files and small install/payload trees; very large owner backup
 * history is watched at its top-level boundary so the guard itself does not
 * scan hundreds of thousands of files in every test file.
 */
function identityTargets(root: string): WatchTargetInput[] {
  const pd = path.join(root, '.pd');
  return [
    path.join(pd, 'active.json'),
    path.join(pd, 'install.json'),
    path.join(pd, 'transactions'),
    // Owner backup trees can contain hundreds of thousands of payload files.
    // The installer-facing escape shape is a NEW top-level backup entry, so
    // watch that boundary without recursively scanning the entire backup
    // history in every test file.
    { path: path.join(pd, 'backups'), watchMode: 'shallow' },
    // The installed runtime is far too large to content-scan in every test
    // file, but its component boundary is stable between installer runs. Watch
    // that boundary cheaply and content-watch the small MCP binding contract
    // that tells hosts which workspace the runtime serves.
    { path: path.join(pd, 'runtime'), watchMode: 'shallow' },
    path.join(pd, 'runtime', 'plugin', 'mcp-binding.json'),
    // The WorkBuddy marketplace is a small installer-owned payload under the
    // PD home. It is not host-runtime churn: an in-place rewrite is the same
    // failure class as rewriting the OpenClaw extension payload.
    { path: path.join(pd, 'workbuddy-marketplace'), watchMode: 'payload-full' },
    path.join(root, '.openclaw', 'extensions', 'principles-disciple'),
  ];
}

/**
 * OpenClaw host files a fixture must never overwrite. The 2026-12-15
 * owner-machine incident replaced the real openclaw.json wholesale with a
 * 266-byte MCP-conflict fixture and pointed principles-disciple.json at a
 * deleted vitest workspace.
 *
 * Two related but different path meanings are both guarded:
 *  - PD install-layout's legacy OPENCLAW_HOME meaning (the `.openclaw`
 *    directory itself), which is where installer declarations are written;
 *  - OpenClaw's effective config shape, where OPENCLAW_CONFIG_PATH can name a
 *    file, OPENCLAW_HOME can be a HOME substitute, and OPENCLAW_PROFILE can
 *    select a `.openclaw-<profile>` directory.
 *
 * This is a conservative watch set, not a second effective-config resolver:
 * it may watch a non-winning candidate alongside the winning one. That is safe
 * for a read-only sentinel and keeps this setup helper independent of
 * `@principles/install-layout`. Importing that package here would load it
 * before test-file `vi.mock('node:os')` hooks run, breaking installer tests
 * that mock home fallback resolution (install-layout-mock-ordering.test.ts).
 */
const OPENCLAW_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function openClawProfileForWatch(): string | null {
  const trimmed = process.env.OPENCLAW_PROFILE?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default' || !OPENCLAW_PROFILE_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

function expandUserSuppliedHostPath(value: string, homeDir: string): string {
  const trimmed = value.trim();
  let expanded = trimmed;
  if ((trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) && homeDir) {
    expanded = homeDir + trimmed.slice(1);
  }
  return path.resolve(process.cwd(), expanded);
}

function openClawHostFileTargets(): string[] {
  const declarationRoots = new Set<string>();
  const explicitConfigFiles = new Set<string>();
  const roots = realHomeRoots();
  const profile = openClawProfileForWatch();

  for (const root of roots) {
    declarationRoots.add(path.join(root, '.openclaw'));
    if (profile) declarationRoots.add(path.join(root, `.openclaw-${profile}`));

    for (const key of ['OPENCLAW_STATE_DIR', 'OPENCLAW_HOME']) {
      const value = process.env[key]?.trim();
      if (value === undefined || value.length === 0) continue;
      const expanded = expandUserSuppliedHostPath(value, root);
      // resolvePdHome()'s legacy installer meaning: the override names the
      // OpenClaw state/config directory itself. For OPENCLAW_STATE_DIR this is
      // also the host's effective state directory.
      declarationRoots.add(expanded);
      if (key === 'OPENCLAW_HOME') {
        // OpenClaw's host meaning: OPENCLAW_HOME substitutes for the home
        // directory, so the config lives one `.openclaw[-profile]` level down.
        declarationRoots.add(path.join(expanded, '.openclaw'));
        if (profile) declarationRoots.add(path.join(expanded, `.openclaw-${profile}`));
      }
    }

    const explicitConfig = process.env.OPENCLAW_CONFIG_PATH?.trim();
    if (explicitConfig !== undefined && explicitConfig.length > 0) {
      explicitConfigFiles.add(expandUserSuppliedHostPath(explicitConfig, root));
    }
  }

  const targets: string[] = [...explicitConfigFiles];
  for (const openClawRoot of [...declarationRoots].sort()) {
    targets.push(
      path.join(openClawRoot, 'openclaw.json'),
      path.join(openClawRoot, 'principles-disciple.json'),
    );
  }
  return targets;
}

/**
 * Codex MCP registrations use config.toml; CODEX_HOME can outrank the home.
 * The desktop Codex host also rewrites this file itself while a session is
 * active (skills/app state sync), so use the live-TOML comparison instead of
 * a strict byte/mtime digest. Wholesale fixture replacement still fails.
 */
function codexHostFileTargets(): WatchTargetInput[] {
  const codexRoots = new Set<string>();
  for (const root of realHomeRoots()) {
    codexRoots.add(path.join(root, '.codex'));
  }
  const override = process.env.CODEX_HOME?.trim();
  if (override !== undefined && override.length > 0) codexRoots.add(path.resolve(override));
  return [...codexRoots].sort().map((root) => ({
    path: path.join(root, 'config.toml'),
    watchMode: 'host-toml-config' as const,
  }));
}

/**
 * The WorkBuddy GOVERNANCE WORKSPACE a fixture must never overwrite
 * (round-2 remediation, 2026-11-22 real data-loss incident: a test fixture
 * replaced the Owner's live config.yaml + trajectory.db under
 * `~/.workbuddy/pd-workspace`). Guarded under every real home root AND under
 * an ambient `WORKBUDDY_CONFIG_DIR`/`CODEBUDDY_CONFIG_DIR` — the host injects
 * those into every child shell, so the pointed-at root is exactly where a
 * leaked override would write.
 */
function workbuddyGovernanceTargets(): WatchTargetInput[] {
  const configRoots = new Set<string>();
  for (const root of realHomeRoots()) {
    configRoots.add(path.join(root, '.workbuddy'));
    configRoots.add(path.join(root, '.codebuddy'));
  }
  for (const key of ['WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR']) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length > 0) configRoots.add(path.resolve(value));
  }
  const targets: WatchTargetInput[] = [];
  for (const configRoot of [...configRoots].sort()) {
    const workspace = path.join(configRoot, 'pd-workspace');
    targets.push(
      // The host's own app/session/log/cache trees below the config root are
      // large and continuously mutate while WorkBuddy runs. A shallow boundary
      // still catches an installer fixture creating an unexpected top-level
      // sibling without scanning that host application state.
      { path: configRoot, watchMode: 'shallow' },
      // Static host config/registry files are content digests because MCP and
      // plugin fixtures usually rewrite existing files in place.
      path.join(configRoot, 'mcp.json'),
      path.join(configRoot, 'settings.json'),
      path.join(configRoot, 'plugins', 'installed_plugins.json'),
      // The PD marketplace payload is small and high-value: digest it
      // content-aware so an in-place rewrite under the same filename is
      // detected, while ignoring volatile `.in_use` process markers.
      { path: path.join(configRoot, 'plugins', 'cache', 'principles-disciple-market'), watchMode: 'payload-full' },
      // The governance workspace catches unexpected fixture entries, but its
      // telemetry, liveness and SQLite journal files belong to the live host.
      { path: workspace, watchMode: 'volatile-names' },
      path.join(workspace, '.pd', 'config.yaml'),
      // Live DB bytes change during normal service activity. Stable SQLite
      // header fingerprints catch the incident shape — replacement by a tiny
      // fixture or a different database — without hashing every row write.
      { path: path.join(workspace, '.state', 'trajectory.db'), watchMode: 'volatile-sqlite' },
      { path: path.join(workspace, '.state', 'state.db'), watchMode: 'volatile-sqlite' },
    );
  }
  return targets;
}

export function snapshotRealHomeState(): RealHomeSnapshot {
  const roots = realHomeRoots();
  const inputs: WatchTargetInput[] = [];
  for (const root of roots) {
    inputs.push(...identityTargets(root));
  }
  inputs.push(
    ...openClawHostFileTargets(),
    ...codexHostFileTargets(),
    ...workbuddyGovernanceTargets(),
  );
  const targets = new Map<string, WatchedTarget>();
  for (const input of inputs) {
    const target = typeof input === 'string' ? { path: input } : input;
    if (!targets.has(target.path)) targets.set(target.path, target);
  }
  const entries = [...targets.values()].map((target) => {
    const described = describeWatchedPath(target.path, target.watchMode ?? 'full');
    return {
      path: target.path,
      state: described.state,
      details: described.details,
      watchMode: target.watchMode,
    };
  });
  return { roots, entries };
}

function describeWatchedPath(target: string, watchMode: WatchMode = 'full'): DescribedWatchedPath {
  const state = describePath(target, watchMode);
  if (watchMode !== 'host-toml-config') return { state };
  return { state, details: describeHostTomlDetails(target) };
}

function describePath(target: string, watchMode: WatchMode = 'full'): string {
  // Content first, listing second — deliberately NOT stat-then-read.
  // `statSync(path)` followed by `readFileSync(path)` is a check-then-use
  // window (CodeQL "Potential file system race condition"): the path can be
  // replaced between the two calls. Deciding from each operation's own
  // outcome has no such window, and a directory simply fails the content
  // read with EISDIR (Windows and POSIX), which routes it to the listing.
  let contentFailure: string | undefined;
  try {
    const bytes = fs.readFileSync(target);
    if (watchMode === 'volatile-sqlite') {
      // Live governance databases are continuously written through SQLite by
      // the host itself, so a byte/mtime digest cannot distinguish a test leak
      // from normal service activity. The 2026-11-22 destructive shape was
      // different: the live database was replaced by a tiny non-SQLite fixture.
      // Guard that invariant without making normal WAL/checkpoint traffic red.
      const valid = bytes.length >= 100 && bytes.subarray(0, 16).toString('utf8') === 'SQLite format 3\0';
      if (!valid) return 'volatile-sqlite:not-sqlite';
      // Fingerprint only the stable header fields: page-size/format bits
      // (16..23) plus schema cookie/format, text encoding, user/application
      // IDs and reserved ownership bytes (40..91). Exclude change counters,
      // database size, freelist heads and SQLite version fields because live
      // service writes legitimately mutate those. A replacement database is
      // still very likely to diverge; ordinary rows/WAL/checkpoint churn is not.
      const fingerprint = createHash('sha256')
        .update(bytes.subarray(16, 24))
        .update(bytes.subarray(40, 92))
        .digest('hex')
        .slice(0, 16);
      return `volatile-sqlite:sqlite3:${fingerprint}`;
    }
    if (watchMode === 'host-toml-config') {
      return `toml-live:${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
    }
    // Content digest + size + mtime (round-2 P1): a rewritten file of the
    // same length or an out-of-band touch is still caught.
    const mtime = (() => {
      try {
        return String(Math.trunc(fs.statSync(target).mtimeMs));
      } catch {
        return 'nomtime';
      }
    })();
    return `file:${bytes.length}:${mtime}:${createHash('sha256').update(bytes).digest('hex')}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    if (code !== 'EISDIR' && code !== 'EPERM' && code !== 'EACCES') {
      return code === 'ENOENT' ? 'absent' : `unreadable:${code}`;
    }
    contentFailure = code;
  }
  try {
    if (watchMode === 'shallow') {
      const entries = shallowDirectoryEntries(target);
      const digest = createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16);
      return `dir-shallow:${entries.length}:${digest}`;
    }
    if (watchMode === 'volatile-names') {
      const entries = volatileWorkspaceEntries(target);
      const digest = createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16);
      return `dir-volatile-names:${entries.length}:${digest}`;
    }
    if (watchMode === 'payload-full') {
      const entries = directoryEntries(target, { skipVolatileRuntimeArtifacts: true });
      const digest = createHash('sha256');
      for (const entry of entries) digest.update(entry).update('\n');
      return `dir-payload:${entries.length}:${digest.digest('hex').slice(0, 16)}`;
    }
    // Recursive listing: a fixture nested below a watched dir still changes
    // the digest. Small trees additionally carry per-entry type/size/mtime and
    // a content hash for small files, so rewriting payload content under the
    // same filename is detected. Very large or host-owned volatile trees use
    // one of the bounded modes above instead; scanning/hashing them in every
    // test file would make the sentinel itself a performance and flake bug.
    const names = fs.readdirSync(target, { recursive: true }).map(String).sort();
    if (names.length > SMALL_TREE_ENTRY_LIMIT) {
      const digest = createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 16);
      return `dir-names:${names.length}:${digest}`;
    }
    const digest = createHash('sha256');
    for (const entry of directoryEntries(target)) {
      digest.update(entry).update('\n');
    }
    return `dir-full:${names.length}:${digest.digest('hex').slice(0, 16)}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? contentFailure ?? 'unknown';
    return `unreadable:${code}`;
  }
}

const SMALL_TREE_ENTRY_LIMIT = 2_000;
const SMALL_FILE_CONTENT_DIGEST_LIMIT = 1024 * 1024;
const TEST_ARTIFACT_PATH_PATTERN = /(?:\.pd-tmp|[\\/]test-runs[\\/]|vitest-\d{8}-|pd-sandbox-user-home)/i;

function describeHostTomlDetails(target: string): HomeEntryWatchDetails | undefined {
  try {
    const bytes = fs.readFileSync(target);
    const text = bytes.toString('utf8');
    return {
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sectionNames: tomlSectionNames(text),
      mcpServersSha256: tomlMcpServersSha256(text),
      hasTestArtifactMarker: TEST_ARTIFACT_PATH_PATTERN.test(text),
    };
  } catch {
    return undefined;
  }
}

/**
 * Lightweight TOML table-name scan. This is not a semantic TOML parser; it is
 * a stable structural fingerprint for detecting wholesale replacement of a
 * live host config while allowing the host app to change values or append
 * entries underneath its existing tables.
 */
function tomlSectionName(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[') && trimmed.length < 4) return null;
  const end = trimmed.indexOf(']');
  if (end <= 1) return null;
  const start = trimmed.startsWith('[[') ? 2 : 1;
  const name = trimmed.slice(start, end).trim();
  return name.length > 0 ? name : null;
}

function tomlSectionNames(text: string): string[] {
  const sections = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const name = tomlSectionName(line);
    if (name !== null) sections.add(name);
  }
  return [...sections].sort();
}

/**
 * Exact fingerprint of just the MCP-server tables. The live desktop host may
 * rewrite model/app/skill state while tests run, but it has no ordinary reason
 * to mutate MCP registrations. An installer fixture that merges or edits a
 * registration in place must therefore still turn the sentinel red even when
 * the rest of the TOML structure survives.
 */
function tomlMcpServersSha256(text: string): string {
  const lines: string[] = [];
  let inMcpSection = false;
  for (const line of text.split(/\r?\n/)) {
    const section = tomlSectionName(line);
    if (section !== null) {
      inMcpSection = section === 'mcp_servers' || section.startsWith('mcp_servers.');
    }
    if (inMcpSection) lines.push(line);
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function hostTomlLiveWriteLooksEquivalent(
  before: HomeEntryWatchDetails | undefined,
  after: HomeEntryWatchDetails | undefined,
): boolean {
  if (before === undefined || after === undefined) return false;
  if (!before.hasTestArtifactMarker && after.hasTestArtifactMarker) return false;
  if (before.mcpServersSha256 !== after.mcpServersSha256) return false;

  const beforeBytes = before.byteLength ?? 0;
  const afterBytes = after.byteLength ?? 0;
  if (beforeBytes >= 512 && afterBytes < beforeBytes * 0.5) return false;

  const beforeSections = before.sectionNames ?? [];
  const afterSections = new Set(after.sectionNames ?? []);
  // Small/minimal host configs have too little structure for a meaningful
  // similarity judgement, so they remain strict. Owner/desktop Codex configs
  // normally have many tables; requiring high overlap catches the incident
  // shape (a tiny MCP fixture replacing the whole file) while ignoring the
  // host's ordinary value/app-state rewrites.
  if (beforeSections.length < 4) return false;
  const retained = beforeSections.filter((section) => afterSections.has(section)).length;
  return retained / beforeSections.length >= 0.8;
}

function watchedStatesEquivalent(before: HomeEntrySnapshot, after: DescribedWatchedPath): boolean {
  if (before.state === after.state) return true;
  if (before.watchMode !== 'host-toml-config') return false;
  return hostTomlLiveWriteLooksEquivalent(before.details, after.details);
}

function shallowDirectoryEntries(root: string): string[] {
  const entries: string[] = [];
  for (const child of fs.readdirSync(root, { withFileTypes: true })) {
    // SQLite hot journals are owned by the live host application and may
    // appear/disappear while tests run. A shallow watch is meant to catch a
    // NEW installer-owned top-level entry, not daemon storage mechanics.
    if (/\.db-(?:shm|wal)$/i.test(child.name)) continue;
    const kind = child.isDirectory() && !child.isSymbolicLink()
      ? 'dir'
      : child.isSymbolicLink()
        ? 'symlink'
        : child.isFile()
          ? 'file'
          : 'other';
    entries.push(`${child.name}\0${kind}`);
  }
  return entries.sort();
}

function volatileWorkspaceEntries(root: string): string[] {
  const entries: string[] = [];
  const walk = (relativeDir: string): void => {
    const absoluteDir = path.join(root, relativeDir);
    for (const child of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relative = path.join(relativeDir, child.name).split(path.sep).join('/');
      if (isVolatileWorkspaceEntry(relative)) continue;
      if (child.isDirectory() && !child.isSymbolicLink()) {
        entries.push(`${relative}/`);
        walk(relative);
        continue;
      }
      const kind = child.isSymbolicLink() ? 'symlink' : child.isFile() ? 'file' : 'other';
      entries.push(`${relative}\0${kind}`);
    }
  };
  walk('');
  return entries.sort();
}

function isVolatileWorkspaceEntry(relative: string): boolean {
  const normalized = relative.split(path.sep).join('/').toLowerCase();
  if (/\.db-(?:shm|wal)$/i.test(normalized)) return true;
  if (normalized === '.pd/telemetry' || normalized.startsWith('.pd/telemetry/')) return true;
  if (normalized === '.pd/host-tool-semantics' || normalized.startsWith('.pd/host-tool-semantics/')) return true;
  if (normalized === '.state/workbuddy-worker-liveness.json') return true;
  if (normalized === '.state/trajectory-retention.json') return true;
  return false;
}

function isVolatilePayloadRuntimeEntry(relative: string): boolean {
  const normalized = relative.split(path.sep).join('/').toLowerCase();
  if (/\.db-(?:shm|wal)$/i.test(normalized)) return true;
  return normalized.split('/').includes('.in_use');
}

function directoryEntries(root: string, options: { skipVolatileRuntimeArtifacts?: boolean } = {}): string[] {
  const entries: string[] = [];
  const walk = (relativeDir: string): void => {
    const absoluteDir = path.join(root, relativeDir);
    for (const child of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relative = path.join(relativeDir, child.name).split(path.sep).join('/');
      if (options.skipVolatileRuntimeArtifacts && isVolatilePayloadRuntimeEntry(relative)) continue;
      const absolute = path.join(absoluteDir, child.name);
      if (child.isDirectory() && !child.isSymbolicLink()) {
        entries.push(`${relative}/`);
        walk(relative);
        continue;
      }
      if (child.isSymbolicLink()) {
        let linkState = 'unreadable';
        try {
          linkState = fs.readlinkSync(absolute);
        } catch {
          // Keep the entry observable as unreadable rather than hiding it.
        }
        entries.push(`${relative}\0symlink\0${createHash('sha256').update(linkState).digest('hex')}`);
        continue;
      }
      if (!child.isFile()) {
        entries.push(`${relative}\0other`);
        continue;
      }
      try {
        const stat = fs.statSync(absolute);
        const mtime = String(Math.trunc(stat.mtimeMs));
        if (stat.size <= SMALL_FILE_CONTENT_DIGEST_LIMIT) {
          const bytes = fs.readFileSync(absolute);
          const content = createHash('sha256').update(bytes).digest('hex');
          entries.push(`${relative}\0file\0${stat.size}\0${mtime}\0${content}`);
        } else {
          entries.push(`${relative}\0file-large\0${stat.size}\0${mtime}`);
        }
      } catch (error) {
        entries.push(`${relative}\0unreadable\0${(error as NodeJS.ErrnoException).code ?? 'unknown'}`);
      }
    }
  };
  walk('');
  return entries.sort();
}

/**
 * Fail loud when the real home's PD identity state changed since `before`.
 *
 * The message names every changed path with its before/after state, so the
 * failure itself identifies which fixture escaped instead of only reporting
 * "expected 1 to be 2".
 */
export function assertRealHomeStateUnchanged(before: RealHomeSnapshot, context = 'this test file'): void {
  // Re-describe exactly the paths observed BEFORE the run. Roots are NOT
  // re-derived: a test may legitimately leave HOME/USERPROFILE pointing at its
  // own (now deleted) sandbox, which would change `realHomeRoots()` and turn
  // untouched real paths into false "absent" violations.
  const violations: string[] = [];
  for (const entry of before.entries) {
    const after = describeWatchedPath(entry.path, entry.watchMode ?? 'full');
    if (!watchedStatesEquivalent(entry, after)) {
      violations.push(`  ${entry.path}\n    before: ${entry.state}\n    after:  ${after.state}`);
    }
  }

  if (violations.length === 0) return;
  throw new Error(
    [
      `Real-home write detected while running ${context}.`,
      'A test wrote to the REAL user profile instead of its sandbox — this is the',
      'class of leak that put the fixture version 1.230.2 into ~/.pd/active.json.',
      'Pin the complete installer sandbox with pinInstallerSandboxTo() from',
      'tests/helpers/home-sandbox.ts (HOME alone covers neither USERPROFILE nor',
      'ambient host overrides such as OPENCLAW_STATE_DIR/WORKBUDDY_CONFIG_DIR).',
      '',
      'Changed identity state:',
      ...violations,
    ].join('\n'),
  );
}
