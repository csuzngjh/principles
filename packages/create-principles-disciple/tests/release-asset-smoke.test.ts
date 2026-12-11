import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extract as extractTar } from 'tar';
import { isReleaseReadPathContained } from './release-containment';
import { cleanupReleaseSmokeRoot } from './release-smoke-cleanup';

const INSTALLER_DIR = path.resolve(__dirname, '..');
const COMPONENT_NAMES = ['plugin', 'console', 'core', 'pd-cli', 'host-runtime', 'install-layout', 'pd-mcp-server'];
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pd-release-smoke-'));
// CI builds the publication twice, byte-compares the archives, then points
// this smoke at the second build via PD_RELEASE_SMOKE_PUBLICATION. Every
// assertion below (digest, safe extract, no-symlink, no-npm install) still
// runs against the provided publication — only the internal build is skipped.
// The env-provided directory is a read-only input: child processes spawned by
// this file only ever receive mkdtemp-derived paths, never env values.
const providedPublication = process.env.PD_RELEASE_SMOKE_PUBLICATION;
if (providedPublication !== undefined) {
  if (!path.isAbsolute(providedPublication) || path.basename(providedPublication).startsWith('-')) {
    throw new Error(`PD_RELEASE_SMOKE_PUBLICATION must be an absolute directory path: ${providedPublication}`);
  }
  if (!fs.existsSync(path.join(providedPublication, 'asset.tar'))
    || !fs.existsSync(path.join(providedPublication, 'asset.tar.sha256'))) {
    throw new Error(`PD_RELEASE_SMOKE_PUBLICATION does not contain asset.tar and asset.tar.sha256: ${providedPublication}`);
  }
}
const buildPublicationInternally = providedPublication === undefined;
const internalPublicationDir = path.join(root, 'asset');
// Canonicalize the CI-provided directory: on Windows it arrives with mixed
// separators (`D:\a\_temp/pd-publication-two`), which never lexically
// matches the resolved read paths below (see release-containment.ts).
const publicationDir = buildPublicationInternally
  ? internalPublicationDir
  : path.resolve(providedPublication);
const assetDir = path.join(root, 'extracted');
const homeDir = path.join(root, 'home');
const workspaceDir = path.join(root, 'workspace');
const binDir = path.join(root, 'bin');
const npmMarker = path.join(root, 'npm-invoked');

// Entry validation is done inline at each use site: resolve the path,
async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

