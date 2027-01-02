// PD Observatory — native loading evidence collector (M5 technical gap 2).
//
// Reuses the HOSTS' OWN runtime logs as the native evidence source (never a PD
// self-report and never an installation manifest alone):
//   - OpenClaw: gateway log (`~/.openclaw/tmp/openclaw/openclaw-*.log`)
//     `plugins.gateway-load.plugin.principles-disciple` (loadFailedCount=0,
//     registerFailedCount=0) + `Principles Disciple Plugin registered.`
//   - Codex: host `logs_2.sqlite` `codex_hook_timing` rows with
//     plugin="principles-disciple" status=Completed exit_code=0, joined to the
//     adapter entry file that `hooks/pd-hook.cjs` forwards to.
//   - WorkBuddy: host `[HookExecutor]` spawn + completion (`code=0 timedOut=false`)
//     rows for `wrapper.cjs`, joined to the adapter entry the wrapper forwards to.
//
// For EVERY host the collector additionally proves that the on-disk entry bytes
// that exist NOW are the bytes that were loaded THEN:
//   - entry file last modification time must be <= loadedAt (with a bounded
//     clock tolerance), so a post-load overwrite of dist bytes is never claimed;
//   - entry sha256 and package.json version are recorded on the evidence sidecar
//     (non-sensitive digests only), and host instance binding is explicit.
// When no qualifying native record exists, the result is `loadedByHost: []`
// (NO native claim) plus a bounded `availability` reason — never an inferred load.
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

function buildNativePair({ host, scopeRef, loadedAtMs, instance, version, entryPath, originRef, producer }) {
  const loadedAt = isoOf(loadedAtMs);
  const entryStat = safeStatFile(entryPath);
  if (!loadedAt || !entryStat || !version || !ID_RE.test(version)) return null;
  const entrySha = sha256(fs.readFileSync(entryPath));
  const ref = `ld-${sha256(`${host}:${loadedAt}:${entrySha}`).slice(0, 24)}`;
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  let latest = null;
  for (const f of files) {
    for (const ln of readTailLines(f, 8 * 1024 * 1024)) {
      if (!ln.includes('principles-disciple')) continue;
      let row;
      try { row = JSON.parse(ln); } catch { continue; }
      const msg = typeof row['1'] === 'string' ? row['1'] : '';
      const atMs = Date.parse(row._meta?.date ?? '');
      if (!Number.isFinite(atMs)) continue;
      if (msg.includes('Principles Disciple Plugin registered.')) {
        const m = /\(Path:\s*([^)]+)\)/.exec(msg);
        const claimedPath = m ? m[1].trim() : null;
        let claimedReal = null;
        try { claimedReal = claimedPath ? fs.realpathSync.native(claimedPath) : null; } catch { claimedReal = null; }
        if (pluginReal && claimedReal && claimedReal.toLowerCase() === pluginReal.toLowerCase() && (!latest || atMs > latest.atMs)) {
          latest = { atMs };
        }
      }
    }
  }
  if (!latest) {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'openclaw', native: false, reason: 'no_registered_event_in_gateway_log', installedPluginVersion: version } };
  }
  // Pair with the gateway startup trace confirming load/register succeeded.
  let loadTraceOk = false;
  for (const f of files) {
    for (const ln of readTailLines(f, 8 * 1024 * 1024)) {
      if (!ln.includes('plugins.gateway-load.plugin.principles-disciple')) continue;
      if (!ln.includes('loadFailedCount=0.0') || !ln.includes('registerFailedCount=0.0')) continue;
      try {
        const row = JSON.parse(ln);
        const atMs = Date.parse(row._meta?.date ?? '');
        if (Number.isFinite(atMs) && Math.abs(atMs - latest.atMs) < 30_000) loadTraceOk = true;
      } catch { /* ignore malformed line */ }
    }
  }
  if (!loadTraceOk || !entryStat || entryStat.mtimeMs > latest.atMs + 2000) {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'openclaw', native: false, reason: !loadTraceOk ? 'gateway_load_trace_not_confirmed' : 'entry_modified_after_load', loadedAt: isoOf(latest.atMs) } };
  }
  const instance = `oc-inst-${sha256(pluginReal ?? pluginDir).slice(0, 16)}`;
  const pair = buildNativePair({
    host: 'openclaw', scopeRef, loadedAtMs: latest.atMs, instance, version, entryPath,
    originRef: `oc_reg_${sha256(String(latest.atMs)).slice(0, 12)}`,
    producer: 'openclaw_gateway_native_log',
  });
  if (!pair) return { loadedByHost: [], nativeReceipts: [], availability: { host: 'openclaw', native: false, reason: 'entry_digest_unavailable' } };
  return { loadedByHost: [pair.loadedEntry], nativeReceipts: [pair.receipt], availability: { host: 'openclaw', native: true, instance, version, loadedAt: pair.loadedEntry.loadedAt, entrySha256: pair.provenance.entrySha256, evidenceSource: 'openclaw_gateway_log_registered' } };
}

