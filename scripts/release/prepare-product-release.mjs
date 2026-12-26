#!/usr/bin/env node
/**
 * Prepare a product release commit on a branch:
 *   1. Bump the root `package.json` version (patch | minor | major).
 *   2. If `.changeset/` has no pending changeset targeting
 *      `create-principles-disciple`, create `.changeset/release-stamp-<x-y-z>.md`.
 *
 * Pure filesystem logic; git/PR/lockfile steps live in
 * `.github/workflows/prepare-product-release.yml`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { STRICT_SEMVER } from '../lib/product-version-order.mjs';
import { PENDING_DATA_SCHEMA_FLOOR, readDeclaredDataSchemaFloor } from './data-schema-floor.mjs';

const VALID_BUMPS = new Set(['patch', 'minor', 'major']);

/**
 * Bump a strict `x.y.z` semver string.
 *
 * @param {string} currentVersion
 * @param {'patch'|'minor'|'major'} bump
 * @returns {string}
 */
export function bumpProductVersion(currentVersion, bump) {
  const match = STRICT_SEMVER.exec(String(currentVersion));
  if (match === null) {
    throw new Error(`not a strict x.y.z version: ${JSON.stringify(String(currentVersion))}`);
  }
  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`invalid bump type: ${JSON.stringify(String(bump))} (expected patch, minor, or major)`);
  }
  const major = BigInt(match[1]);
  const minor = BigInt(match[2]);
  const patch = BigInt(match[3]);
  if (bump === 'major') return `${major + 1n}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

/**
 * Return true when `.changeset/` contains at least one pending changeset
 * targeting `create-principles-disciple`.
 *
 * @param {string} changesetDir
 * @returns {boolean}
 */
export function hasPendingInstallerChangeset(changesetDir) {
  if (!fs.existsSync(changesetDir)) return false;
  const entries = fs.readdirSync(changesetDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;
    const raw = fs.readFileSync(path.join(changesetDir, entry.name), 'utf8');
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!fmMatch) continue;
    const frontmatter = fmMatch[1];
    if (/^\s*['"]?create-principles-disciple['"]?\s*:/m.test(frontmatter)) {
      return true;
    }
  }
  return false;
}

/**
 * Update root `package.json` version and ensure a pending changeset exists
 * for `create-principles-disciple`.
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {'patch'|'minor'|'major'} [options.bump='patch']
 * @param {string} [options.summary='Product release']
 */
export function prepareProductRelease({ repoRoot, bump = 'patch', summary = 'Product release' }) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const previousVersion = String(pkg.version ?? '');
  const nextVersion = bumpProductVersion(previousVersion, bump);
  if (pkg.dataSchemaForwardReadableFrom === PENDING_DATA_SCHEMA_FLOOR) {
    pkg.dataSchemaForwardReadableFrom = nextVersion;
  } else {
    readDeclaredDataSchemaFloor(pkg.dataSchemaForwardReadableFrom, previousVersion);
  }
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  const changesetDir = path.join(repoRoot, '.changeset');
  const stampFile = `release-stamp-${nextVersion.replace(/\./g, '-')}.md`;
  const changesetPath = path.join(changesetDir, stampFile);
  let createdChangeset = false;

  if (!hasPendingInstallerChangeset(changesetDir)) {
    fs.mkdirSync(changesetDir, { recursive: true });
    const cleanSummary = String(summary ?? '').trim() || 'Product release';
    const content = [
      '---',
      `"create-principles-disciple": ${bump}`,
      '---',
      '',
      cleanSummary,
      '',
    ].join('\n');
    fs.writeFileSync(changesetPath, content, 'utf8');
    createdChangeset = true;
  }

  return {
    previousVersion,
    nextVersion,
    bump,
    branchName: `release/prepare-v${nextVersion}`,
    createdChangeset,
    changesetPath: createdChangeset ? changesetPath : null,
  };
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const invokedAsScript =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const repoRoot = path.resolve(argValue('--root') ?? process.cwd());
  const bump = argValue('--bump') ?? 'patch';
  const summary = argValue('--summary') ?? 'Product release';
  const outputPath = argValue('--github-output') ?? process.env.GITHUB_OUTPUT;

  const result = prepareProductRelease({ repoRoot, bump, summary });

  if (outputPath) {
    const lines = [
      `previous_version=${result.previousVersion}`,
      `next_version=${result.nextVersion}`,
      `branch_name=${result.branchName}`,
      `created_changeset=${result.createdChangeset ? 'true' : 'false'}`,
      `changeset_path=${result.changesetPath ? path.relative(repoRoot, result.changesetPath).replace(/\\/g, '/') : ''}`,
    ];
    fs.appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  }

  console.log(
    `Prepared product release: ${result.previousVersion} -> ${result.nextVersion} (branch ${result.branchName}, createdChangeset=${result.createdChangeset})`,
  );
}
