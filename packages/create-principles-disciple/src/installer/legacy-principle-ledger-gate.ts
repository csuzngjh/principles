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

type Binding = { state: 'bound'; workspaceDir: string } | { state: 'unbound' | 'unverifiable'; reason: string };

export type LegacyLedgerUpgradeGate =
  | { ok: true; workspaces: readonly string[] }
  | { ok: false; reason: string; nextAction: string; pendingWorkspaces: readonly string[]; scopeVerified: boolean };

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
  for (const workspaceDir of workspaces.values()) {
    const source = path.join(workspaceDir, '.state', LEGACY_LEDGER);
    try {
      // A dangling symlink, a directory, or a zero-byte legacy source is not
      // absence; only the true ENOENT disposition allows a no-op.
      fs.lstatSync(source);
      pending.push(workspaceDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        uncertain.push(`Could not inspect the ledger source for ${workspaceDir}.`);
      }
    }
  }
  if (pending.length > 0 || uncertain.length > 0) {
    return {
      ok: false,
      reason: uncertain.length > 0 ? 'legacy_ledger_workspace_scope_unverifiable' : 'legacy_ledger_writer_quiescence_unavailable',
      scopeVerified: uncertain.length === 0,
      nextAction: KEEP_CURRENT_VERSION,
      pendingWorkspaces: pending,
    };
  }
  return { ok: true, workspaces: [...workspaces.values()] };
}

/** Only used by the standalone maintenance installer, never by runtime. */
export interface LedgerMaintenancePorts {
  scheduler(op: 'status' | 'disable' | 'enable'): Promise<{ ok: boolean; registered?: boolean | null; enabled?: boolean | null }>;
  scan(): { ok: boolean; writerPids: readonly number[] };
  migrate(workspace: string, mode: 'dry-run' | 'confirmOffline'): { ok: boolean };
}
type MaintenanceRecord = { enabledBefore: boolean; committed: boolean; installerPid: number };
const markerPath = (pdHome: string): string => path.join(pdHome, 'legacy-ledger-maintenance.json');
export function hasLedgerMaintenanceMarker(pdHome: string): boolean {
  try { fs.lstatSync(markerPath(pdHome)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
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
  constructor(private readonly pdHome: string, private readonly workspaces: readonly string[], private readonly ports: LedgerMaintenancePorts) {
    this.marker = markerPath(pdHome);
  }
  get committed(): boolean { return this.record?.committed === true; }
  completed = false;
  private async enabled(): Promise<boolean> {
    const state = await this.ports.scheduler('status');
    if (state.ok && state.registered === false) return false;
    if (state.ok && state.registered === true && typeof state.enabled === 'boolean') return state.enabled;
    throw new Error('Cannot verify PD scheduler status; no ledger will be removed.');
  }
  private save(record: MaintenanceRecord, exclusive = false): void {
    if (exclusive) fs.writeFileSync(this.marker, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    else {
      const temp = `${this.marker}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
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
      const saved: MaintenanceRecord = { enabledBefore, committed, installerPid };
      if (saved.installerPid !== process.pid) {
        // Never take ownership of another live installer's maintenance. An
        // uninspectable PID is treated as live, not as proof of its exit.
        let exited = false;
        try { process.kill(saved.installerPid, 0); }
        catch (error) { exited = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        if (!exited) throw new Error('Another installer is still performing the ledger maintenance. Wait for it to finish.');
        this.save({ ...saved, installerPid: process.pid });
      } else this.record = saved;
    } else {
      this.save({ enabledBefore: await this.enabled(), committed: false, installerPid: process.pid }, true);
    }
    if (await this.enabled()) {
      await this.ports.scheduler('disable');
      if (await this.enabled()) throw new Error('PD scheduler could not be disabled. Source preserved.');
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
    await this.restoreScheduler();
    this.completed = true;
  }
  /** Only called after a pre-commit abort or after all migrations succeed. */
  async restoreScheduler(): Promise<void> {
    if (!this.record || this.completed) return;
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
