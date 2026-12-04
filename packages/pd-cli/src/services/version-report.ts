/**
 * Canonical version report builder (SPEC §12).
 *
 * `pd --version` prints one stable short text line; `pd version --json`
 * exposes the full canonical report: productVersion, releaseId, components,
 * bootstrapVersion, channel, source, generation, health, and the last
 * transaction. The canonical product identity comes from the installation
 * state under ~/.pd — never from a checkout's package.json.
 *
 * The record shapes here mirror the canonical contracts owned by
 * create-principles-disciple/src/update/ (the deep ReleaseManager module);
 * this reader is deliberately thin: it READS installation state and never
 * performs update logic.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type VersionReportSource = 'official-installer' | 'official-legacy-overlay' | 'unknown';

/**
 * Where the component versions in a report were read from (SPEC §12, additive
 * field). The installed canonical runtime is the live truth
 * (`~/.pd/runtime/<component>/package.json`); the release cache under
 * `~/.pd/releases/<id>/` remains the fallback for layouts without a runtime
 * directory, and the legacy overlay reports its own bundle.
 */
export type VersionComponentsSource = 'runtime' | 'release-cached' | 'legacy-overlay';

export interface VersionReport {
  readonly productVersion: string;
  readonly releaseId: string;
  readonly components: Readonly<Record<string, string>>;
  /**
   * Which layout the component versions were read from. Additive diagnostic
   * ahead of the canonical SPEC §12 contract update (the authoritative copy
   * lives in create-principles-disciple/src/update/product-identity.ts):
   * optional so older consumers of this mirror stay compatible; the builder
   * always emits it.
   */
  readonly componentsSource?: VersionComponentsSource;
  readonly bootstrapVersion: string;
  readonly channel: 'stable' | 'candidate';
  readonly source: VersionReportSource;
  readonly generation: number;
  readonly health: 'healthy' | 'degraded' | 'corrupt';
  readonly lastTransaction: Readonly<{ id: string; kind: string; outcome: string }> | null;
}

export class VersionReportError extends Error {
  readonly reason: string;
  readonly nextAction: string;

