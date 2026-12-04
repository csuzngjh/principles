/**
 * Structural guard for the installer split.
 *
 * `src/installer.ts` is the thin install orchestration entry plus a
 * compatibility barrel over the modules in `src/installer/`. The invariants under test are structural rather than
 * behavioral, so source scanning is the right boundary:
 *
 * 1. The installer module graph is acyclic. Cycles leave initialization of
 *    shared installer state (for example the active host/payload mode) to TDZ
 *    luck.
 * 2. Every split file stays below the 950-line reviewability ceiling.
 * 3. The barrel preserves the exact public export surface installer.ts had
 *    before the split (109 symbols).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // packages/create-principles-disciple/tests
const SRC_DIR = join(HERE, '..', 'src');
const MODULE_DIR = join(SRC_DIR, 'installer');
const BARREL = join(SRC_DIR, 'installer.ts');
const LINE_LIMIT = 950;

const BASELINE_EXPORTS = [
  "ActiveRecordCommitResult",
  "BackupIntegrityError",
  "BootstrapDeliveryResult",
  "CONVERSATION_ACCESS_CONFIG_KEY",
  "ChildJoinResult",
  "ConsoleReadyProbePolicy",
  "ConsoleVerifyAttempt",
  "ConsoleVerifyError",
  "CoreJunctionReconciliation",
  "DEFAULT_RELEASE_METADATA_URL",
  "GlobalPdShimResult",
  "HostWarningRecord",
  "HostWorkspaceBinding",
  "HostWorkspaceBindingSource",
  "InstallJournalRecord",
  "InstallManifestHostRepairEntry",
  "InstallManifestHostRepairResult",
  "InstallResult",
  "InstallRunMode",
  "InstallerJournal",
  "InstallerPayloadIdentity",
  "InstallerProductVersionSource",
  "LegacyBackupMigrationFailure",
  "LegacyBackupMigrationResult",
  "OpenClawWorkspaceDeclarationInspection",
  "OpenClawWorkspaceDeclarationWriteResult",
  "ProvisioningTarget",
  "RepairUpdateChainResult",
  "ResolveUpdateWorkspaceOptions",
  "RestoreBackupResult",
  "SelfContainedDependencyError",
  "ServiceHostInstallOutcome",
  "ServiceHostInstallProvisioningInput",
  "ServiceHostProvisioningReport",
  "TreeRestoreResult",
  "UpdateWorkspaceResolution",
  "UpdateWorkspaceSource",
  "UpgradeHostPlan",
  "assertOpenClawWorkspaceDeclarationCompatible",
  "backupExistingInstall",
  "beginInstallerJournal",
  "checkBuiltPlugin",
  "collectHostWarnings",
  "commitInstallerActiveRecord",
  "decideInstallPayloadMode",
  "deliverBootstrapExecutor",
  "describeRestoredStateGaps",
  "ensureCodexAdapterResolution",
  "ensureConsoleResolution",
  "ensureConversationAccess",
  "ensureHostRuntimeResolution",
  "ensureOpenClawWorkspaceDeclaration",
  "ensurePdCliResolution",
  "ensureReleaseManagerResolution",
  "ensureWorkbuddyAdapterResolution",
  "inspectOpenClawWorkspaceDeclaration",
  "install",
  "installBundledWorkbuddyAdapter",
  "installGlobalPdShim",
  "installPluginToStaging",
  "installRunServesCodex",
  "isNpmDependencyResolutionEnabled",
  "journalInstallerTransition",
  "journalInstallerTransitionDegrading",
  "materializeCodexWorkspace",
  "mergeInstallManifestHosts",
  "mergeManifestProvisioningTargets",
  "migrateLegacyPdBackups",
  "openClawGatewayQuiesceFromObservedStatus",
  "openClawMigrationRequiresGatewayCheck",
  "partitionHostInstallResults",
  "persistReleaseMetadataSource",
  "planUpgradeHosts",
  "preflightSelfContainedReleaseAsset",
  "prepareBundledComponentDependencies",
  "preparePluginInstallTarget",
  "provisionServiceHostInstallTargets",
  "readHostWorkspaceBinding",
  "reconcilePluginCoreCanonicalJunction",
  "renderShForwardingShim",
  "repairInstallManifestHosts",
  "repairUpdateChain",
  "reportLegacyBackupMigration",
  "resolveBootstrapExecutorSourceDir",
  "resolveConsolePortBase",
  "resolveConsoleWorkspaceDir",
  "resolveExistingHostWorkspaceForRefresh",
  "resolveHostRefreshTargets",
  "resolveProvisioningTargets",
  "resolveResumeProvisioningHost",
  "resolveUpdateWorkspaceDir",
  "restoreBackup",
  "runHostInstallers",
  "shouldProvisionOnInstall",
  "summarizeTouchedHosts",
  "terminateAndJoinChild",
  "tryUpgradePdCliFromNpm",
  "validateWorkspacePath",
  "verifyConsole",
  "verifyNativeModules"
].sort();

type Graph = Record<string, string[]>;

function logicalLineCount(file: string): number {
  const text = readFileSync(file, 'utf-8');
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/).length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

/** Relative import/export specifiers of a source file (static `from '…'` and dynamic `import('…')`). */
function relativeSpecifiers(file: string): string[] {
  const text = readFileSync(file, 'utf-8');
  const specs: string[] = [];
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    if (spec !== undefined && spec.startsWith('.')) specs.push(spec);
  }
  return specs;
}

