/**
 * Principle Application Ledger writer (PRI-531, SPEC §5.3).
 *
 * Durable application history for the principle receipt feature. Writes to
 * {workspace}/.pd/state.db table `principle_applications` (created by core
 * SqliteConnection.initSchema — write-mode open self-installs it).
 *
 * Levels (SPEC §4 — Owner-approved semantics):
 *   effect   = rule_blocked / auto_correct_applied / self_reported
 *   presence = prompt_injected (deduped per session×principle)
 *
 * Never throws: ledger failures degrade to false + caller-side warn (rc-9) —
 * the hook decision (block/allow/inject) is NEVER affected by ledger writes.
 */
import { SqliteConnection, RECEIPT_RETENTION_POLICY_DAYS, safeStringifyPreview } from '@principles/core/runtime';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { loadFeatureFlagFromConfig } from './pd-config-loader.js';
import { getInjectedPrincipleIds, getInjectedActivationIds } from './session-tracker.js';
import { recordSelfReportEvidence } from './intervention-evidence-recorder.js';
import { normalizeWorkspaceKey } from '../utils/io.js';

export type PrincipleApplicationLevel = 'effect' | 'presence';
export type PrincipleApplicationKind =
  | 'rule_blocked'
  | 'auto_correct_applied'
  | 'self_reported'
  | 'prompt_injected';

export interface PrincipleApplicationInput {
  principleId: string;
  activationId?: string;
  ruleId?: string;
  channel: 'code_tool_hook' | 'prompt';
  level: PrincipleApplicationLevel;
  kind: PrincipleApplicationKind;
  sessionId?: string;
  toolName?: string;
  filePath?: string;
  digest?: string;
}

// PRI-590: single source of truth for the retention policy — the read-side
// coverage disclosure (ReceiptsConsoleModel) imports the same constant.
const RETENTION_DAYS = RECEIPT_RETENTION_POLICY_DAYS;
/** Retention sweep at most once per hour per process — injection/block volumes are low. */
const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const connections = new Map<string, SqliteConnection>();
const lastRetentionSweepAtByWorkspace = new Map<string, number>();

function getConnection(workspaceDir: string): SqliteConnection {
  const key = normalizeWorkspaceKey(workspaceDir);
  let conn = connections.get(key);
  if (!conn) {
    // Write mode: initSchema self-installs the table on first open.
    conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    connections.set(key, conn);
  }
  return conn;
}

