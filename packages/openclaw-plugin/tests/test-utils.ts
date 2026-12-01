import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { WorkspaceContext } from '../src/core/workspace-context.js';

/** Test-only initialized-workspace fixture: production plugin paths stay fail-closed. */
export function primeOpenclawTestDatabases(workspaceDir: string): void {
    const state = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    state.getDb();
    state.close();
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
        applyTrajectorySchemaBase(trajectory, { views: true });
    } finally {
        trajectory.close();
    }
}

/**
 * Creates a WorkspaceContext for testing purposes.
 * If no workspaceDir is provided, a temporary directory is created.
 */
export function createTestContext(overrides: { workspaceDir?: string, stateDir?: string } = {}): WorkspaceContext {
    let workspaceDir = overrides.workspaceDir;

    if (!workspaceDir) {
        workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-test-'));
    }

    // Ensure it's absolute
    workspaceDir = path.resolve(workspaceDir);

    const mockCtx = {
        workspaceDir,
        stateDir: overrides.stateDir
    };

    // We use fromHookContext but bypass the cache for tests to ensure isolation
    // Actually, clearCache might be better
    WorkspaceContext.clearCache();
    return WorkspaceContext.fromHookContext(mockCtx);
}

/**
 * Safely removes a directory, ignoring transient lock races (EPERM /
 * ENOTEMPTY / EBUSY). File locks can cause these errors when handles are
 * still held. The OS will eventually clean up temp directories, so it's
 * safe to ignore.
 */
export function safeRmDir(dir: string): void {
    try {
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    } catch (err: any) {
        // Tolerate EPERM/ENOTEMPTY on ALL platforms (not just Windows). These
        // races are OS-agnostic: any async file writer (e.g. an event/log
        // flusher still draining when afterEach runs) can populate a subdir
        // mid-rmdir, producing ENOTEMPTY on Linux CI too. The OS cleans up
        // tmp dirs eventually; re-throwing only causes false CI failures.
        // Previously this guard was Windows-only, which left Linux CI exposed.
        // EBUSY (libuv errno -4082) is the third face of the same race: on
        // Windows, rmSync throws it while any file inside the tree still has
        // an open handle (e.g. a SQLite connection not yet released by the
        // test body) — PRI-840 false-red in pain-id-chain-e2e cleanup.
        if (err?.code !== 'EPERM' && err?.code !== 'ENOTEMPTY' && err?.code !== 'EBUSY') {
            throw err;
        }
    }
}
