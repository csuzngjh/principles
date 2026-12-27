/**
 * One-time cutover preflight: the new runtime cannot use a legacy JSON ledger.
 * Until the installer can prove all old host writers and scheduled runs have
 * exited and cannot relaunch old code, refuse before changing any runtime.
 *
 * This is intentionally an inspection, not migration or a JSON fallback.
 * Normal fresh/SQLite-only installs do not perform data migration.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

type Binding = { state: 'bound'; workspaceDir: string } | { state: 'unbound' | 'unverifiable'; reason: string };

export type LegacyLedgerUpgradeGate =
  | { ok: true; workspaces: readonly string[] }
  | { ok: false; reason: string; nextAction: string; pendingWorkspaces: readonly string[]; workspaces: readonly string[]; scopeVerified: boolean };

const LEGACY_LEDGER = 'principle_training_state.json';
const KEEP_CURRENT_VERSION = 'Do not remove the old ledger. The one-time automatic upgrade needs a verified stop of all PD writers (including host apps, MCP servers and scheduled runs). No data command is required.';

export function inspectLegacyLedgerUpgrade(input: {
  workspaceDir: string;
  manifest: { workspaces: readonly string[]; warning?: string };
  bindings: readonly Binding[];
  defaultWorkspaces?: readonly string[];
}): LegacyLedgerUpgradeGate {
  const pending: string[] = [];
  const workspaces = new Map<string, string>();
  const uncertain: string[] = [];
  const register = (workspaceDir: string): void => {
    const absolute = path.resolve(workspaceDir);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    workspaces.set(key, absolute);
  };
  register(input.workspaceDir);
  for (const workspaceDir of [...input.manifest.workspaces, ...(input.defaultWorkspaces ?? [])]) register(workspaceDir);
  if (input.manifest.warning !== undefined) uncertain.push(input.manifest.warning);
  for (const binding of input.bindings) {
    if (binding.state === 'bound') register(binding.workspaceDir);
    else if (binding.state === 'unverifiable') uncertain.push(binding.reason);
  }
  let needsSchemaMaintenance = false;
  for (const workspaceDir of workspaces.values()) {
    // Classification here only decides whether the standalone offline lane is
    // required. Exact DDL admission is performed by the staged core, once
    // all writers are stopped. An unrecognized/corrupt DB must not silently
    // skip maintenance and get reported as a normal successful update.
    const dbPath = path.join(workspaceDir, '.pd', 'state.db');
    try {
      const stateStat = fs.lstatSync(dbPath);
      if (!stateStat.isFile()) throw new Error('state.db is not a regular file.');
      try {
        const db = new Database(dbPath, {readonly: true, fileMustExist: true});
        try {
          const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get() as {version?: string} | undefined;
          if (row?.version !== '005') needsSchemaMaintenance = true;
        } finally { db.close(); }
      } catch { needsSchemaMaintenance = true; }
    } catch (error) {
      if ((error as {code?: string}).code !== 'ENOENT') uncertain.push(`Could not inspect state.db for ${workspaceDir}.`);
    }
    const source = path.join(workspaceDir, '.state', LEGACY_LEDGER);
    try {
      // A dangling symlink, a directory, or a zero-byte legacy source is not
      // absence; only the true ENOENT disposition allows a no-op.
      fs.lstatSync(source);
      pending.push(workspaceDir);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        uncertain.push(`Could not inspect the ledger source for ${workspaceDir}.`);
      }
    }
  }
  if (pending.length > 0 || needsSchemaMaintenance || uncertain.length > 0) {
    return {
      ok: false,
      reason: uncertain.length > 0 ? 'legacy_ledger_workspace_scope_unverifiable' : 'legacy_ledger_writer_quiescence_unavailable',
      scopeVerified: uncertain.length === 0,
      nextAction: KEEP_CURRENT_VERSION,
      pendingWorkspaces: pending,
      workspaces: [...workspaces.values()],
    };
  }
  return { ok: true, workspaces: [...workspaces.values()] };
}

/** Only used by the standalone maintenance installer, never by runtime. */
export interface LedgerMaintenancePorts {
  schemaWorkspaces?: readonly string[];
  scheduler(op: 'status' | 'disable' | 'enable'): Promise<{ ok: boolean; detail?: string; registered?: boolean | null; enabled?: boolean | null }>;
  scan(): { ok: boolean; writerPids: readonly number[] };
  migrate(workspace: string, mode: 'dry-run' | 'confirmOffline'): { ok: boolean };
}
type SchemaBackup = { workspace: string; path: string };
type MaintenanceRecord = {
  enabledBefore: boolean; committed: boolean; installerPid: number;
  schemaBackups?: SchemaBackup[]; schemaMutationStarted?: boolean; forwardOnly?: boolean;
};
interface StateSchemaMaintenance {
  inspectOfflineStateSchema(workspace: string): 'missing' | 'current' | 'old004' | 'new004';
  upgradeOfflineStateSchema(workspace: string): unknown;
  snapshotOfflineStateSchema(workspace: string, snapshot: string): Promise<void>;
  restoreOfflineStateSchema(workspace: string, snapshot: string): Promise<void>;
}
function snapshotPath(workspace: string): string {
  return path.join(workspace, '.pd', `state.db.upgrade-004-${randomUUID()}.snapshot`);
}
function validBackup(value: unknown): value is SchemaBackup {
  if (value === null || typeof value !== 'object') return false;
  const workspace: unknown = Reflect.get(value, 'workspace');
  const backupPath: unknown = Reflect.get(value, 'path');
  return typeof workspace === 'string'
    && typeof backupPath === 'string'
    && path.dirname(backupPath) === path.join(workspace, '.pd')
    && /^state\.db\.upgrade-004-[0-9a-f-]{36}\.snapshot$/.test(path.basename(backupPath));
}
const markerPath = (pdHome: string): string => path.join(pdHome, 'legacy-ledger-maintenance.json');
export function hasLedgerMaintenanceMarker(pdHome: string): boolean {
  try { fs.lstatSync(markerPath(pdHome)); return true; }
  catch (error) { return (error as { code?: string }).code !== 'ENOENT'; }
}
export function assertLedgerWritersStopped(ports: Pick<LedgerMaintenancePorts, 'scan'>): void {
  const scan = ports.scan();
  if (!scan.ok || scan.writerPids.length > 0) {
    throw new Error('Close Codex, OpenClaw, WorkBuddy, and the PD desktop (including their background processes). Keep them closed until the official installer finishes. Old writers could not be confirmed stopped.');
  }
}
export class LegacyLedgerMaintenance {
  private record: MaintenanceRecord | undefined;
  private readonly marker: string;
  private readonly allWorkspaces: readonly string[];
  constructor(private readonly pdHome: string, private readonly workspaces: readonly string[], private readonly ports: LedgerMaintenancePorts) {
    this.marker = markerPath(pdHome);
    this.allWorkspaces = ports.schemaWorkspaces ?? workspaces;
  }
  get committed(): boolean { return this.record?.committed === true || this.record?.forwardOnly === true; }
  get ownsRecord(): boolean { return this.record !== undefined; }
  get hasSchemaChanges(): boolean { return this.record?.schemaMutationStarted === true; }
  private schema?: StateSchemaMaintenance;

