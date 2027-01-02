/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.4.3. This is a bounded, local safety
 * check, not a population recall metric. There is no shadow lexicon: until
 * independent evidence exists the current lexicon and pending MISS stay put.
 */
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { correctionCueDetectionFacts, type UnifiedKeywordStore } from '@principles/core/runtime';
import { isBoundedCorrectionExcerpt } from './correction-trajectory-reader.js';
import { openSqliteDatabase } from './workspace-database.js';
import type { ConversationConsentHostKind } from './conversation-ingestion/consent.js';
import {
  CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, evaluateCorrectionSignal, readCorrectionMatcherSnapshot,
} from './shared-correction-keyword-store.js';

export interface HeldOutCorrection {
  readonly excerpt: string;
  readonly positive: boolean;
}
interface LabeledTurn {
  key: string; excerpt: string; session: string; at: string;
}
function isLabeledTurn(value: unknown): value is LabeledTurn {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.key === 'string' && row.key.length > 0
    && isBoundedCorrectionExcerpt(row.excerpt)
    && typeof row.session === 'string' && row.session.length > 0
    && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at));
}
const empty = () => ({ trainingKeys: [] as string[], heldout: [] as HeldOutCorrection[] });
const norm = (text: string) => text.trim().normalize('NFKC').toLowerCase();
const MIN_POSITIVE = 2;
const MIN_NEGATIVE = 2;

export function hasValidationCoverage(rows: readonly HeldOutCorrection[], exposed: readonly string[]): boolean {
  const seen = new Set(exposed.map(norm));
  let positives = 0, negatives = 0;
  for (const row of rows) {
    const text = norm(row.excerpt);
    if (!text || seen.has(text)) return false;
    seen.add(text);
    if (row.positive) positives++; else negatives++;
  }
  return positives >= MIN_POSITIVE && negatives >= MIN_NEGATIVE;
}

function match(workspaceDir:string, text:string, store:UnifiedKeywordStore): boolean | undefined {
  return correctionCueDetectionFacts(evaluateCorrectionSignal({
    workspaceDir,text,sessionId:'local-heldout-evaluation',detectedAt:'1970-01-01T00:00:00Z',store,
  }).output)?.recalled;
}

/** No proposal could pass unless a currently missed target and genuinely
 * neutral controls exist. Do not spend a model attempt or consume the batch. */
export function hasActionableHoldout(workspaceDir:string, rows:readonly HeldOutCorrection[], exposed:readonly string[]): boolean {
  if (!hasValidationCoverage(rows,exposed)) return false;
  const baseline=readCorrectionMatcherSnapshot(workspaceDir);
  let missed=0,neutral=0;
  for (const row of rows) {
    if (match(workspaceDir,row.excerpt,baseline)===false) {
      if(row.positive) missed++; else neutral++;
    }
  }
  return missed>0 && neutral>=MIN_NEGATIVE;
}

/** Compare the complete active vocabulary, not the proposed word in isolation. */
export function addsHeldoutValue(input: {
  workspaceDir: string; base: UnifiedKeywordStore; term: string; weight: number;
  rows: readonly HeldOutCorrection[]; exposed: readonly string[];
}): boolean {
  if (!hasValidationCoverage(input.rows,input.exposed) || Object.hasOwn(input.base.terms,input.term)) return false;
  const {term,weight} = input;
  const after:UnifiedKeywordStore = { ...input.base, terms: {...input.base.terms,
    [term]:{term,weight,source:'llm_learned',precision:'ambiguous'},
  } };
  let recovered = 0;
  let neutralControls = 0;
  for (const {excerpt,positive} of input.rows) {
    const before = match(input.workspaceDir,excerpt,input.base), next = match(input.workspaceDir,excerpt,after);
    if (before === undefined || next === undefined) return false;
    if (!positive && !before) neutralControls++;
    if (!before && next) { if (!positive) return false; recovered++; }
    if (before && !next) return false;
  }
  // Already-recalled false positives cannot test whether a new term would
  // broaden ordinary traffic. At least two genuinely neutral controls matter.
  return recovered > 0 && neutralControls >= MIN_NEGATIVE;
}

/**
 * Called only under the owning workspace's existing consent generation lock.
 * Positive source material may include a Stage 2 judgment; held-out labels
 * must be later judgments from other sessions, never an Observer proposal.
 * The feedback ledger already excludes conflicting judgments and gives the
 * Owner precedence; model-labeled holdouts are not human accuracy estimates.
 * A missing, old, purged, revoked or insufficient evaluation is unavailable.
 * The apply gate always rereads this view; held-out text never goes to a model.
 */