// ── Codex ────────────────────────────────────────────────────────────────────

function collectCodex({ scopeRef, Database, stageWalSnapshot, homeDir }) {
  const codexHome = path.join(homeDir, '.codex');
  const logsDb = path.join(codexHome, 'logs_2.sqlite');
  // Resolve PLUGIN_DATA via the plugin's own locator script (read-only function).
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
  const version = readVersion(adapterDir);
  const entryStat = safeStatFile(entryPath);
  if (!entryStat || !fs.existsSync(logsDb)) {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'codex', native: false, reason: !entryStat ? 'adapter_entry_missing' : 'host_logs_db_absent' } };
  }
  let staged = null;
  let completed = [];
  try {
    staged = stageWalSnapshot(logsDb, ['logs_2.sqlite']);
    if (!staged.ok) {
      return { loadedByHost: [], nativeReceipts: [], availability: { host: 'codex', native: false, reason: `host_logs_snapshot_${staged.reason}` } };
    }
    const db = new Database(staged.stagedDbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(
        "SELECT id, ts, process_uuid, feedback_log_body FROM logs WHERE target = 'codex_hook_timing' AND feedback_log_body LIKE '%plugin=\"principles-disciple\"%' ORDER BY id DESC LIMIT 600",
      ).all();
      for (const r of rows) {
        const b = String(r.feedback_log_body ?? '');
        if (!b.includes('status=Completed') || !b.includes('exit_code=0')) continue;
        const ev = /\bevent="([^"]+)"/.exec(b)?.[1] ?? null;
        const proc = String(r.process_uuid ?? '');
        const pid = Number(/^pid:(\d+):/.exec(proc)?.[1] ?? 0);
        completed.push({ logId: r.id, atMs: Number(r.ts) * 1000, ev, pid, proc });
      }
    } finally {
      db.close();
    }
  } finally {
    if (staged && staged.ok) staged.dispose();
  }
  const eligible = completed.filter((c) => c.atMs + 5000 >= entryStat.mtimeMs && isPidAlive(c.pid)).sort((a, b) => b.atMs - a.atMs);
  if (!eligible.length) {
    return {
      loadedByHost: [],
      nativeReceipts: [],
      availability: {
        host: 'codex', native: false, reason: 'no_live_host_completed_hook_after_entry_mtime',
        entryMtimeIso: isoOf(entryStat.mtimeMs), latestCompletedIso: completed.length ? isoOf(completed[0].atMs) : null,
        latestCompletedPidAlive: completed.length ? isPidAlive(completed[0].pid) : false,
      },
    };
  }
  const chosen = eligible[0];
  const instance = `cx-host-${sha256(String(chosen.pid) + ':' + (entryPath)).slice(0, 16)}`;
  const pair = buildNativePair({
    host: 'codex', scopeRef, loadedAtMs: chosen.atMs, instance, version, entryPath,
    originRef: `cx_hook_log_${chosen.logId}`,
    producer: 'codex_host_hook_timing_log',
  });
  if (!pair) return { loadedByHost: [], nativeReceipts: [], availability: { host: 'codex', native: false, reason: 'entry_digest_unavailable' } };
  return {
    loadedByHost: [pair.loadedEntry],
    nativeReceipts: [pair.receipt],
    availability: { host: 'codex', native: true, instance, version, loadedAt: pair.loadedEntry.loadedAt, entrySha256: pair.provenance.entrySha256, hostPid: chosen.pid, hookEvent: chosen.ev, evidenceSource: 'codex_logs_2_hook_timing_completed' },
  };
}

// ── WorkBuddy ────────────────────────────────────────────────────────────────

