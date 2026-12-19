#!/usr/bin/env node
/**
 * Pure decision helper for auto-dispatching `release-metadata.yml` after
 * `publish-npm.yml` finishes publishing a cohort.
 *
 * A pure sub-package release (where root `package.json` version did not
 * advance past `targets/channels/stable.json`'s `productVersion`) cleanly
 * skips metadata publication.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareProductVersions, STRICT_SEMVER } from '../lib/product-version-order.mjs';

/**
 * Decide whether to dispatch `release-metadata.yml` for the `stable` channel.
 *
 * @param {object} input
 * @param {boolean|string} [input.skipReleaseMetadata=false]
 * @param {string|null|undefined} input.cohortProductVersion
 * @param {string|null|undefined} input.liveProductVersion
 * @param {string|null|undefined} input.forwardReadableFrom
 * @returns {{
 *   shouldDispatch: boolean,
 *   reason:
 *     | 'skipped_by_input'
 *     | 'invalid_cohort_version'
 *     | 'invalid_live_version'
 *     | 'root_version_unchanged'
 *     | 'cohort_behind_live'
 *     | 'invalid_forward_readable_from'
 *     | 'product_version_advanced',
 *   message: string,
 *   cohortProductVersion: string,
 *   liveProductVersion: string,
 *   dataSchemaForwardReadableFrom: string,
 * }}
 */
export function decideAutoMetadataDispatch({
  skipReleaseMetadata = false,
  cohortProductVersion,
  liveProductVersion,
  forwardReadableFrom,
}) {
  const skipped =
    skipReleaseMetadata === true ||
    String(skipReleaseMetadata ?? '').trim().toLowerCase() === 'true';
  const cohort = cohortProductVersion == null ? '' : String(cohortProductVersion).trim();
  const live = liveProductVersion == null ? '' : String(liveProductVersion).trim();
  const forwardFrom = forwardReadableFrom == null ? '' : String(forwardReadableFrom).trim();

  if (skipped) {
    return {
      shouldDispatch: false,
      reason: 'skipped_by_input',
      message: 'Skipping automatic release-metadata dispatch because skip_release_metadata=true.',
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }

  if (!STRICT_SEMVER.test(cohort)) {
    return {
      shouldDispatch: false,
      reason: 'invalid_cohort_version',
      message: `Skipping automatic release-metadata dispatch: cohort root package.json version ${JSON.stringify(cohort)} is not a strict x.y.z semver.`,
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }

  if (!STRICT_SEMVER.test(live)) {
    return {
      shouldDispatch: false,
      reason: 'invalid_live_version',
      message: `Skipping automatic release-metadata dispatch: live stable.json productVersion ${JSON.stringify(live)} is not a strict x.y.z semver.`,
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }

  const order = compareProductVersions(cohort, live);
  if (order === 0) {
    return {
      shouldDispatch: false,
      reason: 'root_version_unchanged',
      message: `Skipping automatic release-metadata dispatch: root version ${cohort} matches live stable channel ${live} (sub-package-only release).`,
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }
  if (order < 0) {
    return {
      shouldDispatch: false,
      reason: 'cohort_behind_live',
      message: `Skipping automatic release-metadata dispatch: cohort root version ${cohort} is behind live stable channel ${live}.`,
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }

  if (!STRICT_SEMVER.test(forwardFrom)) {
    return {
      shouldDispatch: false,
      reason: 'invalid_forward_readable_from',
      message: `Skipping automatic release-metadata dispatch: live metadata compatibility.dataSchemaForwardReadableFrom ${JSON.stringify(forwardFrom)} is missing or not a strict x.y.z semver.`,
      cohortProductVersion: cohort,
      liveProductVersion: live,
      dataSchemaForwardReadableFrom: forwardFrom,
    };
  }

  return {
    shouldDispatch: true,
    reason: 'product_version_advanced',
    message: `Auto-dispatching release-metadata.yml for stable: product version advanced from ${live} to ${cohort} (dataSchemaForwardReadableFrom=${forwardFrom}).`,
    cohortProductVersion: cohort,
    liveProductVersion: live,
    dataSchemaForwardReadableFrom: forwardFrom,
  };
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function resolveLiveMetadataState(prevMetadataDir) {
  if (!prevMetadataDir) {
    return { liveProductVersion: '', forwardReadableFrom: '' };
  }
  const pointer = readJsonIfExists(path.join(prevMetadataDir, 'targets', 'channels', 'stable.json'));
  const liveProductVersion = typeof pointer?.productVersion === 'string' ? pointer.productVersion : '';

  let metadata = null;
  if (typeof pointer?.metadataPath === 'string' && pointer.metadataPath.length > 0) {
    metadata = readJsonIfExists(path.join(prevMetadataDir, pointer.metadataPath));
  }
  if (!metadata && typeof pointer?.releaseId === 'string' && pointer.releaseId.length > 0) {
    metadata = readJsonIfExists(
      path.join(prevMetadataDir, 'targets', 'releases', pointer.releaseId, 'metadata.json'),
    );
  }
  const rawForwardFrom = metadata?.compatibility?.dataSchemaForwardReadableFrom;
  const forwardReadableFrom = typeof rawForwardFrom === 'string' ? rawForwardFrom : '';
  return { liveProductVersion, forwardReadableFrom };
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const invokedAsScript =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  const cohortPkgPath = argValue('--cohort-package-json') ?? 'package.json';
  const prevMetadataDir = argValue('--prev-metadata-dir');
  const skipRaw = argValue('--skip-release-metadata') ?? process.env.SKIP_RELEASE_METADATA ?? 'false';
  const outputPath = argValue('--github-output') ?? process.env.GITHUB_OUTPUT;
  const summaryPath = argValue('--step-summary') ?? process.env.GITHUB_STEP_SUMMARY;
  const asJson = process.argv.includes('--json');

  const cohortPkg = readJsonIfExists(cohortPkgPath);
  const cohortProductVersion = typeof cohortPkg?.version === 'string' ? cohortPkg.version : '';
  const { liveProductVersion, forwardReadableFrom } = resolveLiveMetadataState(prevMetadataDir);

  const decision = decideAutoMetadataDispatch({
    skipReleaseMetadata: skipRaw,
    cohortProductVersion,
    liveProductVersion,
    forwardReadableFrom,
  });

  if (outputPath) {
    const lines = [
      `should_dispatch=${decision.shouldDispatch ? 'true' : 'false'}`,
      `reason=${decision.reason}`,
      `cohort_version=${decision.cohortProductVersion}`,
      `live_version=${decision.liveProductVersion}`,
      `forward_from=${decision.dataSchemaForwardReadableFrom}`,
    ];
    fs.appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  }

  if (summaryPath) {
    const statusLabel = decision.shouldDispatch ? 'Dispatching' : 'Skipped';
    const md = [
      '## Auto release-metadata dispatch',
      '',
      `- **Decision**: ${statusLabel} (\`${decision.reason}\`)`,
      `- **Cohort root version**: \`${decision.cohortProductVersion || 'n/a'}\``,
      `- **Live stable version**: \`${decision.liveProductVersion || 'n/a'}\``,
      `- **dataSchemaForwardReadableFrom**: \`${decision.dataSchemaForwardReadableFrom || 'n/a'}\``,
      `- **Details**: ${decision.message}`,
      '',
    ].join('\n');
    fs.appendFileSync(summaryPath, md, 'utf8');
  }

  if (asJson) {
    console.log(JSON.stringify(decision, null, 2));
  } else {
    console.log(decision.message);
  }
}
