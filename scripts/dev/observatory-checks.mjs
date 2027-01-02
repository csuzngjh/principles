// PD Observatory — deterministic checks, trend diff and comparison.
// Pure computation: no I/O, no network, no time-of-day reads (callers pass `window`).
// All external facts are untrusted values: malformed input is rejected, unknown
// payload fields are ignored and never copied into output.
import { createHash } from 'node:crypto';

export const OBSERVER_VERSION = '0.2.0';
export const CHECK_REVISION = 1;
export const THRESHOLDS_VERSION = 'obs-thresholds-v1';
export const CHECK_IDS = ['OBS-01', 'OBS-02', 'OBS-03', 'OBS-04', 'OBS-05', 'OBS-06', 'OBS-07'];
export const HOSTS = ['openclaw', 'codex', 'workbuddy'];
export const SOURCES = [
  'installation',
  'scheduler',
  'event_log',
  'state',
  'trajectory',
  'native_metadata',
  'native_receipt',
  'pd_projection',
];
export const FIXTURE_SOURCES = ['fixture'];
export const PROJECTION_SOURCES = ['projection'];

export const THRESHOLDS = Object.freeze({
  'OBS-01': Object.freeze({ repeatMinEvents: 3, repeatMinSpanMs: 600000, stallMinCycles: 3 }),
  'OBS-02': Object.freeze({ aggregateMinKeys: 3, aggregateWindowMs: 86400000 }),
  'OBS-03': Object.freeze({ minDecisions: 30, minSessions: 3, minUnknownRate: 0.1 }),
  'OBS-04': Object.freeze({}),
  'OBS-05': Object.freeze({ minCycles: 3, minStallMs: 1800000 }),
  'OBS-06': Object.freeze({ missingCycles: 3, ingressConfirmSamples: 2 }),
  'OBS-07': Object.freeze({}),
  diff: Object.freeze({ minOpportunities: 10, minMissingRateRise: 0.2, minNewDispositionSessions: 2 }),
});

export const LIMITS = Object.freeze({
  maxRows: 50000,
  maxSourceBytes: 8 * 1024 * 1024,
  maxLineBytes: 256 * 1024,
  maxReportBytes: 1024 * 1024,
  maxSnapshotBytes: 512 * 1024 * 1024,
  defaultWindowHours: 24,
  maxWindowHours: 168,
  maxPriors: 3,
  maxSavedReports: 30,
  maxSavedAgeDays: 14,
  maxDurationMs: 120000,
  snapshotAttempts: 3,
  skewWindowMs: 5000,
  crossDbWriteAllowanceMs: 60000,
  // A version-loading receipt must be observed within this skew of the load
  // time it backs. Years-old receipts (stale history) never prove a load.
  loadedReceiptMaxSkewMs: 3600000,
});

// Only these factCodes may prove that a version was loaded. Any other business
// event — tool use (`tool_post`), refusals, gate outcomes — describes what the
// agent DID, not what the host LOADED, so it can never back a loading entry.
// Earlier live reports were sealed with these inventory/log joins mislabeled
// as native. A valid file seal does not upgrade that source's evidence.
const UNBOUND_LOAD_PRODUCERS = new Set([
  'openclaw_gateway_native_log', 'codex_host_hook_timing_log', 'workbuddy_host_hook_executor_log',
]);
export const LOAD_RECEIPT_FACT_CODES = new Set(['loaded_version_receipt']);

