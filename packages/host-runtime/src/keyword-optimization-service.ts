/**
 * Keyword Optimization Service
 *
 * Applies eligible LLM ADD suggestions to the
 * correction keyword store. Invoked by the correction observer service
 * when optimization results are available.
 */

import {
  MAX_CORRECTION_KEYWORDS,
  type CorrectionObserverOutputV1 as CorrectionObserverResult,
  type CorrectionObserverPayload,
} from '@principles/core/runtime';
import { addsHeldoutValue, type HeldOutCorrection } from './correction-cue-holdout.js';
import { resolveSharedCorrectionKeywordStoreForDetection } from './shared-correction-keyword-store.js';
import { CorrectionCueLearner } from './correction-cue-learner.js';
import {
  openCorrectionTrajectory,
  type CorrectionTrajectoryReader,
} from './correction-trajectory-reader.js';

export type CorrectionObserverLogger = Partial<Pick<Console, 'info' | 'warn' | 'debug' | 'error'>>;

export interface KeywordOptimizationPorts {
  logger?: CorrectionObserverLogger;
  /** Optional Owner-visible trace, not a durable mutation receipt. */
  audit?: (detail: string) => void;
  /** Open a reader for this workspace; hosts can lend their existing connection. */
  openTrajectory?: () => CorrectionTrajectoryReader;
}

/**
 * `updates` is keyed BY term, so a key that is blank or is one of the action
 * words means the model put the action in the key slot (observed in
 * production: REMOVE term="add"). Such an entry carries no term and must never
 * reach the store — rc-1/rc-2: untrusted output is not executed as written.
 */
const RESERVED_UPDATE_KEYS = new Set(['add', 'update', 'remove']);

/**
 * Applies the Observer's ADD suggestions to the static lexicon when capacity
 * permits. UPDATE/REMOVE and aggregate feedback hints are deliberately inert:
 * feedback belongs to real event identities in the shared SQLite ledger, and
 * existing cues stay fixed until independently validated retirement.
 *
 * Persistence is layered and must not be conflated (P2-3):
 *   - the keyword store itself is persisted synchronously and atomically by
 *     CorrectionCueLearner.flush() (temp-file-then-rename). That is the only
 *     durable mutation of record.
 *   - the SYSTEM line emitted by audit() is best-effort, asynchronous and may
 *     drop entries. It is an Owner-visible trace, not proof that the store write
 *     happened; under disk pressure the two can legitimately disagree.
 */
export class KeywordOptimizationService {
  private readonly stateDir: string;
  private readonly workspaceDir: string;
  private readonly logger?: CorrectionObserverLogger;
  private readonly ports: KeywordOptimizationPorts;

  constructor(stateDir: string, workspaceDir: string, ports: KeywordOptimizationPorts = {}) {
    this.stateDir = stateDir;
    this.workspaceDir = workspaceDir;
    this.logger = ports.logger;
    this.ports = ports;
  }

  applyResult(result: CorrectionObserverResult, sourceMessages: readonly string[] = [], heldout: readonly HeldOutCorrection[] = []): { applied: number; rejected: number; failed: number } {
    let applied = 0;
    let rejected = 0;
    let failed = 0;
    const skip = (action: string, reason: string) => {
      // Model-provided keys and reasons can contain private text. Emit only
      // the fixed operation/category, never the actual proposal.
      const name = ['add', 'update', 'remove'].includes(action) ? action.toUpperCase() : 'INVALID';
      this.logger?.warn?.(`[KeywordOptimizationService] ${name} skipped: ${reason}`);
    };
    const learner = CorrectionCueLearner.get(this.stateDir);

    const updates = result.updates ?? {};
    if (result.updated && Object.keys(updates).length > 0) {
      for (const [rawKey, update] of Object.entries(updates)) {
        const term = rawKey.trim().toLowerCase();
        if (term === '' || RESERVED_UPDATE_KEYS.has(term)) {
          rejected++;
          skip(update.action, "not a term (blank or action word)");
          continue;
        }

        const existing = learner.find(term);
        if (update.action !== 'add' && !existing) {
          rejected++;
          skip(update.action, 'not in store');
          continue;
        }
        if (update.action !== 'add') {
          rejected++;
          skip(update.action, 'automatic weight changes and retirement are not enabled');
          continue;
        }

        try {
          if (existing) {
            this.audit('ADD_SKIPPED', 'already present');
            continue;
          }
          if (term.includes(',')) {
            rejected++;
            skip('add', 'joined cue of several terms, not one learnable term');
            continue;
          }
          // The runtime sends only bounded, authorized evidence. A model cannot
          // invent a new match term or teach the learner an entire private sentence.
          if (sourceMessages !== undefined && (Array.from(term).length > 40
              || /[\r\n\t@/\\]/u.test(term)
              || !sourceMessages.some(message => message.toLowerCase().includes(term) && message.trim().toLowerCase() !== term))) {
            rejected++;
            this.logger?.warn?.('[KeywordOptimizationService] ADD skipped: unsupported candidate term');
            continue;
          }
          if (learner.getStore().keywords.length >= MAX_CORRECTION_KEYWORDS) {
            rejected++;
            this.logger?.warn?.('[KeywordOptimizationService] ADD skipped: keyword_store_capacity');
            continue;
          }
          const weight = update.weight !== undefined
            ? Math.max(0.1, Math.min(0.9, update.weight))
            : 0.5;
          // The model's source is training, not evidence of improvement.
          const base = resolveSharedCorrectionKeywordStoreForDetection(this.workspaceDir);
          if (!addsHeldoutValue({workspaceDir:this.workspaceDir,base,term,weight,rows:heldout,exposed:sourceMessages})) {
            rejected++;
            skip('add', 'independent held-out gain not established');
            continue;
          }
          learner.add({ term, weight, source: 'llm' });
          applied++;
          this.audit('ADD', `applied weight=${weight}`);
        } catch {
          failed++;
          this.logger?.warn?.('[KeywordOptimizationService] ADD failed: keyword_store_write_failed');
        }
      }
    } else {
      this.logger?.info?.('[KeywordOptimizationService] No store mutations to apply');
    }

    // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1: fpTerms is an aggregate
    // review hint, not an attributed event verdict. The same term may appear
    // in overlapping observer windows, and the model may name a term that
    // never fired. Without the original detection identity, neither replay
    // nor per-cue evidence can be verified. Do not mutate the legacy counts
    // or weight; genuine event-bound verdicts use the SQLite feedback ledger.
    if (result.fpAnalysisStatus === 'completed' && result.fpTerms?.length) {
      this.logger?.debug?.('[KeywordOptimizationService] Aggregate FP hints are not event-bound; no keyword feedback recorded.');
    }
    return { applied, rejected, failed };
  }

