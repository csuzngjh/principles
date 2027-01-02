// PD Observatory — load evidence & inventory triage collector (QC round 5 unified).
//
// Unified conservative contract (integrating WorkBuddy P1-04 and Codex's stricter
// review, UNBOUND_LOAD_PRODUCERS in observatory-checks.mjs):
//   - Local hook/registration logs and current disk metadata DO NOT independently
//     prove BOTH the loaded bytes AND the live host instance for any of the three
//     hosts. Therefore collectNativeLoadEvidence NEVER emits trust:'native'
//     loadedByHost entries or nativeReceipts for any host (loadedByHost=[],
//     nativeReceipts=[], availability.native=false, loadProven=false everywhere).
//   - Previously sealed heuristic receipts from openclaw_gateway_native_log /
//     codex_host_hook_timing_log / workbuddy_host_hook_executor_log are rejected
//     at compare time (loaded_receipt_binding_unverified) even with valid seals.
//   - Triage-only inventory/activity facts (adapter versions, resolved @principles/core
//     package versions via createRequire, observed hook counts, OpenClaw observed
//     gateway PID/registration facts) are still surfaced in availability for
//     investigators — explicitly marked loadProven:false and never used as a
//     version-load receipt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const ID_RE = /^[\w.:@+-]{1,120}$/;
const isoOf = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString();
};

function safeStatFile(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

function readVersion(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && ID_RE.test(pkg.version) ? pkg.version : null;
  } catch {
    return null;
  }
}

function readTailLines(filePath, maxBytes) {
  const st = safeStatFile(filePath);
  if (!st || st.size === 0) return [];
  const size = Math.min(st.size, maxBytes);
  const start = st.size - size;
  const buf = Buffer.alloc(size);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, size, start);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift();
  return lines;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function resolveCoreInventory(adapterEntryPath) {
  const out = {
    packageName: '@principles/core',
    resolutionBasis: 'node_createRequire_resolve_from_adapter_entry',
    loadProven: false,
    version: null,
    pkgJsonPath: null,
    entryPath: null,
    entrySha256: null,
    entryMtimeIso: null,
  };
  try {
    const req = createRequire(adapterEntryPath);
    const pjPath = req.resolve('@principles/core/package.json');
    const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
    const entry = req.resolve('@principles/core');
    const st = safeStatFile(entry);
    out.version = typeof pj.version === 'string' ? pj.version : null;
    out.pkgJsonPath = pjPath;
    out.entryPath = entry;
    if (st) {
      out.entrySha256 = sha256(fs.readFileSync(entry));
      out.entryMtimeIso = isoOf(st.mtimeMs);
    }
  } catch (err) {
    out.resolveError = String(err && err.message ? err.message : 'resolve_failed').slice(0, 120);
  }
  return out;
}

function unproven(host, reason, extra = {}) {
  return {
    loadedByHost: [],
    nativeReceipts: [],
    availability: { host, native: false, reason, ...extra },
  };
}