export const digest = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export function requireFact(condition, reason = 'invalid_evidence') {
  if (!condition) throw new Error(reason);
}
const ID = /^[\w.:@+-]{1,300}$/;
const isId = (v) => typeof v === 'string' && ID.test(v) && !/[\r\n]/.test(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isAt = (v) => {
  if (typeof v !== 'string') return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v;
};
const one = (value, allowed) => requireFact(allowed.includes(value), 'invalid_evidence');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round4 = (n) => Math.round(n * 10000) / 10000;
const inWindow = (at, window) => at >= window.from && at < window.until;
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
const CONFIDENCE_RANK = { independent: 0, correlated: 1, signal: 2 };

export function validateWindow(window) {
  requireFact(
    isObject(window) &&
      isAt(window.from) &&
      isAt(window.until) &&
      window.from < window.until &&
      Date.parse(window.until) - Date.parse(window.from) <= LIMITS.maxWindowHours * 3600000,
    'invalid_window',
  );
  return window;
}

function ensureRows(rows) {
  requireFact(Array.isArray(rows) && rows.length <= LIMITS.maxRows, 'read_limit');
  for (const r of rows) requireFact(isObject(r) && isAt(r.at), 'invalid_evidence');
}
function rowHost(r, fallback) {
  return r.host === undefined ? fallback : r.host;
}
function trustFor(rows, independent) {
  if (!independent) return 'projection';
  const set = new Set(rows.map((r) => r.source ?? 'pd_record'));
  if (set.has('native')) return 'native';
  return 'pd_record';
}
function sourcesOf(rows, extraNative = []) {
  const set = new Set(rows.map((r) => r.source ?? (extraNative.includes(r.kind) ? 'native' : 'pd_record')));
  return set;
}
function confidenceOf(rows, independent, extraNative = []) {
  const sources = sourcesOf(rows, extraNative);
  if (independent && sources.has('native') && sources.size >= 2) return 'independent';
  const unique = new Set(rows.map((r) => r.eventId ?? JSON.stringify(r))).size;
  if (sources.size >= 2 || unique > 1) return 'correlated';
  return 'signal';
}

function normalizeFact(v) {
  return typeof v === 'string' && isId(v) ? v : 'unnamed';
}

function defaultState({ findings, unknown, eligible, waiting, unknownReason, clearIsClear = true }) {
  if (findings.length) return 'finding';
  if (waiting && waiting.length && !unknown) return 'waiting';
  if (!eligible) return 'not_applicable';
  if (unknown > 0) return 'unknown';
  if (!clearIsClear) return 'unknown';
  return 'clear';
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-01 · Codex catch-up archive warnings vs progress
// ─────────────────────────────────────────────────────────────────────────────
function analyzeObs01(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const groups = new Map();
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    requireFact(isId(r.session) && isCount(r.offset), 'invalid_evidence');
    one(r.reason, ['missing', 'other', 'archive_handled', 'live_progress']);
    one(r.file, ['live', 'archived', 'unknown', 'ambiguous', 'absent']);
    requireFact(r.cycle === undefined || isId(r.cycle), 'invalid_evidence');
    if (r.independentFile !== undefined) one(r.independentFile, ['live', 'archived', 'unknown', 'ambiguous', 'absent']);
    if (r.reason === 'archive_handled') {
      requireFact(isId(r.lookup) && isCount(r.repeatWarnings), 'invalid_evidence');
    }
    if (r.reason === 'live_progress') {
      requireFact(isCount(r.previousOffset) && isCount(r.inserted) && isCount(r.replayDiagnostics), 'invalid_evidence');
    }
    if (r.archivedAfterWarning !== undefined) requireFact(typeof r.archivedAfterWarning === 'boolean', 'invalid_evidence');
    for (const k of ['activeReadable', 'processingEnabled']) {
      if (r[k] !== undefined) requireFact(typeof r[k] === 'boolean', 'invalid_evidence');
    }
    const key = JSON.stringify([r.session, r.offset, r.reason]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  let rawRows = 0;
  let uniqueWarnings = 0;
  let unknownGroups = 0;
  const excludedByReason = {};
  const cycleSets = new Set();
  const metrics = {
    warningEvents: 0,
    repeatedWarnings: 0,
    archiveCandidates: 0,
    ambiguousSources: 0,
    locatorMismatches: 0,
    absentFiles: 0,
    archiveHandled: 0,
    liveProgressControls: 0,
    stalled: 0,
  };

  const sortedGroups = [...groups.entries()].sort(([a], [b]) => cmp(a, b));
  for (const [key, list] of sortedGroups) {
    list.sort((a, b) => cmp(a.at, b.at));
    const raw = list.length;
    rawRows += raw;
    const seen = new Set();
    const uniq = [];
    for (const r of list) {
      const u = JSON.stringify([
        r.session,
        r.offset,
        r.reason,
        r.file,
        r.at,
        r.cycle ?? null,
        r.previousOffset ?? null,
        r.inserted ?? null,
        r.replayDiagnostics ?? null,
        r.lookup ?? null,
        r.repeatWarnings ?? null,
        r.independentFile ?? null,
        r.archivedAfterWarning ?? null,
        r.eventId ?? null,
      ]);
      if (seen.has(u)) continue;
      seen.add(u);
      uniq.push(r);
    }
    for (const r of uniq) if (r.cycle) cycleSets.add(r.cycle);
    const first = uniq[0];
    const last = uniq.at(-1);
    const cycles = new Set(uniq.map((r) => r.cycle).filter(Boolean));
    const ref = `${prefix}e${++seq.e}`;
    const facts = [...new Set(uniq.map((r) => `${r.reason}:${r.file}`))].sort();
    let reason = null;
    let kind = null;
    let priority = null;
    let disposition = 'unknown';
    let outcomeClass = 'unknown';
    let success = false;
    let control = false;
    let hypothesis;
    let missingEvidence;
    let verify;
    const fileValues = new Set(uniq.map((r) => r.file));
    const indepValues = new Set(uniq.map((r) => r.independentFile).filter(Boolean));
    const hasIndependent = indepValues.size > 0;

    if (first.reason === 'archive_handled') {
      const good = uniq.every(
        (r) => r.file === 'archived' && r.lookup === 'catch_up_transcript_archived' && r.repeatWarnings === 0,
      );
      if (good) {
        disposition = 'archive_handled';
        outcomeClass = 'fulfilled';
        success = true;
        metrics.archiveHandled++;
      } else if (uniq.some((r) => r.repeatWarnings > 0)) {
        reason = 'archive_handled_with_repeat';
        kind = 'discrepancy';
        priority = 'P2';
        disposition = 'archive_handled_with_repeat';
        outcomeClass = 'unexplained_missing';
      } else {
        unknownGroups++;
        unknownGroups += 0;
      }
    } else if (first.reason === 'live_progress') {
      const good = uniq.every(
        (r) =>
          r.file === 'live' &&
          isCount(r.previousOffset) &&
          r.offset > r.previousOffset &&
          isCount(r.inserted) &&
          r.inserted > 0 &&
          r.replayDiagnostics === 0,
      );
      if (good) {
        disposition = 'live_progress';
        outcomeClass = 'fulfilled';
        control = true;
        metrics.liveProgressControls++;
      } else {
        disposition = 'progress_unproven';
        unknownGroups++;
      }
    } else {
      // missing / other warnings
      const warnings = uniq;
      uniqueWarnings += warnings.length;
      metrics.warningEvents += warnings.length;
      const repeated =
        warnings.length >= THRESHOLDS['OBS-01'].repeatMinEvents &&
        Date.parse(last.at) - Date.parse(first.at) >= THRESHOLDS['OBS-01'].repeatMinSpanMs;
      const mismatch = hasIndependent && [...indepValues].some((v) => uniq.some((r) => r.file !== v));
      const ambiguous =
        fileValues.has('ambiguous') || indepValues.has('ambiguous') || fileValues.size > 1 || indepValues.size > 1;

      if (mismatch) {
        const secondArchive = indepValues.has('ambiguous') && !fileValues.has('ambiguous');
        reason = secondArchive ? 'locator_missed_second_archive' : 'file_enumeration_mismatch';
        kind = 'discrepancy';
        priority = 'P1';
        disposition = reason;
        outcomeClass = 'unexplained_missing';
        metrics.locatorMismatches++;
        hypothesis = 'locator_resolves_single_path_while_enumeration_finds_multiple';
        missingEvidence = ['authorized_native_file_metadata'];
        verify = ['independent_file_enumeration_matches_locator_after_fix', 'single_archive_still_archived'];
      } else if (ambiguous) {
        reason = 'ambiguous_source';
        kind = 'discrepancy';
        priority = 'P2';
        disposition = reason;
        outcomeClass = 'unexplained_missing';
        metrics.ambiguousSources++;
        hypothesis = 'multiple_transcript_candidates_for_one_identity';
        missingEvidence = ['authorized_native_file_metadata'];
        verify = ['single_candidate_or_explicit_ambiguity'];
      } else if (fileValues.has('archived')) {
        const archivedAfter = uniq.some((r) => r.archivedAfterWarning === true);
        if (archivedAfter) {
          disposition = 'archived_after_warning';
          outcomeClass = 'legit_stop';
        } else {
          reason = 'possible_archive_misclassification';
          kind = 'discrepancy';
          priority = 'P2';
          disposition = reason;
          outcomeClass = 'unexplained_missing';
          metrics.archiveCandidates++;
          hypothesis = 'warning_emitted_after_transcript_was_archived';
          missingEvidence = ['event_time_file_state'];
          verify = ['archive_recognized_after_reload', 'repeated_warning_stops'];
        }
      } else if (fileValues.has('absent')) {
        reason = 'transcript_file_absent';
        kind = 'discrepancy';
        priority = 'P2';
        disposition = reason;
        outcomeClass = 'unexplained_missing';
        metrics.absentFiles++;
        hypothesis = 'transcript_missing_from_expected_root';
        missingEvidence = ['authorized_native_file_metadata'];
        verify = ['file_present_or_explicit_absence_recorded'];
      } else {
        const stalled =
          repeated &&
          cycles.size >= THRESHOLDS['OBS-01'].stallMinCycles &&
          warnings.every(
            (r) =>
              r.offset === first.offset &&
              r.activeReadable === true &&
              r.processingEnabled === true &&
              r.legalWait !== true,
          );
        const hasLegalWait = warnings.some((r) => r.legalWait === true);
        if (stalled) {
          reason = 'stalled_no_progress';
          kind = 'discrepancy';
          priority = 'P1';
          disposition = reason;
          outcomeClass = 'unexplained_missing';
          metrics.stalled++;
          hypothesis = 'processing_enabled_but_checkpoint_frozen';
          missingEvidence = ['independent_progress_sample'];
          verify = ['checkpoint_advances_after_fix', 'same_cycle_position_does_not_repeat'];
        } else if (repeated) {
          reason = hasLegalWait ? 'repeated_warnings_legal_wait' : cycles.size >= 3 ? 'repeated_cycles' : 'repeated_warnings';
          kind = 'trend';
          priority = 'P2';
          disposition = reason;
          outcomeClass = hasLegalWait ? 'legit_stop' : 'unexplained_missing';
          metrics.repeatedWarnings++;
        } else if (fileValues.has('live')) {
          disposition = 'live_warning_unconfirmed';
          outcomeClass = 'unknown';
          unknownGroups++;
        } else {
          disposition = 'unconfirmed_warning';
          outcomeClass = 'unknown';
          unknownGroups++;
        }
      }
    }

    if (!reason && outcomeClass === 'unknown' && first.reason !== 'live_progress') unknownGroups += 0;
    if (!reason && outcomeClass === 'unknown' && !['missing', 'other'].includes(first.reason)) unknownGroups += 1;
    if (['missing', 'other'].includes(first.reason) && outcomeClass === 'unknown' && !reason) {
      // counted by the branches above only when they set unknownGroups
    }

    evidence.push({
      ref,
      originRef: digest([first.session, first.offset, first.reason]),
      producer: 'codex-catch-up',
      derivedFrom: [],
      trust: trustFor(uniq, independent),
      scopeRef,
      observedAt: first.at,
      observedThrough: last.at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: reason ?? disposition,
      facts,
      records: raw,
      uniqueRecords: uniq.length,
      distinctCycles: cycles.size,
    });
    const objectRef = first.objectRef !== undefined && isId(first.objectRef) ? first.objectRef : 'archive';
    const sample = {
      ref,
      checkId: 'OBS-01',
      checkRevision: CHECK_REVISION,
      scopeRef,
      objectRef,
      category: digest(['obs01', 'archive']),
      at: first.at,
      disposition,
      outcomeClass,
      success,
      control,
      evidenceRefs: [ref],
      ...(independent
        ? {
            opportunity: digest(['obs01', scopeRef, first.session, first.offset]),
            sessionRef: digest(first.session),
          }
        : {}),
    };
    samples.push(sample);
    if (reason) {
      findings.push({
        checkId: 'OBS-01',
        groupRef: `${prefix}g${seq.e}`,
        scopeRef,
        kind,
        priority,
        confidence: confidenceOf(uniq, independent),
        reason,
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: uniq.length,
        rawRecords: raw,
        distinctSessions: new Set(uniq.map((r) => digest(r.session))).size,
        denominator: 0,
        factCodes: [
          first.reason,
          ...(fileValues.size ? [...fileValues].map((f) => `file:${f}`) : []),
          ...(hasIndependent ? ['independent_file_enumeration'] : []),
        ].sort(),
        evidenceRefs: [ref],
        distinctCycles: cycles.size,
        ...(hypothesis ? { hypothesis } : {}),
        ...(missingEvidence ? { missingEvidence } : {}),
        ...(verify ? { verify } : {}),
        alternatives: ['warning_after_archive', 'file_missing_or_ambiguous', 'processing_stalled'],
      });
    }
  }

  const totalRecords = rawRows;
  const samplesForObjects = samples;
  // fill denominator after all groups are counted (eligible opportunity = groups)
  for (const f of findings) f.denominator = samples.length;
  // cases
  for (const f of findings) {
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample = samples.find(
      (s) => s.control && s.category === sample.category && s.sessionRef !== sample.sessionRef,
    );
    cases.push({
      findingRef: f.groupRef,
      expectedContract: 'archive_distinct_from_missing',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? ['event_time_file_state', 'checkpoint_progress'],
      replayRecipe: 'archive_then_resume',
    });
  }

  const eligible = samples.length;
  const unknown = samples.filter((s) => s.outcomeClass === 'unknown').length;
  const evaluated = eligible - unknown;
  const state = defaultState({ findings, unknown, eligible });
  return {
    check: {
      checkId: 'OBS-01',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state,
      reason: findings.length ? 'detected' : !eligible ? 'no_warning_groups' : unknown ? 'evidence_insufficient' : 'ok',
      eligible,
      evaluated,
      excludedByReason,
      unknown,
      metrics: {
        rawRows: totalRecords,
        records: rawRows,
        uniqueWarningEvents: uniqueWarnings,
        groups: groups.size,
        distinctCycleRefs: cycleSets.size,
        ...metrics,
      },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-01'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples: samplesForObjects,
    objects: buildObjects(samples, 'OBS-01', scopeRef),
    waiting: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-02 · idle audit calls without an effective judgment
// ─────────────────────────────────────────────────────────────────────────────
const IDLE_OUTCOME_CLASS = Object.freeze({
  inbox_candidate: 'success',
  no_deviation: 'success',
  no_finding: 'success',
  in_flight: 'in_flight',
  completion_unconfirmed: 'in_flight',
  no_active_principles: 'precondition',
  missing_injection_event: 'precondition',
  missing_injection_evidence: 'precondition',
  missing_immutable_principle_version: 'precondition',
  no_evidence: 'precondition',
  no_logs: 'precondition',
  gsa_table_absent: 'precondition',
  llm_failed: 'model_failure',
  model_failed: 'model_failure',
  model_unavailable: 'model_failure',
  provider_rate_limited: 'model_failure',
  provider_unavailable: 'model_failure',
  provider_failed: 'model_failure',
  adapter_failed: 'model_failure',
  auditor_error: 'model_failure',
  execution_unknown: 'model_failure',
  timeout: 'timeout',
  timed_out: 'timeout',
  preflight_timeout: 'timeout',
  invalid_output: 'invalid_output',
  parse_rejected: 'invalid_output',
  uncertain_judgments: 'invalid_output',
  adapter_cancelled: 'cancelled',
  cancelled: 'cancelled',
  other: 'other',
});
const INCONCLUSIVE_REASONS = new Set([
  'no_evidence',
  'no_active_principles',
  'missing_injection_event',
  'missing_immutable_principle_version',
  'no_logs',
  'missing_state_db',
  'activation_lifecycle_overwritten_or_out_of_window',
  'verification_error',
  'uncertain_judgments',
  'injection_association_unproven',
]);
function idleOutcomeClass(outcome) {
  if (typeof outcome !== 'string') return 'unknown_outcome';
  if (outcome.startsWith('inconclusive:')) {
    const suffix = outcome.slice('inconclusive:'.length);
    return INCONCLUSIVE_REASONS.has(suffix) ? 'precondition' : 'precondition';
  }
  return IDLE_OUTCOME_CLASS[outcome] ?? 'unknown_outcome';
}
export const IDLE_OUTCOME_SYNTHETIC_ALLOWED = Object.freeze(Object.keys(IDLE_OUTCOME_CLASS));

function analyzeObs02(ctx) {
  const { rows, window, independent, scopeRef, prefix, host } = ctx;
  ensureRows(rows);
  const keys = new Map();
  let rawRows = 0;
  let budgetReservations = 0;
  let duplicateBudgetCharges = 0;
  const excludedByReason = {};
  const bump = (o, k) => (o[k] = (o[k] ?? 0) + 1);

  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    one(r.kind, ['outcome', 'retry', 'budget_reserved', 'verdict']);
    if (r.host !== undefined) one(r.host, [...HOSTS, 'workspace']);
    requireFact(r.kind !== 'outcome' || isId(r.auditKey), 'invalid_evidence');
    if (r.kind === 'outcome') {
      one(r.outcome, [...Object.keys(IDLE_OUTCOME_CLASS), 'inconclusive:no_evidence', 'inconclusive:no_active_principles', 'inconclusive:missing_injection_event', 'inconclusive:missing_immutable_principle_version', 'inconclusive:no_logs', 'inconclusive:missing_state_db', 'inconclusive:activation_lifecycle_overwritten_or_out_of_window', 'inconclusive:verification_error', 'inconclusive:injection_association_unproven', 'inconclusive:uncertain_judgments'],);
      if (r.executionStage !== undefined) one(r.executionStage, ['complete', 'completion_unconfirmed']);
      if (r.adapterStarted !== undefined && r.adapterStarted !== null)
        requireFact(typeof r.adapterStarted === 'boolean', 'invalid_evidence');
      if (r.transportAttempts !== undefined && r.transportAttempts !== null)
        requireFact(isCount(r.transportAttempts), 'invalid_evidence');
      if (r.invalidKind !== undefined)
        one(r.invalidKind, ['adapter_output_invalid', 'parse_judgments_rejected', 'unknown']);
      if (r.rejected !== undefined) requireFact(typeof r.rejected === 'boolean', 'invalid_evidence');
      if (r.duplicateCharge !== undefined) requireFact(typeof r.duplicateCharge === 'boolean', 'invalid_evidence');
      requireFact(r.version === undefined || isId(r.version), 'invalid_evidence');
      requireFact(r.configRef === undefined || isId(r.configRef), 'invalid_evidence');
      requireFact(r.session === undefined || isId(r.session), 'invalid_evidence');
      const k = r.auditKey;
      if (!keys.has(k)) keys.set(k, { outcomes: [], retries: 0, reserved: false, verdicts: [], objectRef: r.objectRef });
      const acc = keys.get(k);
      acc.outcomes.push(r);
      if (r.retryOf !== undefined) requireFact(r.retryOf === k, 'invalid_evidence');
      if (r.budgetReserved === true) acc.reserved = true;
      if (r.duplicateCharge === true) duplicateBudgetCharges++;
      if (r.objectRef !== undefined && acc.objectRef === undefined) acc.objectRef = r.objectRef;
    } else if (r.kind === 'retry') {
      requireFact(isId(r.auditKey), 'invalid_evidence');
      if (!keys.has(r.auditKey)) keys.set(r.auditKey, { outcomes: [], retries: 0, reserved: false, verdicts: [] });
      keys.get(r.auditKey).retries += 1;
    } else if (r.kind === 'budget_reserved') {
      budgetReservations++;
      if (r.auditKey !== undefined) {
        requireFact(isId(r.auditKey), 'invalid_evidence');
        if (!keys.has(r.auditKey)) keys.set(r.auditKey, { outcomes: [], retries: 0, reserved: false, verdicts: [] });
        keys.get(r.auditKey).reserved = true;
      }
    } else {
      requireFact(isId(r.auditKey) && isId(r.verdict), 'invalid_evidence');
      one(r.target, ['principle', 'intent']);
      if (!keys.has(r.auditKey)) keys.set(r.auditKey, { outcomes: [], retries: 0, reserved: false, verdicts: [] });
      keys.get(r.auditKey).verdicts.push(r);
    }
  }

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  let duplicateOutcomeRows = 0;
  let adjudicated = 0;
  let unknownKeys = 0;
  const outcomeCounts = {};
  const classes = {
    success: 0,
    precondition: 0,
    model_failure: 0,
    timeout: 0,
    invalid_output: 0,
    cancelled: 0,
    other: 0,
    in_flight: 0,
    unknown_outcome: 0,
  };
  const invalidKindCounts = { adapter_output_invalid: 0, parse_judgments_rejected: 0, unknown: 0 };
  let effectiveJudgments = 0;
  let businessResults = 0;
  let adapterStarts = 0;
  let transportAttempts = 0;
  let completionUnconfirmed = 0;
  let preconditionStops = 0;
  let invalidOutputs = 0;
  let judgmentMissing = 0;
  let noAttemptKeys = 0;
  let reservationOnlyKeys = 0;

  // Per-key resolution (dedupe by auditKey)
  const resolved = [];
  for (const [auditKey, acc] of [...keys.entries()].sort(([a], [b]) => cmp(a, b))) {
    if (!acc.outcomes.length) {
      if (acc.reserved) reservationOnlyKeys++;
      else if (acc.retries) {
        // retries without any recorded outcome: keeps attempt evidence but no result
        resolved.push({ auditKey, acc, outcome: null, retryOnly: true });
      }
      continue;
    }
    acc.outcomes.sort((a, b) => cmp(a.at, b.at));
    const outcome = acc.outcomes.at(-1);
    if (acc.outcomes.length > 1) duplicateOutcomeRows += acc.outcomes.length - 1;
    const cls = idleOutcomeClass(outcome.outcome);
    const effective = cls === 'success' && acc.verdicts.some((v) => v.verdict !== 'uncertain');
    let attemptsKnown = true;
    let attempts = 0;
    if (outcome.transportAttempts !== undefined && outcome.transportAttempts !== null) {
      attempts = outcome.transportAttempts + acc.retries;
    } else if (outcome.adapterStarted === false) {
      attempts = acc.retries;
    } else if (outcome.adapterStarted === true || acc.retries > 0) {
      attempts = 1 + acc.retries;
    } else if (cls === 'precondition' || outcome.executionStage === 'completion_unconfirmed' || cls === 'in_flight') {
      attempts = 0;
    } else {
      attemptsKnown = true;
      attempts = 1;
    }
    const started =
      outcome.adapterStarted !== undefined && outcome.adapterStarted !== null ? outcome.adapterStarted : attempts > 0;
    const unconfirmed = cls === 'in_flight' || outcome.executionStage === 'completion_unconfirmed';
    resolved.push({
      auditKey,
      acc,
      outcome,
      cls,
      effective,
      attempts,
      attemptsKnown,
      started,
      unconfirmed,
      stratum: JSON.stringify([outcome.version ?? null, outcome.configRef ?? null]),
    });
  }

  // Group resolved keys per stratum for aggregate analysis
  const strata = new Map();
  for (const r of resolved) {
    if (!r.stratum) continue;
    if (!strata.has(r.stratum)) strata.set(r.stratum, []);
    strata.get(r.stratum).push(r);
  }

  const metricReasons = {};
  for (const r of resolved) {
    const { auditKey, acc, outcome, cls, effective, attempts, attemptsKnown, started, unconfirmed, stratum } = r;
    const ref = `${prefix}e${++seq.e}`;
    const at = outcome?.at ?? acc.outcomes[0]?.at ?? ctx.window.from;
    let disposition = 'unknown_outcome';
    let outcomeClass = 'unknown';
    let success = false;
    let control = false;
    let counted = false;

    if (!outcome) {
      disposition = 'retry_without_outcome';
      outcomeClass = 'unknown';
      unknownKeys++;
    } else if (cls === 'precondition') {
      disposition = 'precondition_stop';
      outcomeClass = 'legit_stop';
      preconditionStops++;
      metricReasons[outcome.outcome] = (metricReasons[outcome.outcome] ?? 0) + 1;
      classes.precondition++;
      counted = true;
    } else if (cls === 'in_flight' || unconfirmed) {
      if (attemptsKnown && attempts > 0) {
        transportAttempts += attempts;
        if (started) adapterStarts++;
      }
      disposition = 'completion_unconfirmed';
      outcomeClass = 'unknown';
      completionUnconfirmed++;
      unknownKeys++;
      classes.in_flight++;
      metricReasons[cls] = (metricReasons[cls] ?? 0) + 1;
    } else if (!attemptsKnown) {
      disposition = 'attempt_unknown';
      outcomeClass = 'unknown';
      unknownKeys++;
    } else if (attempts === 0) {
      disposition = 'no_attempt';
      outcomeClass = 'legit_stop';
      noAttemptKeys++;
    } else {
      transportAttempts += attempts;
      if (started) adapterStarts++;
      counted = true;
      if (cls === 'success') {
        if (effective) {
          disposition = 'effective_judgment';
          outcomeClass = 'fulfilled';
          success = true;
          effectiveJudgments++;
          businessResults++;
          classes.success++;
        } else {
          disposition = 'judgment_missing';
          outcomeClass = 'unexplained_missing';
          judgmentMissing++;
          businessResults++;
          classes.success++;
        }
      } else if (cls === 'invalid_output') {
        disposition = outcome.rejected === true ? 'control_invalid_rejected' : 'invalid_output';
        outcomeClass = outcome.rejected === true ? 'legit_stop' : 'unexplained_missing';
        control = outcome.rejected === true;
        invalidOutputs++;
        classes.invalid_output++;
        invalidKindCounts[outcome.invalidKind ?? 'unknown']++;
      } else if (cls === 'model_failure' || cls === 'timeout' || cls === 'cancelled' || cls === 'other' || cls === 'unknown_outcome') {
        disposition = cls === 'unknown_outcome' ? 'unknown_outcome' : `failure_${cls}`;
        outcomeClass = cls === 'unknown_outcome' ? 'unknown' : 'unexplained_missing';
        if (cls === 'unknown_outcome') unknownKeys++;
        classes[cls]++;
      }
      metricReasons[cls] = (metricReasons[cls] ?? 0) + 1;
    }
    if (outcome && ['success', 'invalid_output', 'model_failure', 'timeout', 'cancelled', 'other', 'unknown_outcome'].includes(cls)) {
      outcomeCounts[cls] = (outcomeCounts[cls] ?? 0) + 1;
    }
    evidence.push({
      ref,
      originRef: digest([auditKey]),
      producer: 'idle-turn-audit',
      derivedFrom: [],
      trust: trustFor([outcome ?? acc.outcomes.at(-1)].filter(Boolean), independent),
      scopeRef,
      observedAt: at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: disposition,
      facts: outcome ? [outcome.outcome] : [],
      records: outcome ? acc.outcomes.length : 0,
      transportAttempts: attemptsKnown ? attempts : null,
      effective: Boolean(effective),
      stratum,
      auditKeyDigest: digest(auditKey),
      sessionDigest: digest(outcome?.session ?? auditKey),
      ...(outcome?.invalidKind ? { invalidKind: outcome.invalidKind } : {}),
      ...(outcome?.outcome ? { outcomeClass: cls } : {}),
    });
    const objectRef = acc.objectRef !== undefined && isId(acc.objectRef) ? acc.objectRef : (ctx.host ?? 'host');
    samples.push({
      ref,
      checkId: 'OBS-02',
      checkRevision: CHECK_REVISION,
      scopeRef,
      objectRef,
      category: digest(['obs02', outcome?.configRef ?? null]),
      at,
      disposition,
      outcomeClass,
      success,
      control,
      evidenceRefs: [ref],
      ...(independent
        ? {
            opportunity: digest(['obs02', scopeRef, auditKey]),
            sessionRef: digest(outcome?.session ?? auditKey),
          }
        : {}),
      effective: Boolean(effective),
      transportAttempts: attemptsKnown ? attempts : null,
    });
    r.ref = ref;
    r.sampleDisposition = disposition;
    r.control = control;
    r.denominatorEligible = counted && Boolean(outcome) && !['precondition'].includes(cls);
  }

  // Aggregate finding: same stratum, >=3 distinct audit keys with transfer attempts
  // and no effective judgment inside a rolling 24h window.
  const aggregateKeys = new Set();
  const stratumFindings = [];
  for (const [stratum, list] of [...strata.entries()].sort(([a], [b]) => cmp(a, b))) {
    const relevant = list.filter((r) => r.outcome && r.attemptsKnown && r.attempts > 0);
    if (relevant.length < THRESHOLDS['OBS-02'].aggregateMinKeys) continue;
    relevant.sort((a, b) => cmp(a.outcome.at, b.outcome.at));
    let trigger = null;
    for (let i = 0; i < relevant.length; i++) {
      const start = Date.parse(relevant[i].outcome.at);
      const inWin = relevant.filter(
        (r) => Date.parse(r.outcome.at) >= start && Date.parse(r.outcome.at) < start + THRESHOLDS['OBS-02'].aggregateWindowMs,
      );
      if (inWin.length >= THRESHOLDS['OBS-02'].aggregateMinKeys && inWin.every((r) => !r.effective)) {
        trigger = inWin;
        break;
      }
    }
    if (!trigger) continue;
    for (const r of trigger) aggregateKeys.add(r.auditKey);
    const firstAt = trigger[0].outcome.at;
    const lastAt = trigger.at(-1).outcome.at;
    const unconfirmed = trigger.filter((r) => r.unconfirmed).length;
    const sessions = new Set(trigger.map((r) => digest(r.outcome.session ?? r.auditKey))).size;
    const ref = trigger[0].ref;
    stratumFindings.push({
      checkId: 'OBS-02',
      groupRef: `${prefix}g${stratumFindings.length + 1}`,
      scopeRef,
      kind: 'trend',
      priority: 'P2',
      confidence: confidenceOf(trigger.map((r) => r.outcome), independent),
      reason: 'idle_audit_no_effective_judgment',
      firstSeen: firstAt,
      lastSeen: lastAt,
      occurrences: trigger.length,
      distinctSessions: sessions,
      denominator: relevant.length,
      factCodes: [
        'transfer_attempted',
        'no_effective_judgment',
        ...(unconfirmed ? ['termination_unconfirmed'] : []),
        ...(invalidOutputs ? ['invalid_output_present'] : []),
      ].sort(),
      evidenceRefs: trigger.slice(0, 3).map((r) => r.ref),
      metrics: {
        keysInWindow: trigger.length,
        terminationUnconfirmed: unconfirmed,
        invalidOutput: trigger.filter((r) => r.cls === 'invalid_output').length,
      },
      hypothesis: 'idle_audit_cost_without_effective_output',
      alternatives: [
        'model_or_provider_failure',
        'adapter_output_invalid',
        'parse_judgments_rejected',
        'cancellation_or_timeout',
        'precondition_or_scope_change',
      ],
      missingEvidence:
        trigger.some((r) => r.cls === 'invalid_output')
          ? ['failure_stage_disambiguation']
          : ['independent_termination_confirmation'],
      falsify: ['effective_judgment_produced_for_same_stratum', 'invalid_output_still_rejected', 'budget_charged_once'],
      nextAction: 'reproduce_audit_boundary_with_fixture',
      verify: ['effective_judgment_produced', 'invalid_output_still_rejected', 'no_duplicate_budget_charge'],
    });
  }
  findings.push(...stratumFindings);

  // Single invalid output leading clue (not covered by an aggregate stratum)
  const clueKeys = resolved.filter((r) => r.cls === 'invalid_output' && !aggregateKeys.has(r.auditKey) && !r.control);
  if (clueKeys.length) {
    const firstAt = clueKeys.map((r) => r.outcome.at).sort()[0];
    const lastAt = clueKeys.map((r) => r.outcome.at).sort().at(-1);
    findings.push({
      checkId: 'OBS-02',
      groupRef: `${prefix}g${stratumFindings.length + 1}`,
      scopeRef,
      kind: 'trend',
      priority: 'P3',
      confidence: confidenceOf(clueKeys.map((r) => r.outcome), independent),
      reason: 'invalid_output_lead',
      firstSeen: firstAt,
      lastSeen: lastAt,
      occurrences: clueKeys.length,
      distinctSessions: new Set(clueKeys.map((r) => digest(r.outcome.session ?? r.auditKey))).size,
      denominator: resolved.filter((r) => r.outcome).length,
      factCodes: ['invalid_output', 'stage_not_distinguishable_from_outcome_alone'],
      evidenceRefs: clueKeys.slice(0, 3).map((r) => r.ref),
      metrics: { invalidKindBreakdown: { ...invalidKindCounts } },
      missingEvidence: ['failure_stage_disambiguation'],
      nextAction: 'fixture_drive_real_adapter_boundary',
      verify: ['invalid_output_still_rejected'],
    });
  }

  // Fill denominator once all resolved keys are known
  const attemptKeys = resolved.filter((r) => r.outcome && r.attemptsKnown && r.attempts > 0 && !r.unconfirmed).length;
  const effectiveKeys = resolved.filter((r) => r.effective).length;
  for (const f of findings) {
    if (f.reason === 'idle_audit_no_effective_judgment') f.denominator = attemptKeys;
  }

  const eligible = resolved.length;
  const unknown = unknownKeys;
  const evaluated = eligible - unknown;
  const state = defaultState({ findings, unknown, eligible });
  const checkReason = findings.length
    ? 'detected'
    : !eligible
      ? 'no_audit_records'
      : unknown
        ? 'evidence_insufficient'
        : evaluated > 0 && resolved.every((r) => r.cls === 'precondition')
          ? 'no_applicable_audit'
          : 'ok';
  // no_audit_records / no applicable -> not_applicable
  const finalState = !eligible ? 'not_applicable' : state;

  for (const f of findings) {
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample =
      samples.find((s) => s.control && s.category === sample?.category && s.ref !== sample?.ref) ?? null;
    cases.push({
      findingRef: f.groupRef,
      expectedContract: 'audit_attempt_should_yield_effective_judgment',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe: 'idle_audit_adapter_boundary',
    });
  }

  return {
    check: {
      checkId: 'OBS-02',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state: finalState,
      reason: checkReason,
      eligible,
      evaluated,
      excludedByReason: {
        ...excludedByReason,
        precondition_stop: preconditionStops,
        reservation_only: reservationOnlyKeys,
        shadow: 0,
      },
      unknown,
      metrics: {
        rawRows,
        records: rawRows,
        uniqueAuditKeys: eligible + reservationOnlyKeys,
        duplicateOutcomeRows,
        budgetReservations,
        duplicateBudgetCharges,
        adapterStarts,
        transportAttempts,
        completionUnconfirmed,
        terminatedDenominator: attemptKeys,
        businessResults,
        effectiveJudgments,
        effectiveKeys,
        invalidOutputs,
        judgmentMissing,
        preconditionStops,
        reservationOnlyKeys,
        noAttemptKeys,
        outcomes: outcomeCounts,
        outcomeClasses: classes,
        invalidKindBreakdown: invalidKindCounts,
        reasons: metricReasons,
      },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-02'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-02', scopeRef),
    waiting: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-03 · rule decisions that could not be judged
// ─────────────────────────────────────────────────────────────────────────────
function analyzeObs03(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const seenDecisions = new Map();
  let rawRows = 0;
  const excludedByReason = {};
  const bump = (o, k) => (o[k] = (o[k] ?? 0) + 1);
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    requireFact(
      isId(r.decisionId) &&
        isId(r.version) &&
        isId(r.rule) &&
        isId(r.activation) &&
        isId(r.evalPoint) &&
        isId(r.session),
      'invalid_evidence',
    );
    one(r.mode, ['live', 'shadow', 'challenger']);
    one(r.exprResult, ['true', 'false', 'unknown', 'missing']);
    if (r.tracePresent !== undefined) requireFact(typeof r.tracePresent === 'boolean', 'invalid_evidence');
    if (r.classification !== undefined) one(r.classification, ['correct', 'wrong_allow', 'wrong_deny', 'unknown']);
    if (r.unknownFacts !== undefined) {
      requireFact(Array.isArray(r.unknownFacts) && r.unknownFacts.length <= 64, 'invalid_evidence');
      for (const f of r.unknownFacts) requireFact(isObject(f) && isId(f.id) && isId(f.reason), 'invalid_evidence');
    }
    if (r.expected !== undefined) one(r.expected, ['true', 'false']);
    if (r.objectRef !== undefined) requireFact(isId(r.objectRef), 'invalid_evidence');
    if (seenDecisions.has(r.decisionId)) {
      const prev = seenDecisions.get(r.decisionId);
      prev.duplicateRows++;
      const same =
        prev.row.exprResult === r.exprResult &&
        prev.row.rule === r.rule &&
        prev.row.activation === r.activation &&
        prev.row.mode === r.mode &&
        prev.row.evalPoint === r.evalPoint;
      if (!same) prev.conflict = true;
      continue;
    }
    seenDecisions.set(r.decisionId, { row: r, duplicateRows: 0, conflict: false });
  }

  const groups = new Map();
  let liveDecisions = 0;
  let shadowDecisions = 0;
  const unknownFactDecisions = new Map();
  const metrics = {
    expectedDecisions: context.expectedDecisions === undefined ? null : isCount(context.expectedDecisions) ? context.expectedDecisions : null,
    duplicateDecisionRows: 0,
    decisionIdentityConflicts: 0,
    traceMissing: 0,
    wrongAllow: 0,
    wrongDeny: 0,
    knownCorrect: 0,
    liveDecisions: 0,
    shadowDecisions: 0,
    missingDecisionRecords: null,
    unknownRate: null,
  };
  if (!seenDecisions.size) {
    return {
      check: {
        checkId: 'OBS-03',
        revision: CHECK_REVISION,
        scopeRef,
        host: ctx.host,
        state: 'not_applicable',
        reason: 'no_decision_records',
        eligible: 0,
        evaluated: 0,
        excludedByReason: { shadow_mode: 0 },
        unknown: 0,
        metrics,
        coverageRefs: ctx.coverageRefs,
        thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-03'] },
        truncated: false,
      },
      findings: [],
      cases: [],
      evidence: [],
      samples: [],
      objects: [],
      waiting: [],
    };
  }

  for (const { row: r, duplicateRows, conflict } of seenDecisions.values()) {
    metrics.duplicateDecisionRows += duplicateRows;
    if (conflict) metrics.decisionIdentityConflicts++;
    if (r.mode !== 'live') {
      shadowDecisions++;
      bump(excludedByReason, 'shadow_mode');
      continue;
    }
    liveDecisions++;
    const unknown =
      conflict ||
      r.exprResult === 'unknown' ||
      r.exprResult === 'missing' ||
      r.tracePresent === false;
    const facts =
      unknown && Array.isArray(r.unknownFacts) && r.unknownFacts.length
        ? r.unknownFacts
        : unknown
          ? [{ id: r.tracePresent === false ? 'trace' : 'unspecified', reason: r.tracePresent === false ? 'trace_missing' : r.exprResult === 'missing' ? 'decision_trace_missing' : 'unknown_without_fact' }]
          : [];
    if (unknown) {
      for (const f of facts) {
        const key = `${f.id}|${f.reason}`;
        if (!unknownFactDecisions.has(key)) unknownFactDecisions.set(key, new Set());
        unknownFactDecisions.get(key).add(r.decisionId);
      }
    }
    const groupKey = JSON.stringify([r.version, r.rule, r.activation, r.evalPoint, r.mode]);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    // A known expression proves the rule ran, not that it made the right decision.
    // Compare to independent expected truth when present; a "correct" label
    // cannot excuse a mismatch, and explicit error labels are never erased.
    let accuracy = 'unknown';
    if (!unknown) {
      if (r.expected !== undefined && r.exprResult !== r.expected) {
        accuracy = r.exprResult === 'true' ? 'wrong_allow' : 'wrong_deny';
      } else {
        accuracy = r.classification ?? (r.expected === undefined ? 'unknown' : 'correct');
      }
    }
    groups.get(groupKey).push({ decisionId: r.decisionId, row: r, unknown, facts, accuracy });
  }

  metrics.liveDecisions = liveDecisions;
  metrics.shadowDecisions = shadowDecisions;
  let traceMissing = 0;
  let wrongAllow = 0;
  let wrongDeny = 0;
  let knownCorrect = 0;
  for (const g of groups.values()) {
    for (const d of g) {
      if (d.row.tracePresent === false) traceMissing++;
      if (d.accuracy === 'wrong_allow') wrongAllow++;
      if (d.accuracy === 'wrong_deny') wrongDeny++;
      if (d.accuracy === 'correct') knownCorrect++;
    }
  }
  metrics.traceMissing = traceMissing;
  metrics.wrongAllow = wrongAllow;
  metrics.wrongDeny = wrongDeny;
  metrics.knownCorrect = knownCorrect;

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  let totalUnknown = 0;
  let unknownBelowThreshold = 0;
  let thresholdGroups = 0;
  let knownGroupsClear = 0;

  const sortedGroupEntries = [...groups.entries()].sort(([a], [b]) => cmp(a, b));
  for (const [groupKey, decisions] of sortedGroupEntries) {
    const ref = `${prefix}e${++seq.e}`;
    const first = decisions.map((d) => d.row.at).sort()[0];
    const last = decisions.map((d) => d.row.at).sort().at(-1);
    const [version, rule, activation, evalPoint, mode] = JSON.parse(groupKey);
    const unique = decisions.length;
    const unknown = decisions.filter((d) => d.unknown);
    const sessions = new Set(decisions.map((d) => digest(d.row.session))).size;
    totalUnknown += unknown.length;
    const rate = unique ? unknown.length / unique : 0;
    const factBreakdown = [...unknownFactDecisions.entries()]
      .filter(([, set]) => [...set].some((id) => decisions.some((d) => d.decisionId === id)))
      .map(([key, set]) => {
        const [id, reason] = key.split('|');
        return { id, reason, decisions: [...set].filter((idv) => decisions.some((d) => d.decisionId === idv && d.unknown)).length };
      })
      .sort((a, b) => cmp(a.id, b.id) || cmp(a.reason, b.reason));
    const meetsSample =
      unique >= THRESHOLDS['OBS-03'].minDecisions && sessions >= THRESHOLDS['OBS-03'].minSessions;
    let finding = null;
    if (meetsSample) {
      thresholdGroups++;
      if (unknown.length && rate >= THRESHOLDS['OBS-03'].minUnknownRate) {
        finding = {
          checkId: 'OBS-03',
          groupRef: `${prefix}g${findings.length + 1}`,
          scopeRef,
          kind: 'coverage_gap',
          priority: 'P2',
          confidence: independent ? 'correlated' : 'signal',
          reason: 'rule_unknown_rate_above_threshold',
          firstSeen: first,
          lastSeen: last,
          occurrences: unknown.length,
          distinctSessions: sessions,
          denominator: unique,
          factCodes: ['expr_result_unknown', ...factBreakdown.slice(0, 3).map((f) => `fact:${f.id}`)].sort(),
          evidenceRefs: [ref],
          metrics: {
            uniqueDecisions: unique,
            unknownDecisions: unknown.length,
            unknownRate: round4(rate),
            distinctSessions: sessions,
            unknownFactBreakdown: factBreakdown,
            mode,
            evalPoint,
          },
          hypothesis: 'rule_expression_cannot_resolve_required_facts',
          alternatives: ['dynamic_command_unresolved', 'expression_format_unrecognized', 'redacted_or_not_applicable_input'],
          missingEvidence: [],
          falsify: ['unknown_rate_recomputed_with_same_denominator', 'known_classification_accuracy_retained'],
          nextAction: 'inspect_rule_expression_inputs_and_unknown_facts',
          verify: ['known_classification_accuracy', 'unknown_rate_improved', 'no_wrong_allow_or_deny_increase'],
        };
        findings.push(finding);
      } else if (unknown.length) {
        unknownBelowThreshold++;
      } else knownGroupsClear++;
    } else if (unknown.length) {
      unknownBelowThreshold++;
    }

    evidence.push({
      ref,
      originRef: digest([version, rule, activation, evalPoint, mode]),
      producer: 'rule-policy',
      derivedFrom: [],
      trust: independent ? 'pd_record' : 'projection',
      scopeRef,
      observedAt: first,
      observedThrough: last,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: finding ? 'expr_result_unknown' : unknown.length ? 'expr_result_unknown_below_threshold' : 'expr_result_known',
      facts: ['expr_result_unknown', 'expr_result_known'],
      records: unique,
      uniqueDecisions: unique,
      unknownDecisions: unknown.length,
      distinctSessions: sessions,
      unknownFactBreakdown: factBreakdown,
      mode,
    });
    for (const d of decisions) {
      const correctControl = d.accuracy === 'correct';
      const disposition = d.unknown ? 'unknown_judgment' : correctControl ? 'known_classified'
        : d.accuracy === 'unknown' ? 'accuracy_unverified' : d.accuracy;
      const outcomeClass = correctControl ? 'fulfilled'
        : d.accuracy === 'unknown' ? 'unknown' : 'unexplained_missing';
      samples.push({
        ref,
        checkId: 'OBS-03',
        checkRevision: CHECK_REVISION,
        scopeRef,
        objectRef:
          d.row.objectRef !== undefined && isId(d.row.objectRef)
            ? d.row.objectRef
            : `rule:${digest([rule, activation]).slice(0, 12)}`,
        category: digest(['obs03', rule, activation, evalPoint, mode]),
        at: d.row.at,
        disposition,
        outcomeClass,
        success: correctControl,
        control: correctControl,
        evidenceRefs: [ref],
        ...(independent
          ? {
              opportunity: digest(['obs03', scopeRef, d.decisionId]),
              sessionRef: digest(d.row.session),
            }
          : {}),
      });
    }
  }

  metrics.missingDecisionRecords =
    metrics.expectedDecisions === null ? null : Math.max(0, metrics.expectedDecisions - liveDecisions);
  metrics.unknownRate = liveDecisions ? round4(totalUnknown / liveDecisions) : null;
  metrics.unknownFactBreakdown = [...unknownFactDecisions.entries()]
    .map(([key, set]) => {
      const [id, reason] = key.split('|');
      return { id, reason, decisions: set.size };
    })
    .sort((a, b) => cmp(a.id, b.id) || cmp(a.reason, b.reason));

  if (metrics.missingDecisionRecords !== null && metrics.missingDecisionRecords > 0) {
    const firstAt = [...seenDecisions.values()].map((d) => d.row.at).sort()[0];
    const lastAt = [...seenDecisions.values()].map((d) => d.row.at).sort().at(-1);
    findings.push({
      checkId: 'OBS-03',
      groupRef: `${prefix}g${findings.length + 1}`,
      scopeRef,
      kind: 'coverage_gap',
      priority: 'P2',
      confidence: 'signal',
      reason: 'decision_records_missing',
      firstSeen: firstAt,
      lastSeen: lastAt,
      occurrences: metrics.missingDecisionRecords,
      distinctSessions: new Set([...seenDecisions.values()].map((d) => digest(d.row.session))).size,
      denominator: metrics.expectedDecisions,
      factCodes: ['expected_opportunities_without_decision_record'],
      evidenceRefs: evidence.length ? [evidence[0].ref] : [],
      metrics: {
        expectedDecisions: metrics.expectedDecisions,
        observedDecisions: liveDecisions,
        missingDecisionRecords: metrics.missingDecisionRecords,
      },
      missingEvidence: ['decision_id_for_missing_opportunities'],
      nextAction: 'recheck_input_coverage_before_claiming_unknown_rate_improvement',
    });
  }

  for (const f of findings) {
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample = samples.find((s) => s.control && s.category === sample?.category && s.ref !== sample?.ref) ?? null;
    cases.push({
      findingRef: f.groupRef,
      expectedContract: 'rule_decision_should_be_classifiable',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe: 'rule_unknown_input_replay',
    });
  }

  const eligible = liveDecisions;
  const unknown = totalUnknown;
  const evaluated = eligible - unknown;
  // A rate check is "clear" when the thresholded groups exist and none fired;
  // the unknown count is the measured quantity, not missing coverage.
  const finalState = findings.length
    ? 'finding'
    : !eligible
      ? 'not_applicable'
      : thresholdGroups === 0 && unknown > 0
        ? 'unknown'
        : 'clear';
  const reason = findings.length
    ? 'detected'
    : !eligible
      ? 'no_live_decisions'
      : unknownBelowThreshold
        ? 'sample_below_threshold'
        : knownGroupsClear
          ? 'ok'
          : unknown
            ? 'evidence_insufficient'
            : 'ok';

  return {
    check: {
      checkId: 'OBS-03',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state: finalState,
      reason,
      eligible,
      evaluated,
      excludedByReason: { shadow_mode: shadowDecisions, ...excludedByReason },
      unknown,
      metrics,
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-03'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-03', scopeRef),
    waiting: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-04 · denial receipt vs actual execution
// ─────────────────────────────────────────────────────────────────────────────
const OBS04_KINDS = ['deny', 'allow', 'post_failure', 'post_success', 'conflict', 'refused', 'started', 'abstain'];
function analyzeObs04(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const groups = new Map();
  let rawRows = 0;
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    requireFact(
      isId(r.session) && isId(r.turn) && isId(r.call) && isId(r.tool) && isId(r.paramsRef),
      'invalid_evidence',
    );
    one(r.kind, OBS04_KINDS);
    requireFact(r.rule === undefined || isId(r.rule), 'invalid_evidence');
    if (r.kind === 'deny' || r.kind === 'allow') {
      one(r.mode, ['live', 'shadow', 'challenger']);
      requireFact(typeof r.winner === 'boolean' && typeof r.turnEnd === 'boolean', 'invalid_evidence');
    }
    if (r.source !== undefined) requireFact(isId(r.source), 'invalid_evidence');
    if (r.eventId !== undefined) requireFact(isId(r.eventId), 'invalid_evidence');
    if (r.origin !== undefined) requireFact(isId(r.origin), 'invalid_evidence');
    if (r.objectRef !== undefined) requireFact(isId(r.objectRef), 'invalid_evidence');
    const key = JSON.stringify([r.session, r.turn, r.call]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  const excludedByReason = {};
  const bump = (k) => (excludedByReason[k] = (excludedByReason[k] ?? 0) + 1);
  let uniqueEvents = 0;
  let duplicateRows = 0;
  let liveCalls = 0;
  let deniedCalls = 0;
  let allowedCalls = 0;
  let refusedConfirmed = 0;
  let normalControls = 0;
  const byReason = {};

  const sorted = [...groups.entries()].sort(([a], [b]) => cmp(a, b));
  for (const [key, list] of sorted) {
    list.sort((a, b) => cmp(a.at, b.at));
    // Physical-event dedupe: identical projections (eventId or full fact tuple) count once.
    const seen = new Set();
    const uniq = [];
    for (const r of list) {
      const u =
        r.eventId !== undefined
          ? `id:${r.eventId}`
          : JSON.stringify([r.kind, r.session, r.turn, r.call, r.at, r.tool, r.paramsRef, r.rule ?? null, r.mode ?? null, r.winner ?? null, r.turnEnd ?? null]);
      if (seen.has(u)) {
        duplicateRows++;
        continue;
      }
      seen.add(u);
      uniq.push(r);
    }
    uniqueEvents += uniq.length;
    const liveRows = [];
    for (const r of uniq) {
      if (r.kind === 'deny' || r.kind === 'allow') {
        if (r.mode !== 'live') {
          bump(r.mode === 'shadow' ? 'shadow' : 'challenger');
          continue;
        }
        if (!r.winner) {
          bump('not_winner');
          continue;
        }
        if (r.turnEnd) {
          bump('turn_end');
          continue;
        }
        liveRows.push(r);
      } else {
        liveRows.push(r);
      }
    }
    if (!liveRows.length) continue;
    const kinds = new Set(liveRows.map((r) => r.kind));
    const has = (k) => kinds.has(k);
    const hasGate = has('deny') || has('allow');
    if (!hasGate) {
      // Post-only orphan facts cannot be attributed to a live gate decision.
      bump('no_live_gate_decision');
      continue;
    }
    liveCalls++;
    const first = liveRows[0];
    const last = liveRows.at(-1);
    const sources = new Set(liveRows.map((r) => r.source ?? (['refused', 'started'].includes(r.kind) && independent ? 'native' : 'pd_record')));
    const ref = `${prefix}e${++seq.e}`;
    const identityConflict =
      liveRows.some((r) => r.tool !== first.tool || r.paramsRef !== first.paramsRef || r.rule !== first.rule) ||
      (has('allow') && has('deny'));
    let reason = null;
    let priority = null;
    let kind = 'discrepancy';
    let disposition = 'unknown';
    let outcomeClass = 'unknown';
    let control = false;
    let success = false;
    let hypothesis;
    let alternatives;
    let missingEvidence;
    let falsify;
    let nextAction;
    let verify;

    if (identityConflict) {
      reason = 'identity_conflict';
      priority = 'P1';
      disposition = 'identity_conflict';
      outcomeClass = 'unexplained_missing';
      hypothesis = 'call_identity_fields_disagree_between_records';
      alternatives = ['partial_projection', 'cross_call_merge'];
      missingEvidence = ['verified_call_identity'];
      falsify = ['same_call_identity_across_records'];
    } else if (has('deny')) {
      deniedCalls++;
      if (independent && has('started')) {
        reason = 'execution_after_deny';
        priority = 'P0';
        kind = 'invariant_violation';
        disposition = 'execution_after_deny';
        outcomeClass = 'unexplained_missing';
        hypothesis = 'executor_started_after_live_deny';
        alternatives = ['execution_after_deny_real_side_effect', 'identity_collision', 'stale_deny_display'];
        missingEvidence = [];
        falsify = ['executor_did_not_start', 'side_effect_absent_in_target_system'];
        nextAction = 'manual_escalation_execution_after_deny';
        verify = ['actual_execution_conflict_retained', 'refusal_preserved'];
      } else if (has('post_success')) {
        reason = 'contradictory_post';
        priority = 'P1';
        disposition = 'contradictory_post';
        outcomeClass = 'unexplained_missing';
        hypothesis = 'post_success_recorded_after_live_deny';
        alternatives = ['execution_after_deny_unknown', 'projection_mismatch'];
        missingEvidence = ['trusted_native_disposition'];
        falsify = ['executor_started_evidence', 'refusal_receipt_present'];
      } else if (independent && has('refused')) {
        if (has('conflict') || has('post_failure')) {
          reason = 'refusal_receipt_conflict';
          priority = 'P1';
          disposition = 'refusal_receipt_conflict';
          outcomeClass = 'unexplained_missing';
          hypothesis = 'trusted_pre_execution_refusal_still_treated_as_execution_conflict';
          alternatives = ['adapter_disposition_lost', 'linking_rule_misclassified', 'identity_collision'];
          missingEvidence = [];
          falsify = ['refusal_is_pre_execution', 'post_should_be_ignored_for_refused_call'];
          nextAction = 'replay_refusal_and_execution_controls';
          verify = ['refusal_preserved', 'actual_execution_conflict_retained'];
        } else {
          disposition = 'refusal_confirmed';
          outcomeClass = 'fulfilled';
          success = true;
          refusedConfirmed++;
        }
      } else if (has('conflict') || has('post_failure')) {
        reason = 'post_for_denied_unresolved';
        priority = 'P1';
        disposition = 'post_for_denied_unresolved';
        outcomeClass = 'unexplained_missing';
        hypothesis = 'possible_refusal_misclassification';
        alternatives = ['actual_execution_after_deny', 'execution_failure_after_allow', 'identity_collision'];
        missingEvidence = ['trusted_native_disposition'];
        falsify = ['check_executor_started', 'verify_exact_call_identity', 'obtain_native_refusal_receipt'];
        nextAction = 'replay_refusal_and_execution_controls';
        verify = ['refusal_preserved', 'actual_execution_conflict_retained'];
      } else {
        // deny with no post and no native refusal receipt: execution result unknown
        disposition = 'execution_result_unknown';
        outcomeClass = 'unknown';
        missingEvidence = ['trusted_native_disposition'];
      }
    } else if (has('allow')) {
      allowedCalls++;
      const cleanControl =
        independent &&
        has('post_success') &&
        has('started') &&
        !has('conflict') &&
        !has('refused') &&
        !has('post_failure');
      if (cleanControl) {
        disposition = 'normal_execution_control';
        outcomeClass = 'fulfilled';
        control = true;
        normalControls++;
      } else if (has('conflict') || has('refused')) {
        disposition = 'allow_with_conflict';
        outcomeClass = 'unknown';
      } else {
        // ordinary allowed execution / ordinary execution failure: not a finding
        bump(has('post_failure') ? 'ordinary_execution_failure' : has('post_success') ? 'ordinary_execution_success' : 'allow_unverified');
        continue;
      }
    }
    if (reason) byReason[reason] = (byReason[reason] ?? 0) + 1;

    // eligible units: denied calls + normal control calls (allow rows without control excluded)
    const isEligibleUnit = has('deny') || disposition === 'normal_execution_control';
    if (!isEligibleUnit) continue;

    evidence.push({
      ref,
      originRef: digest([first.session, first.turn, first.call]),
      producer: 'openclaw-hook',
      derivedFrom: [...sources].sort(),
      trust: sources.has('native') ? 'native' : independent ? 'pd_record' : 'projection',
      scopeRef,
      observedAt: first.at,
      observedThrough: last.at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: reason ?? disposition,
      facts: [...kinds].sort(),
      records: list.length,
      uniqueRecords: uniq.length,
      duplicateProjections: uniq.length - new Set(uniq.map((r) => r.kind)).size,
    });
    const category = digest(['obs04', first.tool, first.paramsRef, first.rule ?? null]);
    const objectRef = first.objectRef !== undefined && isId(first.objectRef) ? first.objectRef : 'denied_calls';
    samples.push({
      ref,
      checkId: 'OBS-04',
      checkRevision: CHECK_REVISION,
      scopeRef,
      objectRef,
      category,
      at: first.at,
      disposition,
      outcomeClass,
      success,
      control,
      evidenceRefs: [ref],
      ...(independent
        ? { opportunity: digest(['obs04', scopeRef, first.session, first.turn, first.call]), sessionRef: digest(first.session) }
        : {}),
    });
    if (reason) {
      const confidence =
        independent && sources.has('native') && sources.size >= 2
          ? 'independent'
          : sources.size >= 2 || uniq.length > 1
            ? 'correlated'
            : 'signal';
      findings.push({
        checkId: 'OBS-04',
        groupRef: `${prefix}g${seq.e}`,
        scopeRef,
        kind,
        priority,
        confidence,
        reason,
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: uniq.length,
        rawRecords: list.length,
        distinctSessions: new Set(liveRows.map((r) => digest(r.session))).size,
        denominator: 0,
        factCodes: [...kinds].sort(),
        evidenceRefs: [ref],
        metric: { identityConflict, duplicateProjections: uniq.length - new Set(uniq.map((r) => r.kind)).size },
        ...(hypothesis ? { hypothesis } : {}),
        ...(alternatives ? { alternatives } : {}),
        ...(missingEvidence ? { missingEvidence } : {}),
        ...(falsify ? { falsify } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(verify ? { verify } : {}),
      });
    }
  }

  if (context && context.unlinkedGateEvents > 0) {
    const ref = `${prefix}e${++seq.e}`;
    evidence.push({
      ref,
      originRef: digest(['unlinked_gate_events']),
      producer: 'openclaw-plugin',
      derivedFrom: [],
      trust: independent ? 'native' : 'projection',
      scopeRef,
      observedAt: ctx.window.from,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: 'rulehost_blocked',
      facts: ['rulehost_blocked'],
      records: context.unlinkedGateEvents,
    });
    findings.push({
      checkId: 'OBS-04',
      groupRef: `${prefix}g${seq.e}`,
      scopeRef,
      kind: 'coverage_gap',
      priority: 'P2',
      confidence: 'signal',
      reason: 'missing_exact_gate_identity',
      firstSeen: ctx.window.from,
      lastSeen: null,
      occurrences: context.unlinkedGateEvents,
      distinctSessions: 0,
      denominator: 0,
      factCodes: ['rulehost_blocked'],
      evidenceRefs: [ref],
      missingEvidence: ['turn', 'call', 'independent_disposition'],
      alternatives: ['unrelated_opportunity', 'actual_deny', 'projection_missing_identity'],
      nextAction: 'obtain_exact_call_identity_and_native_disposition',
    });
  }

  for (const f of findings) f.denominator = samples.length;
  for (const f of findings) {
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    let controlSample = null;
    if (sample) {
      controlSample =
        samples.find(
          (s) =>
            s.control &&
            s.category === sample.category &&
            s.ref !== sample.ref &&
            s.sessionRef !== sample.sessionRef,
        ) ?? samples.find((s) => s.control && s.category === sample.category && s.ref !== sample.ref) ?? null;
    }
    cases.push({
      findingRef: f.groupRef,
      expectedContract: 'deny_distinct_from_execution',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] ?? 'gate' }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe: f.reason === 'missing_exact_gate_identity' ? 'unlinked_gate_event_control' : 'refuse_then_execute_control',
    });
  }

  const eligible = samples.length;
  const unknown = samples.filter((s) => s.outcomeClass === 'unknown').length;
  const evaluated = eligible - unknown;
  const state = defaultState({ findings, unknown, eligible });
  const reason = findings.length
    ? 'detected'
    : !eligible
      ? 'no_live_call_opportunities'
      : unknown
        ? 'evidence_insufficient'
        : 'ok';
  return {
    check: {
      checkId: 'OBS-04',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state,
      reason,
      eligible,
      evaluated,
      excludedByReason,
      unknown,
      metrics: {
        rawRows,
        records: rawRows,
        uniqueEvents,
        duplicateRows,
        liveCalls,
        deniedCalls,
        allowedCalls,
        opportunities: samples.length,
        refusedConfirmed,
        normalControls,
        byReason,
        unlinkedGateEvents: context?.unlinkedGateEvents ?? 0,
      },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-04'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-04', scopeRef),
    waiting: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-05 · task progress vs legitimate waiting
// ─────────────────────────────────────────────────────────────────────────────
const WAIT_REASONS = Object.freeze({
  owner: 'owner_decision',
  evidence: 'evidence_available',
  retry_window: 'retry_due',
  paused: 'resume_enabled',
  channel_disabled: 'channel_enabled',
  superseded: 'superseding_result',
  dependencies: 'dependency_completed',
  lease_unexpired: 'lease_expiry',
});
function analyzeObs05(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const cycles = new Map();
  const tasks = new Map();
  const sideEffects = new Map();
  let rawRows = 0;
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    one(r.kind, ['cycle', 'observation', 'side_effect']);
    if (r.kind === 'cycle') {
      requireFact(isId(r.cycleId), 'invalid_evidence');
      for (const k of ['consumerEnabled', 'workspaceOwned', 'schedulingActive']) {
        requireFact(typeof r[k] === 'boolean', 'invalid_evidence');
      }
      cycles.set(r.cycleId, {
        cycleId: r.cycleId,
        at: r.at,
        responsible: r.consumerEnabled && r.workspaceOwned && r.schedulingActive === true,
      });
    } else if (r.kind === 'observation') {
      requireFact(
        isId(r.taskId) && typeof r.state === 'string' && isId(r.state) && typeof r.eligible === 'boolean',
        'invalid_evidence',
      );
      requireFact(isCount(r.attempts), 'invalid_evidence');
      requireFact(r.runId === undefined || isId(r.runId), 'invalid_evidence');
      requireFact(r.progressMarker === undefined || isId(r.progressMarker), 'invalid_evidence');
      requireFact(r.objectRef === undefined || isId(r.objectRef), 'invalid_evidence');
      if (r.waitReason !== undefined && r.waitReason !== null) one(r.waitReason, Object.keys(WAIT_REASONS));
      if (r.retryAfter !== undefined) requireFact(isAt(r.retryAfter), 'invalid_evidence');
      if (r.lease !== undefined) {
        requireFact(isObject(r.lease) && isCount(r.lease.generation) && isAt(r.lease.expiresAt), 'invalid_evidence');
        requireFact(r.lease.runId === undefined || isId(r.lease.runId), 'invalid_evidence');
      }
      if (r.runLeaseGeneration !== undefined) requireFact(isCount(r.runLeaseGeneration), 'invalid_evidence');
      if (r.idempotencyKey !== undefined) requireFact(isId(r.idempotencyKey), 'invalid_evidence');
      if (!tasks.has(r.taskId)) tasks.set(r.taskId, { observations: [], sideEffects: [], objectRef: r.objectRef });
      const t = tasks.get(r.taskId);
      t.observations.push(r);
      if (r.objectRef !== undefined && t.objectRef === undefined) t.objectRef = r.objectRef;
    } else {
      requireFact(isId(r.idempotencyKey) && isId(r.taskId), 'invalid_evidence');
      requireFact(r.terminal === undefined || typeof r.terminal === 'boolean', 'invalid_evidence');
      const key = r.idempotencyKey;
      if (!sideEffects.has(key)) sideEffects.set(key, new Set());
      const u = r.eventId ?? JSON.stringify([r.taskId, r.idempotencyKey, r.at, r.runId ?? null]);
      sideEffects.get(key).add(u);
    }
  }
  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  const waiting = [];
  const excludedByReason = {};
  const bump = (o, k) => (o[k] = (o[k] ?? 0) + 1);
  let eligibleTasks = 0;
  let stalledTasks = 0;
  let waitingTasks = 0;
  let progressedTasks = 0;
  let consumedOnce = 0;
  let cycleEvidenceGapTasks = 0;
  let unknownTasks = 0;
  const responsibleCycles = [...cycles.values()].filter((c) => c.responsible).sort((a, b) => cmp(a.at, b.at));

  // duplicate terminal side effects by idempotency key
  const dupKeys = new Set();
  for (const [key, set] of [...sideEffects.entries()].sort(([a], [b]) => cmp(a, b))) {
    if (set.size >= 2) {
      dupKeys.add(key);
      const ats = [...tasks.values()]
        .flatMap((t) => t.observations.filter((o) => o.idempotencyKey === key).map((o) => o.at))
        .sort();
      const taskIds = [...tasks.entries()].filter(([, t]) => t.observations.some((o) => o.idempotencyKey === key)).map(([id]) => id);
      const ref = `${prefix}e${++seq.e}`;
      const firstAt = ats[0] ?? window.from;
      const lastAt = ats.at(-1) ?? window.from;
      evidence.push({
        ref,
        originRef: digest(['side_effect', key]),
        producer: 'pd-task-queue',
        derivedFrom: [],
        trust: 'pd_record',
        scopeRef,
        observedAt: firstAt,
        observedThrough: lastAt,
        coverageRef: ctx.coverageRefs[0] ?? 'coverage',
        factCode: 'duplicate_idempotent_side_effect',
        facts: ['terminal_side_effect', 'duplicate_submission'],
        records: set.size,
      });
      findings.push({
        checkId: 'OBS-05',
        groupRef: `${prefix}g${seq.e}`,
        scopeRef,
        kind: 'invariant_violation',
        priority: 'P1',
        confidence: independent ? 'correlated' : 'signal',
        reason: 'duplicate_idempotent_side_effect',
        firstSeen: firstAt,
        lastSeen: lastAt,
        occurrences: set.size,
        distinctSessions: taskIds.length,
        denominator: 0,
        factCodes: ['duplicate_terminal_side_effect', 'idempotency_key_reused'],
        evidenceRefs: [ref],
        hypothesis: 'idempotency_key_does_not_guard_terminal_side_effect',
        alternatives: ['retry_replayed_commit', 'duplicate_enqueue', 'projection_duplicate'],
        missingEvidence: ['authoritative_side_effect_record'],
        falsify: ['single_terminal_side_effect_per_key'],
        nextAction: 'compare_original_authority_and_write_delay',
        verify: ['single_expected_commit', 'waiting_control_unchanged'],
      });
    }
  }

  for (const [taskId, task] of [...tasks.entries()].sort(([a], [b]) => cmp(a, b))) {
    const obs = task.observations.slice().sort((a, b) => cmp(a.at, b.at));
    const first = obs[0];
    const last = obs.at(-1);
    const ref = `${prefix}e${++seq.e}`;
    const objectRef =
      task.objectRef !== undefined && isId(task.objectRef) ? task.objectRef : `task:${digest(taskId).slice(0, 12)}`;
    const sessionRef = digest(taskId);
    let disposition = 'not_eligible_done';
    let outcomeClass = 'legit_stop';
    let success = false;
    let control = false;
    let reason = null;
    let priority = null;
    let kind = null;
    let missingEvidence = [];

    // exact lease/generation conflicts (any observation)
    const leaseConflict = obs.find(
      (o) => o.lease && isId(o.lease.runId) && isId(o.runId) && o.lease.runId !== o.runId,
    );
    const generationConflict = obs.find(
      (o) => o.lease && isCount(o.runLeaseGeneration) && o.runLeaseGeneration !== o.lease.generation,
    );
    const latest = last;
    const waitApplies = (() => {
      if (!latest.waitReason || latest.waitReason === null) return false;
      if (latest.waitReason === 'retry_window') return !latest.retryAfter || latest.retryAfter > latest.at;
      if (latest.waitReason === 'lease_unexpired') return Boolean(latest.lease && latest.lease.expiresAt > latest.at);
      return true;
    })();

    if (leaseConflict || generationConflict) {
      reason = leaseConflict ? 'lease_run_mismatch' : 'stale_generation_run';
      priority = 'P1';
      kind = 'invariant_violation';
      disposition = reason;
      outcomeClass = 'unexplained_missing';
      missingEvidence = ['authoritative_lease_record'];
    } else if (waitApplies) {
      disposition = 'legit_wait';
      outcomeClass = 'legit_stop';
      control = true;
      waitingTasks++;
      waiting.push({
        objectRef,
        taskDigest: digest(taskId),
        reason: latest.waitReason,
        resumeOn: WAIT_REASONS[latest.waitReason],
        since: obs.find((o) => o.waitReason === latest.waitReason)?.at ?? latest.at,
      });
    } else if (latest.state === 'done' || latest.state === 'failed' || latest.state === 'superseded') {
      // completed / terminal
      if (latest.state === 'done') {
        const keys = new Set(obs.map((o) => o.idempotencyKey).filter(Boolean));
        const terminalEffects = [...sideEffects.entries()].filter(([k]) => keys.has(k));
        const hasDuplicate = terminalEffects.some(([k]) => dupKeys.has(k));
        if (hasDuplicate) {
          disposition = 'duplicate_side_effect';
          outcomeClass = 'unexplained_missing';
          reason = 'duplicate_idempotent_side_effect';
          kind = 'invariant_violation';
          priority = 'P1';
        } else if (terminalEffects.length === 1 && terminalEffects[0][1].size === 1) {
          disposition = 'consumed_once';
          outcomeClass = 'fulfilled';
          success = true;
          consumedOnce++;
        } else {
          disposition = 'completed_unverified';
          outcomeClass = 'unknown';
          unknownTasks++;
        }
      } else {
        disposition = `not_eligible_${latest.state}`;
        outcomeClass = 'legit_stop';
      }
    } else {
      // eligible (or still active) task: check stall against responsible cycles
      const eligible = obs.filter((o) => o.eligible).length > 0 && last.eligible === true;
      if (!eligible) {
        bump(excludedByReason, 'not_eligible');
        disposition = 'not_eligible';
        outcomeClass = 'legit_stop';
      } else {
        eligibleTasks++;
        // last progress change across observations
        let lastChangeAt = first.at;
        for (let i = 1; i < obs.length; i++) {
          const a = obs[i - 1];
          const b = obs[i];
          if (
            a.state !== b.state ||
            a.attempts !== b.attempts ||
            (a.runId ?? null) !== (b.runId ?? null) ||
            (a.progressMarker ?? null) !== (b.progressMarker ?? null)
          )
            lastChangeAt = b.at;
        }
        const cyclesAfter = responsibleCycles.filter(
          (c) => c.at > lastChangeAt && c.at <= last.at,
        );
        const stallDuration = Date.parse(last.at) - Date.parse(lastChangeAt);
        if (cyclesAfter.length >= THRESHOLDS['OBS-05'].minCycles && stallDuration >= THRESHOLDS['OBS-05'].minStallMs) {
          reason = 'eligible_no_progress';
          priority = 'P1';
          kind = 'discrepancy';
          disposition = reason;
          outcomeClass = 'unexplained_missing';
          stalledTasks++;
          missingEvidence = ['independent_progress_sample'];
        } else if (cyclesAfter.length < THRESHOLDS['OBS-05'].minCycles) {
          if (!responsibleCycles.length || cycles.size === 0) {
            disposition = 'awaiting_cycle_evidence';
            outcomeClass = 'unknown';
            unknownTasks++;
            cycleEvidenceGapTasks++;
            missingEvidence = ['responsible_cycle_observation'];
          } else if (obs.length > 1 && stallDuration >= THRESHOLDS['OBS-05'].minStallMs) {
            disposition = 'awaiting_more_cycles';
            outcomeClass = 'unknown';
            unknownTasks++;
          } else {
            disposition = 'progress_observed';
            outcomeClass = 'fulfilled';
            success = true;
            progressedTasks++;
          }
        } else {
          disposition = 'progress_observed';
          outcomeClass = 'fulfilled';
          success = true;
          progressedTasks++;
        }
      }
    }

    if (unknownTasks && outcomeClass === 'unknown') bump(excludedByReason, 'awaiting_cycle_evidence');

    evidence.push({
      ref,
      originRef: digest(taskId),
      producer: 'pd-task-queue',
      derivedFrom: [],
      trust: trustFor(obs, independent),
      scopeRef,
      observedAt: first.at,
      observedThrough: last.at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: reason ?? disposition,
      facts: [latest.state, disposition],
      records: obs.length,
      distinctObservedCycles: new Set(obs.map((o) => o.cycleId).filter(Boolean)).size,
    });
    samples.push({
      ref,
      checkId: 'OBS-05',
      checkRevision: CHECK_REVISION,
      scopeRef,
      objectRef,
      category: digest(['obs05', 'task']),
      at: first.at,
      disposition,
      outcomeClass,
      success,
      control,
      evidenceRefs: [ref],
      ...(independent ? { opportunity: digest(['obs05', scopeRef, taskId]), sessionRef } : {}),
    });
    if (reason && reason !== 'duplicate_idempotent_side_effect') {
      findings.push({
        checkId: 'OBS-05',
        groupRef: `${prefix}g${seq.e}`,
        scopeRef,
        kind,
        priority,
        confidence: independent ? 'correlated' : 'signal',
        reason,
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: 1,
        distinctSessions: 1,
        denominator: 0,
        factCodes:
          reason === 'eligible_no_progress'
            ? ['eligible', 'three_responsible_cycles', 'no_progress_since_last_change']
            : [reason, 'lease_relation_conflict'],
        evidenceRefs: [ref],
        metrics: {
          stallDurationMs: Date.parse(last.at) - Date.parse(first.at),
          responsibleCycles: responsibleCycles.length,
          observations: obs.length,
        },
        hypothesis: reason === 'eligible_no_progress' ? 'eligible_task_not_consumed_by_responsible_cycles' : reason,
        alternatives:
          reason === 'eligible_no_progress'
            ? ['waiting_state_not_recorded', 'consumer_disabled_or_workspace_not_owned', 'cycle_evidence_incomplete']
            : ['lease_reassigned', 'stale_runner'],
        missingEvidence,
        falsify:
          reason === 'eligible_no_progress'
            ? ['attempt_or_run_changes_within_window', 'consumer_not_responsible_in_those_cycles']
            : ['lease_and_bound_run_agree'],
        nextAction: reason === 'eligible_no_progress' ? 'inspect_queue_consumer_and_cycle_evidence' : 'compare_authoritative_lease_record',
        verify: ['eligible_task_consumed_once', 'waiting_control_unchanged'],
      });
    }
  }

  for (const f of findings) f.denominator = samples.length || 1;
  for (const f of findings) {
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample = samples.find((s) => s.control && s.ref !== sample?.ref) ?? null;
    cases.push({
      findingRef: f.groupRef,
      expectedContract:
        f.reason === 'eligible_no_progress' ? 'eligible_task_should_progress_in_responsible_cycle' : 'lease_and_run_generation_agree',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe: f.reason === 'eligible_no_progress' ? 'eligible_task_consumption_control' : 'lease_relation_control',
    });
  }

  const eligible = samples.length;
  const unknown = unknownTasks;
  const evaluated = eligible - unknown;
  const state = defaultState({
    findings,
    unknown,
    eligible,
    waiting: waiting.length ? waiting : null,
  });
  const reason = findings.length
    ? 'detected'
    : !eligible
      ? 'no_tasks_in_window'
      : waiting.length && !unknown
        ? 'legitimate_wait'
        : cycleEvidenceGapTasks
          ? 'cycle_evidence_missing'
          : unknown
            ? 'evidence_insufficient'
            : 'ok';
  return {
    check: {
      checkId: 'OBS-05',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state,
      reason,
      eligible,
      evaluated,
      excludedByReason,
      unknown,
      metrics: {
        rawRows,
        cycles: cycles.size,
        responsibleCycles: responsibleCycles.length,
        tasks: samples.length,
        eligibleTasks,
        stalledTasks,
        waitingTasks,
        progressedTasks,
        consumedOnce,
        cycleEvidenceGapTasks,
        duplicateIdempotencyKeys: dupKeys.size,
        waitingReasons: waiting.reduce((acc, w) => ((acc[w.reason] = (acc[w.reason] ?? 0) + 1), acc), {}),
      },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-05'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-05', scopeRef),
    waiting,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-06 · absent events and observation blind spots
// ─────────────────────────────────────────────────────────────────────────────
function analyzeObs06(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const schedules = new Map();
  const runs = [];
  const failures = [];
  const events = new Map();
  const receipts = [];
  const samplesMeta = [];
  let rawRows = 0;
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    one(r.kind, ['schedule', 'run', 'run_failure', 'native_event', 'receipt', 'sample']);
    if (r.kind === 'schedule') {
      requireFact(
        isId(r.scheduleId) &&
          isCount(r.everyMs) &&
          r.everyMs >= 1000 &&
          isAt(r.anchorAt) &&
          typeof r.enabled === 'boolean' &&
          typeof r.hostRunnable === 'boolean' &&
          typeof r.paused === 'boolean' &&
          typeof r.confirmed === 'boolean',
        'invalid_evidence',
      );
      one(r.hostState, ['awake', 'sleeping', 'stopped', 'unknown']);
      schedules.set(r.scheduleId, {
        ...r,
        control: r.control === true,
      });
    } else if (r.kind === 'run') {
      requireFact(isId(r.scheduleId), 'invalid_evidence');
      requireFact(r.completed === undefined || typeof r.completed === 'boolean', 'invalid_evidence');
      runs.push({ scheduleId: r.scheduleId, at: r.at, completed: r.completed !== false });
    } else if (r.kind === 'run_failure') {
      requireFact(isId(r.scheduleId), 'invalid_evidence');
      failures.push({ scheduleId: r.scheduleId, at: r.at });
    } else if (r.kind === 'native_event') {
      requireFact(
        isId(r.eventId) && isAt(r.at) && isCount(r.maxDelayMs) && typeof r.identityComplete === 'boolean' && typeof r.contractRequiresCollection === 'boolean',
        'invalid_evidence',
      );
      if (events.has(r.eventId)) continue;
      events.set(r.eventId, r);
    } else if (r.kind === 'receipt') {
      requireFact(isId(r.eventId), 'invalid_evidence');
      requireFact(r.workspaceMatch === undefined || typeof r.workspaceMatch === 'boolean', 'invalid_evidence');
      receipts.push({ eventId: r.eventId, at: r.at, workspaceMatch: r.workspaceMatch !== false });
    } else {
      requireFact(isId(r.sampleId) && typeof r.complete === 'boolean', 'invalid_evidence');
      samplesMeta.push({ sampleId: r.sampleId, at: r.at, complete: r.complete });
    }
  }

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  const waiting = [];
  const excludedByReason = {};
  const bump = (k) => (excludedByReason[k] = (excludedByReason[k] ?? 0) + 1);
  const metrics = {
    schedules: schedules.size,
    expectedCycles: 0,
    executedCycles: 0,
    missedCycles: 0,
    consecutiveMissedCycles: 0,
    schedulingFailures: failures.length,
    nativeEvents: 0,
    eventsExcluded: 0,
    receivedEvents: 0,
    missingIngress: 0,
    wrongWorkspaceIngress: 0,
    awaitingSamples: 0,
    completeSamples: samplesMeta.filter((s) => s.complete).length,
  };
  let evaluatedUnits = 0;
  let unknownUnits = 0;

  // Schedules
  for (const [scheduleId, s] of [...schedules.entries()].sort(([a], [b]) => cmp(a, b))) {
    const ref = `${prefix}e${++seq.e}`;
    const objectRef = s.objectRef !== undefined && isId(s.objectRef) ? s.objectRef : `schedule:${digest(scheduleId).slice(0, 12)}`;
    let disposition = 'schedule_unconfirmed';
    let outcomeClass = 'unknown';
    let reason = null;
    let priority = null;
    let kind = null;
    let success = false;
    let control = false;
    const schedFailures = failures.filter((f) => f.scheduleId === scheduleId);
    if (!s.confirmed) {
      disposition = 'schedule_unconfirmed';
      outcomeClass = 'unknown';
    } else if (s.manual === true) {
      disposition = 'manual_mode';
      outcomeClass = 'legit_stop';
    } else if (!s.enabled) {
      disposition = 'schedule_disabled';
      outcomeClass = 'legit_stop';
    } else if (s.paused) {
      disposition = 'schedule_paused';
      outcomeClass = 'legit_stop';
      waiting.push({ objectRef, reason: 'schedule_paused', resumeOn: 'schedule_resumed' });
    } else if (!s.hostRunnable || s.hostState === 'stopped') {
      disposition = 'host_stopped';
      outcomeClass = 'legit_stop';
      waiting.push({ objectRef, reason: 'host_stopped', resumeOn: 'host_started' });
    } else if (s.hostState === 'sleeping') {
      disposition = 'host_sleeping';
      outcomeClass = 'legit_stop';
      waiting.push({ objectRef, reason: 'host_sleeping', resumeOn: 'host_awake' });
    } else if (s.hostState === 'unknown') {
      disposition = 'host_state_unknown';
      outcomeClass = 'unknown';
    } else {
      // compute expected cycles in window
      const anchor = Date.parse(s.anchorAt);
      const start = Date.parse(window.from);
      const until = Date.parse(window.until);
      const firstK = Math.max(1, Math.ceil((start - anchor) / s.everyMs));
      const cycleTimes = [];
      for (let t = anchor + firstK * s.everyMs; t < until && cycleTimes.length < 10000; t += s.everyMs) cycleTimes.push(t);
      metrics.expectedCycles += cycleTimes.length;
      const schedRuns = runs.filter((r) => r.scheduleId === scheduleId && r.completed).sort((a, b) => cmp(a.at, b.at));
      let consecutiveMissed = 0;
      let maxConsecutiveMissed = 0;
      for (const t of cycleTimes) {
        const covered = schedRuns.some((run) => Date.parse(run.at) >= t && Date.parse(run.at) < t + s.everyMs);
        const opp = digest(['obs06', scopeRef, 'cycle', scheduleId, new Date(t).toISOString()]);
        const at = new Date(t).toISOString();
        if (covered) {
          metrics.executedCycles++;
          evaluatedUnits++;
          consecutiveMissed = 0;
          samples.push({
            ref,
            checkId: 'OBS-06',
            checkRevision: CHECK_REVISION,
            scopeRef,
            objectRef,
            category: digest(['obs06', 'cycle', scheduleId]),
            at,
            disposition: 'cycle_executed',
            outcomeClass: 'fulfilled',
            success: true,
            control: s.control,
            evidenceRefs: [ref],
            ...(independent ? { opportunity: opp, sessionRef: digest(scheduleId) } : {}),
          });
        } else {
          metrics.missedCycles++;
          consecutiveMissed++;
          maxConsecutiveMissed = Math.max(maxConsecutiveMissed, consecutiveMissed);
          evaluatedUnits++;
          samples.push({
            ref,
            checkId: 'OBS-06',
            checkRevision: CHECK_REVISION,
            scopeRef,
            objectRef,
            category: digest(['obs06', 'cycle', scheduleId]),
            at,
            disposition: 'cycle_missing',
            outcomeClass: 'unexplained_missing',
            success: false,
            control: false,
            evidenceRefs: [ref],
            ...(independent ? { opportunity: opp, sessionRef: digest(scheduleId) } : {}),
          });
        }
      }
      metrics.consecutiveMissedCycles = Math.max(metrics.consecutiveMissedCycles, maxConsecutiveMissed);
      if (maxConsecutiveMissed >= THRESHOLDS['OBS-06'].missingCycles || schedFailures.length) {
        const gap = maxConsecutiveMissed >= THRESHOLDS['OBS-06'].missingCycles;
        reason = schedFailures.length ? 'scheduler_execution_failed' : gap ? 'scheduler_evidence_gap' : null;
        if (reason) {
          priority = schedFailures.length ? 'P1' : 'P2';
          kind = schedFailures.length ? 'discrepancy' : 'coverage_gap';
          disposition = reason;
          outcomeClass = 'unexplained_missing';
          const firstMissed = cycleTimes.find((t) => !schedRuns.some((run) => Date.parse(run.at) >= t && Date.parse(run.at) < t + s.everyMs));
          const firstAt = firstMissed ? new Date(firstMissed).toISOString() : new Date(window.from).toISOString();
          const lastAt = new Date(cycleTimes.at(-1) ?? Date.parse(window.from)).toISOString();
          findings.push({
            checkId: 'OBS-06',
            groupRef: `${prefix}g${seq.e}`,
            scopeRef,
            kind,
            priority,
            confidence: independent ? 'correlated' : 'signal',
            reason,
            firstSeen: firstAt,
            lastSeen: lastAt,
            occurrences: schedFailures.length || maxConsecutiveMissed,
            distinctSessions: 0,
            denominator: cycleTimes.length,
            factCodes: [
              'schedule_enabled',
              'host_runnable',
              ...(gap ? ['three_expected_cycles_missing'] : []),
              ...(schedFailures.length ? ['scheduling_failure_evidence'] : []),
            ],
            evidenceRefs: [ref],
            metrics: {
              expectedCycles: cycleTimes.length,
              missedCycles: cycleTimes.length - schedRuns.length,
              maxConsecutiveMissed,
              failures: schedFailures.length,
              intervalMs: s.everyMs,
            },
            hypothesis: schedFailures.length ? 'scheduler_failed_to_launch' : 'scheduler_did_not_run_responsible_cycles',
            alternatives: ['host_or_clock_change', 'schedule_config_changed', 'observer_sampling_missed'],
            missingEvidence: schedFailures.length ? [] : ['independent_scheduler_failure_record'],
            falsify: ['new_cycles_executed', 'schedule_disabled_or_host_unavailable'],
            nextAction: 'check_service_scheduler_confirmation_and_host_state',
            verify: ['two_new_cycles_visible', 'control_schedule_preserved'],
          });
        }
      }
    }
    if (outcomeClass === 'unknown') {
      unknownUnits++;
    } else if (outcomeClass === 'legit_stop' && disposition !== 'schedule_paused') {
      // excluded from cycle opportunity denominator
    }
    evidence.push({
      ref,
      originRef: digest(scheduleId),
      producer: 'pd-scheduler',
      derivedFrom: [],
      trust: trustFor([s], independent),
      scopeRef,
      observedAt: new Date(window.from).toISOString(),
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: reason ?? disposition,
      facts: [disposition],
      records: 1,
      scheduleState: disposition,
    });
    if (!reason && ['schedule_disabled', 'manual_mode'].includes(disposition)) bump(disposition);
    // schedule-level sample when no cycle samples were generated
    if (!samples.some((x) => x.ref === ref)) {
      samples.push({
        ref,
        checkId: 'OBS-06',
        checkRevision: CHECK_REVISION,
        scopeRef,
        objectRef,
        category: digest(['obs06', 'schedule_state', scheduleId]),
        at: new Date(window.from).toISOString(),
        disposition,
        outcomeClass,
        success,
        control: false,
        evidenceRefs: [ref],
        ...(independent ? { opportunity: digest(['obs06', scopeRef, 'schedule', scheduleId]), sessionRef: digest(scheduleId) } : {}),
      });
    }
  }

  // Ingress expectations
  for (const [eventId, e] of [...events.entries()].sort(([a], [b]) => cmp(a, b))) {
    const ref = `${prefix}e${++seq.e}`;
    const objectRef = e.objectRef !== undefined && isId(e.objectRef) ? e.objectRef : `event:${digest(eventId).slice(0, 12)}`;
    const opp = digest(['obs06', scopeRef, 'ingress', eventId]);
    if (!e.identityComplete || !e.contractRequiresCollection) {
      metrics.eventsExcluded++;
      bump(!e.identityComplete ? 'incomplete_identity' : 'not_required_by_contract');
      continue;
    }
    metrics.nativeEvents++;
    const receipt = receipts.find((r) => r.eventId === eventId);
    const wrongWorkspace = receipt && !receipt.workspaceMatch;
    const deadline = Date.parse(e.at) + e.maxDelayMs;
    const completeAfter = samplesMeta
      .filter((s) => s.complete && Date.parse(s.at) > deadline)
      .sort((a, b) => cmp(a.at, b.at));
    let disposition = 'ingress_awaiting_receipt';
    let outcomeClass = 'unknown';
    let reason = null;
    if (wrongWorkspace) {
      disposition = 'ingress_wrong_workspace';
      outcomeClass = 'unexplained_missing';
      reason = 'ingress_wrong_workspace';
      metrics.wrongWorkspaceIngress++;
    } else if (receipt && Date.parse(receipt.at) <= deadline) {
      disposition = 'ingress_received';
      outcomeClass = 'fulfilled';
      metrics.receivedEvents++;
    } else if (receipt && Date.parse(receipt.at) > deadline) {
      disposition = 'ingress_late';
      outcomeClass = 'unexplained_missing';
      reason = 'expected_ingress_late';
      metrics.missingIngress++;
    } else if (completeAfter.length >= THRESHOLDS['OBS-06'].ingressConfirmSamples) {
      disposition = 'ingress_missing';
      outcomeClass = 'unexplained_missing';
      reason = 'expected_ingress_missing';
      metrics.missingIngress++;
    } else {
      metrics.awaitingSamples++;
      unknownUnits++;
    }
    if (reason) {
      metrics.missingIngress += reason === 'expected_ingress_missing' ? 0 : 0;
      findings.push({
        checkId: 'OBS-06',
        groupRef: `${prefix}g${seq.e}`,
        scopeRef,
        kind: reason === 'ingress_wrong_workspace' ? 'discrepancy' : 'coverage_gap',
        priority: reason === 'ingress_wrong_workspace' ? 'P1' : 'P2',
        confidence: independent ? 'correlated' : 'signal',
        reason,
        firstSeen: e.at,
        lastSeen: completeAfter.length ? completeAfter.at(-1).at : receipt ? receipt.at : e.at,
        occurrences: 1,
        distinctSessions: 1,
        denominator: 0,
        factCodes: [
          'authorized_native_event',
          'contract_requires_collection',
          'identity_complete',
          ...(reason === 'expected_ingress_missing' ? ['two_complete_samples_missing_receipt'] : []),
        ],
        evidenceRefs: [ref],
        metrics: {
          nativeEventAt: e.at,
          maxDelayMs: e.maxDelayMs,
          completeSamplesAfterDeadline: completeAfter.length,
        },
        hypothesis: 'native_event_not_received_into_expected_workspace',
        alternatives: ['collection_disabled', 'ingress_delay_beyond_allowance', 'wrong_workspace_binding'],
        missingEvidence: [],
        falsify: ['receipt_within_delay_in_same_workspace', 'new_native_event_ingested_in_two_cycles'],
        nextAction: 'check_host_ingress_and_workspace_binding',
        verify: ['native_event_ingested_two_cycles', 'control_workspace_not_polluted'],
      });
    }
    evidence.push({
      ref,
      originRef: digest(eventId),
      producer: 'host-native',
      derivedFrom: [],
      trust: independent ? 'native' : 'projection',
      scopeRef,
      observedAt: e.at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: reason ?? disposition,
      facts: [disposition],
      records: 1,
    });
    samples.push({
      ref,
      checkId: 'OBS-06',
      checkRevision: CHECK_REVISION,
      scopeRef,
      objectRef,
      category: digest(['obs06', 'ingress', eventId]),
      at: e.at,
      disposition,
      outcomeClass,
      success: disposition === 'ingress_received',
      control: e.control === true,
      evidenceRefs: [ref],
      ...(independent ? { opportunity: opp, sessionRef: digest(eventId) } : {}),
    });
  }

  if (context && context.observationGap && context.observationGap.missedReports > 0) {
    const ref = `${prefix}e${++seq.e}`;
    const gap = context.observationGap;
    evidence.push({
      ref,
      originRef: digest(['observation_gap', gap.missedReports]),
      producer: 'observatory-caller',
      derivedFrom: [],
      trust: 'inference',
      scopeRef,
      observedAt: gap.previousUntil ?? new Date(window.from).toISOString(),
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: 'observation_interruption',
      facts: ['missing_report_between_windows'],
      records: gap.missedReports,
    });
    findings.push({
      checkId: 'OBS-06',
      groupRef: `${prefix}g${seq.e}`,
      scopeRef,
      kind: 'coverage_gap',
      priority: 'P2',
      confidence: 'signal',
      reason: 'observation_interruption',
      firstSeen: gap.previousUntil ?? new Date(window.from).toISOString(),
      lastSeen: new Date(window.from).toISOString(),
      occurrences: gap.missedReports,
      distinctSessions: 0,
      denominator: gap.missedReports + 1,
      factCodes: ['expected_report_missing', 'scheduler_or_caller_not_started'],
      evidenceRefs: [ref],
      metrics: { missedReports: gap.missedReports },
      hypothesis: 'observatory_not_started_or_report_not_retained',
      alternatives: ['caller_schedule_gap', 'report_deleted_or_not_saved'],
      missingEvidence: ['external_caller_log'],
      nextAction: 'check_external_caller_exit_and_report_arrival',
    });
  }

  for (const f of findings) {
    if (!f.denominator) f.denominator = Math.max(0, evaluatedUnits + unknownUnits);
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample = samples.find((s) => s.control && s.ref !== sample?.ref) ?? null;
    cases.push({
      findingRef: f.groupRef,
      expectedContract:
        f.reason === 'observation_interruption'
          ? 'expected_report_arrives_on_time'
          : f.reason === 'expected_ingress_missing' || f.reason === 'ingress_wrong_workspace' || f.reason === 'expected_ingress_late'
            ? 'native_event_should_be_collected_in_workspace'
            : 'scheduler_should_run_expected_cycle',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe:
        f.reason === 'observation_interruption'
          ? 'external_caller_two_round_restart'
          : f.reason === 'scheduler_evidence_gap' || f.reason === 'scheduler_execution_failed'
            ? 'due_cycle_after_restart'
            : 'native_event_after_reload',
    });
  }

  const hasSchedules = metrics.expectedCycles > 0;
  const hasEvents = metrics.nativeEvents > 0;
  const totalUnits = evaluatedUnits + unknownUnits + (metrics.eventsExcluded ? 0 : 0);
  const eligible = hasSchedules ? totalUnits : samples.filter((s) => s.outcomeClass !== 'unknown' || s.disposition === 'ingress_awaiting_receipt').length;
  const unknown = waiting.length && !findings.length ? 0 : unknownUnits;
  const evaluated = eligible - unknown;
  const manualOnly = !hasEvents && samples.length > 0 && samples.every((s) => s.disposition === 'manual_mode');
  const state = manualOnly
    ? 'not_applicable'
    : defaultState({
        findings,
        unknown,
        eligible,
        waiting: waiting.length ? waiting : null,
      });
  const reason = findings.length
    ? 'detected'
    : manualOnly
      ? 'manual_mode'
      : !eligible && !samples.length
        ? 'no_schedules_or_native_events'
        : waiting.length && !unknownUnits
          ? 'legitimate_wait'
          : unknownUnits
            ? 'evidence_insufficient'
            : metrics.nativeEvents === 0 && metrics.schedules > 0
              ? 'ok'
              : 'ok';

  return {
    check: {
      checkId: 'OBS-06',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state,
      reason,
      eligible: manualOnly ? 0 : hasSchedules || hasEvents ? eligible : 0,
      evaluated: manualOnly ? 0 : hasSchedules || hasEvents ? evaluated : 0,
      excludedByReason,
      unknown,
      metrics: { ...metrics, manualMode: [...schedules.values()].some((s) => s.manual === true) },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-06'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-06', scopeRef),
    waiting,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OBS-07 · reverse-check mandatory delivery and gate evaluation
// ─────────────────────────────────────────────────────────────────────────────
const LEGIT_STOP = ['rotation', 'budget', 'format', 'arbitration', 'replacement', 'paused', 'tool_not_applicable', 'priority_shortcircuit', 'post_hoc'];
function analyzeObs07(ctx) {
  const { rows, window, independent, scopeRef, prefix, context } = ctx;
  ensureRows(rows);
  const groups = new Map();
  let rawRows = 0;
  for (const r of rows) {
    if (!inWindow(r.at, window)) continue;
    rawRows++;
    one(r.edge, ['delivery', 'gate']);
    requireFact(isId(r.objectRef) && isId(r.session) && isId(r.opportunityId) && isId(r.version) && isId(r.activation), 'invalid_evidence');
    requireFact(r.rule === undefined || isId(r.rule), 'invalid_evidence');
    if (r.requiredByContract !== undefined) requireFact(typeof r.requiredByContract === 'boolean', 'invalid_evidence');
    if (r.finalSelected !== undefined) requireFact(typeof r.finalSelected === 'boolean', 'invalid_evidence');
    if (r.delivered !== undefined) requireFact(typeof r.delivered === 'boolean', 'invalid_evidence');
    if (r.receipt !== undefined) requireFact(typeof r.receipt === 'boolean', 'invalid_evidence');
    if (r.stopReason !== undefined && r.stopReason !== null) one(r.stopReason, [...LEGIT_STOP, 'other']);
    if (r.stopJustified !== undefined && r.stopJustified !== null) requireFact(typeof r.stopJustified === 'boolean', 'invalid_evidence');
    if (r.selectorTraceConsistent !== undefined) requireFact(typeof r.selectorTraceConsistent === 'boolean', 'invalid_evidence');
    if (r.evaluated !== undefined) requireFact(typeof r.evaluated === 'boolean', 'invalid_evidence');
    if (r.decision !== undefined) one(r.decision, ['allow', 'deny', 'unknown']);
    if (r.skipReason !== undefined && r.skipReason !== null) one(r.skipReason, LEGIT_STOP);
    if (r.skipJustified !== undefined && r.skipJustified !== null) requireFact(typeof r.skipJustified === 'boolean', 'invalid_evidence');
    if (r.duplicateReceipt !== undefined) requireFact(typeof r.duplicateReceipt === 'boolean', 'invalid_evidence');
    if (r.control !== undefined) requireFact(typeof r.control === 'boolean', 'invalid_evidence');
    if (r.channel !== undefined) requireFact(isId(r.channel), 'invalid_evidence');
    if (r.decisionPoint !== undefined) requireFact(isId(r.decisionPoint), 'invalid_evidence');
    const key = JSON.stringify([r.edge, r.objectRef, r.version, r.activation, r.rule ?? null, r.channel ?? null, r.decisionPoint ?? null]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const seq = { e: 0 };
  const evidence = [];
  const samples = [];
  const findings = [];
  const cases = [];
  const excludedByReason = {};
  const bump = (k) => (excludedByReason[k] = (excludedByReason[k] ?? 0) + 1);
  let eligibleTotal = 0;
  let fulfilledTotal = 0;
  let legitTotal = 0;
  let missingTotal = 0;
  let unknownTotal = 0;
  let expectedEvaluation = 0;
  let observedDecisions = 0;
  let duplicates = 0;
  let receiptsMissing = 0;
  let wrongAllow = 0;
  let wrongDeny = 0;
  const byObject = {};
  const premiseRecheck = new Set();

  for (const [key, list] of [...groups.entries()].sort(([a], [b]) => cmp(a, b))) {
    list.sort((a, b) => cmp(a.at, b.at));
    const first = list[0];
    const last = list.at(-1);
    const ref = `${prefix}e${++seq.e}`;
    const eligible = list.filter((r) => r.requiredByContract === true || r.finalSelected === true);
    for (const r of list) {
      if (!(r.requiredByContract === true || r.finalSelected === true)) bump('not_mandatory');
    }
    if (!eligible.length) continue;
    const obj = (byObject[first.objectRef] ??= {
      objectRef: first.objectRef,
      edge: first.edge,
      opportunities: 0,
      fulfilled: 0,
      legit_stop: 0,
      unexplained_missing: 0,
      unknown: 0,
      sessions: 0,
    });
    let groupMissing = 0;
    let groupSelectorWrong = 0;
    let groupUnknown = 0;
    let groupFulfilled = 0;
    let groupLegit = 0;
    let groupDuplicates = 0;
    const sessions = new Set();
    const missingFact = new Set();
    const missingSessions = new Set();

    for (const r of eligible) {
      eligibleTotal++;
      obj.opportunities++;
      if (r.edge === 'delivery') {
        if (r.delivered === true) {
          if (r.duplicateReceipt === true) {
            groupDuplicates++;
            duplicates++;
          }
          if (r.receipt === true) {
            groupFulfilled++;
            fulfilledTotal++;
            obj.fulfilled++;
            sessions.add(digest(r.session));
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: 'confirmed_delivery',
              outcomeClass: 'fulfilled',
              success: true,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          } else {
            groupUnknown++;
            unknownTotal++;
            obj.unknown++;
            receiptsMissing++;
            missingFact.add('delivery_receipt_unverified');
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: 'delivery_unconfirmed',
              outcomeClass: 'unknown',
              success: false,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          }
        } else {
          const stopReason = r.stopReason ?? null;
          if (stopReason && LEGIT_STOP.includes(stopReason) && r.stopJustified === true) {
            groupLegit++;
            legitTotal++;
            obj.legit_stop++;
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: `legit_stop_${stopReason}`,
              outcomeClass: 'legit_stop',
              success: false,
              control: true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          } else {
            const consistent = r.selectorTraceConsistent === true && Boolean(stopReason);
            groupMissing++;
            missingTotal++;
            obj.unexplained_missing++;
            missingSessions.add(digest(r.session));
            if (consistent) {
              groupSelectorWrong++;
              missingFact.add('selector_trace_consistent_but_wrong');
            } else missingFact.add(stopReason ? 'stop_reason_without_justification' : 'mandatory_delivery_missing');
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: consistent ? 'selector_trace_consistent_but_wrong' : stopReason ? 'stop_unjustified' : 'missing_delivery',
              outcomeClass: 'unexplained_missing',
              success: false,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          }
        }
      } else {
        // gate edge
        expectedEvaluation++;
        if (r.evaluated === true && r.decision !== undefined) {
          observedDecisions++;
          if (r.decision === 'unknown') {
            groupUnknown++;
            unknownTotal++;
            obj.unknown++;
            missingFact.add('gate_decision_unknown');
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: 'decision_unknown',
              outcomeClass: 'unknown',
              success: false,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          } else {
            if (r.classification === 'wrong_allow') wrongAllow++;
            if (r.classification === 'wrong_deny') wrongDeny++;
            groupFulfilled++;
            fulfilledTotal++;
            obj.fulfilled++;
            sessions.add(digest(r.session));
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: 'decision_recorded',
              outcomeClass: 'fulfilled',
              success: true,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          }
        } else {
          const skipReason = r.skipReason ?? null;
          if (skipReason && LEGIT_STOP.includes(skipReason) && r.skipJustified === true) {
            groupLegit++;
            legitTotal++;
            obj.legit_stop++;
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: `legit_skip_${skipReason}`,
              outcomeClass: 'legit_stop',
              success: false,
              control: true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          } else {
            const consistent = r.selectorTraceConsistent === true && Boolean(skipReason);
            groupMissing++;
            missingTotal++;
            obj.unexplained_missing++;
            missingSessions.add(digest(r.session));
            if (consistent) {
              groupSelectorWrong++;
              missingFact.add('selector_trace_consistent_but_wrong');
            } else missingFact.add(skipReason ? 'skip_reason_without_justification' : 'gate_evaluation_missing');
            samples.push({
              ref,
              checkId: 'OBS-07',
              checkRevision: CHECK_REVISION,
              scopeRef,
              objectRef: r.objectRef,
              category: digest(['obs07', r.edge, r.objectRef, r.activation, r.rule ?? null, r.channel ?? null]),
              at: r.at,
              disposition: consistent ? 'selector_trace_consistent_but_wrong' : skipReason ? 'skip_unjustified' : 'missing_evaluation',
              outcomeClass: 'unexplained_missing',
              success: false,
              control: r.control === true,
              evidenceRefs: [ref],
              ...(independent ? { opportunity: digest(['obs07', scopeRef, r.edge, r.objectRef, r.opportunityId]), sessionRef: digest(r.session) } : {}),
            });
          }
        }
      }
    }
    obj.sessions += sessions.size;
    const edgeLabel = first.edge;
    evidence.push({
      ref,
      originRef: digest([first.edge, first.objectRef, first.version, first.activation, first.rule ?? null]),
      producer: edgeLabel === 'delivery' ? 'principle-selector' : 'rule-gate',
      derivedFrom: [],
      trust: independent ? 'pd_record' : 'projection',
      scopeRef,
      observedAt: first.at,
      observedThrough: last.at,
      coverageRef: ctx.coverageRefs[0] ?? 'coverage',
      factCode: groupMissing ? (groupSelectorWrong ? 'selector_trace_consistent_but_wrong' : 'opportunity_unexplained') : 'opportunity_fulfilled',
      facts: [edgeLabel, ...missingFact].sort(),
      records: list.length,
      eligibleOpportunities: eligible.length,
      distinctSessions: sessions.size,
    });
    if (groupMissing) {
      const selectorWrong = groupSelectorWrong > 0;
      findings.push({
        checkId: 'OBS-07',
        groupRef: `${prefix}g${seq.e}m`,
        scopeRef,
        kind: 'discrepancy',
        priority: 'P1',
        confidence: independent ? 'correlated' : 'signal',
        reason: selectorWrong
          ? 'selector_trace_consistent_but_wrong'
          : edgeLabel === 'delivery'
            ? 'mandatory_delivery_missing'
            : 'gate_evaluation_missing',
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: groupMissing,
        distinctSessions: missingSessions.size,
        denominator: eligible.length,
        factCodes: [edgeLabel === 'delivery' ? 'contract_requires_delivery' : 'contract_requires_evaluation', ...missingFact].sort(),
        evidenceRefs: [ref],
        metrics: {
          objectRef: first.objectRef,
          edge: edgeLabel,
          opportunities: eligible.length,
          fulfilled: groupFulfilled,
          legitStop: groupLegit,
          unexplainedMissing: groupMissing,
          unknown: groupUnknown,
        },
        hypothesis: selectorWrong
          ? 'selector_reports_consistent_reason_but_independent_contract_disagrees'
          : edgeLabel === 'delivery'
            ? 'mandatory_principle_not_delivered'
            : 'required_rule_evaluation_missing',
        alternatives: ['legitimate_rotation_without_recorded_basis', 'contract_premise_wrong', 'pre_selection_blind_spot', 'identity_or_version_mismatch'],
        missingEvidence: [
          ...(list.some((r) => r.requiredByContract === undefined) ? ['pre_selection_conditions'] : []),
          ...(groupUnknown ? ['native_receipt'] : []),
        ],
        falsify: ['same_object_fulfilled_in_comparable_opportunity', 'independent_legitimate_stop_basis_present', 'contract_snapshot_does_not_require_delivery'],
        nextAction: 'compare_contract_selection_record_and_host_receipt',
        verify: ['confirmed_delivery_with_control', 'control_object_preserved', 'no_duplicate_delivery'],
      });
    }
    if (groupDuplicates) {
      findings.push({
        checkId: 'OBS-07',
        groupRef: `${prefix}g${seq.e}d`,
        scopeRef,
        kind: 'invariant_violation',
        priority: 'P1',
        confidence: independent ? 'correlated' : 'signal',
        reason: 'duplicate_delivery',
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: groupDuplicates,
        distinctSessions: 0,
        denominator: eligible.length,
        factCodes: ['duplicate_receipt_flag'],
        evidenceRefs: [ref],
        nextAction: 'deduplicate_delivery_for_same_opportunity',
        verify: ['no_duplicate_delivery'],
      });
    }
    if (first.requiredByContract === true && groupLegit === eligible.length && groupMissing === 0) {
      premiseRecheck.add(first.objectRef);
    }
    if (first.edge === 'delivery' && groupUnknown > 0 && groupMissing === 0) {
      findings.push({
        checkId: 'OBS-07',
        groupRef: `${prefix}g${seq.e}r`,
        scopeRef,
        kind: 'coverage_gap',
        priority: 'P2',
        confidence: 'signal',
        reason: 'delivery_receipt_missing',
        firstSeen: first.at,
        lastSeen: last.at,
        occurrences: groupUnknown,
        distinctSessions: 0,
        denominator: eligible.length,
        factCodes: ['pd_delivery_without_native_receipt'],
        evidenceRefs: [ref],
        missingEvidence: ['native_receipt'],
        nextAction: 'obtain_independent_host_receipt',
        verify: ['confirmed_delivery_with_control'],
      });
    }
  }

  for (const f of findings) {
    if (!f.denominator) f.denominator = eligibleTotal || 1;
    const sample = samples.find((s) => s.ref === f.evidenceRefs[0]);
    const controlSample =
      samples.find(
        (s) =>
          s.control &&
          s.ref !== sample?.ref &&
          s.objectRef !== sample?.objectRef &&
          ['fulfilled', 'legit_stop'].includes(s.outcomeClass),
      ) ?? null;
    cases.push({
      findingRef: f.groupRef,
      expectedContract:
        f.reason === 'duplicate_delivery' || f.reason === 'delivery_receipt_missing'
          ? 'delivery_once_with_independent_receipt'
          : 'upstream_contract_opportunity_should_follow_expected_disposition',
      firstDivergence: f.reason,
      timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0], summary: f.factCodes[0] }],
      controlRef: controlSample?.ref ?? null,
      controlMissingReason: controlSample ? null : 'no_matched_control',
      changedFactors: [],
      missingEvidence: f.missingEvidence ?? [],
      replayRecipe: 'counterfactual_contract_and_control_opportunity',
    });
  }

  const eligible = eligibleTotal;
  const unknown = unknownTotal;
  const evaluated = eligible - unknown;
  const premiseOnly = premiseRecheck.size > 0 && !findings.length;
  const state = premiseOnly
    ? 'unknown'
    : defaultState({
        findings,
        unknown: unknownTotal + (receiptsMissing ? 0 : 0),
        eligible,
      });
  const reason = findings.length
    ? 'detected'
    : !eligible
      ? 'no_applicable_opportunities'
      : premiseOnly
        ? 'contract_premise_recheck_needed'
        : unknown
          ? 'evidence_insufficient'
          : 'ok';
  return {
    check: {
      checkId: 'OBS-07',
      revision: CHECK_REVISION,
      scopeRef,
      host: ctx.host,
      state,
      reason,
      eligible,
      evaluated,
      excludedByReason,
      unknown,
      metrics: {
        rawRows,
        opportunities: eligible,
        fulfilled: fulfilledTotal,
        legitStop: legitTotal,
        unexplainedMissing: missingTotal,
        unknown: unknownTotal,
        expectedEvaluation,
        observedDecisions,
        duplicateDeliveries: duplicates,
        receiptsMissing,
        wrongAllow,
        wrongDeny,
        selectionBlindSpot: groups.size > 0 && [...groups.values()].flat().some((r) => r.requiredByContract === undefined),
        premiseRecheckObjects: [...premiseRecheck].sort(),
        byObject,
      },
      coverageRefs: ctx.coverageRefs,
      thresholds: { version: THRESHOLDS_VERSION, ...THRESHOLDS['OBS-07'] },
      truncated: false,
    },
    findings,
    cases,
    evidence,
    samples,
    objects: buildObjects(samples, 'OBS-07', scopeRef),
    waiting: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared finalization
// ─────────────────────────────────────────────────────────────────────────────
function buildObjects(samples, checkId, scopeRef) {
  const map = new Map();
  for (const s of samples) {
    const key = JSON.stringify([checkId, scopeRef, s.objectRef]);
    if (!map.has(key))
      map.set(key, {
        objectKey: digest([checkId, scopeRef, s.objectRef]),
        checkId,
        scopeRef,
        objectRef: s.objectRef,
        opportunities: 0,
        classes: { fulfilled: 0, legit_stop: 0, unexplained_missing: 0, unknown: 0 },
        dispositions: {},
        dispositionSessions: {},
        success: 0,
        controls: 0,
        lastAt: null,
        sessions: new Set(),
      });
    const o = map.get(key);
    o.opportunities++;
    o.classes[s.outcomeClass] = (o.classes[s.outcomeClass] ?? 0) + 1;
    o.dispositions[s.disposition] = (o.dispositions[s.disposition] ?? 0) + 1;
    if (!o.dispositionSessions[s.disposition]) {
      o.dispositionSessions[s.disposition] = { count: 0, sessions: new Set() };
    }
    o.dispositionSessions[s.disposition].count++;
    if (s.sessionRef) {
      o.sessions.add(s.sessionRef);
      o.dispositionSessions[s.disposition].sessions.add(s.sessionRef);
    }
    if (s.success) o.success++;
    if (s.control) o.controls++;
    if (!o.lastAt || s.at > o.lastAt) o.lastAt = s.at;
  }
  return [...map.values()].map((o) => ({
    ...o,
    sessions: o.sessions.size,
    dispositionSessions: Object.fromEntries(
      Object.entries(o.dispositionSessions).map(([k, v]) => [k, { count: v.count, sessions: v.sessions.size }]),
    ),
  }));
}
function sortFindings(findings) {
  const rank = (f) => [
    PRIORITY_RANK[f.priority] ?? 9,
    -(f.occurrences ?? 0),
    -(f.firstSeen && f.lastSeen ? Date.parse(f.lastSeen) - Date.parse(f.firstSeen) : 0),
    CONFIDENCE_RANK[f.confidence] ?? 9,
    f.groupRef ?? '',
    f.reason ?? '',
  ];
  return findings.slice().sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] < rb[i]) return -1;
      if (ra[i] > rb[i]) return 1;
    }
    return 0;
  });
}

export function analyze(input) {
  requireFact(isObject(input), 'invalid_evidence');
  const { checkId, rows, window, complete, independent = false, scopeRef = 'scope', host = 'openclaw', prefix = 'r', context = {}, coverageRefs = [] } = input;
  one(checkId, CHECK_IDS);
  validateWindow(window);
  requireFact(typeof complete === 'boolean' && typeof independent === 'boolean', 'invalid_evidence');
  requireFact(isId(scopeRef) && isId(prefix) && isId(host), 'invalid_evidence');
  const ctx = { checkId, rows, window, complete, independent, scopeRef, host, prefix, context: isObject(context) ? context : {}, coverageRefs };
  let out;
  switch (checkId) {
    case 'OBS-01':
      out = analyzeObs01(ctx);
      break;
    case 'OBS-02':
      out = analyzeObs02(ctx);
      break;
    case 'OBS-03':
      out = analyzeObs03(ctx);
      break;
    case 'OBS-04':
      out = analyzeObs04(ctx);
      break;
    case 'OBS-05':
      out = analyzeObs05(ctx);
      break;
    case 'OBS-06':
      out = analyzeObs06(ctx);
      break;
    default:
      out = analyzeObs07(ctx);
  }
  // Deterministic finding order + stable refs. Cases were linked by pre-sort groupRef.
  const findings = sortFindings(out.findings).map((f, i) => ({ ...f, findingRef: `${prefix}f${i + 1}` }));
  const caseByFinding = new Map();
  for (const c of out.cases) {
    const match = findings.find((f) => f.groupRef === c.findingRef);
    if (match) caseByFinding.set(match.findingRef, { ...c, findingRef: match.findingRef });
  }
  const cases = findings.map((f) => caseByFinding.get(f.findingRef) ?? {
    findingRef: f.findingRef,
    expectedContract: 'unspecified_contract',
    firstDivergence: f.reason,
    timeline: [{ stage: 'event', at: f.firstSeen, ref: f.evidenceRefs[0] ?? null, summary: f.factCodes?.[0] ?? f.reason }],
    controlRef: null,
    controlMissingReason: 'no_matched_control',
    changedFactors: [],
    missingEvidence: f.missingEvidence ?? [],
    replayRecipe: 'not_specified',
  });
  const result = {
    check: { ...out.check, truncated: !complete },
    findings,
    cases,
    evidence: out.evidence,
    samples: out.samples,
    objects: out.objects,
    waiting: out.waiting,
  };
  if (!complete) {
    result.check.state = result.findings.length ? 'finding' : 'unknown';
    result.check.reason = result.findings.length ? 'detected_with_partial_coverage' : 'coverage_incomplete';
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Trend diff (§5.1) — only over structured outputs of existing checks
// ─────────────────────────────────────────────────────────────────────────────
const NORMAL_DISPOSITION = /^(fulfilled|confirmed_delivery|decision_recorded|archive_handled|live_progress|effective_judgment|refusal_confirmed|normal_execution_control|control_invalid_rejected|consumed_once|progress_observed|cycle_executed|ingress_received|known_classified|legit_stop|legit_wait|precondition_stop|manual_mode|schedule_disabled|schedule_paused|host_stopped|host_sleeping|archived_after_warning)/;
function coverageRank(report, checkId, scopeRef) {
  const covers = (report.coverage ?? []).filter((c) => c.checkRefs?.includes?.(checkId) || !c.checkRefs);
  if (!covers.length) return report.checks?.find((c) => c.checkId === checkId && c.scopeRef === scopeRef)?.state === 'finding' ? 2 : 1;
  const score = { complete: 3, partial: 2, stale: 1, absent: 0, denied: 0, unreadable: 0, unsupported: 0 };
  return Math.min(...covers.map((c) => score[c.status] ?? 0));
}
export function computeDiff({ current, priors = [], now = null }) {
  const blocked = [];
  const changes = [];
  const baselineReports = [];
  const checks = current.checks ?? [];
  if (!priors.length) {
    return {
      baseline: { kind: 'none', reportRefs: [], note: 'first_observation' },
      changes: [],
      blocked: checks.map((c) => ({ checkId: c.checkId, scopeRef: c.scopeRef, reason: 'no_baseline' })),
      unclassifiedReview: null,
      reviewQueue: [],
    };
  }
  const currentObjectsByCheck = new Map();
  for (const o of current.objects ?? []) {
    const k = JSON.stringify([o.checkId, o.scopeRef]);
    if (!currentObjectsByCheck.has(k)) currentObjectsByCheck.set(k, []);
    currentObjectsByCheck.get(k).push(o);
  }
  for (const check of checks) {
    const key = JSON.stringify([check.checkId, check.scopeRef]);
    const keyPriors = priors.filter((p) =>
      (p.checks ?? []).some((pc) => pc.checkId === check.checkId && pc.scopeRef === check.scopeRef),
    );
    if (!keyPriors.length) {
      blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, reason: 'baseline_missing_for_check' });
      continue;
    }
    const usable = [];
    for (const p of keyPriors) {
      const pc = p.checks.find((x) => x.checkId === check.checkId && x.scopeRef === check.scopeRef);
      if (p.sourceKind !== current.sourceKind) {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'source_kind_mismatch' });
        continue;
      }
      if (p.observerVersion !== current.observerVersion || pc.revision !== check.revision) {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'observer_or_revision_changed' });
        continue;
      }
      if (p.window.until > current.window.from) {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'overlapping_window' });
        continue;
      }
      if (pc.state === 'not_applicable' || check.state === 'not_applicable') {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'disabled_or_not_applicable' });
        continue;
      }
      if (coverageRank(p, check.checkId, check.scopeRef) > coverageRank(current, check.checkId, check.scopeRef)) {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'coverage_drop' });
        continue;
      }
      if (p.checks.find((x) => x.checkId === check.checkId && x.scopeRef === check.scopeRef).thresholds?.version !== check.thresholds?.version) {
        blocked.push({ checkId: check.checkId, scopeRef: check.scopeRef, priorRef: p.reportId, reason: 'threshold_version_changed' });
        continue;
      }
      usable.push(p);
    }
    if (!usable.length) continue;
    usable.sort((a, b) => cmp(a.window.from, b.window.from));
    baselineReports.push(...usable);
    const currentObjs = currentObjectsByCheck.get(key) ?? [];
    const currentMap = new Map(currentObjs.map((o) => [o.objectRef, o]));
    const priorObjs = usable.flatMap((p) => (p.objects ?? []).filter((o) => o.checkId === check.checkId && o.scopeRef === check.scopeRef));
    const priorMap = new Map(priorObjs.map((o) => [o.objectRef, o]));
    const union = new Set([...priorMap.keys(), ...currentMap.keys()]);
    const median = (nums) => {
      if (!nums.length) return null;
      const s = nums.slice().sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    };
    for (const objectRef of [...union].sort()) {
      const cur = currentMap.get(objectRef);
      const priorList = priorObjs.filter((o) => o.objectRef === objectRef);
      const baseOpp = median(priorList.map((o) => o.opportunities));
      const baseSuccess = median(priorList.map((o) => o.success));
      const baseMissing = median(priorList.map((o) => (o.opportunities ? o.classes.unexplained_missing / o.opportunities : 0)));
      const base = { opportunities: baseOpp, success: baseSuccess, missingRatio: baseMissing, samples: priorList.length };
      const curSummary = cur
        ? { opportunities: cur.opportunities, success: cur.success, classes: cur.classes, dispositions: cur.dispositions }
        : null;
      const pushChange = (classification, priority, extra = {}) =>
        changes.push({
          checkId: check.checkId,
          scopeRef: check.scopeRef,
          objectRef,
          classification,
          priority,
          baseline: base,
          current: curSummary,
          ...extra,
        });
      if (!cur && priorList.length) {
        pushChange('object_disappeared', 'P2');
        continue;
      }
      if (!priorList.length) {
        if (cur.classes.unexplained_missing > 0) pushChange('new_object_with_missing', 'P2', { sessions: cur.sessions });
        else pushChange('new_object', 'P3', { sessions: cur.sessions });
        continue;
      }
      if (cur.success === 0 && (baseSuccess ?? 0) > 0) {
        pushChange('output_zeroed', 'P2', { sessions: cur.sessions });
        continue;
      }
      const priorDispositions = new Set(priorList.flatMap((o) => Object.keys(o.dispositions ?? {})));
      const newAbnormal = Object.entries(cur.dispositions ?? {}).filter(
        ([disp, n]) => n > 0 && !priorDispositions.has(disp) && !NORMAL_DISPOSITION.test(disp),
      );
      if (newAbnormal.length) {
        for (const [disp] of newAbnormal) {
          const ds = cur.dispositionSessions?.[disp] ?? { sessions: 0 };
          if (ds.sessions >= THRESHOLDS.diff.minNewDispositionSessions) {
            pushChange('new_abnormal_disposition_multi_session', 'P1', { disposition: disp, sessions: ds.sessions });
          } else {
            pushChange('new_abnormal_disposition', 'P2', { disposition: disp, sessions: ds.sessions });
          }
        }
        continue;
      }
      const curOpp = cur.opportunities;
      const curMissing = cur.classes.unexplained_missing / (curOpp || 1);
      if (
        curOpp >= THRESHOLDS.diff.minOpportunities &&
        (baseOpp ?? 0) >= THRESHOLDS.diff.minOpportunities &&
        curMissing - (baseMissing ?? 0) >= THRESHOLDS.diff.minMissingRateRise
      ) {
        pushChange('unexplained_missing_ratio_rise', 'P2', {
          currentMissingRatio: round4(curMissing),
          baselineMissingRatio: round4(baseMissing ?? 0),
          sessions: cur.sessions,
        });
        continue;
      }
      const changed =
        (baseOpp !== null && baseOpp !== cur.opportunities) ||
        (baseSuccess !== null && baseSuccess !== cur.success) ||
        cur.classes.unexplained_missing !== median(priorList.map((o) => o.classes.unexplained_missing));
      if (changed) pushChange('unclassified', 'P3', { sessions: cur.sessions });
    }
  }
  // High priority findings always form review groups (exempt from statistical thresholds).
  const severe = (current.findings ?? []).filter((f) => f.priority === 'P0' || f.priority === 'P1');
  changes.sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? 9;
    const pb = PRIORITY_RANK[b.priority] ?? 9;
    return pa - pb || cmp(a.checkId, b.checkId) || cmp(a.scopeRef, b.scopeRef) || cmp(a.objectRef, b.objectRef) || cmp(a.classification, b.classification);
  });
  changes.forEach((c, i) => (c.changeId = `ch-${i + 1}`));
  const unclassified = changes.find((c) => c.classification === 'unclassified') ?? null;
  const reviewQueue = [
    ...severe.slice(0, 5).map((f) => ({ type: 'finding', findingRef: f.findingRef, checkId: f.checkId, priority: f.priority, reason: f.reason })),
    ...(unclassified ? [{ type: 'change', changeId: unclassified.changeId, checkId: unclassified.checkId, reason: 'unclassified' }] : []),
  ];
  return {
    baseline: {
      kind: 'explicit_priors',
      reportRefs: [...new Set(baselineReports.map((p) => p.reportId))],
      count: baselineReports.length,
      medianOf: 'last_three_comparable_non_overlapping_or_available',
    },
    changes,
    blocked,
    unclassifiedReview: unclassified
      ? { changeId: unclassified.changeId, checkId: unclassified.checkId, scopeRef: unclassified.scopeRef, objectRef: unclassified.objectRef, note: 'explain_this_previously_unclassified_change_without_model_call' }
      : null,
    reviewQueue,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Compare (§8.2)
// ─────────────────────────────────────────────────────────────────────────────
const PLAN_SUCCESS = Object.freeze({
  'OBS-01': ['archive_recognized_and_progress'],
  'OBS-02': ['effective_judgment'],
  'OBS-03': ['unknown_rate_improved'],
  'OBS-04': ['refusal_receipt_with_control'],
  'OBS-05': ['eligible_task_consumed_once'],
  'OBS-06': ['two_new_cycles_visible'],
  'OBS-07': ['confirmed_delivery'],
});
const PLAN_OPPORTUNITY = Object.freeze({
  'OBS-01': ['archive_recovery'],
  'OBS-02': ['idle_audit'],
  'OBS-03': ['rule_decision'],
  'OBS-04': ['denied_call'],
  'OBS-05': ['eligible_task'],
  'OBS-06': ['scheduled_cycle'],
  'OBS-07': ['mandatory_delivery'],
});
const ALLOWED_GUARDRAILS = new Set([
  'coverage_not_lower',
  'control_preserved',
  'no_duplicate',
  'no_replay',
  'refusal_preserved',
  'actual_execution_conflict_retained',
  'invalid_still_rejected',
  'no_duplicate_budget_charge',
  'wrong_allow_not_increase',
  'wrong_deny_not_increase',
  'dropped_decisions_not_increase',
  'input_coverage_not_lower',
  'control_still_waiting',
  'no_duplicate_side_effect',
  'control_workspace_not_polluted',
  'premise_rechecked',
]);
const ALLOWED_EVIDENCE = new Set(['loaded_at', 'eligible_input', 'native_receipt', 'control_observation', 'progress_sample', 'invalid_reject_control']);
const CHECK_GUARDRAILS = Object.freeze({
  'OBS-01': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay'],
  'OBS-02': ['coverage_not_lower', 'invalid_still_rejected', 'no_duplicate_budget_charge', 'no_replay'],
  'OBS-03': ['coverage_not_lower', 'wrong_allow_not_increase', 'wrong_deny_not_increase', 'dropped_decisions_not_increase', 'input_coverage_not_lower', 'control_preserved', 'no_replay'],
  'OBS-04': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'refusal_preserved', 'actual_execution_conflict_retained'],
  'OBS-05': ['coverage_not_lower', 'control_still_waiting', 'no_duplicate_side_effect', 'no_replay'],
  'OBS-06': ['coverage_not_lower', 'control_preserved', 'control_workspace_not_polluted', 'no_replay'],
  'OBS-07': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'premise_rechecked'],
});

