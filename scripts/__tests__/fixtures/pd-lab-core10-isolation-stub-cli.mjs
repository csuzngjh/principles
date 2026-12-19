#!/usr/bin/env node
/**
 * CORE-10 isolation fixture stub CLI. Deterministic; no network, no model,
 * no real data. Extends the T3b stub with a workspace MARKER: every pain
 * record writes `markers/<sha256(reason+session)>.marker` into the arm
 * workspace — a previous unit's marker must NEVER survive into a later
 * unit's workspace (per-unit re-materialization proof, T06).
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const args = process.argv.slice(2);
const wsIndex = args.indexOf('--workspace');
const ws = wsIndex >= 0 ? String(args[wsIndex + 1]) : null;
if (ws) {
  const log = path.join(path.dirname(ws), 'stub-cli.log');
  fs.appendFileSync(log, JSON.stringify({ cmd: args.slice(0, 2).join(' '), args, at: new Date().toISOString() }) + '\n');
}
if (args[0] === 'pain' && args[1] === 'record') {
  const i = args.indexOf('--reason');
  const reason = i >= 0 ? String(args[i + 1]) : '';
  if (reason.includes('T3B_BINDING_FAIL_SENTINEL')) {
    process.stdout.write('{"error":"session_not_found"}');
    process.exit(1);
  }
  if (reason.length > 500) {
    process.stderr.write('--reason exceeds MAX_REASON_LENGTH=500');
    process.exit(1);
  }
  const s = args.indexOf('--session');
  const sid = s >= 0 ? args[s + 1] : null;
  if (ws) {
    const markerDir = path.join(ws, '.pd', 'markers');
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(path.join(markerDir, `${createHash('sha256').update(`${reason}|${sid ?? ''}`).digest('hex')}.marker`), `${reason}|${sid ?? ''}\n`, 'utf8');
  }
  process.stdout.write(JSON.stringify({ ok: true, taskId: 'diagnosis_' + (sid ?? 'unbound'), sessionId: sid }));
  process.exit(0);
}
process.stdout.write('{}');
process.exit(0);
