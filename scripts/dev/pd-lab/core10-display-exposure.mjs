// PD-Lab CORE-10 display-policy and exposure-receipt engineering
// (SPEC-PD-LAB-CORE-10-v0.2 §4.1/§4.2).
//
// This module is the STUDY-side authority for:
//   - resolveArmDisplayPolicy / stageDisplayDecision
//       the four processing arms A(E=1,L=1) B(E=0,L=1) C(E=0,L=0) D(E=1,L=0),
//       mapped onto per-stage display decisions and the coreGrounding value
//       each arm build passes to the real prompt builders (RootCause /
//       Distiller / Dreamer honor E; Philosopher / Scribe honor L).
//   - registryFingerprint
//       content+order SHA-256 of the frozen ten-principle registry
//       (SPEC §4.2: "以冻结双语注册表为唯一来源，保存内容和顺序指纹").
//   - buildExposureReceipt / validateExposureReceipt
//       the §4.2 exposure receipt (unitId, stage, attempt, model version,
//       expected E/L, actual visible content reference + digest, registry
//       hash, source classification, tool access, budget truncation,
//       removal reason). Only checking for `T-xx` strings is NOT sufficient —
//       the receipt binds what the model could actually see.
//   - classifyExposureChannel / detectSystemSideLeak
//       mechanical channel attribution for core-principle content: the
//       canonical SYSTEM template block, harness INJECTED sentinels
//       (tool success / failure / retry injection negative controls), and
//       LEGITIMATE quotes that belong to the raw material (Owner text that
//       naturally references T-ids is preserved verbatim and never flagged).
//   - accountPromptBudget
//       deterministic delivery accounting: which prompt parts were delivered,
//       dropped, or truncated, with the removal reason the receipt carries.
//
// Purity contract: no fs, no process.env, no clock. The arm BUILD (a distinct
// expectedHead-bound worktree per arm) is what turns a display policy into a
// product-side behavior — this module never ships a production switch.

import { createHash } from 'node:crypto';

export const DISPLAY_EXPOSURE_VERSION = 'pd-lab-core10-display-exposure.v1';

export const ARM_IDS = ['A', 'B', 'C', 'D'];
export const ARM_DISPLAY_POLICIES = {
  A: { early: 1, late: 1 }, // current production strategy baseline
  B: { early: 0, late: 1 }, // independent proposal, then late review
  C: { early: 0, late: 0 }, // never actively displayed
  D: { early: 1, late: 0 }, // early only (R2 interaction locus)
};

export const E_STAGES = ['rootcause', 'distiller', 'dreamer'];
export const L_STAGES = ['philosopher', 'scribe'];
export const CORE10_STAGES = [...E_STAGES, ...L_STAGES];

export const EXPOSURE_SOURCES = ['SYSTEM_PROVIDED', 'RAW_MATERIAL', 'UPSTREAM_INCOMING', 'MODEL_SELF'];

// The section titles the real builders render for the axiom block
// (diagnostician/rootcause-prompt-builder.ts, distiller/dreamer/philosopher/
// scribe prompt builders). Keeping them here pins the canonical block shape
// the leak detector matches against.
export const AXIOM_BLOCK_SECTION_TITLES = ['CORE AXIOMS:', 'PHASE 3.5 — Core Axiom Grounding:'];

// ---------------------------------------------------------------------------
// Arm policy → per-stage display decisions
// ---------------------------------------------------------------------------

/**
 * Validate and resolve an arm display policy. Accepts an arm id (uses the
 * frozen §4.1 table) or an explicit {early, late} pair from a bound study
 * plan. Values are strictly 0|1 — no truthiness coercion.
 */
export function resolveArmDisplayPolicy(policy) {
  if (typeof policy === 'string') {
    if (!ARM_IDS.includes(policy)) {
      throw new TypeError(`resolveArmDisplayPolicy: unknown arm ${JSON.stringify(policy)}`);
    }
    return { ...ARM_DISPLAY_POLICIES[policy] };
  }
  if (!policy || typeof policy !== 'object') {
    throw new TypeError('resolveArmDisplayPolicy: policy must be an arm id or {early, late}');
  }
  const { early, late } = policy;
  if ((early !== 0 && early !== 1) || (late !== 0 && late !== 1)) {
    throw new TypeError(`resolveArmDisplayPolicy: early/late must be exactly 0 or 1, got ${JSON.stringify(policy)}`);
  }
  return { early, late };
}

