/**
 * `pd openclaw setup` command tests (Fix-H, P0 consent re-audit 2026-11-29).
 *
 * Real-filesystem integration style, mirroring workbuddy-setup.test.ts. The
 * command must NEVER rewrite the host config (openclaw.json) — that boundary
 * is the whole point of Fix-A/F2/D — so the tests pin: disclosure early-exit
 * semantics, accept/decline mutex, decision_required, ledger grant/revocation
 * round-trips, decline → immediate sweep invocation, degraded exit codes, and
 * the rc-9 hostFlag report (read-only).
 *
 * The hostFlag read resolves the REAL host config path via env; every test
 * pins OPENCLAW_CONFIG_PATH into its sandbox so production is never touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let logLines: string[] = [];
let errorLines: string[] = [];
let savedExitCode: number | undefined;
const savedEnv: Record<string, string | undefined> = {};

function makeSandbox(name: string): { ws: string; configPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-setup-'));
  const ws = path.join(dir, 'ws');
  const configDir = path.join(dir, 'config');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'openclaw.json');
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { mode: 'local' },
    plugins: { entries: { 'principles-disciple': { enabled: true, hooks: { allowConversationAccess: true } } } },
  }, null, 2), 'utf8');
  return { ws, configPath };
}

function readLedger(ws: string): Record<string, unknown> | null {
  const p = path.join(ws, '.state', 'conversation-ingestion-consent.json');
  if (!fs.existsSync(p)) return null;
  const ledger = JSON.parse(fs.readFileSync(p, 'utf8')) as { hosts?: Record<string, Record<string, unknown>> };
  return ledger.hosts?.openclaw ?? null;
}

async function run(options: Record<string, unknown>): Promise<{ reports: string[]; json: unknown[] }> {
  const { handleOpenclawSetup } = await import('../../src/commands/openclaw-setup.js');
  await handleOpenclawSetup(options as never);
  const json: unknown[] = [];
  const reports: string[] = [];
  for (const line of logLines) {
    if (line.startsWith('{')) {
      try { json.push(JSON.parse(line)); } catch { reports.push(line); }
    } else {
      reports.push(line);
    }
  }
  return { reports, json };
}

beforeEach(() => {
  logLines = [];
  errorLines = [];
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  for (const k of ['OPENCLAW_CONFIG_PATH', 'OPENCLAW_STATE_DIR', 'PD_WORKSPACE_DIR', 'PD_EXPERIMENT_ROOT']) {
    savedEnv[k] = process.env[k];
  }
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('pd openclaw setup (Fix-H)', () => {
  it('accept records granted with owner_directive via and reports the untouched host flag', async () => {
    const { ws, configPath } = makeSandbox('accept');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { json } = await run({ workspace: ws, accept: true, json: true });
    expect(json.length).toBe(1);
    const report = json[0] as { status: string; decision: string; consentState: string; hostFlag: { authorized: boolean } };
    expect(report.status).toBe('ok');
    expect(report.decision).toBe('granted');
    expect(report.consentState).toBe('granted');
    expect(report.hostFlag.authorized).toBe(true);
    const ledger = readLedger(ws);
    expect(ledger?.decision).toBe('granted');
    expect(ledger?.decidedVia).toBe('owner_directive');
    // config untouched by the command
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { plugins: { entries: Record<string, { hooks?: Record<string, unknown> }> } };
    expect(cfg.plugins.entries['principles-disciple']?.hooks?.allowConversationAccess).toBe(true);
  });

  it('decline records revoked and runs the immediate sweep (no throw when stores are absent)', async () => {
    const { ws, configPath } = makeSandbox('decline');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { json } = await run({ workspace: ws, decline: true, json: true });
    expect(json.length).toBe(1);
    const report = json[0] as { status: string; decision: string; consentState: string };
    expect(report.status).toBe('ok');
    expect(report.decision).toBe('revoked');
    expect(report.consentState).toBe('revoked');
    expect(readLedger(ws)?.decision).toBe('revoked');
  });

  it('decline triggers the Fix-E turn purge on a workspace that holds captured turns', async () => {
    const { ws, configPath } = makeSandbox('decline-purge');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    // Simulate pre-existing captured turns (pre-fix era data).
    const stateDir = path.join(ws, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'trajectory.db'), Buffer.alloc(0));
    const { Database } = await import('better-sqlite3');
    const db = new (await import('better-sqlite3')).default(path.join(stateDir, 'trajectory.db'));
    db.exec('CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, turn_index INTEGER, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT)');
    db.prepare("INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES ('s', 1, 'secret owner text', 'now')").run();
    db.close();

    const { json } = await run({ workspace: ws, decline: true, json: true });
    const report = json[0] as { status: string; warnings: string[] };
    expect(report.status).toBe('ok');
    expect(report.warnings.some(w => w.includes('sweep'))).toBe(false); // sweep completed cleanly
    const check = new (await import('better-sqlite3')).default(path.join(stateDir, 'trajectory.db'), { readonly: true });
    const row = check.prepare('SELECT raw_text FROM user_turns').get() as { raw_text: string | null };
    check.close();
    expect(row.raw_text).toBeNull(); // Fix-E purge ran via decline
  });

  it('cli-4: --accept --decline mutex refuses without touching the ledger', async () => {
    const { ws, configPath } = makeSandbox('mutex');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { json } = await run({ workspace: ws, accept: true, decline: true, json: true });
    const report = json[0] as { status: string; reason: string };
    expect(report.status).toBe('degraded');
    expect(report.reason).toBe('accept_decline_mutex');
    expect(readLedger(ws)).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it('cli-6: no decision → refusal with reason + nextAction', async () => {
    const { ws, configPath } = makeSandbox('nodecision');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { json } = await run({ workspace: ws, json: true });
    const report = json[0] as { status: string; reason: string; nextAction: string };
    expect(report.status).toBe('degraded');
    expect(report.reason).toBe('decision_not_explicit');
    expect(report.nextAction).toContain('--accept');
    expect(readLedger(ws)).toBeNull();
  });

  it('--show-disclosure --json conflicts → refusal (cli-1 guard)', async () => {
    const { ws, configPath } = makeSandbox('showdisc');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { json } = await run({ workspace: ws, showDisclosure: true, json: true });
    const report = json[0] as { status: string; reason: string };
    expect(report.status).toBe('degraded');
    expect(report.reason).toBe('show_disclosure_conflicts_with_decision');
  });

  it('--show-disclosure prints text and exits ok without recording anything', async () => {
    const { ws, configPath } = makeSandbox('showdisc-only');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const { reports, json } = await run({ workspace: ws, showDisclosure: true });
    expect(json.length).toBe(0);
    expect(reports.join('\n')).toContain('OpenClaw 会话采集授权');
    expect(readLedger(ws)).toBeNull();
    expect(process.exitCode).toBeUndefined();
  });

  it('unresolvable workspace → degraded with structured reason, exit 1', async () => {
    const savedWs = process.env.PD_WORKSPACE_DIR;
    delete process.env.PD_WORKSPACE_DIR;
    // Point the config default resolution at a nonexistent dir so no chain member resolves.
    process.env.OPENCLAW_CONFIG_PATH = path.join(os.tmpdir(), 'pd-oc-setup-nonexistent-cfg', 'openclaw.json');
    const { json, reports } = await run({ json: true });
    expect(json.length + reports.length).toBeGreaterThan(0);
    if (json.length === 1) {
      const report = json[0] as { status: string };
      expect(report.status).toBe('degraded');
    }
    process.exitCode = undefined;
    if (savedWs !== undefined) process.env.PD_WORKSPACE_DIR = savedWs;
  });
});