export function readCorrectionHoldout({workspaceDir,host,originalKeys,generation}: {workspaceDir:string;host:ConversationConsentHostKind;
  originalKeys:readonly string[];generation:string}):ReturnType<typeof empty> {
  if (!generation || !originalKeys.length) return empty();
  const db=openSqliteDatabase(resolveTrajectoryDbPath(workspaceDir),{readonly:true});
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('governance_cue_feedback') WHERE name='sample_consent_generation'").get()) return empty();
    const sourceTable = host === 'openclaw' ? 'user_turns' : 'governance_observations';
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(sourceTable)) return empty();
    // Both variants use the native canonical user identity and retained text.
    const source = host==='openclaw'
      ? `SELECT t.raw_excerpt AS excerpt,t.session_id AS session,t.created_at AS at,f.*
           FROM governance_cue_feedback f JOIN user_turns t ON
             f.detection_key='openclaw|' || t.session_id || '|user_turn:' || t.rowid`
      : `SELECT o.visible_text AS excerpt,o.root_session_id AS session,o.observed_at AS at,f.*
           FROM governance_cue_feedback f JOIN governance_observations o ON
             o.logical_key=f.detection_key AND o.host_kind=f.host_kind AND o.kind='user_turn'
             AND o.completeness='complete' AND o.retention_class IN ('operational','promoted')
             AND o.transcript_record_key IS NOT NULL AND o.host_turn_id IS NOT NULL`;
    const scope=`domain=? AND target_id=? AND host_kind=? AND
      (sample_consent_generation IS NULL OR sample_consent_generation=?) AND typeof(excerpt)='text' AND length(excerpt) BETWEEN 1 AND 400
      AND instr(excerpt,char(0))=0 AND length(trim(excerpt))>0
      AND typeof(session)='text' AND length(session)>0 AND typeof(at)='text' AND julianday(at) IS NOT NULL`;
    const args=[CORRECTION_CUE_DOMAIN_ID,CORRECTION_CUE_TARGET_ID,host,generation];
    return db.transaction(()=>{
      const pending: unknown[]=db.prepare(`WITH material AS (${source}) SELECT contribution_key AS key,excerpt,session,at
        FROM material WHERE ${scope} AND outcome='miss' AND contribution_key IN (SELECT value FROM json_each(?))
        ORDER BY julianday(at) ASC,contribution_key ASC LIMIT 12`).all(...args,JSON.stringify(originalKeys));
      const batch = pending.filter(isLabeledTurn);
      const [first]=batch; if (!first) return empty();
      const training=batch.filter(r=>r.session===first.session);
      const latest=Math.max(...training.map(r=>Date.parse(r.at)));
      if(!Number.isFinite(latest))return empty();
      // One training session before the time boundary; later, disjoint sessions
      // form the local holdout. Cap each label separately to avoid a rare class
      // disappearing merely because the opposite class was more recent.
      const excluded=new Set(training.map(r=>norm(r.excerpt)));
      const labels = new Map<string, HeldOutCorrection | null>();
      for(const label of ['positive','negative'] as const){
        const rows: unknown[]=db.prepare(`WITH material AS (${source}) SELECT contribution_key AS key,excerpt,session,at FROM material
          WHERE ${scope} AND session!=? AND julianday(at)>julianday(?) AND (CASE WHEN owner_verdict IN ('positive','negative') THEN owner_verdict
                    WHEN length(classifier_evidence_ref)>0 THEN classifier_verdict END)=?
          AND outcome IN ('tp','fp','miss','tn') ORDER BY at DESC,contribution_key ASC LIMIT 48`)
          .all(...args,first.session,new Date(latest).toISOString(),label);
        for (const row of rows.filter(isLabeledTurn)) {
          const t=norm(row.excerpt); if(excluded.has(t))continue;
          const positive = label === 'positive';
          // Same sentence with opposite judgments is not reliable validation.
          if (!labels.has(t)) labels.set(t, {excerpt:row.excerpt,positive});
          else if (labels.get(t)?.positive !== positive) labels.set(t, null);
        }
      }
      return {trainingKeys:training.map(r=>r.key),heldout:[...labels.values()].filter((r): r is HeldOutCorrection => r !== null)};
    })();
  } finally {db.close();}
}