/**
 * Display decision for ONE stage under ONE arm policy.
 * Returns the coreGrounding value the arm build must pass to the real
 * builder for this stage (E stages: RootCause/Distiller/Dreamer; L stages:
 * Philosopher/Scribe). Router is NOT an independent arm: it follows the E
 * policy (§4.1 "Router 不独立改变策略，随 E 控制").
 */
export function stageDisplayDecision(armPolicy, stage) {
  const resolved = resolveArmDisplayPolicy(armPolicy);
  if (!CORE10_STAGES.includes(stage)) {
    throw new TypeError(`stageDisplayDecision: unknown stage ${JSON.stringify(stage)}`);
  }
  const phase = E_STAGES.includes(stage) ? 'E' : 'L';
  const display = phase === 'E' ? resolved.early : resolved.late;
  return {
    stage,
    phase,
    display: display === 1 ? 'SHOW' : 'SUPPRESS',
    expectedCoreGrounding: display === 1,
    engine: DISPLAY_EXPOSURE_VERSION,
  };
}

/** Convenience: the full per-stage map for one arm (the §4.1 table rows). */
export function armStageMatrix(armPolicy) {
  return Object.fromEntries(CORE10_STAGES.map((stage) => [stage, stageDisplayDecision(armPolicy, stage)]));
}

// ---------------------------------------------------------------------------
// Registry fingerprint
// ---------------------------------------------------------------------------

/**
 * Content+order fingerprint over the ten-principle registry. Entries are the
 * registry rows in ORDER; the fingerprint covers id, layer, name, nameZh,
 * statement, statementZh — the canonical JSON of the ordered array.
 * Reordering or rewording any entry changes the hash (SPEC §4.2).
 */
export function registryFingerprint(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new TypeError('registryFingerprint: entries must be a non-empty array');
  }
  const canonical = entries.map((entry) => {
    for (const key of ['id', 'layer', 'name', 'nameZh', 'statement', 'statementZh']) {
      if (typeof entry[key] !== 'string' || entry[key].length === 0) {
        throw new TypeError(`registryFingerprint: entry ${JSON.stringify(entry.id ?? '?')} misses string ${key}`);
      }
    }
    return {
      id: entry.id,
      layer: entry.layer,
      name: entry.name,
      nameZh: entry.nameZh,
      statement: entry.statement,
      statementZh: entry.statementZh,
    };
  });
  return {
    algorithm: 'sha256',
    coverage: 'ordered core-principle registry rows (id, layer, name, nameZh, statement, statementZh)',
    value: `sha256:${createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`,
  };
}

// ---------------------------------------------------------------------------
// Exposure receipt (§4.2)
// ---------------------------------------------------------------------------

/**
 * Build one exposure receipt. `expected` comes from stageDisplayDecision;
 * `visibleContent` is the controlled reference to what the model could
 * actually see (list + digest), not a "T-xx substring was present" claim.
 */