// OpenClaw: registration logs + plugin version describe gateway activity and disk
// installation, still not a cryptographic load-bytes proof -> triage only.
function collectOpenClawTriage({ homeDir }) {
  const pluginDir = path.join(homeDir, '.openclaw', 'extensions', 'principles-disciple');
  const pluginReal = (() => { try { return fs.realpathSync.native(pluginDir); } catch { return null; } })();
  const version = readVersion(pluginDir);
  const entryPath = path.join(pluginDir, 'dist', 'bundle.js');
  const entryStat = safeStatFile(entryPath);
  const logDir = path.join(homeDir, '.openclaw', 'tmp', 'openclaw');
  const base = unproven('openclaw', 'host_instance_loaded_version_unverified', {
    inventoryOnly: {
      plugin: { version, entryPath, entrySha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null, loadProven: false },
      // Core is bundled inside bundle.js on disk, but disk bundle presence is
      // inventory; whether those bytes are loaded in a process is unproven.
      core: { delivery: 'bundled_in_plugin_bundle_on_disk', bundlePath: entryPath, version, sha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null, loadProven: false },
    },
  });
  let files = [];
  try {
    files = fs.readdirSync(logDir).filter((n) => /^openclaw-\d{4}-\d{2}-\d{2}\.log$/.test(n)).sort().slice(-2).map((n) => path.join(logDir, n));
  } catch {
    return { ...base, availability: { ...base.availability, gatewayLogDirReadable: false } };
  }
  const events = [];
  for (const f of files) {
    for (const ln of readTailLines(f, 4 * 1024 * 1024)) {
      if (!ln.includes('principles-disciple') && !ln.includes('native runtime:')) continue;
      try {
        const row = JSON.parse(ln);
        const atMs = Date.parse(row._meta?.date ?? row.time ?? '');
        const msg = typeof row['1'] === 'string' ? row['1'] : '';
        if (!Number.isFinite(atMs)) continue;
        if (msg.startsWith('native runtime: ')) {
          const pid = JSON.parse(msg.slice('native runtime: '.length))?.pid;
          if (Number.isInteger(pid)) events.push({ atMs, pid });
        } else if (msg.includes('Principles Disciple Plugin registered.')) {
          const m = /\(Path:\s*([^)]+)\)/.exec(msg);
          let ok = false;
          try { ok = Boolean(pluginReal && fs.realpathSync.native(m[1].trim()).toLowerCase() === pluginReal.toLowerCase()); } catch { ok = false; }
          if (ok) events.push({ atMs, registered: true });
        }
      } catch { /* ignore */ }
    }
  }
  events.sort((a, b) => a.atMs - b.atMs);
  const lastReg = [...events].reverse().find((e) => e.registered);
  const nearbyPid = lastReg ? events.filter((e) => e.pid && Math.abs(e.atMs - lastReg.atMs) < 120000).at(-1) : null;
  return {
    ...base,
    availability: {
      ...base.availability,
      observedGatewayTriage: lastReg ? {
        registrationAt: isoOf(lastReg.atMs),
        gatewayPid: nearbyPid?.pid ?? null,
        gatewayPidAlive: nearbyPid ? isPidAlive(nearbyPid.pid) : false,
        loadProven: false,
        note: 'Gateway activity observation only — never a native version-load receipt.',
      } : null,
    },
  };
}

function collectCodexTriage({ Database, stageWalSnapshot, homeDir }) {
  const codexHome = path.join(homeDir, '.codex');
  const logsDb = path.join(codexHome, 'logs_2.sqlite');
  const cacheRoot = path.join(codexHome, 'plugins', 'cache', 'principles', 'principles-disciple');
  let pluginRoot = null;
  try {
    const dirs = fs.readdirSync(cacheRoot).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    pluginRoot = dirs.length ? path.join(cacheRoot, dirs.at(-1)) : null;
  } catch { /* ignore */ }
  let pluginData = path.join(codexHome, 'plugins', 'data', 'principles-disciple-principles');
  if (pluginRoot) {
    try {
      const req = createRequire(path.join(pluginRoot, 'package.json'));
      const locate = req(path.join(pluginRoot, 'scripts', 'pd-locate.cjs'));
      const res = locate.locatePluginData();
      if (res && res.ok && typeof res.pluginData === 'string') pluginData = res.pluginData;
    } catch { /* default */ }
  }
  const adapterDir = path.join(pluginData, 'runtime', 'node_modules', '@principles', 'codex-adapter');
  const entryPath = path.join(adapterDir, 'dist', 'pd-hook.js');
  const entryStat = safeStatFile(entryPath);
  const summary = { completedCount: 0, failedCount: 0, latestCompletedAt: null };
  if (entryStat && fs.existsSync(logsDb) && Database && stageWalSnapshot) {
    let staged = null;
    try {
      staged = stageWalSnapshot(logsDb, ['logs_2.sqlite']);
      if (staged.ok) {
        const db = new Database(staged.stagedDbPath, { readonly: true, fileMustExist: true });
        try {
          const rows = db.prepare(`SELECT ts, feedback_log_body FROM logs WHERE target = 'codex_hook_timing' AND feedback_log_body LIKE '%plugin="principles-disciple"%' ORDER BY id DESC LIMIT 600`).all();
          for (const r of rows) {
            const b = String(r.feedback_log_body ?? '');
            if (b.includes('status=Failed')) summary.failedCount++;
            else if (b.includes('status=Completed') && b.includes('exit_code=0')) {
              summary.completedCount++;
              const atIso = isoOf(Number(r.ts) * 1000);
              if (atIso && (!summary.latestCompletedAt || atIso > summary.latestCompletedAt)) summary.latestCompletedAt = atIso;
            }
          }
        } finally { db.close(); }
      }
    } catch { /* triage best-effort */ } finally { if (staged && staged.ok) staged.dispose(); }
  }
  return unproven('codex', 'host_instance_loaded_version_unverified', {
    inventoryOnly: {
      adapter: { version: readVersion(adapterDir), entryPath, entrySha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null, loadProven: false },
      core: resolveCoreInventory(entryPath),
    },
    observedHookExecutions: summary,
  });
}

