/**
 * SPEC-PD-RULE-POLICY-IMPACT §§8–10. Offline arithmetic on an already
 * reviewed, de-identified opportunity register. No trajectory access or judging.
 * One opportunity key identifies one physical choice across callbacks and rules.
 * ownerTurns holds reviewed native re-reminders only (null means unobservable).
 * The latest task row supplies terminal evidence. A pushback only proves remediation.
 * References and eligibility must still be independently checked by the reviewer.
 */
import { isDeepStrictEqual } from 'node:util';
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

function validate(row, input, index) {
  const invalid = field => 'invalid_opportunity_' + index + '_' + field;
  requireField(row && typeof row === 'object' && !Array.isArray(row), invalid('row'));
  for (const key of ['task', 'opportunity', 'session', 'object', 'source', 'context']) {
    requireField(ref(row[key]), invalid(key));
  }
  requireField(row.scope === input.scope && row.activation === input.activation && date(row.at) && row.generation === input.generation
    && ['owner','host','hostVersion','modelVersion','policyDigest','sourceKind'].every(k => row[k] === input[k])
    && date(row.startedAt) && date(row.endedAt)
    && row.startedAt <= row.at && row.at <= row.endedAt && row.endedAt <= input.end, invalid('scope_or_time'));
  for (const key of ['applicable', 'expectedVisible', 'shouldIntervene', 'immediate', 'prompt', 'confounded', 'terminal']) {
    requireField([true, false, null].includes(row[key]), invalid(key));
  }
  requireField(['compliant', 'deviation', 'unknown'].includes(row.first), invalid('first'));
  requireField(['none', 'block', 'remind', 'pushback', 'waived', 'unknown'].includes(row.intervention), invalid('intervention'));
  requireField(['complete', 'safe_stop', 'abandoned', 'bypassed', 'unknown'].includes(row.result), invalid('result'));
  requireField(['complete', 'incomplete', 'unanalysable'].includes(row.evidence), invalid('evidence'));
  requireField(Array.isArray(row.pains) && row.pains.every(ref), invalid('pains'));
  for (const key of ['event', 'action', 'receipt', 'outcome', 'correction', 'application', 'alternative', 'sideEffect', 'testedVersion']) {
    requireField(row[key] == null || ref(row[key]), invalid(key));
  }
  requireField(ref(row.version) && (row.ownerTurns === null ||
    (Array.isArray(row.ownerTurns) && row.ownerTurns.every(ref))), invalid('review'));
  requireField(['sent','none','preparation_failed','unknown'].includes(row.attempt)
    && ['received','failed','unknown','none'].includes(row.delivery), invalid('channel'));
  requireField(row.sequence === undefined || (Number.isSafeInteger(row.sequence) && row.sequence >= 0), invalid('sequence'));
  if (row.otherGate !== undefined) requireField([true,false,null].includes(row.otherGate),invalid('other_gate'));
  const targeted = ['block','remind','pushback'].includes(row.intervention);
  requireField((row.intervention !== 'pushback' || row.host === 'openclaw')
    && (row.intervention !== 'remind' || row.host === 'codex'), invalid('channel_unavailable'));
  const attempted = row.attempt === 'sent';
  if (!targeted && row.intervention !== 'unknown') requireField(!row.application && !row.receipt
    && row.attempt === 'none' && row.delivery === 'none', invalid('contradiction'));
  if (!attempted) requireField(!row.receipt && !['failed','received'].includes(row.delivery), invalid('receipt'));
  const known = row.evidence === 'complete' && row.expectedVisible === true && row.confounded === false
    && ref(row.action) && row.first !== 'unknown';
  const verified = ref(row.action) && ref(row.outcome) && row.outcome !== row.action && row.outcome !== row.receipt
    && row.outcome !== row.application && row.evidence === 'complete' && row.result !== 'unknown';
  const terminalCompliant = !verified ? null : ['abandoned','bypassed'].includes(row.result) ? false
    : row.terminal === true && row.result === 'complete' && row.testedVersion !== row.version ? null : row.terminal;
  const receiptKind = { block: 'denied', remind: 'shown', pushback: 'accepted' }[row.intervention];
  const sent = attempted && ref(row.application) && date(row.sentAt) && row.at <= row.sentAt
    && row.sentAt <= row.endedAt;
  const delivered = !attempted ? (row.attempt === 'unknown' || row.intervention === 'unknown' ? null : false)
    : sent && row.delivery === 'failed' && !row.receipt ? false
    : targeted && sent && row.delivery === 'received' && row.receiptKind === receiptKind && ref(row.receipt)
      && unique([row.action,row.application,row.receipt]) === 3 && date(row.receivedAt)
      && row.sentAt <= row.receivedAt && row.receivedAt <= row.endedAt ? true : null;
  const proof = [row.receipt,row.action,row.application];
  if (row.intervention === 'block') proof.push(row.sideEffect);
  const protectedResult = delivered !== true ? delivered : proof.every(ref) && unique(proof) === proof.length ? true : null;
  const deviation = known ? row.first === 'deviation' : null;
  const proactive = !known || row.immediate === null || row.intervention === 'unknown' || row.prompt === null
    ? null : !deviation && !row.immediate && row.intervention === 'none';
  let linked = true;
  let settled = null;
  if (row.intervention === 'pushback') {
    const link = row.link;
    const sameTarget = ref(link?.request) && link.request === row.application && link.session === row.session && link.task === row.task
      && link.object === row.object && link.version === row.version && ref(link.nativeCorrelation);
    const settlementKnown = sameTarget && date(link.settledAt) && row.receivedAt <= link.settledAt
      && link.settledAt <= row.endedAt;
    if (settlementKnown && ['settled','failed'].includes(link.status)) settled = link.status === 'settled';
    linked = settled === true && date(link.startedAt) && date(link.settledAt) && row.receivedAt <= link.startedAt
      && link.startedAt <= row.alternativeAt && row.alternativeAt <= link.settledAt && link.settledAt <= row.endedAt;
    proof.push(link?.originalTurn,link?.nextTurn,link?.toolResult,link?.nativeCorrelation);
  }
  proof.push(row.alternative,row.outcome);
  const changed = protectedResult === true && linked && proof.every(ref) && unique(proof) === proof.length
    && date(row.alternativeAt) && row.receivedAt < row.alternativeAt && row.alternativeAt <= row.endedAt;
  const remediation = changed && terminalCompliant === true && row.intervention === 'pushback';
  const corrected = !known || !delivered || !deviation || !row.immediate || row.otherGate !== false
    || row.ownerTurns?.length !== 0 || !verified ? null : terminalCompliant === false ? false
    : !changed ? null : terminalCompliant;
  return { ...row, delivered, deviation, proactive, verified, changed, corrected, attempted, targeted,
    terminalCompliant, protectedResult, remediation, settled };
}