  constructor(reason: string, message: string, nextAction: string) {
    super(message);
    this.name = 'VersionReportError';
    this.reason = reason;
    this.nextAction = nextAction;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonIfPresent(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    throw new VersionReportError(
      'state_corrupt',
      `Installation state file is not valid JSON: ${filePath} (${error instanceof Error ? error.message : String(error)})`,
      'Run the official installer recovery, or re-run the official installer to repair the installation record.',
    );
  }
  if (!isPlainObject(value)) {
    throw new VersionReportError(
      'state_corrupt',
      `Installation state file is not a JSON object: ${filePath}`,
      'Run the official installer recovery, or re-run the official installer to repair the installation record.',
    );
  }
  return value;
}

/** `pd --version` short stable text contract. */
export function formatShortVersion(report: Pick<VersionReport, 'productVersion' | 'releaseId'>): string {
  // Bundled ids already carry a readable `bundled-<version>-<digest12>` form; the
  // generic prefix slice cut them to `bundled-2.8.` and dropped the digest. Only
  // raw hex ids need abbreviating.
  const shown = report.releaseId.startsWith('bundled-') ? report.releaseId : report.releaseId.slice(0, 12);
  return `Principles Disciple ${report.productVersion} (${shown})`;
}

function buildLegacyOverlayReport(overlayDir: string, bootstrap: Record<string, unknown> | null): VersionReport {
  // The current official installer copies the plugin package directly into
  // the OpenClaw extension root. Older overlay bundles kept it under plugin/;
  // accept that layout only when the canonical root manifest is absent.
  const rootManifest = readJsonIfPresent(path.join(overlayDir, 'package.json'));
  const pluginManifest = rootManifest ?? readJsonIfPresent(path.join(overlayDir, 'plugin', 'package.json'));
  const version = pluginManifest?.version;
  if (typeof version !== 'string' || version.length === 0) {
    throw new VersionReportError(
      'legacy_overlay_manifest_invalid',
      `The legacy overlay at ${overlayDir} has no readable plugin version.`,
      'Re-install PD with the official installer to migrate this installation into the supported layout.',
    );
  }
  const bootstrapVersion = bootstrap?.bootstrapVersion;
  return {
    productVersion: version,
    releaseId: '0'.repeat(64),
    components: { plugin: version },
    componentsSource: 'legacy-overlay',
    bootstrapVersion: typeof bootstrapVersion === 'string' ? bootstrapVersion : 'unknown',
    channel: 'stable',
    source: 'official-legacy-overlay',
    generation: 0,
    health: 'degraded',
    lastTransaction: null,
  };
}

/**
 * ReleaseManager update-domain transaction ids. Mirrors the owning contract
 * `RELEASE_MANAGER_TRANSACTION_ID` in create-principles-disciple/src/update/
 * release-manager.ts — re-stated here because pd-cli must NOT depend on the
 * installer graph for a read-only diagnostic command.
 */
const UPDATE_TRANSACTION_ID = /^update-[0-9]+-[a-z0-9]{8}$/;

/**
 * Last update transaction, derived from the ReleaseManager transaction
 * journals under `<pdHome>/transactions/` — the durable fact stream every
 * Owner-facing surface (including the Console history page) already reads
 * (ADR-0024). The SPEC §12 append stream (`logs/history.jsonl`) this reader
 * used before was never written by any production path; the journals are the
 * one truth (P4).
 *
 * Kind/outcome vocabulary mirrors the Console history surface: confirmed →
 * update/succeeded, rolled_back → rollback/succeeded, failed →
 * failure/failed, refused → refusal/refused. A journal without a terminal
 * state (crashed or in-progress update) surfaces as outcome `incomplete` —
 * hiding it would report a stale older transaction as the last one, and this
 * command exists to diagnose exactly such interrupted installs.
 *
 * Tolerance: individual unparseable lines are skipped because a crash during
 * journal append leaves a torn final line as a NORMAL artifact (the journal
 * writer's own recovery contract treats it as repairable, not corruption). A
 * journal with no parseable transition line is skipped entirely. Known limit,
 * honest by design: refusals that happen BEFORE a transaction opens leave no
 * journal and are invisible here.
 */
function readLastTransaction(pdHome: string): VersionReport['lastTransaction'] {
  const transactionsDir = path.join(pdHome, 'transactions');
  if (!fs.existsSync(transactionsDir)) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(transactionsDir);
  } catch {
    return null;
  }
  let latest: { factTimeMs: number; id: string; terminalState: string | null } | null = null;
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const transactionId = entry.slice(0, -'.jsonl'.length);
    if (!UPDATE_TRANSACTION_ID.test(transactionId)) continue;
    let factTimeMs: number | null = null;
    let lastState: string | null = null;
    let sawTransition = false;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(transactionsDir, entry), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue; // torn final append after a crash — a normal artifact, not corruption
      }
      if (!isPlainObject(parsed)) continue;
      if (typeof parsed.to === 'string') {
        sawTransition = true;
        lastState = parsed.to;
      }
      if (factTimeMs === null && typeof parsed.at === 'string') {
        const ms = Date.parse(parsed.at);
        if (!Number.isNaN(ms)) factTimeMs = ms;
      }
    }
    if (!sawTransition) continue;
    const candidate = { factTimeMs: factTimeMs ?? 0, id: transactionId, terminalState: lastState };
    if (latest === null || candidate.factTimeMs >= latest.factTimeMs) {
      latest = candidate;
    }
  }
  if (latest === null) return null;
  const terminalKind: Record<string, { kind: string; outcome: string }> = {
    confirmed: { kind: 'update', outcome: 'succeeded' },
    rolled_back: { kind: 'rollback', outcome: 'succeeded' },
    failed: { kind: 'failure', outcome: 'failed' },
    refused: { kind: 'refusal', outcome: 'refused' },
  };
  const mapped = (latest.terminalState !== null && Object.hasOwn(terminalKind, latest.terminalState)
    ? terminalKind[latest.terminalState]
    : undefined) ?? { kind: 'update', outcome: 'incomplete' };
  return { id: latest.id, kind: mapped.kind, outcome: mapped.outcome };
}

/**
 * A bundled install (`releaseId = bundled-<productVersion>-<digest[:12]>`) is
 * produced by the official installer from a self-describing payload. There is
 * no published release metadata for it: `~/.pd/releases/<id>/metadata.json` is
 * written only by the signed-channel update path. Requiring that file made
 * every fresh installer install permanently degraded, no matter how many times
 * the installer was re-run.
 *
 * The bundled identity is therefore verified against itself: the release id
 * must embed the active product version and the first 12 hex chars of the
 * active digest, and the digest must be a full sha256.
 *
 * Returns null for non-bundled (signed-channel) releases so the caller keeps
 * the metadata-backed check — and its degraded/corrupt semantics — unchanged.
 */
function judgeBundledReleaseIdentity(
  releaseId: string,
  productVersion: string,
  digest: unknown,
): 'healthy' | 'corrupt' | null {
  if (!releaseId.startsWith('bundled-')) return null;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return 'corrupt';
  return releaseId === `bundled-${productVersion}-${digest.slice(0, 12)}` ? 'healthy' : 'corrupt';
}

