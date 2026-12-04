import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildVersionReport, formatShortVersion, VersionReportError } from '../../services/version-report.js';

const temporaryDirectories: string[] = [];

function tempHome(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pd-version-'));
  temporaryDirectories.push(root);
  return root;
}

/** Writes one ReleaseManager-shaped transaction journal (update-domain id). */
function writeJournal(pdHome: string, transactionId: string, lines: readonly Record<string, unknown>[]): void {
  fs.mkdirSync(path.join(pdHome, 'transactions'), { recursive: true });
  fs.writeFileSync(
    path.join(pdHome, 'transactions', `${transactionId}.jsonl`),
    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
  );
}

function writeDualSlotHome(home: string): void {
  const pdHome = path.join(home, '.pd');
  fs.mkdirSync(path.join(pdHome, 'releases', 'b'.repeat(64), 'plugin'), { recursive: true });
  fs.mkdirSync(path.join(pdHome, 'bootstrap'), { recursive: true });
  fs.mkdirSync(path.join(pdHome, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(pdHome, 'active.json'), JSON.stringify({
    schemaVersion: 1,
    generation: 4,
    releaseId: 'b'.repeat(64),
    releaseMetadataDigest: '2'.repeat(64),
    previousReleaseId: 'a'.repeat(64),
    transactionId: 'txn-9',
    productVersion: '1.223.0',
  }));
  fs.writeFileSync(path.join(pdHome, 'bootstrap', 'bootstrap.json'), JSON.stringify({
    bootstrapVersion: '1.1.0',
    installedAt: '2026-08-25T00:00:00Z',
  }));
  fs.writeFileSync(path.join(pdHome, 'install.json'), JSON.stringify({ channel: 'candidate', autoCheck: true }));
  fs.writeFileSync(path.join(pdHome, 'releases', 'b'.repeat(64), 'metadata.json'), JSON.stringify({
    productVersion: '1.223.0',
    releaseId: 'b'.repeat(64),
    metadataDigest: '2'.repeat(64),
  }));
  fs.writeFileSync(path.join(pdHome, 'releases', 'b'.repeat(64), 'plugin', 'package.json'), JSON.stringify({ version: '1.76.1' }));
  writeJournal(pdHome, 'update-1724400000-aaaabbbb', [
    { to: 'planned', at: '2026-08-24T00:00:00Z', preUpdateProductVersion: '1.222.0', productVersion: '1.223.0' },
    { to: 'confirmed', at: '2026-08-24T00:01:00Z' },
  ]);
  writeJournal(pdHome, 'update-1724500000-ccccdddd', [
    { to: 'planned', at: '2026-08-25T00:00:00Z', preUpdateProductVersion: '1.223.0', productVersion: '1.224.0' },
    { to: 'confirmed', at: '2026-08-25T00:01:00Z' },
  ]);
}

/**
 * A bundled install exactly as the official installer writes it: a
 * self-describing release id and NO ~/.pd/releases/<id>/metadata.json (that
 * file is only produced by the signed-channel update path).
 */
function writeBundledHome(
  home: string,
  options: { readonly digest?: string; readonly releaseId?: string } = {},
): void {
  const digest = options.digest ?? '3'.repeat(64);
  const pdHome = path.join(home, '.pd');
  fs.mkdirSync(path.join(pdHome, 'bootstrap'), { recursive: true });
  fs.mkdirSync(path.join(pdHome, 'runtime', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(pdHome, 'runtime', 'plugin', 'package.json'), JSON.stringify({ version: '3.2.1' }));
  const releaseId = options.releaseId ?? `bundled-2.8.6-${digest.slice(0, 12)}`;
  fs.writeFileSync(path.join(pdHome, 'active.json'), JSON.stringify({
    schemaVersion: 1,
    generation: 78,
    releaseId,
    releaseMetadataDigest: digest,
    previousReleaseId: releaseId,
    transactionId: 'install-fixture',
    productVersion: '2.8.6',
    sourceCommit: 'a'.repeat(40),
  }));
  fs.writeFileSync(path.join(pdHome, 'bootstrap', 'bootstrap.json'), JSON.stringify({
    bootstrapVersion: '1.150.1',
    installedAt: '2026-11-11T07:19:40Z',
  }));
  fs.writeFileSync(path.join(pdHome, 'install.json'), JSON.stringify({ channel: 'stable', autoCheck: true }));
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

describe('canonical version report (SPEC 12 / 18-1, 18-10)', () => {
  it('reports the canonical product identity from ~/.pd, not package.json', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    const report = buildVersionReport(home);
    expect(report).toMatchObject({
      productVersion: '1.223.0',
      releaseId: 'b'.repeat(64),
      bootstrapVersion: '1.1.0',
      channel: 'candidate',
      source: 'official-installer',
      generation: 4,
      health: 'healthy',
    });
    expect(report.components.plugin).toBe('1.76.1');
    expect(report.lastTransaction).toEqual({ id: 'update-1724500000-ccccdddd', kind: 'update', outcome: 'succeeded' });
    expect(formatShortVersion(report)).toBe(`Principles Disciple 1.223.0 (${'b'.repeat(12)})`);
  });

  it('keeps the full bundled release id instead of truncating it to a dangling prefix', () => {
    expect(formatShortVersion({ productVersion: '2.8.6', releaseId: 'bundled-2.8.6-fe287d4c071f' }))
      .toBe('Principles Disciple 2.8.6 (bundled-2.8.6-fe287d4c071f)');
  });

  it('classifies a legacy overlay installation with an installer next action', () => {
    const home = tempHome();
    // The current official installer creates ~/.pd/bin before the transactional
    // dual-slot layout is activated. That support directory must not make a
    // valid legacy overlay look like a corrupt partial dual-slot install.
    fs.mkdirSync(path.join(home, '.pd', 'bin'), { recursive: true });
    const overlay = path.join(home, '.openclaw', 'extensions', 'principles-disciple');
    fs.mkdirSync(overlay, { recursive: true });
    fs.writeFileSync(path.join(overlay, 'package.json'), JSON.stringify({ version: '1.218.0' }));
    const report = buildVersionReport(home);
    expect(report).toMatchObject({
      productVersion: '1.218.0',
      source: 'official-legacy-overlay',
      health: 'degraded',
      generation: 0,
    });
  });

  it('retains compatibility with the older nested legacy overlay manifest', () => {
    const home = tempHome();
    const overlay = path.join(home, '.openclaw', 'extensions', 'principles-disciple', 'plugin');
    fs.mkdirSync(overlay, { recursive: true });
    fs.writeFileSync(path.join(overlay, 'package.json'), JSON.stringify({ version: '1.202.0' }));
    expect(buildVersionReport(home)).toMatchObject({
      productVersion: '1.202.0', source: 'official-legacy-overlay', health: 'degraded',
    });
  });

  it('refuses with a structured reason and next action when nothing is installed', () => {
    const home = tempHome();
    try {
      buildVersionReport(home);
      throw new Error('expected VersionReportError');
    } catch (error) {
      expect(error).toBeInstanceOf(VersionReportError);
      const refusal = error as VersionReportError;
      expect(refusal.reason).toBe('not_installed');
      expect(refusal.nextAction).toMatch(/official installer/i);
    }
  });

  it('reports degraded health when the active release directory is incomplete', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    fs.rmSync(path.join(home, '.pd', 'releases', 'b'.repeat(64), 'metadata.json'), { force: true });
    const report = buildVersionReport(home);
    expect(report.health).toBe('degraded');
  });

  it('reports a self-consistent bundled install healthy without any release metadata', () => {
    const home = tempHome();
    writeBundledHome(home);
    const report = buildVersionReport(home);
    expect(report.productVersion).toBe('2.8.6');
    expect(report.releaseId).toBe(`bundled-2.8.6-${'3'.repeat(12)}`);
    // The file this report used to require is absent BY DESIGN for bundled installs.
    expect(fs.existsSync(path.join(home, '.pd', 'releases', report.releaseId))).toBe(false);
    expect(report.health).toBe('healthy');
  });

  it('reports corrupt health when a bundled release id does not embed the active version and digest', () => {
    const home = tempHome();
    writeBundledHome(home, { releaseId: `bundled-2.8.6-${'4'.repeat(12)}` });
    expect(buildVersionReport(home).health).toBe('corrupt');
  });

  it('reports corrupt health when a bundled release digest is not a 64-hex sha256', () => {
    const home = tempHome();
    writeBundledHome(home, { digest: 'nope', releaseId: 'bundled-2.8.6-nope' });
    expect(buildVersionReport(home).health).toBe('corrupt');
  });

  it('reports corrupt health when release metadata exists but disagrees with active.json', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    fs.writeFileSync(path.join(home, '.pd', 'releases', 'b'.repeat(64), 'metadata.json'), '{}');
    const report = buildVersionReport(home);
    expect(report.health).toBe('corrupt');
  });

  it('refuses a malformed active record loudly instead of guessing', () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pd', 'active.json'), JSON.stringify({ generation: 'four' }));
    try {
      buildVersionReport(home);
      throw new Error('expected VersionReportError');
    } catch (error) {
      expect(error).toBeInstanceOf(VersionReportError);
      expect((error as VersionReportError).reason).toBe('active_record_corrupt');
    }
  });
});

