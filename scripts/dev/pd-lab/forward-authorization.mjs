#!/usr/bin/env node
// Operator helper for PRI-1343 real forward-observation authorization.
// It records an already-made Owner decision; it does not decide or widen scope.
// Output is one parseable JSON object. Exit 0 success, 1 refusal/failure, 2 usage.

import fs from 'node:fs';
import path from 'node:path';
import {
  FORWARD_AUTHORIZATION_SCHEMA,
  FORWARD_HOST_KINDS,
  FORWARD_REAL_SCOPE,
  forwardObservationWorkspaceDigest,
  inspectForwardObservationAuthorization,
} from '@principles/core/runtime/forward-observation-scope';

const FILE_NAME = 'forward-observation-authorization.json';

function usage() {
  return [
    'Usage:',
    '  node scripts/dev/pd-lab/forward-authorization.mjs validate --workspace <dir> [--host codex|openclaw|workbuddy]',
    '  node scripts/dev/pd-lab/forward-authorization.mjs create --workspace <dir> --decision-id <id> --purpose <text> --hosts codex[,openclaw] --effective-at <iso> --expires-at <iso> [--close-rule <ruleId=kind[,kind]>] [--confirm] [--replace]',
    '  node scripts/dev/pd-lab/forward-authorization.mjs withdraw --workspace <dir> [--confirm]',
  ].join('\n');
}

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { confirm: false, replace: false, closeRules: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--confirm') { options.confirm = true; continue; }
    if (arg === '--replace') { options.replace = true; continue; }
    if (!arg.startsWith('--')) return { error: `unexpected_argument:${arg}` };
    const key = arg.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) return { error: `missing_value:${arg}` };
    index += 1;
    if (key === 'closeRule') options.closeRules.push(value);
    else options[key] = value;
  }
  return { command, options };
}

function emit(value, code = 0) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  process.exitCode = code;
}

function fail(reason, nextAction, code = 1, extra = {}) {
  emit({ ok: false, reason, nextAction, ...extra }, code);
}

function validIso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function workspacePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const resolved = path.resolve(value);
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
    return fs.realpathSync.native(resolved);
  } catch {
    return null;
  }
}

function parseHosts(value) {
  if (typeof value !== 'string') return null;
  const hosts = value.split(',').map((item) => item.trim()).filter(Boolean);
  if (hosts.length === 0 || new Set(hosts).size !== hosts.length) return null;
  if (!hosts.every((host) => FORWARD_HOST_KINDS.includes(host))) return null;
  return hosts;
}

function parseCloseRules(values) {
  const rules = [];
  for (const value of values) {
    const match = /^([^=,\s]+)=([A-Za-z0-9_.:-]+(?:,[A-Za-z0-9_.:-]+)*)$/.exec(value);
    if (match === null) return null;
    const kinds = match[2].split(',').filter(Boolean);
    if (kinds.length === 0 || new Set(kinds).size !== kinds.length) return null;
    rules.push({ ruleId: match[1], closeEvidenceKinds: kinds, painSettlement: 'close_boundary' });
  }
  return rules;
}

function authorizationPath(workspace) {
  return path.join(workspace, '.state', FILE_NAME);
}

function buildAuthorization(workspace, options) {
  const hosts = parseHosts(options.hosts);
  if (hosts === null) return { error: 'hosts_invalid' };
  if (typeof options.decisionId !== 'string' || options.decisionId.trim() === '' || options.decisionId.length > 200) return { error: 'decision_id_required' };
  if (typeof options.purpose !== 'string' || options.purpose.trim() === '' || options.purpose.length > 500) return { error: 'purpose_required' };
  if (!validIso(options.effectiveAt)) return { error: 'effective_at_invalid' };
  if (!validIso(options.expiresAt)) return { error: 'expires_at_invalid' };
  if (!(Date.parse(options.effectiveAt) < Date.parse(options.expiresAt))) return { error: 'validity_window_inverted' };
  const closeRules = parseCloseRules(options.closeRules);
  if (closeRules === null) return { error: 'close_rule_invalid' };
  const authorization = {
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: false,
    scope: FORWARD_REAL_SCOPE,
    decisionId: options.decisionId,
    purpose: options.purpose,
    workspaceDigest: forwardObservationWorkspaceDigest(workspace),
    hostKinds: hosts,
    effectiveAt: options.effectiveAt,
    expiresAt: options.expiresAt,
  };
  if (closeRules.length > 0) authorization.closeRules = closeRules;
  return { authorization };
}