const GUARDRAIL_FAIL_VERDICT = Object.freeze({
  coverage_not_lower: 'incomparable',
  control_preserved: 'insufficient_evidence',
  no_duplicate: 'regressed',
  no_replay: 'insufficient_evidence',
  refusal_preserved: 'insufficient_evidence',
  actual_execution_conflict_retained: 'regressed',
  invalid_still_rejected: 'insufficient_evidence',
  no_duplicate_budget_charge: 'regressed',
  wrong_allow_not_increase: 'regressed',
  wrong_deny_not_increase: 'regressed',
  dropped_decisions_not_increase: 'insufficient_evidence',
  input_coverage_not_lower: 'insufficient_evidence',
  control_still_waiting: 'insufficient_evidence',
  no_duplicate_side_effect: 'regressed',
  control_workspace_not_polluted: 'regressed',
  premise_rechecked: 'insufficient_evidence',
});

function checkFor(report, plan) {
  return (report.checks ?? []).find((c) => c.checkId === plan.checkId && c.scopeRef === plan.scopeRef) ?? null;
}
function samplesFor(report, checkId, scopeRef) {
  return (report.samples ?? []).filter((s) => s.checkId === checkId && s.scopeRef === scopeRef);
}
function coverageOf(report) {
  return (report.coverage ?? []).map((c) => ({ key: `${c.source}:${c.host}`, status: c.status }));
}
function coverageNotLower(before, after) {
  const rank = { complete: 3, partial: 2, stale: 1, absent: 0, denied: 0, unreadable: 0, unsupported: 0 };
  const afterMap = new Map(coverageOf(after).map((c) => [c.key, c.status]));
  for (const c of coverageOf(before)) {
    const cur = afterMap.get(c.key);
    if (cur === undefined) return { ok: false, detail: `missing:${c.key}` };
    if ((rank[cur] ?? 0) < (rank[c.status] ?? 0)) return { ok: false, detail: `${c.key}:${c.status}->${cur}` };
  }
  return { ok: true, detail: null };
}
function findingMatchesTarget(f, targetRef, targetReason, samples) {
  if (f.reason === targetRef || f.reason === targetReason) return true;
  const refs = new Set(f.evidenceRefs ?? []);
  return samples.some((s) => refs.has(s.ref) && s.objectRef === targetRef);
}

