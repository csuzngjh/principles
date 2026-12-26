/** The root release manifest is the authority for an irreversible data cutover.
 * A pending floor is allocated by the normal product-version bump, never guessed.
 * Old cohorts without this field retain their existing signed-channel behavior.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareProductVersions, STRICT_SEMVER } from '../lib/product-version-order.mjs';

export const PENDING_DATA_SCHEMA_FLOOR = 'pending-next-product-release';

export function readDeclaredDataSchemaFloor(value, cohortVersion) {
  if (value === undefined) return undefined;
  if (value === PENDING_DATA_SCHEMA_FLOOR) {
    throw new Error('Data schema cutover is pending. Allocate the next product version through prepare-product-release before publishing the product.');
  }
  if (typeof value !== 'string' || !STRICT_SEMVER.test(value) || !STRICT_SEMVER.test(cohortVersion) || compareProductVersions(value, cohortVersion) > 0) {
    throw new Error(`Invalid cohort dataSchemaForwardReadableFrom ${JSON.stringify(value)} for product version ${cohortVersion}.`);
  }
  return value;
}

export function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function resolveLiveMetadataState(prevMetadataDir, channel = 'stable') {
  if (!prevMetadataDir) return { liveProductVersion: '', forwardReadableFrom: '' };
  const pointer = readJsonIfExists(path.join(prevMetadataDir, 'targets', 'channels', `${channel}.json`));
  const liveProductVersion = typeof pointer?.productVersion === 'string' ? pointer.productVersion : '';
  let metadata = null;
  if (typeof pointer?.metadataPath === 'string' && pointer.metadataPath.length > 0) {
    metadata = readJsonIfExists(path.join(prevMetadataDir, pointer.metadataPath));
  }
  if (!metadata && typeof pointer?.releaseId === 'string' && pointer.releaseId.length > 0) {
    metadata = readJsonIfExists(path.join(prevMetadataDir, 'targets', 'releases', pointer.releaseId, 'metadata.json'));
  }
  const forwardReadableFrom = typeof metadata?.compatibility?.dataSchemaForwardReadableFrom === 'string'
    ? metadata.compatibility.dataSchemaForwardReadableFrom : '';
  return { liveProductVersion, forwardReadableFrom };
}

export function validatePublicationDataSchemaFloor({ cohortVersion, declaredFloor, requestedFloor, liveProductVersion = '', previousFloor = '' }) {
  const floor = readDeclaredDataSchemaFloor(declaredFloor, cohortVersion);
  if (floor === undefined) return; // Historical cohorts predate this irreversible cutover.
  if (liveProductVersion && !STRICT_SEMVER.test(previousFloor)) throw new Error('Cannot verify the previously published data schema floor.');
  const minimum = previousFloor && compareProductVersions(previousFloor, floor) > 0 ? previousFloor : floor;
  if (!STRICT_SEMVER.test(String(requestedFloor)) || compareProductVersions(requestedFloor, minimum) < 0 || compareProductVersions(requestedFloor, cohortVersion) > 0) {
    throw new Error(`Requested dataSchemaForwardReadableFrom ${JSON.stringify(requestedFloor)} is incompatible with product ${cohortVersion}. It must be between ${minimum} and ${cohortVersion}. The first cutover release requires the official standalone installer.`);
  }
}

const invokedAsScript = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  const arg = (flag) => { const index = process.argv.indexOf(flag); return index >= 0 ? process.argv[index + 1] : undefined; };
  try {
    const manifest = JSON.parse(fs.readFileSync(arg('--cohort-package-json'), 'utf8'));
    const cohortVersion = arg('--resolved-version');
    if (manifest.version !== cohortVersion && manifest.dataSchemaForwardReadableFrom !== undefined) throw new Error('Data schema cutover must use the exact allocated product version of the publication cohort.');
    if (process.argv.includes('--check-allocation-only')) {
      readDeclaredDataSchemaFloor(manifest.dataSchemaForwardReadableFrom, cohortVersion);
    } else {
      const live = resolveLiveMetadataState(arg('--prev-metadata-dir'), arg('--channel'));
      validatePublicationDataSchemaFloor({ cohortVersion, declaredFloor: manifest.dataSchemaForwardReadableFrom, requestedFloor: arg('--requested-forward-from'), liveProductVersion: live.liveProductVersion, previousFloor: live.forwardReadableFrom });
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