function moduleFiles(): string[] {
  return readdirSync(MODULE_DIR).filter((name) => name.endsWith('.ts')).sort();
}

/** Recursively collect TypeScript implementation files under a source directory. */
function collectTypeScriptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) out.push(...collectTypeScriptFiles(file));
    else if (name.endsWith('.ts')) out.push(file);
  }
  return out.sort();
}

/**
 * Graph over installer.ts plus installer/*.ts. Node names are repository-
 * relative to src/ (`installer.ts`, `installer/foo.ts`); edges are only edges
 * inside that set.
 */
function installerGraph(): { graph: Graph; barrelImports: string[] } {
  const files = moduleFiles();
  const graph: Graph = { 'installer.ts': [] };
  const barrelImports: string[] = [];

  for (const spec of relativeSpecifiers(BARREL)) {
    const match = spec.match(/^\.\/installer\/([a-z-]+)\.js$/);
    if (match?.[1] !== undefined) (graph['installer.ts'] ??= []).push(`installer/${match[1]}.ts`);
  }

  for (const name of files) {
    const node = `installer/${name}`;
    const edges: string[] = [];
    for (const spec of relativeSpecifiers(join(MODULE_DIR, name))) {
      if (spec === '../installer.js') {
        barrelImports.push(node);
        edges.push('installer.ts');
      }
      const sibling = spec.match(/^\.\/([a-z-]+)\.js$/)?.[1];
      if (sibling !== undefined) edges.push(`installer/${sibling}.ts`);
    }
    graph[node] = [...new Set(edges)].sort();
  }
  graph['installer.ts'] = [...new Set(graph['installer.ts'])].sort();
  return { graph, barrelImports };
}

/** Returns one cycle as `[a, b, …, a]`, or null when the graph is acyclic. */
function findCycle(graph: Graph): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const walk = (node: string): string[] | null => {
    if (state.get(node) === 2) return null;
    if (state.get(node) === 1) return [...stack.slice(stack.indexOf(node)), node];
    state.set(node, 1);
    stack.push(node);
    for (const next of graph[node] ?? []) {
      const cycle = walk(next);
      if (cycle !== null) return cycle;
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };
  for (const node of Object.keys(graph)) {
    const cycle = walk(node);
    if (cycle !== null) return cycle;
  }
  return null;
}

function reachableFromBarrel(graph: Graph): Set<string> {
  const seen = new Set<string>();
  const walk = (node: string): void => {
    if (seen.has(node)) return;
    seen.add(node);
    for (const next of graph[node] ?? []) walk(next);
  };
  walk('installer.ts');
  return seen;
}

interface BarrelExportSurface {
  names: string[];
  valueNames: string[];
  typeNames: string[];
}

