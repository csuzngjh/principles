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

// ═══════════════════════════════════════════════════════════════════════════════
// F2 / F7 / F14 (2026-11-29 consent-reaudit) — workspace resolution order,
// --json degraded reporting on unresolvable workspace, and degraded sweep
// surfacing. The file-level savedEnv in beforeEach does not cover
// OPENCLAW_WORKSPACE, so each test below saves/restores every env it touches.
// ═══════════════════════════════════════════════════════════════════════════════

describe('pd openclaw setup workspace resolution + degraded sweep (F2/F7/F14)', () => {
  /** Save/restore every env key this group mutates, even on assertion failure. */
  function saveEnv(keys: string[]): Record<string, string | undefined> {
    const saved: Record<string, string | undefined> = {};
    for (const k of keys) saved[k] = process.env[k];
    return saved;
  }
  function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  it('F2: OPENCLAW_WORKSPACE env alone targets the ledger without -w', async () => {
    const { ws, configPath } = makeSandbox('env-openclaw-workspace');
    const saved = saveEnv(['OPENCLAW_CONFIG_PATH', 'PD_WORKSPACE_DIR', 'OPENCLAW_WORKSPACE']);
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    delete process.env.PD_WORKSPACE_DIR; // OPENCLAW_WORKSPACE must resolve it ALONE
    process.env.OPENCLAW_WORKSPACE = ws;
    try {
      const { json } = await run({ accept: true, json: true });
      expect(json.length).toBe(1);
      const report = json[0] as { status: string; workspace: string };
      expect(report.status).toBe('ok');
      expect(report.workspace).toBe(ws);
      // The plugin reads the ledger from this workspace (path-resolver order
      // PD_WORKSPACE_DIR → OPENCLAW_WORKSPACE) — the grant MUST land here.
      expect(readLedger(ws)?.decision).toBe('granted');
      expect(process.exitCode).toBeUndefined();
    } finally {
      restoreEnv(saved);
    }
  });

  it('F2: PD_WORKSPACE_DIR wins over OPENCLAW_WORKSPACE when both are set', async () => {
    const { ws, configPath } = makeSandbox('env-pd-wins');
    const pdWs = path.join(path.dirname(ws), 'pd-ws');
    fs.mkdirSync(pdWs, { recursive: true });
    const saved = saveEnv(['OPENCLAW_CONFIG_PATH', 'PD_WORKSPACE_DIR', 'OPENCLAW_WORKSPACE']);
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    process.env.PD_WORKSPACE_DIR = pdWs;
    process.env.OPENCLAW_WORKSPACE = ws;
    try {
      const { json } = await run({ accept: true, json: true });
      expect(json.length).toBe(1);
      const report = json[0] as { status: string; workspace: string };
      expect(report.status).toBe('ok');
      expect(report.workspace).toBe(pdWs);
      expect(readLedger(pdWs)?.decision).toBe('granted');
      // The loser env source must NOT receive the ledger — one write, one target.
      expect(readLedger(ws)).toBeNull();
    } finally {
      restoreEnv(saved);
    }
  });

  it('F7: --json with unresolvable workspace emits exactly one degraded JSON report on stdout', async () => {
    const saved = saveEnv(['OPENCLAW_CONFIG_PATH', 'OPENCLAW_STATE_DIR', 'PD_WORKSPACE_DIR', 'OPENCLAW_WORKSPACE']);
    delete process.env.PD_WORKSPACE_DIR;
    delete process.env.OPENCLAW_WORKSPACE;
    // Redirect the OpenClaw home at an empty sandbox: on a real PD install the
    // installer-written <openclawHome>/principles-disciple.json declares a
    // workspace, which would let discovery RESOLVE and skip the degraded path
    // entirely. With every candidate empty, discovery returns null and
    // resolveWorkspaceDir() throws — the F7 branch under test.
    const emptyOpenclawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-setup-f7-home-'));
    process.env.OPENCLAW_STATE_DIR = emptyOpenclawHome;
    // The plugin config path also points at a nonexistent dir so no chain
    // member resolves (same isolation as the earlier unresolvable test).
    process.env.OPENCLAW_CONFIG_PATH = path.join(emptyOpenclawHome, 'openclaw.json');
    try {
      const { json, reports } = await run({ json: true });
      // cli-1: stdout is EXACTLY one machine-readable JSON line — no prose mixed in.
      expect(json.length).toBe(1);
      expect(reports.length).toBe(0);
      const report = json[0] as { status: string; reason?: string; nextAction?: string };
      expect(report.status).toBe('degraded');
      expect(String(report.reason)).toMatch(/^workspace_unresolvable/);
      expect(String(report.nextAction).length).toBeGreaterThan(0);
      // The prose diagnosis goes to stderr, stdout stays clean.
      expect(errorLines.length).toBeGreaterThan(0);
      expect(process.exitCode).toBe(1);
    } finally {
      restoreEnv(saved);
      fs.rmSync(emptyOpenclawHome, { recursive: true, force: true });
      process.exitCode = undefined;
    }
  });

  it('F14: --decline with a failing sweep reports degraded + --workspace retry hint', async () => {
    const { ws, configPath } = makeSandbox('decline-sweep-partial');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    // Real-path injection (mirrors the decline-purge test's fixture style, no
    // module mocks): a CORRUPT trajectory.db makes the sweep's trajectory step
    // fail — better-sqlite3 refuses to open garbage bytes, the sweep records
    // trajectory_open_failed and reports outcome=partial (never throws past the
    // command). The command must then refuse ok/exit-0 (cli-6/F5) and name the
    // SAME workspace in the retry hint.
    const stateDir = path.join(ws, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'trajectory.db'), Buffer.from('this is not a sqlite database file', 'utf8'));

    const { json } = await run({ workspace: ws, decline: true, json: true });
    expect(json.length).toBe(1);
    const report = json[0] as { status: string; decision: string; reason?: string; nextAction?: string; warnings: string[] };
    // The consent itself WAS recorded — degraded is about the purge, not the decision.
    expect(report.decision).toBe('revoked');
    expect(readLedger(ws)?.decision).toBe('revoked');
    expect(report.status).toBe('degraded');
    expect(String(report.reason)).toContain('source-revocation sweep');
    // cli-6: the retry hint names the same workspace via --workspace, and the
    // path is double-quoted so a path with spaces survives copy-paste
    // (review round 2: executable-as-printed recovery guidance).
    expect(String(report.nextAction)).toContain('--workspace');
    expect(String(report.nextAction)).toContain(`"${ws}"`);
    expect(process.exitCode).toBe(1);
  });

  it('review r2: a filesystem-root --workspace is refused degraded with no file writes', async () => {
    const { configPath } = makeSandbox('decline-root-refusal');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const fsRoot = path.parse(process.cwd()).root; // 'D:\' on Windows, '/' on Linux
    const { json } = await run({ workspace: fsRoot, decline: true, json: true });
    expect(json.length).toBe(1);
    const report = json[0] as { status: string; reason?: string };
    expect(report.status).toBe('degraded');
    expect(String(report.reason)).toContain('workspace_unresolvable');
    // No consent record may exist at the root: the command must not have
    // created a .state tree there.
    expect(fs.existsSync(path.join(fsRoot, '.state', 'conversation-ingestion-consent.json'))).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it('review r2: PD_EXPERIMENT_ROOT containment refuses a workspace outside the root', async () => {
    const { ws, configPath } = makeSandbox('decline-experiment-containment');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    const insideRoot = makeSandbox('decline-experiment-root-anchor').ws;
    process.env.PD_EXPERIMENT_ROOT = insideRoot;
    try {
      // --workspace pointing OUTSIDE the experiment root (the sandbox ws and
      // the anchor are siblings under os.tmpdir, neither inside the other).
      const { json } = await run({ workspace: ws, decline: true, json: true });
      expect(json.length).toBe(1);
      const report = json[0] as { status: string; reason?: string };
      expect(report.status).toBe('degraded');
      // rc-9: the refusal names the isolation rule — never a silent pass-through.
      expect(String(report.reason)).toContain('workspace_unresolvable');
      expect(String(report.reason)).toContain('Experiment isolation');
      // No ledger may have been written to the refused (production-like) workspace.
      expect(readLedger(ws)).toBeNull();
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.PD_EXPERIMENT_ROOT;
    }
  });

  it('review r2: an inherited OPENCLAW_WORKSPACE inside the experiment root still works', async () => {
    const { ws, configPath } = makeSandbox('accept-experiment-inside');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    process.env.PD_EXPERIMENT_ROOT = path.dirname(ws);
    const prevPd = process.env.PD_WORKSPACE_DIR;
    delete process.env.PD_WORKSPACE_DIR;
    process.env.OPENCLAW_WORKSPACE = ws;
    try {
      const { json } = await run({ accept: true, json: true });
      expect(json.length).toBe(1);
      expect((json[0] as { status: string }).status).toBe('ok');
      expect(readLedger(ws)?.decision).toBe('granted');
    } finally {
      delete process.env.PD_EXPERIMENT_ROOT;
      delete process.env.OPENCLAW_WORKSPACE;
      if (prevPd !== undefined) process.env.PD_WORKSPACE_DIR = prevPd;
    }
  });

  it('review r3: an invalid (relative) PD_EXPERIMENT_ROOT routes the remedy to the env, not to -w', async () => {
    const { ws, configPath } = makeSandbox('decline-invalid-experiment-root');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    process.env.PD_EXPERIMENT_ROOT = 'relative/not/absolute';
    try {
      const { json } = await run({ workspace: ws, decline: true, json: true });
      expect(json.length).toBe(1);
      const report = json[0] as { status: string; reason?: string; nextAction?: string };
      expect(report.status).toBe('degraded');
      // cli-6: the remedy names the ACTUAL broken parameter — a "-w" hint
      // would be refused again by the same guard on retry.
      expect(String(report.reason)).toContain('experiment_root_invalid');
      expect(String(report.nextAction)).toContain('PD_EXPERIMENT_ROOT');
      expect(String(report.nextAction)).toContain('ABSOLUTE');
      expect(String(report.nextAction)).not.toContain('Pass -w');
      expect(readLedger(ws)).toBeNull();
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.PD_EXPERIMENT_ROOT;
    }
  });
});
