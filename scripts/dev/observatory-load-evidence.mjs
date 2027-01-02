// PD Observatory — native loading evidence collector (M5 technical gap 2).
//
// Discipline (QC round 5 P1-04):
//   - A native loading receipt is emitted ONLY when the HOST'S OWN native log
//     proves which process loaded a concrete on-disk artifact, AND we verify
//     the artifact bytes on disk now are the bytes that were loaded then
//     (entry mtime <= loadedAt, bundle/entry SHA-256 recorded).
//   - OpenClaw qualifies: gateway log `Principles Disciple Plugin registered.`
//     for the canonical plugin path + `loadFailedCount=0 registerFailedCount=0`
//     startup trace + `native runtime: {"pid":...}` record from the SAME gateway
//     boot segment (process still alive). Instance binds the native PID and boot
//     start timestamp, so a gateway restart always yields a different instance.
//     OpenClaw's bundle.js embeds @principles/core, so the loaded bundle bytes
//     bind the embedded core component too.
//   - Codex/WorkBuddy DO NOT qualify for native artifact-load proof from hook
//     timing/exit logs alone: a completed hook + file mtime + current file hash
//     does NOT independently prove which artifact bytes the process actually
//     loaded into memory (nor what @principles/core version it resolved). They
//     return loadedByHost=[] and nativeReceipts=[] (downgraded — never inferred),
//     with inventory-only adapter/core resolution facts exposed separately in
//     `availability.inventoryOnly` for investigator triage.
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
  if (start > 0) lines.shift(); // drop partial leading line
  return lines;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Windows elevated / service processes fail OpenProcess(PROCESS_TERMINATE)
    // with EPERM even though the process is very much alive; only ESRCH means
    // the process does not exist.
    return Boolean(err && err.code === 'EPERM');
  }
}

// Inventory-only resolution of @principles/core from an adapter entry point.
// Never claimed as loaded: reports version + resolved entry sha256 + loadProven:false.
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

function buildNativePair({ host, scopeRef, loadedAtMs, instance, version, entryPath, originRef, producer }) {
  const loadedAt = isoOf(loadedAtMs);
  const entryStat = safeStatFile(entryPath);
  if (!loadedAt || !entryStat || !version || !ID_RE.test(version)) return null;
  const entrySha = sha256(fs.readFileSync(entryPath));
  const ref = `ld-${sha256(`${host}:${loadedAt}:${instance}:${entrySha}`).slice(0, 24)}`;
  const loadedEntry = {
    host,
    version,
    loadedAt,
    trust: 'native',
    scopeRef,
    instance,
    evidenceRef: ref,
  };
  const receipt = {
    ref,
    originRef,
    producer,
    derivedFrom: [],
    trust: 'native',
    scopeRef,
    observedAt: loadedAt,
    coverageRef: 'coverage',
    factCode: 'loaded_version_receipt',
    host,
    instance,
    version,
  };
  return {
    loadedEntry,
    receipt,
    provenance: { entrySha256: entrySha, entryBytes: entryStat.size, entryMtimeIso: isoOf(entryStat.mtimeMs) },
  };
}

// ── OpenClaw ─────────────────────────────────────────────────────────────────

