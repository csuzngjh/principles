/**
 * PRI-1229 / SPEC-PD-INTENT-UNIFICATION-001 §9.3 — neutral host IntentDocReader.
 *
 * A host-neutral adapter implementing Core's `IntentDocReader` port for the
 * production entry points that live outside the OpenClaw plugin: PD CLI
 * (pain record / diagnose / pain retry) and host-runtime governance admission.
 *
 * Why a separate thin adapter instead of sharing the plugin's
 * `safeReadIntentDoc()` (SPEC §9.3 rule 4): the plugin package is a
 * host-specific delivery unit (ClawHub tarball) and must never become a
 * dependency of pd-cli or host-runtime — that would invert the dependency
 * direction. All BUSINESS logic stays in Core and is shared by every entry
 * point (no second copy):
 *   - content hash:   `computeIntentContentHash(raw)`
 *   - path naming:    `getIntentFilename(lang)`
 * This module only performs the file read and maps it onto the Core port
 * result — the same responsibility split as the plugin-side adapter.
 *
 * Contract (SPEC §12 / §13.1, mirroring the plugin reader):
 *   - INTENT.md reading is always enabled; missing file returns `not_found`.
 *   - 32KB cap enforced on the actually-read bytes (single open descriptor:
 *     no stat-then-read TOCTOU; the fixed buffer also bounds a file that
 *     grows while being read).
 *   - `not_found` / `oversized` / `read_error` degrade with structured
 *     reason + nextAction. NEVER throws.
 *   - TTL + mtime cache keyed `${workspaceDir}:${lang}` — the same mechanism
 *     as the plugin reader (SPEC §12.1: 60s TTL, mtime verified).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  INTENT_MAX_BYTES,
  INTENT_INJECT_MAX_CHARS,
  analyzeIntentDocSections,
  buildIntentFrictionBlock,
  computeFeatureFlagsFromConfig,
  computeIntentContentHash,
  getIntentFilename,
  parseIntentDocSections,
  type EffectivePdConfig,
  type IntentDocReader,
  type IntentDocReadResult,
  type IntentDocReference,
  type IntentDocSections,
  type IntentLang,
} from '@principles/core/runtime';
import { escapeXml } from '@principles/core/prompt-builder';
import { loadFeatureFlagFromConfig } from './pd-config.js';

/** True when a filesystem call failed because the path does not exist. */
function isEnoent(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(err, 'code');
  return descriptor?.value === 'ENOENT';
}

const INTENT_DIR = '.principles';
const INTENT_CACHE_TTL_MS = 60_000; // 1 minute (SPEC §12.1, same as plugin reader)
/**
 * PR #2684 P1: how many times a single readIntentDoc() call may re-open the
 * file when the stability check fails (writer rewriting the file while we
 * read). Bounded, not a sleep-and-hope loop: after the budget is exhausted
 * the read degrades to the structured read_error result (rc-9) rather than
 * caching possibly-torn content.
 */
const INTENT_STABILITY_RETRIES = 2;

// ── Module-level cache (per workspace+lang) ──────────────────────────────────

/** Full identity of the file a cached reference was read from (bigint fstat). */
interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  /** Full ns precision — an in-place same-millisecond rewrite bumps these. */
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface CachedIntentDoc {
  reference: IntentDocReference;
  identity: FileIdentity;
  loadedAt: number;
}

const _intentDocCache = new Map<string, CachedIntentDoc>();