describe('lastTransaction journal derivation (ADR-0024 journal truth)', () => {
  function homeWithActiveRelease(): string {
    const home = tempHome();
    writeDualSlotHome(home);
    return home;
  }

  it('maps rolled_back to a successful rollback in the Console vocabulary', () => {
    const home = homeWithActiveRelease();
    writeJournal(path.join(home, '.pd'), 'update-1724600000-eeeeffff', [
      { to: 'planned', at: '2026-08-26T00:00:00Z', productVersion: '1.225.0' },
      { to: 'rolled_back', at: '2026-08-26T00:05:00Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724600000-eeeeffff', kind: 'rollback', outcome: 'succeeded' });
  });

  it('maps failed and refused terminals to their honest outcomes', () => {
    const home = homeWithActiveRelease();
    writeJournal(path.join(home, '.pd'), 'update-1724600000-eeeeffff', [
      { to: 'planned', at: '2026-08-26T00:00:00Z', productVersion: '1.225.0' },
      { to: 'failed', at: '2026-08-26T00:05:00Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724600000-eeeeffff', kind: 'failure', outcome: 'failed' });
    writeJournal(path.join(home, '.pd'), 'update-1724700000-11112222', [
      { to: 'planned', at: '2026-08-27T00:00:00Z', productVersion: '1.225.0' },
      { to: 'refused', at: '2026-08-27T00:00:30Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724700000-11112222', kind: 'refusal', outcome: 'refused' });
  });

  it('surfaces a non-terminal latest journal as incomplete instead of hiding the interruption', () => {
    const home = homeWithActiveRelease();
    writeJournal(path.join(home, '.pd'), 'update-1724600000-eeeeffff', [
      { to: 'planned', at: '2026-08-26T00:00:00Z', productVersion: '1.225.0' },
      { to: 'activated', at: '2026-08-26T00:04:00Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724600000-eeeeffff', kind: 'update', outcome: 'incomplete' });
  });

  it('tolerates a torn final journal line (crash artifact) and still reads the outcome', () => {
    const home = homeWithActiveRelease();
    const pdHome = path.join(home, '.pd');
    writeJournal(pdHome, 'update-1724600000-eeeeffff', [
      { to: 'planned', at: '2026-08-26T00:00:00Z', productVersion: '1.225.0' },
      { to: 'confirmed', at: '2026-08-26T00:05:00Z' },
    ]);
    fs.appendFileSync(path.join(pdHome, 'transactions', 'update-1724600000-eeeeffff.jsonl'), '{"to":"conf');
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724600000-eeeeffff', kind: 'update', outcome: 'succeeded' });
  });

  it('ignores journals outside the ReleaseManager update domain', () => {
    const home = homeWithActiveRelease();
    const pdHome = path.join(home, '.pd');
    fs.rmSync(path.join(pdHome, 'transactions'), { recursive: true, force: true });
    writeJournal(pdHome, 'install-1724600000-abcd1234', [
      { to: 'confirmed', at: '2026-08-26T00:05:00Z' },
    ]);
    writeJournal(pdHome, 'update-not-a-valid-id', [
      { to: 'confirmed', at: '2026-08-26T00:05:00Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction).toBeNull();
  });

  it('selects the latest journal by fact time, not by file enumeration order', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    const pdHome = path.join(home, '.pd');
    fs.rmSync(path.join(pdHome, 'transactions'), { recursive: true, force: true });
    writeJournal(pdHome, 'update-1724700000-11112222', [
      { to: 'confirmed', at: '2026-08-27T00:01:00Z' },
    ]);
    writeJournal(pdHome, 'update-1724600000-eeeeffff', [
      { to: 'confirmed', at: '2026-08-26T00:05:00Z' },
    ]);
    expect(buildVersionReport(home).lastTransaction)
      .toEqual({ id: 'update-1724700000-11112222', kind: 'update', outcome: 'succeeded' });
  });
});

describe('runtime layout version report (SPEC 12, installed ~/.pd/runtime layout)', () => {
  /** Mirrors the real installed layout: active.json + runtime/<component>/, no releases/, no logs/, no bootstrap/. */
  function writeRuntimeOnlyHome(home: string): void {
    const pdHome = path.join(home, '.pd');
    fs.mkdirSync(pdHome, { recursive: true });
    fs.writeFileSync(path.join(pdHome, 'active.json'), JSON.stringify({
      schemaVersion: 1,
      generation: 14,
      releaseId: 'bundled-1.74.1-5eb58e30bfad',
      releaseMetadataDigest: '5eb58e30bfad6205e3028b99fa7a3a6f67e138b9e97c7ed40b043ba9d8d85343',
      previousReleaseId: 'bundled-1.74.1-9bbf8abc3b86',
      transactionId: 'install-1789622247194-0346a565',
      productVersion: '1.74.1',
    }));
    fs.writeFileSync(path.join(pdHome, 'install.json'), JSON.stringify({ channel: 'stable', autoCheck: true }));
    const componentVersions: Readonly<Record<string, string>> = {
      'codex-adapter': '0.1.0',
      console: '0.1.0',
      core: '1.74.1',
      'host-runtime': '0.1.0',
      'install-layout': '0.2.0',
      'pd-cli': '1.74.1',
      plugin: '1.76.1',
      'release-manager': '1.74.1',
    };
    for (const [component, version] of Object.entries(componentVersions)) {
      const dir = path.join(pdHome, 'runtime', component);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@principles/${component}`, version }));
    }
    // The real runtime also carries non-package support directories.
    fs.mkdirSync(path.join(pdHome, 'runtime', 'bin'), { recursive: true });
  }

  it('reads component versions from the live runtime layout and stays explicit about unverifiable identity', () => {
    const home = tempHome();
    writeRuntimeOnlyHome(home);
    const report = buildVersionReport(home);
    expect(report).toMatchObject({
      productVersion: '1.74.1',
      releaseId: 'bundled-1.74.1-5eb58e30bfad',
      source: 'official-installer',
      generation: 14,
      channel: 'stable',
    });
    expect(report.components.plugin).toBe('1.76.1');
    expect(report.components.core).toBe('1.74.1');
    expect(report.components['pd-cli']).toBe('1.74.1');
    expect(report.components['release-manager']).toBe('1.74.1');
    expect(report.componentsSource).toBe('runtime');
    // Bundled installs carry no release metadata by design; their identity is
    // the self-describing releaseId + digest, which agrees here.
    expect(report.health).toBe('healthy');
    expect(report.lastTransaction).toBeNull();
  });

  it('degrades a malformed runtime component manifest to an omitted component instead of dying (PRI-833 review P1)', () => {
    const home = tempHome();
    writeRuntimeOnlyHome(home);
    // Exactly the corruption this command exists to diagnose: one live
    // component manifest is garbage. The report must survive with that
    // component omitted — not abort with state_corrupt.
    const corruptManifest = '{' + 'not-valid-json';
    fs.writeFileSync(path.join(home, '.pd', 'runtime', 'plugin', 'package.json'), corruptManifest);
    const report = buildVersionReport(home);
    expect(report.components.plugin).toBeUndefined();
    expect(report.components.core).toBe('1.74.1');
    expect(report.componentsSource).toBe('runtime');
    // Health is bound to the bundled identity, not to component manifests.
    expect(report.health).toBe('healthy');
  });

  it('falls back to the release cache per component when the runtime copy is missing (PRI-833 review P2)', () => {
    const home = tempHome();
    writeRuntimeOnlyHome(home);
    // Partially populated runtime: the core manifest vanished. The release
    // cache (active releaseId dir) still knows core's version.
    fs.rmSync(path.join(home, '.pd', 'runtime', 'core'), { recursive: true, force: true });
    const coreFallbackDir = path.join(home, '.pd', 'releases', 'bundled-1.74.1-5eb58e30bfad', 'core');
    fs.mkdirSync(coreFallbackDir, { recursive: true });
    fs.writeFileSync(path.join(coreFallbackDir, 'package.json'), JSON.stringify({ name: '@principles/core', version: '1.60.0' }));
    const report = buildVersionReport(home);
    expect(report.components.core).toBe('1.60.0');
    expect(report.components.plugin).toBe('1.76.1');
    expect(report.componentsSource).toBe('runtime');
  });

  it('prefers live runtime component manifests over the release cache when both exist', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    const pdHome = path.join(home, '.pd');
    fs.rmSync(path.join(pdHome, 'releases', 'b'.repeat(64), 'plugin'), { recursive: true, force: true });
    fs.mkdirSync(path.join(pdHome, 'runtime', 'plugin'), { recursive: true });
    fs.writeFileSync(path.join(pdHome, 'runtime', 'plugin', 'package.json'), JSON.stringify({ version: '1.999.0' }));
    const report = buildVersionReport(home);
    expect(report.health).toBe('healthy');
    expect(report.componentsSource).toBe('runtime');
    expect(report.components.plugin).toBe('1.999.0');
  });

  it('keeps the release-cache fallback for installs without a runtime directory', () => {
    const home = tempHome();
    writeDualSlotHome(home);
    const report = buildVersionReport(home);
    expect(report.health).toBe('healthy');
    expect(report.componentsSource).toBe('release-cached');
    expect(report.components.plugin).toBe('1.76.1');
  });
});
