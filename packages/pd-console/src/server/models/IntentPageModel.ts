import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  INTENT_MAX_BYTES,
  PiAiRuntimeAdapter,
  RUNTIME_CONTRACT_SCHEMA_VERSION,
  RuntimeStateManager,
  assembleIntentDoc,
  buildIntentFrictionBlock,
  computeVersionDiff,
  createPITaskDiagnosticJson,
  getIntentFilename,
  createIntentTemplate,
  parseIntentDocSections,
  analyzeIntentDocSections,
  deriveIntentDocState,
  computeIntentContentHash,
  redactTelemetryString,
  validateIntentDocSections,
  SqliteConnection,
  SqliteIntentDocVersionStore,
  type IntentDocSections,
  type IntentDocWarning,
  type IntentDocVersion,
  type IntentLang,
  type IntentSectionState,
  type PDRuntimeAdapter,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  SLOW_CHARTER_SECTIONS,
  createConsentLedgerSourceMaterialAuthorization,
  createSignalClassifierForWorkspace,
  listPendingIntentProposals,
  loadFeatureFlagFromConfig,
  lookupIntentProposalById,
  markIntentProposalApplied,
  markIntentProposalDismissed,
  readIntentInjectionEvidence,
  resolveHostIntentLang,
  type IntentInjectionEvidenceStatus,
  type IntentProposalRecord,
} from '@principles/host-runtime';
import { atomicWriteFileSync } from '@principles/host-runtime/atomic-write-file';
import { openSqliteDatabase, safeCloseSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { errorMessage } from '../utils/response.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

/**
 * SPEC-PD-INTENT-UNIFICATION-001 §12.2 — content readiness of the INTENT doc.
 *
 * Derived EXCLUSIVELY from Core's shared classification
 * (analyzeIntentDocSections → deriveIntentDocState); the console never
 * re-implements template detection.
 */
export type IntentContentReadiness = 'template_only' | 'incomplete' | 'configured';

/** Per-section classification (SPEC §11.4) — Core's states, projected as-is. */
export type IntentSectionStateDto = Record<string, IntentSectionState>;

export interface IntentTelemetrySummary {
  windowDays: 7;
  telemetryStatus: IntentInjectionEvidenceStatus;
  auditStatus: 'available' | 'no_db' | 'degraded';
  injectionsTotal: number;
  injectionsByHost: { openclaw: number; codex: number; workbuddy: number };
  auditAligned: number;
  auditDrifted: number;
  auditNotApplicable: number;
  auditUncertain: number;
}

export interface IntentInjectionPreview {
  text: string;
  estimatedTokens: number;
  effectiveLang: IntentLang;
  effectiveFile: string;
  runtimeEffectiveFile?: string;
  observedHosts: readonly ('openclaw' | 'codex' | 'workbuddy')[];
}

export interface IntentPageResult {
  ok: boolean;
  found: boolean;
  flagEnabled: boolean;
  /**
   * Content readiness of the document. For every NOT-readable summary
   * (flag off / not found / oversized / read error) this is `template_only`
   * with `usableSectionCount: 0` — the honest "nothing usable" answer. The
   * Disabled / Missing / Error UI states are derived from flagEnabled /
   * found / ok / reason, NOT from this enum (SPEC §12.2).
   */
  contentReadiness: IntentContentReadiness;
  /** How many of the 5 sections carry Owner-authored content (0–5). */
  usableSectionCount: number;
  /** Always 5 — the fixed section contract of INTENT.md. */
  totalSectionCount: number;
  /**
   * Per-section states (all 5 keys, Core's authored|placeholder|missing),
   * present when ok=true. Missing/placeholder sections are NEVER presented
   * as configured content.
   */
  sectionStates?: IntentSectionStateDto;
  warnings: IntentDocWarning[];
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  sections?: Record<string, string>;
  reason?: string;
  nextAction?: string;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §4.6 */
  workspaceName?: string;
  telemetry?: IntentTelemetrySummary;
  injectionPreview?: IntentInjectionPreview;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.2 Guardrail 4 */
  slowLayerCooldown?: SlowLayerCooldownSummary;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 */
  rulehostEscalationCandidates?: RulehostEscalationCandidate[];
}

export interface SlowLayerCooldownSummary {
  active: boolean;
  lastEditedAt?: string;
  daysAgo?: number;
  changedSections: string[];
  diffSummary?: string;
  externalDiskDrift: boolean;
}

export interface RulehostEscalationCandidate {
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  driftedCount: number;
  intentDocHash: string;
  excerpt: string;
  driftedVerdictIds: string[];
}

export interface IntentDraftResult {
  ok: boolean;
  sections?: IntentDocSections;
  source?: 'llm' | 'template_fallback';
  usedActivePrincipleCount?: number;
  usedPainSummaryCount?: number;
  warnings?: string[];
  reason?: string;
  nextAction?: string;
}

export interface IntentProposalsListResult {
  ok: boolean;
  proposals: IntentProposalRecord[];
  slowLayerCooldown: SlowLayerCooldownSummary;
}

export interface IntentProposalActionResult {
  ok: boolean;
  proposalId: string;
  status?: IntentProposalRecord['status'];
  versionId?: string;
  contentHash?: string;
  cooldown?: SlowLayerCooldownSummary;
  reason?: string;
  nextAction?: string;
}

export interface IntentEscalateRulehostResult {
  ok: boolean;
  enqueued: boolean;
  taskId?: string;
  reason?: string;
  nextAction?: string;
}

export interface IntentInitResult {
  ok: boolean;
  created: boolean;
  path?: string;
  reason?: string;
  nextAction?: string;
}

export interface IntentSaveResult {
  ok: boolean;
  saved: boolean;
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  warnings?: IntentDocWarning[];
  /**
   * SPEC §12.1: the save response carries the SAME content-status projection
   * as the summary, computed from the just-saved content (PRI-1234).
   */
  contentReadiness?: IntentContentReadiness;
  usableSectionCount?: number;
  totalSectionCount?: number;
  sectionStates?: IntentSectionStateDto;
  cooldown?: SlowLayerCooldownSummary;
  reason?: string;
  nextAction?: string;
}

export interface IntentRawContentResult {
  ok: boolean;
  content?: string;
  path?: string;
  reason?: string;
  nextAction?: string;
}

export interface IntentVersionResult {
  ok: boolean;
  versions?: IntentDocVersion[];
  reason?: string;
  nextAction?: string;
}

const INTENT_DIR = '.principles';

/** The five fixed INTENT.md section keys, in document order. */
const INTENT_SECTION_KEYS = [
  'why',
  'desiredOutcome',
  'nonNegotiables',
  'stopEscalation',
  'currentStrategicFocus',
] as const;

function stateDbExists(workspaceDir: string): boolean {
  return fs.existsSync(resolveStateDbPath(workspaceDir));
}

/**
 * Size-check and read an intent document through ONE open handle.
 *
 * `statSync(path)` followed by `readFileSync(path)` can observe two different
 * files: a swap between the two calls bypasses the 32KB cap (TOCTOU).
 */
function readIntentFileBounded(
  filePath: string,
  maxBytes: number,
): { raw: string; mtimeMs: number } | { oversized: number } {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size > maxBytes) {
      return { oversized: stat.size };
    }
    // Read at most maxBytes + 1 bytes. The same descriptor prevents a path
    // swap, while the fixed buffer also prevents concurrent file growth from
    // turning the size check into an unbounded allocation.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.byteLength, 0);
    const finalStat = fs.fstatSync(fd);
    if (bytesRead > maxBytes || finalStat.size > maxBytes) {
      return { oversized: Math.max(stat.size, finalStat.size, bytesRead) };
    }
    return { raw: buffer.toString('utf8', 0, bytesRead), mtimeMs: finalStat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

/** Node's fs error `code`, read without an `in` check or an unvalidated cast. */
function fsErrorCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(err, 'code');
  return typeof descriptor?.value === 'string' ? descriptor.value : undefined;
}

/**
 * True when the intent document provably is not there: the path is missing
 * (ENOENT) or a parent component is not a directory (ENOTDIR). Both used to
 * surface as `existsSync === false`, so they must stay `not_found`.
 */
function isNotFound(err: unknown): boolean {
  const code = fsErrorCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** True when an exclusive create failed because the path already exists. */
function isEexists(err: unknown): boolean {
  return fsErrorCode(err) === 'EEXIST';
}

/** Best-effort version record — never blocks save on failure. */
async function recordVersion(args: {
  workspaceDir: string;
  lang: IntentLang;
  content: string;
  reason: string;
}): Promise<IntentDocVersion | null> {
  // Note: no stateDbExists short-circuit. SqliteConnection creates the .pd
  // dir and state.db file (with intent_doc_versions table via CREATE TABLE
  // IF NOT EXISTS) on first open. Short-circuiting here would silently drop
  // the first-write version history on fresh workspaces — the operator
  // would see an empty history panel after their very first save.
  try {
    const connection = new SqliteConnection({ workspaceDir: args.workspaceDir });
    try {
      const store = new SqliteIntentDocVersionStore(connection);
      return await store.saveVersion({ lang: args.lang, content: args.content, reason: args.reason });
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  } catch {
    // Version recording is best-effort — never block save on failure.
    return null;
  }
}

const SLOW_LAYER_COOLDOWN_DAYS = 7;
const SLOW_LAYER_SET = new Set<string>(SLOW_CHARTER_SECTIONS);
const DRAFT_IN_FLIGHT = new Set<string>();
const DRAFT_LLM_TIMEOUT_MS = 25_000;
const DRAFT_PROMPT_MAX_CHARS = 6_000;
const DRAFT_MAX_PRINCIPLES = 20;
const DRAFT_MAX_PAINS = 15;

function hasSlowLayerChange(oldContent: string, newContent: string): string[] {
  return computeVersionDiff(oldContent, newContent)
    .filter((d) => d.changed && SLOW_LAYER_SET.has(d.section))
    .map((d) => d.section);
}

function buildDeterministicDraftFallback(args: {
  lang: IntentLang;
  principles: readonly string[];
  pains: readonly string[];
}): IntentDocSections {
  const isEn = args.lang === 'en';
  const topPrinciples = args.principles.slice(0, 5);
  const topPains = args.pains.slice(0, 5);
  return {
    why: isEn
      ? 'Keep AI agent behavior aligned with Owner expectations and prevent recurring mistakes.'
      : '确保 AI Agent 行为持续对齐 Owner 预期，减少重复纠偏与失控风险。',
    desiredOutcome: topPrinciples.length > 0
      ? (isEn
          ? `Consistently follow active principles including: ${topPrinciples.slice(0, 2).join('; ')}.`
          : `持续稳定遵守已激活原则，例如：${topPrinciples.slice(0, 2).join('；')}。`)
      : (isEn
          ? 'Deliver verifiable, minimal changes with honest reporting.'
          : '产出可验证、最小范围的变更并如实汇报风险与结果。'),
    nonNegotiables: topPrinciples.length > 0
      ? topPrinciples.map((p) => `- ${p}`).join('\n')
      : (isEn
          ? '- Never silently swallow errors or bypass Owner approval gates.'
          : '- 严禁静默吞错或绕过 Owner 审批门禁。'),
    stopEscalation: isEn
      ? '- Stop and ask the Owner before destructive data changes or repeated failures.'
      : '- 涉及破坏性数据操作或连续失败时，立即停止并向 Owner 升级确认。',
    currentStrategicFocus: topPains.length > 0
      ? (isEn
          ? `Address recent recurring issues: ${topPains.slice(0, 3).join('; ')}.`
          : `优先收敛近期高频问题：${topPains.slice(0, 3).join('；')}。`)
      : (isEn
          ? 'Focus on the active milestone with full verification.'
          : '聚焦当前核心里程碑并完成充分验证。'),
  };
}

function readActivePrinciplesForDraft(workspaceDir: string): string[] {
  const stateDbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(stateDbPath)) return [];
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const hasActivations = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'activations'")
      .get();
    const hasArtifacts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'")
      .get();
    if (!hasActivations || !hasArtifacts) return [];
    const rows: unknown[] = db.prepare(`
      SELECT ar.content_json AS content_json
      FROM activations ac
      JOIN artifacts ar ON ar.artifact_id = ac.artifact_id
      WHERE ac.deactivated_at IS NULL
      ORDER BY ac.activated_at DESC
      LIMIT ?
    `).all(DRAFT_MAX_PRINCIPLES);
    const titles: string[] = [];
    for (const raw of rows) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const { content_json: contentJson } = raw as Record<string, unknown>;
      if (typeof contentJson !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(contentJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        const text = typeof rec.title === 'string' && rec.title.trim().length > 0
          ? rec.title.trim()
          : (typeof rec.statement === 'string' && rec.statement.trim().length > 0 ? rec.statement.trim() : '');
        if (text.length > 0) titles.push(text.slice(0, 160));
      } catch {
        // skip unparseable artifact
      }
    }
    return titles;
  } catch (err) {
    console.warn(`[IntentPageModel] failed to read active principles for draft: ${String(err).slice(0, 200)}`);
    return [];
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

function readRecentPainsForDraft(
  workspaceDir: string,
  days: number,
  authorizedHosts: ReadonlySet<string>,
): string[] {
  if (authorizedHosts.size === 0) return [];
  const labels: string[] = [];
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const hostList = [...authorizedHosts];
  const placeholders = hostList.map(() => '?').join(', ');

  // 1. Authorized pain_events from trajectory.db (filtered strictly by host_kind)
  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  if (fs.existsSync(trajectoryPath)) {
    let db: ReturnType<typeof openSqliteDatabase> | undefined;
    try {
      db = openSqliteDatabase(trajectoryPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      const hasPainEvents = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_events'")
        .get();
      if (hasPainEvents) {
        const rows: unknown[] = db.prepare(`
          SELECT reason, text
          FROM pain_events
          WHERE created_at >= ? AND host_kind IN (${placeholders})
          ORDER BY created_at DESC
          LIMIT ?
        `).all(cutoffIso, ...hostList, DRAFT_MAX_PAINS);
        for (const raw of rows) {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
          const rec = raw as Record<string, unknown>;
          const label = typeof rec.reason === 'string' && rec.reason.trim().length > 0
            ? rec.reason.trim()
            : (typeof rec.text === 'string' && rec.text.trim().length > 0 ? rec.text.trim() : '');
          if (label.length > 0) labels.push(label.slice(0, 140));
        }
      }
    } catch (err) {
      console.warn(`[IntentPageModel] failed to read pain_events for draft: ${String(err).slice(0, 200)}`);
    } finally {
      safeCloseSqliteDatabase(db);
    }
  }

  // 2. Recent pain_diagnoses summaries from state.db (up to remaining cap)
  if (labels.length < DRAFT_MAX_PAINS) {
    const stateDbPath = resolveStateDbPath(workspaceDir);
    if (fs.existsSync(stateDbPath)) {
      let db: ReturnType<typeof openSqliteDatabase> | undefined;
      try {
        db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
        const hasDiagnoses = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_diagnoses'")
          .get();
        if (hasDiagnoses) {
          const remaining = DRAFT_MAX_PAINS - labels.length;
          const rows: unknown[] = db.prepare(`
            SELECT root_cause
            FROM pain_diagnoses
            WHERE created_at >= ?
            ORDER BY created_at DESC
            LIMIT ?
          `).all(cutoffIso, remaining);
          for (const raw of rows) {
            if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
            const { root_cause: rootCause } = raw as Record<string, unknown>;
            if (typeof rootCause === 'string' && rootCause.trim().length > 0) {
              labels.push(rootCause.trim().slice(0, 140));
            }
          }
        }
      } catch (err) {
        console.warn(`[IntentPageModel] failed to read pain_diagnoses for draft: ${String(err).slice(0, 200)}`);
      } finally {
        safeCloseSqliteDatabase(db);
      }
    }
  }

  return labels;
}

function parseDraftJsonResponse(raw: unknown): IntentDocSections | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    const candidate = fence?.[1]?.trim() ?? trimmed;
    try {
      obj = JSON.parse(candidate);
    } catch {
      const first = candidate.indexOf('{');
      const last = candidate.lastIndexOf('}');
      if (first >= 0 && last > first) {
        try { obj = JSON.parse(candidate.slice(first, last + 1)); } catch { return null; }
      } else {
        return null;
      }
    }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const root = typeof rec.sections === 'object' && rec.sections !== null && !Array.isArray(rec.sections)
    ? (rec.sections as Record<string, unknown>)
    : rec;
  const sections: IntentDocSections = {};
  for (const key of INTENT_SECTION_KEYS) {
    const val = Object.hasOwn(root, key) ? root[key] : undefined;
    if (typeof val === 'string' && val.trim().length > 0) {
      sections[key] = val.trim();
    }
  }
  return Object.keys(sections).length >= 3 ? sections : null;
}

function taskExistsForEscalation(workspaceDir: string, idemKey: string): string | null {
  const stateDbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(stateDbPath)) return null;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const hasTasks = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get();
    if (!hasTasks) return null;
    const activeTask = db
      .prepare(
        `SELECT task_id FROM tasks
         WHERE input_ref = ? AND status != 'failed'
         LIMIT 1`,
      )
      .get(idemKey) as { task_id?: unknown } | undefined;
    if (typeof activeTask?.task_id === 'string') return activeTask.task_id;
    const hasApprovals = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'approvals'")
      .get();
    const hasArtifacts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'")
      .get();
    if (hasApprovals && hasArtifacts) {
      const approvalRow = db
        .prepare(
          `SELECT t.task_id FROM tasks t
           JOIN artifacts ar ON ar.task_id = t.task_id
           JOIN approvals ap ON ap.artifact_id = ar.artifact_id
           WHERE t.input_ref = ? AND ap.channel = 'code_tool_hook' AND ap.status IN ('pending', 'approved')
           LIMIT 1`,
        )
        .get(idemKey) as { task_id?: unknown } | undefined;
      if (typeof approvalRow?.task_id === 'string') return approvalRow.task_id;
    }
    return null;
  } catch (err) {
    console.warn(`[IntentPageModel] failed to check existing escalation task: ${String(err).slice(0, 200)}`);
    return null;
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

function recordEscalationPainAnchor(args: {
  workspaceDir: string;
  idemKey: string;
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  excerpt: string;
  taskId: string;
}): void {
  const trajectoryPath = resolveTrajectoryDbPath(args.workspaceDir);
  if (!fs.existsSync(trajectoryPath)) return;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(trajectoryPath, { readonly: false, busyTimeoutMs: 250 });
    const hasPainEvents = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_events'")
      .get();
    if (!hasPainEvents) return;
    db.prepare(
      `INSERT OR IGNORE INTO pain_events (
         session_id, source, score, reason, severity, origin, confidence,
         text, canonical_pain_id, runtime_task_id, host_kind, created_at
       ) VALUES ('intent_escalation', 'intent_drift_escalation', 1.0, ?, 'high', 'owner_escalation', 1.0, ?, ?, ?, NULL, ?)`,
    ).run(
      `intent_drift_escalation:${args.sectionKey}`,
      args.excerpt.slice(0, 600),
      args.idemKey,
      args.taskId,
      new Date().toISOString(),
    );
  } catch (err) {
    console.warn(`[IntentPageModel] failed to record escalation pain anchor: ${String(err).slice(0, 200)}`);
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

function readIntentTelemetry(workspaceDir: string): {
  telemetry: IntentTelemetrySummary;
  observedHosts: readonly ('openclaw' | 'codex' | 'workbuddy')[];
} {
  const injection = readIntentInjectionEvidence({
    stateDir: path.join(workspaceDir, '.state'),
    workspaceDir,
    windowDays: 7,
  });

  let auditStatus: IntentTelemetrySummary['auditStatus'] = 'no_db';
  let auditAligned = 0;
  let auditDrifted = 0;
  let auditNotApplicable = 0;
  let auditUncertain = 0;

  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  if (fs.existsSync(trajectoryPath)) {
    let db: ReturnType<typeof openSqliteDatabase> | undefined;
    try {
      db = openSqliteDatabase(trajectoryPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_audit_intent_verdicts'")
        .get();
      if (!table) {
        auditStatus = 'no_db';
      } else {
        auditStatus = 'available';
        const cutoffIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
        const rawRows: unknown[] = db
          .prepare('SELECT verdict, COUNT(*) AS cnt FROM idle_audit_intent_verdicts WHERE audited_at >= ? GROUP BY verdict')
          .all(cutoffIso);
        for (const rawRow of rawRows) {
          if (typeof rawRow !== 'object' || rawRow === null || Array.isArray(rawRow)) continue;
          const row = rawRow as Record<string, unknown>;
          const count = typeof row.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : 0;
          if (row.verdict === 'aligned') auditAligned = count;
          else if (row.verdict === 'drifted') auditDrifted = count;
          else if (row.verdict === 'not_applicable') auditNotApplicable = count;
          else if (row.verdict === 'uncertain') auditUncertain = count;
        }
      }
    } catch {
      auditStatus = 'degraded';
    } finally {
      safeCloseSqliteDatabase(db);
    }
  }

  return {
    telemetry: {
      windowDays: 7,
      telemetryStatus: injection.status,
      auditStatus,
      injectionsTotal: injection.injectionsTotal,
      injectionsByHost: { ...injection.injectionsByHost },
      auditAligned,
      auditDrifted,
      auditNotApplicable,
      auditUncertain,
    },
    observedHosts: injection.observedHosts,
  };
}

export class IntentPageModel {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  async getSummary(lang: IntentLang): Promise<IntentPageResult> {
    const effectiveFile = `${INTENT_DIR}/${getIntentFilename(lang)}`;
    const runtimeEffectiveFile = `${INTENT_DIR}/${getIntentFilename(resolveHostIntentLang(this.workspaceDir))}`;
    const filePath = path.join(this.workspaceDir, INTENT_DIR, getIntentFilename(lang));
    const workspaceName = path.basename(this.workspaceDir) || this.workspaceDir;
    const { telemetry, observedHosts } = readIntentTelemetry(this.workspaceDir);
    const emptyPreview: IntentInjectionPreview = {
      text: '',
      estimatedTokens: 0,
      effectiveLang: lang,
      effectiveFile,
      runtimeEffectiveFile,
      observedHosts,
    };

    try {
      let read: ReturnType<typeof readIntentFileBounded>;
      try {
        read = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
      } catch (err) {
        // The bounded read opens the path once; ENOENT *is* not-found, so no
        // separate existsSync check is needed (or wanted).
        if (!isNotFound(err)) throw err;
        return {
          ok: false,
          found: false,
          flagEnabled: true,
          contentReadiness: 'template_only',
          usableSectionCount: 0,
          totalSectionCount: INTENT_SECTION_KEYS.length,
          warnings: [],
          reason: 'not_found',
          nextAction: `Create .principles/${getIntentFilename(lang)} using "pd intent init".`,
          workspaceName,
          telemetry,
          injectionPreview: emptyPreview,
        };
      }
      if ('oversized' in read) {
        return {
          ok: false,
          found: true,
          flagEnabled: true,
          contentReadiness: 'template_only',
          usableSectionCount: 0,
          totalSectionCount: INTENT_SECTION_KEYS.length,
          warnings: [],
          reason: 'oversized',
          nextAction: `${getIntentFilename(lang)} exceeds ${INTENT_MAX_BYTES} bytes (${read.oversized} bytes). Reduce content.`,
          workspaceName,
          telemetry,
          injectionPreview: emptyPreview,
        };
      }

      const { raw } = read;
      const sections: IntentDocSections = parseIntentDocSections(raw);
      const warnings = validateIntentDocSections(sections);
      const contentHash = computeIntentContentHash(raw);
      const sectionRecord: Record<string, string> = {};
      if (sections.why !== undefined) { sectionRecord.why = sections.why; }
      if (sections.desiredOutcome !== undefined) { sectionRecord.desiredOutcome = sections.desiredOutcome; }
      if (sections.nonNegotiables !== undefined) { sectionRecord.nonNegotiables = sections.nonNegotiables; }
      if (sections.stopEscalation !== undefined) { sectionRecord.stopEscalation = sections.stopEscalation; }
      if (sections.currentStrategicFocus !== undefined) { sectionRecord.currentStrategicFocus = sections.currentStrategicFocus; }

      // PRI-1234 / SPEC §12.2 + §7: content readiness comes from Core's
      // shared deterministic classification — the console NEVER re-implements
      // template detection. A template question is never Owner intent.
      const analyses = analyzeIntentDocSections(sections, lang);
      const docState = deriveIntentDocState(analyses);
      const contentReadiness: IntentContentReadiness =
        docState === 'configured' ? 'configured'
        : docState === 'partially_configured' ? 'incomplete'
        : 'template_only';
      const usableSectionCount = analyses.filter((a) => a.state === 'authored').length;
      const sectionStates: IntentSectionStateDto = {};
      for (const analysis of analyses) {
        sectionStates[analysis.key] = analysis.state;
      }

      const previewText = usableSectionCount > 0
        ? buildIntentFrictionBlock({ rawIntentMd: raw, lang })
        : '';

      return {
        ok: true,
        found: true,
        flagEnabled: true,
        contentReadiness,
        usableSectionCount,
        totalSectionCount: INTENT_SECTION_KEYS.length,
        sectionStates,
        warnings,
        path: filePath,
        contentHash,
        lastEditedAt: new Date(read.mtimeMs).toISOString(),
        sections: sectionRecord,
        workspaceName,
        telemetry,
        injectionPreview: {
          text: previewText,
          estimatedTokens: Math.ceil(previewText.length / 4),
          effectiveLang: lang,
          effectiveFile,
          runtimeEffectiveFile,
          observedHosts,
        },
        slowLayerCooldown: await this.computeSlowLayerCooldown(lang, contentHash),
        rulehostEscalationCandidates: this.listRulehostEscalationCandidates(lang, contentHash, sections),
      };
    } catch (err) {
      console.error(`[IntentPageModel] failed to read ${getIntentFilename(lang)}:`, err);
      return {
        ok: false,
        found: false,
        flagEnabled: true,
        contentReadiness: 'template_only',
        usableSectionCount: 0,
        totalSectionCount: INTENT_SECTION_KEYS.length,
        warnings: [],
        reason: 'read_error',
        nextAction: `Check filesystem permissions for .principles/${getIntentFilename(lang)}.`,
        workspaceName,
        telemetry,
        injectionPreview: emptyPreview,
      };
    }
  }

  async getRawContent(lang: IntentLang): Promise<IntentRawContentResult> {
    const filePath = path.join(this.workspaceDir, INTENT_DIR, getIntentFilename(lang));

    try {
      let read: ReturnType<typeof readIntentFileBounded>;
      try {
        read = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        return {
          ok: false,
          reason: 'not_found',
          nextAction: `${getIntentFilename(lang)} does not exist. Create it first using POST /api/intent/init.`,
        };
      }
      if ('oversized' in read) {
        return {
          ok: false,
          reason: 'oversized',
          nextAction: `${getIntentFilename(lang)} exceeds ${INTENT_MAX_BYTES} bytes (${read.oversized} bytes). Reduce content before opening the editor.`,
        };
      }

      return { ok: true, content: read.raw, path: filePath };
    } catch (err) {
      const message = errorMessage(err);
      console.error(`[IntentPageModel] failed to read raw ${getIntentFilename(lang)}:`, err);
      return {
        ok: false,
        reason: 'read_error',
        nextAction: `Could not read ${getIntentFilename(lang)}: ${message}. Check filesystem permissions.`,
      };
    }
  }

  async createTemplate(force: boolean, lang: IntentLang): Promise<IntentInitResult> {
    const dirPath = path.join(this.workspaceDir, INTENT_DIR);
    const filePath = path.join(dirPath, getIntentFilename(lang));

    try {
      fs.mkdirSync(dirPath, { recursive: true });

      const templateContent = createIntentTemplate(lang);
      // Exclusive create ('wx') when force is off: the create itself decides
      // whether the file already exists, so no path check can be raced.
      let fd: number;
      try {
        fd = fs.openSync(filePath, force ? 'w' : 'wx');
      } catch (err) {
        if (!force && isEexists(err)) {
          return {
            ok: true,
            created: false,
            path: filePath,
            reason: 'already_exists',
            nextAction: 'Use force=true to overwrite, or edit the existing file instead.',
          };
        }
        throw err;
      }
      try {
        fs.writeFileSync(fd, templateContent, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      recordVersion({ workspaceDir: this.workspaceDir, lang, content: templateContent, reason: 'init' });
      return {
        ok: true,
        created: true,
        path: filePath,
      };
    } catch (err) {
      console.error(`[IntentPageModel] failed to create ${getIntentFilename(lang)}:`, err);
      return {
        ok: false,
        created: false,
        reason: 'write_error',
        nextAction: 'Check filesystem permissions for .principles/ directory.',
      };
    }
  }

  async saveContent(
    content: unknown,
    lang: IntentLang,
    hashOrOptions?: string | { expectedContentHash?: string; confirmCooldownOverride?: boolean; reason?: string },
  ): Promise<IntentSaveResult> {
    const expectedContentHash = typeof hashOrOptions === 'string'
      ? hashOrOptions
      : hashOrOptions?.expectedContentHash;
    const options = typeof hashOrOptions === 'object' && hashOrOptions !== null
      ? hashOrOptions
      : undefined;
    if (typeof content !== 'string') {
      return {
        ok: false,
        saved: false,
        reason: 'invalid_content',
        nextAction: 'Content must be a string.',
      };
    }

    if (content.length === 0) {
      return {
        ok: false,
        saved: false,
        reason: 'empty_content',
        nextAction: 'Content cannot be empty.',
      };
    }

    const byteLength = Buffer.byteLength(content, 'utf8');
    if (byteLength > INTENT_MAX_BYTES) {
      return {
        ok: false,
        saved: false,
        reason: 'oversized',
        nextAction: `Content exceeds ${INTENT_MAX_BYTES} bytes (${byteLength} bytes). Reduce content.`,
      };
    }

    const dirPath = path.join(this.workspaceDir, INTENT_DIR);
    const filePath = path.join(dirPath, getIntentFilename(lang));

    try {
      let existingRaw: string | undefined;
      if (typeof expectedContentHash === 'string' && expectedContentHash.length > 0) {
        try {
          const existing = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
          if (!('raw' in existing) || computeIntentContentHash(existing.raw) !== expectedContentHash) {
            return {
              ok: false,
              saved: false,
              reason: 'content_hash_mismatch',
              nextAction: 'Reload the latest intent document before saving.',
            };
          }
          existingRaw = existing.raw;
        } catch (err) {
          if (isNotFound(err)) {
            return {
              ok: false,
              saved: false,
              reason: 'content_hash_mismatch',
              nextAction: 'Reload the latest intent document before saving.',
            };
          }
          throw err;
        }
      } else {
        try {
          const existing = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
          if ('raw' in existing) existingRaw = existing.raw;
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }

      // Guardrail 4: soft friction when editing Slow Charter sections within 7 days.
      if (existingRaw !== undefined && options?.confirmCooldownOverride !== true) {
        const changedSlow = hasSlowLayerChange(existingRaw, content);
        if (changedSlow.length > 0) {
          const cooldown = await this.computeSlowLayerCooldown(lang, computeIntentContentHash(existingRaw));
          if (cooldown.active) {
            return {
              ok: false,
              saved: false,
              reason: 'slow_layer_cooldown_active',
              cooldown,
              nextAction: `Core charter/redlines were edited ${cooldown.daysAgo ?? 0} day(s) ago. Re-submit with confirmCooldownOverride: true to confirm.`,
            };
          }
        }
      }

      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }

      atomicWriteFileSync(filePath, content);

      const sections = parseIntentDocSections(content);
      const warnings = validateIntentDocSections(sections);
      const contentHash = computeIntentContentHash(content);
      const stat = fs.statSync(filePath);

      // PRI-1234 / SPEC §12.1: project the SAME readiness fields as the
      // summary onto the save response (single Core classification source).
      const analyses = analyzeIntentDocSections(sections, lang);
      const docState = deriveIntentDocState(analyses);
      const contentReadiness: IntentContentReadiness =
        docState === 'configured' ? 'configured'
        : docState === 'partially_configured' ? 'incomplete'
        : 'template_only';
      const sectionStates: IntentSectionStateDto = {};
      for (const analysis of analyses) {
        sectionStates[analysis.key] = analysis.state;
      }

      await recordVersion({
        workspaceDir: this.workspaceDir,
        lang,
        content,
        reason: options?.reason?.trim() || 'save',
      });

      return {
        ok: true,
        saved: true,
        path: filePath,
        contentHash,
        lastEditedAt: stat.mtime.toISOString(),
        warnings,
        contentReadiness,
        usableSectionCount: analyses.filter((a) => a.state === 'authored').length,
        totalSectionCount: INTENT_SECTION_KEYS.length,
        sectionStates,
      };
    } catch (err) {
      console.error(`[IntentPageModel] failed to save ${getIntentFilename(lang)}:`, err);
      return {
        ok: false,
        saved: false,
        reason: 'write_error',
        nextAction: `Check filesystem permissions for .principles/${getIntentFilename(lang)}.`,
      };
    }
  }

  async getVersions(lang: IntentLang): Promise<IntentVersionResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return {
        ok: false,
        reason: 'state_db_not_found',
        nextAction: 'Run a PD command that creates state.db first (e.g. pd pain list).',
      };
    }

    try {
      const connection = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      try {
        const store = new SqliteIntentDocVersionStore(connection);
        const versions = await store.listVersions(lang);
        return { ok: true, versions };
      } finally {
        try { connection.close(); } catch { /* best-effort */ }
      }
    } catch (err) {
      const message = errorMessage(err);
      console.error(`[IntentPageModel] failed to list versions:`, err);
      return {
        ok: false,
        reason: 'read_error',
        nextAction: `Could not read version history: ${message}`,
      };
    }
  }

  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.2 Guardrail 4 — pairwise Slow-Layer cooldown. */
  async computeSlowLayerCooldown(
    lang: IntentLang,
    currentDiskHash?: string,
    now: Date = new Date(),
  ): Promise<SlowLayerCooldownSummary> {
    const empty: SlowLayerCooldownSummary = {
      active: false,
      changedSections: [],
      externalDiskDrift: false,
    };
    if (!stateDbExists(this.workspaceDir)) return empty;

    let connection: SqliteConnection | undefined;
    try {
      connection = new SqliteConnection({
        workspaceDir: this.workspaceDir,
        readonly: true,
        busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
      });
      const store = new SqliteIntentDocVersionStore(connection);
      const versions = await store.listVersions(lang, 50);
      if (versions.length === 0) return empty;

      const [latest] = versions;
      if (!latest) return empty;
      const externalDiskDrift =
        typeof currentDiskHash === 'string'
        && currentDiskHash.length > 0
        && latest.contentHash !== currentDiskHash;

      const cutoffMs = now.getTime() - SLOW_LAYER_COOLDOWN_DAYS * 86_400_000;
      for (let i = 0; i < versions.length - 1; i += 1) {
        const curr = versions[i];
        const prev = versions[i + 1];
        if (!curr || !prev) continue;
        if (curr.reason === 'init') continue;
        const currMs = Date.parse(curr.createdAt);
        if (!Number.isFinite(currMs) || currMs < cutoffMs) break;
        const changedSlow = hasSlowLayerChange(prev.contentSnapshot, curr.contentSnapshot);
        if (changedSlow.length > 0) {
          const daysAgo = Math.max(0, Math.floor((now.getTime() - currMs) / 86_400_000));
          return {
            active: true,
            lastEditedAt: curr.createdAt,
            daysAgo,
            changedSections: changedSlow,
            diffSummary: changedSlow.join(', '),
            externalDiskDrift,
          };
        }
      }
      return { ...empty, externalDiskDrift };
    } catch (err) {
      console.warn(`[IntentPageModel] failed to compute slow-layer cooldown: ${String(err).slice(0, 200)}`);
      return empty;
    } finally {
      try { connection?.close(); } catch { /* best-effort */ }
    }
  }

  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 — per-sectionKey 7-day drifted count >= 2. */
  listRulehostEscalationCandidates(
    _lang: IntentLang,
    currentContentHash: string,
    sections: IntentDocSections,
  ): RulehostEscalationCandidate[] {
    const trajectoryPath = resolveTrajectoryDbPath(this.workspaceDir);
    if (!fs.existsSync(trajectoryPath)) return [];
    let db: ReturnType<typeof openSqliteDatabase> | undefined;
    try {
      db = openSqliteDatabase(trajectoryPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      const exists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_audit_intent_verdicts'")
        .get();
      if (!exists) return [];
      const cutoffIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const rows: unknown[] = db
        .prepare(
          `SELECT idempotency_key, section_keys_json
           FROM idle_audit_intent_verdicts
           WHERE verdict = 'drifted' AND audited_at >= ?
           ORDER BY audited_at DESC`,
        )
        .all(cutoffIso);
      const idsByKey: Record<'nonNegotiables' | 'stopEscalation', string[]> = {
        nonNegotiables: [],
        stopEscalation: [],
      };
      for (const raw of rows) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        if (typeof rec.idempotency_key !== 'string' || typeof rec.section_keys_json !== 'string') continue;
        try {
          const parsedKeys: unknown = JSON.parse(rec.section_keys_json);
          if (!Array.isArray(parsedKeys)) continue;
          if (parsedKeys.includes('nonNegotiables')) idsByKey.nonNegotiables.push(rec.idempotency_key);
          if (parsedKeys.includes('stopEscalation')) idsByKey.stopEscalation.push(rec.idempotency_key);
        } catch {
          // skip invalid JSON
        }
      }
      const candidates: RulehostEscalationCandidate[] = [];
      for (const sectionKey of ['nonNegotiables', 'stopEscalation'] as const) {
        const verdictIds = idsByKey[sectionKey];
        if (verdictIds.length < 2) continue;
        const idemKey = `intent_rulehost:${sectionKey}:${currentContentHash}`;
        if (taskExistsForEscalation(this.workspaceDir, idemKey) !== null) continue;
        const excerpt = (sections[sectionKey] ?? '').trim().slice(0, 400);
        candidates.push({
          sectionKey,
          driftedCount: verdictIds.length,
          intentDocHash: currentContentHash,
          excerpt,
          driftedVerdictIds: verdictIds.slice(0, 10),
        });
      }
      return candidates;
    } catch (err) {
      console.warn(`[IntentPageModel] failed to list RuleHost escalation candidates: ${String(err).slice(0, 200)}`);
      return [];
    } finally {
      safeCloseSqliteDatabase(db);
    }
  }

  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.1 — draft-assisted authoring (never writes disk). */
  async generateDraft(
    lang: IntentLang,
    includeRecentPainDays = 30,
    options?: {
      adapter?: Pick<PDRuntimeAdapter, 'startRun' | 'pollRun' | 'fetchOutput'>;
      timeoutMs?: number;
    },
  ): Promise<IntentDraftResult> {
    const lockKey = path.resolve(this.workspaceDir);
    if (DRAFT_IN_FLIGHT.has(lockKey)) {
      return {
        ok: false,
        reason: 'draft_in_flight',
        nextAction: 'Wait for the current intent draft generation request to finish.',
      };
    }
    DRAFT_IN_FLIGHT.add(lockKey);
    const days = Math.max(1, Math.min(30, Math.trunc(includeRecentPainDays)));
    let principles: string[] = [];
    let pains: string[] = [];
    try {
      const auth = createConsentLedgerSourceMaterialAuthorization(this.workspaceDir);
      const hosts = ['openclaw', 'codex', 'workbuddy'] as const;
      const authorizedHosts = new Set<string>(
        hosts.filter((host) => auth.isHostSourceMaterialAuthorized(host).authorized),
      );
      principles = readActivePrinciplesForDraft(this.workspaceDir)
        .map((p) => redactTelemetryString(p));
      pains = readRecentPainsForDraft(this.workspaceDir, days, authorizedHosts)
        .map((p) => redactTelemetryString(p));
      const warnings: string[] = [];

      if (authorizedHosts.size === 0 && !options?.adapter) {
        warnings.push('consent_not_granted');
        return {
          ok: true,
          sections: buildDeterministicDraftFallback({ lang, principles, pains: [] }),
          source: 'template_fallback',
          usedActivePrincipleCount: principles.length,
          usedPainSummaryCount: 0,
          warnings,
        };
      }

      const timeoutMs = Math.max(1_000, Math.min(DRAFT_LLM_TIMEOUT_MS, options?.timeoutMs ?? DRAFT_LLM_TIMEOUT_MS));
      let adapter = options?.adapter;
      if (!adapter) {
        const resolved = createSignalClassifierForWorkspace(this.workspaceDir, { timeoutMs });
        if (!resolved.ok) {
          warnings.push(resolved.readiness === 'needs_setup' ? 'llm_needs_setup' : 'llm_unavailable');
          return {
            ok: true,
            sections: buildDeterministicDraftFallback({ lang, principles, pains }),
            source: 'template_fallback',
            usedActivePrincipleCount: principles.length,
            usedPainSummaryCount: pains.length,
            warnings,
          };
        }
        const { profile } = resolved;
        adapter = new PiAiRuntimeAdapter({
          provider: profile.provider,
          model: profile.model,
          apiKeyEnv: profile.apiKeyEnv,
          timeoutMs,
          maxTokens: Math.min(profile.maxTokens ?? 1_600, 1_600),
          baseUrl: profile.baseUrl,
          workspace: this.workspaceDir,
          outputPathStrategy: 'json_mode_first',
          maxRepairAttempts: 1,
        });
      }

      const rawPrompt = JSON.stringify({
        task: lang === 'en'
          ? 'Draft a concise 5-section INTENT.en.md in JSON with keys: why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus.'
          : '用中文生成简洁的 5 段 INTENT.zh-CN.md 草稿 JSON，字段为：why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus。',
        activePrinciples: principles,
        recentPains: pains,
      }).slice(0, DRAFT_PROMPT_MAX_CHARS);

      const handle = await adapter.startRun({
        agentSpec: { agentId: 'intent-drafter', schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
        inputPayload: { prompt: rawPrompt },
        contextItems: [],
        timeoutMs,
        maxTokens: 1_600,
        systemPrompt: 'Return exactly one JSON object with keys: why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus.',
      });
      const deadline = Date.now() + timeoutMs;
      let polled = await adapter.pollRun(handle.runId);
      while (polled.status === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        polled = await adapter.pollRun(handle.runId);
      }
      if (polled.status !== 'succeeded') {
        warnings.push(polled.status === 'running' ? 'llm_timeout' : 'llm_failed');
        return {
          ok: true,
          sections: buildDeterministicDraftFallback({ lang, principles, pains }),
          source: 'template_fallback',
          usedActivePrincipleCount: principles.length,
          usedPainSummaryCount: pains.length,
          warnings,
        };
      }
      const output = await adapter.fetchOutput(handle.runId);
      const parsedSections = parseDraftJsonResponse(output?.payload);
      if (!parsedSections) {
        warnings.push('llm_invalid_output');
        return {
          ok: true,
          sections: buildDeterministicDraftFallback({ lang, principles, pains }),
          source: 'template_fallback',
          usedActivePrincipleCount: principles.length,
          usedPainSummaryCount: pains.length,
          warnings,
        };
      }
      return {
        ok: true,
        sections: parsedSections,
        source: 'llm',
        usedActivePrincipleCount: principles.length,
        usedPainSummaryCount: pains.length,
        warnings,
      };
    } catch (err) {
      console.warn(`[IntentPageModel] draft generation failed (fallback): ${String(err).slice(0, 200)}`);
      return {
        ok: true,
        sections: buildDeterministicDraftFallback({ lang, principles, pains }),
        source: 'template_fallback',
        usedActivePrincipleCount: principles.length,
        usedPainSummaryCount: pains.length,
        warnings: ['llm_error'],
      };
    } finally {
      DRAFT_IN_FLIGHT.delete(lockKey);
    }
  }

  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.2 — list pending proposals + cooldown state. */
  async getProposals(lang: IntentLang): Promise<IntentProposalsListResult> {
    const filePath = path.join(this.workspaceDir, INTENT_DIR, getIntentFilename(lang));
    let currentHash: string | undefined;
    try {
      const read = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
      if ('raw' in read) currentHash = computeIntentContentHash(read.raw);
    } catch {
      currentHash = undefined;
    }
    const slowLayerCooldown = await this.computeSlowLayerCooldown(lang, currentHash);
    const proposals = listPendingIntentProposals(this.workspaceDir, lang);
    return { ok: true, proposals, slowLayerCooldown };
  }

  dismissProposal(proposalId: string): IntentProposalActionResult {
    const lookup = lookupIntentProposalById(this.workspaceDir, proposalId);
    if (!lookup.ok) {
      return {
        ok: false,
        proposalId,
        reason: 'storage_error',
        nextAction: 'Retry after checking trajectory.db availability.',
      };
    }
    if (!lookup.proposal) {
      return {
        ok: false,
        proposalId,
        reason: 'proposal_not_found',
        nextAction: 'Reload the proposals list.',
      };
    }
    const updated = markIntentProposalDismissed(this.workspaceDir, proposalId);
    if (!updated) {
      return {
        ok: false,
        proposalId,
        reason: 'proposal_not_pending',
        nextAction: 'This proposal has already been resolved.',
      };
    }
    return { ok: true, proposalId, status: 'dismissed_one_off' };
  }

  async applyProposal(args: {
    proposalId: string;
    lang: IntentLang;
    reason?: string;
    expectedContentHash?: string;
    confirmCooldownOverride?: boolean;
  }): Promise<IntentProposalActionResult> {
    const lookup = lookupIntentProposalById(this.workspaceDir, args.proposalId);
    if (!lookup.ok) {
      return {
        ok: false,
        proposalId: args.proposalId,
        reason: 'storage_error',
        nextAction: 'Retry after checking trajectory.db availability.',
      };
    }
    const { proposal } = lookup;
    if (!proposal) {
      return {
        ok: false,
        proposalId: args.proposalId,
        reason: 'proposal_not_found',
        nextAction: 'Reload the proposals list.',
      };
    }
    if (proposal.status !== 'pending') {
      return {
        ok: false,
        proposalId: args.proposalId,
        reason: 'proposal_not_pending',
        nextAction: 'This proposal has already been resolved.',
      };
    }
    const trimmedReason = args.reason?.trim() ?? '';
    if (proposal.layer === 'slow_charter' && trimmedReason.length === 0) {
      return {
        ok: false,
        proposalId: args.proposalId,
        reason: 'missing_reason',
        nextAction: 'Provide a non-empty reason when applying a Slow Charter proposal.',
      };
    }

    const dirPath = path.join(this.workspaceDir, INTENT_DIR);
    const filePath = path.join(dirPath, getIntentFilename(args.lang));
    let currentRaw = createIntentTemplate(args.lang);
    let currentExists = false;
    try {
      const read = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
      if ('raw' in read) {
        currentRaw = read.raw;
        currentExists = true;
      }
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }

    if (typeof args.expectedContentHash === 'string' && args.expectedContentHash.length > 0) {
      if (!currentExists || computeIntentContentHash(currentRaw) !== args.expectedContentHash) {
        return {
          ok: false,
          proposalId: args.proposalId,
          reason: 'content_hash_mismatch',
          nextAction: 'Reload the latest intent document before applying this proposal.',
        };
      }
    }

    if (proposal.layer === 'slow_charter' && args.confirmCooldownOverride !== true) {
      const currentHash = currentExists ? computeIntentContentHash(currentRaw) : undefined;
      const cooldown = await this.computeSlowLayerCooldown(args.lang, currentHash);
      if (cooldown.active) {
        return {
          ok: false,
          proposalId: args.proposalId,
          reason: 'slow_layer_cooldown_active',
          cooldown,
          nextAction: `Core charter/redlines were edited ${cooldown.daysAgo ?? 0} day(s) ago. Re-submit with confirmCooldownOverride: true to confirm.`,
        };
      }
    }

    const mergedSections = parseIntentDocSections(currentRaw);
    mergedSections[proposal.sectionKey] = proposal.proposedText;
    const nextContent = assembleIntentDoc(mergedSections);
    const nextBytes = Buffer.byteLength(nextContent, 'utf8');
    if (nextBytes > INTENT_MAX_BYTES) {
      return {
        ok: false,
        proposalId: args.proposalId,
        reason: 'oversized',
        nextAction: `Merged intent exceeds ${INTENT_MAX_BYTES} bytes (${nextBytes} bytes). Reduce content before applying.`,
      };
    }

    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    atomicWriteFileSync(filePath, nextContent);
    const savedVersion = await recordVersion({
      workspaceDir: this.workspaceDir,
      lang: args.lang,
      content: nextContent,
      reason: trimmedReason || `apply_proposal:${proposal.proposalId}`,
    });
    const versionId = savedVersion?.id ?? `local-${Date.now()}`;
    const marked = markIntentProposalApplied({
      workspaceDir: this.workspaceDir,
      proposalId: proposal.proposalId,
      appliedVersionId: versionId,
    });
    if (!marked) {
      console.warn(`[IntentPageModel] proposal ${proposal.proposalId} was written to disk but could not be marked applied`);
    }
    return {
      ok: true,
      proposalId: proposal.proposalId,
      status: 'applied',
      versionId,
      contentHash: computeIntentContentHash(nextContent),
    };
  }

  async rollbackVersion(args: {
    versionId: string;
    lang: IntentLang;
    expectedContentHash?: string;
  }): Promise<IntentSaveResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return {
        ok: false,
        saved: false,
        reason: 'version_not_found',
        nextAction: 'No version history exists for this workspace.',
      };
    }
    let version: IntentDocVersion | null;
    const connection = new SqliteConnection({
      workspaceDir: this.workspaceDir,
      readonly: true,
      busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
    });
    try {
      const store = new SqliteIntentDocVersionStore(connection);
      version = await store.getVersion(args.versionId);
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
    if (!version) {
      return {
        ok: false,
        saved: false,
        reason: 'version_not_found',
        nextAction: 'Reload version history and select a valid version id.',
      };
    }
    return this.saveContent(version.contentSnapshot, args.lang, {
      ...(args.expectedContentHash !== undefined ? { expectedContentHash: args.expectedContentHash } : {}),
      confirmCooldownOverride: true,
      reason: `rollback:${args.versionId}`,
    });
  }

  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.2 — seed governed RuleHost escalation task. */
  async escalateToRulehost(args: {
    sectionKey: 'nonNegotiables' | 'stopEscalation';
    lang: IntentLang;
    excerpt: string;
    driftedVerdictIds?: readonly string[];
  }): Promise<IntentEscalateRulehostResult> {
    const trimmedExcerpt = args.excerpt.trim();
    if (trimmedExcerpt.length === 0) {
      return {
        ok: false,
        enqueued: false,
        reason: 'empty_excerpt',
        nextAction: 'Provide a non-empty excerpt describing the rule to escalate.',
      };
    }
    let capEnabled: boolean;
    try {
      capEnabled = loadFeatureFlagFromConfig(this.workspaceDir, 'code_rule_capability').enabled;
    } catch (err) {
      console.warn(`[IntentPageModel] failed to read code_rule_capability flag: ${String(err).slice(0, 200)}`);
      capEnabled = false;
    }
    if (!capEnabled) {
      return {
        ok: false,
        enqueued: false,
        reason: 'code_rule_capability_disabled',
        nextAction: 'Enable features.code_rule_capability in .pd/config.yaml before escalating to a hard rule.',
      };
    }
    if (!stateDbExists(this.workspaceDir)) {
      return {
        ok: false,
        enqueued: false,
        reason: 'state_db_not_found',
        nextAction: 'Initialize workspace state.db before escalating to RuleHost.',
      };
    }

    const filePath = path.join(this.workspaceDir, INTENT_DIR, getIntentFilename(args.lang));
    let intentDocHash = 'unknown';
    try {
      const read = readIntentFileBounded(filePath, INTENT_MAX_BYTES);
      if ('raw' in read) intentDocHash = computeIntentContentHash(read.raw);
    } catch (err) {
      console.warn(`[IntentPageModel] failed to hash intent doc for escalation: ${String(err).slice(0, 200)}`);
    }

    const idemKey = `intent_rulehost:${args.sectionKey}:${intentDocHash}`;
    const existingActiveTaskId = taskExistsForEscalation(this.workspaceDir, idemKey);
    if (existingActiveTaskId !== null) {
      return {
        ok: true,
        enqueued: false,
        taskId: existingActiveTaskId,
        reason: 'already_enqueued',
      };
    }

    const baseTaskHash = crypto.createHash('sha256').update(idemKey).digest('hex').slice(0, 24);
    const manager = new RuntimeStateManager({ workspaceDir: this.workspaceDir, bootstrapIfMissing: false });
    try {
      await manager.initialize();
      const outcome = await manager.withWriteTransaction(async () => {
        const allForKey = await manager.listTasks({ taskKind: 'diagnostician', limit: 200 });
        const matching = allForKey.filter((t) => t.inputRef === idemKey);
        const active = matching.find((t) => t.status !== 'failed');
        if (active) {
          return { enqueued: false as const, taskId: active.taskId };
        }
        const taskId = matching.length === 0
          ? `intent_rh_${baseTaskHash}`
          : `intent_rh_${baseTaskHash}_${matching.length + 1}`;
        const baseDiagnostic = JSON.parse(
          createPITaskDiagnosticJson({
            dependencyTaskIds: [],
            channel: 'code_tool_hook',
            timeoutMs: 300_000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
          }),
        ) as Record<string, unknown>;
        const diagnosticJson = JSON.stringify({
          ...baseDiagnostic,
          targetChannel: 'code_tool_hook',
          source: 'intent_drift_escalation',
          sectionKey: args.sectionKey,
          intentDocHash,
          excerpt: trimmedExcerpt.slice(0, 600),
          driftedVerdictIds: [...new Set(args.driftedVerdictIds ?? [])].slice(0, 20),
        });
        await manager.createTask({
          taskId,
          taskKind: 'diagnostician',
          inputRef: idemKey,
          status: 'pending',
          attemptCount: 0,
          maxAttempts: 3,
          diagnosticJson,
        });
        return { enqueued: true as const, taskId };
      });
      if (!outcome.enqueued) {
        return {
          ok: true,
          enqueued: false,
          taskId: outcome.taskId,
          reason: 'already_enqueued',
        };
      }
      recordEscalationPainAnchor({
        workspaceDir: this.workspaceDir,
        idemKey,
        sectionKey: args.sectionKey,
        excerpt: trimmedExcerpt,
        taskId: outcome.taskId,
      });
      return { ok: true, enqueued: true, taskId: outcome.taskId };
    } catch (err) {
      return {
        ok: false,
        enqueued: false,
        reason: 'state_db_error',
        nextAction: `Could not enqueue escalation task: ${errorMessage(err)}`,
      };
    } finally {
      await manager.close().catch(() => undefined);
    }
  }
}