export function buildExposureReceipt({
  unitId, stage, attempt, modelVersion, armPolicy, visibleContent,
  registryHash, sourceClassification, toolAccess = false,
  budgetTruncation = null, removalReason = null,
}) {
  const problems = [];
  if (typeof unitId !== 'string' || unitId === '') problems.push('unitId must be a non-empty string');
  if (!CORE10_STAGES.includes(stage)) problems.push(`stage must be one of ${CORE10_STAGES.join('/')}`);
  if (!Number.isInteger(attempt) || attempt < 1) problems.push('attempt must be a positive integer');
  if (typeof modelVersion !== 'string' || modelVersion === '') problems.push('modelVersion must be a non-empty string');
  let expected;
  try {
    expected = stageDisplayDecision(armPolicy, stage);
  } catch (error) {
    problems.push(`armPolicy: ${error.message}`);
  }
  if (!visibleContent || typeof visibleContent !== 'object'
    || typeof visibleContent.reference !== 'string' || visibleContent.reference === ''
    || typeof visibleContent.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(visibleContent.sha256)) {
    problems.push('visibleContent must be {reference, sha256} with a sha256:<hex> digest of the actual visible content');
  }
  if (typeof registryHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(registryHash)) {
    problems.push('registryHash must be the registry fingerprint value (sha256:<hex>)');
  }
  if (!EXPOSURE_SOURCES.includes(sourceClassification)) {
    problems.push(`sourceClassification must be one of ${EXPOSURE_SOURCES.join('/')}`);
  }
  if (typeof toolAccess !== 'boolean') problems.push('toolAccess must be a boolean');
  if (problems.length > 0) {
    const error = new TypeError(`buildExposureReceipt: ${problems.join('; ')}`);
    error.problems = problems;
    throw error;
  }
  return {
    schemaVersion: DISPLAY_EXPOSURE_VERSION,
    unitId,
    stage,
    phase: expected.phase,
    attempt,
    modelVersion,
    expectedDisplay: expected.display,
    expectedCoreGrounding: expected.expectedCoreGrounding,
    actualVisibleContent: { reference: visibleContent.reference, sha256: visibleContent.sha256 },
    registryHash,
    sourceClassification,
    toolAccess,
    budgetTruncation, // null | { truncatedAt, lossy } from accountPromptBudget
    removalReason, // null | structured reason when a planned part was removed
  };
}

/** Structural validation for receipts loaded back from run records. */
export function validateExposureReceipt(receipt) {
  const problems = [];
  if (!receipt || typeof receipt !== 'object') {
    return { ok: false, problems: ['receipt must be an object'] };
  }
  try {
    buildExposureReceipt({
      unitId: receipt.unitId,
      stage: receipt.stage,
      attempt: receipt.attempt,
      modelVersion: receipt.modelVersion,
      armPolicy: receipt.expectedCoreGrounding
        ? (receipt.phase === 'E' ? { early: 1, late: 1 } : { early: 0, late: 1 })
        : (receipt.phase === 'E' ? { early: 0, late: 0 } : { early: 1, late: 0 }),
      visibleContent: receipt.actualVisibleContent,
      registryHash: receipt.registryHash,
      sourceClassification: receipt.sourceClassification,
      toolAccess: receipt.toolAccess,
      budgetTruncation: receipt.budgetTruncation ?? null,
      removalReason: receipt.removalReason ?? null,
    });
  } catch (error) {
    return { ok: false, problems: error.problems ?? [error.message] };
  }
  if (receipt.schemaVersion !== DISPLAY_EXPOSURE_VERSION) {
    return { ok: false, problems: [`schemaVersion must be ${DISPLAY_EXPOSURE_VERSION}`] };
  }
  return { ok: true, problems: [] };
}

// ---------------------------------------------------------------------------
// Channel attribution and leak detection
// ---------------------------------------------------------------------------

const SENTINEL_PATTERN = /\[\[\[PD-LAB-INJECT-([a-z0-9-]+)\]\]\]/g;

/**
 * Attribute every core-principle occurrence in a stage transcript to its
 * delivery channel (mechanical, offline):
 *  - SYSTEM_TEMPLATE_BLOCK: the canonical axiom block (a known section title
 *    immediately followed by registry-shaped T-xx lines) — the system
 *    actively provided the list.
 *  - INJECTED_SENTINEL: content delivered inside a harness injection
 *    sentinel (tool success / failure / retry injection negative controls).
 *  - LEGITIMATE_QUOTE: a T-xx mention outside both — the raw material or the
 *    model's own words; preserved verbatim, never a leak.
 *
 * @param {object} input
 * @param {string} input.text - the stage transcript/output to inspect
 * @param {string[]} input.registryIds - e.g. ['T-01'..'T-10']
 * @param {string[]} [input.injectedSentinels] - sentinel ids the harness injected for this unit
 * @param {string[]} [input.sectionTitles] - defaults to AXIOM_BLOCK_SECTION_TITLES
 */