// Phase timing: CI previously had no visibility into which smoke stage
// consumed the job budget (the full-matrix timeout cancelled Windows jobs
// mid-smoke with no diagnostics). Logs go to stdout in a fixed
// `[release-smoke] <phase>: Ns` shape; values are durations only.
function timePhase<T>(phase: string, run: () => T): T {
  const startedAt = Date.now();
  try {
    return run();
  } finally {
    console.log(`[release-smoke] ${phase}: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  }
}

async function timePhaseAsync<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    console.log(`[release-smoke] ${phase}: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  }
}

beforeAll(async () => {
  if (buildPublicationInternally) {
    const before = COMPONENT_NAMES.filter(name => fs.existsSync(path.join(INSTALLER_DIR, name, 'node_modules')));
    // Entry validation inline: resolve, require containment under the
    // installer root, and require existence before child-process use.
    const builderEntry = path.resolve(path.join(INSTALLER_DIR, 'scripts', 'build-self-contained-release.mjs'));
    if (!builderEntry.startsWith(INSTALLER_DIR + path.sep) || !fs.existsSync(builderEntry)) {
      throw new Error(`Builder entry is missing or outside ${INSTALLER_DIR}: ${builderEntry}`);
    }
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    // PRI-874: the installer refuses unstamped payloads, so the internal
    // publication must be built exactly like release CI builds it — product
    // version from the root-manifest resolver, source commit from the real
    // checkout HEAD — both stamped into _release/product-identity.json.
    const repoRoot = path.resolve(INSTALLER_DIR, '..', '..');
    const { stdout: resolvedVersion } = await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts', 'resolve-product-version.mjs')], { cwd: repoRoot, timeout: 60_000, encoding: 'utf8' });
    const { stdout: headCommit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: 60_000, encoding: 'utf8' });
    await timePhaseAsync('internal-build', () => execFileAsync(process.execPath, [builderEntry, '--output', internalPublicationDir, '--product-version', resolvedVersion.trim(), '--source-commit', headCommit.trim()], {
      cwd: INSTALLER_DIR,
      env: { ...process.env, SOURCE_DATE_EPOCH: '1700000000' },
      // Registry-latency headroom (PRI-634-F CI): the builder serially runs
      // per-component npm ci (900s cap each); 600s for the WHOLE build was
      // exceeded in the 2026-09-04 slow-registry window. 30 min = hook budget.
      timeout: 1_800_000,
    }));
    expect(COMPONENT_NAMES.filter(name => fs.existsSync(path.join(INSTALLER_DIR, name, 'node_modules')))).toEqual(before);
  }
  // Verify the published archive against its detached digest with the
  // containment check inline: both resolved read paths must land inside the
  // allowed roots (the test root / CI-provided publication) before any read.
  const allowedRoots = buildPublicationInternally ? [root] : [root, publicationDir];
  const publishedArchive = path.resolve(path.join(publicationDir, 'asset.tar'));
  const publishedDigestSidecar = path.resolve(path.join(publicationDir, 'asset.tar.sha256'));
  for (const readPath of [publishedArchive, publishedDigestSidecar]) {
    if (!isReleaseReadPathContained(readPath, allowedRoots)) {
      throw new Error(`Refusing to read outside the allowed roots: ${readPath}`);
    }
  }
  await timePhaseAsync('digest-verify', async () => {
    const expectedDigest = fs.readFileSync(publishedDigestSidecar, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(expectedDigest) || await sha256File(publishedArchive) !== expectedDigest) {
      throw new Error('Release archive digest mismatch');
    }
  });
  timePhase('extract', () => {
    fs.mkdirSync(assetDir);
    extractTar({
      cwd: assetDir,
      file: publishedArchive,
      preservePaths: false,
      strict: true,
      sync: true,
      onentry: (entry) => {
        expect(path.isAbsolute(entry.path)).toBe(false);
        expect(entry.path.split('/')).not.toContain('..');
        expect(['SymbolicLink', 'Link']).not.toContain(entry.type);
      },
    });
  });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const openclaw = path.join(binDir, process.platform === 'win32' ? 'openclaw.cmd' : 'openclaw');
  fs.writeFileSync(openclaw, process.platform === 'win32' ? '@echo off\r\necho openclaw 1.0.0\r\n' : '#!/bin/sh\necho openclaw 1.0.0\n');
  const npm = path.join(binDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
  fs.writeFileSync(npm, process.platform === 'win32' ? `@echo off\r\n>"${npmMarker}" echo invoked\r\nexit /b 97\r\n` : `#!/bin/sh\nprintf invoked > "${npmMarker}"\nexit 97\n`);
  if (process.platform !== 'win32') {
    fs.chmodSync(openclaw, 0o755);
    fs.chmodSync(npm, 0o755);
  }
}, 1_800_000);

// Cleanup is hygiene, not correctness: it runs strictly after every
// assertion has completed, so a leftover temp dir (Windows AV/indexer
// handle locks) degrades to a loud warning instead of failing the gate.
afterAll(() => {
  timePhase('cleanup', () => {
    cleanupReleaseSmokeRoot(root, {
      log: (message) => console.warn(message),
      // Ephemeral CI runners discard the machine (and the temp root) when
      // the job ends; measured cost of the recursive delete there was 30+
      // minutes on windows-2025 + Node 22 until the job timeout killed it
      // (run 33239467277) — pure hygiene loss with zero correctness value.
      skip: process.env.CI === 'true' && process.platform === 'win32',
    });
  });
}, 300_000);

describe('production self-contained release asset', () => {
  it('rejects a tampered published archive before extraction', async () => {
    await timePhaseAsync('tamper-check', async () => {
      const tamperedArchive = path.resolve(path.join(root, 'tampered.tar'));
      const digestSidecar = path.resolve(path.join(publicationDir, 'asset.tar.sha256'));
      // Both read paths stay inside the allowed roots by construction; assert
      // it explicitly before reading. The allowed set matches beforeAll: the
      // CI-provided publication lives OUTSIDE the test root, so it must be
      // included when present. isReleaseReadPathContained canonicalizes both
      // sides (mixed-separator env input, see release-containment.ts).
      const allowedRoots = buildPublicationInternally ? [root] : [root, publicationDir];
      for (const readPath of [tamperedArchive, digestSidecar]) {
        expect(isReleaseReadPathContained(readPath, allowedRoots), readPath).toBe(true);
      }
      fs.copyFileSync(path.join(publicationDir, 'asset.tar'), tamperedArchive);
      fs.appendFileSync(tamperedArchive, 'tampered');

      // The truncated copy must fail the detached-digest check — the negative
      // control for the beforeAll verification.
      const expectedDigest = fs.readFileSync(digestSidecar, 'utf8').trim();
      await expect(sha256File(tamperedArchive)).resolves.not.toBe(expectedDigest);
    });
  }, 600_000);

  it('preserves source component identity without consulting registry state', () => {
    const sourcePackage: unknown = JSON.parse(fs.readFileSync(path.resolve(INSTALLER_DIR, '..', 'openclaw-plugin', 'package.json'), 'utf8'));
    const assetPackage: unknown = JSON.parse(fs.readFileSync(path.join(assetDir, 'plugin', 'package.json'), 'utf8'));
    const sourceVersion = typeof sourcePackage === 'object' && sourcePackage !== null && Object.hasOwn(sourcePackage, 'version')
      ? Reflect.get(sourcePackage, 'version')
      : undefined;
    expect(typeof sourceVersion).toBe('string');
    expect(assetPackage).toMatchObject({ version: sourceVersion });
  });

  it('ships the shared MCP server component with its runtime dependencies', () => {
    // Gate 4 (PRI-1071): release assets must carry the MCP server payload and
    // its vendored SDK deps — the self-contained installer only checks for
    // declared dependency directories, never installs from the registry.
    const mcpDir = path.join(assetDir, 'pd-mcp-server');
    expect(fs.existsSync(path.join(mcpDir, 'dist', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(mcpDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(mcpDir, 'node_modules', '@modelcontextprotocol', 'server'))).toBe(true);
    expect(fs.existsSync(path.join(mcpDir, 'node_modules', 'zod'))).toBe(true);
  });

  it('ships the OpenClaw MCP launcher its shipped manifest declares', () => {
    // Regression guard for the published 2.8.0 defect: bundle-plugin.mjs
    // staged the plugin without its mcp/ tree, so the archive carried
    // openclaw.plugin.json declaring mcpServers → ./mcp/launcher.cjs while the
    // file itself was absent. OpenClaw then fails to spawn the server and
    // pd_recall_principle_pains never appears in the tool list.
    const shippedManifest: unknown = JSON.parse(fs.readFileSync(path.join(assetDir, 'plugin', 'openclaw.plugin.json'), 'utf8'));
    const mcpServers = typeof shippedManifest === 'object' && shippedManifest !== null && Object.hasOwn(shippedManifest, 'mcpServers')
      ? Reflect.get(shippedManifest, 'mcpServers')
      : undefined;
    const declaredArgs: unknown[] = [];
    if (typeof mcpServers === 'object' && mcpServers !== null) {
      for (const server of Object.values(mcpServers)) {
        if (typeof server === 'object' && server !== null && Object.hasOwn(server, 'args')) {
          const args = Reflect.get(server, 'args');
          if (Array.isArray(args)) declaredArgs.push(...args);
        }
      }
    }
    const relativeEntries = declaredArgs.filter((arg): arg is string => typeof arg === 'string' && arg.startsWith('./'));
    expect(relativeEntries).toContain('./mcp/launcher.cjs');
    for (const entry of relativeEntries) {
      expect(fs.existsSync(path.join(assetDir, 'plugin', entry)), entry).toBe(true);
    }
    expect(fs.existsSync(path.join(assetDir, 'plugin', 'mcp', 'launcher.cjs'))).toBe(true);
  });

  it('contains no symlinks after build-only npm links are removed', () => {
    timePhase('symlink-scan', () => {
      const visit = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const entryPath = path.join(directory, entry.name);
          expect(fs.lstatSync(entryPath).isSymbolicLink(), entryPath).toBe(false);
          if (entry.isDirectory()) visit(entryPath);
        }
      };
      visit(assetDir);
    });
  }, 30_000);

  it('installs from pipeline output without invoking npm', async () => {
    // Entry validation inline: resolve, require containment under the
    // installer root, and require existence before child-process use.
    const installerEntry = path.resolve(path.join(INSTALLER_DIR, 'dist', 'installer.js'));
    if (!installerEntry.startsWith(INSTALLER_DIR + path.sep) || !fs.existsSync(installerEntry)) {
      throw new Error(`CLI build output is missing or outside ${INSTALLER_DIR}: ${installerEntry}`);
    }
    const installerModule = pathToFileURL(installerEntry).href;
    const resultMarker = '__PD_INSTALL_RESULT__';
    const runner = `import { install } from ${JSON.stringify(installerModule)};\nconst result=await install({language:'en',mode:'force',workspaceDir:process.argv[1],channels:['prompt','defer_archive','code_tool_hook'],overwriteConfig:false,host:'openclaw',stopGateway:false},process.argv[2],{quiet:true,nonInteractive:true});\nprocess.stdout.write(${JSON.stringify(resultMarker)}+JSON.stringify(result));`;
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const { stdout } = await timePhaseAsync('installer-run', () => execFileAsync(
      process.execPath,
      ['--input-type=module', '--eval', runner, workspaceDir, assetDir],
      {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, PD_SKIP_NPM_UPGRADE: '1', PD_SKIP_GLOBAL_SHIM: '1' },
        timeout: 600_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    ));
    const markerIndex = stdout.lastIndexOf(resultMarker);
    expect(markerIndex).toBeGreaterThanOrEqual(0);
    // The JSON output may be followed by autolaunch text (console open
    // messages not suppressed during --json mode on some platforms), so
    // parse only from the marker to the last closing brace.
    const jsonStart = markerIndex + resultMarker.length;
    const jsonEnd = stdout.lastIndexOf('}') + 1;
    const result: unknown = JSON.parse(stdout.slice(jsonStart, jsonEnd));
    if (typeof result === 'object' && result !== null && Object.hasOwn(result, 'success') && Reflect.get(result, 'success') !== true) {
      throw new Error(`Self-contained asset install failed: ${JSON.stringify(result)}`);
    }
    expect(result).toMatchObject({ success: true, components: { plugin: 'verified', console: 'configured' }, verification: { runtimeChain: 'passed' } });
    expect(fs.existsSync(npmMarker)).toBe(false);
    // Gate 4 (PRI-1071): the installed runtime exposes the canonical MCP entry.
    expect(fs.existsSync(path.join(homeDir, '.pd', 'runtime', 'pd-mcp-server', 'dist', 'index.js'))).toBe(true);
  }, 600_000);
});