function commandValidate(options) {
  const workspace = workspacePath(options.workspace);
  if (workspace === null) return fail('workspace_invalid', 'pass an existing workspace directory');
  const inspection = inspectForwardObservationAuthorization(workspace, options.host);
  emit({
    ok: inspection.ok,
    mode: inspection.mode,
    reason: inspection.reason,
    workspace,
    host: options.host ?? null,
    decisionId: inspection.decisionId ?? null,
    hostKinds: inspection.hostKinds ?? [],
    effectiveAt: inspection.effectiveAt ?? null,
    expiresAt: inspection.expiresAt ?? null,
  }, inspection.ok ? 0 : 1);
}

function commandCreate(options) {
  const workspace = workspacePath(options.workspace);
  if (workspace === null) return fail('workspace_invalid', 'pass an existing workspace directory');
  const built = buildAuthorization(workspace, options);
  if (built.error !== undefined) return fail(built.error, 'correct the command arguments');
  const file = authorizationPath(workspace);
  const exists = fs.existsSync(file);
  const action = exists ? 'replace' : 'create';
  if (exists && !options.replace) {
    return fail('authorization_already_exists', 'use --replace only when replacing the existing authorization is intentional', 1, { path: file });
  }
  if (!options.confirm) {
    return emit({ ok: true, mode: 'dry-run', action, path: file, authorization: built.authorization, warning: 'No file was written. Re-run with --confirm after verifying the Owner decision id and scope.' });
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = `${JSON.stringify(built.authorization, null, 2)}\n`;
    if (!exists) {
      fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
    } else {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return fail('existing_authorization_not_regular_file', 'remove the unsafe file manually after Owner review', 1, { path: file });
      const temporary = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(temporary, file);
    }
    const inspection = inspectForwardObservationAuthorization(workspace, options.host ?? built.authorization.hostKinds[0]);
    emit({ ok: inspection.ok, mode: 'confirm', action, path: file, validation: inspection, warning: 'This file records the cited Owner decision; it is not itself an Owner approval.' }, inspection.ok ? 0 : 1);
  } catch (error) {
    fail('authorization_write_failed', 'inspect filesystem permissions and retry', 1, { path: file, error: error instanceof Error ? error.message : String(error) });
  }
}

function commandWithdraw(options) {
  const workspace = workspacePath(options.workspace);
  if (workspace === null) return fail('workspace_invalid', 'pass an existing workspace directory');
  const file = authorizationPath(workspace);
  if (!fs.existsSync(file)) return fail('authorization_file_absent', 'nothing to withdraw', 1, { path: file });
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fail('authorization_unreadable_or_malformed', 'preserve evidence and remove the malformed file manually after Owner review', 1, { path: file });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return fail('authorization_not_object', 'preserve evidence and remove the malformed file manually after Owner review', 1, { path: file });
  }
  if (parsed.withdrawnAt !== undefined || parsed.withdrawn === true) {
    return emit({ ok: true, mode: options.confirm ? 'confirm' : 'dry-run', action: 'already_withdrawn', path: file, withdrawnAt: parsed.withdrawnAt ?? true });
  }
  const withdrawn = { ...parsed, withdrawnAt: new Date().toISOString() };
  if (!options.confirm) {
    return emit({ ok: true, mode: 'dry-run', action: 'withdraw', path: file, authorization: withdrawn, warning: 'No file was written. Re-run with --confirm to withdraw authorization immediately.' });
  }
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return fail('existing_authorization_not_regular_file', 'remove the unsafe file manually after Owner review', 1, { path: file });
    const temporary = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, `${JSON.stringify(withdrawn, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temporary, file);
    const inspection = inspectForwardObservationAuthorization(workspace, options.host);
    emit({ ok: inspection.ok === false && inspection.reason === 'authorization_withdrawn', mode: 'confirm', action: 'withdrawn', path: file, validation: inspection }, inspection.reason === 'authorization_withdrawn' ? 0 : 1);
  } catch (error) {
    fail('authorization_withdraw_failed', 'inspect filesystem permissions and retry', 1, { path: file, error: error instanceof Error ? error.message : String(error) });
  }
}

const parsed = parse(process.argv.slice(2));
if (parsed.error !== undefined || !['validate', 'create', 'withdraw'].includes(parsed.command)) {
  fail(parsed.error ?? 'usage_error', usage(), 2);
} else if (parsed.command === 'validate') {
  commandValidate(parsed.options);
} else if (parsed.command === 'create') {
  commandCreate(parsed.options);
} else {
  commandWithdraw(parsed.options);
}