  async stageSchema(workspaces: readonly string[], schema: StateSchemaMaintenance): Promise<void> {
    if (!this.record) throw new Error('Ledger maintenance not prepared.');
    this.schema = schema;
    if (workspaces.some(workspace => !this.allWorkspaces.includes(workspace))) throw new Error('Unverified state schema workspace.');
    assertLedgerWritersStopped(this.ports);
    const candidates = workspaces.filter(workspace => {
      const kind = schema.inspectOfflineStateSchema(workspace);
      return kind === 'old004' || kind === 'new004';
    });
    // Complete and verify every rollback snapshot before any database mutation.
    const backups = [...(this.record.schemaBackups ?? [])];
    for (const workspace of candidates) {
      if (backups.some(backup => backup.workspace === workspace)) continue;
      const backup = {workspace, path: snapshotPath(workspace)};
      backups.push(backup);
      this.save({...this.record, schemaBackups: backups});
      await schema.snapshotOfflineStateSchema(workspace, backup.path);
    }
    if (candidates.length > 0) {
      this.save({...this.record, schemaMutationStarted: true});
      for (const workspace of candidates) {
        assertLedgerWritersStopped(this.ports);
        schema.upgradeOfflineStateSchema(workspace);
      }
    }
  }

  async rollbackSchema(): Promise<void> {
    if (this.committed || !this.record || !this.record.schemaMutationStarted) return;
    if (!this.schema) throw new Error('State schema recovery helper unavailable; keep PD writers stopped.');
    assertLedgerWritersStopped(this.ports);
    for (const backup of this.record.schemaBackups ?? []) await this.schema.restoreOfflineStateSchema(backup.workspace, backup.path);
    this.save({...this.record, schemaMutationStarted: false});
  }

