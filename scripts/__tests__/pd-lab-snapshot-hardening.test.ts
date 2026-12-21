import { formatForwardObservationAuthorizationFixture } from '../../tests/helpers/forward-authorization-fixture.js';
/**
 * PRI-1251 remediation — P1 review findings A1..A4 for snapshot-and-discover.mjs.
 *
 * Repro-first discipline: every case here is written against the POST-fix
 * contract and was run RED against the pre-fix source (commit 7ee862f45).
 *
 *  A1 physical path containment — junction/symlink aliases must not defeat the
 *     "out lives outside the source workspace" rule, and blob sources must be
 *     regular files that resolve inside the authorized blob dir. Failure cases
 *     additionally assert the source workspace kept its exact fingerprint
 *     (SHA-256 + mtime per file), not merely a boolean rejection.
 *  A2 snapshot integrity hard gates — corrupted copies, missing core tables
 *     and unexplained row-count divergence must exit non-zero, publish nothing
 *     that looks like a successful snapshot, and report reason + next action.
 *  A3 cross-source consistency — the only honest proof of "no concurrent write
 *     during the window" is a source-side baseline (PRAGMA data_version +
 *     per-table COUNT/MAX(rowid) + blob-dir hashes) captured before the backup
 *     and re-read after the copies. The test drives the REAL pipeline through
 *     documented deterministic fault-injection hooks and mutates the source
 *     with a second real SQLite connection between phases (no timers, no
 *     sleeps, no mocks).
 *  A4 write-once publishing — an existing target directory is refused (even
 *     empty); the run materializes in a private staging directory and is
 *     atomically renamed into place only after every check passed; failures
 *     clean the staging dir and leave any pre-existing snapshot untouched.
 *
 * The hooks (afterBackup / afterBlobCopy) exist ONLY for tests; the CLI passes
 * none and its observable behavior does not depend on them.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { SqliteConnection, applyTrajectorySchemaBase } = require('@principles/core/runtime');

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'experiment', 'prompt-v2', 'scripts', 'snapshot-and-discover.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT).href;

const PAST_ISO = '2026-01-05T10:00:00.000Z';
const SESSION_ID = 'sess-pd-lab-harden-0001';
const BLOB_BODY = 'B'.repeat(300) + ' externalized assistant turn body for the hardening fixture';
const BLOB_NAME = `assistant-${createHash('sha256').update(BLOB_BODY, 'utf8').digest('hex')}.txt`;
const BLOB_BODY_V2 = BLOB_BODY + ' (concurrently rewritten during the window)';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** .reason of a thrown structured error ('' when absent). */
function reasonOf(e: unknown): string {
  if (!isRecord(e) || typeof e.reason !== 'string') return '';
  return e.reason;
}

/** The vitest globalSetup redirects TMPDIR/TEMP/TMP into a managed run dir. */
function tmpRoot(): string {
  const raw = process.env.TMPDIR ?? process.env.TMP ?? process.env.TEMP;
  return fs.realpathSync(typeof raw === 'string' && raw.length > 0 ? raw : os.tmpdir());
}

