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
export const INSTALLER_SANDBOX_ENV_KEYS = [
  'PD_WORKSPACE_DIR',
  'OPENCLAW_WORKSPACE',
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_HOME',
  'CODEX_HOME',
  'WORKBUDDY_CONFIG_DIR',
  'CODEBUDDY_CONFIG_DIR',
  'PD_EXPERIMENT_ROOT',
] as const;

type InstallerSandboxEnvKey = (typeof INSTALLER_SANDBOX_ENV_KEYS)[number];

/**
 * Pin the complete installer-test environment: both home authorities plus
 * every ambient workspace/host override that can reintroduce the real machine
 * into workspace resolution. Tests may still set one of these keys AFTER
 * pinning when the key itself is the behavior under test.
 */
export function pinInstallerSandboxTo(homeDir: string): HomePin {
  const homePin = pinHomeTo(homeDir);
  const previous = new Map<InstallerSandboxEnvKey, string | undefined>();
  for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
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

function restoreKey(key: 'HOME' | 'USERPROFILE' | InstallerSandboxEnvKey, previous: string | undefined): void {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

export interface HomeEntrySnapshot {
  /** Absolute path inspected. */
  readonly path: string;
  /** `absent`, `unreadable`, a content digest, or a directory listing digest. */
  readonly state: string;
}

export interface RealHomeSnapshot {
  /** Every home root the installer family can resolve through. */
  readonly roots: readonly string[];
  readonly entries: readonly HomeEntrySnapshot[];
}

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
 * The PD identity state a fixture must never leak into. Content digests for
 * files (active.json/install.json carry the deployed product identity), name
 * listings for the two directories that record install/backup history, and a
 * presence marker for the OpenClaw extension slot (the plugin payload).
 */
function identityTargets(root: string): string[] {
  const pd = path.join(root, '.pd');
  return [
    path.join(pd, 'active.json'),
    path.join(pd, 'install.json'),
    path.join(pd, 'transactions'),
    path.join(pd, 'backups'),
    path.join(root, '.openclaw', 'extensions', 'principles-disciple'),
  ];
}

/**
 * OpenClaw host files a fixture must never overwrite. The 2026-12-15
 * owner-machine incident replaced the real openclaw.json wholesale with a
 * 266-byte MCP-conflict fixture and pointed principles-disciple.json at a
 * deleted vitest workspace. Guard both files under every real home root AND
 * under an ambient OPENCLAW_STATE_DIR/OPENCLAW_HOME — either override can
 * outrank HOME-derived resolution in a child process exported by the host.
 */
function openClawHostFileTargets(): string[] {
  const openClawRoots = new Set<string>();
  for (const root of realHomeRoots()) {
    openClawRoots.add(path.join(root, '.openclaw'));
  }
  for (const key of ['OPENCLAW_STATE_DIR', 'OPENCLAW_HOME']) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length > 0) openClawRoots.add(path.resolve(value));
  }
  const targets: string[] = [];
  for (const openClawRoot of [...openClawRoots].sort()) {
    targets.push(
      path.join(openClawRoot, 'openclaw.json'),
      path.join(openClawRoot, 'principles-disciple.json'),
    );
  }
  return targets;
}

/** Codex MCP registrations use config.toml; CODEX_HOME can outrank the home. */
function codexHostFileTargets(): string[] {
  const codexRoots = new Set<string>();
  for (const root of realHomeRoots()) {
    codexRoots.add(path.join(root, '.codex'));
  }
  const override = process.env.CODEX_HOME?.trim();
  if (override !== undefined && override.length > 0) codexRoots.add(path.resolve(override));
  return [...codexRoots].sort().map((root) => path.join(root, 'config.toml'));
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
function workbuddyGovernanceTargets(): string[] {
  const configRoots = new Set<string>();
  for (const root of realHomeRoots()) {
    configRoots.add(path.join(root, '.workbuddy'));
    configRoots.add(path.join(root, '.codebuddy'));
  }
  for (const key of ['WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR']) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length > 0) configRoots.add(path.resolve(value));
  }
  const targets: string[] = [];
  for (const configRoot of [...configRoots].sort()) {
    const workspace = path.join(configRoot, 'pd-workspace');
    targets.push(
      // Directory listings (recursive in describePath) catch writes the file
      // digests cannot see: a NEW sibling or an unexpected dir under the
      // workspace — the exact shape of the 2026-11-22 incident's collateral
      // writes. The host config files themselves are content digests because
      // MCP/plugin fixtures usually rewrite existing files in place.
      configRoot,
      path.join(configRoot, 'mcp.json'),
      path.join(configRoot, 'settings.json'),
      path.join(configRoot, 'plugins', 'installed_plugins.json'),
      workspace,
      path.join(workspace, '.pd', 'config.yaml'),
      path.join(workspace, '.state', 'trajectory.db'),
      path.join(workspace, '.state', 'state.db'),
    );
  }
  return targets;
}

export function snapshotRealHomeState(): RealHomeSnapshot {
  const roots = realHomeRoots();
  const targets: string[] = [];
  for (const root of roots) {
    targets.push(...identityTargets(root));
  }
  targets.push(
    ...openClawHostFileTargets(),
    ...codexHostFileTargets(),
    ...workbuddyGovernanceTargets(),
  );
  const entries = [...new Set(targets)].map((target) => ({ path: target, state: describePath(target) }));
  return { roots, entries };
}

function describePath(target: string): string {
  // Content first, listing second — deliberately NOT stat-then-read.
  // `statSync(path)` followed by `readFileSync(path)` is a check-then-use
  // window (CodeQL "Potential file system race condition"): the path can be
  // replaced between the two calls. Deciding from each operation's own
  // outcome has no such window, and a directory simply fails the content
  // read with EISDIR (Windows and POSIX), which routes it to the listing.
  let contentFailure: string | undefined;
  try {
    const bytes = fs.readFileSync(target);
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
    // Recursive listing: a fixture nested below a watched dir still changes
    // the digest. Symlinks/junctions are listed as entries, not traversed.
    const names = fs.readdirSync(target, { recursive: true }).map(String).sort();
    const digest = createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 16);
    return `dir:${names.length}:${digest}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? contentFailure ?? 'unknown';
    return `unreadable:${code}`;
  }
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
    const stateAfter = describePath(entry.path);
    if (stateAfter !== entry.state) {
      violations.push(`  ${entry.path}\n    before: ${entry.state}\n    after:  ${stateAfter}`);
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