  /**
   * One Owner-visible line per store mutation: plugin log + SYSTEM log.
   *
   * The mutation is durable because the learner flushed the store before this
   * call. The SYSTEM line is a best-effort audit trace (async appendFile that
   * swallows errors): its absence never means the mutation did not happen, and
   * its presence is never by itself evidence that it did.
   */
  private audit(action: string, detail: string): void {
    this.logger?.info?.(`[KeywordOptimizationService] ${action} ${detail}`);
    this.ports.audit?.(`${action} ${detail}`);
  }

  /**
   * Builds trajectory history for payload:
   * - Calls TrajectoryDatabase.listUserTurnsForSession() for recent sessions
   * - Filters to turns where correctionDetected=true
   * - Returns last 50 correction events
   */
  async buildTrajectoryHistory(sessionIds: string[]): Promise<TrajectoryHistoryEntry[]> {
    const history: TrajectoryHistoryEntry[] = [];
    const db = (this.ports.openTrajectory ?? (() => openCorrectionTrajectory(this.workspaceDir)))();

    try {
      for (const sessionId of sessionIds.slice(0, 10)) { // Last 10 sessions
        try {
          const turns = db.listUserTurnsForSession(sessionId);
          for (const turn of turns) {
            if (turn.correctionDetected) {
              const cue = (turn.correctionCue ?? '').trim();
              // A cue persisted as "llm:<reason>" is Stage2 verdict prose, not a
              // keyword. Passing it through as `term` is what taught the
              // optimizer to store whole sentences as terms (52 of the 58
              // detected turns in the live workspace) — an empty term says
              // honestly "this correction had no keyword match", which
              // buildPrompt renders.
              const proseOnly = cue.startsWith('llm:');
              // Stage1 joins every matched term with ", ", so one cue can name
              // several terms. Emit one event per term: the observer judges and
              // proposes per term, and a joined string handed to it as a single
              // "term" is exactly the composite that would come back as an ADD
              // candidate that can never match again.
              const terms = proseOnly ? [''] : (cue.split(',').map((t) => t.trim()).filter((t) => t !== ''));
              for (const term of terms.length > 0 ? terms : ['']) {
                history.push({
                  sessionId,
                  timestamp: turn.createdAt ?? new Date().toISOString(),
                  term,
                  // PRI-823: carry the bounded raw excerpt (≤200 chars, persisted
                  // per user_turn) so the observer can judge each hit event on its
                  // own message text instead of guessing from the term alone. Same
                  // data category recentMessages already delivers — no new storage
                  // or privacy surface. buildPrompt still caps rendering at 80
                  // chars/entry.
                  userMessage: turn.rawExcerpt ?? '',
                });
                if (history.length >= 50) break; // Cap at 50 events
              }
            }
            if (history.length >= 50) break;
          }
        } catch (dbErr) {
          // Skip individual session DB errors — try remaining sessions
          this.logger?.warn?.('[KeywordOptimizationService] Failed to read trajectory: session_read_failed');
        }
        if (history.length >= 50) break;
      }
    } finally {
      db.close?.();
    }

    return history;
  }

  // ── Singleton factory ───────────────────────────────────────────────────

  private static readonly _instances = new Map<string, KeywordOptimizationService>();

  static get(stateDir: string, workspaceDir: string, ports?: KeywordOptimizationPorts): KeywordOptimizationService {
    const key = `${stateDir}::${workspaceDir}`;
    const existing = KeywordOptimizationService._instances.get(key);
    if (existing) return existing;
    const service = new KeywordOptimizationService(stateDir, workspaceDir, ports);
    KeywordOptimizationService._instances.set(key, service);
    return service;
  }

  static reset(): void {
    KeywordOptimizationService._instances.clear();
  }
}

// ── Types ─────────────────────────────────────────────────────────────────

export type TrajectoryHistoryEntry = CorrectionObserverPayload['trajectoryHistory'][number];

export type { CorrectionObserverPayload } from '@principles/core/runtime';