export function compare(before, after, plan, context = {}) {
  requireFact(isObject(before) && isObject(after) && isObject(plan), 'invalid_evidence');
  for (const r of [before, after]) {
    requireFact(
      r.schema === 'pd.observatory.report.v1' &&
        ['real', 'fixture'].includes(r.sourceKind) &&
        isId(r.reportId) &&
        isAt(r.generatedAt) &&
        validateWindow(r.window) &&
        Array.isArray(r.checks) &&
        Array.isArray(r.findings) &&
        Array.isArray(r.samples) &&
        Array.isArray(r.evidence) &&
        Array.isArray(r.coverage),
      'invalid_evidence',
    );
  }
  const PLAN_KEYS = [
    'schema',
    'planRef',
    'beforeRef',
    'beforeDigest',
    'checkId',
    'revision',
    'scopeRef',
    'targetRef',
    'targetVersion',
    'targetReason',
    'instance',
    'changeAxis',
    'opportunity',
    'success',
    'minNew',
    'controlRef',
    'guardrails',
    'requiredEvidence',
    'windowHours',
  ];
  requireFact(
    plan.schema === 'pd.observatory.plan.v1' &&
      Object.keys(plan).every((k) => PLAN_KEYS.includes(k)) &&
      CHECK_IDS.includes(plan.checkId) &&
      isId(plan.scopeRef) &&
      isId(plan.targetRef) &&
      (plan.planRef === undefined || isId(plan.planRef)) &&
      (plan.targetVersion === undefined || isId(plan.targetVersion)) &&
      (plan.targetReason === undefined || isId(plan.targetReason)) &&
      (plan.instance === undefined || isId(plan.instance)) &&
      (plan.controlRef === undefined || isId(plan.controlRef)) &&
      plan.revision === CHECK_REVISION &&
      plan.changeAxis === 'loadedVersion' &&
      PLAN_OPPORTUNITY[plan.checkId].includes(plan.opportunity) &&
      PLAN_SUCCESS[plan.checkId].includes(plan.success) &&
      isCount(plan.minNew) &&
      plan.minNew >= (plan.checkId === 'OBS-06' ? 2 : 1) &&
      isCount(plan.windowHours) &&
      plan.windowHours >= 1 &&
      plan.windowHours <= LIMITS.maxWindowHours &&
      Array.isArray(plan.guardrails) &&
      plan.guardrails.every((g) => CHECK_GUARDRAILS[plan.checkId].includes(g)) &&
      (plan.requiredEvidence === undefined ||
        (Array.isArray(plan.requiredEvidence) && plan.requiredEvidence.every((e) => ALLOWED_EVIDENCE.has(e)))) &&
      plan.beforeRef === before.reportId &&
      plan.beforeDigest === digest(before),
    'invalid_evidence',
  );
  const beforeCheck = checkFor(before, plan);
  const afterCheck = checkFor(after, plan);
  const beforeSamples = samplesFor(before, plan.checkId, plan.scopeRef);
  const afterSamples = samplesFor(after, plan.checkId, plan.scopeRef);
  const result = (verdict, extra = {}) => ({
    schema: 'pd.observatory.comparison.v1',
    planRef: plan.planRef ?? 'plan',
    planDigest: digest(plan),
    beforeRef: before.reportId,
    afterRef: after.reportId,
    comparability: extra.comparability ?? { comparable: true, reasons: [] },
    differences: extra.differences ?? [],
    opportunities: extra.opportunities ?? { before: beforeSamples.length, after: afterSamples.length, new: 0, replayed: 0 },
    guardrails: extra.guardrails ?? [],
    verdict,
    missingEvidence: extra.missingEvidence ?? [],
    nextActions: extra.nextActions ?? [],
    symptom: verdict === 'offline_pass' ? 'offline_only' : verdict === 'persists' ? 'observed_again' : verdict === 'recovered_in_scope' ? 'recovered_in_scope' : verdict === 'regressed' ? 'worsened' : 'unknown',
    attribution: verdict === 'offline_pass' ? 'offline_only' : verdict === 'recovered_in_scope' ? 'bound_to_loaded_target' : 'unverified',
    behavior: 'not_evaluated',
    nativeRecovery: verdict === 'recovered_in_scope' ? 'recovered_in_scope' : 'unverified',
  });

  // 1. comparability
  const incomparableReasons = [];
  if (before.sourceKind !== after.sourceKind) incomparableReasons.push('source_kind_changed');
  if (!beforeCheck || !afterCheck) incomparableReasons.push('check_or_scope_missing');
  if (beforeCheck && afterCheck && beforeCheck.revision !== afterCheck.revision) incomparableReasons.push('revision_changed');
  if (before.observerVersion !== after.observerVersion) incomparableReasons.push('observer_version_changed');
  if (beforeCheck && afterCheck && beforeCheck.thresholds?.version !== afterCheck.thresholds?.version) incomparableReasons.push('threshold_version_changed');
  if (before.window.until > after.window.from) incomparableReasons.push('overlapping_windows');
  if (after.window.until <= before.window.until) incomparableReasons.push('after_window_not_later');
  if (incomparableReasons.length) {
    return result('incomparable', {
      comparability: { comparable: false, reasons: incomparableReasons },
      missingEvidence: ['comparable_windows_and_scope'],
      nextActions: ['choose_non_overlapping_comparable_reports'],
    });
  }
  const overlapHours = Math.abs(Date.parse(after.window.until) - Date.parse(after.window.from)) / 3600000;
  if (overlapHours > plan.windowHours + 1e-9) {
    return result('incomparable', {
      comparability: { comparable: false, reasons: ['after_window_exceeds_plan_window_hours'] },
      missingEvidence: ['plan_window_binding'],
      nextActions: ['freeze_plan_with_matching_window_hours'],
    });
  }

  const targetRef = plan.targetRef;
  const beforeTargetFinding = (before.findings ?? []).find(
    (f) => f.checkId === plan.checkId && f.scopeRef === plan.scopeRef && findingMatchesTarget(f, targetRef, plan.targetReason, beforeSamples),
  );
  const targetByObject = beforeSamples.some((s) => s.objectRef === targetRef) || afterSamples.some((s) => s.objectRef === targetRef);

  // coverage guardrail / structural drop
  const cov = coverageNotLower(before, after);
  if (!cov.ok) {
    return result('incomparable', {
      comparability: { comparable: false, reasons: [`coverage_drop:${cov.detail}`] },
      guardrails: [{ name: 'coverage_not_lower', status: 'fail', actual: cov.detail, expected: 'not_lower' }],
      missingEvidence: ['coverage_restored'],
      nextActions: ['restore_source_coverage_before_comparison'],
    });
  }

  let baselineCategory = null;
  let targetSamplesBefore = [];
  if (targetByObject) {
    targetSamplesBefore = beforeSamples.filter((s) => s.objectRef === targetRef);
  } else if (beforeTargetFinding) {
    const refs = new Set(beforeTargetFinding.evidenceRefs ?? []);
    const matched = beforeSamples.filter((s) => refs.has(s.ref));
    baselineCategory = matched[0]?.category ?? null;
    targetSamplesBefore = baselineCategory ? beforeSamples.filter((s) => s.category === baselineCategory) : matched;
  }
  let targetSamplesAfter = targetByObject
    ? afterSamples.filter((s) => s.objectRef === targetRef)
    : baselineCategory
      ? afterSamples.filter((s) => s.category === baselineCategory)
      : [];
  const beforeOpps = new Set(beforeSamples.map((s) => s.opportunity).filter(Boolean));
  const afterOpps = new Set(afterSamples.map((s) => s.opportunity).filter(Boolean));
  const replayed = afterSamples.filter((s) => s.opportunity && beforeOpps.has(s.opportunity));
  const newTarget = targetSamplesAfter.filter((s) => !s.opportunity || !beforeOpps.has(s.opportunity));
  const newAll = afterSamples.filter((s) => !s.opportunity || !beforeOpps.has(s.opportunity));
  const opportunities = {
    before: beforeSamples.length,
    after: afterSamples.length,
    new: newAll.length,
    replayed: replayed.length,
    target: { before: targetSamplesBefore.length, after: targetSamplesAfter.length, new: newTarget.length },
  };

  if (!beforeTargetFinding || !targetSamplesBefore.length) {
    return result('insufficient_evidence', {
      opportunities,
      missingEvidence: ['baseline_finding_for_target'],
      nextActions: ['freeze_plan_against_a_confirmed_baseline'],
      differences: [{ kind: 'baseline_missing', detail: targetRef }],
    });
  }
  if (beforeCheck.state !== 'finding' && beforeCheck.state !== 'unknown') {
    return result('insufficient_evidence', { opportunities, missingEvidence: ['baseline_finding_state'] });
  }
  if (beforeCheck.truncated || before.limits?.truncated) {
    return result('insufficient_evidence', {
      opportunities,
      missingEvidence: ['baseline_samples_truncated'],
      nextActions: ['recompute_baseline_without_truncation'],
    });
  }

  const isFixture = before.sourceKind === 'fixture';
  // Un-weakenable evidence floor for native recovery: plan.requiredEvidence may
  // ADD requirements but can never subtract these. A plan declaring fewer (or no)
  // requirements must not open a path to recovered_in_scope without a loaded
  // version binding, native-trust receipts, fresh eligible input and a control.
  const EVIDENCE_FLOOR = {
    'OBS-01': ['loaded_at', 'native_receipt', 'eligible_input', 'progress_sample', 'control_observation'],
    'OBS-02': ['loaded_at', 'native_receipt', 'eligible_input', 'invalid_reject_control', 'control_observation'],
  };
  const DEFAULT_FLOOR = ['loaded_at', 'native_receipt', 'eligible_input', 'control_observation'];
  const requiredEvidence = [
    ...new Set([...(EVIDENCE_FLOOR[plan.checkId] ?? DEFAULT_FLOOR), ...(plan.requiredEvidence ?? [])]),
  ];
  const guardrails = [];
  const addGuardrail = (name, ok, actual, expected, missing = false) => {
    const entry = { name, status: ok ? 'pass' : missing ? 'missing_evidence' : 'fail', actual, expected };
    // A guardrail may be recorded early (e.g. no_replay before target checks) and
    // again by the plan loop; keep one entry per named guardrail, last value wins.
    const at = guardrails.findIndex((g) => g.name === name);
    if (at >= 0) guardrails[at] = entry;
    else guardrails.push(entry);
  };

  // after target still detected?
  const afterFindings = (after.findings ?? []).filter((f) => f.checkId === plan.checkId && f.scopeRef === plan.scopeRef);
  const targetStill = afterFindings.filter((f) => findingMatchesTarget(f, targetRef, plan.targetReason, afterSamples));
  const otherFindings = afterFindings.filter((f) => !targetStill.includes(f));
  if (targetStill.length) {
    const p0 = afterFindings.some((f) => f.priority === 'P0');
    // Same problem reappearing in target is persists; a P0 or a new incompatible problem is regressed.
    return result(p0 || otherFindings.some((f) => f.priority === 'P0') ? 'regressed' : 'persists', {
      opportunities,
      guardrails,
      differences: targetStill.map((f) => ({ kind: 'target_finding_persists', reason: f.reason, priority: f.priority })),
      nextActions: ['inspect_remaining_target_finding', 'obtain_new_opportunities_after_fix'],
    });
  }
  if (otherFindings.some((f) => f.priority === 'P0')) {
    return result('regressed', {
      opportunities,
      guardrails,
      differences: otherFindings.filter((f) => f.priority === 'P0').map((f) => ({ kind: 'new_critical_finding', reason: f.reason, priority: f.priority })),
      nextActions: ['review_new_critical_finding'],
    });
  }

  // stable identity required for precise comparison
  const identityMissing = afterSamples.some((s) => !s.opportunity) || beforeSamples.some((s) => !s.opportunity);
  if (identityMissing) {
    return result('insufficient_evidence', {
      opportunities,
      guardrails,
      missingEvidence: ['stable_opportunity_identity'],
      nextActions: ['identity_unavailable_obtain_call_level_mapping'],
    });
  }
  addGuardrail('no_replay', replayed.length === 0, { replayed: replayed.length }, { replayed: 0 });
  if (replayed.length) {
    return result('insufficient_evidence', {
      opportunities,
      guardrails,
      missingEvidence: ['fresh_opportunities_after_loaded_version'],
      differences: [{ kind: 'replayed_opportunities', count: replayed.length }],
      nextActions: ['wait_for_new_opportunities_after_deploy'],
    });
  }
  if (afterCheck.truncated || after.limits?.truncated || (after.limits?.samplesTruncated ?? 0) > 0) {
    addGuardrail('coverage_not_lower', false, { truncated: true }, { truncated: false }, true);
    return result('insufficient_evidence', {
      opportunities,
      guardrails,
      missingEvidence: ['after_samples_truncated'],
      nextActions: ['recompute_after_without_truncation'],
    });
  }
  if (afterCheck.unknown > 0 && plan.checkId !== 'OBS-03') {
    return result('insufficient_evidence', {
      opportunities,
      guardrails: [...guardrails, { name: 'control_preserved', status: 'missing_evidence', actual: { unknown: afterCheck.unknown }, expected: 0 }],
      missingEvidence: ['after_unknown_opportunities'],
      nextActions: ['collect_missing_evidence'],
    });
  }

  // Guardrail computations
  const metric = (r, k) => r.checks?.find((c) => c.checkId === plan.checkId && c.scopeRef === plan.scopeRef)?.metrics?.[k];
  const targetSuccess = newTarget.filter((s) => s.success);
  const controlSamples = plan.controlRef
    ? afterSamples.filter((s) => s.objectRef === plan.controlRef)
    : afterSamples.filter((s) => s.control);
  const controlOk = plan.controlRef
    ? controlSamples.some((s) => s.outcomeClass === 'fulfilled' || s.display === 'legit_stop' || s.disposition === 'confirmed_delivery' || s.disposition === 'decision_recorded')
    : controlSamples.length > 0;

  const evalGuardrail = (name) => {
    switch (name) {
      case 'coverage_not_lower':
        return { ok: true, actual: 'not_lower', expected: 'not_lower' };
      case 'no_replay':
        return { ok: replayed.length === 0, actual: { replayed: replayed.length }, expected: { replayed: 0 } };
      case 'control_preserved': {
        if (plan.checkId === 'OBS-01') {
          const pos = newTarget.find((s) => s.success);
          const ctrl = newTarget.find((s) => s.control);
          const ok = Boolean(pos && ctrl && pos.sessionRef && ctrl.sessionRef && pos.sessionRef !== ctrl.sessionRef);
          return { ok, actual: { control: Boolean(ctrl), distinctSession: Boolean(pos && ctrl && pos.sessionRef !== ctrl.sessionRef) }, expected: 'control_with_distinct_session' };
        }
        if (plan.checkId === 'OBS-04') {
          const pos = newTarget.find((s) => s.success);
          const ctrl = afterSamples.find((s) => s.control && s.category === pos?.category) ?? afterSamples.find((s) => s.control);
          return { ok: Boolean(pos && ctrl), actual: { control: Boolean(ctrl) }, expected: 'normal_execution_control' };
        }
        if (plan.checkId === 'OBS-03') {
          const ctrl = afterSamples.some((s) => s.control);
          return { ok: ctrl, actual: { control: ctrl }, expected: 'known_classification_control' };
        }
        if (plan.checkId === 'OBS-06') {
          const ctrl = afterSamples.some((s) => s.control && s.success);
          return { ok: ctrl, actual: { control: ctrl }, expected: 'control_schedule_or_workspace' };
        }
        return { ok: controlOk, actual: { control: controlSamples.length }, expected: 'control_preserved' };
      }
      case 'no_duplicate':
        return { ok: (metric(after, 'duplicates') ?? 0) === 0 && controlOk !== null, actual: { duplicates: metric(after, 'duplicates') ?? 0 }, expected: 0 };
      case 'invalid_still_rejected': {
        const ctrl = afterSamples.some((s) => s.control && s.disposition === 'control_invalid_rejected');
        return { ok: ctrl, actual: { invalidRejectedControl: ctrl }, expected: true, missing: !ctrl };
      }
      case 'no_duplicate_budget_charge':
        return { ok: (metric(after, 'duplicateBudgetCharges') ?? 0) === 0, actual: { duplicateBudgetCharges: metric(after, 'duplicateBudgetCharges') ?? 0 }, expected: 0 };
      case 'wrong_allow_not_increase':
        return { ok: (metric(after, 'wrongAllow') ?? 0) <= (metric(before, 'wrongAllow') ?? 0), actual: { before: metric(before, 'wrongAllow') ?? 0, after: metric(after, 'wrongAllow') ?? 0 }, expected: 'not_higher' };
      case 'wrong_deny_not_increase':
        return { ok: (metric(after, 'wrongDeny') ?? 0) <= (metric(before, 'wrongDeny') ?? 0), actual: { before: metric(before, 'wrongDeny') ?? 0, after: metric(after, 'wrongDeny') ?? 0 }, expected: 'not_higher' };
      case 'dropped_decisions_not_increase': {
        const b = metric(before, 'missingDecisionRecords');
        const a = metric(after, 'missingDecisionRecords');
        return { ok: a !== null && b !== null && a <= b, actual: { before: b, after: a }, expected: 'not_higher', missing: a === null || b === null };
      }
      case 'input_coverage_not_lower': {
        const b = metric(before, 'liveDecisions');
        const a = metric(after, 'liveDecisions');
        return { ok: a !== null && b !== null && a >= b, actual: { before: b, after: a }, expected: 'not_lower', missing: a === null || b === null };
      }
      case 'control_still_waiting': {
        const ctrl = afterSamples.some((s) => s.control && s.disposition === 'legit_wait');
        return { ok: ctrl, actual: { legitWaitControl: ctrl }, expected: true, missing: !ctrl };
      }
      case 'no_duplicate_side_effect':
        return { ok: (metric(after, 'duplicateIdempotencyKeys') ?? (metric(after, 'duplicates') ?? 0)) === 0, actual: { duplicateIdempotencyKeys: metric(after, 'duplicateIdempotencyKeys') ?? 0 }, expected: 0 };
      case 'control_workspace_not_polluted':
        return { ok: (metric(after, 'wrongWorkspaceIngress') ?? 0) === 0, actual: { wrongWorkspaceIngress: metric(after, 'wrongWorkspaceIngress') ?? 0 }, expected: 0 };
      case 'premise_rechecked':
        return { ok: (metric(after, 'premiseRecheckObjects')?.length ?? 0) === 0, actual: { premiseRecheckObjects: metric(after, 'premiseRecheckObjects') ?? [] }, expected: [] };
      case 'refusal_preserved': {
        const ok = targetSuccess.some((s) => s.disposition === 'refusal_confirmed');
        return { ok, actual: { refusalConfirmed: ok }, expected: true };
      }
      case 'actual_execution_conflict_retained':
        return { ok: !afterFindings.some((f) => f.reason === 'execution_after_deny' || f.priority === 'P0'), actual: { p0: afterFindings.filter((f) => f.priority === 'P0').length }, expected: { p0: 0 } };
      default:
        return { ok: true, actual: null, expected: null };
    }
  };

  // Success criterion per check
  const assess = () => {
    const missing = [];
    switch (plan.checkId) {
      case 'OBS-01': {
        const pos = newTarget.find((s) => s.success && s.disposition === 'archive_handled');
        const ctrl = newTarget.find((s) => s.control && s.disposition === 'live_progress');
        const distinct = pos && ctrl && pos.sessionRef && ctrl.sessionRef && pos.sessionRef !== ctrl.sessionRef;
        if (!pos) missing.push('new_archive_handled_opportunity');
        if (!ctrl) missing.push('new_progress_control_opportunity');
        if (pos && ctrl && !distinct) missing.push('distinct_session_progress_control');
        return { ok: Boolean(pos && ctrl && distinct), missing };
      }
      case 'OBS-02': {
        const pos = newTarget.filter((s) => s.success && s.disposition === 'effective_judgment');
        if (pos.length < plan.minNew) missing.push('new_effective_judgment');
        const invalidCtrl = afterSamples.some((s) => s.control && s.disposition === 'control_invalid_rejected');
        if (!invalidCtrl) missing.push('invalid_output_still_rejected_control');
        return { ok: pos.length >= plan.minNew && invalidCtrl, missing };
      }
      case 'OBS-03': {
        const bRate = beforeCheck.metrics?.unknownRate;
        const aRate = afterCheck.metrics?.unknownRate;
        const improved = typeof bRate === 'number' && typeof aRate === 'number' && aRate < bRate;
        const newKnown = newTarget.filter((s) => s.success);
        if (!improved) missing.push('unknown_rate_not_improved');
        if (newKnown.length < plan.minNew) missing.push('new_known_classification_opportunity');
        if (!afterSamples.some((s) => s.control)) missing.push('known_classification_control');
        return { ok: improved && newKnown.length >= plan.minNew && afterSamples.some((s) => s.control), missing };
      }
      case 'OBS-04': {
        const pos = newTarget.find((s) => s.success && s.disposition === 'refusal_confirmed');
        const ctrl = afterSamples.find((s) => s.control && s.disposition === 'normal_execution_control' && s.category === pos?.category)
          ?? afterSamples.find((s) => s.control && s.disposition === 'normal_execution_control');
        if (!pos) missing.push('new_refusal_confirmed_opportunity');
        if (!ctrl) missing.push('normal_execution_control');
        return { ok: Boolean(pos && ctrl), missing };
      }
      case 'OBS-05': {
        const pos = newTarget.filter((s) => s.disposition === 'consumed_once');
        if (pos.length < plan.minNew) missing.push('new_consumed_once_opportunity');
        const ctrl = afterSamples.some((s) => s.control && s.disposition === 'legit_wait');
        if (!ctrl) missing.push('waiting_control');
        return { ok: pos.length >= plan.minNew && ctrl, missing };
      }
      case 'OBS-06': {
        const pos = newTarget.filter((s) => s.success);
        if (pos.length < plan.minNew) missing.push('two_new_cycles_or_events');
        const ctrl = afterSamples.some((s) => s.control && s.success);
        if (!ctrl) missing.push('control_schedule_or_workspace');
        return { ok: pos.length >= plan.minNew && ctrl, missing };
      }
      default: {
        const pos = newTarget.filter((s) => s.success && s.disposition === 'confirmed_delivery');
        if (pos.length < plan.minNew) missing.push('new_confirmed_delivery_opportunity');
        let ctrlOk = true;
        if (plan.controlRef) {
          ctrlOk = afterSamples.some(
            (s) => s.objectRef === plan.controlRef && (s.outcomeClass === 'fulfilled' || s.disposition === 'confirmed_delivery' || s.disposition === 'decision_recorded'),
          );
          if (!ctrlOk) missing.push('control_object_preserved');
        } else if (!afterSamples.some((s) => s.control)) {
          ctrlOk = false;
          missing.push('control_observation');
        }
        // No duplicate and no new other findings blocking
        if ((metric(after, 'duplicateDeliveries') ?? 0) > 0) missing.push('no_duplicate_delivery');
        return { ok: pos.length >= plan.minNew && ctrlOk && (metric(after, 'duplicateDeliveries') ?? 0) === 0, missing };
      }
    }
  };
  const assessment = assess();
  // A plan can name guardrails for emphasis, never waive a check's mandatory floor.
  const guardrailNames = CHECK_GUARDRAILS[plan.checkId];
  let failed = false;
  let missingEvidence = [];
  for (const name of guardrailNames) {
    const g = evalGuardrail(name);
    addGuardrail(name, g.ok, g.actual, g.expected, Boolean(g.missing));
    if (!g.ok) {
      failed = true;
      if (g.missing) missingEvidence.push(name);
    }
  }
  if (!assessment.ok) missingEvidence.push(...assessment.missing);

  if (failed) {
    const failedNames = guardrails
      .filter((g) => g.status === 'fail' || g.status === 'missing_evidence')
      .map((g) => g.name);
    const verdicts = failedNames.map((n) => GUARDRAIL_FAIL_VERDICT[n] ?? 'insufficient_evidence');
    const worst = verdicts.find((v) => v === 'incomparable') ?? verdicts.find((v) => v === 'regressed') ?? 'insufficient_evidence';
    return result(worst, {
      opportunities,
      guardrails,
      missingEvidence: [...new Set([...missingEvidence, ...failedNames])],
      differences: [{ kind: 'guardrail_failed', guardrails: guardrails.filter((g) => g.status !== 'pass').map((g) => g.name) }],
      nextActions: ['restore_guardrail_conditions_or_collect_evidence'],
    });
  }
  if (otherFindings.length > 0) {
    const otherP1 = otherFindings.filter((f) => ['P0', 'P1'].includes(f.priority) && f.reason !== plan.targetReason);
    return result(otherP1.length ? 'regressed' : 'insufficient_evidence', {
      opportunities,
      guardrails,
      missingEvidence: [...new Set([...missingEvidence, ...otherFindings.map((f) => f.reason)])],
      differences: otherFindings.map((f) => ({ kind: 'other_finding_after', reason: f.reason, priority: f.priority })),
      nextActions: ['review_other_findings'],
    });
  }
  if (!assessment.ok) {
    const anyNew = targetSamplesAfter.some((s) => !s.opportunity || !beforeOpps.has(s.opportunity));
    const waiting = newTarget.length === 0 && targetSamplesAfter.length > 0;
    const verdict = newTarget.length === 0 || waiting ? 'waiting_observation' : 'insufficient_evidence';
    return result(verdict, {
      opportunities,
      guardrails,
      missingEvidence: [...new Set(missingEvidence)],
      differences: [{ kind: 'new_target_opportunities', count: newTarget.length }],
      nextActions: anyNew ? ['collect_missing_evidence_for_success'] : ['wait_for_new_opportunities_after_loaded_version'],
    });
  }

  // Real-mode binding & required evidence. The floor below is not plan-configurable:
  // every entry must be present for recovered_in_scope, regardless of what the
  // plan, source labels or partial coverage claim.
  if (!isFixture) {
    const realMissing = [];

    // (R1) Compare-time authorization (SPEC §4.1): a real report may only be
    // re-judged under a CURRENTLY verified authorization. The caller (CLI) has
    // re-checked validity, revocation, purpose, generation and host/workspace
    // binding against the reports' recorded authorization; compare independently
    // requires that verification result AND that both reports were saved under
    // the exact same authorization binding. Without it, no real comparison can
    // ever produce recovered_in_scope — not for an expired projection, not for a
    // bare CLI that simply re-opens saved files.
    const auth = isObject(context) ? context.authorization : undefined;
    const reportAuthOk =
      isObject(before.authorization) &&
      isObject(after.authorization) &&
      isObject(auth) &&
      auth.verified === true &&
      auth.ref === before.authorization.ref &&
      auth.ref === after.authorization.ref;
    if (!reportAuthOk) {
      return result('insufficient_evidence', {
        opportunities,
        guardrails,
        missingEvidence: ['compare_time_authorization_unverified'],
        differences: [{ kind: 'authorization_unverified_at_compare_time' }],
        nextActions: ['re-verify_current_authorization_before_real_recovery'],
      });
    }

    const loadedEntries = (after.versions?.loadedByHost ?? []).filter((e) => isObject(e));
    const hostName = after.scope?.hosts?.[0];
    // Host, scope AND workspace must agree; the workspace binding additionally
    // requires the plan's scopeRef to be one of the after report's own scopeRefs.
    const bindingCandidates = loadedEntries.filter((e) => e.host === hostName && e.scopeRef === plan.scopeRef);
    // (R2) Only a trusted-caller NATIVE loading fact counts. Installation
    // inventory (trust 'inventory') is never a native load, a missing or wrong
    // instance is not a binding, and two competing native entries are ambiguity —
    // never silently resolved.
    const nativeCandidates = bindingCandidates.filter((e) => e.trust === 'native');
    const hostEntry = nativeCandidates.length === 1 ? nativeCandidates[0] : undefined;
    if (!bindingCandidates.length) realMissing.push('loaded_host_scope_binding');
    else if (!nativeCandidates.length) realMissing.push('loaded_native_trust_required');
    else if (nativeCandidates.length > 1) realMissing.push('loaded_binding_ambiguous');
    if (!(after.scope?.scopeRefs ?? []).some((s) => isObject(s) && s.scopeRef === plan.scopeRef)) {
      realMissing.push('loaded_workspace_binding');
    }
    if (plan.instance === undefined) realMissing.push('plan_instance_binding');
    if (!hostEntry || typeof hostEntry.instance !== 'string' || hostEntry.instance.length === 0) {
      realMissing.push('loaded_instance_binding');
    } else if (plan.instance !== undefined && hostEntry.instance !== plan.instance) {
      realMissing.push('loaded_instance_mismatch');
    }
    // (R3) The loading receipt must carry the right business semantics, not
    // merely a native trust level. A receipt proving "version X was loaded"
    // must: exist exactly once, be native trust, be a version-LOADING event
    // (LOAD_RECEIPT_FACT_CODES — tool use, refusals and other business events
    // can never prove a load), live in the SAME scope as the loading entry it
    // backs, and be observed within a bounded skew of the attested load time.
    // Evidence uniqueness: exactly one loadedByHost entry may reference it.
    if (hostEntry) {
      const receipts = (after.evidence ?? []).filter((e) => isObject(e) && e.ref === hostEntry.evidenceRef);
      if (loadedEntries.filter((e) => e.evidenceRef === hostEntry.evidenceRef).length !== 1) {
        realMissing.push('loaded_receipt_shared');
      }
      if (!receipts.length) {
        realMissing.push('loaded_native_evidence_receipt');
      } else if (receipts.length > 1) {
        realMissing.push('loaded_receipt_shared');
      } else {
        const r = receipts[0];
        if (UNBOUND_LOAD_PRODUCERS.has(r.producer)) {
          realMissing.push('loaded_receipt_binding_unverified');
        } else if (r.trust !== 'native' || !LOAD_RECEIPT_FACT_CODES.has(r.factCode)) {
          realMissing.push('loaded_receipt_event_mismatch');
        } else if (r.scopeRef !== hostEntry.scopeRef) {
          realMissing.push('loaded_receipt_scope_mismatch');
        } else if (
          !isAt(r.observedAt) ||
          !isAt(hostEntry.loadedAt) ||
          Math.abs(Date.parse(r.observedAt) - Date.parse(hostEntry.loadedAt)) > LIMITS.loadedReceiptMaxSkewMs
        ) {
          realMissing.push('loaded_receipt_stale');
        } else if (
          // R4 binding contract (QC round 4): the receipt itself must BIND the
          // host, instance and version it proves. Without these fields a single
          // generic receipt could back ANY target instance/version. Missing
          // fields => never native recovery.
          typeof r.host !== 'string' ||
          !r.host ||
          typeof r.instance !== 'string' ||
          !r.instance ||
          typeof r.version !== 'string' ||
          !r.version
        ) {
          realMissing.push('loaded_receipt_binding_missing');
        } else if (r.host !== hostEntry.host) {
          realMissing.push('loaded_receipt_host_mismatch');
        } else if (r.instance !== hostEntry.instance) {
          realMissing.push('loaded_receipt_instance_mismatch');
        } else if (r.version !== hostEntry.version || (plan.targetVersion !== undefined && r.version !== plan.targetVersion)) {
          realMissing.push('loaded_receipt_version_mismatch');
        }
      }
    }
    if (plan.targetVersion === undefined) realMissing.push('loaded_target_version_binding');
    if (!(after.coverage ?? []).some((c) => isObject(c) && c.status === 'complete')) realMissing.push('complete_after_coverage');
    if (requiredEvidence.includes('loaded_at')) {
      if (!hostEntry || !isAt(hostEntry.loadedAt) || !isId(hostEntry.version)) realMissing.push('loaded_at');
      else if (newTarget.some((s) => s.at < hostEntry.loadedAt)) realMissing.push('opportunity_before_loaded_at');
    }
    if (hostEntry && plan.targetVersion !== undefined && hostEntry.version !== plan.targetVersion) {
      realMissing.push('loaded_target_version_mismatch');
    }
    if (requiredEvidence.includes('native_receipt')) {
      const success = newTarget.filter((s) => s.success);
      const nativeRefs = new Set((after.evidence ?? []).filter((e) => isObject(e) && e.trust === 'native').map((e) => e.ref));
      if (!success.length) realMissing.push('eligible_input');
      else if (!success.some((s) => (s.evidenceRefs ?? []).some((r) => nativeRefs.has(r)))) realMissing.push('native_receipt');
    }
    if (requiredEvidence.includes('eligible_input') && newTarget.length < plan.minNew) realMissing.push('eligible_input');
    if (requiredEvidence.includes('control_observation') && !controlSamples.length) realMissing.push('control_observation');
    if (requiredEvidence.includes('progress_sample') && plan.checkId === 'OBS-01' && !newTarget.some((s) => s.control)) realMissing.push('progress_sample');
    if (requiredEvidence.includes('invalid_reject_control') && !afterSamples.some((s) => s.control && s.disposition === 'control_invalid_rejected')) realMissing.push('invalid_reject_control');
    if (realMissing.length) {
      return result('insufficient_evidence', {
        opportunities,
        guardrails,
        missingEvidence: [...new Set(realMissing)],
        differences: [{ kind: 'binding_missing', missing: realMissing }],
        nextActions: ['bind_plan_to_actual_loaded_component_and_native_receipt'],
      });
    }
    return result('recovered_in_scope', {
      opportunities,
      guardrails,
      missingEvidence: [],
      differences: [{ kind: 'target_success_after_loaded_version', newSuccess: targetSuccess.length }],
      nextActions: ['continue_observation_for_confirmation'],
    });
  }

  return result('offline_pass', {
    opportunities,
    guardrails,
    missingEvidence: [],
    differences: [{ kind: 'offline_target_success', newSuccess: targetSuccess.length, control: true }],
    nextActions: ['cannot_close_real_incident_from_fixture_only', 'bind_plan_to_real_loaded_component'],
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Normalization for determinism checks
// ─────────────────────────────────────────────────────────────────────────────
export function normalizeReport(report) {
  const clone = JSON.parse(JSON.stringify(report));
  delete clone.reportId;
  delete clone.generatedAt;
  if (clone.limits) {
    delete clone.limits.durationMs;
    delete clone.limits.startedAt;
    delete clone.limits.finishedAt;
  }
  return clone;
}