function collectWorkBuddyTriage({ homeDir }) {
  const adapterDir = path.join(homeDir, '.pd', 'runtime', 'workbuddy-adapter');
  const entryPath = path.join(adapterDir, 'dist', 'pd-hook.js');
  const entryStat = safeStatFile(entryPath);
  return unproven('workbuddy', 'host_instance_loaded_version_unverified', {
    inventoryOnly: {
      adapter: { version: readVersion(adapterDir), entryPath, entrySha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null, loadProven: false },
      core: resolveCoreInventory(entryPath),
    },
  });
}

export function collectNativeLoadEvidence({ host, scopeRef, Database, stageWalSnapshot, homeDir }) {
  void scopeRef;
  try {
    const h = homeDir ?? os.homedir();
    if (host === 'openclaw') return collectOpenClawTriage({ homeDir: h });
    if (host === 'codex') return collectCodexTriage({ Database, stageWalSnapshot, homeDir: h });
    return collectWorkBuddyTriage({ homeDir: h });
  } catch {
    return unproven(host, 'load_evidence_reader_failed');
  }
}

// Window-bounded native hook timing statistics from Codex logs_2.sqlite (read-only
// staged snapshot copy; caller supplies Database + stageWalSnapshot).
export function collectCodexWindowHookStats({ Database, stageWalSnapshot, fromMs, toMs, homeDir }) {
  const logsDb = path.join(homeDir ?? os.homedir(), '.codex', 'logs_2.sqlite');
  if (!fs.existsSync(logsDb)) return null;
  let staged = null;
  try {
    staged = stageWalSnapshot(logsDb, ['logs_win.sqlite']);
    if (!staged.ok) return null;
    const db = new Database(staged.stagedDbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT ts, feedback_log_body FROM logs WHERE target = 'codex_hook_timing' AND ts >= ? AND ts < ? AND feedback_log_body LIKE '%plugin=\"principles-disciple\"%'").all(Math.floor(fromMs / 1000), Math.ceil(toMs / 1000));
      const byEvent = {};
      for (const r of rows) {
        if (Number(r.ts) * 1000 < fromMs || Number(r.ts) * 1000 >= toMs) continue;
        const b = String(r.feedback_log_body ?? '');
        const ev = /\bevent="([^"]+)"/.exec(b)?.[1] ?? 'unknown';
        const st = /\bstatus=(\w+)/.exec(b)?.[1] ?? 'unknown';
        byEvent[ev] ||= { completed: 0, failed: 0, other: 0, minMs: null, maxMs: null };
        if (st === 'Completed') byEvent[ev].completed++;
        else if (st === 'Failed') byEvent[ev].failed++;
        else byEvent[ev].other++;
        const ms = Number(/\bms=(\d+)/.exec(b)?.[1] ?? 0);
        if (Number.isFinite(ms)) {
          byEvent[ev].minMs = byEvent[ev].minMs === null ? ms : Math.min(byEvent[ev].minMs, ms);
          byEvent[ev].maxMs = byEvent[ev].maxMs === null ? ms : Math.max(byEvent[ev].maxMs, ms);
        }
      }
      return byEvent;
    } finally { db.close(); }
  } catch {
    return null;
  } finally {
    if (staged && staged.ok) { try { staged.dispose(); } catch {} }
  }
}