  // Once the fully verified runtime enters the existing durable commit lane,
  // never roll back to a reader of old004. On a crash the marker directs retry
  // forward, even if active.json was not yet published.
  markCommitIntent(): void {
    if (!this.record) throw new Error('Ledger maintenance not prepared.');
    this.save({...this.record, forwardOnly: true});
  }

  private cleanupSchemaSnapshots(): void {
    if (!this.record) return;
    for (const backup of this.record.schemaBackups ?? []) {
      // SQLite backup verification can leave WAL/SHM sidecars even after its
      // last readonly connection closes. These are precisely the installer-
      // owned random snapshot's files, never the live state.db companions.
      for (const suffix of ['-wal','-shm','-journal','']) {
        try { fs.unlinkSync(backup.path + suffix); }
        catch (error) { if ((error as {code?: string}).code !== 'ENOENT') throw error; }
      }
    }
    this.save({...this.record, schemaBackups: [], schemaMutationStarted: false});
  }
  completed = false;
  private async enabled(): Promise<boolean> {
    const state = await this.ports.scheduler('status');
    if (state.ok && state.registered === false) return false;
    if (state.ok && state.registered === true && typeof state.enabled === 'boolean') return state.enabled;
    throw new Error('Cannot verify PD scheduler status; no ledger will be removed.');
  }
  private save(record: MaintenanceRecord, exclusive = false): void {
    if (exclusive) fs.writeFileSync(this.marker, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    else {
      const temp = `${this.marker}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flush: true });
      fs.renameSync(temp, this.marker);
    }
    this.record = record;
  }
  async prepare(): Promise<void> {
    if (hasLedgerMaintenanceMarker(this.pdHome)) {
      const record: unknown = JSON.parse(fs.readFileSync(this.marker, 'utf8'));
      if (record === null || typeof record !== 'object' || !Object.hasOwn(record, 'enabledBefore') || !Object.hasOwn(record, 'committed') || !Object.hasOwn(record, 'installerPid')) throw new Error('Unreadable ledger maintenance marker. Source preserved.');
      const enabledBefore: unknown = Reflect.get(record, 'enabledBefore');
      const committed: unknown = Reflect.get(record, 'committed');
      const installerPid: unknown = Reflect.get(record, 'installerPid');
      if (typeof enabledBefore !== 'boolean' || typeof committed !== 'boolean' || typeof installerPid !== 'number' || !Number.isInteger(installerPid) || installerPid < 1) throw new Error('Unreadable ledger maintenance marker. Source preserved.');
      const rawBackups: unknown = Reflect.get(record, 'schemaBackups');
      let schemaBackups: SchemaBackup[] | undefined;
      if (rawBackups !== undefined) {
        if (!Array.isArray(rawBackups)) throw new Error('Unreadable schema rollback marker. Source preserved.');
        const validated = rawBackups.filter((backup): backup is SchemaBackup => validBackup(backup) && this.allWorkspaces.includes(backup.workspace));
        if (validated.length !== rawBackups.length) throw new Error('Unreadable schema rollback marker. Source preserved.');
        schemaBackups = validated;
      }
      const saved: MaintenanceRecord = { enabledBefore, committed, installerPid,
        schemaBackups,
        schemaMutationStarted: Reflect.get(record,'schemaMutationStarted') === true,
        forwardOnly: Reflect.get(record,'forwardOnly') === true,
      };
      if (saved.installerPid !== process.pid) {
        // Never take ownership of another live installer's maintenance. An
        // uninspectable PID is treated as live, not as proof of its exit.
        let exited = false;
        try { process.kill(saved.installerPid, 0); }
        catch (error) { exited = (error as { code?: string }).code === 'ESRCH'; }
        if (!exited) throw new Error('Another installer is still performing the ledger maintenance. Wait for it to finish.');
        // An interrupted schema mutation may have displaced the old runtime
        // in a previous installer transaction. Recover by finishing forward;
        // never restore an old DB under an unverified runtime identity.
        this.save({ ...saved, installerPid: process.pid, forwardOnly: saved.forwardOnly || saved.schemaMutationStarted });
        if (!saved.schemaMutationStarted && !saved.committed && !saved.forwardOnly) this.cleanupSchemaSnapshots();
      } else this.record = saved;
    } else {
      this.save({ enabledBefore: await this.enabled(), committed: false, installerPid: process.pid }, true);
    }
    if (await this.enabled()) {
      // The old CLI can legitimately refuse while a managed run owns the
      // shared lifecycle lock. Retry only that temporary refusal.
      for (let attempt = 0; attempt < 31; attempt++) {
        const result = await this.ports.scheduler('disable');
        if (!await this.enabled()) break;
        if (result.detail !== 'service_host_cli_refused:service_run_in_progress:held' || attempt === 30) {
          throw new Error(`PD scheduler could not be disabled (${result.detail ?? 'no verified disable result'}). Source preserved.`);
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
    assertLedgerWritersStopped(this.ports);
  }
  /** Do not remove a source or modify the SQLite ledger before runtime commit. */
  validateBeforeCommit(): void {
    assertLedgerWritersStopped(this.ports);
    for (const workspace of this.workspaces) if (!this.ports.migrate(workspace, 'dry-run').ok) throw new Error('Legacy ledger validation failed. Source preserved.');
  }
  async completeAfterCommit(): Promise<void> {
    if (!this.record) throw new Error('Ledger maintenance not prepared.');
    // Persistence MUST precede cleanup. A crash can now only retry forward.
    this.save({ ...this.record, committed: true });
    if (await this.enabled()) throw new Error('PD scheduler unexpectedly resumed. Source preserved.');
    for (const workspace of this.workspaces) {
      assertLedgerWritersStopped(this.ports);
      if (!this.ports.migrate(workspace, 'confirmOffline').ok) throw new Error('Ledger migration failed. Source preserved.');
    }
    this.cleanupSchemaSnapshots();
    await this.restoreScheduler();
    this.completed = true;
  }
  /** Only called after a pre-commit abort or after all migrations succeed. */
  async restoreScheduler(): Promise<void> {
    if (!this.record || this.completed) return;
    if (!this.record.committed && this.record.schemaMutationStarted) throw new Error('State database rollback not verified; keep PD writers stopped.');
    if (!this.record.committed) this.cleanupSchemaSnapshots();
    if (!this.record.enabledBefore && await this.enabled()) throw new Error('PD scheduler unexpectedly enabled; keep writers stopped until the original state is restored.');
    if (this.record.enabledBefore && !await this.enabled()) {
      await this.ports.scheduler('enable');
      if (!await this.enabled()) throw new Error('Could not restore the original PD scheduler state. Re-run the official installer.');
    }
    fs.unlinkSync(this.marker);
    this.record = undefined;
  }
}

export async function loadPackagedLedgerMigration(runtimeDir: string): Promise<LedgerMaintenancePorts['migrate']> {
  const location = path.join(runtimeDir, 'core', 'dist', 'runtime', 'store', 'offline-principle-ledger-cutover.js');
  const module = await import(pathToFileURL(location).href) as { cutoverOfflinePrincipleLedger?: LedgerMaintenancePorts['migrate'] };
  if (typeof module.cutoverOfflinePrincipleLedger !== 'function') throw new Error('Official installer lacks the packaged ledger migration.');
  return module.cutoverOfflinePrincipleLedger;
}

export async function loadPackagedStateSchemaMigration(runtimeDir: string): Promise<StateSchemaMaintenance> {
  const location = path.join(runtimeDir, 'core', 'dist', 'runtime', 'store', 'offline-state-schema-upgrade.js');
  const module = await import(pathToFileURL(location).href) as StateSchemaMaintenance;
  for (const name of ['inspectOfflineStateSchema','upgradeOfflineStateSchema','snapshotOfflineStateSchema','restoreOfflineStateSchema'] as const) {
    if (typeof module[name] !== 'function') throw new Error('Official installer lacks the packaged state schema migration.');
  }
  return module;
}