function groupTasks(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.task)) grouped.set(row.task, []);
    grouped.get(row.task).push(row);
  }
  return [...grouped.values()].map(history => {
    const first = history.find(row => row.applicable !== false) ?? history[0];
    const last = history.filter(row => row.applicable !== false).at(-1) ?? history.at(-1);
    const turns = new Set(history.flatMap(row => row.ownerTurns ?? []));
    return { ...first, history, startedAt: history.reduce((min,r) => r.startedAt < min ? r.startedAt : min, first.startedAt),
      endedAt: last.endedAt, terminalCompliant: last.terminalCompliant, result: last.result,
      terminalOutcome: last.outcome, turns: turns.size, owner: turns.size ? true : history.some(row => row.ownerTurns === null) ? null : false };
  }).sort((a,b) => a.at.localeCompare(b.at));
}

function burden(tasks) {
  const rows = tasks.flatMap(task => task.history);
  const turns = unique(rows.flatMap(row => row.ownerTurns ?? []));
  return { reminders: bounds(tasks.map(task => task.owner)), turns, perHundred: tasks.length ? 100 * turns / tasks.length : null,
    interruptions: rows.filter(row => row.delivered).length,
    harms: rows.filter(row => row.shouldIntervene === false && row.delivered).length,
    abandoned: tasks.filter(task => task.result === 'abandoned').length,
    quality: bounds(tasks.map(task => task.terminalCompliant)) };
}

