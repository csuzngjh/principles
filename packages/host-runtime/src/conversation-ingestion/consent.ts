/**
 * Conversation-ingestion consent ledger v3 (PRI-1171; SPEC v0.2 §8.1).
 *
 * Host-neutral consent store: ONE file per workspace, keyed by host kind, at
 * `<workspace>/.state/conversation-ingestion-consent.json`.
 *
 * Authority model (P4): the FEATURE FLAGS stay the runtime authority for
 * whether ingestion runs; this ledger is the GOVERNANCE RECORD that the
 * conversation-ingestion flags may only be enabled THROUGH the disclosed
 * consent flow (or an explicit Owner directive). The unified ingestion
 * pipeline additionally consults the recorded decision as its consent gate
 * (SPEC §8.2: host AND ingestion-flag AND consent=granted).
 *
 * Records carry `disclosureVersion`: consent binds to the disclosure text it
 * was granted against. The full-text tier additionally requires the record's
 * disclosureVersion to be at least the current disclosure (see
 * conversation-ingestion/text-policy.ts); an old bounded-era grant stays
 * bounded until a new-disclosure record exists.
 *
 * `decidedVia: 'owner_directive'` records an Owner decision made outside the
 * setup flows (e.g. SPEC approval), with `evidenceRef` pointing at the
 * decision record.
 *
 * Missing file is the normal never-asked case; malformed files fail loud
 * (rc-3/rc-9) because silently treating them as "never asked" could
 * re-enable against a recorded Owner decision; writes are atomic (temp +
 * rename); unknown/malformed fields are rejected via guards, never `as`
 * (rc-1/rc-2/rc-5). This file is consent control state — it never contains
 * captured conversation text.
 */

import fs from 'node:fs';
import path from 'node:path';
// Runtime edge consent→disclosure only: disclosure.ts imports purely types
// from this module, so there is no runtime circular dependency.
import { CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST } from './disclosure.js';

export const CONVERSATION_INGESTION_CONSENT_FILENAME = 'conversation-ingestion-consent.json';
export const CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION = '3';

export type ConversationConsentHostKind = 'codex' | 'workbuddy' | 'openclaw';

/**
 * Consent transition states (unchanged semantics from the v2 store):
 *
 *   absent ──(disclosure shown, explicit decision)──▶ pending
 *   pending ──(flag enabled successfully)───────────▶ granted
 *   pending ──(declined / flag regularized off)─────▶ revoked
 *   pending ──(flag enable failed)──────────────────▶ failed (with reason)
 *   granted ──(explicit decline)────────────────────▶ revoked
 *
 * `granted` is only ever recorded AFTER the runtime flag activation has
 * succeeded — consent can never become granted before activation. The flags
 * remain the runtime authority; this record is the governance state machine
 * that makes every observed flag/consent combination interpretable.
 */
export type ConversationIngestionConsentDecision = 'pending' | 'granted' | 'revoked' | 'failed';
export type ConversationIngestionConsentDecidedVia = 'pd_codex_setup' | 'codex_plugin_setup' | 'pd_workbuddy_setup' | 'pd_console' | 'owner_directive' | 'install_default';

export interface ConversationIngestionConsentRecord {
  decision: ConversationIngestionConsentDecision;
  disclosureVersion: string;
  decidedAt: string;
  decidedVia: ConversationIngestionConsentDecidedVia;
  /** Populated when decision='failed': why the flag activation did not land. */
  failureReason?: string;
  /** Populated for owner_directive grants: where the decision is recorded (e.g. SPEC revision table). */
  evidenceRef?: string;
  schemaVersion: string;
}

export type ConversationIngestionConsentRead =
  | { ok: true; existed: boolean; record: ConversationIngestionConsentRecord | null }
  | { ok: false; reason: string; nextAction: string };

export type ConversationIngestionConsentWrite =
  | { ok: true; record: ConversationIngestionConsentRecord }
  | { ok: false; reason: string; nextAction: string };

export type GrantConsentIfAbsentOutcome =
  | 'granted'
  | 'already_granted'
  | 'preserved_revoked'
  | 'preserved_existing';

