import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as jsyamlNs from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { decideAutoMetadataDispatch } from '../release/decide-auto-metadata-dispatch.mjs';
import {
  bumpProductVersion,
  hasPendingInstallerChangeset,
  prepareProductRelease,
} from '../release/prepare-product-release.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

// Match scripts/__tests__/release-workflows.test.ts js-yaml interop.
const ns = jsyamlNs as unknown as Record<string, unknown>;
const defaultExport = ns.default as Record<string, unknown> | undefined;
const yamlLoad: (text: string) => unknown =
  typeof ns.load === 'function'
    ? (ns.load as (text: string) => unknown)
    : typeof defaultExport?.load === 'function'
      ? (defaultExport.load as (text: string) => unknown)
      : () => {
          throw new Error('js-yaml load export not found');
        };

function loadWorkflow(rel: string): Record<string, unknown> {
  const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  const doc = yamlLoad(text);
  if (typeof doc !== 'object' || doc === null) {
    throw new Error(`${rel} did not parse to a mapping`);
  }
  return doc as Record<string, unknown>;
}

const tempDirs: string[] = [];

function makeTempRepo(version: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-streamline-'));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'test-root', version }, null, 2)}\n`,
    'utf8',
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('decideAutoMetadataDispatch', () => {
  it('skips when skip_release_metadata is true (boolean or string)', () => {
    for (const flag of [true, 'true', 'TRUE']) {
      const res = decideAutoMetadataDispatch({
        skipReleaseMetadata: flag,
        cohortProductVersion: '2.15.0',
        liveProductVersion: '2.14.0',
        forwardReadableFrom: '2.14.0',
      });
      expect(res.shouldDispatch).toBe(false);
      expect(res.reason).toBe('skipped_by_input');
    }
  });

  it('skips when cohort root version is invalid semver', () => {
    const res = decideAutoMetadataDispatch({
      skipReleaseMetadata: false,
      cohortProductVersion: '2.15.0-beta.1',
      liveProductVersion: '2.14.0',
      forwardReadableFrom: '2.14.0',
    });
    expect(res.shouldDispatch).toBe(false);
    expect(res.reason).toBe('invalid_cohort_version');
  });

  it('skips when live stable productVersion is missing or invalid', () => {
    for (const live of ['', null, undefined, 'invalid']) {
      const res = decideAutoMetadataDispatch({
        skipReleaseMetadata: false,
        cohortProductVersion: '2.15.0',
        liveProductVersion: live,
        forwardReadableFrom: '2.14.0',
      });
      expect(res.shouldDispatch).toBe(false);
      expect(res.reason).toBe('invalid_live_version');
    }
  });

  it('skips cleanly on pure sub-package release when root version is unchanged', () => {
    const res = decideAutoMetadataDispatch({
      skipReleaseMetadata: false,
      cohortProductVersion: '2.14.0',
      liveProductVersion: '2.14.0',
      forwardReadableFrom: '2.13.0',
    });
    expect(res.shouldDispatch).toBe(false);
    expect(res.reason).toBe('root_version_unchanged');
  });

  it('skips when cohort root version is behind live stable version', () => {
    const res = decideAutoMetadataDispatch({
      skipReleaseMetadata: false,
      cohortProductVersion: '2.13.9',
      liveProductVersion: '2.14.0',
      forwardReadableFrom: '2.13.0',
    });
    expect(res.shouldDispatch).toBe(false);
    expect(res.reason).toBe('cohort_behind_live');
  });

  it('skips when compatibility.dataSchemaForwardReadableFrom is missing or invalid', () => {
    for (const forwardFrom of ['', null, undefined, 'latest']) {
      const res = decideAutoMetadataDispatch({
        skipReleaseMetadata: false,
        cohortProductVersion: '2.15.0',
        liveProductVersion: '2.14.0',
        forwardReadableFrom: forwardFrom,
      });
      expect(res.shouldDispatch).toBe(false);
      expect(res.reason).toBe('invalid_forward_readable_from');
    }
  });

  it('dispatches when cohort version strictly advances past live stable version', () => {
    const res = decideAutoMetadataDispatch({
      skipReleaseMetadata: false,
      cohortProductVersion: '2.14.10',
      liveProductVersion: '2.14.9',
      forwardReadableFrom: '2.13.0',
    });
    expect(res.shouldDispatch).toBe(true);
    expect(res.reason).toBe('product_version_advanced');
    expect(res.cohortProductVersion).toBe('2.14.10');
    expect(res.liveProductVersion).toBe('2.14.9');
    expect(res.dataSchemaForwardReadableFrom).toBe('2.13.0');
  });

  it('orders components numerically (1.1000.1 < 2.0.0) using compareProductVersions', () => {
    const res = decideAutoMetadataDispatch({
      skipReleaseMetadata: false,
      cohortProductVersion: '2.0.0',
      liveProductVersion: '1.1000.1',
      forwardReadableFrom: '1.999.0',
    });
    expect(res.shouldDispatch).toBe(true);
    expect(res.reason).toBe('product_version_advanced');
  });
});

describe('prepareProductRelease', () => {
  it('bumps patch, minor, and major versions strictly', () => {
    expect(bumpProductVersion('2.14.0', 'patch')).toBe('2.14.1');
    expect(bumpProductVersion('2.14.3', 'minor')).toBe('2.15.0');
    expect(bumpProductVersion('2.14.3', 'major')).toBe('3.0.0');
    expect(() => bumpProductVersion('2.14.0-rc.1', 'patch')).toThrow(/strict x\.y\.z/);
    expect(() => bumpProductVersion('2.14.0', 'invalid' as 'patch')).toThrow(/invalid bump/);
  });

  it('updates root package.json and creates .changeset/release-stamp-<x-y-z>.md when none exists', () => {
    const root = makeTempRepo('2.14.0');
    const result = prepareProductRelease({
      repoRoot: root,
      bump: 'minor',
      summary: 'Release minor features',
    });

    expect(result.previousVersion).toBe('2.14.0');
    expect(result.nextVersion).toBe('2.15.0');
    expect(result.branchName).toBe('release/prepare-v2.15.0');
    expect(result.createdChangeset).toBe(true);

    const updatedPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(updatedPkg.version).toBe('2.15.0');

    const csPath = path.join(root, '.changeset', 'release-stamp-2-15-0.md');
    expect(result.changesetPath).toBe(csPath);
    expect(fs.readFileSync(csPath, 'utf8')).toBe(
      '---\n"create-principles-disciple": minor\n---\n\nRelease minor features\n',
    );
  });

  it('does not create a duplicate changeset when create-principles-disciple already has one', () => {
    const root = makeTempRepo('2.14.0');
    const csDir = path.join(root, '.changeset');
    fs.mkdirSync(csDir, { recursive: true });
    fs.writeFileSync(
      path.join(csDir, 'existing.md'),
      '---\n"create-principles-disciple": patch\n---\n\nExisting change\n',
      'utf8',
    );
    expect(hasPendingInstallerChangeset(csDir)).toBe(true);

    const result = prepareProductRelease({ repoRoot: root, bump: 'patch', summary: 'Ignored' });
    expect(result.createdChangeset).toBe(false);
    expect(result.changesetPath).toBeNull();
    expect(fs.existsSync(path.join(csDir, 'release-stamp-2-14-1.md'))).toBe(false);
  });

  it('ignores changesets that target only other packages or README.md', () => {
    const root = makeTempRepo('2.14.0');
    const csDir = path.join(root, '.changeset');
    fs.mkdirSync(csDir, { recursive: true });
    fs.writeFileSync(path.join(csDir, 'README.md'), 'create-principles-disciple: patch\n', 'utf8');
    fs.writeFileSync(
      path.join(csDir, 'other-pkg.md'),
      '---\n"@principles/pd-cli": patch\n---\n\nOther package change\n',
      'utf8',
    );
    expect(hasPendingInstallerChangeset(csDir)).toBe(false);
  });
});

describe('release pipeline streamline workflows', () => {
  it('release-reproducibility-full.yml drops macos-15-intel and parallelizes junction-gate-windows', () => {
    type Job = {
      needs?: string | string[];
      'runs-on'?: string;
      'timeout-minutes'?: number;
      strategy?: { matrix?: { runner?: string[]; node?: string[] } };
      steps?: Array<{ name?: string; run?: string; uses?: string; with?: Record<string, unknown> }>;
    };
    const doc = loadWorkflow('.github/workflows/release-reproducibility-full.yml') as {
      jobs?: Record<string, Job>;
    };
    const jobs = doc.jobs ?? {};
    const runners = jobs['native-release-matrix']?.strategy?.matrix?.runner;
    expect(runners).toEqual(['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-latest']);
    expect(runners).not.toContain('macos-15-intel');
    expect(jobs['native-release-matrix']?.['runs-on']).toContain('vars.MACOS_RUNNER');
    expect(jobs['native-release-matrix']?.['runs-on']).toContain('skip_macos_gate');
    expect(jobs['windows-asset']?.['runs-on']).toBe('windows-2025');

    const upgradeSteps = jobs['upgrade-gate-windows']?.steps ?? [];
    expect(upgradeSteps.some((s) => (s.run ?? '').includes('tests/release-junction-lifecycle.test.ts'))).toBe(false);

    const junctionJob = jobs['junction-gate-windows'];
    expect(junctionJob).toBeDefined();
    expect(junctionJob?.needs).toBe('windows-asset');
    expect(junctionJob?.['runs-on']).toBe('windows-2025');
    expect(junctionJob?.['timeout-minutes']).toBe(90);

    const junctionSteps = junctionJob?.steps ?? [];
    const download = junctionSteps.find((s) => String(s.uses ?? '').startsWith('actions/download-artifact'));
    expect(download?.with?.name).toBe('release-asset-windows');
    expect(
      junctionSteps.some((s) => (s.run ?? '').includes('tests/release-junction-lifecycle.test.ts')),
    ).toBe(true);
  });

  it('publish-npm.yml adds skip_release_metadata input and dispatch-release-metadata job', () => {
    type Job = {
      needs?: string[];
      permissions?: Record<string, string>;
      if?: string;
      steps?: Array<{ name?: string; run?: string; if?: string; env?: Record<string, string> }>;
    };
    const doc = loadWorkflow('.github/workflows/publish-npm.yml') as {
      on?: Record<string, { inputs?: Record<string, { type?: string; default?: unknown; required?: boolean }> }>;
      jobs?: Record<string, Job>;
    };
    const onBlock = (doc.on ?? (doc as Record<string, unknown>)[String(true)]) as {
      workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: unknown; required?: boolean }> };
    };
    const skipInput = onBlock?.workflow_dispatch?.inputs?.skip_release_metadata;
    expect(skipInput).toMatchObject({ type: 'boolean', default: false, required: false });

    expect(onBlock?.workflow_dispatch?.inputs?.skip_macos_assets).toMatchObject({ type: 'boolean', default: true, required: false });
    expect(onBlock?.workflow_dispatch?.inputs?.skip_macos_gate).toMatchObject({ type: 'boolean', default: false, required: false });

    const job = doc.jobs?.['dispatch-release-metadata'];
    expect(job).toBeDefined();
    expect(job?.needs).toEqual(['resolve-cohort', 'publish-full-product', 'codex-plugin-delivery-verify']);
    expect(job?.permissions).toEqual({ contents: 'read', actions: 'write' });
    const dispatch = job?.steps?.find(step => step.name === 'Dispatch release-metadata.yml (stable)');
    expect(dispatch?.env?.SKIP_MACOS_ASSETS).toBe("${{ github.event.inputs.skip_macos_assets != 'false' || vars.SKIP_MACOS_GATE == 'true' }}");

    const raw = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/publish-npm.yml'), 'utf8');
    expect(raw).toContain('decide-auto-metadata-dispatch.mjs');
    expect(raw).toContain(
      'gh workflow run release-metadata.yml --ref main -f channel=stable -f mode=publish -f product_version=auto -f cohort_sha="$COHORT_SHA" -f data_schema_forward_readable_from="$FORWARD_FROM" -f skip_macos_assets="$SKIP_MACOS_ASSETS"',
    );
  });

  it('release metadata waives macOS by default and on schedules, with explicit opt-in and emergency override', () => {
    type Job = { 'runs-on'?: string; steps?: Array<{ name?: string; if?: string }> };
    const doc = loadWorkflow('.github/workflows/release-metadata.yml') as {
      on?: Record<string, { inputs?: Record<string, { type?: string; default?: unknown; required?: boolean }> }>;
      jobs?: Record<string, Job>;
    };
    const onBlock = (doc.on ?? (doc as Record<string, unknown>)[String(true)]) as {
      workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: unknown; required?: boolean }> };
    };
    expect(onBlock?.workflow_dispatch?.inputs?.skip_macos_assets).toMatchObject({ type: 'boolean', default: true, required: false });
    // Workflow-dispatch event inputs are strings; schedules have no inputs.
    // Only an explicit false requests macOS, unless the existing emergency variable is true.
    const waiver = "github.event.inputs.skip_macos_assets != 'false' || vars.SKIP_MACOS_GATE == 'true'";
    const build = doc.jobs?.['build-asset'];
    expect(build?.['runs-on']).toContain(`(${waiver}) && 'ubuntu-latest' || vars.MACOS_RUNNER || 'macos-latest'`);
    const steps = build?.steps ?? [];
    expect(steps.length).toBeGreaterThan(1);
    expect(steps[0]?.name).toBe('Note waived darwin/arm64 release asset');
    expect(steps[0]?.if).toContain(`matrix.platform == 'darwin' && (${waiver})`);
    for (const step of steps.slice(1)) {
      expect(step.if).toContain(`!(matrix.platform == 'darwin' && (${waiver}))`);
    }
  });

  it('prepare-product-release.yml pins checkout/setup-node to ci.yml SHAs and never auto-merges', () => {
    const rel = '.github/workflows/prepare-product-release.yml';
    const doc = loadWorkflow(rel) as {
      on?: Record<string, unknown>;
      jobs?: Record<string, { steps?: Array<{ run?: string }> }>;
    };
    const onBlock = (doc.on ?? (doc as Record<string, unknown>)[String(true)]) as {
      workflow_dispatch?: {
        inputs?: {
          bump?: { type?: string; default?: string; options?: string[] };
          summary?: { default?: string };
        };
      };
    };
    expect(onBlock.workflow_dispatch?.inputs?.bump?.options).toEqual(['patch', 'minor', 'major']);
    expect(onBlock.workflow_dispatch?.inputs?.bump?.default).toBe('patch');
    expect(onBlock.workflow_dispatch?.inputs?.summary?.default).toBe('Product release');

    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const ci = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    for (const action of ['actions/checkout', 'actions/setup-node']) {
      const ciPin = ci.match(new RegExp(`${action.replace('/', '\\/')}@([0-9a-f]{40})`));
      const prPin = raw.match(new RegExp(`${action.replace('/', '\\/')}@([0-9a-f]{40})`));
      expect(ciPin, `${action} missing in ci.yml`).not.toBeNull();
      expect(prPin, `${action} missing in prepare-product-release.yml`).not.toBeNull();
      expect(prPin?.[1]).toBe(ciPin?.[1]);
    }
    expect(raw).toContain('npm install --package-lock-only --ignore-scripts --no-audit --no-fund');
    expect(raw).toContain('PD_VERSION_PR_TOKEN');
    expect(raw).toContain('release/prepare-v');
    expect(raw).not.toContain('gh pr merge');
    expect(raw).not.toContain('--auto');
  });
});