function parseBarrelExports(text: string): BarrelExportSurface {
  const valueNames: string[] = [];
  const typeNames: string[] = [];
  if (/export\s+async\s+function\s+install\s*\(/.test(text)) valueNames.push('install');
  for (const match of text.matchAll(/export\s+(type\s+)?\{([^}]+)\}\s+from\s+['"]\.\/installer\/[a-z-]+\.js['"];?/g)) {
    const body = match[2];
    if (body === undefined) continue;
    const target = match[1] === undefined ? valueNames : typeNames;
    for (const part of body.split(',')) {
      const name = part.trim();
      if (name.length > 0) target.push(name);
    }
  }
  return {
    names: [...valueNames, ...typeNames].sort(),
    valueNames: valueNames.sort(),
    typeNames: typeNames.sort(),
  };
}

function barrelExports(text = readFileSync(BARREL, 'utf-8')): string[] {
  return parseBarrelExports(text).names;
}

describe('installer module graph (structural split guard)', () => {
  const { graph, barrelImports } = installerGraph();
  const modules = moduleFiles();

  it('has installer modules to check', () => {
    expect(modules.length).toBeGreaterThan(10);
  });

  it('no installer submodule imports the barrel (would close a cycle)', () => {
    expect(barrelImports).toEqual([]);
  });

  it('host installers never re-enter the installer barrel', () => {
    const installersDir = join(SRC_DIR, 'installers');
    const offenders = collectTypeScriptFiles(installersDir).filter((file) => {
      const text = readFileSync(file, 'utf-8');
      return /(?:from\s+|import\s*\(\s*)['"](?:\.\.\/)+installer\.js['"]/.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it('installer module imports are acyclic', () => {
    expect(findCycle(graph)).toBeNull();
  });

  it('every installer module is reachable from the barrel', () => {
    const reachable = reachableFromBarrel(graph);
    for (const name of modules) {
      expect(reachable, `installer/${name} is not reachable from installer.ts`).toContain(`installer/${name}`);
    }
  });

  it('every installer file stays within the 950-line limit', () => {
    const files = [BARREL, ...modules.map((name) => join(MODULE_DIR, name))];
    for (const file of files) {
      expect(logicalLineCount(file), `${file} exceeds ${LINE_LIMIT} lines`).toBeLessThanOrEqual(LINE_LIMIT);
    }
  });

  it('the entry stays thin: imports, re-exports, and exactly one install orchestration function', () => {
    const text = readFileSync(BARREL, 'utf-8');
    expect(text.match(/^export async function install\(/gm)).toHaveLength(1);
    const forbiddenDeclarations = text.split('\n').filter((line) =>
      /^(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\b/.test(line)
      && !line.startsWith('export async function install(')
      && !line.startsWith('export type {')
      // The retired compatibility-preflight module also carried the still-active
      // OpenClaw gateway interaction helpers. They remain in the entry because
      // install() owns that pre-mutation orchestration decision.
      && !line.startsWith('type GatewayAction')
      && !line.startsWith('async function resolveGatewayAction(')
      && !line.startsWith('function buildGatewayRefusalResult('));
    expect(forbiddenDeclarations).toEqual([]);
    expect(text.match(/^export (?:type )?\{/gm)?.length ?? 0).toBeGreaterThan(0);
    expect(text.match(/^export\s+\*\s+from\s+['"]\.\/installer\//gm) ?? []).toEqual([]);
  });

  it('the barrel export surface is the pre-split public surface, including export kinds', () => {
    const parsed = parseBarrelExports(readFileSync(BARREL, 'utf-8'));
    expect(parsed.names).toEqual(BASELINE_EXPORTS);
    expect(parsed.names).toHaveLength(100);
    expect(parsed.valueNames).toHaveLength(67);
    expect(parsed.typeNames).toHaveLength(33);
  });

  // Negative controls: the detectors above must be able to fail.
  it('cycle detector reports a cycle (self-loop injected into the real graph)', () => {
    const first = Object.keys(graph).sort()[0];
    if (first === undefined) throw new Error('no installer modules');
    const injected: Graph = { ...graph, [first]: [...(graph[first] ?? []), first] };
    expect(findCycle(injected)).toEqual([first, first]);
  });

  it('cycle detector reports a two-node cycle', () => {
    expect(findCycle({ 'a.ts': ['b.ts'], 'b.ts': ['a.ts'] })).toEqual(['a.ts', 'b.ts', 'a.ts']);
    expect(findCycle({ 'a.ts': ['b.ts'], 'b.ts': [] })).toBeNull();
  });

  it('export parser negative controls detect a missing export and a type/value kind flip', () => {
    const text = readFileSync(BARREL, 'utf-8');
    const missing = text.replace('verifyNativeModules, ', '');
    expect(missing).not.toBe(text);
    expect(barrelExports(missing)).not.toEqual(BASELINE_EXPORTS);
    const flippedText = text.replace('export type { ProvisioningTarget,', 'export { ProvisioningTarget,');
    expect(flippedText).not.toBe(text);
    const flipped = parseBarrelExports(flippedText);
    expect(flipped.valueNames).toContain('ProvisioningTarget');
    expect(flipped.typeNames).not.toContain('ProvisioningTarget');
  });
});