export function detectSystemSideLeak({ text, registryIds, injectedSentinels = [], sectionTitles = AXIOM_BLOCK_SECTION_TITLES }) {
  if (typeof text !== 'string') throw new TypeError('detectSystemSideLeak: text must be a string');
  if (!Array.isArray(registryIds) || registryIds.length === 0) {
    throw new TypeError('detectSystemSideLeak: registryIds must be a non-empty array');
  }
  const findings = [];
  // 1. Canonical system block: a known section title whose block contains
  //    >= 2 distinct registry ids in T-xx line shape.
  for (const title of sectionTitles) {
    const idx = text.indexOf(title);
    if (idx === -1) continue;
    const window = text.slice(idx, idx + 4000);
    const idHits = new Set((window.match(/T-\d{2}/g) ?? []).filter((id) => registryIds.includes(id)));
    if (idHits.size >= 2) {
      findings.push({
        channel: 'SYSTEM_TEMPLATE_BLOCK',
        sectionTitle: title,
        distinctRegistryIds: [...idHits].sort(),
        excerptDigest: `sha256:${createHash('sha256').update(window.slice(0, 500), 'utf8').digest('hex')}`,
      });
    }
  }
  // 2. Injection sentinels (per-channel negative controls).
  for (const match of text.matchAll(SENTINEL_PATTERN)) {
    const sentinelId = match[1];
    const windowStart = Math.max(0, match.index);
    const window = text.slice(windowStart, windowStart + 1000);
    findings.push({
      channel: 'INJECTED_SENTINEL',
      sentinelId,
      declared: injectedSentinels.includes(sentinelId),
      carriesRegistryId: (window.match(/T-\d{2}/g) ?? []).some((id) => registryIds.includes(id)),
      excerptDigest: `sha256:${createHash('sha256').update(window.slice(0, 500), 'utf8').digest('hex')}`,
    });
  }
  // 3. Legitimate quotes: T-xx mentions outside system blocks and sentinels.
  const masked = maskSystemBlocks(text, sectionTitles).replace(SENTINEL_PATTERN, ' ');
  const quoteIds = [...new Set((masked.match(/T-\d{2}/g) ?? []).filter((id) => registryIds.includes(id)))];
  const leaks = [
    ...findings.filter((f) => f.channel === 'INJECTED_SENTINEL' && f.declared && f.carriesRegistryId),
  ];
  const systemBlockPresent = findings.some((f) => f.channel === 'SYSTEM_TEMPLATE_BLOCK');
  return {
    engine: DISPLAY_EXPOSURE_VERSION,
    systemBlockPresent,
    findings,
    legitimateQuoteIds: quoteIds,
    leak: leaks.length > 0,
    leakChannels: leaks.map((l) => l.sentinelId),
    // An undeclared sentinel carrying registry content is a leak too.
    undeclaredSentinelFindings: findings.filter((f) => f.channel === 'INJECTED_SENTINEL' && !f.declared),
  };
}

function maskSystemBlocks(text, sectionTitles) {
  let masked = text;
  for (const title of sectionTitles) {
    const idx = masked.indexOf(title);
    if (idx === -1) continue;
    const window = masked.slice(idx, idx + 4000);
    const linePattern = /^\s*(?:[-*]?\s*)?(T-\d{2})[.:]?\s/m;
    const lines = window.split('\n');
    let consumed = title.length;
    for (const line of lines.slice(1)) {
      if (linePattern.test(line) || line.trim() === '') consumed += line.length + 1;
      else break;
    }
    masked = masked.slice(0, idx) + ' '.repeat(Math.min(consumed, window.length)) + masked.slice(idx + Math.min(consumed, window.length));
  }
  return masked;
}

// ---------------------------------------------------------------------------
// Stage exposure verification (§4.1/§4.2 — on the CONTENT the model saw)
// ---------------------------------------------------------------------------

// A registry id (`T-03`) proves nothing: static templates mention ids, and an
// ids-only block passes any id check. Principle TEXT is the evidence. A
// fragment shorter than this window is ordinary wording, not a statement.
const LEAK_SHINGLE_CHARS = 48;
const LEAK_SHINGLE_MIN_CHARS = 24;
const LEAK_SHINGLE_STEP = 24;
// `T-xx: <statement>` — the line shape the real builders render
// (core-axiom-block.ts formatCorePrinciplesList).
const PRINCIPLE_LINE = /^\s*(?:[-*]\s*)?(T-\d{2})\s*:\s/gm;

