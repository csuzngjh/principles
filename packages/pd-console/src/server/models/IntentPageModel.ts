import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  INTENT_MAX_BYTES,
  assembleIntentDoc,
  buildIntentFrictionBlock,
  computeVersionDiff,
  getIntentFilename,
  createIntentTemplate,
  isRecord,
  parseIntentDocSections,
  analyzeIntentDocSections,
  deriveIntentDocState,
  computeIntentContentHash,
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
  listPendingIntentProposals,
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
import {
  generateIntentDraftForWorkspace,
  type IntentDraftResult,
} from './intent-draft-service.js';
import {
  escalateIntentToRulehostForWorkspace,
  listRulehostEscalationCandidatesForWorkspace,
  type IntentEscalateRulehostResult,
  type RulehostEscalationCandidate,
} from './intent-escalation-service.js';

export type {
  IntentDraftResult,
  IntentEscalateRulehostResult,
  RulehostEscalationCandidate,
};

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

export interface IntentProposalsListResult {
  ok: boolean;
  proposals: IntentProposalRecord[];
  slowLayerCooldown: SlowLayerCooldownSummary;
}

export type IntentProposalMergeMode = 'append' | 'replace';

const LIST_STYLE_INTENT_SECTIONS = new Set<keyof IntentDocSections>([
  'nonNegotiables',
  'stopEscalation',
]);

function formatAppendedIntentItem(text: string): string {
  const trimmed = text.trim();
  if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) return trimmed;
  return `- ${trimmed}`;
}

export interface IntentProposalActionResult {
  ok: boolean;
  proposalId: string;
  status?: IntentProposalRecord['status'];
  mergeMode?: IntentProposalMergeMode;
  versionId?: string;
  contentHash?: string;
  cooldown?: SlowLayerCooldownSummary;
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

function hasSlowLayerChange(oldContent: string, newContent: string): string[] {
  return computeVersionDiff(oldContent, newContent)
    .filter((d) => d.changed && SLOW_LAYER_SET.has(d.section))
    .map((d) => d.section);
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
          if (!isRecord(rawRow)) continue;
          const count = typeof rawRow.cnt === 'number' && Number.isFinite(rawRow.cnt) ? rawRow.cnt : 0;
          if (rawRow.verdict === 'aligned') auditAligned = count;
          else if (rawRow.verdict === 'drifted') auditDrifted = count;
          else if (rawRow.verdict === 'not_applicable') auditNotApplicable = count;
          else if (rawRow.verdict === 'uncertain') auditUncertain = count;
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

      let rulehostEscalationCandidates: RulehostEscalationCandidate[] = [];
      try { rulehostEscalationCandidates = this.listRulehostEscalationCandidates(lang, contentHash, sections); }
      catch (error) {
        // Preserve a trustworthy manual intent source even when its audit/task
        // evidence cannot be read. The write path independently rechecks state.
        telemetry.auditStatus = 'degraded';
        console.error('[IntentPageModel] intent escalation evidence unavailable:', String(error).slice(0,200));
      }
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
          estimatedTokens: Math.ceil(Buffer.byteLength(previewText, 'utf8') / 4),
          effectiveLang: lang,
          effectiveFile,
          runtimeEffectiveFile,
          observedHosts,
        },
        slowLayerCooldown: await this.computeSlowLayerCooldown(lang, contentHash),
        rulehostEscalationCandidates,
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
    lang: IntentLang,
    currentContentHash: string,
    sections: IntentDocSections,
  ): RulehostEscalationCandidate[] {
    return listRulehostEscalationCandidatesForWorkspace({
      workspaceDir: this.workspaceDir,
      lang,
      currentContentHash,
      sections,
    });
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
    return generateIntentDraftForWorkspace({
      workspaceDir: this.workspaceDir,
      lang,
      includeRecentPainDays,
      ...(options?.adapter !== undefined ? { adapter: options.adapter } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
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
    mergeMode?: IntentProposalMergeMode;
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
    const analyses = analyzeIntentDocSections(mergedSections, args.lang);
    const existingAnalysis = analyses.find((a) => a.key === proposal.sectionKey);
    const existingValue = (mergedSections[proposal.sectionKey] ?? '').trim();
    const hasAuthoredExisting = existingAnalysis?.state === 'authored' && existingValue.length > 0;
    const effectiveMergeMode: IntentProposalMergeMode =
      args.mergeMode ?? (LIST_STYLE_INTENT_SECTIONS.has(proposal.sectionKey) && hasAuthoredExisting ? 'append' : 'replace');
    mergedSections[proposal.sectionKey] =
      effectiveMergeMode === 'append' && hasAuthoredExisting
        ? `${existingValue}\n${formatAppendedIntentItem(proposal.proposedText)}`
        : proposal.proposedText;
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
      mergeMode: effectiveMergeMode,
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
    sectionKey: 'nonNegotiables' | 'stopEscalation'; lang: IntentLang; excerpt: string;
    mode: 'manual' | 'audit'; expectedContentHash: string; ownerStatement?: string;
    driftedVerdictIds?: readonly string[];
  }): Promise<IntentEscalateRulehostResult> {
    return escalateIntentToRulehostForWorkspace({
      workspaceDir: this.workspaceDir, sectionKey: args.sectionKey, lang: args.lang, mode: args.mode,
      intentDocHash: args.expectedContentHash, excerpt: args.excerpt,
      ...(args.ownerStatement !== undefined ? { ownerStatement: args.ownerStatement } : {}),
      ...(args.driftedVerdictIds !== undefined ? { driftedVerdictIds: args.driftedVerdictIds } : {}),
    });
  }
}