function identityOf(bigStat: fs.BigIntStats): FileIdentity {
  return {
    dev: bigStat.dev,
    ino: bigStat.ino,
    size: bigStat.size,
    // Full ns precision (CodeRabbit PR #2684 r2): truncating to milliseconds
    // would miss an in-place same-millisecond rewrite whose size is unchanged.
    mtimeNs: bigStat.mtimeNs,
    ctimeNs: bigStat.ctimeNs,
  };
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Reset the intent doc cache for test isolation (same semantics as the
 * plugin reader's resetIntentDocCacheForTest).
 */
export function resetHostIntentDocCacheForTest(workspaceDir?: string, lang?: IntentLang): void {
  if (workspaceDir === undefined) {
    _intentDocCache.clear();
    return;
  }
  if (lang !== undefined) {
    _intentDocCache.delete(`${workspaceDir}:${lang}`);
    return;
  }
  const prefix = `${workspaceDir}:`;
  for (const key of _intentDocCache.keys()) {
    if (key.startsWith(prefix)) _intentDocCache.delete(key);
  }
}

// ── Language resolution ───────────────────────────────────────────────────────

/**
 * Detect which language's INTENT file exists on disk (zh-CN first, then en,
 * default zh-CN) — the same resolution the OpenClaw plugin adapter applies.
 */
export function resolveHostIntentLang(workspaceDir: string): IntentLang {
  const zhPath = path.join(workspaceDir, INTENT_DIR, getIntentFilename('zh-CN'));
  if (fs.existsSync(zhPath)) return 'zh-CN';
  const enPath = path.join(workspaceDir, INTENT_DIR, getIntentFilename('en'));
  if (fs.existsSync(enPath)) return 'en';
  return 'zh-CN';
}

// ── Reader factory ────────────────────────────────────────────────────────────

export interface HostIntentDocReaderOptions {
  /** Absolute path to the workspace root the reader is bound to. */
  readonly workspaceDir: string;
  /** Optional effective PD config (retained on options for caller compatibility; INTENT reading is always enabled). */
  readonly effectiveConfig?: EffectivePdConfig | undefined;
  /** Explicit language binding. When omitted, resolved lazily per read. */
  readonly lang?: IntentLang;
  /** Optional logger for debug-level diagnostics. */
  readonly logger?: { debug?: (msg: string) => void; warn?: (msg: string) => void };
}

/**
 * Create an IntentDocReader bound to a specific workspace.
 *
 * Reads INTENT.md through the TTL+mtime cache (degrading cleanly to `not_found`
 * when absent).
 */
function isIntentEngineeringEnabled(
  workspaceDir: string,
  effectiveConfig?: EffectivePdConfig,
  logger?: { debug?: (msg: string) => void; warn?: (msg: string) => void },
): boolean {
  if (effectiveConfig !== undefined) {
    const flag = computeFeatureFlagsFromConfig(effectiveConfig).flags.intent_engineering;
    return flag === undefined ? true : flag.enabled;
  }
  try {
    return loadFeatureFlagFromConfig(workspaceDir, 'intent_engineering').enabled;
  } catch (error) {
    // Fail open to default ON if config is missing or unreadable, but emit a diagnostic.
    logger?.warn?.(`[PD:Intent] Failed to read features.intent_engineering from config; defaulting to enabled: ${String(error)}`);
    return true;
  }
}

export function createHostIntentDocReader(options: HostIntentDocReaderOptions): IntentDocReader {
  const { workspaceDir, logger } = options;
  const { lang: boundLang } = options;

  return {
    readIntentDoc(): IntentDocReadResult {
      const lang = boundLang ?? resolveHostIntentLang(workspaceDir);
      const cacheKey = `${workspaceDir}:${lang}`;
      // SPEC-PD-INTENT-ACTIVATION-V2-001 §4.1: check features.intent_engineering
      // BEFORE cache lookup so disabling the flag takes effect on the next turn.
      if (!isIntentEngineeringEnabled(workspaceDir, options.effectiveConfig, logger)) {
        _intentDocCache.delete(cacheKey);
        return {
          ok: false,
          found: false,
          flagEnabled: false,
          reason: 'flag_disabled',
          nextAction: 'Enable features.intent_engineering in .pd/config.yaml.',
        };
      }
      const filePath = path.resolve(workspaceDir, INTENT_DIR, getIntentFilename(lang));
      const now = Date.now();

      const cached = _intentDocCache.get(cacheKey);
      if (cached && (now - cached.loadedAt) < INTENT_CACHE_TTL_MS) {
        try {
          // PR #2684 P1: cache-hit validation checks FILE IDENTITY, not just
          // mtime — a same-length rewrite or an atomic replace that kept the
          // size would otherwise pass an mtime-only check on filesystems with
          // coarse timestamps. dev+ino+size+mtimeMs(+ctimeMs) must all match.
          const stat = fs.statSync(filePath, { bigint: true });
          if (sameIdentity(identityOf(stat), cached.identity)) {
            return { ok: true, found: true, flagEnabled: true, doc: cached.reference };
          }
          // Identity mismatch → fall through to the fresh-read path.
        } catch {
          // File deleted since caching — fall through to the fresh-read path
          // (which will report not_found). Never serve a doc for a gone file.
        }
      }

      // PR #2684 P1: bounded re-read loop. A writer that rewrites/atomically
      // replaces the file WHILE we read it can invalidate every consistency
      // check of that attempt; we retry a bounded number of times and, if the
      // file never stabilizes, degrade to the structured read_error result
      // instead of caching torn content (rc-3 / rc-9).
      for (let attempt = 0; attempt <= INTENT_STABILITY_RETRIES; attempt += 1) {
        try {
          // Open once and let ENOENT be the not-found signal — a path-based
          // existsSync before the open is a check/use race.
          let fd: number;
          try {
            fd = fs.openSync(filePath, 'r');
          } catch (err) {
            if (!isEnoent(err)) throw err;
            _intentDocCache.delete(cacheKey);
            return {
              ok: false,
              found: false,
              flagEnabled: true,
              reason: 'not_found',
              nextAction: `From workspace directory ${workspaceDir}, create .principles/${getIntentFilename(lang)} using "pd intent init --confirm --lang ${lang} --workspace .".`,
            };
          }
          try {
            const openStat = fs.fstatSync(fd, { bigint: true });

            if (openStat.size > BigInt(INTENT_MAX_BYTES)) {
              _intentDocCache.delete(cacheKey);
              return {
                ok: false,
                found: true,
                flagEnabled: true,
                reason: 'oversized',
                nextAction: `${getIntentFilename(lang)} exceeds ${INTENT_MAX_BYTES} bytes (${openStat.size} bytes). Reduce content.`,
              };
            }

            // Read at most INTENT_MAX_BYTES + 1 bytes on the SAME descriptor:
            // the fixed buffer prevents concurrent growth from turning the size
            // check into an unbounded allocation.
            const buffer = Buffer.allocUnsafe(INTENT_MAX_BYTES + 1);
            const bytesRead = fs.readSync(fd, buffer, 0, buffer.byteLength, 0);
            const finalStat = fs.fstatSync(fd, { bigint: true });
            if (bytesRead > INTENT_MAX_BYTES || finalStat.size > BigInt(INTENT_MAX_BYTES)) {
              _intentDocCache.delete(cacheKey);
              return {
                ok: false,
                found: true,
                flagEnabled: true,
                reason: 'oversized',
                nextAction: `${getIntentFilename(lang)} exceeds ${INTENT_MAX_BYTES} bytes (${Math.max(Number(openStat.size), Number(finalStat.size), bytesRead)} bytes observed). Reduce content.`,
              };
            }
            const raw = buffer.toString('utf8', 0, bytesRead);

            // PR #2684 P1 (Owner directive): the bytes may be TORN even when
            // the size matches — a writer that rewrites the file in place to
            // NEW content of the SAME length, or atomically replaces the path
            // mid-read, leaves `raw` describing a file that no longer exists.
            // Stability requires ALL of:
            //   a) full metadata equality (dev/ino/size/mtime/ctime) between
            //      the pre-read and post-read fstat of the SAME descriptor —
            //      a same-length rewrite bumps mtime, an atomic replace makes
            //      the fd point at an unlinked inode whose link count dropped;
            //   b) the PATH still resolves to the SAME dev/ino the fd holds —
            //      an atomic replace leaves the fd on the old inode while the
            //      path now names the new one;
            //   c) bytesRead equals the file size (complete, not torn read).
            // Any failure → serve the bytes read but do NOT cache, and retry
            // within the bounded budget; exhausted → structured read_error.
            const postPathStat = fs.statSync(filePath, { bigint: true });
            const stable = sameIdentity(identityOf(openStat), identityOf(finalStat))
              && finalStat.dev === postPathStat.dev
              && finalStat.ino === postPathStat.ino
              && BigInt(bytesRead) === finalStat.size;

            const reference: IntentDocReference = {
              raw,
              contentHash: computeIntentContentHash(raw),
              path: filePath,
            };

            if (!stable) {
              if (attempt < INTENT_STABILITY_RETRIES) {
                continue; // bounded re-read — try again from a fresh open
              }
              // Budget exhausted: never cache torn content, and do not present
              // possibly-mixed bytes as a successful read (rc-3).
              _intentDocCache.delete(cacheKey);
              logger?.warn?.(`[host-runtime:intent] read unstable after ${attempt + 1} attempts: workspace=${workspaceDir}, lang=${lang}`);
              return {
                ok: false,
                found: true,
                flagEnabled: true,
                reason: 'read_error',
                nextAction: `${getIntentFilename(lang)} kept changing while being read (concurrent writer). Retry; if this recurs, stop the writer process first.`,
              };
            }

            _intentDocCache.set(cacheKey, {
              reference,
              identity: identityOf(finalStat),
              loadedAt: now,
            });

            return { ok: true, found: true, flagEnabled: true, doc: reference };
          } finally {
            fs.closeSync(fd);
          }
        } catch (err) {
          // PR #2684 P1: a stability retry that hits a transient fs error
          // (e.g. the path vanished mid-retry because of an atomic replace)
          // is retried within the same budget; ENOENT on the FIRST open is
          // handled above, so reaching here mid-loop means the file was
          // removed while we were re-reading — treat as unstable and retry;
          // if the budget is exhausted, degrade below exactly like any other
          // real read failure (never throw — ERR-002).
          if (attempt < INTENT_STABILITY_RETRIES && isEnoent(err)) {
            continue;
          }
          _intentDocCache.delete(cacheKey);
          const message = err instanceof Error ? err.message : String(err);
          logger?.warn?.(`[host-runtime:intent] read failed: workspace=${workspaceDir}, lang=${lang}, error=${message}`);
          return {
            ok: false,
            found: false,
            flagEnabled: true,
            reason: 'read_error',
            nextAction: `Check filesystem permissions for .principles/${getIntentFilename(lang)}.`,
          };
        }
      }
      // Unreachable: every loop iteration either returns or continues, and the
      // stability-exhausted branch returns inside the loop. Kept so the
      // compiler sees a terminating return for IntentDocReadResult.
      return {
        ok: false,
        found: true,
        flagEnabled: true,
        reason: 'read_error',
        nextAction: `${getIntentFilename(lang)} kept changing while being read (concurrent writer). Retry.`,
      };
    },
  };
}

// ── Shared active intent prompt assembly (SPEC-PD-INTENT-ACTIVATION-V2-001) ──

/** Per-turn budget cap for hosts without a cross-turn system-prefix slot (Codex/WorkBuddy UserPromptSubmit). */
export const INTENT_INJECT_MAX_CHARS_PER_TURN = 1500;
const STOP_ESCALATION_EXCERPT_MAX_CHARS = 240;

export interface ActiveIntentPromptOptions {
  readonly lang?: IntentLang;
  readonly maxChars?: number;
  readonly effectiveConfig?: EffectivePdConfig;
}

export interface ActiveIntentPromptResult {
  readonly block: string;
  readonly injected: boolean;
  readonly flagEnabled: boolean;
  readonly contentHash?: string;
  readonly authoredSectionCount: number;
  readonly authoredSections: readonly (keyof IntentDocSections)[];
  readonly estimatedTokens: number;
  readonly effectiveLang?: IntentLang;
  readonly effectiveFile?: string;
  readonly stopEscalationExcerpt?: string;
  readonly intentFocusText?: string;
}

function sanitizeStopEscalationExcerpt(raw: string): string | undefined {
  // Strip ASCII control chars, collapse whitespace to a single line, escape XML,
  // and truncate by Unicode code points without splitting an XML entity.
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += (code <= 0x1f || code === 0x7f) ? ' ' : raw[i];
  }
  const singleLine = cleaned.replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return undefined;
  const escaped = escapeXml(singleLine);
  const codePoints = Array.from(escaped);
  if (codePoints.length <= STOP_ESCALATION_EXCERPT_MAX_CHARS) {
    return escaped;
  }
  let cut = STOP_ESCALATION_EXCERPT_MAX_CHARS - 1;
  const lookbackStart = Math.max(0, cut - 6);
  const ampIndex = codePoints.lastIndexOf('&', cut - 1);
  if (ampIndex >= lookbackStart) {
    const semiIndex = codePoints.indexOf(';', ampIndex);
    if (semiIndex === -1 || semiIndex >= cut) {
      cut = ampIndex;
    }
  }
  return `${codePoints.slice(0, cut).join('')}…`;
}

export function buildActiveIntentPrompt(
  workspaceDir: string,
  options?: ActiveIntentPromptOptions,
): ActiveIntentPromptResult {
  const flagEnabled = isIntentEngineeringEnabled(workspaceDir, options?.effectiveConfig);
  if (!flagEnabled) {
    return {
      block: '',
      injected: false,
      flagEnabled: false,
      authoredSectionCount: 0,
      authoredSections: [],
      estimatedTokens: 0,
    };
  }

  const lang = options?.lang ?? resolveHostIntentLang(workspaceDir);
  const effectiveFile = `${INTENT_DIR}/${getIntentFilename(lang)}`;
  const readResult = createHostIntentDocReader({
    workspaceDir,
    effectiveConfig: options?.effectiveConfig,
    lang,
  }).readIntentDoc();

  if (!readResult.ok || !readResult.doc) {
    return {
      block: '',
      injected: false,
      flagEnabled: readResult.flagEnabled,
      authoredSectionCount: 0,
      authoredSections: [],
      estimatedTokens: 0,
      effectiveLang: lang,
      effectiveFile,
    };
  }

  const parsed = parseIntentDocSections(readResult.doc.raw);
  const analyses = analyzeIntentDocSections(parsed, lang);
  const authoredSections: (keyof IntentDocSections)[] = [];
  for (const analysis of analyses) {
    if (analysis.state === 'authored') {
      authoredSections.push(analysis.key);
    }
  }

  if (authoredSections.length === 0) {
    return {
      block: '',
      injected: false,
      flagEnabled: true,
      contentHash: readResult.doc.contentHash,
      authoredSectionCount: 0,
      authoredSections: [],
      estimatedTokens: 0,
      effectiveLang: lang,
      effectiveFile,
    };
  }

  const block = buildIntentFrictionBlock({
    rawIntentMd: readResult.doc.raw,
    lang,
    maxChars: options?.maxChars ?? INTENT_INJECT_MAX_CHARS,
  });

  const stopEscalationRaw = authoredSections.includes('stopEscalation')
    ? parsed.stopEscalation
    : undefined;
  const stopEscalationExcerpt = typeof stopEscalationRaw === 'string'
    ? sanitizeStopEscalationExcerpt(stopEscalationRaw)
    : undefined;

  const focusParts: string[] = [];
  if (authoredSections.includes('currentStrategicFocus') && typeof parsed.currentStrategicFocus === 'string') {
    focusParts.push(parsed.currentStrategicFocus.trim());
  }
  if (authoredSections.includes('nonNegotiables') && typeof parsed.nonNegotiables === 'string') {
    focusParts.push(parsed.nonNegotiables.trim());
  }
  const intentFocusText = focusParts.filter((part) => part.length > 0).join('\n') || undefined;

  return {
    block,
    injected: block.length > 0,
    flagEnabled: true,
    contentHash: readResult.doc.contentHash,
    authoredSectionCount: authoredSections.length,
    authoredSections,
    estimatedTokens: Math.ceil(block.length / 4),
    effectiveLang: lang,
    effectiveFile,
    ...(stopEscalationExcerpt !== undefined ? { stopEscalationExcerpt } : {}),
    ...(intentFocusText !== undefined ? { intentFocusText } : {}),
  };
}