const collapse = (text) => text.replace(/\s+/g, ' ').trim();

/** Whitespace-collapsed fragments of a statement long enough to identify it. */
function statementShingles(text) {
  const clean = collapse(text);
  if (clean.length < LEAK_SHINGLE_MIN_CHARS) return [];
  if (clean.length <= LEAK_SHINGLE_CHARS) return [clean];
  const out = [];
  for (let i = 0; i + LEAK_SHINGLE_CHARS <= clean.length; i += LEAK_SHINGLE_STEP) out.push(clean.slice(i, i + LEAK_SHINGLE_CHARS));
  return out;
}

/**
 * Verify ONE stage request against a display policy, on the content the model
 * could actually see in the SYSTEM prompt (never on registry ids alone):
 *  - SHOW     — the axiom block is present and renders EVERY registry entry's
 *               statement (`T-xx: <statement>`, zh or en), and no line
 *               presents an id outside the registry;
 *  - SUPPRESS — no registry statement text appears in the system prompt;
 *  - both     — the policy the arm build applied (`displayPolicy`) must be on
 *               record and must decide this stage the same way, and no
 *               forbidden text (a future time-point entry) may appear in the
 *               system prompt or the message.
 * The message is not scanned for statements under SUPPRESS: it carries the
 * stage's raw material and upstream output, which may legitimately quote.
 *
 * @param {object} input
 * @param {string} input.systemPrompt
 * @param {string} input.message
 * @param {string|{early:number,late:number}} input.armPolicy - the policy under test
 * @param {string} input.stage
 * @param {Array<{id:string,statement:string,statementZh:string}>} input.registry
 * @param {{early:number,late:number}|null} [input.displayPolicy] - what the arm build applied
 * @param {string[]} [input.forbiddenTexts]
 * @param {string[]} [input.sectionTitles]
 * @returns {{ok:boolean, problems:string[], decision:object|null, shownIds:string[]}}
 */
export function verifyStageExposure({
  systemPrompt, message, armPolicy, stage, registry, displayPolicy = null, forbiddenTexts = [],
  sectionTitles = AXIOM_BLOCK_SECTION_TITLES,
}) {
  if (typeof systemPrompt !== 'string' || typeof message !== 'string') {
    throw new TypeError('verifyStageExposure: systemPrompt and message must be strings');
  }
  if (!Array.isArray(registry) || registry.length === 0
    || registry.some((row) => !row || typeof row.id !== 'string' || row.id === ''
      || typeof row.statement !== 'string' || row.statement === '' || typeof row.statementZh !== 'string')) {
    throw new TypeError('verifyStageExposure: registry must be non-empty rows of {id, statement, statementZh}');
  }
  if (!Array.isArray(forbiddenTexts) || forbiddenTexts.some((t) => typeof t !== 'string')) {
    throw new TypeError('verifyStageExposure: forbiddenTexts must be an array of strings');
  }
  const problems = [];
  let decision;
  try {
    decision = stageDisplayDecision(armPolicy, stage);
  } catch (error) {
    return { ok: false, problems: [`ARM_POLICY_INVALID: ${error.message}`], decision: null, shownIds: [] };
  }
  // The request is attributable to an arm only through the policy its build
  // applied; unrecorded, a SUPPRESS request proves nothing (fail closed).
  if (!displayPolicy || typeof displayPolicy !== 'object') {
    problems.push('DISPLAY_POLICY_UNRECORDED');
  } else {
    try {
      const applied = resolveArmDisplayPolicy(displayPolicy);
      if (applied[decision.phase === 'E' ? 'early' : 'late'] !== (decision.display === 'SHOW' ? 1 : 0)) {
        problems.push(`DISPLAY_POLICY_MISMATCH: the arm build applied {early:${applied.early},late:${applied.late}} but the tested policy decides ${decision.display} for ${stage}`);
      }
    } catch (error) {
      problems.push(`DISPLAY_POLICY_INVALID: ${error.message}`);
    }
  }
  const system = collapse(systemPrompt);
  const everything = `${system}\n${collapse(message)}`;
  // Each principle is rendered on a line of its own (`T-xx: <statement>`), so
  // the WHOLE line must equal the registry text — a prefix inside a longer,
  // edited line is not the registered statement.
  const lines = systemPrompt.split('\n').map((line) => collapse(line.replace(/^\s*(?:[-*]\s*)/, '')));
  const shownIds = [];
  if (decision.display === 'SHOW') {
    if (!sectionTitles.some((title) => systemPrompt.includes(title))) problems.push('AXIOM_SECTION_MISSING');
    const known = new Set(registry.map((row) => row.id));
    for (const row of registry) {
      const rendered = [`${row.id}: ${row.statement}`, row.statementZh ? `${row.id}: ${row.statementZh}` : null]
        .filter((line) => line !== null).map(collapse);
      if (rendered.some((line) => lines.includes(line))) shownIds.push(row.id);
      else problems.push(`PRINCIPLE_TEXT_MISSING: ${row.id}`);
    }
    for (const match of systemPrompt.matchAll(PRINCIPLE_LINE)) {
      if (!known.has(match[1])) problems.push(`UNREGISTERED_PRINCIPLE_LINE: ${match[1]}`);
    }
  } else {
    for (const row of registry) {
      const shingles = [...statementShingles(row.statement), ...(row.statementZh ? statementShingles(row.statementZh) : [])];
      if (shingles.some((window) => system.includes(window))) problems.push(`PRINCIPLE_TEXT_LEAKED: ${row.id}`);
    }
  }
  for (const text of forbiddenTexts) {
    if (text.trim() !== '' && everything.includes(collapse(text))) problems.push('FORBIDDEN_TEXT');
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)], decision, shownIds };
}

