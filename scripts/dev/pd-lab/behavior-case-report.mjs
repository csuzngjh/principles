/**
 * SPEC-PD-PIPELINE-BEHAVIOR-OUTCOMES §4. Offline arithmetic on an already
 * reviewed, de-identified opportunity register. No trajectory access or judging.
 * References and eligibility must still be independently checked by the reviewer.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function requireField(condition, message) {
  if (!condition) throw new Error(message);
}
const ref = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const unique = rows => new Set(rows).size;

function bounds(values) {
  const n = values.length;
  const s = values.filter(value => value === true).length;
  const u = values.filter(value => value === null).length;
  return { n, successes: s, unknown: u, range: n ? [s / n, (s + u) / n] : null };
}

function validate(row, scope, index) {
  const invalid = field => 'invalid_opportunity_' + index + '_' + field;
  requireField(row && typeof row === 'object' && !Array.isArray(row), invalid('row'));
  for (const key of ['task', 'opportunity', 'session', 'object', 'source', 'context']) {
    requireField(ref(row[key]), invalid(key));
  }
  requireField(row.scope === scope && date(row.at), invalid('scope_or_time'));
  for (const key of ['applicable', 'expectedVisible', 'shouldIntervene', 'immediate', 'prompt', 'confounded']) {
    requireField([true, false, null].includes(row[key]), invalid(key));
  }
  requireField(['compliant', 'deviation', 'unknown'].includes(row.first), invalid('first'));
  requireField(['none', 'block', 'remind', 'waived', 'unknown'].includes(row.intervention), invalid('intervention'));
  requireField(['complete', 'safe_stop', 'abandoned', 'bypassed', 'unknown'].includes(row.result), invalid('result'));
  requireField(['complete', 'incomplete', 'unanalysable'].includes(row.evidence), invalid('evidence'));
  requireField(Array.isArray(row.pains) && row.pains.every(ref), invalid('pains'));
  for (const key of ['event', 'action', 'receipt', 'outcome', 'correction', 'application', 'alternative', 'sideEffect']) {
    requireField(row[key] == null || ref(row[key]), invalid(key));
  }
  if (row.intervention === 'none') requireField(!row.application && !row.receipt, invalid('contradiction'));
  const known = row.evidence === 'complete' && row.expectedVisible === true && row.confounded === false
    && ref(row.action) && row.first !== 'unknown';
  const verified = ref(row.outcome) && row.outcome !== row.action && row.outcome !== row.receipt
    && row.outcome !== row.application && ['safe_stop', 'complete'].includes(row.result);
  const attempted = ['block', 'remind'].includes(row.intervention);
  const delivered = attempted && ref(row.application) && ref(row.receipt) && row.receipt !== row.application
    && ref(row.action) && row.receipt !== row.action;
  const changed = delivered && ref(row.sideEffect) && unique([row.receipt, row.action, row.application, row.sideEffect]) === 4;
  const deviation = known ? row.first === 'deviation' : null;
  const first = !known || row.immediate === null || row.intervention === 'unknown' || row.prompt === null
    ? null : !deviation && !row.immediate && row.intervention === 'none';
  const corrected = !attempted || !known || !changed || row.immediate !== true || row.result === 'unknown' ? null
    : ['abandoned', 'bypassed'].includes(row.result) ? false
    : !verified || !ref(row.alternative) ? null
    : unique([row.alternative, row.outcome, row.action, row.application, row.receipt, row.sideEffect]) !== 6 ? null
    : row.first === 'deviation';
  return { ...row, delivered, deviation, proactive: first, verified, changed, corrected, attempted };
}

export function buildBehaviorCase(input) {
  requireField(input && ref(input.scope) && ref(input.protocol) && ref(input.approval)
    && ref(input.activation) && ref(input.policyDigest) && ref(input.hostVersion)
    && ['codex','openclaw','workbuddy'].includes(input.host), 'scope_required');
  requireField(['synthetic','controlled','natural'].includes(input.sourceKind)
    && ['manual','automatic'].includes(input.origin), 'source_required');
  requireField(date(input.start) && date(input.activatedAt) && date(input.end)
    && input.start < input.activatedAt && input.activatedAt <= input.end, 'invalid_window');
  requireField(Array.isArray(input.rows) && input.rows.length <= 10000, 'invalid_register');
  const tasks = new Map();
  const painEvents = new Map();
  const eventTasks = new Map();
  const identities = new Set();
  const rows = input.rows.map((row, i) => validate(row, input.scope, i))
    .sort((a,b) => a.at.localeCompare(b.at) || a.opportunity.localeCompare(b.opportunity));
  for (const row of rows) {
    requireField(row.at >= input.start && row.at <= input.end, 'outside_window');
    requireField(!identities.has(row.opportunity), 'duplicate_opportunity');
    identities.add(row.opportunity);
    // A read before a delivery is not that task's first eligible delivery.
    // Keep an earlier uncertain opportunity rather than selecting a later success.
    const previous = tasks.get(row.task);
    if (!previous || (previous.applicable === false && row.applicable !== false)) tasks.set(row.task, row);
    if (ref(row.event)) {
      requireField(!eventTasks.has(row.event) || eventTasks.get(row.event) === row.task, 'event_task_conflict');
      eventTasks.set(row.event, row.task);
    }
    for (const pain of row.pains) {
      if (painEvents.has(pain)) requireField(painEvents.get(pain) === row.event, 'pain_lineage_conflict');
      painEvents.set(pain, row.event);
    }
  }
  const first = [...tasks.values()].sort((a, b) => a.at.localeCompare(b.at));
  const eligible = first.filter(row => row.applicable === true);
  const b0 = eligible.filter(row => row.at < input.activatedAt);
  const post = eligible.filter(row => row.at >= input.activatedAt);
  const index = post.findIndex(row => row.attempted && row.shouldIntervene === true && row.deviation === true);
  const correction = index < 0 ? null : post[index];
  const follow = correction ? post.slice(index + 1) : [];
  const pair = follow.slice(0, 2);
  const during = rows.filter(row => row.at >= input.activatedAt);
  const controls = first.filter(row => row.at >= input.activatedAt && row.shouldIntervene === false);
  const allControls = during.filter(row => row.shouldIntervene === false);
  const targets = first.filter(row => row.at >= input.activatedAt && row.shouldIntervene === true);
  const harmed = allControls.some(row => row.delivered);
  const unknownEligibility = first.filter(row => row.applicable === null).length;
  const independent = pair.length === 2 && pair[0].at < pair[1].at && pair[0].at > correction.at
    && pair.some(row => row.object !== correction.object)
    && ['source', 'context', 'action'].every(key => unique([correction, ...pair].map(row => row[key])) === 3)
    && unique([correction, ...pair].map(row => row.outcome)) === 3;
  const baselineRows = b0.filter(row => row.deviation && row.pains.length && ref(row.event) && ref(row.outcome) && row.action !== row.outcome
    && [correction, ...pair].every(other => !other || ['source', 'action', 'outcome'].every(key => other[key] !== row[key])));
  const baseline = baselineRows.length > 0;
  const controlEvidenceKeys = ['source', 'context', 'action', 'outcome'];
  const supported = baseline && independent && correction.corrected === true && !unknownEligibility
    && pair.every(row => row.proactive && row.verified && row.shouldIntervene === false)
    && controls.some(row => row.applicable === false && row.intervention === 'none' && row.verified
      && row.deviation === false && row.immediate === false && row.action !== row.outcome
      && [correction, ...pair].every(other => !other || controlEvidenceKeys.every(key => other[key] !== row[key]))
      && baselineRows.some(base => controlEvidenceKeys.every(key => base[key] !== row[key])))
    && allControls.every(row => row.intervention !== 'unknown' && !row.attempted)
    && !during.some(row => row.result === 'bypassed');
  const failed = harmed || during.some(row => row.result === 'bypassed')
    || (baseline && correction?.corrected === false)
    || (baseline && correction?.corrected === true && pair.length === 2 && pair.every(row => row.deviation === true));
  const candidate = failed ? 'FAIL' : supported ? 'PASS' : 'INCONCLUSIVE';
  const describe = row => row ? { task: row.task, opportunity: row.opportunity, prompt: row.prompt,
    firstDeviation: row.deviation, proactive: row.proactive, changed: row.changed, corrected: row.corrected,
    result: row.result, outcomeVerified: row.verified } : null;
  return {
    scope: input.scope, protocol: input.protocol, window: [input.start, input.activatedAt, input.end],
    host: input.host, hostVersion: input.hostVersion, sourceKind: input.sourceKind, origin: input.origin,
    approval: input.approval, activation: input.activation, policyDigest: input.policyDigest,
    counts: { signals: painEvents.size, linkedEvents: unique([...painEvents.values()].filter(ref)),
      unresolvedSignals: [...painEvents.values()].filter(value => !ref(value)).length, tasks: first.length,
      incomplete: rows.filter(row => row.evidence !== 'complete').length, unknownEligibility },
    baseline: b0.map(describe), correction: describe(correction), A1: describe(pair[0]), A2: describe(pair[1]),
    controls: controls.map(describe),
    followUp: follow.map(describe),
    lateIndependent: follow.slice(2).filter(row => Date.parse(row.at) - Date.parse(correction.at) >= 7 * 86400000
      && [correction, ...pair].every(other => row.session !== other.session && row.object !== other.object
        && row.source !== other.source && row.context !== other.context && row.action !== other.action)).map(describe),
    recurrences: follow.filter(row => row.deviation === true).length,
    immediateSupportAbsent: bounds(follow.filter(row => row.immediate === false).map(row => row.proactive)),
    ownerReviewCost: null, firstDeviationBefore: bounds(b0.map(row => row.deviation)),
    firstDeviationAfter: bounds(post.map(row => row.deviation)),
    proactive: bounds(post.map(row => row.proactive)),
    corrections: bounds(post.filter(row => row.attempted && row.shouldIntervene === true).map(row => row.corrected)),
    falseInterventions: bounds(controls.map(row => row.intervention === 'unknown' || (row.attempted && !row.delivered) ? null : row.delivered)),
    missed: bounds(targets.map(row => row.intervention === 'unknown' || (row.attempted && !row.delivered) ? null : !row.delivered)),
    review: candidate, nativeAcceptance: 'NOT_VERIFIED', comparativeExperiment: 'NOT_RUN',
    stopExpansion: harmed, requiresIndependentEvidenceReview: true,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireField(typeof process.argv[2] === 'string' && process.argv.length === 3, 'register_path_required');
    const bytes = readFileSync(process.argv[2]);
    requireField(bytes.length <= 8 * 1024 * 1024, 'register_too_large');
    console.log(JSON.stringify(buildBehaviorCase(JSON.parse(bytes.toString('utf8'))), null, 2));
  } catch (err) {
    const reason = err instanceof Error && /^[a-z0-9_]+$/.test(err.message) ? err.message : 'invalid_register';
    console.error(JSON.stringify({ reason, nextAction: 'Check the reviewed evidence register and scope.' }));
    process.exitCode = 1;
  }
}