export type GrantConsentIfAbsentResult =
  | { ok: true; outcome: GrantConsentIfAbsentOutcome; record: ConversationIngestionConsentRecord }
  | { ok: false; reason: string; nextAction: string };

/** Health-surface consent state (no captured text, ever). */
export type ConversationIngestionConsentState =
  | 'granted'
  | 'revoked'
  | 'pending'
  | 'failed'
  | 'not_present'
  | 'flag_on_without_grant';

export function getConversationIngestionConsentPath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), '.state', CONVERSATION_INGESTION_CONSENT_FILENAME);
}

function isDecision(value: unknown): value is ConversationIngestionConsentDecision {
  return value === 'granted' || value === 'pending' || value === 'revoked' || value === 'failed';
}

function isDecidedVia(value: unknown): value is ConversationIngestionConsentDecidedVia {
  return value === 'pd_codex_setup' || value === 'codex_plugin_setup' || value === 'pd_workbuddy_setup' || value === 'pd_console' || value === 'owner_directive' || value === 'install_default';
}

function isHostKind(value: unknown): value is ConversationConsentHostKind {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

function isNonShortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isIsoTimestamp(value: unknown): value is string {
  return isNonShortString(value, 40) && !Number.isNaN(Date.parse(value));
}

const RECORD_ALLOWED_KEYS = ['decision', 'disclosureVersion', 'decidedAt', 'decidedVia', 'failureReason', 'evidenceRef', 'schemaVersion'];
const HOST_KINDS: readonly ConversationConsentHostKind[] = ['codex', 'workbuddy', 'openclaw'];

/**
 * Validate ONE host slot against the v3 record contract. Guards, never `as`
 * (rc-1/rc-2); the post-validation reconstruction re-invokes the guards so the
 * type system only sees narrowed fields.
 */
function validateRecord(hostKind: string, value: unknown): { record: ConversationIngestionConsentRecord | null; errors: readonly string[] } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { record: null, errors: [`hosts.${hostKind} must be an object`] };
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!RECORD_ALLOWED_KEYS.includes(key)) errors.push(`hosts.${hostKind} has unknown field '${key}'`);
  }
  if (!isDecision(obj.decision)) errors.push(`hosts.${hostKind}.decision must be pending|granted|revoked|failed`);
  if (!isNonShortString(obj.disclosureVersion, 40)) errors.push(`hosts.${hostKind}.disclosureVersion must be a short non-empty string`);
  if (!isIsoTimestamp(obj.decidedAt)) errors.push(`hosts.${hostKind}.decidedAt must be a parseable ISO-8601 string`);
  if (!isDecidedVia(obj.decidedVia)) errors.push(`hosts.${hostKind}.decidedVia must be pd_codex_setup|codex_plugin_setup|owner_directive|install_default`);
  if (obj.failureReason !== undefined && !isNonShortString(obj.failureReason, 200)) {
    errors.push(`hosts.${hostKind}.failureReason must be a non-empty string (≤200 chars) when present`);
  }
  if (obj.evidenceRef !== undefined && !isNonShortString(obj.evidenceRef, 200)) {
    errors.push(`hosts.${hostKind}.evidenceRef must be a non-empty string (≤200 chars) when present`);
  }
  // NOTE: decision=failed without failureReason is NOT rejected at the read
  // boundary (forward-compat with the v2 posture) — the write side enforces it.
  if (obj.schemaVersion !== CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION) {
    errors.push(`hosts.${hostKind}.schemaVersion must be '${CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION}'`);
  }
  if (errors.length > 0) return { record: null, errors };
  return {
    record: {
      decision: isDecision(obj.decision) ? obj.decision : 'failed',
      disclosureVersion: isNonShortString(obj.disclosureVersion, 40) ? obj.disclosureVersion : '',
      decidedAt: isIsoTimestamp(obj.decidedAt) ? obj.decidedAt : '',
      decidedVia: isDecidedVia(obj.decidedVia) ? obj.decidedVia : 'pd_codex_setup',
      ...(isNonShortString(obj.failureReason, 200) && obj.failureReason !== undefined ? { failureReason: obj.failureReason } : {}),
      ...(isNonShortString(obj.evidenceRef, 200) && obj.evidenceRef !== undefined ? { evidenceRef: obj.evidenceRef } : {}),
      schemaVersion: CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION,
    },
    errors: [],
  };
}