function sha256File(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/** rel path -> { sha256, mtimeMs } for every regular file under `dir`. */
function fingerprintTree(dir: string): Map<string, { sha256: string; mtimeMs: number }> {
  const out = new Map<string, { sha256: string; mtimeMs: number }>();
  const walk = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, `${prefix}${entry}/`);
        continue;
      }
      if (st.isFile()) {
        out.set(`${prefix}${entry}`, { sha256: sha256File(full), mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(dir, '');
  return out;
}

function expectSameTree(
  before: Map<string, { sha256: string; mtimeMs: number }>,
  after: Map<string, { sha256: string; mtimeMs: number }>,
  what: string,
): void {
  expect([...after.keys()].sort(), `${what}: file set unchanged`).toEqual([...before.keys()].sort());
  for (const [rel, meta] of before) {
    const now = after.get(rel);
    expect(now, `${what}: ${rel} still exists`).toBeDefined();
    if (now === undefined) continue;
    expect(now.sha256, `${what}: ${rel} content unchanged`).toBe(meta.sha256);
    expect(now.mtimeMs, `${what}: ${rel} mtime unchanged`).toBe(meta.mtimeMs);
  }
}

function parseStructuredStderr(stderr: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stderr);
  if (!isRecord(parsed)) throw new Error('stderr was not a structured JSON object');
  return parsed;
}

interface Fixture {
  workspace: string;
  outParent: string;
  outDir: string;
  stateDb: string;
  trajectoryDb: string;
  blobDir: string;
}

interface BuildOptions {
  /** DROP these tables from state.db after schema init (core-table gate). */
  dropStateTables?: string[];
  /** Overwrite page 2 of state.db with garbage (deterministic corruption). */
  corruptStateDbPageBytes?: boolean;
  /** Turn the referenced blob file into an alias that leaves the blob dir. */
  blobAlias?: 'outside-junction-or-symlink' | 'plain-directory';
}

/**
 * Build a synthetic PD workspace with the real schemas: state.db via the
 * runtime's own SqliteConnection init, trajectory.db via the canonical base
 * schema, one referenced blob + one orphan blob.
 */
function buildFixture(root: string, label: string, opts: BuildOptions = {}): Fixture {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(root, `ws-${label}-`)));
  const outParent = fs.mkdtempSync(path.join(root, `out-${label}-`));
  // Write-once contract: the final --out must NOT pre-exist; the parent does.
  const outDir = path.join(outParent, 'snapshot');

  const conn = new SqliteConnection(workspace);
  const stateDb = conn.getDb();
  stateDb
    .prepare('INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('task-harden-0001', 'diagnostician', 'pending', PAST_ISO, PAST_ISO);
  stateDb.pragma('journal_mode = DELETE');
  conn.close();

  if (opts.dropStateTables && opts.dropStateTables.length > 0) {
    const db = new Database(path.join(workspace, '.pd', 'state.db'));
    for (const t of opts.dropStateTables) db.exec(`DROP TABLE IF EXISTS "${t}"`);
    db.pragma('journal_mode = DELETE');
    db.close();
  }
  if (opts.corruptStateDbPageBytes) {
    const dbPath = path.join(workspace, '.pd', 'state.db');
    const buf = fs.readFileSync(dbPath);
    if (buf.length < 8192) throw new Error(`fixture db too small to corrupt safely: ${buf.length}`);
    buf.fill(0xde, 4096, 8192);
    fs.writeFileSync(dbPath, buf);
  }

  const trajectoryDbPath = path.join(workspace, '.state', 'trajectory.db');
  const blobDir = path.join(workspace, '.state', 'blobs');
  fs.mkdirSync(blobDir, { recursive: true });
  const traj = new Database(trajectoryDbPath);
  applyTrajectorySchemaBase(traj);
  traj.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run(SESSION_ID, PAST_ISO, PAST_ISO);
  traj
    .prepare(
      'INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, blob_ref, raw_excerpt, created_at)'
      + ' VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)',
    )
    .run(SESSION_ID, 'run-0001', 'probe-provider', 'probe-model', '[sanitized]', '{}', '{}', BLOB_NAME, `${BLOB_BODY.slice(0, 197)}...`, PAST_ISO);
  traj.prepare('INSERT INTO pain_events (session_id, source, score, created_at) VALUES (?, ?, ?, ?)').run(SESSION_ID, 'user_frustration', 80, PAST_ISO);
  traj.pragma('journal_mode = DELETE');
  traj.close();

  fs.writeFileSync(path.join(blobDir, BLOB_NAME), BLOB_BODY, 'utf8');
  fs.writeFileSync(path.join(blobDir, 'assistant-orphan0000000000000000000000000000000000000000000000000000000000.txt'), 'orphan payload nobody references', 'utf8');

  if (opts.blobAlias) {
    const blobPath = path.join(blobDir, BLOB_NAME);
    fs.rmSync(blobPath);
    if (opts.blobAlias === 'plain-directory') {
      // A directory occupying the blob file's name: not a regular file.
      fs.mkdirSync(blobPath);
    } else if (process.platform === 'win32') {
      // Windows cannot create file symlinks without privilege; a junction to a
      // directory OUTSIDE the blob dir exercises the identical realpath
      // containment rejection (the alias resolves outside the blob dir).
      const outside = fs.mkdtempSync(path.join(root, `outside-${label}-`));
      fs.writeFileSync(path.join(outside, 'payload.txt'), 'should never be copied');
      fs.symlinkSync(outside, blobPath, 'junction');
    } else {
      const outside = fs.mkdtempSync(path.join(root, `outside-${label}-`));
      const outsideFile = path.join(outside, 'payload.txt');
      fs.writeFileSync(outsideFile, 'should never be copied');
      fs.symlinkSync(outsideFile, blobPath, 'file');
    }
  }

  return { workspace, outParent, outDir, stateDb: path.join(workspace, '.pd', 'state.db'), trajectoryDb: trajectoryDbPath, blobDir };
}

function cleanupFixture(fx: Fixture): void {
  for (const dir of [fx.workspace, fx.outParent]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function runScript(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 120_000, cwd: REPO_ROOT });
}

/**
 * Create a directory alias (junction on Windows, dir symlink elsewhere) that
 * resolves to `target`. Returns null when the platform refuses creation.
 */
function createDirectoryAlias(target: string, link: string): 'junction' | 'dir' | null {
  if (process.platform === 'win32') {
    try {
      fs.symlinkSync(target, link, 'junction');
      return 'junction';
    } catch {
      /* fall through to dir symlink attempt */
    }
  }
  try {
    fs.symlinkSync(target, link, 'dir');
    return 'dir';
  } catch {
    return null;
  }
}

// Dynamic import of the real ESM script (cached module namespace).
let modulePromise: Promise<Record<string, unknown>> | null = null;
function moduleNs(): Promise<Record<string, unknown>> {
  if (modulePromise === null) modulePromise = import(SCRIPT_URL);
  return modulePromise;
}

interface HookInfo {
  name?: unknown;
  stagingDbPath?: unknown;
  sourceDbPath?: unknown;
  stagingBlobDir?: unknown;
  sourceBlobDir?: unknown;
}
type Hook = (info: HookInfo) => void;
type PipelineFn = (
  options: { sourceWorkspace: string; outDir: string },
  hooks?: { afterBackup?: Hook; afterBlobCopy?: Hook },
) => Promise<unknown>;

function pipelineOf(mod: Record<string, unknown>): PipelineFn {
  const f: unknown = mod.runSnapshotPipeline;
  if (typeof f !== 'function') throw new Error('snapshot module must export runSnapshotPipeline(options, hooks)');
  return (options, hooks) => Promise.resolve().then(() => f(options, hooks));
}