/**
 * Builds the canonical version report from the installation state. Throws
 * VersionReportError with an installer next-action when no installation
 * exists at all.
 */
export function buildVersionReport(homeDir: string = os.homedir()): VersionReport {
  const pdHome = path.join(homeDir, '.pd');
  const active = readJsonIfPresent(path.join(pdHome, 'active.json'));
  const bootstrap = readJsonIfPresent(path.join(pdHome, 'bootstrap', 'bootstrap.json'));
  const installConfig = readJsonIfPresent(path.join(pdHome, 'install.json'));

  const overlayDir = path.join(homeDir, '.openclaw', 'extensions', 'principles-disciple');

  if (active === null && fs.existsSync(overlayDir)) {
    return buildLegacyOverlayReport(overlayDir, bootstrap);
  }
  if (active === null && !fs.existsSync(pdHome)) {
    throw new VersionReportError(
      'not_installed',
      'No PD installation was found under ~/.pd or the legacy overlay location.',
      'Install PD with the official installer (npx create-principles-disciple), then run pd version again.',
    );
  }
  if (active === null) {
    throw new VersionReportError(
      'active_record_missing',
      'The ~/.pd installation exists but has no active release record.',
      'Run the official installer to complete the installation, or re-run it to repair the record.',
    );
  }

  const { generation, releaseId, productVersion } = active;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1
    || typeof releaseId !== 'string' || releaseId.length === 0
    || typeof productVersion !== 'string' || productVersion.length === 0) {
    throw new VersionReportError(
      'active_record_corrupt',
      'The active release record under ~/.pd is malformed.',
      'Run the official installer recovery, or re-run the official installer to repair the installation record.',
    );
  }

  const releaseDir = path.join(pdHome, 'releases', releaseId);
  const bundledHealth = judgeBundledReleaseIdentity(releaseId, productVersion, active.releaseMetadataDigest);
  const releaseManifest = bundledHealth === null
    ? readJsonIfPresent(path.join(releaseDir, 'metadata.json'))
    : null;
  const releaseMetadataMatchesActive = releaseManifest !== null
    && releaseManifest.productVersion === productVersion
    && releaseManifest.releaseId === releaseId
    && releaseManifest.metadataDigest === active.releaseMetadataDigest;
  const health: VersionReport['health'] = bundledHealth
    ?? (releaseManifest === null
      ? 'degraded'
      : releaseMetadataMatchesActive ? 'healthy' : 'corrupt');

  // The live canonical runtime is the primary component-version source; the
  // release cache stays as the fallback for layouts without a runtime
  // directory (and per component when the runtime copy is absent). Component
  // versions are read, never judged: independently versioned components are
  // not corruption, and health remains bound to the active-identity
  // verification above (a runtime full of readable package versions alone
  // never makes the report healthy). A malformed component manifest degrades
  // to an omitted component — this command exists to diagnose broken
  // installs, so one corrupt manifest must not kill the whole report.
  const runtimeDir = path.join(pdHome, 'runtime');
  const componentsBaseDir = fs.existsSync(runtimeDir) ? runtimeDir : releaseDir;
  const componentsSource: VersionReport['componentsSource'] = componentsBaseDir === runtimeDir
    ? 'runtime'
    : 'release-cached';
  const readComponentManifest = (component: string): Record<string, unknown> | null => {
    try {
      return readJsonIfPresent(path.join(componentsBaseDir, component, 'package.json'));
    } catch {
      return null; // malformed live manifest: omit the component, keep the report
    }
  };
  const components: Record<string, string> = {};
  for (const component of ['plugin', 'console', 'core', 'pd-cli', 'host-runtime', 'install-layout', 'codex-adapter', 'release-manager']) {
    let manifest = readComponentManifest(component);
    if (manifest === null && componentsBaseDir === runtimeDir) {
      // Per-component fallback: a partially populated runtime dir (partial
      // sync) must not silently drop components that the release cache can
      // still report.
      try {
        manifest = readJsonIfPresent(path.join(releaseDir, component, 'package.json'));
      } catch {
        manifest = null;
      }
    }
    const version = manifest?.version;
    if (typeof version === 'string') {
      components[component] = version;
    }
  }

  const bootstrapVersion = bootstrap?.bootstrapVersion;
  const channelValue = installConfig?.channel;

  return {
    productVersion,
    releaseId,
    components,
    componentsSource,
    bootstrapVersion: typeof bootstrapVersion === 'string' ? bootstrapVersion : 'unknown',
    channel: channelValue === 'candidate' ? 'candidate' : 'stable',
    source: 'official-installer',
    generation,
    health,
    lastTransaction: readLastTransaction(pdHome),
  };
}