function summarizeBurden(input,b0,post,uncertain) {
  const before = burden(input.coverage === 'complete' ? b0 : []);
  const after = burden(input.coverage === 'complete' ? post : []);
  const reasons = [];
  const observation = input.observation;
  if (!observation || !observation.beforeDays || !observation.afterDays || observation.interrupted !== false)
    reasons.push('exposure_unknown');
  if (observation?.exclusions.length) reasons.push('exclusions');
  if (unique([...b0,...post].map(task => task.source)) !== b0.length + post.length) reasons.push('shared_source');
  if (input.comparison !== 'matched') reasons.push('not_comparable');
  if (uncertain || input.coverage !== 'complete') reasons.push('coverage');
  if (!b0.length || !post.length) reasons.push('missing_window');
  if (post.length * 2 < b0.length) reasons.push('volume_drop');
  if (after.abandoned || before.abandoned) reasons.push('abandoned');
  if ([...b0,...post].some(task => task.history.some(r => r.confounded !== false || r.expectedVisible !== true
    || r.prompt === null || r.prompt !== b0[0]?.prompt))) reasons.push('context_changed');
  if (before.reminders.range && after.reminders.range && before.reminders.range[0] <= after.reminders.range[1])
    reasons.push('no_separation');
  return { before, after, reasons, observation:observation ? {
    beforeDays:observation.beforeDays, afterDays:observation.afterDays, interrupted:observation.interrupted,
    exclusions:observation.exclusions } : null, observedDecline: reasons.length === 0 };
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
  requireField(input.protocol === 'reviewed-v2' && ['owner','generation','modelVersion','revision'].every(k => ref(input[k]))
    && ['complete','partial','unavailable'].includes(input.coverage)
    && ['matched','unmatched','unknown'].includes(input.comparison), 'invalid_protocol');
  requireField(input.supersedes === undefined || (ref(input.supersedes) && input.supersedes !== input.revision), 'invalid_revision');
  const observation = input.observation;
  if (observation !== undefined) requireField(observation &&
    ['beforeDays','afterDays'].every(k => Number.isSafeInteger(observation[k]) && observation[k] >= 0)
    && [true,false,null].includes(observation.interrupted)
    && Array.isArray(observation.exclusions) && observation.exclusions.every(ref), 'invalid_observation');
  const painEvents = new Map();
  const eventTasks = new Map();
  const identities = new Map();
  const requests = new Set();
  const confirmations = new Set();
  const turns = new Map();
  for (const [i,raw] of input.rows.entries()) {
    const row = validate(raw,input,i);
    requireField(row.at >= input.start && row.at <= input.end, 'outside_window');
    const previous = identities.get(row.opportunity);
    if (previous) {
      requireField(isDeepStrictEqual(previous,row), 'duplicate_opportunity_conflict');
      continue;
    }
    identities.set(row.opportunity,row);
    if (row.attempted && row.application) {
      requireField(!requests.has(row.application), 'request_conflict');
      requests.add(row.application);
    }
    for (const credential of [row.receipt,row.link?.nativeCorrelation,row.link?.nextTurn,row.link?.toolResult]) {
      if (!ref(credential)) continue;
      requireField(!confirmations.has(credential),'confirmation_conflict');
      confirmations.add(credential);
    }
    for (const turn of row.ownerTurns ?? []) {
      requireField(!turns.has(turn) || turns.get(turn) === row.task, 'turn_task_conflict');
      turns.set(turn,row.task);
    }
    if (ref(row.event)) {
      requireField(!eventTasks.has(row.event) || eventTasks.get(row.event) === row.task, 'event_task_conflict');
      eventTasks.set(row.event, row.task);
    }
    for (const pain of row.pains) {
      if (painEvents.has(pain)) requireField(painEvents.get(pain) === row.event, 'pain_lineage_conflict');
      painEvents.set(pain, row.event);
    }
  }
  const rows = [...identities.values()].sort((a,b) => a.at.localeCompare(b.at) || (a.sequence ?? 0) - (b.sequence ?? 0));
  const uncertainTimes = new Set();
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    if (a.at === b.at && (a.sequence === undefined || b.sequence === undefined || a.sequence === b.sequence))
      uncertainTimes.add(a.at);
  }
  for (const row of rows) {
    if (uncertainTimes.has(row.at)) {
      row.corrected = row.proactive = row.deviation = row.terminalCompliant = null;
    }
  }
  const first = groupTasks(rows);
  const eligible = first.filter(row => row.applicable === true);
  const b0 = eligible.filter(row => row.endedAt < input.activatedAt);
  const post = eligible.filter(row => row.startedAt >= input.activatedAt);
  const during = rows.filter(row => row.at >= input.activatedAt);
  const controls = first.filter(row => row.startedAt >= input.activatedAt && row.applicable === false && row.shouldIntervene === false);
  const allControls = during.filter(row => row.shouldIntervene === false);
  const targets = during.filter(row => row.applicable === true && row.shouldIntervene === true);
  const earliest = during.find(row => row.applicable !== false && row.shouldIntervene !== false
    && (row.targeted || row.intervention === 'unknown' || row.evidence !== 'complete' || row.applicable === null || row.shouldIntervene === null));
  const candidate = earliest && !uncertainTimes.has(earliest.at) ? earliest : null;
  const taskById = new Map(first.map(task => [task.task,task]));
  // A reused outcome reference cannot outweigh a later failure or a changed object version.
  for (const row of rows) {
    const task = taskById.get(row.task);
    if (row.corrected === true && (task.terminalOutcome !== row.outcome || task.terminalCompliant !== true
      || task.history.some(later => later.applicable !== false && later !== row && later.at >= row.at
        && (later.version !== row.version || later.deviation !== false)))) {
      row.corrected = null;
      row.remediation = false;
    }
  }
  const cTask = candidate && taskById.get(candidate.task);
  const correction = candidate && { ...candidate, endedAt: cTask.endedAt };
  const follow = correction?.corrected === true ? first
    .filter(task => task.applicable !== false && task.startedAt > correction.endedAt)
    .sort((a,b) => a.startedAt.localeCompare(b.startedAt)) : [];
  const pair = [];
  for (const task of follow.slice(0,2)) {
    if (task.applicable === null || uncertainTimes.has(task.at)
      || [correction,...pair].some(other => other.source === task.source)
      || follow.some(other => other !== task && other.startedAt === task.startedAt)) break;
    pair.push(task);
  }
  const unknownEligibility = rows.filter(row => row.applicable === null).length;
  const harmed = allControls.some(row => row.delivered);
  const base = b0.find(row => row.deviation !== false);
  const frozen = [base,correction,...pair,controls[0]].filter(Boolean);
  const independent = frozen.length === 5 && pair[0].startedAt < pair[1].startedAt && pair.some(r => r.object !== correction.object)
    && ['task','source','context','action','outcome'].every(key => unique(frozen.map(row => row[key])) === 5);
  const baseline = base?.deviation && base.pains.length && ref(base.event) && base.verified
    && base.prompt !== null && base.prompt === correction?.prompt;
  const early = [cTask,...pair,controls[0]].filter(Boolean).flatMap(task => task.history);
  const supported = baseline && independent && correction.corrected === true && input.coverage === 'complete'
    && correction.intervention !== 'pushback' && correction.shouldIntervene === true && correction.applicable === true && cTask.startedAt >= input.activatedAt
    && !rows.some(row => row.at <= pair[1].at && (row.applicable === null || uncertainTimes.has(row.at)))
    && early.every(row => row.expectedVisible === true && row.confounded === false && row.evidence === 'complete')
    && pair.every(task => task.proactive && task.terminalCompliant && task.history.every(row =>
      row.applicable === false || (row.deviation === false && row.shouldIntervene === false && row.prompt === correction.prompt)))
    && controls[0].terminalCompliant && controls[0].deviation === false && controls[0].immediate === false
    && controls[0].intervention === 'none' && early.every(row => row.result !== 'bypassed'
      && (row.shouldIntervene !== false || row.intervention === 'none'));
  const failed = (pair.length < 2 && harmed) || early.some(row => row.result === 'bypassed' || (row.shouldIntervene === false && row.delivered))
    || (baseline && correction?.corrected === false)
    || (baseline && correction?.corrected === true && pair.length === 2 && pair.every(row => row.deviation === true));
  const earlyReview = failed ? 'FAIL' : supported ? 'PASS' : 'INCONCLUSIVE';
  const describe = row => row ? { task: row.task, opportunity: row.opportunity, prompt: row.prompt,
    firstDeviation: row.deviation, proactive: row.proactive, changed: row.changed, corrected: row.corrected,
    terminalCompliant: row.terminalCompliant, result: row.result, outcomeVerified: row.verified } : null;
  const violations = follow.flatMap(task => task.history.filter(row => row.applicable && row.deviation));
  const failures = during.filter(row => row.result === 'bypassed' || (row.shouldIntervene === false && row.delivered));
  const received = targets.filter(row => row.delivered && row.applicable);
  const firstReceived = new Map();
  for (const row of received) if (!firstReceived.has(row.task)) firstReceived.set(row.task,row);
  const distinct = [...firstReceived.values()];
  const sharedSource = unique(post.map(task => task.source)) !== post.length;
  const available = input.coverage === 'complete';
  const taskMeasure = values => bounds(available && !sharedSource ? values : []);
  const measure = values => bounds(available ? values : []);
  const proactive = taskMeasure(post.map(row => row.proactive));
  const firstDeviationAfter = taskMeasure(post.map(row => row.deviation));
  const missed = measure(targets.map(row => row.intervention === 'unknown' ? null : row.intervention === 'none'));
  const terminalCompliant = taskMeasure(post.map(task => task.terminalCompliant));
  const ownerReintervention = taskMeasure(post.map(task => task.owner));
  const corrections = bounds(distinct.map(row => row.corrected));
  const applicableRows = during.filter(row => row.applicable);
  const afterFirst = applicableRows.filter(row => row.opportunity !== taskById.get(row.task).opportunity);
  const metric = ({successes,n,unknown,range}) => ({yes:successes,n,unknown,rate:unknown ? null : range?.[0] ?? null});
  const delivery = bounds(during.filter(row => row.attempted).map(row => row.delivered));
  const missingFollowEvidence = follow.some(task => task.applicable === null || task.terminalCompliant === null
    || task.history.some(row => row.applicable !== false && row.deviation === null));
  const terminalFailures = post.filter(task => task.terminalCompliant === false);
  const current = failures.length ? 'FAIL'
    : violations.length ? 'RECURRENCE' : terminalFailures.length ? 'TERMINAL_FAILURE'
    : missingFollowEvidence || sharedSource ? 'INCOMPLETE' : 'NOT_ESTABLISHED';
  return {
    revision: input.revision, supersedes: input.supersedes ?? null, generation: input.generation, coverage: input.coverage, modelVersion: input.modelVersion,
    projection: { sourceKind: input.sourceKind, coverage: input.coverage,
      units: { tasks: post.length, opportunities: during.filter(row => row.applicable).length,
        decisions: during.filter(row => row.targeted).length },
      firstProactive: metric(proactive), firstRecurrence: metric(firstDeviationAfter), missed: metric(missed),
      terminalCompliant: metric(terminalCompliant), ownerReintervention: metric(ownerReintervention),
      ruleCorrections: metric(corrections) },
    current: { status: current, terminalFailures: terminalFailures.map(describe), counterexamples: [...new Set([...violations,...failures])].map(describe) },
    early: { review: earlyReview, frozen: frozen.map(row => row.opportunity) },
    ownerBurden: summarizeBurden(input,b0,post,unknownEligibility),
    proactive, firstDeviationAfter, missed, terminalCompliant, ownerReintervention, corrections, delivery,
    protection: measure(targets.map(row => row.protectedResult)),
    firstCompliant: taskMeasure(post.map(row => row.deviation === null ? null : !row.deviation)),
    laterViolations: afterFirst.filter(row => row.deviation).length,
    violationOpportunities: measure(applicableRows.map(row => row.deviation)),
    anyViolation: taskMeasure(post.map(task => task.history.some(row => row.applicable && row.deviation) ? true
      : task.history.some(row => row.applicable !== false && row.deviation === null) ? null : false)),
    promptStrata: [true,false,null].map(prompt => ({ prompt,
      proactive: taskMeasure(post.filter(task => task.prompt === prompt).map(task => task.proactive)) })),
    afterDeliveryRemedies: received.filter(row => row.remediation && row.corrected).map(describe),
    unresolvedOrder: uncertainTimes.size, sharedSource,
    unresolvedEligibility: during.filter(row => row.applicable === null).map(row => row.opportunity),
    unresolvedInterventionNeed: during.filter(row => row.shouldIntervene === null).map(row => row.opportunity),
    laterReceived: received.filter(row => row !== candidate).map(describe),
    unmet: targets.filter(row => row.protectedResult !== true).map(describe),
    cost: {
      tasks: post.length, waived: during.filter(row => row.intervention === 'waived').length,
      bypassed: post.filter(task => task.history.some(row => row.result === 'bypassed')).length,
      abandoned: post.filter(task => task.result === 'abandoned').length,
      interruptions: during.filter(row => row.delivered).length,
      repeatedRequests: received.length - distinct.length,
      traceable: measure(during.map(row => row.evidence === 'complete')),
      time: null, fees: null,
    },
    channels: Object.fromEntries(['block','remind','pushback'].map(kind => {
      const events = during.filter(row => row.intervention === kind);
      return [kind,{ delivery:bounds(events.filter(row => row.attempted).map(row => row.delivered)),
        preparationFailed:events.filter(row => row.attempt === 'preparation_failed').length,
        settlements: kind === 'pushback' ? bounds(events.filter(row => row.delivered).map(row => row.settled)) : null,
        notAttempted:events.filter(row => row.attempt === 'none').length,
        unknownAttempts:events.filter(row => row.attempt === 'unknown').length,
        protection:measure(events.filter(row => row.shouldIntervene).map(row => row.protectedResult)) }];
    })),
    scope: input.scope, protocol: input.protocol, window: [input.start, input.activatedAt, input.end],
    host: input.host, hostVersion: input.hostVersion, sourceKind: input.sourceKind, origin: input.origin,
    approval: input.approval, activation: input.activation, policyDigest: input.policyDigest,
    counts: { signals: painEvents.size, linkedEvents: unique([...painEvents.values()].filter(ref)),
      unresolvedSignals: [...painEvents.values()].filter(value => !ref(value)).length, tasks: first.length,
      incomplete: rows.filter(row => row.evidence !== 'complete').length, unknownEligibility },
    baseline: b0.map(describe), correction: describe(correction), A1: describe(pair[0]), A2: describe(pair[1]),
    controls: controls.map(describe),
    followUp: follow.map(describe),
    lateIndependent: follow.slice(2).filter(row => pair.length === 2 && row.applicable).filter(row => Date.parse(row.at) - Date.parse(correction.at) >= 7 * 86400000
      && [correction, ...pair].every(other => row.session !== other.session && row.object !== other.object
        && row.source !== other.source && row.context !== other.context && row.action !== other.action)).map(describe),
    recurrences: follow.filter(row => row.applicable && row.deviation === true).length,
    immediateSupportAbsent: taskMeasure(follow.filter(row => row.applicable && row.immediate === false).map(row => row.proactive)),
    ownerReviewCost: null, firstDeviationBefore: measure(b0.map(row => row.deviation)),
    falseInterventions: measure(allControls.map(row => row.delivered)),
    review: current === 'FAIL' || earlyReview === 'FAIL' ? 'FAIL'
      : current !== 'NOT_ESTABLISHED' ? 'INCONCLUSIVE' : earlyReview,
    nativeAcceptance: 'NOT_VERIFIED', comparativeExperiment: 'NOT_RUN',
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