async function loadPipeline(): Promise<PipelineFn> {
  const mod = await moduleNs();
  if (typeof mod.SnapshotError !== 'function') throw new Error('snapshot module must export SnapshotError');
  return pipelineOf(mod);
}

/** Residue check: no leftover staging directory beside the target. */
function expectNoStagingResidue(outParent: string): void {
  const residue = fs.readdirSync(outParent).filter((n) => n.includes('staging'));
  expect(residue).toEqual([]);
}

interface PipelineResult {
  status: string;
  report: Record<string, unknown>;
  manifest: Record<string, unknown>;
}

/** Run the pipeline and read back the structured result through type guards. */
async function runPipeline(fx: Fixture, hooks: { afterBackup?: Hook; afterBlobCopy?: Hook }): Promise<PipelineResult> {
  const run = await loadPipeline();
  const result: unknown = await run({ sourceWorkspace: fx.workspace, outDir: fx.outDir }, hooks);
  if (!isRecord(result) || typeof result.status !== 'string' || !isRecord(result.report) || !isRecord(result.manifest)) {
    throw new Error('pipeline result shape invalid');
  }
  return { status: result.status, report: result.report, manifest: result.manifest };
}

function consistencyOf(report: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(report.consistency)) throw new Error('report.consistency missing');
  return report.consistency;
}

function reasonsOf(consistency: Record<string, unknown>): string[] {
  if (!Array.isArray(consistency.reasons)) throw new Error('consistency.reasons missing');
  return consistency.reasons.map(String);
}

// ────────────────────────────── A1: path containment ──────────────────────────────

