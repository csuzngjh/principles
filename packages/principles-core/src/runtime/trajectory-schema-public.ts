/**
 * Public trajectory schema seam. Re-export the pre-existing schema contract plus
 * the Owner-approved v3→v4 migration entry consumed by pd-cli.
 */
export {
  TRAJECTORY_REQUIRED_COLUMNS,
  TRAJECTORY_SCHEMA_VERSION,
  TRAJECTORY_TABLES,
  applyTrajectorySchemaBase,
  convergeTrajectorySchemaVersion,
  migrateTrajectorySchemaV3ToV4,
  recordEnvironmentSnapshot,
} from './trajectory-schema.js';
export type { TrajectorySchemaApplyOptions, TrajectorySchemaApplyResult } from './trajectory-schema.js';