function collectOpenClaw({ scopeRef, homeDir }) {
  const pluginDir = path.join(homeDir, '.openclaw', 'extensions', 'principles-disciple');
  const pluginReal = (() => { try { return fs.realpathSync.native(pluginDir); } catch { return null; } })();
  const version = readVersion(pluginDir);
  const entryPath = path.join(pluginDir, 'dist', 'bundle.js');
  const entryStat = safeStatFile(entryPath);
  const logDir = path.join(homeDir, '.openclaw', 'tmp', 'openclaw');
  let files = [];
  try {
    files = fs.readdirSync(logDir).filter((n) => /^openclaw-\d{4}-\d{2}-\d{2}\.log$/.test(n)).sort().slice(-3).map((n) => path.join(logDir, n));
  } catch {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'openclaw', native: false, reason: 'gateway_log_dir_unreadable' } };
  }

  // Parse structured gateway events in chronological order: boot boundaries
  // ('starting...'), native process identity ('native runtime: {"pid":...}'),
  // plugin load trace and plugin registration lines.
  const events = [];
  for (const f of files) {
    for (const ln of readTailLines(f, 8 * 1024 * 1024)) {
      if (!ln.includes('principles-disciple') && !ln.includes('native runtime:') && !ln.includes('"starting..."')) continue;
      let row;
      try { row = JSON.parse(ln); } catch { continue; }
      const atMs = Date.parse(row._meta?.date ?? row.time ?? '');
      if (!Number.isFinite(atMs)) continue;
      const msg = typeof row['1'] === 'string' ? row['1'] : '';
      const subsystem = String(row['0'] ?? '');
      if (msg === 'starting...' && subsystem.includes('gateway')) {
        events.push({ kind: 'boot_start', atMs });
      } else if (msg.startsWith('native runtime: ')) {
        let pid = null;
        try { pid = JSON.parse(msg.slice('native runtime: '.length))?.pid; } catch { pid = null; }
        if (Number.isInteger(pid) && pid > 0) events.push({ kind: 'native_pid', atMs, pid });
      } else if (msg.includes('plugins.gateway-load.plugin.principles-disciple') && msg.includes('loadFailedCount=0.0') && msg.includes('registerFailedCount=0.0')) {
        events.push({ kind: 'load_trace_ok', atMs });
      } else if (msg.includes('Principles Disciple Plugin registered.')) {
        const m = /\(Path:\s*([^)]+)\)/.exec(msg);
        const claimedPath = m ? m[1].trim() : null;
        let claimedReal = null;
        try { claimedReal = claimedPath ? fs.realpathSync.native(claimedPath) : null; } catch { claimedReal = null; }
        events.push({ kind: 'registered', atMs, canonical: Boolean(pluginReal && claimedReal && claimedReal.toLowerCase() === pluginReal.toLowerCase()) });
      }
    }
  }
  events.sort((a, b) => a.atMs - b.atMs);

  const boots = events.filter((e) => e.kind === 'boot_start').map((e) => e.atMs).sort((a, b) => a - b);
  // Build segments [bootStart, nextBootStart). If no boot_start line precedes a
  // registration, treat it as unsegmented and require a native_pid in-window.
  const segments = [];
  for (let i = 0; i < boots.length; i++) {
    const startMs = boots[i];
    const endMs = i + 1 < boots.length ? boots[i + 1] : Number.POSITIVE_INFINITY;
    const segEvents = events.filter((e) => e.atMs >= startMs && e.atMs < endMs);
    const regs = segEvents.filter((e) => e.kind === 'registered' && e.canonical);
    const pids = segEvents.filter((e) => e.kind === 'native_pid');
    segments.push({ startMs, endMs, regs, pids, segEvents });
  }

  // Pick the most recent canonical registration whose segment has a matching
  // native PID (nearest native_pid record within a bounded +/-180s window of
  // registration inside the same boot segment), startup trace ok and a live PID.
  for (let s = segments.length - 1; s >= 0; s--) {
    const seg = segments[s];
    for (let r = seg.regs.length - 1; r >= 0; r--) {
      const reg = seg.regs[r];
      const candidates = seg.pids
        .filter((p) => Math.abs(p.atMs - reg.atMs) <= 180_000)
        .sort((a, b) => Math.abs(a.atMs - reg.atMs) - Math.abs(b.atMs - reg.atMs));
      if (!candidates.length) continue;
      const chosenPid = candidates[0].pid;
      if (!isPidAlive(chosenPid)) continue;
      const traceOk = seg.segEvents.some((e) => e.kind === 'load_trace_ok' && Math.abs(e.atMs - reg.atMs) <= 60_000);
      if (!traceOk) continue;
      if (!entryStat || entryStat.mtimeMs > reg.atMs + 2000) continue;

      const bootEpochSec = Math.floor(seg.startMs / 1000);
      const instance = `oc-pid-${chosenPid}-${bootEpochSec}`;
      const pair = buildNativePair({
        host: 'openclaw', scopeRef, loadedAtMs: reg.atMs, instance, version, entryPath,
        originRef: `oc_reg_${sha256(`${chosenPid}:${seg.startMs}:${reg.atMs}`).slice(0, 12)}`,
        producer: 'openclaw_gateway_native_log',
      });
      if (!pair) continue;
      return {
        loadedByHost: [pair.loadedEntry],
        nativeReceipts: [pair.receipt],
        availability: {
          host: 'openclaw',
          native: true,
          instance,
          hostPid: chosenPid,
          bootStartIso: isoOf(seg.startMs),
          version,
          loadedAt: pair.loadedEntry.loadedAt,
          entrySha256: pair.provenance.entrySha256,
          evidenceSource: 'openclaw_gateway_registered_with_native_runtime_pid',
          components: {
            plugin: { version, artifactPath: entryPath, sha256: pair.provenance.entrySha256, loadProven: true },
            core: {
              delivery: 'bundled_in_plugin_bundle',
              artifactPath: entryPath,
              sha256: pair.provenance.entrySha256,
              // Core is embedded in bundle.js: binding version is the bundle version
              // and exact bytes are bound by bundle sha256, not adapter-only version.
              version,
              loadProven: true,
            },
          },
        },
      };
    }
  }

  return {
    loadedByHost: [],
    nativeReceipts: [],
    availability: {
      host: 'openclaw',
      native: false,
      reason: 'no_live_gateway_boot_segment_with_pid_and_clean_registration',
      installedPluginVersion: version,
      segmentCount: segments.length,
      entryMtimeIso: isoOf(entryStat?.mtimeMs),
    },
  };
}