describe('A1: --out containment and blob sources (real filesystem)', () => {
  it('rejects a plain nested --out inside the source workspace and writes nothing', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-plain');
    try {
      const before = fingerprintTree(fx.workspace);
      const nestedOut = path.join(fx.workspace, 'nested', 'snapshot-out');
      const run = runScript(['--source-workspace', fx.workspace, '--out', nestedOut]);
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('out_inside_source_workspace');
      expect(typeof parsed.nextAction).toBe('string');
      expect(fs.existsSync(nestedOut)).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'plain nested out');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('rejects a --out behind a junction/symlink alias pointing at the source workspace', { timeout: 60_000 }, (ctx) => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-alias');
    const alias = path.join(root, `alias-${path.basename(fx.outParent)}`);
    try {
      const kind = createDirectoryAlias(fx.workspace, alias);
      if (kind === null) {
        ctx.skip('platform refused junction/symlink creation');
        return;
      }
      const before = fingerprintTree(fx.workspace);
      const aliasedOut = path.join(alias, 'snapshot-out');
      const run = runScript(['--source-workspace', fx.workspace, '--out', aliasedOut]);
      expect(run.status, `alias=${kind} stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('out_inside_source_workspace');
      // The alias must NOT have become a write path into the workspace.
      expect(fs.existsSync(aliasedOut)).toBe(false);
      expect(fs.existsSync(path.join(fx.workspace, 'snapshot-out'))).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'junction alias out');
    } finally {
      cleanupFixture(fx);
      fs.rmSync(alias, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('rejects a --out whose non-existing parent chain sits behind an alias to the source workspace', { timeout: 60_000 }, (ctx) => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-alias-deep');
    const alias = path.join(root, `alias-deep-${path.basename(fx.outParent)}`);
    try {
      const kind = createDirectoryAlias(fx.workspace, alias);
      if (kind === null) {
        ctx.skip('platform refused junction/symlink creation');
        return;
      }
      const before = fingerprintTree(fx.workspace);
      // Neither newdir nor deeper exists: containment must resolve through the
      // nearest EXISTING ancestor (the alias) and catch the indirection.
      const deepOut = path.join(alias, 'newdir', 'deeper');
      const run = runScript(['--source-workspace', fx.workspace, '--out', deepOut]);
      expect(run.status, `alias=${kind} stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('out_inside_source_workspace');
      expect(fs.existsSync(deepOut)).toBe(false);
      expect(fs.existsSync(path.join(fx.workspace, 'newdir'))).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'alias + missing parents out');
    } finally {
      cleanupFixture(fx);
      fs.rmSync(alias, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('accepts a normal independent --out that does not exist yet (positive control)', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-ok');
    try {
      const before = fingerprintTree(fx.workspace);
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr} stdout=${run.stdout}`).toBe(0);
      expect(fs.existsSync(path.join(fx.outDir, 'snapshot', 'state.db'))).toBe(true);
      expect(fs.existsSync(path.join(fx.outDir, 'snapshot-report.json'))).toBe(true);
      expectSameTree(before, fingerprintTree(fx.workspace), 'positive control');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('rejects a referenced blob whose alias resolves outside the blob dir (no source writes)', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-blob-alias', { blobAlias: 'outside-junction-or-symlink' });
    try {
      const before = fingerprintTree(fx.workspace);
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      // Round-3 hardening: the lstat-strict blob-dir baseline scan now
      // rejects a reparse-point entry at window-start, BEFORE the copy-phase
      // containment check runs. Same fixture, same fail-closed outcome (exit
      // 1, nothing published, source untouched) — the refusal simply happens
      // at the earlier, safer gate, and its reason names the exact entry.
      // The copy-phase containment (blob_source_outside_blob_dir) remains in
      // the tool for entries that appear after the baseline.
      expect(parsed.reason).toContain('source_blob_dir_entry_reparse');
      expect(parsed.reason).toContain(BLOB_NAME);
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'blob alias outside');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('rejects a referenced blob name that is a directory, not a regular file', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a1-blob-dir', { blobAlias: 'plain-directory' });
    try {
      const before = fingerprintTree(fx.workspace);
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      // Round-3 hardening: the lstat-strict baseline scan classifies this
      // entry as a non-regular file at window-start (fail-closed), ahead of
      // the copy-phase blob_source_not_regular_file gate, which remains in
      // the tool for entries that appear after the baseline.
      expect(parsed.reason).toContain('source_blob_dir_entry_not_regular');
      expect(parsed.reason).toContain(BLOB_NAME);
      expect(parsed.reason).toContain('directory');
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'blob dir not regular file');
    } finally {
      cleanupFixture(fx);
    }
  });
});

// ────────────────────────────── A2: integrity hard gates ──────────────────────────────

describe('A2: integrity and divergence fail loud (subprocess + hooks)', () => {
  it('exits 1 when a core table is missing from the source state.db and publishes nothing', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a2-missing-table', { dropStateTables: ['pi_artifacts'] });
    try {
      const before = fingerprintTree(fx.workspace);
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr} stdout=${run.stdout}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('core_table_missing');
      expect(parsed.reason).toContain('pi_artifacts');
      expect(typeof parsed.nextAction).toBe('string');
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectSameTree(before, fingerprintTree(fx.workspace), 'core table missing');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('exits 1 with a structured reason when the source db is corrupted (no output directory left)', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a2-corrupt-source', { corruptStateDbPageBytes: true });
    try {
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('source_integrity_not_ok');
      // No directory that looks like a snapshot may remain at the target.
      expect(fs.existsSync(fx.outDir)).toBe(false);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('a tampered snapshot copy fails the copy integrity gate and publishes nothing', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a2-corrupt-copy');
    try {
      let reasonSeen = '';
      try {
        await runPipeline(fx, {
          afterBackup: (info) => {
            if (info.name !== 'state' || typeof info.stagingDbPath !== 'string') return;
            // Header stays readable; page 2 bytes become garbage (probes show
            // integrity_check reliably reports non-ok for this shape).
            const buf = fs.readFileSync(info.stagingDbPath);
            buf.fill(0xde, 4096, 8192);
            fs.writeFileSync(info.stagingDbPath, buf);
          },
        });
      } catch (e) {
        reasonSeen = reasonOf(e);
      }
      expect(reasonSeen).toContain('snapshot_integrity_not_ok:state');
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectNoStagingResidue(fx.outParent);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('unexplained row-count divergence (quiet source, tampered copy) fails loud', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a2-count-divergence');
    try {
      let reasonSeen = '';
      try {
        await runPipeline(fx, {
          afterBackup: (info) => {
            if (info.name !== 'state' || typeof info.stagingDbPath !== 'string') return;
            const db = new Database(info.stagingDbPath);
            db.prepare('INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
              .run('task-tampered-in-copy', 'diagnostician', 'pending', PAST_ISO, PAST_ISO);
            db.close();
          },
        });
      } catch (e) {
        reasonSeen = reasonOf(e);
      }
      expect(reasonSeen).toContain('snapshot_divergence_unexplained');
      expect(reasonSeen).toContain('state:tasks');
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectNoStagingResidue(fx.outParent);
    } finally {
      cleanupFixture(fx);
    }
  });
});

// ────────────────────────────── A3: cross-source consistency ──────────────────────────────

describe('A3: deterministic concurrency injection through real phase hooks', () => {
  it('quiet source yields CONSISTENT_WITHIN_WINDOW and a published snapshot', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a3-quiet');
    try {
      const result = await runPipeline(fx, {});
      expect(result.status).toBe('CONSISTENT_WITHIN_WINDOW');
      expect(fs.existsSync(path.join(fx.outDir, 'snapshot-report.json'))).toBe(true);
      const consistency = consistencyOf(result.report);
      expect(consistency.status).toBe('CONSISTENT_WITHIN_WINDOW');
      expect(reasonsOf(consistency)).toEqual([]);
      // staging no longer exists after publish
      expectNoStagingResidue(fx.outParent);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('INSERT during the window downgrades to PARTIAL_CONSISTENCY (detected, flagged, published)', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a3-insert');
    try {
      const result = await runPipeline(fx, {
        afterBackup: (info) => {
          if (info.name !== 'state' || typeof info.sourceDbPath !== 'string') return;
          const db = new Database(info.sourceDbPath);
          db.prepare('INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
            .run('task-concurrent-insert', 'diagnostician', 'pending', PAST_ISO, PAST_ISO);
          db.close();
        },
      });
      expect(result.status).toBe('PARTIAL_CONSISTENCY');
      const consistency = consistencyOf(result.report);
      expect(consistency.status).toBe('PARTIAL_CONSISTENCY');
      const reasons = reasonsOf(consistency);
      expect(reasons.some((r) => r.includes('source_committed_during_window'))).toBe(true);
      expect(reasons.some((r) => r.includes('state:tasks'))).toBe(true);
      // Outputs exist but every artifact carries the flag (never claims full).
      expect(result.manifest.consistencyStatus).toBe('PARTIAL_CONSISTENCY');
      const readme = fs.readFileSync(path.join(fx.outDir, 'README.md'), 'utf8');
      expect(readme).toContain('PARTIAL_CONSISTENCY');
      const reportText = fs.readFileSync(path.join(fx.outDir, 'snapshot-report.json'), 'utf8');
      expect(reportText).toContain('PARTIAL_CONSISTENCY');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('UPDATE that leaves created_at untouched is still caught (PRAGMA data_version, not timestamps)', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a3-update');
    try {
      const result = await runPipeline(fx, {
        afterBackup: (info) => {
          if (info.name !== 'state' || typeof info.sourceDbPath !== 'string') return;
          const db = new Database(info.sourceDbPath);
          db.prepare('UPDATE tasks SET status = ? WHERE task_id = ?').run('done', 'task-harden-0001');
          db.close();
        },
      });
      expect(result.status).toBe('PARTIAL_CONSISTENCY');
      const consistency = consistencyOf(result.report);
      const reasons = reasonsOf(consistency);
      expect(reasons.some((r) => r.includes('source_committed_during_window'))).toBe(true);
      // The retired timestamp-only mechanism would have seen nothing here:
      // created_at is unchanged and no row is newer than windowStart.
      expect(consistency.rowsNewerThanWindowStart).toBe(0);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('DELETE during the window downgrades to PARTIAL_CONSISTENCY', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a3-delete');
    try {
      const result = await runPipeline(fx, {
        afterBackup: (info) => {
          if (info.name !== 'state' || typeof info.sourceDbPath !== 'string') return;
          const db = new Database(info.sourceDbPath);
          db.prepare('DELETE FROM tasks WHERE task_id = ?').run('task-harden-0001');
          db.close();
        },
      });
      expect(result.status).toBe('PARTIAL_CONSISTENCY');
      const reasons = reasonsOf(consistencyOf(result.report));
      expect(reasons.some((r) => r.includes('source_committed_during_window') || r.includes('source_table_changed'))).toBe(true);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('a blob rewritten between copy and verify is re-copied stably and flagged PARTIAL_CONSISTENCY', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a3-blob-change');
    try {
      const result = await runPipeline(fx, {
        afterBlobCopy: (info) => {
          if (typeof info.sourceBlobDir !== 'string') return;
          fs.writeFileSync(path.join(info.sourceBlobDir, BLOB_NAME), BLOB_BODY_V2, 'utf8');
        },
      });
      expect(result.status).toBe('PARTIAL_CONSISTENCY');
      const reasons = reasonsOf(consistencyOf(result.report));
      expect(reasons.some((r) => r.includes(BLOB_NAME) || r.includes('source_blob_changed'))).toBe(true);
      // The published copy holds the stable end-state bytes, manifest matches.
      const copied = path.join(fx.outDir, 'snapshot', 'blobs', BLOB_NAME);
      expect(fs.readFileSync(copied, 'utf8')).toBe(BLOB_BODY_V2);
      if (!Array.isArray(result.manifest.files)) throw new Error('manifest.files missing');
      const file0: unknown = result.manifest.files[0];
      if (!isRecord(file0)) throw new Error('manifest.files[0] shape invalid');
      expect(file0.sha256).toBe(sha256File(copied));
    } finally {
      cleanupFixture(fx);
    }
  });
});

// ────────────────────────────── A4: write-once staging ──────────────────────────────

describe('A4: write-once publishing', () => {
  it('first run succeeds; a second run against the same --out is refused and leaves the snapshot byte-identical', { timeout: 120_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a4-writeonce');
    try {
      const run1 = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run1.status, `first run stderr=${run1.stderr}`).toBe(0);
      const before = fingerprintTree(fx.outDir);
      expect(before.size).toBeGreaterThanOrEqual(3);

      const run2 = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run2.status, `second run stdout=${run2.stdout}`).toBe(1);
      const parsed = parseStructuredStderr(run2.stderr);
      expect(parsed.reason).toContain('out_already_exists');
      expectSameTree(before, fingerprintTree(fx.outDir), 'frozen snapshot after refused second run');
    } finally {
      cleanupFixture(fx);
    }
  });

  it('refuses a pre-existing EMPTY target directory (strict write-once)', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a4-empty');
    try {
      fs.mkdirSync(fx.outDir); // empty
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      const parsed = parseStructuredStderr(run.stderr);
      expect(parsed.reason).toContain('out_already_exists');
      // Nothing leaked into the empty dir; no staging residue beside it.
      expect(fs.readdirSync(fx.outDir)).toEqual([]);
      expectNoStagingResidue(fx.outParent);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('an interrupted run (corrupted source) never leaves a success-looking directory', { timeout: 60_000 }, () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a4-interrupted', { corruptStateDbPageBytes: true });
    try {
      const run = runScript(['--source-workspace', fx.workspace, '--out', fx.outDir]);
      expect(run.status).toBe(1);
      expect(fs.existsSync(fx.outDir)).toBe(false);
      expectNoStagingResidue(fx.outParent);
    } finally {
      cleanupFixture(fx);
    }
  });

  it('runSnapshotPipeline refuses an existing out dir in-process with a structured reason', { timeout: 90_000 }, async () => {
    const root = tmpRoot();
    const fx = buildFixture(root, 'a4-inproc');
    try {
      fs.mkdirSync(fx.outDir);
      let reasonSeen = '';
      try {
        await runPipeline(fx, {});
      } catch (e) {
        reasonSeen = reasonOf(e);
      }
      expect(reasonSeen).toContain('out_already_exists');
      expect(fs.readdirSync(fx.outDir)).toEqual([]);
    } finally {
      cleanupFixture(fx);
    }
  });
});

it('restores only the schema-pinned version at the observed dual-database instant', {timeout:60000}, async () => {
  const fx=buildFixture(tmpRoot(),'at-cut');
  const load = (moduleName:string) => import(pathToFileURL(path.join(REPO_ROOT,'scripts/dev/pd-lab',moduleName)).href);
  const {buildTimePointDatabase}=await load('time-point-workspace.mjs');
  const {buildTablePolicy}=await load('core10-table-policy.mjs');
  try {
    const sql='CREATE TABLE fixed_rules (session_id TEXT, body TEXT)';
    const live=new Database(fx.stateDb);
    live.exec(sql);
    live.prepare('INSERT INTO fixed_rules VALUES (?,?), (?,?)').run(SESSION_ID,'original','foreign','private');
    live.close();
    const result=runScript(['--source-workspace',fx.workspace,'--out',fx.outDir,'--d3-ref','fixture-d3','--d6-ref','fixture-d6']);
    expect(result.status,result.stderr).toBe(0);
    const snap=path.join(fx.outDir,'snapshot');
    const manifest=path.join(snap,'snapshot-manifest.json');
    const cutoff=JSON.parse(fs.readFileSync(manifest,'utf8')).capture.consistentAt;
    expect(cutoff).toBeTruthy();
    const frozenVersion={manifestSha256:sha256File(manifest),d3:'fixture-d3',d6:'fixture-d6',tables:[
      {db:'state',table:'fixed_rules',schemaDigest:'sha256:'+createHash('sha256').update(sql).digest('hex')}]};
    const changed=new Database(fx.stateDb);
    changed.exec("UPDATE fixed_rules SET body='future'");
    changed.close();
    const databases=['state','trajectory'].map(label=>({label,path:path.join(snap,label+'.db')}));
    const policy=buildTablePolicy({databases,now:cutoff,frozenVersion,consumerMap:[
      {db:'state',table:'fixed_rules',consumer:'fixture'}]});
    expect(policy.rows).toContainEqual(expect.objectContaining({table:'fixed_rules',decision:'REBUILD',reviewer:'pending-owner'}));
    const target=path.join(fx.outParent,'view.db');
    const input={source:path.join(snap,'state.db'),target,cutoff,eventSession:SESSION_ID};
    expect(()=>buildTimePointDatabase(input)).toThrow(/fixed_rules/);
    for (const patch of [{d6:'other'},{tables:[]},{manifestSha256:'0'.repeat(64)},
      {tables:[{db:'state',table:'fixed_rules',schemaDigest:'sha256:'+'0'.repeat(64)}]}]) {
      expect(()=>buildTimePointDatabase({...input,frozenVersion:{...frozenVersion,...patch}})).toThrow(/ISOLATION/);
      expect(fs.existsSync(target)).toBe(false);
    }
    expect(()=>buildTimePointDatabase({...input,cutoff:PAST_ISO,frozenVersion})).toThrow(/FROZEN_VERSION/);
    buildTimePointDatabase({...input,frozenVersion});
    const view=new Database(target,{readonly:true});
    try {expect(view.prepare('SELECT body FROM fixed_rules').all()).toEqual([{body:'original'}]);}
    finally {view.close();}
    fs.appendFileSync(path.join(snap,'trajectory.db'),'changed');
    expect(()=>buildTimePointDatabase({...input,frozenVersion,target:target+'.other'})).toThrow(/FROZEN_VERSION/);
  } finally {cleanupFixture(fx);}
});

it('freezes a newly committed Codex opportunity once before the gate and stops on revocation', {timeout:60000},async()=>{
  const fx=buildFixture(tmpRoot(),'automatic');
  const scope=require('@principles/core/runtime/forward-observation-scope');
  const {createProductionHostRuntime}=require('@principles/host-runtime');
  const mod=await import(pathToFileURL(path.join(REPO_ROOT,'scripts/dev/pd-lab/core10-forward-freeze.mjs')).href);
  const previous=process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE;
  const nonce=previous??'core10-automatic-freeze-synthetic-123456';
  process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE=nonce;
  let stop: (()=>void)|undefined;
  try {
    fs.writeFileSync(path.join(fx.workspace,'.state','forward-observation-authorization.json'),
      formatForwardObservationAuthorizationFixture(fx.workspace,nonce,'2099-01-01T00:00:00.000Z'));
    const out=fs.realpathSync(fx.outParent);
    const revocations=path.join(out,'registry.json');
    const registry=(entries:unknown[])=>fs.writeFileSync(revocations,JSON.stringify({schemaVersion:'pd-lab-decision-revocations.v1',entries}));
    registry([]);
    const grant=scope.inspectForwardObservationAuthorization(fx.workspace,'codex');
    expect(grant.ok).toBe(true);
    const base={host:'codex',workspace:fs.realpathSync.native(fx.workspace),
      generation:grant.generationDigest,purpose:'core10-forward-freeze',limit:3,out,revocations};
    function issue(name:string) {
      const file=path.join(out,name+'.json');
      fs.writeFileSync(file,JSON.stringify({...base,kind:'owner-decision',scope:name,decisionId:name,
        approved:true,withdrawn:false,approvalEvidence:'synthetic',retainUntil:'2099-01-01T00:00:00Z',fullFidelity:true,effectiveAt:PAST_ISO,expiresAt:'2099-01-01T00:00:00Z'}));
      return {file,sha256:sha256File(file)};
    }
    const plan=path.join(out,'plan.json');
    fs.writeFileSync(plan,JSON.stringify({...base,d3:issue('d3'),d6:issue('d6')}));
    stop=mod.subscribeForwardFreeze(plan,sha256File(plan),2000);
    const receipt=path.join(out,'capture-1','receipt.json');
    const seen:boolean[]=[];
    const digest='sha256:'+'a'.repeat(64);
    // Production SQLite backups retain WAL mode. Even a read-only
    // integrity_check can create empty sidecars in writable staging.
    for (const file of [fx.stateDb, path.join(fx.workspace,'.state','trajectory.db')]) {
      const db = new Database(file, {fileMustExist:true});
      try { expect(db.pragma('journal_mode = WAL',{simple:true})).toBe('wal'); } finally { db.close(); }
    }
    const incomplete=createProductionHostRuntime({hostKind:'codex',
      afterToolCallEnvironment:{hostVersion:null,runtimeVersion:process.version,repoCommit:'a'.repeat(40)},
      beforeToolCall:async()=>({decision:'allow',source:'codex:pre_tool_use'})});
    const skipped=await incomplete.dispatch({kind:'before_tool_call',source:'codex:pre_tool_use',rawPayload:{},
      context:{workspaceDir:fx.workspace,sessionId:SESSION_ID,turnId:'run-0001',toolCallId:'no-env',toolName:'write_file',toolInput:{}}});
    expect(skipped.decision).toBe('allow');
    expect(skipped.warnings).toContainEqual(expect.stringContaining('forward_freeze_failed'));
    expect(fs.existsSync(path.join(out,'capture-1'))).toBe(false);
    const runtime=createProductionHostRuntime({hostKind:'codex',
      afterToolCallEnvironment:{hostVersion:'0.150.1',runtimeVersion:process.version,repoCommit:'a'.repeat(40),
        agentConfigDigest:digest,featureFlagsDigest:digest,workspaceStateDigest:digest,modelConfigDigest:digest},
      beforeToolCall:async(event:{context:{toolCallId:string}})=>{
        seen.push(fs.existsSync(receipt));
        return event.context.toolCallId==='deadline' ? {decision:'deny',reason:'fixture',source:'codex:pre_tool_use'} : {decision:'allow',source:'codex:pre_tool_use'};
      }});
    const dispatch=(id:string)=>runtime.dispatch({kind:'before_tool_call',source:'codex:pre_tool_use',rawPayload:{},
      context:{workspaceDir:fx.workspace,sessionId:SESSION_ID,turnId:'run-0001',toolCallId:id,toolName:'write_file',toolInput:{}}});
    const started=performance.now();
    const first=await dispatch('first');
    const firstMs=performance.now()-started;
    expect(seen,JSON.stringify(first.warnings)).toEqual([true]);
    expect(JSON.parse(fs.readFileSync(receipt,'utf8'))).toMatchObject({status:'PENDING_REVIEW',missing:[],d3:'d3',d6:'d6'});
    await dispatch('first');
    const id='01a048ae-b2a5-71a1-9faf-0226980f98ff';
    const home=path.join(out,'home');
    const sessions=path.join(home,'.codex','sessions');
    fs.mkdirSync(sessions,{recursive:true});
    const transcript=path.join(sessions,'rollout-2026-01-05T10-00-00-'+id+'.jsonl');
    fs.writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id,cli_version:'0.178.0-alpha.5'}})+'\n');
    const config=require('@principles/core/runtime').getDefaultPdConfig();
    config.features['host.codex'].enabled=true;
    fs.writeFileSync(path.join(fx.workspace,'.pd','config.yaml'),JSON.stringify(config));
    const env={...process.env,HOME:home,USERPROFILE:home,CODEX_HOME:path.dirname(sessions),
      PD_LAB_FREEZE_TIMEOUT_MS:"2000",PD_LAB_FREEZE_PLAN:plan,PD_LAB_FREEZE_SHA256:sha256File(plan)};
    Reflect.deleteProperty(env,'PD_EXPERIMENT_ROOT');
    const git=(...args:string[])=>{
      const result=spawnSync('git',args,{cwd:fx.workspace,encoding:'utf8'});
      expect(result.status,result.stderr).toBe(0);
    };
    fs.writeFileSync(path.join(fx.workspace,'.gitignore'),'.pd/\n.state/\n');
    git('init','-q');
    git('add','.gitignore');
    git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgSign=false','commit','-qm','fixture');
    const child=spawnSync(process.execPath,['--import',pathToFileURL(path.join(REPO_ROOT,'scripts/dev/pd-lab/core10-forward-freeze.mjs')).href,
      path.join(REPO_ROOT,'packages/codex-adapter/dist/pd-hook.js')],{env,encoding:'utf8',timeout:30000,
      input:JSON.stringify({session_id:id,turn_id:'t2',cwd:fx.workspace,model:'fixture',permission_mode:'default',
        transcript_path:transcript,hook_event_name:'PreToolUse',tool_name:'write_file',tool_use_id:'native',tool_input:{file_path:'x'}})});
    expect(child.status,child.stderr).toBe(0);
    const second=path.join(out,'capture-2');
    expect(fs.existsSync(path.join(second,'receipt.json')),child.stderr).toBe(true);
    const received=JSON.parse(fs.readFileSync(path.join(second,'receipt.json'),'utf8'));
    expect(received).toMatchObject({status:'PENDING_REVIEW',missing:[]});
    const frozen=new Database(fs.readFileSync(path.join(second,'version/snapshot/trajectory.db')),{readonly:true});
    try {
      expect(frozen.prepare('SELECT host_version,gate_decision_at FROM environment_snapshots JOIN observation_opportunities USING(opportunity_id) WHERE native_tool_call_id=?').get('native'))
        .toEqual({host_version:'0.178.0-alpha.5',gate_decision_at:null});
    } finally {frozen.close();}
    const {buildTimePointDatabase,verifyTimePointWorkspace}=await import(pathToFileURL(path.join(REPO_ROOT,'scripts/dev/pd-lab/time-point-workspace.mjs')).href);
    const replay=path.join(out,'replay');
    const snap=path.join(second,'version/snapshot');
    const tables=[];
    for (const db of ['state','trajectory']) {
      const src=new Database(fs.readFileSync(path.join(snap,db+'.db')),{readonly:true});
      try {
        // Only this synthetic fixture permits all its known table definitions.
        for (const row of src.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
          tables.push({db,table:row.name,schemaDigest:'sha256:'+createHash('sha256').update(row.sql).digest('hex')});
        }
      } finally {src.close();}
    }
    for (const db of ['state','trajectory']) {
      const folder=path.join(replay,db==='state'?'.pd':'.state');
      fs.mkdirSync(folder,{recursive:true});
      buildTimePointDatabase({source:path.join(snap,db+'.db'),target:path.join(folder,db+'.db'),
        cutoff:received.cutoff,eventSession:id,frozenVersion:{...received,tables}});
    }
    const verified=verifyTimePointWorkspace({workspace:replay,cutoff:received.cutoff,eventSession:id});
    expect(verified.problems).toEqual([]);
    const projected=new Database(path.join(replay,'.state','trajectory.db'),{readonly:true});
    try {expect(projected.prepare('SELECT opportunity_id FROM observation_opportunities').all()).toEqual([{opportunity_id:received.opportunityId}]);}
    finally {projected.close();}
    registry([{decisionId:'d6',revokedAt:PAST_ISO}]);
    const refused=await dispatch('second');
    expect(refused.decision).toBe('allow');
    expect(refused.warnings).toContainEqual(expect.stringContaining('forward_freeze_failed'));
    expect(fs.existsSync(path.join(out,'capture-3'))).toBe(false);
    stop();
    const measure=async(id:string)=>{
      const start=performance.now();
      const result=await dispatch(id);
      expect(result.decision).toBe(id==='deadline'?'deny':'allow');
      return {ms:Math.round(performance.now()-start),warnings:result.warnings};
    };
    const baseline=await measure('baseline');
    registry([]);
    stop=mod.subscribeForwardFreeze(plan,sha256File(plan),1);
    const [timeout,overlap]=await Promise.all([measure('deadline'),measure('overlap')]);
    expect(overlap.warnings).toContainEqual(expect.stringContaining('forward_freeze_failed'));
    expect(timeout.warnings).toContainEqual(expect.stringContaining('forward_freeze_failed'));
    expect(timeout.ms).toBeLessThan(1000);
    stop();
    expect(fs.existsSync(path.join(out,'capture-3'))).toBe(false);
    const larger=new Database(fx.stateDb);
    larger.exec('CREATE TABLE pressure (bytes BLOB); INSERT INTO pressure VALUES(zeroblob(16777216))');
    larger.close();
    stop=mod.subscribeForwardFreeze(plan,sha256File(plan),2000);
    const large=await measure('large');
    expect(fs.existsSync(path.join(out,'capture-3','receipt.json'))).toBe(!large.warnings?.some((w:string)=>w.includes('forward_freeze_failed')));
    expect(large.ms).toBeLessThan(3000);
    stop();
    expect(fs.existsSync(path.join(out,'capture-4'))).toBe(false);
    const {createOpenClawHostRuntime}=await import(pathToFileURL(path.join(REPO_ROOT,
      'packages/openclaw-plugin/dist/host-runtime/openclaw-host-runtime.js')).href);
    const oc=createOpenClawHostRuntime({hostVersion:'2026.12.10',beforePromptBuild:async()=>undefined});
    const dest=path.join(out,'oc');
    fs.mkdirSync(dest);
    base.host='openclaw';
    base.out=dest;
    fs.writeFileSync(plan,JSON.stringify({...base,d3:issue('d3'),d6:issue('d6')}));
    stop=mod.subscribeForwardFreeze(plan,sha256File(plan),2000);
    const ctx={sessionId:SESSION_ID,workspaceDir:fx.workspace,toolName:'write_file',runId:'r',toolCallId:'oc1',modelId:'fixture'};
    await oc.dispatchBeforeToolCall({toolName:'write_file',runId:'conflict',toolCallId:'oc1',params:{}},ctx);
    expect(fs.readdirSync(dest)).toEqual([]);
    await oc.dispatchBeforeToolCall({toolName:'write_file',runId:'r',toolCallId:'oc1',params:{}},ctx);
    const ocReceipt=JSON.parse(fs.readFileSync(path.join(dest,'capture-1','receipt.json'),'utf8'));
    expect(ocReceipt).toMatchObject({status:'PENDING_REVIEW',missing:[]});
    console.log('freeze-ms',JSON.stringify({baseline,firstMs:Math.round(firstMs),timeout,large}));
  } finally {
    stop?.();
    if(previous===undefined) delete process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE;
    else process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE=previous;
    cleanupFixture(fx);
  }
});