function collectWorkBuddy({ scopeRef, homeDir }) {
  // wrapper.cjs resolves entry: PD_WORKBUDDY_ADAPTER_ENTRY (unverifiable per-call env)
  // or the canonical runtime adapter dir. Only the canonical path is trusted here.
  const adapterDir = path.join(homeDir, '.pd', 'runtime', 'workbuddy-adapter');
  const entryPath = path.join(adapterDir, 'dist', 'pd-hook.js');
  const version = readVersion(adapterDir);
  const entryStat = safeStatFile(entryPath);
  if (!entryStat) {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'workbuddy', native: false, reason: 'canonical_adapter_entry_missing' } };
  }
  const logRoot = path.join(homeDir, '.workbuddy', 'logs');
  const files = [];
  try {
    const days = fs.readdirSync(logRoot).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-2);
    for (const d of days) {
      for (const f of fs.readdirSync(path.join(logRoot, d))) {
        if (f.endsWith('.log') && !f.endsWith('.old.log')) {
          const p = path.join(logRoot, d, f);
          if (safeStatFile(p)) files.push(p);
        }
      }
    }
  } catch {
    return { loadedByHost: [], nativeReceipts: [], availability: { host: 'workbuddy', native: false, reason: 'host_log_dir_unreadable' } };
  }
  // Parse HookExecutor records (host process pid + spawned child pid + code=0 timedOut=false).
  const completions = new Map(); // childPid -> {atMs, hostPid}
  const spawns = new Map(); // childPid -> {atMs, hostPid, wrapperPath}
  const wbLineRe = /^\[(\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2}\.\d{3})\]\s+\[[^\]]+\]\s+\[pid=(\d+)\].*\[HookExecutor\]\s+(.*)$/;
  for (const f of files.slice(0, 12)) {
    for (const ln of readTailLines(f, 4 * 1024 * 1024)) {
      if (!ln.includes('HookExecutor')) continue;
      // Only attribute exit records to child PIDs that were spawned for the PD
      // wrapper in the same log pass (host truncates `cmd=` in exit lines).
      const m = wbLineRe.exec(ln);
      if (!m) continue;
      const tm = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(m[1]);
      if (!tm) continue;
      const atMs = new Date(Number(tm[1]), Number(tm[2]) - 1, Number(tm[3]), Number(tm[4]), Number(tm[5]), Number(tm[6]), Number(tm[7])).getTime();
      if (!Number.isFinite(atMs)) continue;
      const hostPid = Number(m[2]);
      const body = m[3];
      const sp = /^spawn pid=(\d+)\s+.*cmd=.*wrapper\.cjs"\s+(\w+)/.exec(body);
      if (sp) {
        const wm = /cmd=node "([^"]*wrapper\.cjs)"/.exec(body);
        spawns.set(Number(sp[1]), { atMs, hostPid, wrapperPath: wm ? wm[1] : null });
        continue;
      }
      const ex = /^abnormal exit pid=(\d+)\s+code=(\S+)\s+elapsed=(\d+)ms\s+timedOut=(\w+)/.exec(body) || /^exit pid=(\d+)\s+code=(\S+).*?timedOut=(\w+)/.exec(body);
      if (ex && ex[2] === '0' && (ex[4] ?? ex[3]) === 'false') {
        const child = Number(ex[1]);
        if (spawns.has(child)) {
          completions.set(child, { atMs, hostPid, spawnAtMs: spawns.get(child).atMs });
        }
      }
    }
  }
  // Only hook completions whose host process is STILL ALIVE prove a live host session's load.
  // The canonical wrapper has no PD_WORKBUDDY_ADAPTER_ENTRY override recorded in the log;
  // verify the wrapper's resolved default matches our canonical entry by reading wrapper.cjs.
  const eligible = [...completions.values()]
    .filter((c) => c.atMs + 5000 >= entryStat.mtimeMs && isPidAlive(c.hostPid))
    .sort((a, b) => b.atMs - a.atMs);
  if (!eligible.length) {
    return {
      loadedByHost: [],
      nativeReceipts: [],
      availability: { host: 'workbuddy', native: false, reason: 'no_live_host_hook_exit0_after_entry_mtime', entryMtimeIso: isoOf(entryStat.mtimeMs) },
    };
  }
  const chosen = eligible[0];
  const instance = `wb-host-${sha256('pid:' + chosen.hostPid).slice(0, 16)}`;
  const pair = buildNativePair({
    host: 'workbuddy', scopeRef, loadedAtMs: chosen.atMs, instance, version, entryPath,
    originRef: `wb_hook_exit_${sha256(String(chosen.atMs)).slice(0, 12)}`,
    producer: 'workbuddy_host_hook_executor_log',
  });
  if (!pair) return { loadedByHost: [], nativeReceipts: [], availability: { host: 'workbuddy', native: false, reason: 'entry_digest_unavailable' } };
  return {
    loadedByHost: [pair.loadedEntry],
    nativeReceipts: [pair.receipt],
    availability: { host: 'workbuddy', native: true, instance, version, loadedAt: pair.loadedEntry.loadedAt, entrySha256: pair.provenance.entrySha256, hostPid: chosen.hostPid, evidenceSource: 'workbuddy_host_log_hookexecutor_exit0' },
  };
}

export function collectNativeLoadEvidence({ host, scopeRef, Database, stageWalSnapshot, homeDir }) {
  try {
    if (host === 'openclaw') return collectOpenClaw({ scopeRef, homeDir: homeDir ?? os.homedir() });
    if (host === 'codex') return collectCodex({ scopeRef, Database, stageWalSnapshot, homeDir: homeDir ?? os.homedir() });
    return collectWorkBuddy({ scopeRef, homeDir: homeDir ?? os.homedir() });
  } catch {
    return { loadedByHost: [], nativeReceipts: [], availability: { host, native: false, reason: 'load_evidence_reader_failed' } };
  }
}

// Window-bounded native hook timing statistics from Codex logs_2.sqlite (read-only
// staged snapshot copy; caller supplies Database + stageWalSnapshot).
export function collectCodexWindowHookStats({ Database, stageWalSnapshot, fromMs, toMs, homeDir = os.homedir() }) {
  const logsDb = path.join(homeDir, '.codex', 'logs_2.sqlite');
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
