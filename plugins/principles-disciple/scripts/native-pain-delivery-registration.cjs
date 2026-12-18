'use strict';

// This is an installed PD producer/receiver ABI, not a tool argument, raw
// model metadata, preference or host identity guess. The ordinary binding
// schema remains readable by the other hosts' workspace-ownership guards.
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ABI = 'pd.codex-native-pain-delivery.v1';
const ABI_ENV = 'PD_CODEX_NATIVE_PAIN_DELIVERY_ABI';
const WORKSPACE_ENV = 'PD_CODEX_NATIVE_PAIN_DELIVERY_WORKSPACE';
const HISTORY_DIR = 'codex-native-pain-enrollment';
const HISTORY_SCHEMA = 'pd.codex-native-pain-enrollment.v1';
const COMPONENTS = {
  codexAdapter: 'codex-adapter',
  hostRuntime: 'host-runtime',
  core: 'core',
  mcpServer: 'pd-mcp-server',
};

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Only a true absence before observing an entry can mean never registered.
function readJsonState(file) {
  let original;
  try { original = fs.lstatSync(file); }
  catch (error) { return { status: error?.code === 'ENOENT' ? 'absent' : 'unreadable' }; }
  if (!original.isFile() || original.size > 64 * 1024) return { status: 'unreadable' };
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > 64 * 1024 || original.dev !== opened.dev || original.ino !== opened.ino) {
      return { status: 'unreadable' };
    }
    const raw = Buffer.alloc(opened.size);
    if (fs.readSync(fd, raw, 0, raw.length, 0) !== raw.length || fs.fstatSync(fd).size !== opened.size) {
      return { status: 'unreadable' };
    }
    const data = JSON.parse(raw.toString('utf8'));
    return object(data) ? { status: 'present', data } : { status: 'unreadable' };
  } catch {
    return { status: 'unreadable' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readJson(file) {
  return readJsonState(file).data ?? null;
}

function readExistingNativePainBinding(file) {
  const state = readJsonState(file);
  if (state.status !== 'present') return state;
  const binding = state.data;
  return binding.schemaVersion === 'pd.mcp-binding.v1' && binding.host === 'codex'
    && typeof binding.workspaceDir === 'string' && path.isAbsolute(binding.workspaceDir)
    && typeof binding.runtimeDir === 'string' && path.isAbsolute(binding.runtimeDir)
    && typeof binding.serverEntry === 'string' && path.isAbsolute(binding.serverEntry)
    && object(binding.versions) && typeof binding.versions.mcpServer === 'string'
    && (!Object.hasOwn(binding, 'nativePainDelivery') || isDeclaration(binding.nativePainDelivery))
    ? state : { status: 'unreadable' };
}

function historyRootState(pluginData) {
  const dir = path.join(pluginData, HISTORY_DIR);
  try { return fs.lstatSync(dir).isDirectory() ? 'present' : 'unreadable'; }
  catch (error) { return error?.code === 'ENOENT' ? 'absent' : 'unreadable'; }
}

function historyLocation(pluginData, workspaceDir) {
  const canonical = canonicalWorkspace(workspaceDir);
  const identity = createHash('sha256').update(JSON.stringify([HISTORY_SCHEMA, canonical])).digest('hex');
  const dir = path.join(pluginData, HISTORY_DIR);
  return { dir, identity, file: path.join(dir, identity + '.json') };
}

function readNativePainEnrollment(pluginData, workspaceDir) {
  try {
    const state = historyRootState(pluginData);
    if (state !== 'present') return state;
    const loc = historyLocation(pluginData, workspaceDir);
    const entry = readJsonState(loc.file);
    if (entry.status !== 'present') return entry.status;
    return Object.keys(entry.data).length === 2 && entry.data.version === HISTORY_SCHEMA
      && entry.data.workspaceDigest === loc.identity ? 'present' : 'unreadable';
  } catch { return 'unreadable'; }
}

function syncDirectory(dir) {
  // Windows does not expose an fsyncable directory handle to Node.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Installer-only and monotonic, never an authorization. Publish before a
// binding switch so losing a replaceable primary cannot forget enrollment.
function rememberNativePainEnrollment(pluginData, workspaceDir) {
  const existing = readNativePainEnrollment(pluginData, workspaceDir);
  if (existing === 'present') return;
  if (existing !== 'absent') throw new Error('native_pain_delivery_history_unreadable');
  const loc = historyLocation(pluginData, workspaceDir);
  try { fs.mkdirSync(loc.dir, { mode: 0o700 }); syncDirectory(pluginData); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; }
  if (historyRootState(pluginData) !== 'present') throw new Error('native_pain_delivery_history_unreadable');
  const pending = path.join(loc.dir, '.' + loc.identity + '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(pending, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: HISTORY_SCHEMA, workspaceDigest: loc.identity }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.linkSync(pending, loc.file); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
    if (readNativePainEnrollment(pluginData, workspaceDir) !== 'present') {
      throw new Error('native_pain_delivery_history_unreadable');
    }
    syncDirectory(loc.dir);
  } finally {
    fs.unlinkSync(pending);
  }
}

function availableNativePainDelivery(runtimeDir, pins) {
  if (!object(pins)) return null;
  const versions = {};
  for (const [slot, component] of Object.entries(COMPONENTS)) {
    const name = '@principles/' + component;
    const manifest = readJson(path.join(runtimeDir, 'node_modules', name, 'package.json'));
    if (!manifest || manifest.name !== name || typeof pins[slot] !== 'string' || manifest.version !== pins[slot]
      || manifest.pdCodexNativePainDeliveryAbi !== ABI) return null;
    versions[slot] = manifest.version;
  }
  return { abi: ABI, versions };
}

function isDeclaration(registered) {
  return object(registered) && Object.keys(registered).length === 2 && registered.abi === ABI
    && object(registered.versions) && Object.keys(registered.versions).length === Object.keys(COMPONENTS).length
    && Object.keys(COMPONENTS).every(slot => typeof registered.versions[slot] === 'string'
      && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(registered.versions[slot]));
}

function registrationStatus(registered, available) {
  if (registered === undefined) return 'legacy';
  return isDeclaration(registered) && available !== null
    && Object.keys(COMPONENTS).every(slot => registered.versions[slot] === available.versions[slot])
    ? 'managed' : 'mismatch';
}

/** Preserve an already managed scope on upgrade, including a revoked grant. */
function chooseNativePainDeliveryEnrollment({ priorBinding, workspaceDir, available, grantRecorded, history = 'absent' }) {
  const prior = object(priorBinding) && priorBinding.schemaVersion === 'pd.mcp-binding.v1' && priorBinding.host === 'codex'
    && matchesWorkspace(priorBinding.workspaceDir, workspaceDir) ? priorBinding.nativePainDelivery : undefined;
  if (history === 'unreadable') return { status: 'history_unreadable' };
  const previouslyManaged = prior !== undefined || history === 'present';
  if ((previouslyManaged && available === null) || (prior !== undefined && !isDeclaration(prior))) return { status: 'mismatch' };
  return available !== null && (previouslyManaged || grantRecorded === true)
    ? { status: 'managed', registration: available } : { status: 'legacy' };
}

function applyNativePainHandoff(env, workspaceDir, status) {
  delete env[ABI_ENV];
  delete env[WORKSPACE_ENV];
  if (status === 'managed') {
    env[ABI_ENV] = ABI;
    env[WORKSPACE_ENV] = workspaceDir;
  }
}

function canonicalWorkspace(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('native_pain_delivery_workspace_invalid');
  const real = fs.realpathSync.native(input);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function matchesWorkspace(left, right) {
  try { return canonicalWorkspace(left) === canonicalWorkspace(right); }
  catch { return false; }
}

module.exports = {
  ABI, ABI_ENV, WORKSPACE_ENV, readJson, availableNativePainDelivery,
  registrationStatus, chooseNativePainDeliveryEnrollment, applyNativePainHandoff, matchesWorkspace,
  readExistingNativePainBinding, readNativePainEnrollment, rememberNativePainEnrollment,
};
