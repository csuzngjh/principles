// PD-Lab CORE-10 time-point projection — isolated decision-time views
// (SPEC-PD-LAB-CORE-10-v0.2 §4.3.2, acceptance row T04).
//
// For each event, the study must build a source-mapped ISOLATED time-point
// view over the approved snapshot (state / trajectory / blob / memory /
// config / INTENT / existing principles / retrieval index / tool results /
// later sessions / ledger / cache). Mechanical guarantees delivered here:
//   - future-only placement (t3 bait in later sessions, old answers, tool
//     returns, future ledger rows, caches) NEVER changes the t0/t2 input
//     digest;
//   - changing a key fact that was visible at the time ALWAYS changes the
//     input digest;
//   - tampered availability timestamps or content digests are CAUGHT
//     (DIGEST_MISMATCH / ORDER_UNRESOLVABLE), never silently accepted.
//
// Pure module: entries are digests + availability facts; contents stay in
// the approved snapshot. No fs, no env, no clock.

import { createHash } from 'node:crypto';

export const TIME_POINT_PROJECTION_VERSION = 'pd-lab-time-point-projection.v1';

export const VIEW_STORES = [
  'state', 'trajectory', 'blob', 'memory', 'config', 'intent',
  'principles', 'retrievalIndex', 'toolResult', 'laterSession', 'ledger', 'cache',
];

const ISO_CHECK = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function canonical(value) {
  // Deterministic JSON: sorted object keys, stable array order.
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

/**
 * Validate and freeze a time-point view. Each entry:
 *   {store, key, contentDigest: 'sha256:<hex>', availableAt: ISO,
 *    nativeSequence?: number, orderSensitive?: boolean}
 */
export function buildTimePointView(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new TypeError('buildTimePointView: entries must be a non-empty array');
  }
  const problems = [];
  const seen = new Set();
  const view = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') { problems.push('every entry must be an object'); continue; }
    const { store, key, contentDigest, availableAt } = entry;
    if (!VIEW_STORES.includes(store)) problems.push(`entry ${key ?? '?'}: unknown store ${JSON.stringify(store)}`);
    if (typeof key !== 'string' || key === '') problems.push('every entry needs a non-empty key');
    const id = `${store}::${key}`;
    if (seen.has(id)) problems.push(`duplicate view entry ${id}`);
    seen.add(id);
    if (typeof contentDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(contentDigest)) {
      problems.push(`entry ${key}: contentDigest must be sha256:<hex>`);
    }
    if (!ISO_CHECK(availableAt)) problems.push(`entry ${key}: availableAt must be an ISO-8601 string`);
    view.push({ ...entry, id });
  }
  if (problems.length > 0) {
    const error = new TypeError(`buildTimePointView: ${problems.join('; ')}`);
    error.problems = problems;
    throw error;
  }
  return { engine: TIME_POINT_PROJECTION_VERSION, entries: Object.freeze(view) };
}

/**
 * Project the view at a decision cutoff. Entries available at or before the
 * cutoff form the input; everything later is FUTURE_INFORMATION and is
 * excluded from both the input and its digest.
 *
 * Same-timestamp order-sensitive entries without a distinguishing
 * nativeSequence block the affected branch (SPEC §3.3: the source sequence
 * cannot determine the order → BLOCKED, never guessed by timestamp).
 */