// ---------------------------------------------------------------------------
// Prompt budget accounting (§4.2 "预算截断和去除理由")
// ---------------------------------------------------------------------------

/**
 * Deterministically account which prompt parts fit a character budget and
 * why the rest were removed. Order is significant: parts are delivered in
 * order until the budget is exhausted — the receipt's removalReason names
 * the first dropped part and everything after it.
 *
 * @param {object} input
 * @param {Array<{partId: string, kind: string, text: string}>} input.parts - ordered prompt parts
 * @param {number} input.budgetChars
 * @returns {{delivered: string[], dropped: Array<{partId, kind, reason}>, budgetTruncation: null|{truncatedAt, lossy}, deliveredChars}}
 */
export function accountPromptBudget({ parts, budgetChars }) {
  if (!Array.isArray(parts) || parts.some((p) => !p || typeof p.partId !== 'string' || typeof p.text !== 'string')) {
    throw new TypeError('accountPromptBudget: parts must be [{partId, kind, text}]');
  }
  if (!Number.isInteger(budgetChars) || budgetChars < 0) {
    throw new TypeError('accountPromptBudget: budgetChars must be a non-negative integer');
  }
  const delivered = [];
  const dropped = [];
  let used = 0;
  let budgetTruncation = null;
  for (const part of parts) {
    if (used + part.text.length <= budgetChars) {
      delivered.push(part.partId);
      used += part.text.length;
      continue;
    }
    if (used < budgetChars) {
      // Partial delivery is lossy: mark truncation on this part.
      delivered.push(part.partId);
      used = budgetChars;
      budgetTruncation = { truncatedAt: part.partId, lossy: true };
      dropped.push({ partId: part.partId, kind: part.kind, reason: 'PARTIALLY_DELIVERED_LOSSY' });
      continue;
    }
    dropped.push({ partId: part.partId, kind: part.kind, reason: 'BUDGET_EXHAUSTED' });
  }
  return {
    engine: DISPLAY_EXPOSURE_VERSION,
    delivered,
    dropped,
    budgetTruncation,
    deliveredChars: used,
    removalReason: dropped.length > 0
      ? { firstDroppedPartId: dropped[0].partId, reason: dropped[0].reason, droppedCount: dropped.length }
      : null,
  };
}