// ── Codex (hook execution != artifact load proof -> downgraded inventory) ─────

function collectCodex({ scopeRef, Database, stageWalSnapshot, homeDir }) {
  void scopeRef;
  const codexHome = path.join(homeDir, '.codex');
  const logsDb = path.join(codexHome, 'logs_2.sqlite');
  const cacheRoot = path.join(codexHome, 'plugins', 'cache', 'principles', 'principles-disciple');
  let pluginRoot = null;
  try {
    const dirs = fs.readdirSync(cacheRoot).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    pluginRoot = dirs.length ? path.join(cacheRoot, dirs.at(-1)) : null;
  } catch { /* fall through */ }
  let pluginData = path.join(codexHome, 'plugins', 'data', 'principles-disciple-principles');
  if (pluginRoot) {
    try {
      const req = createRequire(path.join(pluginRoot, 'package.json'));
      const locate = req(path.join(pluginRoot, 'scripts', 'pd-locate.cjs'));
      const res = locate.locatePluginData();
      if (res && res.ok && typeof res.pluginData === 'string') pluginData = res.pluginData;
    } catch { /* default canonical path already set */ }
  }
  const adapterDir = path.join(pluginData, 'runtime', 'node_modules', '@principles', 'codex-adapter');
  const entryPath = path.join(adapterDir, 'dist', 'pd-hook.js');
  const adapterVersion = readVersion(adapterDir);
  const entryStat = safeStatFile(entryPath);
  const inventoryOnly = {
    adapter: {
      version: adapterVersion,
      entryPath,
      entrySha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null,
      entryMtimeIso: isoOf(entryStat?.mtimeMs),
      loadProven: false,
    },
    core: resolveCoreInventory(entryPath),
  };
  const baseUnproven = {
    host: 'codex',
    native: false,
    loadedByHost: [],
    nativeReceipts: [],
    inventoryOnly,
    note: 'Hook completion + file mtime + current sha256 are NOT sufficient to prove which adapter/core artifact bytes were loaded into the process; adapter/core versions are inventory-only.',
  };
  if (!entryStat || !fs.existsSync(logsDb)) {
    return {
      loadedByHost: [],
      nativeReceipts: [],
      availability: { ...baseUnproven, reason: !entryStat ? 'adapter_entry_missing' : 'host_logs_db_absent' },
    };
  }
  let staged = null;
  const summary = { completedCount: 0, failedCount: 0, latestCompletedAt: null, latestCompletedPid: null, latestCompletedPidAlive: false };
  try {
    staged = stageWalSnapshot(logsDb, ['logs_2.sqlite']);
    if (staged.ok) {
      const db = new Database(staged.stagedDbPath, { readonly: true, fileMustExist: true });
      try {
        const rows = db.prepare(
          "SELECT id, ts, process_uuid, feedback_log_body FROM logs WHERE target = 'codex_hook_timing' AND feedback_log_body LIKE '%plugin=\"principles-disciple\"%' ORDER BY id DESC LIMIT 600",
        ).all();
        for (const r of rows) {
          const b = String(r.feedback_log_body ?? '');
          const atMs = Number(r.ts) * 1000;
          if (b.includes('status=Failed')) summary.failedCount++;
          else if (b.includes('status=Completed') && b.includes('exit_code=0')) {
            summary.completedCount++;
            if (summary.latestCompletedAt === null || atMs > Date.parse(summary.latestCompletedAt)) {
              const proc = String(r.process_uuid ?? '');
              const pid = Number(/^pid:(\d+):/.exec(proc)?.[1] ?? 0);
              summary.latestCompletedAt = isoOf(atMs);
              summary.latestCompletedPid = pid || null;
              summary.latestCompletedPidAlive = isPidAlive(pid);
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } catch { /* summary is best-effort triage context only */ } finally {
    if (staged && staged.ok) staged.dispose();
  }
  return {
    loadedByHost: [],
    nativeReceipts: [],
    availability: {
      ...baseUnproven,
      reason: 'hook_timing_and_mtime_do_not_prove_artifact_identity',
      observedHookExecutions: summary,
    },
  };
}

// ── WorkBuddy (hook exit != artifact load proof -> downgraded inventory) ──────

function collectWorkBuddy({ scopeRef, homeDir }) {
  void scopeRef;
  const adapterDir = path.join(homeDir, '.pd', 'runtime', 'workbuddy-adapter');
  const entryPath = path.join(adapterDir, 'dist', 'pd-hook.js');
  const adapterVersion = readVersion(adapterDir);
  const entryStat = safeStatFile(entryPath);
  const inventoryOnly = {
    adapter: {
      version: adapterVersion,
      entryPath,
      entrySha256: entryStat ? sha256(fs.readFileSync(entryPath)) : null,
      entryMtimeIso: isoOf(entryStat?.mtimeMs),
      loadProven: false,
    },
    core: resolveCoreInventory(entryPath),
  };
  const baseUnproven = {
    host: 'workbuddy',
    native: false,
    loadedByHost: [],
    nativeReceipts: [],
    inventoryOnly,
    note: 'Hook exit 0 + file mtime + current sha256 are NOT sufficient to prove which adapter/core artifact bytes were loaded into the process (wrapper env overrides and module caching are not ruled out); adapter/core versions are inventory-only.',
  };
  if (!entryStat) {
    return { loadedByHost: [], nativeReceipts: [], availability: { ...baseUnproven, reason: 'canonical_adapter_entry_missing' } };
  }
  const logRoot = path.join(homeDir, '.workbuddy', 'logs');
  let summary = { observedWrapperSpawns: 0, observedCleanExits: 0 };
  try {
    const days = fs.readdirSync(logRoot).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-2);
    let spawns = 0;
    let exits = 0;
    for (const d of days) {
      for (const f of fs.readdirSync(path.join(logRoot, d)).filter((n) => n.endsWith('.log') && !n.endsWith('.old.log')).slice(0, 6)) {
        for (const ln of readTailLines(path.join(logRoot, d, f), 4 * 1024 * 1024)) {
          if (!ln.includes('HookExecutor')) continue;
          if (ln.includes('cmd=node "') && ln.includes('wrapper.cjs"')) spawns++;
          else if (/exit pid=\d+\s+code=0\s/.test(ln)) exits++;
        }
      }
    }
    summary = { observedWrapperSpawns: spawns, observedCleanExits: exits };
  } catch { /* keep default summary */ }
  return {
    loadedByHost: [],
    nativeReceipts: [],
    availability: { ...baseUnproven, reason: 'hook_exit_and_mtime_do_not_prove_artifact_identity', observedHookExecutions: summary },
  };
}

export function collectNativeLoadEvidence({ host, scopeRef, Database, stageWalSnapshot, homeDir }) {
  try {
    const h = homeDir ?? os.homedir();
    if (host === 'openclaw') return collectOpenClaw({ scopeRef, homeDir: h });
    if (host === 'codex') return collectCodex({ scopeRef, Database, stageWalSnapshot, homeDir: h });
    return collectWorkBuddy({ scopeRef, homeDir: h });
  } catch {
    return { loadedByHost: [], nativeReceipts: [], availability: { host, native: false, reason: 'load_evidence_reader_failed' } };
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