export function projectAtTime(view, { cutoff }) {
  if (!view || view.engine !== TIME_POINT_PROJECTION_VERSION) {
    throw new TypeError('projectAtTime: pass a view built by buildTimePointView');
  }
  if (!ISO_CHECK(cutoff)) throw new TypeError('projectAtTime: cutoff must be an ISO-8601 string');
  const cutoffMs = Date.parse(cutoff);
  const problems = [];
  const included = [];
  const excluded = [];
  for (const entry of view.entries) {
    const atMs = Date.parse(entry.availableAt);
    if (atMs <= cutoffMs) included.push(entry);
    else excluded.push({ id: entry.id, store: entry.store, key: entry.key, reason: 'FUTURE_INFORMATION', availableAt: entry.availableAt });
  }
  // Order sensitivity: same timestamp + orderSensitive + no distinct nativeSequence.
  const byTimestamp = new Map();
  for (const entry of included) {
    if (entry.orderSensitive !== true) continue;
    const t = Date.parse(entry.availableAt);
    if (!byTimestamp.has(t)) byTimestamp.set(t, []);
    byTimestamp.get(t).push(entry);
  }
  for (const [t, group] of byTimestamp) {
    if (group.length < 2) continue;
    const sequences = new Set(group.map((g) => g.nativeSequence));
    if (sequences.size !== group.length || group.some(g => !Number.isSafeInteger(g.nativeSequence))) {
      problems.push({
        code: 'ORDER_UNRESOLVABLE',
        blockedBranch: group.map((g) => g.id),
        detail: `${group.length} order-sensitive entries share ${new Date(t).toISOString()} with no distinguishing native order evidence — the affected branch is BLOCKED, not guessed`,
      });
    }
  }
  const inputDigest = `sha256:${createHash('sha256')
    .update(JSON.stringify(canonical({
      cutoff,
      included: included.map((e) => ({ id: e.id, availableAt:e.availableAt, contentDigest: e.contentDigest, nativeSequence: e.nativeSequence ?? null })),
    })), 'utf8')
    .digest('hex')}`;
  return {
    engine: TIME_POINT_PROJECTION_VERSION,
    cutoff,
    includedKeys: included.map((e) => e.id),
    excludedFuture: excluded,
    inputDigest,
    problems,
    blocked: problems.length > 0,
  };
}

/**
 * Content integrity: recompute a snapshot entry's digest from its actual
 * content. A mismatch means the "snapshot" backing this entry was tampered
 * with or the declared digest lies — the entry (and any projection using it)
 * must be refused, never silently used.
 */
export function verifyEntryIntegrity(entry, actualContent) {
  if (!entry || typeof entry.contentDigest !== 'string') {
    throw new TypeError('verifyEntryIntegrity: entry with contentDigest required');
  }
  const actual = `sha256:${createHash('sha256').update(typeof actualContent === 'string' ? actualContent : JSON.stringify(canonical(actualContent)), 'utf8').digest('hex')}`;
  return {
    engine: TIME_POINT_PROJECTION_VERSION,
    id: entry.id ?? `${entry.store}::${entry.key}`,
    ok: actual === entry.contentDigest,
    problem: actual === entry.contentDigest ? null : 'DIGEST_MISMATCH',
    actualDigest: actual,
    declaredDigest: entry.contentDigest,
    nextAction: actual === entry.contentDigest ? null : 'Refuse the entry — tampered or mis-declared snapshot content; never silently accept',
  };
}

// Sidecar entries are private. Return only the legal view to the caller,
// never the excluded raw content. The frozen plan pins the projected digest.
export function verifiedTimePointInput({entries, cutoff, inputDigest}) {
  const view = buildTimePointView(entries);
  const projection = projectAtTime(view,{cutoff});
  if (projection.blocked) throw new Error('ORDER_UNRESOLVABLE');
  if (inputDigest !== projection.inputDigest) throw new Error('TIME_POINT_DIGEST_MISMATCH');
  const content = [];
  for (const entry of view.entries) {
    if (!projection.includedKeys.includes(entry.id)) continue;
    if (typeof entry.content !== 'string' || !verifyEntryIntegrity(entry,entry.content).ok) {
      throw new Error('ENTRY_DIGEST_MISMATCH');
    }
    content.push(entry.content);
  }
  if (!content.length) throw new Error('EMPTY_LEGAL_VIEW');
  return {inputDigest, text:content.join('\n')};
}

/**
 * The content of the entries that become visible only AFTER the cutoff — the
 * texts an isolated workspace must never hold. Derived from the SAME
 * projection that decides what the model sees, so "future" has one meaning.
 * Verification use only: it is never an input path and must not be handed to
 * a model-facing caller.
 */
export function futureEntryTexts({entries, cutoff}) {
  const view = buildTimePointView(entries);
  const excluded = new Set(projectAtTime(view,{cutoff}).excludedFuture.map((entry) => entry.id));
  return view.entries
    .filter((entry) => excluded.has(entry.id) && typeof entry.content === 'string' && entry.content.trim() !== '')
    .map((entry) => entry.content);
}