function sweepRetention(workspaceDir: string, db: Database.Database): void {
  const key = normalizeWorkspaceKey(workspaceDir);
  const now = Date.now();
  const lastSweep = lastRetentionSweepAtByWorkspace.get(key);
  if (lastSweep !== undefined) {
    const elapsed = now - lastSweep;
    if (elapsed >= 0 && elapsed < RETENTION_SWEEP_INTERVAL_MS) return;
  }
  lastRetentionSweepAtByWorkspace.set(key, now);
  const cutoff = new Date(now - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  try {
    db.prepare('DELETE FROM principle_applications WHERE created_at < ?').run(cutoff);
  } catch {
    // Best-effort retention; retried on the next sweep window.
  }
}

/**
 * Record one application event. Returns true when a row was written (or
 * deduped), false on failure — callers must surface the reason (rc-9).
 */
export function recordPrincipleApplication(
  workspaceDir: string,
  input: PrincipleApplicationInput,
): boolean {
  try {
    const db = getConnection(workspaceDir).getDb();
    sweepRetention(workspaceDir, db);
    db.prepare(`
      INSERT OR IGNORE INTO principle_applications
        (principle_id, activation_id, rule_id, channel, level, kind,
         session_id, tool_name, file_path, digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.principleId,
      input.activationId ?? null,
      input.ruleId ?? null,
      input.channel,
      input.level,
      input.kind,
      input.sessionId ?? null,
      input.toolName ?? null,
      input.filePath ?? null,
      input.digest ?? null,
      new Date().toISOString(),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Align activation ids with the actually-injected principle subset (PRI-531
 * review fix). Budget truncation can drop principles from the tail of the
 * full list — pairing by raw index would attach the wrong activation_id to a
 * presence row (rc-6-adjacent data pairing).
 */
export function alignActivationIds(
  principles: ReadonlyArray<{ principleId: string; activationId?: string }>,
  injectedIds: ReadonlySet<string>,
): string[] {
  return principles
    .filter(p => injectedIds.has(p.principleId))
    .map(p => p.activationId ?? '');
}

/**
 * Filter a candidate list down to the actually-injected subset, deduped by
 * principleId in first-occurrence order (PRI-537). Callers derive every
 * paired field (principleId/activationId/artifactId) from this single list,
 * so index alignment cannot drift between them. Supersedes per-field helpers
 * like alignActivationIds for new call sites.
 */
export function alignInjectedPrinciples<T extends { principleId: string }>(
  principles: ReadonlyArray<T>,
  injectedIds: ReadonlySet<string>,
): T[] {
  const byId = new Map(
    principles
      .filter(p => injectedIds.has(p.principleId))
      .map(p => [p.principleId, p] as const),
  );
  return [...byId.values()];
}

/**
 * Presence rows for a prompt injection event — one per principle, deduped per
 * session×principle by the partial unique index (restarts included).
 * Returns the number of NEW rows written (0 when all were already present).
 * Failures are warned via the optional logger (rc-9) — never thrown.
 */
export function recordInjectionPresence(
  workspaceDir: string,
  principleIds: readonly string[],
  sessionId: string | undefined,
  activationIds?: readonly string[],
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
): number {
  let written = 0;
  for (let i = 0; i < principleIds.length; i++) {
    const principleId = principleIds[i];
    if (typeof principleId !== 'string' || principleId.length === 0) continue;
    try {
      const db = getConnection(workspaceDir).getDb();
      sweepRetention(workspaceDir, db);
      const activationId = activationIds?.[i];
      const result = db.prepare(`
        INSERT OR IGNORE INTO principle_applications
          (principle_id, activation_id, channel, level, kind, session_id, created_at)
        VALUES (?, ?, 'prompt', 'presence', 'prompt_injected', ?, ?)
      `).run(
        principleId,
        typeof activationId === 'string' && activationId.length > 0 ? activationId : null,
        sessionId ?? null,
        new Date().toISOString(),
      );
      const changes = typeof result === 'object' && result !== null
        ? ((result as { changes?: number }).changes ?? 0)
        : 0;
      written += changes > 0 ? 1 : 0;
    } catch (ledgerErr) {
      // rc-9: a skipped row is observable via this warn; the next injection
      // retries (presence writes are idempotent).
      logger?.warn?.(`[PD:ReceiptLedger] Presence row write failed for principle ${principleId}: ${String(ledgerErr)}`);
    }
  }
  return written;
}

/**
 * PRI-532 (SPEC §5.2): capture agent self-report 📌 lines from assistant text.
 * The directive template (flag on) instructs the agent to append
 * `📌 应用了你的原则「<directive id>」：<one clause>` — this helper scans the
 * final text, resolves the principleId from the marker (the directive id), and
 * writes one self_reported effect row per unique principle×session (partial
 * unique index). Never throws; failures warn via the optional logger (rc-9).
 *
 * Marker text is model output — treated as untrusted (rc-1): id and digest are
 * length-bounded and never parsed as anything richer than strings.
 */
const SELF_REPORT_MARKER = /📌\s*应用了你的原则「([^」]{1,200})」[：:](.{0,200})/gu;

/**
 * 60s flag cache keyed by resolved workspaceDir (ERR-092: per-input-derived
 * module caches must be Map-keyed with path normalization, not single-valued
 * slots) — capture runs on every llm_output turn, avoid a disk read each time.
 */
const SELF_REPORT_FLAG_TTL_MS = 60_000;
const selfReportFlagCache = new Map<string, { expiresAt: number; enabled: boolean }>();

function isSelfReportEnabled(workspaceDir: string, logger?: { warn?: (m: string) => void }): boolean {
  const now = Date.now();
  const cacheKey = normalizeWorkspaceKey(workspaceDir);
  const cached = selfReportFlagCache.get(cacheKey);
  if (cached) {
    const remaining = cached.expiresAt - now;
    // Clock-rollback resilient: if remaining > TTL, clock moved backward → recompute.
    if (remaining > 0 && remaining <= SELF_REPORT_FLAG_TTL_MS) {
      return cached.enabled;
    }
  }
  const enabled = loadFeatureFlagFromConfig(workspaceDir, 'principle_receipt_self_report', logger).enabled;
  selfReportFlagCache.set(cacheKey, { expiresAt: now + SELF_REPORT_FLAG_TTL_MS, enabled });
  return enabled;
}

export function recordSelfReportFromText(
  workspaceDir: string,
  text: unknown,
  sessionId: string | undefined,
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  if (!isSelfReportEnabled(workspaceDir, logger)) return 0;

  // PRI-755: a self-report row is evidence only if the reported id was actually
  // injected into this session's prompt context (tracked per turn by
  // session-tracker at prompt build, PRI-534). An untracked session cannot
  // prove membership — markers are skipped with a structured warn (rc-9),
  // never written on faith. This bounds the ledger to verified claims: a
  // hallucinated, echoed, or legacy-block principle id never becomes history.
  // Scan FIRST: text without any marker must not produce membership warnings.
  const matches = [...text.matchAll(SELF_REPORT_MARKER)];
  if (matches.length === 0) return 0;

  const injectedIds = sessionId ? getInjectedPrincipleIds(sessionId, workspaceDir) : undefined;
  if (!injectedIds) {
    logger?.warn?.(
      `[PD:ReceiptLedger] self_report capture skipped: no tracked injection set for session ${safeLogField(sessionId)} — marker not verifiable (PRI-755)`,
    );
    return 0;
  }
  const injected = new Set(injectedIds);
  // PRI-899: the activation that carried this principle into the prompt. The
  // pairing array is index-aligned with `injectedIds` (same arrays the presence
  // writer consumed), so the reported principle resolves to its own activation.
  // Absence (undefined/[]) records the row unlinked — never a guess.
  const injectedActivationIds = sessionId ? getInjectedActivationIds(sessionId, workspaceDir) : undefined;

  let written = 0;
  for (const match of matches) {
    const principleId = (match[1] ?? '').trim();
    if (principleId.length === 0) continue;
    if (!injected.has(principleId)) {
      logger?.warn?.(
        `[PD:ReceiptLedger] self_report skipped: principle ${safeLogField(principleId)} was not injected into session ${safeLogField(sessionId)} — unverified claim not recorded (PRI-755)`,
      );
      continue;
    }
    const pairedActivationId = injectedActivationIds?.[injectedIds.indexOf(principleId)];
    const activationId = typeof pairedActivationId === 'string' && pairedActivationId.length > 0
      ? pairedActivationId
      : null;
    // F13 (2026-11-29 review): the persisted value is a FACT-ONLY fingerprint
    // — sha256 + byte length of the reported claim, never the verbatim text.
    // The previous 200-char verbatim slice was reversible original text and
    // violated the fail-closed rule that unauthorized capture persists no
    // recoverable body material (directive §五A2).
    const reported = (match[2] ?? '').trim();
    const digest = reported.length > 0
      ? `sha256:${createHash('sha256').update(reported).digest('hex')}(${Buffer.byteLength(reported, 'utf8')}B)`
      : '';
    try {
      const db = getConnection(workspaceDir).getDb();
      sweepRetention(workspaceDir, db);
      const result = db.prepare(`
        INSERT OR IGNORE INTO principle_applications
          (principle_id, activation_id, channel, level, kind, session_id, digest, created_at)
        VALUES (?, ?, 'prompt', 'effect', 'self_reported', ?, ?, ?)
      `).run(principleId, activationId, sessionId ?? null, digest, new Date().toISOString());
      const changes = typeof result === 'object' && result !== null
        ? ((result as { changes?: number }).changes ?? 0)
        : 0;
      written += changes > 0 ? 1 : 0;
      // Replay the durable source row even when INSERT OR IGNORE deduplicates:
      // its normalized mirror may have failed on the first attempt. Read the
      // persisted values so a later prompt/activation cannot rewrite lineage.
      const source: unknown = db.prepare(`
        SELECT activation_id, digest, created_at
        FROM principle_applications
        WHERE kind = 'self_reported' AND principle_id = ? AND session_id IS ?
      `).get(principleId, sessionId ?? null);
      if (isSelfReportSourceRow(source)) {
        const mirrorState = getSelfReportMirrorState(db, sessionId, principleId, source);
        if (mirrorState === 'missing') {
          recordSelfReportEvidence({
            workspaceDir,
            sessionId,
            principleId,
            ...(source.activation_id !== null ? { activationId: source.activation_id } : {}),
            claimText: source.digest,
            occurredAt: source.created_at,
            logger,
          });
        } else if (mirrorState === 'invalid') {
          logger?.warn?.(`[PD:ReceiptLedger] self_report replay skipped: normalized mirror identity is conflicting or malformed for principle ${safeLogField(principleId)}; next: inspect the existing evidence rows before replay`);
        }
      } else {
        logger?.warn?.(`[PD:ReceiptLedger] self_report replay skipped: durable source row unavailable for principle ${safeLogField(principleId)}`);
      }
    } catch (ledgerErr) {
      logger?.warn?.(`[PD:ReceiptLedger] self_report row write failed for principle ${safeLogField(principleId)}: ${String(ledgerErr)}`);
    }
  }
  return written;
}

function getSelfReportMirrorState(
  db: Database.Database,
  sessionId: string | undefined,
  principleId: string,
  source: { activation_id: string | null; digest: string; created_at: string },
): 'missing' | 'present' | 'invalid' {
  try {
    const table: unknown = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'intervention_evidence_records'").get();
    if (table === undefined) return 'missing';
    if (!isRecord(table) || !Object.hasOwn(table, 'name') || table.name !== 'intervention_evidence_records') return 'invalid';
    const sourceLocator = `openclaw-application-ledger:${sessionId ?? 'no-session'}`;
    const observationKey = `openclaw|application|agent_claimed|${sessionId ?? '-'}|${principleId}`;
    const rows: unknown[] = db.prepare(`
      SELECT evidence_id, source_kind, source_locator, observation_key, record_kind, activation_id,
             record_digest, occurred_at, payload_json
      FROM intervention_evidence_records
      WHERE source_kind IN ('openclaw_plugin_event_log', 'openclaw_application_ledger')
        AND source_locator = ? AND observation_key = ?
    `).all(sourceLocator, observationKey);
    if (rows.length === 0) return 'missing';
    // Old and new source kinds are different natural keys. If both exist,
    // don't silently select one or create another mirror.
    if (rows.length !== 1) return 'invalid';
    const row: unknown = rows[0];
    if (!isRecord(row)
    || !['evidence_id', 'source_kind', 'source_locator', 'observation_key', 'record_kind', 'activation_id', 'record_digest', 'occurred_at', 'payload_json']
      .every((key) => Object.hasOwn(row, key))
    || (row.source_kind !== 'openclaw_plugin_event_log' && row.source_kind !== 'openclaw_application_ledger')
    || row.source_locator !== sourceLocator
    || row.observation_key !== observationKey
    || row.record_kind !== 'application'
    || row.activation_id !== source.activation_id
    || typeof row.evidence_id !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(row.evidence_id)
    || typeof row.record_digest !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(row.record_digest)
    || row.occurred_at !== source.created_at
    || typeof row.payload_json !== 'string') {
      return 'invalid';
    }
    const payload: unknown = JSON.parse(row.payload_json);
    if (!isRecord(payload) || payload.proofMethod !== 'agent_claimed'
      || payload.action !== 'self_reported' || payload.claimText !== source.digest) return 'invalid';
    return 'present';
  } catch {
    return 'invalid';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSelfReportSourceRow(value: unknown): value is Record<string, unknown> & {
  activation_id: string | null;
  digest: string;
  created_at: string;
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!Object.hasOwn(value, 'activation_id') || !Object.hasOwn(value, 'digest') || !Object.hasOwn(value, 'created_at')) return false;
  const activationId: unknown = Reflect.get(value, 'activation_id');
  const digest: unknown = Reflect.get(value, 'digest');
  const createdAt: unknown = Reflect.get(value, 'created_at');
  return (typeof activationId === 'string' || activationId === null)
    && typeof digest === 'string'
    && typeof createdAt === 'string'
    && createdAt.length > 0;
}

/**
 * PRI-755 (review fix): marker ids and session ids are untrusted input —
 * JSON-encode (single-line by construction, rc-8) before interpolating into
 * warn logs so control characters cannot forge additional log lines.
 * safeStringifyPreview bounds strings at 200 chars internally.
 */
function safeLogField(value: string | undefined): string {
  return safeStringifyPreview(value ?? '(none)');
}

/** Dispose cached connection and per-workspace caches for one workspace. */
export function disposePrincipleApplicationLedger(workspaceDir: string): void {
  const key = normalizeWorkspaceKey(workspaceDir);
  selfReportFlagCache.delete(key);
  lastRetentionSweepAtByWorkspace.delete(key);
  const conn = connections.get(key);
  if (conn) {
    try {
      conn.close();
    } catch {
      // already closed — ignore
    }
    connections.delete(key);
  }
}

/** Test hook: close cached connections and reset the retention sweep clock. */
export function clearPrincipleApplicationLedgerCache(): void {
  selfReportFlagCache.clear();
  for (const conn of connections.values()) {
    try {
      conn.close();
    } catch {
      // already closed — ignore
    }
  }
  connections.clear();
  lastRetentionSweepAtByWorkspace.clear();
}