interface LedgerFile {
  readonly hosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>>;
}

function parseLedgerFile(raw: string): { ledger: LedgerFile | null; errors: readonly string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ledger: null, errors: ['malformed json'] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ledger: null, errors: ['file must be a JSON object'] };
  }
  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(obj)) {
    if (key !== 'schemaVersion' && key !== 'hosts') errors.push(`unknown field '${key}'`);
  }
  if (obj.schemaVersion !== CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be '${CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION}'`);
  }
  const hosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>> = {};
  if (typeof obj.hosts !== 'object' || obj.hosts === null || Array.isArray(obj.hosts)) {
    errors.push('hosts must be an object keyed by host kind');
  } else {
    const hostsObj = obj.hosts as Record<string, unknown>;
    for (const key of Object.keys(hostsObj)) {
      if (!isHostKind(key)) {
        errors.push(`hosts has unknown host kind '${key}'`);
        continue;
      }
      const validated = validateRecord(key, hostsObj[key]);
      if (validated.record === null) errors.push(...validated.errors);
      else hosts[key] = validated.record;
    }
  }
  if (errors.length > 0) return { ledger: null, errors };
  return { ledger: { hosts }, errors: [] };
}

function unreadable(reason: string, filePath: string): ConversationIngestionConsentRead {
  return {
    ok: false,
    reason: `conversation_ingestion_consent_unreadable: ${reason.slice(0, 120)}`,
    nextAction: `Fix or delete ${filePath} (delete = consent returns to not_present; the ingestion flags themselves are unchanged)`,
  };
}

function malformed(errors: readonly string[], filePath: string): ConversationIngestionConsentRead {
  return {
    ok: false,
    reason: `conversation_ingestion_consent_malformed: ${errors.join('; ').slice(0, 400)}`,
    nextAction: `Fix or delete ${filePath} (delete = consent returns to not_present; the ingestion flags themselves are unchanged)`,
  };
}

function writeLedgerAtomically(filePath: string, ledger: LedgerFile): { ok: true } | { ok: false; reason: string; nextAction: string } {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const body = `${JSON.stringify({ schemaVersion: CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION, hosts: ledger.hosts }, null, 2)}\n`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // best-effort cleanup; the write failure below is the loud signal
    }
    return {
      ok: false,
      reason: `conversation_ingestion_consent_write_failed: ${message.slice(0, 200)}`,
      nextAction: `Check permissions on ${dir}`,
    };
  }
}

/**
 * Read one host's consent record from the v3 ledger (the ONLY authority).
 * ENOENT is the normal never-asked case.
 */
export function readConversationIngestionConsent(workspaceDir: string, hostKind: ConversationConsentHostKind): ConversationIngestionConsentRead {
  const filePath = getConversationIngestionConsentPath(workspaceDir);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const codeValue =
      typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')
        ? (error as Record<string, unknown>).code
        : undefined;
    if (codeValue === 'ENOENT') {
      return { ok: true, existed: false, record: null };
    }
    const code = typeof codeValue === 'string' ? codeValue : String(error);
    return unreadable(code, filePath);
  }
  const { ledger, errors } = parseLedgerFile(raw);
  if (ledger === null) return malformed(errors, filePath);
  const record = ledger.hosts[hostKind] ?? null;
  return { ok: true, existed: record !== null, record };
}

/**
 * Record an explicit consent decision for one host (the setup flow presents
 * the frozen disclosure before calling this; an owner_directive record cites
 * its evidenceRef). Other hosts' slots are preserved; the flags themselves are
 * intentionally untouched.
 */
const CONSENT_LOCK_STALE_MS = 30_000;
const CONSENT_LOCK_RETRY_MS = 15;
const CONSENT_LOCK_MAX_WAIT_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Shared exclusive file lock protecting ALL consent-ledger writes
 * (`recordConversationIngestionConsent` and `grantConsentIfAbsent`, W2).
 * Serializes concurrent grant/revoke mutations across processes so sibling
 * host slots and revocation decisions cannot race or clobber each other.
 */
function withConsentLedgerLock<T>(
  filePath: string,
  fn: () => T,
): { ok: true; value: T } | { ok: false; reason: string; nextAction: string } {
  const dir = path.dirname(filePath);
  const lockPath = `${filePath}.lock`;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')
        ? String((error as Record<string, unknown>).code)
        : String(error);
    return {
      ok: false,
      reason: `conversation_ingestion_consent_write_failed: ${code.slice(0, 120)}`,
      nextAction: `Check permissions on ${dir}`,
    };
  }

  const deadline = Date.now() + CONSENT_LOCK_MAX_WAIT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')
          ? String((error as Record<string, unknown>).code)
          : String(error);
      if (code !== 'EEXIST') {
        return {
          ok: false,
          reason: `conversation_ingestion_consent_write_failed: ${code.slice(0, 120)}`,
          nextAction: `Check permissions on ${lockPath}`,
        };
      }
      // Reclaim genuinely stale lock files left by crashed processes.
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > CONSENT_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared concurrently; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        return {
          ok: false,
          reason: 'conversation_ingestion_consent_lock_timeout: concurrent writer held the consent ledger lock',
          nextAction: `Retry the operation or inspect stale lock file ${lockPath}.`,
        };
      }
      sleepSync(CONSENT_LOCK_RETRY_MS);
    }
  }

  try {
    return { ok: true, value: fn() };
  } finally {
    try {
      fs.closeSync(fd);
    } catch { /* ignore */ }
    try {
      fs.unlinkSync(lockPath);
    } catch { /* ignore */ }
  }
}

/** Run short generation-bound storage work under the same lock as Owner revoke/grant. */
export function withCurrentConversationConsentGeneration<T>(
  workspaceDir: string,
  hosts: readonly ConversationConsentHostKind[],
  use: (generation: string) => T,
): T | null {
  const file = getConversationIngestionConsentPath(workspaceDir);
  const locked = withConsentLedgerLock(file, () => {
    let generation: string;
    try {
      // The canonical writer uses atomic rename. The installed file's identity
      // changes even when a revoke/regrant reproduces the same JSON timestamp.
      const identity = fs.statSync(file, { bigint: true });
      if (!hosts.every(host => {
        const current = readConversationIngestionConsent(workspaceDir, host);
        return current.ok && current.record?.decision === 'granted';
      })) return null;
      const after = fs.statSync(file, { bigint: true });
      if (identity.dev !== after.dev || identity.ino !== after.ino || identity.ctimeNs !== after.ctimeNs) return null;
      generation = [identity.dev, identity.ino, identity.ctimeNs, identity.size].join(':');
    } catch { return null; }
    return use(generation);
  });
  return locked.ok ? locked.value : null;
}

/** Apply one small metadata cleanup only while this revocation is still current. */
export function withCurrentConversationRevocation<T>(input:{
  workspaceDir:string;host:ConversationConsentHostKind;decidedAt:string|null;
},use:()=>T):T|null {
  const locked=withConsentLedgerLock(getConversationIngestionConsentPath(input.workspaceDir),()=>{
    const current=readConversationIngestionConsent(input.workspaceDir,input.host);
    return current.ok&&current.record?.decision==='revoked'&&current.record.decidedAt===input.decidedAt?use():null;
  });
  return locked.ok?locked.value:null;
}

export function recordConversationIngestionConsent(
  workspaceDir: string,
  hostKind: ConversationConsentHostKind,
  input: { decision: ConversationIngestionConsentDecision; decidedVia: ConversationIngestionConsentDecidedVia; decidedAt?: string; failureReason?: string; disclosureVersion?: string; evidenceRef?: string },
): ConversationIngestionConsentWrite {
  if (!isHostKind(hostKind)) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: unsupported hostKind',
      nextAction: 'Pass one of codex, workbuddy, or openclaw.',
    };
  }
  const errors: string[] = [];
  if (input.decidedAt !== undefined && !isIsoTimestamp(input.decidedAt)) errors.push('decidedAt must be a parseable ISO-8601 string when provided');
  if (input.decision === 'failed' && (input.failureReason === undefined || input.failureReason.trim().length === 0)) {
    errors.push('decision=failed requires a non-empty failureReason');
  }
  if (input.failureReason !== undefined && input.decision !== 'failed' && input.failureReason.trim().length === 0) {
    errors.push('failureReason must be non-empty when provided');
  }
  if (input.evidenceRef !== undefined && !isNonShortString(input.evidenceRef, 200)) errors.push('evidenceRef must be a non-empty string (≤200 chars) when provided');
  if (input.decidedVia === 'owner_directive' && input.evidenceRef === undefined) {
    errors.push('decidedVia=owner_directive requires an evidenceRef pointing at the decision record');
  }
  if (errors.length > 0) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: ' + errors.join('; '),
      nextAction: `Fix the recordConversationIngestionConsent arguments for host '${hostKind}' at the call site.`,
    };
  }
  // disclosureVersion: explicit (new-disclosure records) — otherwise the
  // caller-bound default must be provided; refusing empty keeps grants
  // attributable to a concrete disclosure text.
  if (input.disclosureVersion !== undefined && !isNonShortString(input.disclosureVersion, 40)) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: disclosureVersion must be a short non-empty string when provided',
      nextAction: `Fix the recordConversationIngestionConsent arguments for host '${hostKind}' at the call site.`,
    };
  }
  if (input.disclosureVersion === undefined) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: disclosureVersion is required (consent binds to the disclosure it was granted against)',
      nextAction: `Pass the frozen disclosure version the decision was made against for host '${hostKind}'.`,
    };
  }
  const record: ConversationIngestionConsentRecord = {
    decision: input.decision,
    disclosureVersion: input.disclosureVersion,
    decidedAt: input.decidedAt ?? new Date().toISOString(),
    decidedVia: input.decidedVia,
    ...(input.failureReason !== undefined ? { failureReason: input.failureReason.slice(0, 200) } : {}),
    ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef.slice(0, 200) } : {}),
    schemaVersion: CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION,
  };
  const filePath = getConversationIngestionConsentPath(workspaceDir);
  const locked = withConsentLedgerLock<ConversationIngestionConsentWrite>(filePath, () => {
    // Read-modify-write preserving sibling host slots; a malformed existing
    // ledger fails loud rather than being clobbered (rc-3).
    let hosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>> = {};
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { ledger, errors: parseErrors } = parseLedgerFile(raw);
      if (ledger === null) {
        return {
          ok: false,
          reason: `conversation_ingestion_consent_malformed: ${parseErrors.join('; ').slice(0, 400)}`,
          nextAction: `Fix or delete ${filePath} before recording a new decision (delete = consent returns to not_present).`,
        };
      }
      hosts = { ...ledger.hosts };
    } catch (error) {
      const codeValue =
        typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')
          ? (error as Record<string, unknown>).code
          : undefined;
      if (codeValue !== 'ENOENT') {
        const code = typeof codeValue === 'string' ? codeValue : String(error);
        return { ok: false, reason: `conversation_ingestion_consent_write_failed: ${code.slice(0, 120)}`, nextAction: `Check permissions on ${filePath}` };
      }
    }
    const nextHosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>> = { ...hosts };
    if (hostKind === 'codex') nextHosts.codex = record;
    else if (hostKind === 'workbuddy') nextHosts.workbuddy = record;
    else nextHosts.openclaw = record;
    const written = writeLedgerAtomically(filePath, { hosts: nextHosts });
    if (!written.ok) return { ok: false, reason: written.reason, nextAction: written.nextAction };
    return { ok: true, record };
  });
  if (!locked.ok) return { ok: false, reason: locked.reason, nextAction: locked.nextAction };
  return locked.value;
}

/**
 * Atomic conditional consent grant (SPEC-PD-PAIN-DETECTION-UPGRADE-001 W1/W2).
 *
 * Uses the EXACT SAME exclusive lock as `recordConversationIngestionConsent`.
 * Permits ONLY the `not_present → granted` transition:
 * - If the host already has `decision === 'revoked'`, refuses to overwrite and
 *   returns `{ ok: true, outcome: 'preserved_revoked', record }`.
 * - If already `granted`, returns `{ ok: true, outcome: 'already_granted', record }`.
 * - If `pending` or `failed`, preserves the existing state and returns
 *   `{ ok: true, outcome: 'preserved_existing', record }`.
 * - Preserves all sibling host slots.
 *
 * NOTE (W1, revised by SPEC-PD-ZERO-CONFIG-LEARNING-001): callers must pass an
 * honest `decidedVia`. `owner_directive` still requires an evidenceRef proving
 * an explicit Owner decision. `install_default` records the product's
 * default-on posture (installing PD is the learning authorization — Owner
 * directive 2026-12-07) and may be written by activation self-assembly paths.
 * Neither value may overwrite an existing record — `revoked` is terminal here.
 */
export function grantConsentIfAbsent(
  workspaceDir: string,
  hostKind: ConversationConsentHostKind,
  input: { decidedVia: ConversationIngestionConsentDecidedVia; disclosureVersion: string; decidedAt?: string; evidenceRef?: string },
): GrantConsentIfAbsentResult {
  if (!isHostKind(hostKind)) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: unsupported hostKind',
      nextAction: 'Pass one of codex, workbuddy, or openclaw.',
    };
  }
  const errors: string[] = [];
  if (input.decidedAt !== undefined && !isIsoTimestamp(input.decidedAt)) {
    errors.push('decidedAt must be a parseable ISO-8601 string when provided');
  }
  if (!isNonShortString(input.disclosureVersion, 40)) {
    errors.push('disclosureVersion must be a short non-empty string');
  }
  if (input.evidenceRef !== undefined && !isNonShortString(input.evidenceRef, 200)) {
    errors.push('evidenceRef must be a non-empty string (≤200 chars) when provided');
  }
  if (input.decidedVia === 'owner_directive' && input.evidenceRef === undefined) {
    errors.push('decidedVia=owner_directive requires an evidenceRef pointing at the decision record');
  }
  if (errors.length > 0) {
    return {
      ok: false,
      reason: 'conversation_ingestion_consent_input_invalid: ' + errors.join('; '),
      nextAction: `Fix the grantConsentIfAbsent arguments for host '${hostKind}' at the call site.`,
    };
  }

  const filePath = getConversationIngestionConsentPath(workspaceDir);
  const locked = withConsentLedgerLock<GrantConsentIfAbsentResult>(filePath, () => {
    let hosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>> = {};
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { ledger, errors: parseErrors } = parseLedgerFile(raw);
      if (ledger === null) {
        return {
          ok: false,
          reason: `conversation_ingestion_consent_malformed: ${parseErrors.join('; ').slice(0, 400)}`,
          nextAction: `Fix or delete ${filePath} before recording a new decision (delete = consent returns to not_present).`,
        };
      }
      hosts = { ...ledger.hosts };
    } catch (error) {
      const codeValue =
        typeof error === 'object' && error !== null && Object.hasOwn(error, 'code')
          ? (error as Record<string, unknown>).code
          : undefined;
      if (codeValue !== 'ENOENT') {
        const code = typeof codeValue === 'string' ? codeValue : String(error);
        return { ok: false, reason: `conversation_ingestion_consent_write_failed: ${code.slice(0, 120)}`, nextAction: `Check permissions on ${filePath}` };
      }
    }

    const existing = hosts[hostKind];
    if (existing !== undefined) {
      if (existing.decision === 'revoked') {
        return { ok: true, outcome: 'preserved_revoked', record: existing };
      }
      if (existing.decision === 'granted') {
        return { ok: true, outcome: 'already_granted', record: existing };
      }
      return { ok: true, outcome: 'preserved_existing', record: existing };
    }

    const record: ConversationIngestionConsentRecord = {
      decision: 'granted',
      disclosureVersion: input.disclosureVersion,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
      decidedVia: input.decidedVia,
      ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef.slice(0, 200) } : {}),
      schemaVersion: CONVERSATION_INGESTION_CONSENT_SCHEMA_VERSION,
    };
    const nextHosts: Partial<Record<ConversationConsentHostKind, ConversationIngestionConsentRecord>> = { ...hosts };
    if (hostKind === 'codex') nextHosts.codex = record;
    else if (hostKind === 'workbuddy') nextHosts.workbuddy = record;
    else nextHosts.openclaw = record;
    const written = writeLedgerAtomically(filePath, { hosts: nextHosts });
    if (!written.ok) return { ok: false, reason: written.reason, nextAction: written.nextAction };
    return { ok: true, outcome: 'granted', record };
  });
  if (!locked.ok) return { ok: false, reason: locked.reason, nextAction: locked.nextAction };
  return locked.value;
}

/**
 * Combine the consent record with the ingestion flag into the health-surface
 * state. Every flag×record combination maps to exactly one interpretable
 * state — none of them reads as silently healthy.
 */
export function deriveConversationIngestionConsentState(
  record: ConversationIngestionConsentRecord | null,
  ingestionFlagEnabled: boolean,
): ConversationIngestionConsentState {
  if (record === null) {
    return ingestionFlagEnabled ? 'flag_on_without_grant' : 'not_present';
  }
  switch (record.decision) {
    case 'granted':
      return 'granted';
    case 'revoked':
      return 'revoked';
    case 'failed':
      return 'failed';
    case 'pending':
      return 'pending';
  }
}

/** Host kinds recognized by the ledger (for health surfaces). */
export const CONVERSATION_CONSENT_HOST_KINDS: readonly ConversationConsentHostKind[] = HOST_KINDS;

// ── Zero-config learning-authorization self-assembly ───────────────────────
// SPEC-PD-ZERO-CONFIG-LEARNING-001 (Owner directive 2026-12-07): installing
// and using PD in the Owner's own host IS the learning authorization — a
// workspace with no record was never asked, so the FIRST host hook/activation
// materializes the default grant exactly once. Host-neutral primitive shared
// by every capture host (openclaw plugin activation, codex/workbuddy hook
// entry); read gates never call this and never perform writes.
//
// Hard invariants (spec §5):
//   - an existing record of ANY decision (granted/revoked/pending/failed) is
//     never overwritten — `revoked` stays terminal;
//   - a malformed/unreadable ledger is never clobbered — the read path keeps
//     failing loud with its own structured reason;
//   - NEVER throws: hook safety outranks self-assembly — every failure is a
//     structured `write_failed` result the caller may log once;
//   - the ingestion feature flags are independent: an explicit
//     `*_conversation_ingestion.enabled=false` remains fully effective at the
//     read gate regardless of the consent record written here.

export type LearningAuthorizationSelfAssemblyOutcome =
  | 'granted_by_default'
  | 'already_recorded'
  | 'write_failed';

export interface LearningAuthorizationSelfAssemblyResult {
  readonly outcome: LearningAuthorizationSelfAssemblyOutcome;
  readonly detail?: string;
}

/**
 * Ensure the workspace has a learning-authorization record for `hostKind`.
 * Idempotent and race-safe (the underlying grant uses the ledger's exclusive
 * lock); steady-state cost is one small ledger read per hook invocation.
 */
export function ensureLearningAuthorizationSelfAssembled(
  workspaceDir: string,
  hostKind: ConversationConsentHostKind,
): LearningAuthorizationSelfAssemblyResult {
  try {
    if (typeof workspaceDir !== 'string' || workspaceDir.trim().length === 0 || !isHostKind(hostKind)) {
      return { outcome: 'write_failed', detail: 'workspaceDir or hostKind invalid' };
    }
    const read = readConversationIngestionConsent(workspaceDir, hostKind);
    if (!read.ok) {
      // Malformed/unreadable ledger: never clobber, never throw — the read
      // path keeps failing loud with its own structured reason (spec §5.3).
      return { outcome: 'write_failed', detail: read.reason };
    }
    if (read.record !== null) {
      // Any existing decision is terminal here — above all `revoked`.
      return { outcome: 'already_recorded', detail: read.record.decision };
    }
    const result = grantConsentIfAbsent(workspaceDir, hostKind, {
      decidedVia: 'install_default',
      disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind],
      evidenceRef: 'SPEC-PD-ZERO-CONFIG-LEARNING-001',
    });
    if (!result.ok) {
      return { outcome: 'write_failed', detail: result.reason };
    }
    return result.outcome === 'granted'
      ? { outcome: 'granted_by_default' }
      : { outcome: 'already_recorded', detail: result.outcome };
  } catch (err) {
    return { outcome: 'write_failed', detail: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
}
