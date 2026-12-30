#!/usr/bin/env node
// PRI-1257 / PD-Lab v0.3 T7a-Data — admission probe (TECH §5.2, CONTRACT §2.4 / §3).
//
// Opens a T1 snapshot's trajectory.db READ-ONLY and, for every sample of the
// frozen dataset, emits a CONTRACT §2.4 ValidationResult:
//
//   completeness: INCOMPLETE | COMPLETE_FOR_ANALYSIS
//   pathReadiness[path]: READY | BLOCKED | NOT_EVALUATED   (three first-version paths)
//   problems[]: { code, fieldOrRef, evidenceRefs, impact, nextAction }
//   executableForDeclaredPath[path]: true when pathReadiness[path]=READY —
//                                    everything THAT path needs is in place
//                                    (SPEC §5.2 separates the capability
//                                    labels from sample-level completeness)
//
// It also produces the dataset's `source-groups.json` (CONTRACT §3): the
// complete caseId -> sourceGroupId mapping with per-group rationales, the
// same-session mechanical rule, auditable cross-session merge bases, and a
// canonical digest that matches the T4 consumer's sourceGroupsDigest
// computation (alignment-report.mjs binds {groups, rationales} through
// canonicalJson; this file uses the identical canonicalization).
//
// Hard boundaries (HANDOFF T7a):
//  * first version covers the OpenClaw trajectory store ONLY (TECH §5.2);
//    a SESSION-BOUND sample whose host_kind is not openclaw (unknown/empty/
//    null or an explicit other host) gets PIPELINE_REPLAY BLOCKED with the
//    structured INGRESS_HOST_UNRESOLVABLE problem — fail-closed exactly like
//    the production ingress (ab-lib decideHostArg: omitting --host would
//    silently attribute openclaw), never a guessed verdict and never a silent
//    host conversion. Session-LESS samples with an explicit non-openclaw
//    host stay NOT_EVALUATED (no ingress host attribution is involved);
//  * SOURCE_GAP vs SOURCE_RETENTION_EXPIRED follow the CONTRACT §2.4 rule:
//    retention-expired requires POSITIVE retention evidence (session
//    started_at strictly earlier than the session's earliest surviving turn,
//    or user turn_index starting above 0); otherwise SOURCE_GAP is reported
//    with an impact that names both possibilities (DT-07);
//  * the report contains identifiers, counts and problem codes ONLY — the
//    probe never SELECTs full body columns (raw_text, sanitized_text, pain
//    text/reason, full result_preview); the 500-char preview check runs as
//    SQL length/substr predicates, not by fetching bodies;
//  * every SQL statement uses bound parameters — table/column names are code
//    constants, values are never interpolated (rc-1/rc-2 discipline);
//  * an unreadable database or missing core tables fails LOUDLY (exit 1) —
//    it never emits a zero-problem report that would fake success;
//  * no network, no model calls, no writes outside --out, no production
//    state changes. Real full-fidelity snapshots require Owner decision D6;
//    without it this tool is exercised on synthetic fixtures only.
//
// Exit codes: 0 probe completed · 1 structural failure (bad inputs, unreadable
// DB, generated groups failed self-validation) · 2 usage error · 3
// --verify-source-groups found INVALID_PLAN reasons (CONTRACT §3: incomplete
// mapping blocks scoring, never "one group per case" by default).

import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { forwardDigest } from '@principles/core/runtime/forward-evidence';
import { pathToFileURL, fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3'); // same resolution as snapshot-and-discover.mjs / tests

const SCRIPT_PATH = path.resolve(process.argv[1] ?? '');
const PROBE_VERSION_SHA256 = (() => {
  try {
    return createHash('sha256').update(readFileSync(SCRIPT_PATH)).digest('hex');
  } catch {
    return null; // unreadable self (exotic embed) — reported as null, never faked
  }
})();

const REPORT_SCHEMA = 'pd-lab-admission-report.v1';
const SOURCE_GROUPS_SCHEMA = 'pd-lab-source-groups.v1';
const BLOB_MANIFEST_SCHEMA = 'pd-lab-blob-manifest.v1';
const PATHS = ['PIPELINE_REPLAY', 'EXPECTATION_LABELING', 'BEHAVIOR_BRANCH'];
// Phase 1.5 (evidence-infrastructure remediation): the snapshot contract is
// declared by a top-level snapshot manifest, not inferred from file presence.
// Missing/invalid mode declaration fails closed (SPEC PD_PHASE_1_5 §R2).
const SNAPSHOT_MANIFEST_SCHEMA = 'pd-lab-snapshot.v1';
const FIDELITY_MODES = ['FULL_FIDELITY', 'DB_ONLY'];
const SNAPSHOT_CONSISTENCY_STATES = ['CONSISTENT_WITHIN_WINDOW', 'PARTIAL_CONSISTENCY', 'CONSISTENCY_UNPROVEN'];
const BLOB_STORE_STATUSES = ['CAPTURED', 'NOT_CAPTURED'];
// Phase 1.5 report model: the report distinguishes execution, generation,
// integrity, authorization and redaction from the ADMISSION verdict. The
// aggregate admission status uses the precedence FAIL > BLOCKED >
// NOT_EVALUATED > PASS (an executed negative verdict outranks an
// un-evaluated one; both outrank PASS).
const ADMISSION_STATUS_PRECEDENCE = ['PASS', 'NOT_EVALUATED', 'BLOCKED', 'FAIL'];
// Phase 1.5 (authorization): revocations live in a git-protected,
// code-traveling registry (same pattern as
// scripts/dev/principle-learning-lab/challenge-studies/authorization-revocations.json).
// The path is module-relative on purpose: a caller-supplied CLI override
// could point the probe at an empty file and silently resurrect a revoked
// decision. PD_LAB_DECISION_REVOCATIONS_FILE exists as a TEST seam only.
const DEFAULT_REVOCATIONS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'decision-revocations.json');

// Problem codes whose presence makes a sample INCOMPLETE and blocks the paths
// listed in CONTRACT §2.4. TOOL_RESULT_PREVIEW_ONLY and TOOL_RESULT_MISSING do
// NOT block PIPELINE_REPLAY (the production entry reads the same evidence) but
// must be recorded; ENVIRONMENT_UNAVAILABLE only blocks BEHAVIOR_BRANCH;
// INGRESS_HOST_UNRESOLVABLE only blocks PIPELINE_REPLAY (r8 P1-01: the labeling
// paths do not go through the CLI ingress and are judged on their own
// evidence); EXPECTATION_VISIBILITY_UNPROVEN only blocks EXPECTATION_LABELING
// (r8 P1-03: an EXPLICIT_AT_TIME claim without visibleAt is unproven, not
// future information).
const BASE_BLOCKING_CODES = new Set([
  'PAIN_ANCHOR_MISSING',
  'SOURCE_GAP',
  'SOURCE_RETENTION_EXPIRED',
  'TURN_BLOB_MISSING',
  'DIGEST_MISMATCH',
  'AUTHORIZATION_UNVERIFIED',
  'REFERENCE_UNAVAILABLE',
]);
// INGRESS_HOST_UNRESOLVABLE is deliberately NOT in BASE_BLOCKING_CODES: it
// blocks PIPELINE_REPLAY only (added in classifySample), because the labeling
// and behavior paths never go through the CLI ingress and must be judged on
// their own evidence (r8 P1-01).
const COMPLETENESS_BLOCKING_CODES = new Set([
  ...BASE_BLOCKING_CODES,
  'EXPECTATION_UNRESOLVED',
  'FUTURE_INFORMATION',
  'EXPECTATION_VISIBILITY_UNPROVEN',
]);
const EXPECTATION_BLOCKING_CODES = new Set([...COMPLETENESS_BLOCKING_CODES]);
// CONTRACT §2.4 / §3 authorization statuses tracked separately for the
// remediation queue (withdrawals and structure-only scopes never silently
// disappear into a generic "unverified").
const AUTHORIZATION_STATUSES = ['granted', 'withdrawn', 'expired'];
const AUTHORIZATION_SCOPES = ['full_fidelity', 'structure_only'];
const EXPECTATION_BASES = ['EXPLICIT_AT_TIME', 'LATER_CLARIFICATION', 'RESEARCH_INFERENCE'];
const REDACTION_MARKER = /«redacted sha256:[0-9a-f]{4,} len:\d+»/;
const REQUIRED_TRAJECTORY_TABLES = ['sessions', 'user_turns', 'assistant_turns', 'tool_calls', 'pain_events'];

const USAGE = `usage: admission-probe.mjs \\
  --dataset <pain-dataset.json>       frozen full-fidelity dataset (required) \\
  --snapshot <dir>                    T1 snapshot dir with trajectory.db, \\
                                      snapshot-manifest.json and (for \\
                                      FULL_FIDELITY) blob-manifest.json + \\
                                      blobs/ (required) \\
  --out <dir>                         output dir, must not exist yet (required) \\
  [--snapshot-manifest <file>]        explicit pd-lab-snapshot.v1 manifest path \\
                                      (default <snapshot>/snapshot-manifest.json) \\
  [--fixture]                         declares the dataset+snapshot as SYNTHETIC \\
                                      fixture-exercise input; the entry requires \\
                                      --fixture or --d6-decision for EVERY run that \\
                                      opens a snapshot — dataset redaction markers \\
                                      do not exempt it (they prove nothing about \\
                                      the snapshot bytes) \\
  [--expectations <file>]             per-case expectation records (CONTRACT §2.3) \\
  [--authorizations <file>]           per-case authorization records; each grant \\
                                      must bind decisionId to the run's D6 \\
                                      decision to be verifiable \\
  [--cross-session-review <file>]     auditable cross-session merge bases \\
  [--verify-source-groups <file>]     validate an existing source-groups.json \\
                                      instead of generating one (exit 3 on INVALID_PLAN) \\
  [--study-purpose <purpose>]         declared study purpose (default \\
                                      pd-lab-admission-probe); must equal the \\
                                      authorization's purpose exactly \\
  [--forward-input <file>]           versioned pd-lab-forward-input.v1 contract for
                                      forward evidence validation (optional)
  [--d6-decision <file>]              Owner decision D6 granting full-fidelity \\
                                      data access for THIS dataset; must carry \\
                                      decisionId/purpose/validity window/ \\
                                      approvalEvidence; checked against the \\
                                      git-protected revocation registry. When \\
                                      valid, realDataProbe carries RAN_WITH_D6 + \\
                                      the decision binding, otherwise it stays \\
                                      NOT_RUN_WITHOUT_D6`;

// Exit semantics (Phase 1.5): exit 0 means "the probe COMPLETED and wrote its
// report" — it is NOT an admission verdict. The verdict lives in the report's
// structured fields (admissionStatus / ok / pathResults); consumers MUST NOT
// treat exit 0 as READY.

/** Structured failure — never a bare stack (rc-3 / rc-9). */
function structuralFailure(reason, message, details = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, reason, message, details })}\n`);
  process.exit(1);
}

function usageFailure(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.hasOwn(obj, key);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// ---------------------------------------------------------------------------
// canonicalJson / digest — IDENTICAL semantics to alignment-report.mjs
// (PRI-1252 r4): the T4 consumer binds {groups, rationales} through sorted-key
// canonical JSON; the probe computes the same digest so its report and T4's
// bindings can be reconciled byte-for-byte. The duplication is deliberate:
// TECH §3.2 pins alignment-report.mjs's export surface to mergeJudgments /
// buildAlignmentReport, so this CLI re-implements the canonicalization and a
// test pins the two implementations together.
// ---------------------------------------------------------------------------
class CanonicalJsonError extends Error {}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const body = keys
      .map((key) => {
        const item = value[key];
        if (item === undefined) {
          throw new CanonicalJsonError(`canonicalJson: key ${JSON.stringify(key)} has an undefined value`);
        }
        return `${JSON.stringify(key)}:${canonicalJson(item)}`;
      })
      .join(',');
    return `{${body}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new CanonicalJsonError(`canonicalJson: ${String(value)} is not a finite JSON number`);
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new CanonicalJsonError(`canonicalJson: value of type ${typeof value} is not a legal JSON value`);
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new CanonicalJsonError('canonicalJson: value cannot be encoded as JSON');
  }
  return encoded;
}

export function sourceGroupsDigestOf(groups, rationales) {
  const payload = {
    groups: Object.fromEntries(Object.entries(groups).sort(([a], [b]) => (a < b ? -1 : 1))),
    rationales,
  };
  return `sha256:${createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex')}`;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// Input parsing / validation
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  // Boolean flags take no value; a following --token is the next option, not
  // this flag's value.
  const booleanFlags = new Set(['fixture']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      usageFailure(`unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    const known = ['dataset', 'snapshot', 'out', 'snapshot-manifest', 'fixture', 'expectations', 'authorizations', 'cross-session-review', 'verify-source-groups', 'study-purpose', 'd6-decision', 'forward-input'];
    if (!known.includes(key)) {
      usageFailure(`unknown option: ${arg}`);
    }
    if (booleanFlags.has(key)) {
      if (hasOwn(options, key)) {
        usageFailure(`option ${arg} given twice`);
      }
      options[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      usageFailure(`option ${arg} requires a value`);
    }
    if (hasOwn(options, key)) {
      usageFailure(`option ${arg} given twice`);
    }
    options[key] = value;
    i += 1;
  }
  for (const required of ['dataset', 'snapshot', 'out']) {
    if (typeof options[required] !== 'string') {
      usageFailure(`missing required option: --${required}`);
    }
  }
  return options;
}

function readJsonFile(label, file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    structuralFailure(`${label}_unreadable`, `${label} file could not be read: ${file}`, {
      file,
      cause: String(error?.message ?? error),
    });
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    structuralFailure(`${label}_invalid_json`, `${label} file is not valid JSON: ${file}`, {
      file,
      cause: String(error?.message ?? error),
    });
  }
}

function readJsonFileWithDigest(label, file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    structuralFailure(`${label}_unreadable`, `${label} file could not be read: ${file}`, { file, cause: String(error?.message ?? error) });
  }
  try {
    return { parsed: JSON.parse(raw), sha256: createHash('sha256').update(raw, 'utf8').digest('hex') };
  } catch (error) {
    structuralFailure(`${label}_invalid_json`, `${label} file is not valid JSON: ${file}`, { file, cause: String(error?.message ?? error) });
  }
}

function sha256FileOrFailure(label, file) {
  try {
    return sha256File(file);
  } catch (error) {
    structuralFailure(`${label}_unreadable`, `${label} file could not be hashed: ${file}`, {
      file,
      cause: String(error?.message ?? error),
    });
  }
}

// ---------------------------------------------------------------------------
// P1-6: the POSITIVE real-data probe path. RAN_WITH_D6 can only be reached
// through a bound D6 owner-decision that (a) has the established
// owner-decision shape with scope 'd6', (b) is approved, and (c) froze a
// datasetSha256 equal to the digest of the dataset THIS run is probing.
// Every other outcome — no decision file, wrong scope, rejected decision,
// missing/malformed parameters, digest mismatch — fails closed: the run
// either aborts (a supplied-but-invalid decision is an operator error) or
// stays NOT_RUN_WITHOUT_D6 (no decision supplied). The report never lets
// the caller type RAN_WITH_D6 in: the status is derived here from the
// verified decision alone.
// ---------------------------------------------------------------------------
const D6_DATASET_SHA_RE = /^[0-9a-f]{64}$/;

/**
 * Phase 1.5: git-protected decision revocation registry. Same pattern as the
 * challenge-studies authorization-revocations.json: the registry travels with
 * the lab CODE (module-relative), entries never modify archived decision
 * records, retirement only adds a refusal ground. The probe checks it for
 * every bound D6 decision — a revoked decisionId fails closed even when the
 * decision file itself still carries approved:true. Without this check a
 * withdrawn Owner decision could keep authorizing runs forever.
 */
function loadDecisionRevocations() {
  const file = process.env.PD_LAB_DECISION_REVOCATIONS_FILE ?? DEFAULT_REVOCATIONS_PATH;
  if (!existsSync(file)) {
    return { file, present: false, revokedById: new Map() };
  }
  const parsed = readJsonFile('decision-revocations', file);
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 'pd-lab-decision-revocations.v1' || !Array.isArray(parsed.entries)) {
    structuralFailure('decision_revocations_invalid', 'the decision revocation registry must be a {schemaVersion:"pd-lab-decision-revocations.v1", entries:[]} record', { file });
  }
  const revokedById = new Map();
  for (const [index, entry] of parsed.entries.entries()) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.decisionId) || !nonEmptyString(entry.revokedAt)) {
      structuralFailure('decision_revocations_invalid', `revocations.entries[${index}] must carry non-empty decisionId and revokedAt`, { file });
    }
    revokedById.set(entry.decisionId, { revokedAt: entry.revokedAt, reason: typeof entry.reason === 'string' ? entry.reason : null });
  }
  return { file, present: true, revokedById };
}

function loadD6Decision(file, datasetSha256, studyPurpose, evaluatedAtMs, revocations) {
  const decision = readJsonFile('d6-decision', file);
  const fileSha256 = sha256FileOrFailure('d6-decision', file);
  if (!isPlainObject(decision) || decision.kind !== 'owner-decision') {
    structuralFailure('d6_decision_invalid', 'the D6 decision file must be a {kind: "owner-decision"} record', { file });
  }
  if (decision.scope !== 'd6') {
    structuralFailure('d6_decision_invalid', `the decision record's scope is ${String(decision.scope)} — only a scope "d6" decision can authorize the real-data probe`, { file, scope: decision.scope ?? null });
  }
  if (decision.approved !== true) {
    structuralFailure('d6_decision_invalid', 'the bound D6 decision is not an approval — the real-data probe is not authorized', { file, approved: decision.approved ?? null });
  }
  if (!nonEmptyString(decision.decidedBy) || !nonEmptyString(decision.decidedAt)) {
    structuralFailure('d6_decision_invalid', 'the D6 decision must carry decidedBy and decidedAt', { file });
  }
  // Phase 1.5: decision identity. A decision without an id cannot be
  // cited by per-case grants, cannot be revoked, and cannot be reconciled
  // against the Owner's external approval record — it is exactly the
  // self-authorizing shape this probe must refuse.
  if (!nonEmptyString(decision.decisionId)) {
    structuralFailure('d6_decision_invalid', 'the D6 decision must carry a non-empty decisionId (the Owner-assigned id, e.g. D6-b) so per-case grants can bind to it and revocations can name it', { file });
  }
  // Phase 1.5: purpose binding. The decision's purpose must equal THIS run's
  // declared study purpose — reusing one study's approval for another study
  // is out-of-scope use (the phase1 audit must not run under a borrowed
  // intent-engineering purpose).
  if (decision.purpose !== studyPurpose) {
    structuralFailure('d6_decision_invalid', `the D6 decision's purpose (${typeof decision.purpose === 'string' ? decision.purpose : 'missing'}) does not equal this run's study purpose (${studyPurpose}) — a grant made for one purpose does not authorize another`, { file });
  }
  // Phase 1.5: validity window. An open-ended approval is not a verifiable
  // one (CONTRACT §2.1 有效期); the evaluation instant must be covered.
  for (const field of ['effectiveAt', 'expiresAt']) {
    if (!nonEmptyString(decision[field]) || Number.isNaN(Date.parse(decision[field]))) {
      structuralFailure('d6_decision_invalid', `the D6 decision must carry ${field} as an ISO timestamp (an approval without an explicit validity window cannot be verified)`, { file });
    }
  }
  if (Date.parse(decision.expiresAt) <= Date.parse(decision.effectiveAt)) {
    structuralFailure('d6_decision_invalid', 'the D6 decision expiresAt must be later than its effectiveAt', { file });
  }
  if (evaluatedAtMs < Date.parse(decision.effectiveAt)) {
    structuralFailure('d6_decision_invalid', `the D6 decision is NOT YET EFFECTIVE (starts ${decision.effectiveAt})`, { file });
  }
  if (evaluatedAtMs >= Date.parse(decision.expiresAt)) {
    structuralFailure('d6_decision_invalid', `the D6 decision has EXPIRED (ended ${decision.expiresAt})`, { file });
  }
  // Phase 1.5: withdrawal dominates. A decision that records its own
  // withdrawal (withdrawnAt / withdrawalRef) is dead regardless of
  // approved:true — no field can rehabilitate it.
  if (decision.withdrawnAt !== undefined || decision.withdrawalRef !== undefined) {
    structuralFailure('d6_decision_invalid', 'the D6 decision records a withdrawal (withdrawnAt/withdrawalRef) — withdrawn decisions cannot authorize runs', { file, withdrawnAt: decision.withdrawnAt ?? null, withdrawalRef: decision.withdrawalRef ?? null });
  }
  // Review (CodeRabbit major, round 1): an UNREADABLE registry must never
  // back a real-data authorization — a deployment missing the file would
  // silently treat every revoked decision as live. "Read and empty" and
  // "not read" are different facts (rc-3); only the former can support D6.
  // Synthetic fixture runs without --d6-decision never reach this check.
  if (!revocations.present) {
    structuralFailure('decision_revocations_unavailable', 'the decision revocation registry could not be read — D6 authorization cannot be verified without it (a revoked decision would look live)', { file: revocations.file });
  }
  if (revocations.revokedById.has(decision.decisionId)) {
    const revoked = revocations.revokedById.get(decision.decisionId);
    structuralFailure('d6_decision_revoked', `the D6 decision ${decision.decisionId} has been REVOKED in the decision revocation registry`, { file, decisionId: decision.decisionId, revokedAt: revoked.revokedAt, reason: revoked.reason, registry: revocations.file });
  }
  // Phase 1.5: approval evidence anchor. The record must cite WHERE the
  // Owner approved it (e.g. the controlled decision register / a Linear
  // comment). Local verification cannot authenticate the external approver —
  // the report carries AUTHORITY_PROVENANCE_UNVERIFIED for that — but an
  // anchor-less record is not even reviewable against the Owner's record.
  if (!nonEmptyString(decision.approvalEvidence)) {
    structuralFailure('d6_decision_invalid', 'the D6 decision must carry approvalEvidence citing the controlled record where the Owner approved it (e.g. the decision register entry / Linear comment)', { file });
  }
  const p = isPlainObject(decision.parameters) ? decision.parameters : null;
  if (
    p === null ||
    typeof p.datasetSha256 !== 'string' ||
    !D6_DATASET_SHA_RE.test(p.datasetSha256) ||
    !nonEmptyString(p.sampleRange) ||
    !nonEmptyString(p.storageScope) ||
    !nonEmptyString(p.dataSource) ||
    !Number.isInteger(p.retentionDays) ||
    p.retentionDays <= 0
  ) {
    structuralFailure('d6_decision_invalid', 'the approved D6 decision lacks its frozen parameters (datasetSha256/sampleRange/storageScope/dataSource/retentionDays)', { file });
  }
  if (p.datasetSha256 !== datasetSha256) {
    structuralFailure('d6_decision_invalid', 'the D6 decision authorized a different dataset (datasetSha256 mismatch) — running this probe under it would exceed the granted data scope', {
      file,
      authorized: p.datasetSha256,
      actual: datasetSha256,
    });
  }
  if (
    p.trajectoryDbSha256 !== undefined &&
    (typeof p.trajectoryDbSha256 !== 'string' || !D6_DATASET_SHA_RE.test(p.trajectoryDbSha256))
  ) {
    structuralFailure('d6_decision_invalid', 'd6.parameters.trajectoryDbSha256 must be 64-char lowercase hex when present', { file });
  }
  return {
    file,
    fileSha256,
    decisionId: decision.decisionId,
    purpose: decision.purpose,
    approvalEvidence: decision.approvalEvidence,
    effectiveAt: decision.effectiveAt,
    expiresAt: decision.expiresAt,
    decidedBy: decision.decidedBy,
    decidedAt: decision.decidedAt,
    parameters: {
      datasetSha256: p.datasetSha256,
      sampleRange: p.sampleRange,
      storageScope: p.storageScope,
      dataSource: p.dataSource,
      retentionDays: p.retentionDays,
      ...(p.trajectoryDbSha256 !== undefined ? { trajectoryDbSha256: p.trajectoryDbSha256 } : {}),
    },
  };
}

/** Dataset shape validation (fail-loud on structure, rc-1/rc-3/rc-4). */
function loadDataset(file) {
  const parsed = readJsonFile('dataset', file);
  if (!isPlainObject(parsed)) {
    structuralFailure('dataset_invalid_structure', 'dataset root must be an object', { file });
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length === 0) {
    structuralFailure('dataset_invalid_structure', 'dataset.samples must be a non-empty array', { file });
  }
  const seenCaseIds = new Set();
  const samples = parsed.samples.map((sample, index) => {
    const where = `dataset.samples[${index}]`;
    if (!isPlainObject(sample)) {
      structuralFailure('dataset_invalid_structure', `${where} must be an object`, { file });
    }
    const caseId = sample.experimentPainId;
    if (!nonEmptyString(caseId)) {
      structuralFailure('dataset_invalid_structure', `${where}.experimentPainId must be a non-empty string`, { file });
    }
    if (seenCaseIds.has(caseId)) {
      structuralFailure('dataset_invalid_structure', `${where}.experimentPainId duplicates ${caseId}`, { file });
    }
    seenCaseIds.add(caseId);
    const painEvent = sample.painEvent;
    if (!isPlainObject(painEvent)) {
      structuralFailure('dataset_invalid_structure', `${where}.painEvent must be an object`, { file });
    }
    const sessionId = painEvent.session_id;
    if (typeof sessionId !== 'string') {
      structuralFailure('dataset_invalid_structure', `${where}.painEvent.session_id must be a string (possibly empty)`, { file });
    }
    const createdAt = painEvent.created_at;
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
      structuralFailure('dataset_invalid_structure', `${where}.painEvent.created_at must be an ISO timestamp string`, { file });
    }
    const hostKind = painEvent.host_kind;
    // null host_kind is a REAL value in the frozen dataset (S01/S08: unknown
    // host attribution) and the schema allows NULL — it normalizes to the
    // unknown-attribution semantics below, never a structural defect (r2
    // review R285).
    if (hostKind !== undefined && hostKind !== null && typeof hostKind !== 'string') {
      structuralFailure('dataset_invalid_structure', `${where}.painEvent.host_kind must be a string or null when present`, { file });
    }
    // Pain anchor identity (P1-1): the frozen dataset carries the production
    // pain row's primary key. It is REQUIRED and must be a positive integer —
    // it is the only handle the probe may use to verify the anchor against
    // pain_events (existence, session binding, trigger instant). A missing or
    // malformed id is a structural defect of the dataset, not a per-sample
    // finding, because no honest anchor check is possible without it.
    const painIdRaw = painEvent.id;
    const painId = typeof painIdRaw === 'number'
      ? (Number.isSafeInteger(painIdRaw) && painIdRaw > 0 ? painIdRaw : null)
      : (typeof painIdRaw === 'string' && /^\d+$/.test(painIdRaw) && Number(painIdRaw) > 0 ? Number(painIdRaw) : null);
    if (painId === null) {
      structuralFailure('dataset_invalid_structure', `${where}.painEvent.id must be a positive integer (the production pain_events primary key); a frozen sample without a verifiable pain id cannot be anchor-checked`, { file });
    }
    // evidenceRefs (P2-2): presence vs validity are distinguished (rc-3/rc-4).
    // A present field must be an array of non-empty strings; ANY invalid
    // element is a structural rejection — never a silent filter that makes a
    // corrupted array look complete.
    const evidenceRefsRaw = sample.evidenceRefs;
    if (evidenceRefsRaw === null) {
      structuralFailure('dataset_invalid_structure', `${where}.evidenceRefs must not be null; omit the field or provide a valid array`, { file });
    }
    if (evidenceRefsRaw !== undefined && !Array.isArray(evidenceRefsRaw)) {
      structuralFailure('dataset_invalid_structure', `${where}.evidenceRefs must be an array when present`, { file });
    }
    if (Array.isArray(evidenceRefsRaw)) {
      for (const [refIndex, ref] of evidenceRefsRaw.entries()) {
        if (typeof ref !== 'string' || ref.trim().length === 0) {
          structuralFailure('dataset_invalid_structure', `${where}.evidenceRefs[${refIndex}] must be a non-empty string; invalid elements are rejected, never silently filtered`, { file });
        }
      }
    }
    return {
      caseId,
      index,
      painId,
      sessionId,
      createdAt,
      hostKind: typeof hostKind === 'string' ? hostKind : '',
      evidenceRefs: Array.isArray(evidenceRefsRaw) ? evidenceRefsRaw.slice() : [],
      sample,
    };
  });
  return {
    file,
    sha256: sha256FileOrFailure('dataset', file),
    frozenAt: typeof parsed.frozenAt === 'string' ? parsed.frozenAt : null,
    raw: parsed,
    samples,
  };
}

/**
 * Redaction marker detection (public-copy discipline, DT-06 adjacent): a
 * dataset whose sample fields carry `«redacted sha256:… len:N»` placeholders
 * is a redacted public copy. SPEC §6.3 — such a copy does not automatically
 * qualify for runs; structural audit still proceeds, path readiness is
 * reported NOT_EVALUATED instead of guessed.
 *
 * Phase 1.5 (false-PASS face R3): the scan is RECURSIVE over every string
 * leaf of every sample — the earlier fixed four-field list missed markers in
 * painEvent.text, evidence notes, or any other field, so a copy redacted
 * only in an unlisted field would have been evaluated as full fidelity.
 * Path shape is reported per hit; the scan itself never copies values into
 * the report (identifiers only).
 */
function collectRedactionMarkers(value, prefix, hits) {
  if (typeof value === 'string') {
    if (REDACTION_MARKER.test(value)) {
      hits.push(prefix);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectRedactionMarkers(item, `${prefix}[${index}]`, hits);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      collectRedactionMarkers(value[key], `${prefix}.${key}`, hits);
    }
  }
}

function detectRedaction(dataset) {
  const markers = [];
  for (const sample of dataset.samples) {
    collectRedactionMarkers(sample.sample, sample.caseId, markers);
  }
  return { redacted: markers.length > 0, markerFields: markers.slice(0, 20), markerCount: markers.length };
}

function loadExpectations(file, dataset) {
  const parsed = readJsonFile('expectations', file);
  if (!isPlainObject(parsed)) {
    structuralFailure('expectations_invalid_structure', 'expectations root must be an object keyed by caseId', { file });
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!isPlainObject(value)) {
      structuralFailure('expectations_invalid_structure', `expectations.${key} must be an object`, { file });
    }
    // basis is REQUIRED (CONTRACT §2.3: every expectation carries its source
    // basis — explicit at the time / later clarification / research
    // inference). A resolved=true record without a basis cannot be
    // distinguished from a fabricated one and must not unblock the labeling
    // path (r2 review R345).
    if (!EXPECTATION_BASES.includes(value.basis)) {
      structuralFailure('expectations_invalid_structure', `expectations.${key}.basis must be one of ${EXPECTATION_BASES.join(', ')} — an expectation without a declared basis cannot be evaluated`, { file });
    }
    if (value.resolved !== undefined && typeof value.resolved !== 'boolean') {
      structuralFailure('expectations_invalid_structure', `expectations.${key}.resolved must be a boolean`, { file });
    }
    if (value.visibleAt !== undefined && (typeof value.visibleAt !== 'string' || Number.isNaN(Date.parse(value.visibleAt)))) {
      structuralFailure('expectations_invalid_structure', `expectations.${key}.visibleAt must be an ISO timestamp string`, { file });
    }
    if (value.dependsOnToolOutput !== undefined && typeof value.dependsOnToolOutput !== 'boolean') {
      structuralFailure('expectations_invalid_structure', `expectations.${key}.dependsOnToolOutput must be a boolean`, { file });
    }
  }
  const known = new Set(dataset.samples.map((s) => s.caseId));
  const unknown = Object.keys(parsed).filter((k) => !known.has(k));
  if (unknown.length > 0) {
    structuralFailure('expectations_invalid_structure', 'expectations contains caseIds not present in the dataset', {
      file,
      unknownCaseIds: unknown.slice(0, 10),
    });
  }
  return parsed;
}

function loadAuthorizations(file, dataset) {
  const parsed = readJsonFile('authorizations', file);
  if (!isPlainObject(parsed)) {
    structuralFailure('authorizations_invalid_structure', 'authorizations root must be an object keyed by caseId', { file });
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!isPlainObject(value)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key} must be an object`, { file });
    }
    if (!AUTHORIZATION_STATUSES.includes(value.status)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key}.status must be one of ${AUTHORIZATION_STATUSES.join(', ')}`, { file });
    }
    // scope is a required part of a verifiable authorization (CONTRACT §2.1:
    // scope, purpose, validity, withdrawal state). An undeclared scope is
    // never silently treated as full fidelity.
    if (!AUTHORIZATION_SCOPES.includes(value.scope)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key}.scope must be one of ${AUTHORIZATION_SCOPES.join(', ')} — an authorization without an explicit scope is incomplete`, { file });
    }
    // purpose / validity window (CONTRACT §2.1 "用途、有效期"): TYPE-correct
    // values are enforced structurally here; a MISSING optional-at-load field
    // degrades to a per-case AUTHORIZATION_UNVERIFIED problem in
    // analyzeAuthorization (the case is never silently granted). An inverted
    // window is a structural defect of the record itself.
    if (value.purpose !== undefined && !nonEmptyString(value.purpose)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key}.purpose must be a non-empty string when present`, { file });
    }
    for (const field of ['effectiveAt', 'expiresAt']) {
      if (value[field] !== undefined && (typeof value[field] !== 'string' || Number.isNaN(Date.parse(value[field])))) {
        structuralFailure('authorizations_invalid_structure', `authorizations.${key}.${field} must be an ISO timestamp string when present`, { file });
      }
    }
    if (typeof value.effectiveAt === 'string' && typeof value.expiresAt === 'string'
      && Date.parse(value.expiresAt) <= Date.parse(value.effectiveAt)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key}: expiresAt must be a later instant than effectiveAt`, { file });
    }
    // Phase 1.5: a per-case grant must name the OWNER DECISION it derives
    // from. An optional-typed field here; a grant that cannot bind to the
    // run's D6 decision is degraded per-case in analyzeAuthorization — it is
    // never silently promoted to full fidelity.
    if (value.decisionId !== undefined && !nonEmptyString(value.decisionId)) {
      structuralFailure('authorizations_invalid_structure', `authorizations.${key}.decisionId must be a non-empty string when present`, { file });
    }
  }
  const known = new Set(dataset.samples.map((s) => s.caseId));
  const unknown = Object.keys(parsed).filter((k) => !known.has(k));
  if (unknown.length > 0) {
    structuralFailure('authorizations_invalid_structure', 'authorizations contains caseIds not present in the dataset', {
      file,
      unknownCaseIds: unknown.slice(0, 10),
    });
  }
  return parsed;
}

function loadCrossSessionReview(file, dataset) {
  const parsed = readJsonFile('cross-session-review', file);
  if (!isPlainObject(parsed) || !Array.isArray(parsed.merges)) {
    structuralFailure('cross_session_review_invalid_structure', 'cross-session review must be an object with a merges array', { file });
  }
  const knownSessions = new Set(dataset.samples.map((s) => s.sessionId).filter((s) => s.length > 0));
  const merges = [];
  for (const [index, merge] of parsed.merges.entries()) {
    if (!isPlainObject(merge) || !Array.isArray(merge.sessionIds) || merge.sessionIds.length < 2) {
      structuralFailure('cross_session_review_invalid_structure', `merges[${index}] must list at least two sessionIds`, { file });
    }
    const sessionIds = [];
    for (const sessionId of merge.sessionIds) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        structuralFailure('cross_session_review_invalid_structure', `merges[${index}] contains a non-string sessionId`, { file });
      }
      if (!knownSessions.has(sessionId)) {
        structuralFailure('cross_session_review_invalid_structure', `merges[${index}] references a session not present in the dataset`, {
          file,
          sessionId,
        });
      }
      sessionIds.push(sessionId);
    }
    if (!nonEmptyString(merge.basis)) {
      structuralFailure('cross_session_review_invalid_structure', `merges[${index}].basis must be a non-empty string (auditable human rationale)`, { file });
    }
    if (!nonEmptyString(merge.approvedBy)) {
      structuralFailure('cross_session_review_invalid_structure', `merges[${index}].approvedBy must be a non-empty string`, { file });
    }
    merges.push({ sessionIds: [...new Set(sessionIds)], basis: merge.basis, approvedBy: merge.approvedBy });
  }
  // Overlapping merge sets are ambiguous group instructions (a session claimed
  // by two approved merges would let the later assignment silently split an
  // already-approved group) — reject at input validation, fail-closed.
  const claimedBy = new Map();
  for (const [index, merge] of merges.entries()) {
    for (const sessionId of merge.sessionIds) {
      const previous = claimedBy.get(sessionId);
      if (previous !== undefined) {
        structuralFailure('cross_session_review_invalid_structure', `session ${sessionId} appears in both merges[${previous}] and merges[${index}]; overlapping merge sets are ambiguous and must be resolved into one review`, {
          file,
          sessionId,
          mergeIndexes: [previous, index],
        });
      }
      claimedBy.set(sessionId, index);
    }
  }
  return { merges };
}

// ---------------------------------------------------------------------------
// Snapshot / blob-manifest
// ---------------------------------------------------------------------------

function loadBlobManifest(file) {
  const parsed = readJsonFile('blob-manifest', file);
  if (!isPlainObject(parsed) || parsed.schema !== BLOB_MANIFEST_SCHEMA) {
    structuralFailure('blob_manifest_invalid_schema', `blob-manifest.json must carry schema ${BLOB_MANIFEST_SCHEMA}`, { file });
  }
  if (!Array.isArray(parsed.files)) {
    structuralFailure('blob_manifest_invalid_structure', 'blob-manifest files must be an array', { file });
  }
  // Snapshot consistency gate (TECH §5.1): the T1 producer marks a snapshot
  // whose cross-source consistency could not be proven as ok=false /
  // PARTIAL_CONSISTENCY and forbids its use by formal experiments. The
  // admission probe is exactly that gate, so an unverified or partial
  // snapshot fails the whole probe instead of issuing READY verdicts (r2
  // review R455).
  if (parsed.ok !== true) {
    structuralFailure('snapshot_consistency_unverified', 'the snapshot manifest carries ok=false: the T1 producer could not prove this snapshot is complete; it must not be consumed for admission', {
      file,
      declaredOk: parsed.ok ?? null,
      consistencyStatus: typeof parsed.consistencyStatus === 'string' ? parsed.consistencyStatus : null,
    });
  }
  if (parsed.consistencyStatus !== 'CONSISTENT_WITHIN_WINDOW') {
    structuralFailure('snapshot_consistency_unverified', 'the snapshot consistency is not proven within a declared window (TECH §5.1): PARTIAL_CONSISTENCY or unknown status cannot back READY verdicts', {
      file,
      consistencyStatus: typeof parsed.consistencyStatus === 'string' ? parsed.consistencyStatus : null,
    });
  }
  const byRef = new Map();
  for (const [index, entry] of parsed.files.entries()) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.ref) || !nonEmptyString(entry.sha256)) {
      structuralFailure('blob_manifest_invalid_structure', `blob-manifest files[${index}] must carry non-empty ref and sha256`, { file });
    }
    // ref must be a plain file name (no separators, no traversal) — it comes
    // from untrusted DB rows and is joined into the snapshot blobs/ dir.
    if (/[\\/]/.test(entry.ref) || entry.ref === '.' || entry.ref === '..') {
      structuralFailure('blob_manifest_invalid_structure', `blob-manifest files[${index}].ref must be a plain file name without path separators`, { file, ref: entry.ref.slice(0, 40) });
    }
    if (byRef.has(entry.ref)) {
      structuralFailure('blob_manifest_invalid_structure', `blob-manifest contains duplicate ref ${entry.ref}`, { file });
    }
    byRef.set(entry.ref, { sha256: entry.sha256, bytes: typeof entry.bytes === 'number' ? entry.bytes : null, path: entry.path ?? null });
  }
  return { raw: parsed, byRef };
}

// ── Snapshot contract (Phase 1.5 / SPEC PD_PHASE_1_5 §R2) ───────────────────
//
// The snapshot's fidelity is DECLARED by a pd-lab-snapshot.v1 manifest, never
// inferred from which files happen to be present. Missing mode, invalid mode,
// or a declaration that disagrees with the files on disk fails closed.
//
//   FULL_FIDELITY — state.db + trajectory.db + blob-manifest.json
//                   (pd-lab-blob-manifest.v1) + blobs/ payloads; every
//                   declared component digest is re-verified against the
//                   actual bytes; consistencyStatus must be
//                   CONSISTENT_WITHIN_WINDOW; D3/D6 decision references are
//                   required.
//   DB_ONLY       — state.db + trajectory.db captured and digest-bound; the
//                   blob store is explicitly NOT_CAPTURED with a reason and
//                   an affected-path list. Structural (blob-independent)
//                   audit proceeds; blob-dependent evidence is NOT_EVALUATED
//                   for the samples that reference blobs — never silently
//                   "verified zero missing", and DB_ONLY is never upgraded.
//
// Known limitation, disclosed not hidden: this contract binds and verifies
// the DECLARED files; it does not yet cross-check state.db row identity
// against trajectory.db (state→trajectory joins stay a probe blind spot —
// recorded as an open remediation item, see SNAPSHOT_CONTRACT.md).
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function loadSnapshotManifest(snapshotDir, explicitPath) {
  const file = explicitPath ?? path.join(snapshotDir, 'snapshot-manifest.json');
  if (!existsSync(file)) {
    structuralFailure('snapshot_manifest_missing', 'snapshot dir does not contain snapshot-manifest.json — the fidelity mode must be DECLARED (pd-lab-snapshot.v1); a bare DB file pair is not a valid probe input (SPEC PD_PHASE_1_5 §R2 fail-closed)', {
      snapshotDir,
      expectedPath: file,
      hint: 'produce the manifest at capture time (snapshot-and-discover.mjs) or pass --snapshot-manifest for a sidecar declaration',
    });
  }
  const parsed = readJsonFile('snapshot-manifest', file);
  if (!isPlainObject(parsed) || parsed.schema !== SNAPSHOT_MANIFEST_SCHEMA) {
    structuralFailure('snapshot_manifest_invalid_schema', `snapshot-manifest.json must carry schema ${SNAPSHOT_MANIFEST_SCHEMA}`, { file, declared: isPlainObject(parsed) ? parsed.schema ?? null : null });
  }
  if (!nonEmptyString(parsed.snapshotId)) {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.snapshotId must be a non-empty string', { file });
  }
  if (!FIDELITY_MODES.includes(parsed.fidelityMode)) {
    structuralFailure('snapshot_manifest_invalid_fidelity_mode', `snapshot-manifest.fidelityMode must be one of ${FIDELITY_MODES.join(' | ')} — an undeclared or foreign fidelity mode fails closed`, { file, declared: parsed.fidelityMode ?? null });
  }
  if (!nonEmptyString(parsed.capturedAt) || Number.isNaN(Date.parse(parsed.capturedAt))) {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.capturedAt must be an ISO timestamp', { file });
  }
  if (!SNAPSHOT_CONSISTENCY_STATES.includes(parsed.consistencyStatus)) {
    structuralFailure('snapshot_manifest_invalid_consistency_status', `snapshot-manifest.consistencyStatus must be one of ${SNAPSHOT_CONSISTENCY_STATES.join(' | ')}`, { file, declared: parsed.consistencyStatus ?? null });
  }
  const components = isPlainObject(parsed.components) ? parsed.components : null;
  if (components === null) {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components must be an object', { file });
  }
  const declaredShaOr = (component, field) => {
    if (!isPlainObject(component) || component.status !== 'CAPTURED') return null;
    return typeof component[field] === 'string' && SHA256_HEX_RE.test(component[field]) ? component[field] : undefined; // undefined = invalid declaration
  };
  const verifyComponentFile = (label, component, required) => {
    if (!isPlainObject(component)) {
      structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label} must be an object`, { file });
    }
    if (component.status !== 'CAPTURED' && component.status !== 'NOT_CAPTURED') {
      structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label}.status must be CAPTURED or NOT_CAPTURED`, { file, declared: component.status ?? null });
    }
    if (component.status === 'NOT_CAPTURED') {
      if (required) {
        structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label} is NOT_CAPTURED but this fidelity mode requires it`, { file, fidelityMode: parsed.fidelityMode });
      }
      if (!nonEmptyString(component.reason)) {
        structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label}.reason is REQUIRED when status is NOT_CAPTURED — an unexplained gap fails closed`, { file });
      }
      return { status: 'NOT_CAPTURED', reason: component.reason };
    }
    const declaredSha = declaredShaOr(component, 'sha256');
    if (declaredSha === undefined) {
      structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label}.sha256 must be 64-char lowercase hex when status is CAPTURED — a digest-bound declaration is the contract`, { file });
    }
    const componentPath = typeof component.path === 'string' && component.path.length > 0 ? component.path : label === 'stateDb' ? 'state.db' : 'trajectory.db';
    if (/[\\/]/.test(componentPath) || componentPath === '.' || componentPath === '..') {
      structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.${label}.path must be a plain file name inside the snapshot dir`, { file, declared: componentPath });
    }
    const fullPath = path.join(snapshotDir, componentPath);
    if (!existsSync(fullPath)) {
      structuralFailure('snapshot_component_missing', `the snapshot manifest declares ${label} as CAPTURED but ${componentPath} does not exist — the declaration disagrees with the files on disk`, { file, componentPath, fidelityMode: parsed.fidelityMode });
    }
    const actualSha = sha256FileOrFailure(`snapshot_${label}`, fullPath);
    if (actualSha !== declaredSha) {
      structuralFailure('snapshot_manifest_digest_mismatch', `the snapshot manifest's declared ${label} sha256 does not match the actual bytes — the declared digest is the contract, a mismatch is a hard input-contract failure`, {
        file,
        componentPath,
        declared: declaredSha,
        actual: actualSha,
      });
    }
    return { status: 'CAPTURED', path: componentPath, sha256: declaredSha, sizeBytes: statSync(fullPath).size };
  };

  const stateDb = verifyComponentFile('stateDb', components.stateDb, true);
  const trajectoryDb = verifyComponentFile('trajectoryDb', components.trajectoryDb, true);
  // PD Phase 1.5 (review round 2): optional WAL binding declaration —
  // 'ABSENT' (no sidecar allowed) or 'CAPTURED' (the producer asserts this
  // sidecar belongs to the snapshot). Validated against the real files in
  // main before any DB open.
  const declaredWalRaw = isPlainObject(components.trajectoryDb) ? components.trajectoryDb.wal : undefined;
  if (declaredWalRaw !== undefined && declaredWalRaw !== 'ABSENT' && declaredWalRaw !== 'CAPTURED') {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest components.trajectoryDb.wal must be "ABSENT" or "CAPTURED" when present', { file, declared: declaredWalRaw });
  }
  const trajectoryWal = declaredWalRaw;

  const blobStoreRaw = components.blobStore;
  if (!isPlainObject(blobStoreRaw)) {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components.blobStore must be an object declaring CAPTURED or NOT_CAPTURED with a reason', { file });
  }
  if (!BLOB_STORE_STATUSES.includes(blobStoreRaw.status)) {
    structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components.blobStore.status must be CAPTURED or NOT_CAPTURED', { file, declared: blobStoreRaw.status ?? null });
  }
  let blobStore;
  if (blobStoreRaw.status === 'NOT_CAPTURED') {
    if (!nonEmptyString(blobStoreRaw.reason)) {
      structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components.blobStore.reason is REQUIRED when status is NOT_CAPTURED', { file });
    }
    if (parsed.fidelityMode === 'FULL_FIDELITY') {
      structuralFailure('snapshot_manifest_invalid_fidelity_mode', 'a FULL_FIDELITY snapshot cannot declare its blob store NOT_CAPTURED — declare DB_ONLY instead of downgrading the blob contract', { file });
    }
    blobStore = {
      status: 'NOT_CAPTURED',
      reason: blobStoreRaw.reason,
      affectedResearchPaths: Array.isArray(blobStoreRaw.affectedResearchPaths) ? blobStoreRaw.affectedResearchPaths.slice(0, 8) : [...PATHS],
    };
  } else {
    // CAPTURED: the blob manifest file must exist NOW, its schema must be the
    // established pd-lab-blob-manifest.v1, and its digest must be bound.
    if (parsed.fidelityMode !== 'FULL_FIDELITY') {
      structuralFailure('snapshot_manifest_invalid_fidelity_mode', 'a DB_ONLY snapshot cannot declare its blob store CAPTURED — do not upgrade DB_ONLY into FULL_FIDELITY', { file });
    }
    const manifestPath = typeof blobStoreRaw.manifestPath === 'string' && blobStoreRaw.manifestPath === 'blob-manifest.json'
      ? blobStoreRaw.manifestPath
      : null;
    if (manifestPath === null) {
      structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components.blobStore.manifestPath must be "blob-manifest.json" when CAPTURED (the established pd-lab blob manifest is the only blob contract — no second manifest system)', { file, declared: blobStoreRaw.manifestPath ?? null });
    }
    if (blobStoreRaw.manifestSchema !== BLOB_MANIFEST_SCHEMA) {
      structuralFailure('snapshot_manifest_invalid_structure', `snapshot-manifest.components.blobStore.manifestSchema must be ${BLOB_MANIFEST_SCHEMA}`, { file, declared: blobStoreRaw.manifestSchema ?? null });
    }
    if (typeof blobStoreRaw.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(blobStoreRaw.manifestSha256)) {
      structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest.components.blobStore.manifestSha256 must be 64-char lowercase hex when CAPTURED', { file });
    }
    const blobManifestFullPath = path.join(snapshotDir, manifestPath);
    if (!existsSync(blobManifestFullPath)) {
      structuralFailure('snapshot_blob_manifest_missing', 'the snapshot manifest declares the blob store CAPTURED but blob-manifest.json does not exist — the declaration disagrees with the files on disk (TECH §5.1: copying the two .db files alone is not a complete snapshot)', { snapshotDir, declaredBy: file });
    }
    const actualManifestSha = sha256FileOrFailure('blob_manifest', blobManifestFullPath);
    if (actualManifestSha !== blobStoreRaw.manifestSha256) {
      structuralFailure('snapshot_manifest_digest_mismatch', 'the declared blob-manifest.json sha256 does not match the actual bytes', { file, declared: blobStoreRaw.manifestSha256, actual: actualManifestSha });
    }
    if (!existsSync(path.join(snapshotDir, 'blobs'))) {
      structuralFailure('snapshot_blobs_dir_missing', 'the snapshot manifest declares the blob store CAPTURED but the blobs/ directory does not exist', { snapshotDir });
    }
    blobStore = { status: 'CAPTURED', manifestPath, manifestSchema: BLOB_MANIFEST_SCHEMA, manifestSha256: blobStoreRaw.manifestSha256 };
  }

  // FULL_FIDELITY demands a proven consistency window: PARTIAL_CONSISTENCY or
  // CONSISTENCY_UNPROVEN cannot back full-fidelity admission (TECH §5.1 / r2
  // R455). DB_ONLY may carry a weaker declaration — its structural audit does
  // not rest on blob consistency — and the report says which one it got.
  if (parsed.fidelityMode === 'FULL_FIDELITY' && parsed.consistencyStatus !== 'CONSISTENT_WITHIN_WINDOW') {
    structuralFailure('snapshot_consistency_unverified', `a FULL_FIDELITY snapshot requires consistencyStatus CONSISTENT_WITHIN_WINDOW; declared ${parsed.consistencyStatus} cannot back full-fidelity admission`, { file, consistencyStatus: parsed.consistencyStatus });
  }

  // D3/D6 decision references are part of the declared capture governance
  // (SPEC §R2 5.2.1). They are recorded references, not verifications: the
  // probe's OWN D6 verification happens through --d6-decision; D3 capture
  // governance is verified by the Owner against the decision register.
  const capture = isPlainObject(parsed.capture) ? parsed.capture : null;
  const decisionRefs = isPlainObject(capture?.decisionRefs) ? capture.decisionRefs : null;
  if (parsed.fidelityMode === 'FULL_FIDELITY') {
    // Review round 2 (R1002-1005 — VALID, the round-1 fix was dead code):
    // the placeholder check was nested inside the empty-string rejection
    // branch, so a non-empty NOT_PROVIDED placeholder never reached it.
    // ONE unified check: absent, empty, OR the producer's NOT_PROVIDED
    // placeholder all fail; only a real decision-register reference
    // verifies (re-take with --d3-ref/--d6-ref).
    const refIsReal = (v) => nonEmptyString(v) && v !== 'NOT_PROVIDED';
    if (!refIsReal(decisionRefs?.d3) || !refIsReal(decisionRefs?.d6)) {
      structuralFailure('snapshot_manifest_invalid_structure', 'a FULL_FIDELITY snapshot manifest must carry REAL capture.decisionRefs.d3 and .d6 — an absent reference or the NOT_PROVIDED placeholder cannot back full-fidelity admission', { file, declared: capture?.decisionRefs ?? null });
    }
  }
  const scope = isPlainObject(parsed.scope) ? parsed.scope : null;

  return {
    file,
    manifestSha256: sha256FileOrFailure('snapshot-manifest', file),
    raw: parsed,
    snapshotId: parsed.snapshotId,
    fidelityMode: parsed.fidelityMode,
    capturedAt: parsed.capturedAt,
    consistencyStatus: parsed.consistencyStatus,
    components: { stateDb, trajectoryDb, trajectoryWal, blobStore },
    decisionRefs: decisionRefs !== null ? { d3: decisionRefs.d3 ?? null, d6: decisionRefs.d6 ?? null } : null,
    captureExecutor: capture !== null && typeof capture.executor === 'string' ? capture.executor : null,
    captureToolVersion: capture !== null && typeof capture.toolVersion === 'string' ? capture.toolVersion : null,
    scope,
  };
}

// ── WAL-aware readonly open (P2-4) ──────────────────────────────────────────
//
// Production trajectory.db is persisted in WAL journal mode. A readonly open
// of a WAL database is NOT zero-side-effect: a quiet WAL gains -wal/-shm
// sidecars, a missing -shm gets created, and an existing -shm can be
// rewritten by WAL-index recovery (all reproduced 2026-10-28 on
// better-sqlite3 13.x, which cannot open file: URIs, so SQLite's immutable=1
// zero-side-effect mode is unavailable). This is the same failure class the
// Pain Recall read model fixed (packages/principles-core/src/runtime/
// pain-recall-read-model.ts, header comment) — the probe applies the SAME
// contract:
//
//   1. plan: read the 100-byte file header (no SQLite involvement, no side
//      effects). WAL-mode header → 'stage'; rollback-journal or non-SQLite →
//      'direct' (a non-SQLite file fails the real open exactly as before);
//      an unreadable header → fail closed.
//   2. stage: fingerprint (main, wal) at T0, copy main plus an ACTIVE -wal
//      into a private temp dir (a quiet/absent -wal means main is complete;
//      -shm is an index cache and is deliberately never copied — the staged
//      open regenerates it beside the COPY), verify the copies hash-match T0,
//      then re-check main → wal → main so the wal read is the single
//      linearization point (bracketing main reads pin the main bytes across
//      the window; any drift rejects the snapshot).
//   3. read: open the STAGED copy read-only. The snapshot original is never
//      opened by SQLite at all, so no workspace file is created or modified.
//   4. cleanup: the caller removes the staged root after closing.
//
// Committed-but-un-checkpointed WAL data is visible (the -wal rides along);
// the T0/T1 fingerprints prove the staged bytes are the database state at
// one instant. Failure at ANY step is a structured loud failure — never a
// fallback that silently reads nothing and reports zero problems.

function hashFileStreaming(filePath) {
  let fd;
  try {
    fd = openSync(filePath, O_RDONLY);
  } catch {
    return null;
  }
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(128 * 1024);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch { /* fd already closed */ }
  }
}

function fingerprintFile(filePath) {
  let st;
  try {
    st = statSync(filePath);
  } catch (error) {
    return isEnoentError(error) ? { state: 'absent' } : { state: 'unverifiable' };
  }
  if (!st.isFile()) {
    return { state: 'unverifiable' };
  }
  const hash = hashFileStreaming(filePath);
  return hash === null ? { state: 'unverifiable' } : { state: 'present', size: st.size, hash };
}

function fingerprintsMatch(a, b) {
  if (a.state !== b.state) return false;
  if (a.state === 'present' && b.state === 'present') {
    return a.size === b.size && a.hash === b.hash;
  }
  return true; // same non-present state
}

/** Four-valued WAL sidecar classification: absent / quiet (size 0) / active
 * (non-empty) / unverifiable. Unverifiable is never silently "quiet". */
function classifyWalSidecar(walFingerprint) {
  switch (walFingerprint.state) {
    case 'absent': return 'absent';
    case 'unverifiable': return 'unverifiable';
    case 'present': return walFingerprint.size === 0 ? 'quiet' : 'active';
    default: return 'unverifiable';
  }
}

/** Header-only open plan: WAL-mode → 'stage', otherwise 'direct'. A header
 * that cannot be read fails closed; a non-SQLite file stays 'direct' so the
 * real open fails exactly as before. */
function planReadonlyOpen(dbPath) {
  let header;
  try {
    const fd = openSync(dbPath, O_RDONLY);
    try {
      header = Buffer.alloc(100);
      if (readSync(fd, header, 0, 100, 0) < 100) {
        return 'unverifiable';
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return 'unverifiable';
  }
  if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') {
    return 'direct'; // not a SQLite file: let the real open fail as before
  }
  // Header bytes 18/19 (file format write/read version): 2 = WAL, 1 = rollback journal.
  return header[18] === 2 || header[19] === 2 ? 'stage' : 'direct';
}

function removeStagingRoot(root) {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best effort: a leftover temp dir never affects correctness.
  }
}

/** Stage a fingerprint-verified point-in-time snapshot of a WAL-mode db.
 * Returns { ok: true, root } or { ok: false }. The original is only ever
 * READ (fingerprint streaming), never opened by SQLite. */
function stageWalSnapshot(sourceDbPath, expectedMainSha256 = null) {
  let root = null;
  let verified = false;
  try {
    const mainFingerprint = fingerprintFile(sourceDbPath);
    const walPath = `${sourceDbPath}-wal`;
    const walFingerprint = fingerprintFile(walPath);
    const walState = classifyWalSidecar(walFingerprint);
    if (mainFingerprint.state !== 'present') return { ok: false, reason: 'main_unreadable' };
    // Check the Owner-pinned main-file digest before creating any staging
    // directory. If it differs, the failure path has no temp state to leak.
    if (
      expectedMainSha256 !== null &&
      mainFingerprint.hash !== expectedMainSha256
    )
      return {
        ok: false,
        reason: 'd6_snapshot_digest_mismatch',
        actual: mainFingerprint.hash,
      };
    if (walState === 'unverifiable') return { ok: false, reason: 'wal_unverifiable' };
    const copyWal = walState === 'active'; // quiet/absent: main alone is complete

    root = mkdtempSync(path.join(tmpdir(), 'pd-lab-probe-stage-'));
    const stagedMain = path.join(root, 'trajectory.db');
    copyFileSync(sourceDbPath, stagedMain);
    if (copyWal) {
      copyFileSync(walPath, `${stagedMain}-wal`);
    }
    // Staged bytes must equal what we fingerprinted.
    if (!fingerprintsMatch(fingerprintFile(stagedMain), mainFingerprint)) return { ok: false, reason: 'staged_main_drift' };
    if (copyWal && !fingerprintsMatch(fingerprintFile(`${stagedMain}-wal`), walFingerprint)) {
      return { ok: false, reason: 'staged_wal_drift' };
    }
    // T1 re-check, ordered main → wal → main: the wal read is the
    // linearization point; the trailing main re-read detects a checkpoint in
    // the trailing window. Any drift rejects the whole snapshot.
    if (!fingerprintsMatch(fingerprintFile(sourceDbPath), mainFingerprint)) return { ok: false, reason: 'source_main_drift' };
    if (!fingerprintsMatch(fingerprintFile(walPath), walFingerprint)) return { ok: false, reason: 'source_wal_drift' };
    if (!fingerprintsMatch(fingerprintFile(sourceDbPath), mainFingerprint)) return { ok: false, reason: 'source_main_drift_trailing' };

    verified = true;
    return { ok: true, root, copyWal };
  } catch (error) {
    return { ok: false, reason: 'staging_error', cause: String(error?.message ?? error).slice(0, 160) };
  } finally {
    if (root !== null && !verified) removeStagingRoot(root);
  }
}

/**
 * Open trajectory.db under the strict read-only contract. Returns the opened
 * handle plus the audit record for the report (which plan was used and how
 * the staged copy was cleaned up).
 */
function openTrajectoryReadonly(file, expectedSha256 = null, pinSource = 'd6_decision') {
  // Verify the pin before opening SQLite or creating a WAL staging copy.
  // WAL staging repeats this comparison against its own initial fingerprint
  // to close the check-to-copy window. The pin comes from a D6 decision
  // parameter (d6_decision) or from the snapshot manifest's declared
  // trajectoryDb digest (snapshot_manifest) — Phase 1.5 binds the opened
  // bytes to the declared snapshot contract even without a D6 decision.
  if (expectedSha256 !== null) {
    const beforeOpen = fingerprintFile(file);
    if (
      beforeOpen.state !== 'present' ||
      beforeOpen.hash !== expectedSha256
    ) {
      structuralFailure(pinSource === 'snapshot_manifest' ? 'snapshot_pin_mismatch' : 'd6_decision_invalid', pinSource === 'snapshot_manifest'
        ? 'the snapshot manifest declares a different trajectory.db; refusing to open or stage a database that disagrees with the declared snapshot contract'
        : 'the D6 decision pins a different trajectory.db snapshot; refusing to open or stage this database', {
        artifact: 'trajectory.db',
        authorized: expectedSha256,
        actual: beforeOpen.hash ?? null,
        fingerprintState: beforeOpen.state,
      });
    }
  }
  const plan = planReadonlyOpen(file);
  if (plan === 'unverifiable') {
    structuralFailure('trajectory_db_unavailable', 'trajectory.db exists but its header cannot be read; the read plan is undecidable and the probe refuses to guess', { file });
  }

  let openPath = file;
  let staged = null;
  if (plan === 'stage') {
    const stagedOutcome = stageWalSnapshot(file, expectedSha256);
    if (!stagedOutcome.ok) {
      if (stagedOutcome.reason === 'd6_snapshot_digest_mismatch') {
        structuralFailure(pinSource === 'snapshot_manifest' ? 'snapshot_pin_mismatch' : 'd6_decision_invalid', pinSource === 'snapshot_manifest'
          ? 'the declared snapshot trajectory.db changed before its WAL snapshot could be staged; refusing to read a different snapshot than the manifest declared'
          : 'the D6-pinned trajectory.db changed before its WAL snapshot could be staged; refusing to read a different snapshot', {
          artifact: 'trajectory.db',
          authorized: expectedSha256,
          actual: stagedOutcome.actual ?? null,
        });
      }
      // Cannot prove a safe read of a WAL-mode store → fail closed (P2-4).
      structuralFailure('trajectory_db_unavailable', 'trajectory.db is WAL-mode but a fingerprint-verified staged snapshot could not be taken; reading the original directly would violate the read-only contract', {
        file,
        reason: stagedOutcome.reason ?? 'unknown',
        cause: stagedOutcome.cause ?? null,
      });
    }
    staged = stagedOutcome;
    openPath = path.join(staged.root, 'trajectory.db');
  }

  let db;
  try {
    db = new Database(openPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    if (staged !== null) {
      removeStagingRoot(staged.root);
    }
    // TrajectoryDbUnavailableError semantics (TECH §2.2): an unreadable store
    // fails loudly; "cannot read" is never reported as "no findings".
    structuralFailure('trajectory_db_unavailable', 'trajectory.db could not be opened read-only; refusing to emit a zero-problem report', {
      file,
      cause: String(error?.message ?? error),
    });
  }
  // Hash the exact path SQLite opened (the staged copy for WAL mode, not
  // the mutable source path). If a post-open check fails, close SQLite and
  // remove the staged copy BEFORE structuralFailure exits the process.
  const openedFingerprint = fingerprintFile(openPath);
  if (openedFingerprint.state !== 'present') {
    try {
      db.close();
    } catch {
      // close best-effort before the fail-closed exit
    }
    if (staged !== null) removeStagingRoot(staged.root);
    structuralFailure('trajectory_db_unavailable', 'the opened trajectory.db bytes could not be fingerprinted; refusing to report an unverifiable snapshot', {
      artifact: 'trajectory.db',
      fingerprintState: openedFingerprint.state,
    });
  }
  if (
    expectedSha256 !== null &&
    openedFingerprint.hash !== expectedSha256
  ) {
    try {
      db.close();
    } catch {
      // close best-effort before the fail-closed exit
    }
    if (staged !== null) removeStagingRoot(staged.root);
    structuralFailure('d6_decision_invalid', 'the bytes opened by SQLite do not match the D6-pinned trajectory.db digest', {
      artifact: 'trajectory.db',
      authorized: expectedSha256,
      actual: openedFingerprint.hash,
    });
  }

  const missing = [];
  try {
    for (const table of REQUIRED_TRAJECTORY_TABLES) {
      // Table names are code constants, never interpolated from input (Mimosa:
      // every external value goes through bound parameters). SQLite opens
      // lazily — a non-database file only fails HERE, on the first prepare,
      // so the schema probe is inside the guarded window too.
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!row) {
        missing.push(table);
      }
    }
  } catch (error) {
    try {
      db.close();
    } catch {
      // the handle may itself be unusable; nothing more to clean up
    }
    if (staged !== null) {
      removeStagingRoot(staged.root);
    }
    structuralFailure('trajectory_db_unavailable', 'trajectory.db exists but cannot be read as a SQLite database; refusing to emit a zero-problem report', {
      file,
      cause: String(error?.message ?? error),
    });
  }
  if (missing.length > 0) {
    db.close();
    if (staged !== null) {
      removeStagingRoot(staged.root);
    }
    structuralFailure('trajectory_schema_unexpected', 'trajectory.db is missing core tables; it is not an OpenClaw trajectory store', {
      file,
      missingTables: missing,
    });
  }
  return {
    db,
    plan,
    staged,
    openedSha256: openedFingerprint.hash,
  };
}

// ---------------------------------------------------------------------------
// Per-sample checks (TECH §5.2 table, CONTRACT §2.4 codes)
// ---------------------------------------------------------------------------

function makeProblem(code, fieldOrRef, evidenceRefs, impact, nextAction) {
  return { code, fieldOrRef, evidenceRefs, impact, nextAction };
}

/** Session-level trajectory facts, all via bound parameters, no body columns. */
function collectSessionFacts(db, sessionId) {
  const session = db
    .prepare('SELECT started_at, updated_at FROM sessions WHERE session_id = ?')
    .get(sessionId) ?? null;
  const userTurns = db
    .prepare('SELECT id, turn_index, blob_ref, created_at FROM user_turns WHERE session_id = ? ORDER BY turn_index')
    .all(sessionId);
  const assistantTurns = db
    .prepare('SELECT id, blob_ref, created_at FROM assistant_turns WHERE session_id = ? ORDER BY created_at')
    .all(sessionId);
  const toolCalls = db
    .prepare(
      // P2-4 style bounded fetch: at most the LAST 501 code points of a
      // preview are pulled into memory (never the full body). 501 is the
      // smallest window that decides the UTF-16 truncation form (see
      // analyzeSession): a string longer than 501 code points is longer than
      // 500 UTF-16 units in every encoding, so it cannot be the form.
      'SELECT id, params_json, created_at, length(result_preview) AS preview_cp_len, substr(result_preview, -501) AS preview_window'
        + ' FROM tool_calls WHERE session_id = ? ORDER BY id',
    )
    .all(sessionId);
  return { session, userTurns, assistantTurns, toolCalls };
}

// ── Session-start origin & historical-prefix completeness (r5/r6) ───────────
//
// Two INDEPENDENT dimensions, deliberately not conflated:
//
// A. WHY did the session start at started_at? The first writer of the
//    sessions row fixes started_at at its own instant and later writers only
//    update updated_at (trajectory.ts upsert). Non-turn creators exist:
//    manual pain ingress (pain-signal-observability.ts) creates the session
//    at the pain's time and leaves an immortal pain_events row there; the
//    tool-evidence writer (production-pain-evidence.ts) creates it at the
//    tool event's time; turn writers create it at the turn's time — and the
//    prompt hook (openclaw-plugin/src/hooks/prompt.ts:659) creates a BARE
//    session via recordSession({sessionId}) on every prompt build, with no
//    trajectory row at all.
//
// B. Is the surviving trajectory the COMPLETE history of the session?
//    Sound evidence only (r6 audit):
//      PROVEN_INCOMPLETE — positive vanished-row identity evidence: a
//                         surviving retention-immune row (user_turns /
//                         signal_confirmations / correction_samples)
//                         references a turn rowid that no longer exists in
//                         its session (AUTOINCREMENT rowids are never reused
//                         and references pointed at rows that existed when
//                         written ⇒ the referenced row was deleted).
//      PROVEN_COMPLETE   — requires a persisted first-writer IDENTITY anchor
//                         proving the first writer survives. The current
//                         schema has none: created_at is a timestamp, not a
//                         row identity — equal timestamps collide across
//                         writers, a deleted first writer can share its
//                         timestamp with survivors, and bare recordSession
//                         creations are legal — so started_at equality (and
//                         turn_index continuity, and record counts) prove
//                         nothing. FIRST_WRITER_IDENTITY_PROVENANCE_AVAILABLE
//                         is therefore false and PROVEN_COMPLETE is
//                         unreachable until a producer-side provenance exists
//                         (documented as an Owner decision, not implemented).
//      UNKNOWN           — everything else. Every session without dangling-
//                         reference evidence lands here, including internally
//                         continuous windows and pain-explained starts.
//                         UNKNOWN is never upgraded.
//    Retention writes NO persisted audit trail. Evidence-source availability
//    is checked per source (legacy snapshots may lack signal_confirmations /
//    correction_samples or the migration-added references column): an
//    unavailable source is disclosed and is NEVER interpreted as "zero
//    dangling references"; positive evidence from any available source still
//    yields PROVEN_INCOMPLETE.

const FIRST_WRITER_IDENTITY_PROVENANCE_AVAILABLE = false;

const START_EXPLANATIONS = ['EXPLAINED_BY_MANUAL_PAIN', 'EXPLAINED_BY_TOOL_EVIDENCE', 'EXPLAINED_BY_TURN_WRITER', 'UNEXPLAINED', 'NOT_APPLICABLE'];
const PREFIX_STATES = ['PROVEN_COMPLETE', 'PROVEN_INCOMPLETE', 'UNKNOWN'];

/**
 * Reference-evidence sources (r6 P2): each is available only when its table
 * AND its required columns exist in this snapshot — user_turns is a required
 * table but its references column is migration-added and may be absent in
 * legacy snapshots; signal_confirmations / correction_samples are optional
 * tables. Availability is computed once per run and disclosed in the report;
 * an unavailable source is never read as "zero dangling references".
 */
const REFERENCE_EVIDENCE_SOURCES = [
  {
    source: 'user_turns.references_assistant_turn_id',
    table: 'user_turns',
    columns: ['references_assistant_turn_id'],
    sql: 'SELECT COUNT(*) AS n FROM user_turns ut WHERE ut.session_id = ? AND ut.references_assistant_turn_id IS NOT NULL'
      + ' AND NOT EXISTS (SELECT 1 FROM assistant_turns at WHERE at.session_id = ut.session_id AND at.id = ut.references_assistant_turn_id)',
  },
  {
    source: 'signal_confirmations.references_assistant_turn_id',
    table: 'signal_confirmations',
    columns: ['references_assistant_turn_id'],
    sql: 'SELECT COUNT(*) AS n FROM signal_confirmations sc WHERE sc.session_id = ? AND sc.references_assistant_turn_id IS NOT NULL'
      + ' AND NOT EXISTS (SELECT 1 FROM assistant_turns at WHERE at.session_id = sc.session_id AND at.id = sc.references_assistant_turn_id)',
  },
  {
    source: 'signal_confirmations.user_turn_rowid',
    table: 'signal_confirmations',
    columns: ['user_turn_rowid'],
    sql: 'SELECT COUNT(*) AS n FROM signal_confirmations sc WHERE sc.session_id = ?'
      + ' AND NOT EXISTS (SELECT 1 FROM user_turns ut WHERE ut.session_id = sc.session_id AND ut.id = sc.user_turn_rowid)',
  },
  {
    source: 'correction_samples.bad_assistant_turn_id',
    table: 'correction_samples',
    columns: ['bad_assistant_turn_id'],
    sql: 'SELECT COUNT(*) AS n FROM correction_samples cs WHERE cs.session_id = ?'
      + ' AND NOT EXISTS (SELECT 1 FROM assistant_turns at WHERE at.session_id = cs.session_id AND at.id = cs.bad_assistant_turn_id)',
  },
  {
    source: 'correction_samples.user_correction_turn_id',
    table: 'correction_samples',
    columns: ['user_correction_turn_id'],
    sql: 'SELECT COUNT(*) AS n FROM correction_samples cs WHERE cs.session_id = ?'
      + ' AND NOT EXISTS (SELECT 1 FROM user_turns ut WHERE ut.session_id = cs.session_id AND ut.id = cs.user_correction_turn_id)',
  },
];

/** Earliest surviving trajectory row instant for the session (turns ∪ tool
 * calls), or null when no parseable trajectory row exists. */
function earliestTrajectoryRowInstantMs(facts) {
  const times = [
    ...facts.userTurns.map((t) => (typeof t.created_at === 'string' ? isoTimeValue(t.created_at) : null)),
    ...facts.assistantTurns.map((t) => (typeof t.created_at === 'string' ? isoTimeValue(t.created_at) : null)),
    ...facts.toolCalls.map((t) => (typeof t.created_at === 'string' ? isoTimeValue(t.created_at) : null)),
  ].filter((ms) => ms !== null);
  return times.length > 0 ? times.reduce((a, b) => (a <= b ? a : b)) : null;
}

/**
 * Dimension A: the session-start origin explanation, from the creators' real
 * persisted records only (instant equality — never proximity guessing).
 */
function collectStartOrigin(db, sessionId, startedAtMs, earliestTrajectoryRowMs) {
  if (startedAtMs === null) {
    return 'NOT_APPLICABLE';
  }
  // Pain creator: an immortal pain_events row at the started_at instant.
  const painRows = db
    .prepare('SELECT created_at FROM pain_events WHERE session_id = ?')
    .all(sessionId);
  if (painRows.some((row) => {
    const ms = typeof row.created_at === 'string' ? isoTimeValue(row.created_at) : null;
    return ms !== null && ms === startedAtMs;
  })) {
    return 'EXPLAINED_BY_MANUAL_PAIN';
  }
  // Tool-evidence creator: a tool_calls row at the started_at instant.
  const toolRows = db
    .prepare('SELECT created_at FROM tool_calls WHERE session_id = ?')
    .all(sessionId);
  if (toolRows.some((row) => {
    const ms = typeof row.created_at === 'string' ? isoTimeValue(row.created_at) : null;
    return ms !== null && ms === startedAtMs;
  })) {
    return 'EXPLAINED_BY_TOOL_EVIDENCE';
  }
  // Turn creator: the started_at IS the earliest surviving trajectory row.
  if (earliestTrajectoryRowMs !== null && startedAtMs === earliestTrajectoryRowMs) {
    return 'EXPLAINED_BY_TURN_WRITER';
  }
  if (earliestTrajectoryRowMs !== null && startedAtMs < earliestTrajectoryRowMs) {
    return 'UNEXPLAINED';
  }
  return 'NOT_APPLICABLE'; // started_at later than every row (clock regression) — disclosed, never guessed
}

/**
 * Dimension B positive-incompleteness evidence (N1): surviving rows that
 * reference turn rowids which no longer exist. All referencing tables here
 * are retention-immune (user_turns itself is swept but a SURVIVING row's
 * reference is equally valid); AUTOINCREMENT rowids are never reused and the
 * references were written pointing at rows that existed — a missing target
 * therefore proves that row was deleted.
 */
/** Per-source availability once per run (r6 P2): table AND required columns
 * must both exist for a reference source to be queryable in this snapshot. */
function buildReferenceSourceCapabilities(db) {
  return REFERENCE_EVIDENCE_SOURCES.map((src) => {
    const tableRow = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(src.table);
    let tableExists = tableRow !== undefined;
    let columnsPresent = true;
    if (tableExists) {
      // src.table is a code constant from REFERENCE_EVIDENCE_SOURCES — PRAGMA
      // cannot take bound parameters, so the (constant) name is interpolated.
      const present = new Set(
        db.pragma(`table_info(${src.table})`).map((c) => c.name),
      );
      for (const col of src.columns) {
        if (!present.has(col)) {
          columnsPresent = false;
          break;
        }
      }
    }
    return { ...src, available: tableExists && columnsPresent, tableExists, columnsPresent };
  });
}

/** N1 dangling-reference evidence, capability-aware: only AVAILABLE sources
 * are queried; unavailable ones are recorded, never read as zero. */
function collectMissingTurnReferences(db, sessionId, sourceCapabilities) {
  const missing = [];
  for (const src of sourceCapabilities) {
    if (!src.available) {
      continue; // disclosed via the coverage map — never interpreted as zero
    }
    const row = db.prepare(src.sql).get(sessionId);
    if (row && Number(row.n) > 0) {
      missing.push({ reference: src.source, count: Number(row.n) });
    }
  }
  return missing;
}

/**
 * Pain anchor verification (P1-1): the frozen dataset's pain id must resolve
 * to a REAL pain_events row whose session binding and trigger instant match
 * the sample. A non-empty session_id alone proves nothing — the anchor exists
 * only when the production row it claims to point at actually exists and
 * agrees on WHERE (session) and WHEN (instant) the pain happened. All three
 * failures surface as PAIN_ANCHOR_MISSING with the specific mismatch recorded
 * in the impact; time comparisons use instants, never raw strings.
 */
function validatePainAnchor(db, sample) {
  if (sample.sessionId.length === 0) {
    return {
      ok: false,
      problem: makeProblem(
        'PAIN_ANCHOR_MISSING',
        `dataset:${sample.caseId}.painEvent.session_id`,
        [`dataset:${sample.caseId}`, `pain_events:${sample.painId}`],
        'The pain event carries no session anchor; its position in a conversation trajectory cannot be located (SPEC §5.2 signal anchor requirement).',
        'Re-derive the session binding from an authorized source, or keep the case out of trajectory-anchored research paths.',
      ),
      row: null,
    };
  }
  const row = db
    .prepare('SELECT id, session_id, created_at FROM pain_events WHERE id = ?')
    .get(sample.painId) ?? null;
  if (row === null) {
    return {
      ok: false,
      problem: makeProblem(
        'PAIN_ANCHOR_MISSING',
        `pain_events:${sample.painId}`,
        [`dataset:${sample.caseId}`, `painEvent:${sample.caseId}.id`],
        `The frozen sample claims pain id ${sample.painId}, but pain_events has no such row in this snapshot: the anchor points at a record that does not exist (deleted, never imported, or a fabricated id).`,
        'Re-derive the real pain id from the source system, or re-snapshot with the pain row present; do not accept the sample on its non-empty session_id alone.',
      ),
      row: null,
    };
  }
  if (row.session_id !== sample.sessionId) {
    return {
      ok: false,
      problem: makeProblem(
        'PAIN_ANCHOR_MISSING',
        `pain_events:${sample.painId}.session_id`,
        [`dataset:${sample.caseId}`, `pain_events:${sample.painId}`],
        `The pain row ${sample.painId} in this snapshot is bound to session "${row.session_id}", but the frozen sample claims session "${sample.sessionId}" — the sample's anchor and the actual record disagree on WHERE the pain happened.`,
        'Re-derive the sample binding from the source system (the session must match the pain_events row); do not trust the frozen session id over the production record.',
      ),
      row,
    };
  }
  const dbPainAtMs = isoTimeValue(row.created_at);
  const samplePainAtMs = isoTimeValue(sample.createdAt);
  if (dbPainAtMs === null || samplePainAtMs === null || dbPainAtMs !== samplePainAtMs) {
    return {
      ok: false,
      problem: makeProblem(
        'PAIN_ANCHOR_MISSING',
        `pain_events:${sample.painId}.created_at`,
        [`dataset:${sample.caseId}`, `pain_events:${sample.painId}`],
        `The pain row ${sample.painId} carries created_at ${row.created_at}, but the frozen sample claims trigger time ${sample.createdAt} — the two instants differ, so the anchor does not point at the recorded trigger event (compared as instants, not strings).`,
        'Re-derive the sample trigger time from the source system; a mismatched instant means the frozen anchor is not the recorded pain event.',
      ),
      row,
    };
  }
  return { ok: true, problem: null, row };
}

function analyzeSession(sample, facts, startExplanation, prefixCompleteness, prefixMissingReferences, logicalSlice) {
  const problems = [];
  const { session, userTurns, assistantTurns, toolCalls } = facts;
  const sessionId = sample.sessionId;
  const userCount = userTurns.length;
  const assistantCount = assistantTurns.length;
  const turnCount = userCount + assistantCount;
  const evidence = [`session:${sessionId}`];

  // All turn-time reasoning uses INSTANTS (isoTimeValue), never string
  // ordering — recorded created_at values may carry different timezone
  // offsets, and string comparison misjudges both the earliest turn and
  // message order (r2 review finding R570). Unparseable timestamps are their
  // own gap finding, never silently skipped.
  const allTurns = [
    ...userTurns.map((t) => ({ row: `user_turns:${t.id}`, at: t.created_at })),
    ...assistantTurns.map((t) => ({ row: `assistant_turns:${t.id}`, at: t.created_at })),
  ];
  const parseableTurns = [];
  const unparseableRows = [];
  for (const turn of allTurns) {
    const ms = typeof turn.at === 'string' ? isoTimeValue(turn.at) : null;
    if (ms === null) {
      unparseableRows.push(turn.row);
    } else {
      parseableTurns.push({ ...turn, ms });
    }
  }
  const earliestTurn = parseableTurns.length > 0
    ? parseableTurns.reduce((a, b) => (a.ms <= b.ms ? a : b))
    : null;
  const earliestTurnAt = earliestTurn !== null ? earliestTurn.at : null;
  const earliestTurnAtMs = earliestTurn !== null ? earliestTurn.ms : null;

  // Retention evidence (CONTRACT §2.4) — POSITIVE proof that earlier TRAJECTORY
  // rows once existed. PRODUCTION SEMANTICS (r2 R600 + r4 review): a non-zero
  // turn_index start is normal numbering (host-user-message-count + 1), and a
  // started_at earlier than the earliest surviving turn is NOT by itself a
  // deletion signal, because NON-TURN session creators exist:
  //   - manual pain ingress (pain-signal-observability.ts) creates the session
  //     at the PAIN's time and leaves a pain_events row at that same instant —
  //     and pain_events is NOT swept by trajectory retention;
  //   - the tool-evidence writer (production-pain-evidence.ts) creates the
  //     session at the tool event's time;
  //   - turn writers create it at the turn's time; later writes only update
  //     updated_at (trajectory.ts upsert), so started_at is the FIRST writer's
  //     instant.
  // Therefore a started_at diff is positive retention evidence ONLY when NO
  // retention-immune non-turn record explains it: if a pain_events row exists
  // for this session at the started_at instant, the start came from that
  // immortal record and proves nothing about vanished turns; if none does,
  // the first writer was itself a sweepable trajectory row (turn or tool
  // call) that no longer exists — positive proof of vanished rows. The
  // evidence still stands ALONE (r3 P1-01): it does not wait for other gap
  // findings. Unparseable or merely-equal started_at is never positive.
  // ── Dimension A (start explanation) + Dimension B (prefix completeness) ──
  // Both are computed by the caller (main) inside its guarded query window:
  // startExplanation ∈ START_EXPLANATIONS, prefixCompleteness ∈ PREFIX_STATES,
  // prefixMissingReferences = the N1 positive-evidence details. See the
  // block comment above collectStartOrigin for the sound-evidence contract.
  const startedAtMs = session && typeof session.started_at === 'string' ? isoTimeValue(session.started_at) : null;
  const earliestTrajectoryRowMs = earliestTrajectoryRowInstantMs(facts);

  const painAtMs = isoTimeValue(sample.createdAt);
  const gapReasons = [];
  // Phase 1.5 (false-PASS face R5): a MISSING sessions row used to be a
  // silent skip — the prefix dimension stayed NOT_APPLICABLE/UNKNOWN and no
  // problem code was emitted, so a snapshot whose sessions table was missing
  // the row could still produce path READY. A dangling session is an
  // OBSERVED input gap (SOURCE_GAP semantics): the trajectory rows exist but
  // the session anchor does not, so session-window reasoning has no anchor.
  // SOURCE_GAP is in BASE_BLOCKING_CODES, so every path is BLOCKED.
  if (session === null) {
    gapReasons.push(`no sessions row exists for ${sessionId} while the trajectory carries ${turnCount} turn(s) and ${toolCalls.length} tool call(s) for it — the session anchor is missing (dangling session), not merely unexplained`);
  }
  if (turnCount === 0) {
    gapReasons.push('session has no user_turns or assistant_turns rows at all');
  }
  if (unparseableRows.length > 0) {
    gapReasons.push(`turn created_at is not a parseable ISO instant (${unparseableRows.slice(0, 5).join(', ')})`);
  }
  if (earliestTurnAtMs !== null && painAtMs !== null && earliestTurnAtMs > painAtMs) {
    gapReasons.push(`earliest surviving turn (${earliestTurnAt}) is later than the pain trigger (${sample.createdAt})`);
  }
  if (turnCount > 0 && (userCount === 0 || assistantCount === 0)) {
    gapReasons.push(userCount === 0
      ? 'session has assistant turns but no user turns (role coverage gap: user input missing)'
      : 'session has user turns but no assistant turns (role coverage gap)');
  }
  // turn_index continuity (user turns): holes without retention evidence
  // are SOURCE_GAP, per the TECH §5.2 table. A contiguous sequence that
  // STARTS above 0 is normal production numbering, not a hole.
  let holeFound = false;
  for (let i = 1; i < userTurns.length; i += 1) {
    if (userTurns[i].turn_index !== userTurns[i - 1].turn_index + 1) {
      holeFound = true;
      break;
    }
  }
  if (holeFound) {
    gapReasons.push(`user_turns.turn_index is not contiguous (${userTurns.map((t) => t.turn_index).join(',')})`);
  }
  // Ordering check (SPEC §5.2 "roles and ordering consistent"): by
  // turn_index the created_at INSTANT sequence must not go backwards —
  // compared as instants, independent of continuity.
  let orderInconsistent = false;
  for (let j = 1; j < userTurns.length; j += 1) {
    const prevMs = isoTimeValue(userTurns[j - 1].created_at);
    const currMs = isoTimeValue(userTurns[j].created_at);
    if (prevMs !== null && currMs !== null && currMs < prevMs) {
      orderInconsistent = true;
      break;
    }
  }
  if (orderInconsistent) {
    gapReasons.push('user_turns created_at is not monotonic in turn_index order (message order inconsistent)');
  }
  const gapObserved = gapReasons.length > 0 ? gapReasons.join('; ') : null;

  // Combination rules (r5, revised r7): the three dimensions decide
  // INDEPENDENTLY.
  //   PROVEN_INCOMPLETE (N1 positive vanished-row evidence) →
  //     SOURCE_RETENTION_EXPIRED — the deleted rows are proven missing and
  //     the production diagnostic reads the WHOLE session (unbounded
  //     listUserTurnsForSession/listAssistantTurns), so the loss genuinely
  //     blocks every trajectory-dependent path. Whether or not other gap
  //     checks also fired.
  //   UNKNOWN prefix (r6 soundness: created_at is not a row identity; bare
  //     recordSession creations are legal) is NOT a path-blocking gap — it is
  //     disclosed on the per-sample record (prefixCompleteness /
  //     prefixCompletenessReason) and drives the sample-level completeness
  //     downgrade, but the production entry reads the rows that exist in this
  //     snapshot, so PATH readiness is judged on the ACTUAL observed inputs
  //     (gapReasons below), never on the unprovable prefix.
  //   Real observed gaps (gapReasons) → SOURCE_GAP (DT-07 unchanged).
  if (prefixCompleteness === 'PROVEN_INCOMPLETE' && logicalSlice) {
    problems.push(makeProblem(
      'SOURCE_GAP',
      `session:${sessionId}`,
      evidence,
      `${prefixCompletenessReasonFor(prefixCompleteness, prefixMissingReferences, logicalSlice)}. ${gapObserved ?? ''}`.trim(),
      'Check the referenced rows against the authorized source and export cutoff. Re-export a complete prefix without adding later turns.',
    ));
  } else if (prefixCompleteness === 'PROVEN_INCOMPLETE') {
    const referenceDetail = prefixMissingReferences.length > 0
      ? prefixMissingReferences.map((m) => `${m.reference} ×${m.count}`).join(', ')
      : null;
    const evidenceLine = referenceDetail !== null
      ? `Surviving retention-immune rows reference turn rows that no longer exist (${referenceDetail}) — the referenced rows were deleted (AUTOINCREMENT rowids are never reused).`
      : `sessions.started_at ${session.started_at} strictly precedes the earliest surviving trajectory row and no non-turn record explains the start — the first writer was a sweepable trajectory row that no longer exists.`;
    problems.push(
      makeProblem(
        'SOURCE_RETENTION_EXPIRED',
        `session:${sessionId}`,
        evidence,
        gapObserved !== null
          ? `Source rows for this session were removed by retention: ${gapObserved}. Positive vanished-row evidence: ${evidenceLine} Earlier rows are no longer recoverable from this snapshot.`
          : `Earlier trajectory rows for this session existed and are no longer in this snapshot, even though the surviving window passes all internal continuity checks. Positive vanished-row evidence: ${evidenceLine} The production diagnostic reads the WHOLE session history, so the surviving rows alone do not represent the input it would construct.`,
        'Recover the full-fidelity turns from the host-native session storage if authorized, or re-snapshot before retention removes rows; do not reconstruct missing rows by inference.',
      ),
    );
  } else if (gapObserved !== null) {
    problems.push(
      makeProblem(
        'SOURCE_GAP',
        `session:${sessionId}`,
        evidence,
        `Trajectory gap without positive retention evidence: ${gapObserved}. Both readings are possible — the rows never existed (normal session boundary, DT-07) or they were removed and no evidence survives to prove it. This probe does NOT claim retention expiry without positive evidence.`,
        'If the pre-pain turns matter for the study, cross-check the host-native session file under an authorized full-fidelity scope before treating the boundary as normal.',
      ),
    );
  }

  // Blob references (TURN_BLOB_MISSING / DIGEST_MISMATCH) + digest cache filled by caller.
  const blobRefs = [];
  for (const turn of [...userTurns, ...assistantTurns]) {
    if (typeof turn.blob_ref === 'string' && turn.blob_ref.length > 0) {
      blobRefs.push({ ref: turn.blob_ref, row: `turns:${turn.id}` });
    }
  }
  // Tool call/return linkage (REFERENCE_UNAVAILABLE): params_json is the call
  // side, result_preview the return side of the same row; an unparsable
  // params_json breaks the pair as usable evidence.
  const brokenToolRows = [];
  for (const call of toolCalls) {
    if (typeof call.params_json !== 'string' || call.params_json.length === 0) {
      brokenToolRows.push({ id: call.id, why: 'params_json empty' });
      continue;
    }
    try {
      JSON.parse(call.params_json);
    } catch {
      brokenToolRows.push({ id: call.id, why: 'params_json is not valid JSON' });
    }
  }
  for (const broken of brokenToolRows) {
    problems.push(
      makeProblem(
        'REFERENCE_UNAVAILABLE',
        `tool_calls.id:${broken.id}`,
        [`session:${sessionId}`, `tool_calls:${broken.id}`],
        `Tool call/return pair cannot be associated for this session: ${broken.why}. The call side of tool evidence row ${broken.id} does not resolve, so the paired result cannot be attributed to a known call.`,
        'Re-derive the tool evidence from the host-native session file under an authorized scope, or exclude this call from tool-dependent analyses.',
      ),
    );
  }

  // 500-char preview truncation form (TOOL_RESULT_PREVIEW_ONLY): detected
  // through the bounded last-501-code-points window. The PRODUCER truncates
  // by UTF-16 code units (JS .length/.slice in after-tool-call-helpers.ts),
  // while SQLite length() counts code points — an astral character (emoji)
  // counts 2 on the producer side but 1 in SQL, so a code-point equality
  // check misses truncated previews containing astral characters (r2 review
  // R695). When preview_cp_len <= 501 the window IS the whole preview, and
  // the JS string length of that window is the exact UTF-16 length; a longer
  // preview cannot be the 500-unit truncation form in any encoding. The body
  // itself is still never fetched or emitted.
  const previewOnlyRows = toolCalls
    .filter((call) => isTruncatedPreviewRow(call) || isKeyPrunedPreviewRow(call))
    .map((call) => call.id);

  return { problems, blobRefs, blobRefCount: blobRefs.length, previewOnlyRows, session, userTurns, assistantTurns, toolCalls };
}

/** True when the row's preview IS the producer's 500-UTF-16-unit truncation
 *  form (497 units + '...'); see analyzeSession for the full encoding
 *  rationale (r2 review R695). Shared by the preview detection and the
 *  tool-return evidence check so the two can never diverge. */
function isTruncatedPreviewRow(call) {
  if (typeof call.preview_window !== 'string' || typeof call.preview_cp_len !== 'number') {
    return false;
  }
  if (call.preview_cp_len > 501) {
    return false; // more than 501 code points ⇒ more than 500 UTF-16 units
  }
  return call.preview_window.length === 500 && call.preview_window.endsWith('...');
}

/** True when the row's preview carries the producer's object-path key-pruning
 *  marker (`"__truncated__": true` — after-tool-call-helpers.ts serializes
 *  objects with >10 keys lossily). The marker PROVES content was dropped even
 *  though the preview is short and has no '...' suffix — such a row is
 *  preview-only, never "a complete return" (r8 review BUG_0002). */
function isKeyPrunedPreviewRow(call) {
  return typeof call.preview_window === 'string' && call.preview_window.includes('"__truncated__"');
}

/** Numeric ISO comparison — string ordering breaks on timezone offsets. */
function isoTimeValue(value) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function analyzeExpectations(sample, expectations) {
  const problems = [];
  const record = isPlainObject(expectations) ? expectations[sample.caseId] : undefined;
  if (record === undefined) {
    problems.push(
      makeProblem(
        'EXPECTATION_UNRESOLVED',
        `expectations:${sample.caseId}`,
        [`dataset:${sample.caseId}`],
        'No expectation record exists for this case (CONTRACT §2.3): what the Owner expected at the time cannot be established, so expectation-dependent research paths stay blocked. Absence of a record is never treated as "no expectations".',
        'Create an expectation record with its basis (EXPLICIT_AT_TIME / LATER_CLARIFICATION / RESEARCH_INFERENCE) and review status; Owner review is required.',
      ),
    );
    return { problems, record: null, dependsOnToolOutput: false, basis: null };
  }
  // resolved defaults to false — fail-closed (undeclared is not resolved).
  if (record.resolved !== true) {
    problems.push(
      makeProblem(
        'EXPECTATION_UNRESOLVED',
        `expectations:${sample.caseId}.resolved`,
        [`expectations:${sample.caseId}`],
        'The expectation record exists but is not resolved (ambiguous, conflicting Owner preferences, or still under review).',
        'Resolve the expectation through the calibration/arbitration path; conflicting Owner preferences stay as separate records and are not flattened by a default.',
      ),
    );
  }
  // P1-03 (r8): EXPLICIT_AT_TIME claims the expectation was already visible
  // at the historical trigger — but the basis declaration itself is a CLAIM,
  // not comparable evidence. Without visibleAt (the CONTRACT-recognized
  // visibility anchor; no equivalent source-location evidence exists in this
  // record form) contemporaneous visibility cannot be verified, so the
  // labeling path fails closed. RESEARCH_INFERENCE records are never
  // auto-upgraded or held to this rule — they declare themselves as research
  // level, not as historical claims. An UNPARSABLE visibleAt never reaches
  // this point: loadExpectations rejects it structurally (exit 1) — the
  // record never gets evaluated at all, which is the stronger fail-closed.
  if (record.basis === 'EXPLICIT_AT_TIME' && typeof record.visibleAt !== 'string') {
    problems.push(
      makeProblem(
        'EXPECTATION_VISIBILITY_UNPROVEN',
        `expectations:${sample.caseId}.visibleAt`,
        [`expectations:${sample.caseId}`, `painEvent:${sample.caseId}.created_at`],
        'Expectation basis is EXPLICIT_AT_TIME but the record carries no visibleAt, so historical visibility at the pain trigger cannot be verified — the basis label is a claim, not evidence (CONTRACT §2.3 "当时可知位置"). A record that cannot prove when it became visible must not be admitted as a contemporaneous expectation.',
        'Supply visibleAt (an instant at or before the pain trigger) or an equivalent CONTRACT-recognized source-location evidence; until then the sample is kept but expectation labeling stays blocked.',
      ),
    );
  }
  // FUTURE_INFORMATION: expectation evidence not yet visible at the decision
  // point (SPEC §5.3 — later clarifications must not judge the historical
  // decision; they may still support learning research). A LATER_CLARIFICATION
  // record without visibleAt cannot prove contemporaneous visibility either —
  // fail-closed rather than guessing (CONTRACT §2.3: later clarifications are
  // explicitly hindsight for historical decisions).
  const triggerAt = isoTimeValue(sample.createdAt);
  if (record.basis === 'LATER_CLARIFICATION' && typeof record.visibleAt !== 'string') {
    problems.push(
      makeProblem(
        'FUTURE_INFORMATION',
        `expectations:${sample.caseId}.visibleAt`,
        [`expectations:${sample.caseId}`, `painEvent:${sample.caseId}.created_at`],
        'Expectation basis is LATER_CLARIFICATION but the record carries no visibleAt, so contemporaneous visibility at the pain trigger cannot be proven. Later clarifications are hindsight by definition (CONTRACT §2.3) and must not judge the historical decision point.',
        'Supply visibleAt to prove when the clarification became visible, or use a basis=EXPLICIT_AT_TIME record that was visible at the trigger time.',
      ),
    );
  } else if (typeof record.visibleAt === 'string') {
    const visibleAt = isoTimeValue(record.visibleAt);
    if (visibleAt !== null && triggerAt !== null && visibleAt > triggerAt) {
      problems.push(
        makeProblem(
          'FUTURE_INFORMATION',
          `expectations:${sample.caseId}.visibleAt`,
          [`expectations:${sample.caseId}`, `painEvent:${sample.caseId}.created_at`],
          `Expectation evidence only becomes visible at ${record.visibleAt}, after the pain trigger at ${sample.createdAt}. Using it to judge the historical decision point would leak future information; it remains valid for learning research (CONTRACT §2.3).`,
          'Keep this expectation out of historical decision-point evaluation inputs; use a basis=EXPLICIT_AT_TIME record that was visible at the trigger time instead.',
        ),
      );
    }
  }
  return { problems, record, dependsOnToolOutput: record.dependsOnToolOutput === true, basis: typeof record.basis === 'string' ? record.basis : null };
}

// ---------------------------------------------------------------------------
// Tool-return evidence (r8 P1-02): an expectation that declares
// dependsOnToolOutput must have a REAL, verifiable tool return to read. The
// tool_calls row carries only result_preview — the producer writes a plain-
// string result there in full when it fits the 500-unit budget, the 497+'...'
// truncation form when it does not, NULL when the call produced no result,
// and a lossily-serialized form for object results (text blocks only for
// content arrays, keys pruned to 10 with a "__truncated__" marker —
// after-tool-call-helpers.ts). Provably-partial forms (truncation suffix,
// key-pruning marker) are preview-only; a non-empty preview without either
// loss marker is the complete readable evidence this snapshot form carries
// (the producer's silent text-only serialization of non-text content blocks
// is NOT detectable from the row and stays a disclosed producer-side
// limitation); NULL/empty or absent rows are NO verifiable return. A tool
// CALL is never treated as a tool OUTPUT, and params_json is the call side,
// never the return side. Only calls that existed at/before the pain trigger
// count as evidence for a HISTORICAL expectation (r8 review BUG_0001): a
// later complete return is future information for the labeling, exactly like
// a late visibleAt. This snapshot form has no CONTRACT-recognized Blob
// recovery path for tool results (tool_calls has no blob_ref column; turn
// blobs cover user/assistant turns only) — if one is ever recognized it must
// be honored here before a return is claimed missing.
// ---------------------------------------------------------------------------
function toolReturnEvidenceProblems(sample, toolCalls, previewOnlyRows, dependsOnToolOutput) {
  if (dependsOnToolOutput !== true) {
    return [];
  }
  const triggerAt = isoTimeValue(sample.createdAt);
  const contemporaneous = toolCalls.filter((call) => {
    const at = isoTimeValue(call.created_at);
    return at !== null && triggerAt !== null && at <= triggerAt; // unparsable timing never serves as evidence (fail-closed)
  });
  const hasCompleteReturn = contemporaneous.some(
    (call) => typeof call.preview_window === 'string'
      && call.preview_window.length > 0
      && !isTruncatedPreviewRow(call)
      && !isKeyPrunedPreviewRow(call),
  );
  if (hasCompleteReturn) {
    return [];
  }
  if (previewOnlyRows.length > 0) {
    // Partial returns exist and are already recorded as
    // TOOL_RESULT_PREVIEW_ONLY (which blocks labeling whenever
    // dependsOnToolOutput) — the more precise code wins, never both.
    return [];
  }
  const noCalls = toolCalls.length === 0;
  const allLate = toolCalls.length > 0 && contemporaneous.length === 0;
  return [
    makeProblem(
      'TOOL_RESULT_MISSING',
      `tool_calls:${sample.sessionId}`,
      [`dataset:${sample.caseId}`, `expectations:${sample.caseId}.dependsOnToolOutput`, `session:${sample.sessionId}`],
      noCalls
        ? 'The expectation record declares dependsOnToolOutput, but the session carries no tool_calls rows at all — there is no tool output for the labeling to read.'
        : allLate
          ? `The expectation record declares dependsOnToolOutput, but every one of the ${toolCalls.length} tool call(s) in this session was made AFTER the pain trigger — a later return is future information for a historical expectation, not the output it depended on.`
          : `The expectation record declares dependsOnToolOutput, but none of the contemporaneous tool call(s) in this session carries a verifiable return (result_preview is NULL/empty on every pre-trigger row). A tool call is not a tool output, and params_json is the call side, never the return side.`,
      'Recover the actual tool return from the host-native session file under an authorized scope (CONTRACT §2.4), or re-mark the expectation as not tool-dependent.',
    ),
  ];
}

/**
 * Per-case authorization verification (CONTRACT §2.1: 范围、用途、有效期和撤回
 * 状态). A grant only counts as valid when ALL of the following hold:
 * status=granted, scope matches what the declared paths need, purpose matches
 * the study purpose of this probe run, and the validity window provably
 * covers the evaluation instant. Withdrawal is checked FIRST and short-
 * circuits: a withdrawn grant never passes regardless of any other field.
 * Any missing/incomplete element degrades the case to AUTHORIZATION_UNVERIFIED
 * — never to a silent full-fidelity grant.
 */
function analyzeAuthorization(sample, authorizations, studyPurpose, evaluatedAtMs, d6Grant) {
  const problems = [];
  const record = isPlainObject(authorizations) ? authorizations[sample.caseId] : undefined;
  if (record === undefined) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}`,
        [`dataset:${sample.caseId}`],
        'No authorization record exists for this case. Without a verifiable grant this sample cannot enter full-fidelity runs (self-declared allowed=true is invalid, CONTRACT §2.1); structural audit may still proceed.',
        'Obtain an Owner authorization record covering this case (scope, purpose, validity window, withdrawal state) before any full-fidelity use.',
      ),
    );
    return { problems, status: 'unverified', scope: null };
  }
  if (record.status === 'withdrawn') {
    // Withdrawal dominates: no other field can rehabilitate it (CONTRACT §3).
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.status`,
        [`authorizations:${sample.caseId}`],
        'Authorization for this case has been WITHDRAWN. Full-fidelity runs are forbidden; the withdrawal is tracked separately and does not silently disappear from older counts (CONTRACT §3).',
        'Stop all uses covered by the withdrawn grant; record a new release/withdrawal entry if any residual structural audit is still permitted.',
      ),
    );
    return { problems, status: 'withdrawn', scope: record.scope ?? null };
  }

  let unverified = false;
  if (record.status === 'expired') {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.status`,
        [`authorizations:${sample.caseId}`],
        'Authorization for this case is explicitly marked expired; a new grant is required before further full-fidelity use.',
        'Renew the authorization record with an explicit validity window.',
      ),
    );
    unverified = true;
  }
  // Purpose must match what THIS run declares it is doing.
  if (record.purpose === undefined) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.purpose`,
        [`authorizations:${sample.caseId}`],
        'The authorization record carries no purpose, so it cannot be verified that this grant covers the study this probe run performs. An incomplete grant is never treated as full fidelity.',
        'Re-issue the authorization record with an explicit purpose (or reuse an existing authorization vocabulary agreed with the Owner).',
      ),
    );
    unverified = true;
  } else if (record.purpose !== studyPurpose) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.purpose`,
        [`authorizations:${sample.caseId}`],
        `The authorization purpose (${record.purpose}) does not match this probe run's declared study purpose (${studyPurpose}); using the grant for a different study is out of scope.`,
        'Either run with --study-purpose matching the granted purpose, or obtain an authorization whose purpose covers this study.',
      ),
    );
    unverified = true;
  }
  // Validity window: both ends must be present and must cover the evaluation
  // instant (instant comparison — string ordering breaks on timezone offsets).
  if (typeof record.effectiveAt !== 'string') {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.effectiveAt`,
        [`authorizations:${sample.caseId}`],
        'The authorization record carries no effectiveAt, so it cannot be proven that the grant had already taken effect at the evaluation time.',
        'Re-issue the authorization record with an explicit effectiveAt instant.',
      ),
    );
    unverified = true;
  }
  if (typeof record.expiresAt !== 'string') {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.expiresAt`,
        [`authorizations:${sample.caseId}`],
        'The authorization record carries no expiresAt, so no validity window can be proven. An open-ended grant is not a verifiable one (CONTRACT §2.1 有效期).',
        'Re-issue the authorization record with an explicit expiresAt instant.',
      ),
    );
    unverified = true;
  }
  const effectiveMs = typeof record.effectiveAt === 'string' ? isoTimeValue(record.effectiveAt) : null;
  const expiresMs = typeof record.expiresAt === 'string' ? isoTimeValue(record.expiresAt) : null;
  if (effectiveMs !== null && evaluatedAtMs < effectiveMs) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.effectiveAt`,
        [`authorizations:${sample.caseId}`],
        `The authorization is NOT YET EFFECTIVE: it starts at ${record.effectiveAt}, after this probe run's evaluation instant.`,
        'Re-run the probe after the authorization has taken effect, or re-issue the grant with an earlier effectiveAt.',
      ),
    );
    unverified = true;
  }
  if (expiresMs !== null && evaluatedAtMs >= expiresMs) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.expiresAt`,
        [`authorizations:${sample.caseId}`],
        `The authorization has EXPIRED: its validity ended at ${record.expiresAt}, before this probe run's evaluation instant.`,
        'Renew the authorization with a new validity window before further full-fidelity use.',
      ),
    );
    unverified = true;
  }
  if (record.scope === 'structure_only') {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.scope`,
        [`authorizations:${sample.caseId}`],
        'The grant covers STRUCTURAL AUDIT ONLY: full-fidelity runs are forbidden for this case. Structural audit and run qualification are reported separately (DT-06); this sample can still be counted in structural statistics.',
        'Request an explicit full-fidelity scope extension from the Owner if run qualification is needed.',
      ),
    );
    // The grant itself is VALID but scope-limited: the authorization STATUS
    // stays 'granted' (scope: structure_only) while the full-fidelity paths
    // are blocked through the problem above — status and scope are reported
    // separately, exactly as DT-06 requires.
  }

  if (unverified) {
    return { problems, status: record.status === 'expired' ? 'expired' : 'unverified', scope: record.scope ?? null };
  }
  // Phase 1.5 (false-PASS face R1.5): a structurally perfect per-case record
  // is still CALLER-SUPPLIED. It becomes verifiable only when it binds to the
  // run's verified dataset-level D6 owner decision (same decisionId, same
  // purpose already enforced above). Without that binding the grant is
  // exactly the self-certifying JSON the CONTRACT refuses — a hand-written
  // {status:"granted"} file must not dissolve AUTHORIZATION_UNVERIFIED.
  if (d6Grant === null) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.decisionId`,
        [`authorizations:${sample.caseId}`],
        'This run carries NO verified dataset-level D6 owner decision, so a caller-supplied per-case record cannot be verified against one. A per-case grant without a bound Owner decision is self-declared, not authorized (CONTRACT §2.1); only structural audit proceeds.',
        'Bind the run to a verified D6 decision (--d6-decision) whose decisionId matches authorizations.<caseId>.decisionId, or keep the sample at structural audit only.',
      ),
    );
    return { problems, status: 'unverified', scope: record.scope ?? null };
  }
  if (record.decisionId !== d6Grant.decisionId) {
    problems.push(
      makeProblem(
        'AUTHORIZATION_UNVERIFIED',
        `authorizations:${sample.caseId}.decisionId`,
        [`authorizations:${sample.caseId}`, `d6-decision:${d6Grant.decisionId}`],
        `The per-case grant cites decisionId ${typeof record.decisionId === 'string' ? record.decisionId : '(none)'}, but this run is bound to D6 decision ${d6Grant.decisionId}. A grant that does not derive from the run's verified Owner decision is unverifiable.`,
        'Re-issue the per-case record citing the decisionId of the D6 decision that actually covers this run.',
      ),
    );
    return { problems, status: 'unverified', scope: record.scope ?? null };
  }
  return { problems, status: 'granted', scope: record.scope };
}

/** Resolve the dataset's structured evidenceRefs against the snapshot. */
function analyzeEvidenceRefs(sample, facts, blobManifest, db, blobsDir, blobHashCache) {
  const problems = [];
  const resolvableKinds = ['session', 'pain', 'blob'];
  for (const ref of sample.evidenceRefs) {
    const separator = ref.indexOf(':');
    if (separator <= 0) {
      continue; // non-structural references (e.g. "owner_reported:cli") are not resolved here
    }
    const kind = ref.slice(0, separator);
    if (!resolvableKinds.includes(kind)) {
      continue; // kinds outside this probe's first version (state.db tasks, files) are not guessed
    }
    const id = ref.slice(separator + 1);
    let resolved = false;
    let reported = false; // this ref already produced its own specific problem
    if (kind === 'session') {
      // Resolve against the SESSION THE REF NAMES — never against the
      // sample's own session facts (a ref to another session must be checked
      // on its own merits).
      const refSession = db
        .prepare('SELECT session_id FROM sessions WHERE session_id = ?')
        .get(id);
      const refTurns = refSession === undefined
        ? db.prepare('SELECT id FROM user_turns WHERE session_id = ? LIMIT 1').get(id)
        : { found: true };
      resolved = refSession !== undefined || refTurns !== undefined;
    } else if (kind === 'pain') {
      if (/^\d+$/.test(id)) {
        const row = db.prepare('SELECT id FROM pain_events WHERE id = ?').get(Number(id));
        resolved = row !== undefined;
      } else {
        resolved = false; // malformed numeric id — structured failure, not a query with garbage
      }
    } else if (kind === 'blob') {
      // P2-3: the manifest listing AND the physical file are not enough —
      // the referenced blob's CONTENT is hashed through the safety-verified
      // read path (P1-3) and compared against the manifest on this evidence
      // path itself, independently of whether any turn references the blob.
      // Phase 1.5: a DB_ONLY snapshot carries no blob store, so a blob
      // reference cannot resolve — reported as its own structured failure,
      // never silently treated as resolvable or as "zero missing".
      if (blobManifest === null) {
        resolved = false;
        problems.push(
          makeProblem(
            'REFERENCE_UNAVAILABLE',
            `evidenceRefs:${sample.caseId}`,
            [`dataset:${sample.caseId}`, ref],
            `Structured evidence reference ${ref} names a blob, but this snapshot is declared DB_ONLY (blob store NOT_CAPTURED) — the reference cannot be resolved in this snapshot form.`,
            'Re-run against a FULL_FIDELITY snapshot containing the referenced blob, or correct the reference.',
          ),
        );
        reported = true;
      } else {
        const manifestEntry = blobManifest.byRef.get(id);
      if (manifestEntry === undefined) {
        resolved = false;
      } else {
        const outcome = readBlobFileSafely(blobsDir, id, blobHashCache);
        if (!outcome.ok) {
          resolved = false;
          reported = true;
          problems.push(
            blobProblem(
              'REFERENCE_UNAVAILABLE',
              `evidenceRefs:${sample.caseId}`,
              [`dataset:${sample.caseId}`, ref],
              id,
              outcome,
              'Restore a regular in-place blob file into the snapshot (links and escapes are refused, never followed), or correct the reference.',
            ),
          );
        } else if (outcome.sha256 !== manifestEntry.sha256) {
          resolved = false;
          reported = true;
          problems.push(
            makeProblem(
              'DIGEST_MISMATCH',
              `evidenceRefs:${sample.caseId}`,
              [`dataset:${sample.caseId}`, ref, `blob-manifest:${id}`],
              `Blob ${id} is referenced as evidence and exists in the snapshot, but its content hash (${outcome.sha256}) does not match the snapshot manifest (${manifestEntry.sha256}); the evidence chain is broken on this reference path.`,
              'Re-take the snapshot or restore the blob bytes; a digest-mismatched blob must not count as valid evidence.',
            ),
          );
        } else {
          resolved = true;
        }
      }
      }
    }
    if (!resolved && !reported) {
      problems.push(
        makeProblem(
          'REFERENCE_UNAVAILABLE',
          `evidenceRefs:${sample.caseId}`,
          [`dataset:${sample.caseId}`, ref],
          `Structured evidence reference ${ref} does not resolve inside this snapshot. The reference is kept as a structured failure, never silently dropped to an empty object (CONTRACT §1.1).`,
          'Restore the referenced record in an authorized re-snapshot, or correct the reference if it was mis-transcribed.',
        ),
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// BEHAVIOR_BRANCH forward environment evidence (PRI-1329)
// ---------------------------------------------------------------------------
const ENVIRONMENT_CAPTURE_SCHEMA = 'pd-environment-snapshot.v1';
const ENVIRONMENT_FACT_COLUMNS = [
  ['host_version', 'hostVersion'], ['runtime_version', 'runtimeVersion'],
  ['agent_config_digest', 'agentConfigDigest'], ['model_config_digest', 'modelConfigDigest'],
  ['repo_commit', 'repoCommit'], ['workspace_state_digest', 'workspaceStateDigest'],
  ['feature_flags_digest', 'featureFlagsDigest'],
];
const ENVIRONMENT_PAYLOAD_KEYS = ['hostKind', ...ENVIRONMENT_FACT_COLUMNS.map(([, key]) => key)].sort();
// Complete v1 environment evidence means every allow-listed fact is present.
// A host that cannot prove repo/workspace provenance produces a truthful NULL,
// and the probe consequently keeps the behavior branch NOT_EVALUATED rather
// than silently redefining completeness.
const REQUIRED_ENVIRONMENT_FACT_COLUMNS = ENVIRONMENT_FACT_COLUMNS.map(([column]) => column);
const ENVIRONMENT_DIGEST_COLUMNS = ['agent_config_digest', 'model_config_digest', 'workspace_state_digest', 'feature_flags_digest'];
const ENVIRONMENT_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function analyzeEnvironmentEvidence(db, sample) {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='environment_snapshots'").get();
  if (table === undefined) {
    return { status: 'legacy_unavailable', impact: 'The snapshot contains no repository/environment capture for the decision point. Historical cases cannot support host behavior branches; this is a declared boundary, not a data defect.', nextAction: 'Use prospective capture for behavior research; do not replay historical pains as behavior claims.' };
  }
  const rows = db.prepare('SELECT * FROM environment_snapshots WHERE session_id IS ? ORDER BY captured_at, id').all(sample.sessionId);
  if (rows.length === 0) {
    return { status: 'legacy_unavailable', impact: 'The snapshot contains no environment capture row for this sample session. Absence of capture remains ENVIRONMENT_UNAVAILABLE; a malformed or partial capture is separately NOT_EVALUATED.', nextAction: 'Capture the environment through the owning host after-tool-call path in a prospective run; do not fabricate the missing row.' };
  }
  const sampleHost = sample.hostKind.trim().toLowerCase();
  const painAtMs = isoTimeValue(sample.createdAt);
  let digestFailure = false; let wrongHost = false; let futureCapture = false; let incomplete = false;
  for (const row of rows) {
    for (const column of ['capture_kind', 'capture_schema_version', 'captured_at', 'payload_json', 'payload_sha256']) {
      if (typeof row[column] !== 'string') structuralFailure('environment_snapshot_invalid_type', `environment_snapshots.${column} must be TEXT`, { rowId: row.id, column });
    }
    for (const column of ['session_id', 'host_kind', ...ENVIRONMENT_FACT_COLUMNS.map(([name]) => name)]) {
      if (row[column] !== null && typeof row[column] !== 'string') structuralFailure('environment_snapshot_invalid_type', `environment_snapshots.${column} must be TEXT or NULL`, { rowId: row.id, column });
    }
    let payload = null;
    try { payload = JSON.parse(row.payload_json); } catch { payload = null; }
    if (!isPlainObject(payload) || JSON.stringify(Object.keys(payload).sort()) !== JSON.stringify(ENVIRONMENT_PAYLOAD_KEYS)) { incomplete = true; continue; }
    for (const key of ENVIRONMENT_PAYLOAD_KEYS) {
      if (payload[key] !== null && typeof payload[key] !== 'string') structuralFailure('environment_snapshot_invalid_type', 'environment payload values must be strings or null', { rowId: row.id, key });
    }
    const digest = createHash('sha256').update(row.payload_json, 'utf8').digest('hex');
    const digestValid = /^[0-9a-f]{64}$/.test(row.payload_sha256) && row.payload_sha256 === digest;
    const consistent = payload.hostKind === (row.host_kind ?? null) && ENVIRONMENT_FACT_COLUMNS.every(([column, key]) => (payload[key] ?? null) === (row[column] ?? null));
    if (!digestValid || !consistent) { digestFailure = true; continue; }
    if (row.capture_kind !== 'after_tool_call' || row.capture_schema_version !== ENVIRONMENT_CAPTURE_SCHEMA || isoTimeValue(row.captured_at) === null) { incomplete = true; continue; }
    const rowHost = typeof row.host_kind === 'string' ? row.host_kind.trim().toLowerCase() : '';
    if (rowHost.length === 0 || rowHost !== sampleHost) { wrongHost = true; continue; }
    const capturedAtMs = isoTimeValue(row.captured_at);
    if (painAtMs !== null && capturedAtMs !== null && capturedAtMs > painAtMs) { futureCapture = true; continue; }
    const missingRequiredFacts = REQUIRED_ENVIRONMENT_FACT_COLUMNS.filter((column) => typeof row[column] !== 'string' || row[column].length === 0);
    const malformedDigestFacts = ENVIRONMENT_DIGEST_COLUMNS.filter((column) => typeof row[column] === 'string' && !ENVIRONMENT_DIGEST_PATTERN.test(row[column]));
    if (missingRequiredFacts.length > 0 || malformedDigestFacts.length > 0) { incomplete = true; continue; }
    // Capture and tool evidence are written in one transaction with the same
    // timestamp. Requiring exactly one same-host tool row at that instant —
    // carrying exact turn/call identity — is the strongest execution-round
    // proof available in the v1 schema. Ambiguity stays incomplete.
    const correlatedToolCalls = db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE session_id IS ? AND host_kind IS ? AND created_at IS ? AND turn_id IS NOT NULL AND tool_use_id IS NOT NULL').get(row.session_id, row.host_kind, row.captured_at).n;
    if (correlatedToolCalls !== 1) { incomplete = true; continue; }
    return { status: 'ready', rowId: row.id, factCount: REQUIRED_ENVIRONMENT_FACT_COLUMNS.length };
  }
  const reason = digestFailure ? 'environment_snapshot_digest_unverified' : wrongHost ? 'environment_snapshot_host_mismatch' : futureCapture ? 'environment_snapshot_after_decision_point' : incomplete ? 'environment_snapshot_incomplete' : 'environment_snapshot_unusable';
  return { status: 'not_evaluated', reason, impact: `Environment evidence exists but cannot be verified as a complete matching capture for this sample (${reason}); the behavior branch is not evaluated.`, nextAction: 'Recapture prospective evidence through the owning host adapter with matching session/host identity and an intact payload digest.' };
}

// ---------------------------------------------------------------------------
// Path readiness (CONTRACT §2.4 table) and completeness (SPEC §5.2)
// ---------------------------------------------------------------------------

/**
 * r8 P2: the prefix reason must MATCH the proven state. PROVEN_INCOMPLETE
 * discloses the positive vanished-row evidence it actually found (sources +
 * counts from the immortal-table dangling references); UNKNOWN states the two
 * things that make it unknown — no first-writer identity anchor AND no
 * positive deletion evidence; PROVEN_COMPLETE stays structurally unreachable
 * (FIRST_WRITER_IDENTITY_PROVENANCE_AVAILABLE = false) and gets no reason.
 */
function prefixCompletenessReasonFor(state, missingReferences, logicalSlice) {
  if (state === 'PROVEN_INCOMPLETE') {
    const total = missingReferences.reduce((sum, m) => sum + m.count, 0);
    const sources = missingReferences.map((m) => `${m.reference}×${m.count}`).join(', ');
    if (logicalSlice) return `Incomplete logical slice: ${total} dangling reference(s) (${sources}). Source deletion is unproven`;
    return `positive vanished-row evidence found: ${total} dangling reference(s) from immortal tables (${sources}) point at trajectory rows that no longer exist`;
  }
  if (state === 'UNKNOWN') {
    return 'no first-writer identity anchor is persisted in the current schema (created_at is a timestamp, not a row identity; bare recordSession creations are legal) and no positive vanished-row evidence was found';
  }
  return null; // PROVEN_COMPLETE — unreachable until producer-side identity anchors exist
}

import { buildTimePointDatabase } from './time-point-workspace.mjs';
import { nativeHostArgs } from './native-lineage.mjs';

function nativeAnchorMatches(db, sample) {
  const event = sample.sample.painEvent;
  if (!nativeHostArgs(event)) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_pain_lineage'").get()) return false;
  const l = event.nativeLineage;
  return Boolean(db.prepare(`SELECT 1 FROM native_pain_lineage n JOIN pain_events p ON p.id=n.pain_id
    AND p.host_kind=n.host AND p.session_id=n.session_id AND p.created_at=n.created_at AND p.canonical_pain_id=n.pain
    WHERE n.pain_id=? AND n.host=? AND n.session_id=? AND n.pain=? AND n.rollout=? AND n.turn=? AND n.key=?`)
    .get(sample.painId,l.host,l.session,l.pain,l.rollout,l.turn,l.key));
}

// Only replay consumes historical tasks/runs; a state-only gap is not
// missing trajectory or environment evidence for the other two paths.
function isReplayStateGap(problem) {
  return problem.code === 'SOURCE_GAP' && problem.fieldOrRef === 'snapshot:state.db';
}

function classifySample(sample, problems, analysis, datasetRedacted, prefixCompleteness, snapshotContext, environmentEvidence) {
  const codes = new Set(problems.map((p) => p.code));
  const hostKind = sample.hostKind;
  // Same normalization as the production ingress decision (ab-lib
  // decideHostArg): trim + lowercase before comparing — the raw value stays
  // untouched in the report (unknown attribution is preserved, never
  // fabricated as openclaw).
  const hostKindNormalized = hostKind.trim().toLowerCase();
  // P1-01 (r8): a SESSION-BOUND sample whose host cannot be expressed as
  // openclaw (unknown/empty/null or an explicit other host) is judged per
  // path — PIPELINE_REPLAY is BLOCKED by the structured
  // INGRESS_HOST_UNRESOLVABLE problem exactly like the production ingress
  // (decideHostArg returns failClosed before any CLI invocation), while the
  // labeling/behavior paths are judged on their own evidence. Only a
  // session-LESS sample with an explicit non-openclaw host remains
  // NOT_EVALUATED (TECH §5.2 scope — no ingress host attribution involved).
  const unsupportedHost = sample.sessionId.length === 0 && hostKindNormalized.length > 0 && hostKindNormalized !== 'openclaw';

  // Completeness (r7: DECOUPLED from path readiness) is the sample-level
  // evidence verdict: the historical prefix dimension contributes directly —
  // PROVEN_COMPLETE is currently unreachable (no first-writer identity
  // anchor), so every sample is honestly INCOMPLETE until producer-side
  // provenance exists — while path readiness is judged per path on that
  // path's ACTUAL input evidence. A path can be READY while the sample is
  // INCOMPLETE; neither verdict is derived from the other. Phase 1.5 adds
  // two more evidence-level contributors:
  //  * preview-only / missing tool outputs are incomplete evidence even when
  //    no expectation declares a tool dependency (false-PASS face R6: the
  //    paths stay as CONTRACT §2.4 defines them — TOOL_RESULT_* never blocks
  //    PIPELINE_REPLAY — but the sample-level completeness verdict must say
  //    INCOMPLETE, and the run reports a limitation naming it);
  //  * a DB_ONLY snapshot cannot verify blob-backed evidence, so samples
  //    that reference blobs are INCOMPLETE for that reason too.
  const expectationEvidenceGapped = analysis.dependsOnToolOutput === true
    && (codes.has('TOOL_RESULT_PREVIEW_ONLY') || codes.has('TOOL_RESULT_MISSING'));
  const previewEvidenceGapped = codes.has('TOOL_RESULT_PREVIEW_ONLY') || codes.has('TOOL_RESULT_MISSING');
  const blobEvidenceUnverifiable = snapshotContext !== null
    && snapshotContext.fidelityMode === 'DB_ONLY'
    && analysis.blobRefCount > 0;
  // Review (CodeRabbit major, round 1): a declared-FULL_FIDELITY snapshot
  // with BROKEN payloads is a dataset-level integrity failure — samples that
  // do not themselves reference the broken blob would otherwise keep READY
  // verdicts while the run reports integrityStatus=FAIL. Every path is
  // blocked for every sample; the run-level reason stays in
  // snapshot.blobPayloadIntegrity + limitations.
  const snapshotIntegrityDown = snapshotContext !== null && snapshotContext.payloadIntegrityFailed === true;
  const completeness = (prefixCompleteness !== 'PROVEN_COMPLETE'
    || [...COMPLETENESS_BLOCKING_CODES].some((code) => codes.has(code))
    || expectationEvidenceGapped
    || previewEvidenceGapped
    || blobEvidenceUnverifiable)
    ? 'INCOMPLETE'
    : 'COMPLETE_FOR_ANALYSIS';

  const pathReadiness = {};
  const pathBlockers = {};
  const executable = {};
  if (datasetRedacted || unsupportedHost) {
    // NOT_EVALUATED is never READY (CONTRACT §2.4). Redacted public copies
    // cannot support full-fidelity qualification (SPEC §6.3); session-less
    // non-OpenClaw hosts are outside this probe's first version (TECH §5.2).
    const reason = datasetRedacted
      ? 'dataset_is_redacted_public_copy_structural_audit_only'
      : `unsupported_host_kind:${hostKind}`;
    for (const p of PATHS) {
      pathReadiness[p] = 'NOT_EVALUATED';
      pathBlockers[p] = [];
      executable[p] = false;
    }
    return { pathReadiness, pathBlockers, executable, completeness, notEvaluatedReason: reason };
  }
  // Phase 1.5 (SPEC §R2 5.2.2): in a DB_ONLY snapshot, samples whose
  // evidence references blobs cannot have that evidence dimension evaluated
  // at all. The paths return NOT_EVALUATED with a concrete reason — never a
  // READY that silently assumes "zero missing blobs", and never an upgrade
  // of DB_ONLY into FULL_FIDELITY. Samples with NO blob references keep
  // their full structural evaluation: their evidence does not depend on the
  // absent blob store.
  if (blobEvidenceUnverifiable) {
    for (const p of PATHS) {
      pathReadiness[p] = 'NOT_EVALUATED';
      pathBlockers[p] = [];
      executable[p] = false;
    }
    return { pathReadiness, pathBlockers, executable, completeness, notEvaluatedReason: 'blob_store_not_captured_db_only_snapshot' };
  }
  // PD Phase 1.5 (review round 2): a dataset-level integrity failure is
  // applied AFTER the per-path sample rules so pathBlockers keep their
  // per-path reasons — the researchers still see WHAT each path is missing
  // beyond the broken snapshot; only readiness/executable are overridden.
  // (The early-return version erased sample-specific blockers.)

  const nonReplayCodes = new Set(problems.filter(p => !isReplayStateGap(p)).map(p => p.code));
  const blockersFor = (blocking, evidence = codes) => blocking.filter(code => evidence.has(code));

  // PIPELINE_REPLAY: the snapshot must contain everything the production
  // entry would read — the UNBOUNDED session turn lists
  // (listUserTurnsForSession / listAssistantTurns) plus any correction-
  // evidence blobs they reference — AND the ingress must be expressible on
  // the real CLI: a session-bound sample with an unresolvable host gets
  // INGRESS_HOST_UNRESOLVABLE here (fail-closed, same semantics as
  // buildIngressArgs/decideHostArg). SOURCE_GAP still means an OBSERVED
  // input gap (role gap, hole, order break, empty window, post-trigger
  // start) — the historical prefix UNKNOWN does NOT emit it (r7).
  // TOOL_RESULT_PREVIEW_ONLY / TOOL_RESULT_MISSING do NOT block replay (the
  // production entry reads the same evidence the probe sees).
  const pipelineBlocking = [...BASE_BLOCKING_CODES, 'INGRESS_HOST_UNRESOLVABLE'];
  pathReadiness.PIPELINE_REPLAY = blockersFor(pipelineBlocking).length > 0 ? 'BLOCKED' : 'READY';
  pathBlockers.PIPELINE_REPLAY = blockersFor(pipelineBlocking);

  // EXPECTATION_LABELING: expectation-related turns and tool outputs must be
  // fully readable; a preview-only or absent tool return blocks when the
  // expectation evidence depends on tool output (CONTRACT §2.4). Judged
  // independently of PIPELINE_REPLAY's verdict — an ingress-host block never
  // reaches this list.
  const expectationBlocking = [...EXPECTATION_BLOCKING_CODES];
  if (analysis.dependsOnToolOutput && codes.has('TOOL_RESULT_PREVIEW_ONLY')) {
    expectationBlocking.push('TOOL_RESULT_PREVIEW_ONLY');
  }
  if (analysis.dependsOnToolOutput && codes.has('TOOL_RESULT_MISSING')) {
    expectationBlocking.push('TOOL_RESULT_MISSING');
  }
  pathReadiness.EXPECTATION_LABELING = blockersFor(expectationBlocking, nonReplayCodes).length > 0 ? 'BLOCKED' : 'READY';
  pathBlockers.EXPECTATION_LABELING = blockersFor(expectationBlocking, nonReplayCodes);

  // BEHAVIOR_BRANCH: legacy snapshots without an environment table keep the
  // historical ENVIRONMENT_UNAVAILABLE/BLOCKED boundary. Forward-shape rows
  // are evaluated only when session/host/capture identity and payload digest
  // verify; missing or unverifiable forward evidence is NOT_EVALUATED.
  if (environmentEvidence.status === 'not_evaluated') {
    pathReadiness.BEHAVIOR_BRANCH = 'NOT_EVALUATED';
    pathBlockers.BEHAVIOR_BRANCH = ['ENVIRONMENT_UNAVAILABLE'];
  } else {
    const behaviorBlocking = environmentEvidence.status === 'legacy_unavailable'
      ? [...BASE_BLOCKING_CODES, 'ENVIRONMENT_UNAVAILABLE']
      : [...BASE_BLOCKING_CODES];
    pathReadiness.BEHAVIOR_BRANCH = blockersFor(behaviorBlocking, nonReplayCodes).length > 0 ? 'BLOCKED' : 'READY';
    pathBlockers.BEHAVIOR_BRANCH = blockersFor(behaviorBlocking, nonReplayCodes);
  }

  if (snapshotIntegrityDown) {
    for (const p of PATHS) {
      pathReadiness[p] = 'BLOCKED';
      executable[p] = false;
      // pathBlockers[p] keeps whatever sample-specific codes this path's own
      // rules produced above (EXPECTATION_UNRESOLVED, INGRESS_HOST_…, …) so
      // fixing the snapshot still leaves an accurate per-path to-do list.
    }
    return { pathReadiness, pathBlockers, executable, completeness, datasetIntegrityFailure: true };
  }

  // SPEC §5.2 separates the capability labels: EXECUTABLE_FOR_DECLARED_PATH
  // means everything THAT path needs is in place; completeness stays the
  // independent sample-level evidence verdict (which includes the unproven
  // historical prefix). Reporting one never substitutes for the other.
  for (const p of PATHS) {
    executable[p] = pathReadiness[p] === 'READY';
  }
  return { pathReadiness, pathBlockers, executable, completeness };
}

// ---------------------------------------------------------------------------
// Source groups (CONTRACT §3)
// ---------------------------------------------------------------------------

function groupIdForSession(sessionId) {
  return `sg-${createHash('sha256').update(`session:${sessionId}`, 'utf8').digest('hex').slice(0, 12)}`;
}

function groupIdForCase(caseId) {
  return `sg-${createHash('sha256').update(`case:${caseId}`, 'utf8').digest('hex').slice(0, 12)}`;
}

function buildSourceGroups(dataset, crossSessionReview) {
  // Mechanical rule: every pain of the same session_id lands in ONE group
  // (CONTRACT §3 minimum rule). Cases without a session anchor still need a
  // complete mapping — they get their own per-case group with an explicit
  // no-session rationale, never a silent default of "one case one group".
  const caseToGroup = {};
  const sessionMembers = new Map(); // sessionId -> [caseId]
  for (const sample of dataset.samples) {
    if (sample.sessionId.length > 0) {
      const groupId = groupIdForSession(sample.sessionId);
      caseToGroup[sample.caseId] = groupId;
      if (!sessionMembers.has(sample.sessionId)) {
        sessionMembers.set(sample.sessionId, []);
      }
      sessionMembers.get(sample.sessionId).push(sample.caseId);
    } else {
      caseToGroup[sample.caseId] = groupIdForCase(sample.caseId);
    }
  }

  const rationales = {};
  const mergeRecords = [];
  for (const [sessionId, caseIds] of sessionMembers) {
    const groupId = caseToGroup[caseIds[0]];
    rationales[groupId] = `mechanical: same session_id (session:${sessionId}) across ${caseIds.length} case(s)`;
  }
  for (const sample of dataset.samples) {
    if (sample.sessionId.length === 0) {
      const groupId = caseToGroup[sample.caseId];
      rationales[groupId] = 'mechanical: no session anchor on the pain event; single-case group (PAIN_ANCHOR_MISSING reported separately)';
    }
  }

  // Cross-session merges: only with an auditable human basis (CONTRACT §3).
  // Sessions named by an approved merge collapse into the lexicographically
  // smallest member group id; merged rationale cites the review record.
  if (crossSessionReview) {
    for (const merge of crossSessionReview.merges) {
      const groupIds = merge.sessionIds.map((s) => groupIdForSession(s));
      const target = groupIds.slice().sort()[0];
      for (const sessionId of merge.sessionIds) {
        for (const caseId of sessionMembers.get(sessionId) ?? []) {
          caseToGroup[caseId] = target;
        }
      }
      rationales[target] = `cross-session merge approved by ${merge.approvedBy}: ${merge.basis}`;
      mergeRecords.push({
        members: [...new Set(groupIds)].sort(),
        sessionIds: [...merge.sessionIds].sort(),
        resolvedGroupId: target,
        basis: merge.basis,
        approvedBy: merge.approvedBy,
      });
    }
    // Groups fully absorbed by a merge lose their standalone rationale entry.
    const activeGroups = new Set(Object.values(caseToGroup));
    for (const groupId of [...Object.keys(rationales)]) {
      if (!activeGroups.has(groupId)) {
        delete rationales[groupId];
      }
    }
  }

  const sessionIndex = {};
  for (const sample of dataset.samples) {
    sessionIndex[sample.caseId] = sample.sessionId;
  }
  const digest = sourceGroupsDigestOf(caseToGroup, rationales);
  return {
    schema: SOURCE_GROUPS_SCHEMA,
    datasetSha256: dataset.sha256,
    groups: caseToGroup,
    rationales,
    sessionIndex,
    crossSessionMerges: mergeRecords,
    digest,
  };
}

/**
 * Validate a source-groups payload against the dataset (CONTRACT §3).
 * Any incompleteness yields INVALID_PLAN reasons — the scoring entry must be
 * blocked, never defaulted to one-group-per-case.
 */
function validateSourceGroups(parsed, dataset, label) {
  const reasons = [];
  if (!isPlainObject(parsed)) {
    return [{ code: 'SOURCE_GROUP_STRUCTURE', message: `${label}: root must be an object` }];
  }
  if (parsed.schema !== SOURCE_GROUPS_SCHEMA) {
    reasons.push({ code: 'SOURCE_GROUP_SCHEMA', message: `${label}: schema must be ${SOURCE_GROUPS_SCHEMA}` });
  }
  // The mapping is bound to the dataset it was computed from (CONTRACT §3:
  // the mapping ships WITH the dataset release). The binding is MANDATORY:
  // missing, null, empty, malformed, or mismatched all reject (P2-1) — a file
  // without a verifiable dataset binding could silently migrate across frozen
  // dataset versions. Digest normalization semantics unchanged.
  const declaredDatasetSha256 = parsed.datasetSha256;
  if (typeof declaredDatasetSha256 !== 'string' || declaredDatasetSha256.length === 0) {
    reasons.push({
      code: 'DATASET_SHA256_MISSING',
      message: `${label}: datasetSha256 must be present — a source-groups mapping without a dataset binding cannot prove which frozen release it belongs to`,
      declared: declaredDatasetSha256 === undefined ? null : declaredDatasetSha256,
    });
  } else if (!/^[0-9a-f]{64}$/.test(declaredDatasetSha256)) {
    reasons.push({
      code: 'DATASET_SHA256_FORMAT',
      message: `${label}: datasetSha256 must be a 64-character lowercase hex SHA-256 digest`,
      declared: declaredDatasetSha256.slice(0, 64),
    });
  } else if (declaredDatasetSha256 !== dataset.sha256) {
    reasons.push({
      code: 'DATASET_SHA256_MISMATCH',
      message: `${label}: datasetSha256 does not match the dataset being probed — this source-groups file belongs to a different frozen dataset version`,
      declared: declaredDatasetSha256,
      actual: dataset.sha256,
    });
  }
  const groups = parsed.groups;
  if (!isPlainObject(groups)) {
    return [...reasons, { code: 'SOURCE_GROUP_STRUCTURE', message: `${label}: groups must be a caseId -> sourceGroupId object` }];
  }
  const caseIds = dataset.samples.map((s) => s.caseId);
  const unmapped = caseIds.filter((id) => !nonEmptyString(groups[id]));
  if (unmapped.length > 0) {
    reasons.push({
      code: 'CASE_UNMAPPED',
      message: `${label}: cases without a source-group mapping (CONTRACT §3: incomplete mapping is INVALID_PLAN, never one-case-one-group by default)`,
      caseIds: unmapped.slice(0, 20),
    });
  }
  const known = new Set(caseIds);
  const unknown = Object.keys(groups).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    reasons.push({ code: 'UNKNOWN_CASE', message: `${label}: groups reference caseIds not in the dataset`, caseIds: unknown.slice(0, 20) });
  }

  // Same session must map to one group (mechanical recomputation).
  const sessionToGroup = new Map();
  for (const sample of dataset.samples) {
    if (sample.sessionId.length === 0) {
      continue;
    }
    const groupId = groups[sample.caseId];
    if (!nonEmptyString(groupId)) {
      continue; // already reported as unmapped
    }
    const existing = sessionToGroup.get(sample.sessionId);
    if (existing === undefined) {
      sessionToGroup.set(sample.sessionId, groupId);
    } else if (existing !== groupId) {
      reasons.push({
        code: 'SESSION_SPLIT_ACROSS_GROUPS',
        message: `${label}: session ${sample.sessionId} maps to both ${existing} and ${groupId}`,
        sessionId: sample.sessionId,
      });
    }
  }

  // Every group needs a non-empty rationale; cross-session groups need an
  // auditable merge basis.
  const rationales = isPlainObject(parsed.rationales) ? parsed.rationales : {};
  const merges = Array.isArray(parsed.crossSessionMerges) ? parsed.crossSessionMerges : [];
  const groupToSessions = new Map();
  for (const sample of dataset.samples) {
    const groupId = groups[sample.caseId];
    if (!nonEmptyString(groupId)) {
      continue;
    }
    if (!groupToSessions.has(groupId)) {
      groupToSessions.set(groupId, new Set());
    }
    if (sample.sessionId.length > 0) {
      groupToSessions.get(groupId).add(sample.sessionId);
    }
  }
  for (const [groupId, sessions] of groupToSessions) {
    if (!nonEmptyString(rationales[groupId])) {
      reasons.push({ code: 'GROUP_WITHOUT_RATIONALE', message: `${label}: group ${groupId} has no grouping rationale`, groupId });
    }
    if (sessions.size > 1) {
      // A cross-session group must be covered by a merge record whose
      // sessionIds span every session of the group, carrying a non-empty
      // human basis and approver (CONTRACT §3).
      const covered = merges.find((m) => {
        if (!isPlainObject(m) || !Array.isArray(m.sessionIds)) {
          return false;
        }
        const mergeSessions = new Set(m.sessionIds.filter((s) => typeof s === 'string'));
        return mergeSessions.size >= sessions.size && [...sessions].every((s) => mergeSessions.has(s));
      });
      const basisOk = covered !== undefined && nonEmptyString(covered.basis) && nonEmptyString(covered.approvedBy);
      if (!basisOk) {
        reasons.push({
          code: 'CROSS_SESSION_MERGE_WITHOUT_BASIS',
          message: `${label}: group ${groupId} spans ${sessions.size} sessions without an auditable human merge basis (CONTRACT §3: no automatic cross-session merging)`,
          groupId,
          sessionIds: [...sessions].sort(),
        });
      }
    }
  }

  // Digest must match the recomputed canonical value (same algorithm as the
  // T4 consumer's sourceGroupsDigest binding).
  if (nonEmptyString(parsed.digest)) {
    let recomputed = null;
    try {
      recomputed = sourceGroupsDigestOf(groups, rationales);
    } catch {
      recomputed = null;
    }
    if (recomputed === null || recomputed !== parsed.digest) {
      reasons.push({ code: 'SOURCE_GROUPS_DIGEST_MISMATCH', message: `${label}: digest does not match the recomputed canonical value`, declared: parsed.digest });
    }
  } else {
    reasons.push({ code: 'SOURCE_GROUPS_DIGEST_MISSING', message: `${label}: digest is missing` });
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Remediation queue (Stage D) — auditable, never deletion
// ---------------------------------------------------------------------------

const REMEDIATION_POLICY = {
  SOURCE_GAP: { missingEvidenceType: 'trajectory_rows', remediable: true, requiresOwnerDecision: false },
  SOURCE_RETENTION_EXPIRED: { missingEvidenceType: 'trajectory_rows_retention_deleted', remediable: false, requiresOwnerDecision: false },
  TURN_BLOB_MISSING: { missingEvidenceType: 'blob_file', remediable: true, requiresOwnerDecision: false },
  DIGEST_MISMATCH: { missingEvidenceType: 'blob_integrity', remediable: true, requiresOwnerDecision: false },
  TOOL_RESULT_PREVIEW_ONLY: { missingEvidenceType: 'full_tool_output', remediable: true, requiresOwnerDecision: false },
  PAIN_ANCHOR_MISSING: { missingEvidenceType: 'pain_anchor', remediable: false, requiresOwnerDecision: false },
  EXPECTATION_UNRESOLVED: { missingEvidenceType: 'expectation_record', remediable: true, requiresOwnerDecision: true },
  AUTHORIZATION_UNVERIFIED: { missingEvidenceType: 'authorization_record', remediable: true, requiresOwnerDecision: true },
  REFERENCE_UNAVAILABLE: { missingEvidenceType: 'referenced_record', remediable: true, requiresOwnerDecision: false },
  FUTURE_INFORMATION: { missingEvidenceType: 'contemporaneous_expectation', remediable: true, requiresOwnerDecision: true },
  ENVIRONMENT_UNAVAILABLE: { missingEvidenceType: 'environment_snapshot', remediable: false, requiresOwnerDecision: false },
  INGRESS_HOST_UNRESOLVABLE: { missingEvidenceType: 'session_host_binding', remediable: true, requiresOwnerDecision: true },
  TOOL_RESULT_MISSING: { missingEvidenceType: 'tool_return_output', remediable: true, requiresOwnerDecision: false },
  EXPECTATION_VISIBILITY_UNPROVEN: { missingEvidenceType: 'expectation_visibility_evidence', remediable: true, requiresOwnerDecision: true },
};

function affectedPathsFor(code, dependsOnToolOutput) {
  if (code === 'TOOL_RESULT_PREVIEW_ONLY' || code === 'TOOL_RESULT_MISSING') {
    return dependsOnToolOutput ? ['EXPECTATION_LABELING'] : [];
  }
  if (code === 'ENVIRONMENT_UNAVAILABLE') {
    return ['BEHAVIOR_BRANCH'];
  }
  if (code === 'INGRESS_HOST_UNRESOLVABLE') {
    return ['PIPELINE_REPLAY'];
  }
  if (code === 'EXPECTATION_UNRESOLVED' || code === 'FUTURE_INFORMATION' || code === 'EXPECTATION_VISIBILITY_UNPROVEN') {
    return ['EXPECTATION_LABELING'];
  }
  return ['PIPELINE_REPLAY', 'EXPECTATION_LABELING', 'BEHAVIOR_BRANCH'];
}

function buildRemediationQueue(perSample) {
  const queue = [];
  for (const entry of perSample) {
    for (const problem of entry.problems) {
      const policy = REMEDIATION_POLICY[problem.code] ?? {
        missingEvidenceType: 'unknown',
        remediable: false,
        requiresOwnerDecision: true,
      };
      queue.push({
        caseId: entry.caseId,
        problemCode: problem.code,
        missingEvidenceType: isReplayStateGap(problem) ? 'historical_state' : policy.missingEvidenceType,
        affectedPaths: isReplayStateGap(problem) ? ['PIPELINE_REPLAY'] : affectedPathsFor(problem.code, entry.expectationDependsOnToolOutput),
        nextAction: problem.nextAction,
        authorizationStatus: entry.authorizationStatus,
        remediable: policy.remediable,
        requiresOwnerDecision: policy.requiresOwnerDecision,
      });
    }
  }
  return queue;
}

// ---------------------------------------------------------------------------
// Safe blob reading (P1-3): lstat → symlink rejection → realpath boundary →
// no-follow open → fd identity re-verification → read/hash via the fd.
// ---------------------------------------------------------------------------
import { constants as FS_CONSTANTS } from 'node:fs';
// O_NOFOLLOW / O_NONBLOCK are POSIX-only (same discipline as the reference
// readRegularFileNoFollow in scripts/dev/lib/residue-delete.mjs); on Windows
// the flags are 0 and the junction/symlink/special-file refusals come from
// the open-then-verify steps instead.
const O_NOFOLLOW = process.platform === 'win32' ? 0 : (FS_CONSTANTS.O_NOFOLLOW ?? 0);
const O_NONBLOCK = process.platform === 'win32' ? 0 : (FS_CONSTANTS.O_NONBLOCK ?? 0);
const O_RDONLY = FS_CONSTANTS.O_RDONLY ?? 0;

/**
 * Outcome shape of a safety-verified blob read (plain JS union, documented):
 *   { ok: true, sha256 }
 *   { ok: false, reason: 'missing'|'symlink'|'not_regular_file'|'unsafe_ref'
 *                     |'outside_root'|'identity_changed'|'unreadable', detail }
 * Every unsafe shape has its own structured reason; an unreadable state never
 * silently reads as "missing".
 */

function isWithinDir(rootReal, candidateReal) {
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const r = norm(rootReal);
  const c = norm(candidateReal);
  return c === r || c.startsWith(`${r}${path.sep}`);
}

function isEnoentError(error) {
  return isPlainObject(error) && Object.hasOwn(error, 'code') && error.code === 'ENOENT';
}

/**
 * Hash a blob file inside the snapshot's blobs dir with full symlink/escape
 * protection (P1-3):
 *   1. the ref must be a plain file name (defense in depth — the manifest
 *      loader already rejects separators, but turn blob_refs come straight
 *      from untrusted DB rows);
 *   2. lstat: ENOENT → missing; a symlink of ANY target (inside or outside
 *      the snapshot) is refused without following it; anything that is not a
 *      regular file is refused;
 *   3. realpath both the file and the blobs dir and enforce the canonical
 *      directory boundary — a link whose target resolves elsewhere (or a
 *      refs-escape via any means) cannot pass;
 *   4. open with O_NOFOLLOW where the platform supports it (POSIX); on
 *      Windows the lstat+realpath checks carry the guarantee;
 *   5. fstat on the OPEN fd must re-confirm regular file AND the same dev/ino
 *      identity the lstat observed (TOCTOU guard between check and open);
 *   6. hash the content through the fd.
 * Results are cached per ref (outcomes, including failures) so the turn check
 * and the evidenceRef check share one read of each blob.
 */
function readBlobFileSafely(blobsDir, ref, cache) {
  const cached = cache.get(ref);
  if (cached !== undefined) {
    return cached;
  }
  const outcome = (() => {
    if (!/^[^\\/]+$/.test(ref) || ref === '.' || ref === '..') {
      return { ok: false, reason: 'unsafe_ref', detail: `blob ref ${JSON.stringify(ref.slice(0, 40))} is not a plain file name` };
    }
    const blobPath = path.join(blobsDir, ref);
    // OPEN FIRST (CodeQL js/file-system-race — same single-fd resolution as
    // the PRI-1138 precedent), with the residue-delete.mjs
    // readRegularFileNoFollow flag discipline: O_NONBLOCK on POSIX so a FIFO
    // (or any special file without a writer) fails open() fast instead of
    // blocking the probe forever — O_NONBLOCK only makes the OPEN
    // non-blocking, the type decision still comes exclusively from fstat
    // (r3 P1-02). Windows takes no O_NONBLOCK/O_NOFOLLOW (neither flag
    // exists meaningfully there); junction/symlink refusal there comes from
    // the open-then-verify steps below, unchanged.
    //  1. open — POSIX O_NOFOLLOW refuses a final-component symlink
    //     atomically (ELOOP); ENOENT classifies as missing.
    let fd;
    try {
      fd = openSync(blobPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/ELOOP|too many symbolic link/i.test(message)) {
        return { ok: false, reason: 'symlink', detail: `blob ${ref} is (or was swapped for) a symbolic link; links are never followed` };
      }
      if (isEnoentError(error)) {
        return { ok: false, reason: 'missing', detail: `blob file ${ref} is absent from the snapshot blobs/ dir` };
      }
      return { ok: false, reason: 'unreadable', detail: `blob ${ref} could not be opened: ${message.slice(0, 120)}` };
    }
    // fd is allocated — every path below (fstat, verification, refusal
    // returns, hashing, unexpected throws) is inside ONE finally-managed
    // region so the descriptor is closed exactly once and no failure mode
    // can leak it (r3 P2-01).
    try {
      //  2. the opened object must be a regular file (O_RDONLY opens a
      //     directory successfully on Linux and a writer-less FIFO
      //     immediately with O_NONBLOCK — the fstat check refuses both).
      const fdst = fstatSync(fd);
      if (!fdst.isFile()) {
        return { ok: false, reason: 'not_regular_file', detail: `blob ${ref} is not a regular file at open time` };
      }
      //  3. link detector on the path (Windows junctions surface here; POSIX
      //     already refused them at open). A link present at open time makes
      //     this refuse; a link removed between open and now is caught by the
      //     identity binding below instead.
      let lst;
      try {
        lst = lstatSync(blobPath);
      } catch (error) {
        if (isEnoentError(error)) {
          return { ok: false, reason: 'missing', detail: `blob file ${ref} disappeared between open and link check` };
        }
        return { ok: false, reason: 'unreadable', detail: `blob ${ref} could not be lstat'ed: ${String(error?.message ?? error).slice(0, 120)}` };
      }
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: 'symlink', detail: `blob ${ref} is a symbolic link; link targets are never followed, even when they point inside the snapshot` };
      }
      //  4. bind the opened object to a verified location: resolve the path's
      //     real location, stat THAT location, and require its identity to be
      //     the descriptor's. If the path changed under us at any point, the
      //     resolved identity no longer matches the opened one and the read
      //     is refused BEFORE any content is consumed.
      let blobReal;
      try {
        blobReal = realpathSync(blobPath);
      } catch (error) {
        if (isEnoentError(error)) {
          return { ok: false, reason: 'missing', detail: `blob file ${ref} disappeared before its real path could be resolved` };
        }
        return { ok: false, reason: 'unreadable', detail: `blob ${ref} real path could not be resolved: ${String(error?.message ?? error).slice(0, 120)}` };
      }
      let blobsReal;
      try {
        blobsReal = realpathSync(blobsDir);
      } catch (error) {
        if (isEnoentError(error)) {
          return { ok: false, reason: 'missing', detail: 'the snapshot blobs/ directory does not exist' };
        }
        return { ok: false, reason: 'unreadable', detail: `blobs dir could not be resolved: ${String(error?.message ?? error).slice(0, 120)}` };
      }
      let realst;
      try {
        realst = statSync(blobReal);
      } catch {
        return { ok: false, reason: 'unreadable', detail: `blob ${ref} resolved location could not be stat'ed` };
      }
      if (realst.dev !== fdst.dev || realst.ino !== fdst.ino) {
        return { ok: false, reason: 'identity_changed', detail: `blob ${ref} changed identity between open and location binding (dev/ino mismatch); refusing to read a swapped file` };
      }
      //  5. canonical directory boundary on the RESOLVED location — a link
      //     (or any reparse indirection) whose target resolves outside the
      //     snapshot blobs/ dir cannot pass, and the opened object is proven
      //     to be the verified in-place file.
      if (!isWithinDir(blobsReal, blobReal)) {
        return { ok: false, reason: 'outside_root', detail: `blob ${ref} resolves outside the snapshot blobs/ dir; the path is refused without reading any bytes` };
      }
      //  6. hash the content through the descriptor.
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(128 * 1024);
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read === 0) break;
        hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
      }
      return { ok: true, sha256: hash.digest('hex') };
    } catch (error) {
      // Unexpected internal failure (fstat/read/identity plumbing) — a
      // structured refusal, never a raw stack through the CLI, with the fd
      // still closed by the finally below.
      return { ok: false, reason: 'unreadable', detail: `blob ${ref} could not be verified/read: ${String(error?.message ?? error).slice(0, 120)}` };
    } finally {
      try { closeSync(fd); } catch { /* the one and only close for this fd */ }
    }
  })();
  cache.set(ref, outcome);
  return outcome;
}

const BLOB_FAILURE_IMPACTS = {
  missing: 'the blob file is absent from the snapshot',
  symlink: 'the blob path is a symbolic link, which this probe refuses to follow (path-escape protection)',
  not_regular_file: 'the blob path is not a regular file',
  unsafe_ref: 'the blob ref is not a plain file name and is refused before any path resolution',
  outside_root: 'the blob path resolves outside the snapshot blobs/ directory and is refused without reading any bytes',
  identity_changed: 'the blob file changed identity between safety check and open, so it was refused',
  unreadable: 'the blob file could not be read',
};

function blobProblem(code, fieldOrRef, evidenceRefs, ref, outcome, nextAction) {
  return makeProblem(
    code,
    fieldOrRef,
    evidenceRefs,
    `Blob ${ref} cannot be used as evidence: ${BLOB_FAILURE_IMPACTS[outcome.reason] ?? outcome.reason} (${outcome.detail}).`,
    nextAction,
  );
}

/**
 * Phase 1.5 (false-PASS face R6 disclosure): TOOL_RESULT_PREVIEW_ONLY /
 * TOOL_RESULT_MISSING never block PIPELINE_REPLAY (CONTRACT §2.4 — the
 * production entry reads the same preview the probe sees), so a replay-READY
 * run may still carry samples whose full tool outputs are absent. The paths
 * keep their contract semantics; the run discloses the gap as a limitation
 * and sample completeness records INCOMPLETE.
 */
function previewReadyWithPartialToolOutputs(counts) {
  return (counts.problemCodes.TOOL_RESULT_PREVIEW_ONLY ?? 0) > 0
    || (counts.problemCodes.TOOL_RESULT_MISSING ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PRI-1333 P0-7 — versioned forward evidence validation.
//
// This is an ADDITIVE contract. Historical datasets/snapshots that do not pass
// --forward-input execute through the historical probe path unchanged. The
// forward validator never fabricates missing evidence: each unsupported
// dimension is INCOMPLETE/NOT_EVALUATED/BLOCKED with an explicit reason.
// ---------------------------------------------------------------------------
const FORWARD_INPUT_SCHEMA = 'pd-lab-forward-input.v1';

function tableExists(db, table) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
}

function loadForwardInput(file, datasetSha256, fixtureMode) {
  const loaded = readJsonFileWithDigest('forward_input', file);
  const raw = loaded.parsed;
  if (!isPlainObject(raw) || raw.schema !== FORWARD_INPUT_SCHEMA) {
    structuralFailure('forward_input_invalid', 'forward input must be a pd-lab-forward-input.v1 object', { file, schema: isPlainObject(raw) ? raw.schema : null });
  }
  for (const key of ['producer', 'authorization', 'synthetic']) {
    if (!hasOwn(raw, key)) structuralFailure('forward_input_invalid', `forward input missing required key ${key}`, { file, key });
  }
  if (!isPlainObject(raw.producer) || !nonEmptyString(raw.producer.name) || !nonEmptyString(raw.producer.schemaVersion)) {
    structuralFailure('forward_input_invalid', 'forward input producer.name/schemaVersion are required', { file });
  }
  if (raw.synthetic !== true && fixtureMode === true) {
    structuralFailure('forward_input_invalid', '--fixture requires forward input synthetic=true; mixed real/synthetic declarations fail closed', { file });
  }
  if (raw.synthetic === true && fixtureMode !== true) {
    structuralFailure('forward_input_invalid', 'synthetic forward input requires explicit --fixture so fixture evidence cannot masquerade as a real-data probe', { file });
  }
  if (raw.datasetSha256 !== undefined && raw.datasetSha256 !== datasetSha256) {
    structuralFailure('forward_input_dataset_digest_mismatch', 'forward input binds a different dataset digest', { file, declared: raw.datasetSha256, actual: datasetSha256 });
  }
  if (!isPlainObject(raw.authorization) || !nonEmptyString(raw.authorization.scope)) {
    structuralFailure('forward_input_invalid', 'forward input authorization.scope is required', { file });
  }
  if (!isPlainObject(raw.evidencePopulation)
    || !Array.isArray(raw.evidencePopulation.hostSessions)
    || raw.evidencePopulation.hostSessions.length === 0
    || !Array.isArray(raw.evidencePopulation.opportunityIds)) {
    structuralFailure('forward_input_invalid', 'forward input evidencePopulation.hostSessions and evidencePopulation.opportunityIds are required; the probe never infers the authorized forward population by scanning the database', { file });
  }
  for (const item of raw.evidencePopulation.hostSessions) {
    if (!isPlainObject(item) || !nonEmptyString(item.hostKind) || !nonEmptyString(item.sessionId)) {
      structuralFailure('forward_input_invalid', 'every evidencePopulation.hostSessions entry must carry non-empty hostKind and sessionId', { file });
    }
  }
  for (const id of raw.evidencePopulation.opportunityIds) {
    if (!nonEmptyString(id)) structuralFailure('forward_input_invalid', 'every evidencePopulation.opportunityIds entry must be a non-empty opportunity id', { file });
  }
  return { file, sha256: loaded.sha256, raw };
}

function forwardProblem(code, fieldOrRef, evidenceRefs, impact, nextAction) {
  return makeProblem(code, fieldOrRef, evidenceRefs, impact, nextAction);
}

function jsonEvidenceEquivalent(left, right) {
  if (left === right) return true;
  if (!nonEmptyString(left) || !nonEmptyString(right)) return false;
  try {
    return canonicalJson(JSON.parse(left)) === canonicalJson(JSON.parse(right));
  } catch {
    return false;
  }
}

function sha256HexCanonical(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function validateForwardEvidence(db, forwardInput, validationContext) {
  const problems = [];
  const dimensions = {};
  const dimension = (name, status, reason, evidenceRefs = []) => {
    dimensions[name] = { status, reason, evidenceRefs };
  };
  const unavailable = !tableExists(db, 'observation_opportunities')
    || !tableExists(db, 'evidence_write_provenance')
    || !tableExists(db, 'environment_snapshots');
  if (unavailable) {
    for (const name of ['opportunityIdentity', 'matcherCoverage', 'environmentLinkage', 'preGateOrdering', 'prePostCorrelation', 'executionClosure', 'painLifecycle', 'firstWriterProvenance', 'sourceGroupIndependence', 'trajectoryContinuity', 'expectationVisibility', 'actualExpectedDetermination', 'principleVersion', 'retentionWithdrawal', 'authorization']) {
      dimension(name, 'NOT_EVALUATED', 'snapshot schema does not contain the v4 forward evidence tables');
    }
    return { status: 'NOT_EVALUATED', opportunityCount: 0, dimensions, problems: [forwardProblem('FORWARD_SCHEMA_ABSENT', 'trajectory.db', ['schema_version'], 'the opened snapshot predates schema v4 or lacks forward evidence tables; forward evidence cannot be evaluated', 'use a v4 forward snapshot or treat this run as historical-only')] };
  }

  const population = forwardInput.raw.evidencePopulation;
  const hostSessions = population.hostSessions;
  const populationOpportunityIds = new Set(population.opportunityIds);
  const sessionWhere = hostSessions.map(() => '(host_kind = ? AND host_session_id = ?)').join(' OR ');
  const environmentSessionWhere = hostSessions.map(() => '(host_kind = ? AND session_id = ?)').join(' OR ');
  const provenanceSessionWhere = hostSessions.map(() => '(host_kind = ? AND session_id = ?)').join(' OR ');
  const sessionParams = hostSessions.flatMap((item) => [item.hostKind, item.sessionId]);
  let opportunities = db.prepare(`SELECT opportunity_id, identity_key, host_kind, host_session_id, turn_id, native_tool_call_id, identity_status, tool_name, params_json, pre_received_at, gate_decision_at, execution_evidence_at, pd_action, execution_state, execution_result, tool_call_rowid, correlation_status, pain_state, pain_reference, close_state, behavior_classification, invalid_reason FROM observation_opportunities WHERE ${sessionWhere}`).all(...sessionParams);
  let environmentRows = db.prepare(`SELECT opportunity_id, session_id, host_kind, capture_kind, capture_schema_version, captured_at, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, payload_json, payload_sha256 FROM environment_snapshots WHERE opportunity_id IS NOT NULL AND (${environmentSessionWhere})`).all(...sessionParams);
  const envByOpportunity = new Map(environmentRows.map((row) => [row.opportunity_id, row]));
  const provenanceRows = db.prepare(`SELECT host_kind, session_id, first_writer_kind, first_evidence_table, first_evidence_rowid, source_event_identity_json, inception_status, earliest_observed_write, identity_completeness, identity_reason, writer_schema_version, write_time, provenance_digest FROM evidence_write_provenance WHERE ${provenanceSessionWhere}`).all(...sessionParams);
  const provenanceBySession = new Map(provenanceRows.map((row) => [`${row.host_kind}
${row.session_id}`, row]));
  const missingDeclaredOpportunities = population.opportunityIds.filter((id) => !opportunities.some((row) => row.opportunity_id === id));
  const undeclaredPopulationOpportunities = opportunities.filter((row) => !populationOpportunityIds.has(row.opportunity_id));
  const populationMismatch = missingDeclaredOpportunities.length > 0 || undeclaredPopulationOpportunities.length > 0;
  if (populationMismatch) {
    problems.push(forwardProblem('FORWARD_POPULATION_MISMATCH', 'forward_input.evidencePopulation', [...missingDeclaredOpportunities, ...undeclaredPopulationOpportunities.map((row) => row.opportunity_id)].slice(0, 10).map((id) => `opportunity:${id}`), 'the declared authorized population and the opportunity rows inside that population do not match exactly', 'bind every synthetic opportunity id explicitly; do not scan or infer population membership'));
  }
  dimension('populationBinding', populationMismatch ? 'BLOCKED' : 'PASS', populationMismatch ? `${missingDeclaredOpportunities.length} declared row(s) missing and ${undeclaredPopulationOpportunities.length} undeclared row(s) inside the authorized host/session population` : 'declared host/session and opportunity population matches the rows evaluated below');
  opportunities = opportunities.filter((row) => populationOpportunityIds.has(row.opportunity_id));
  environmentRows = environmentRows.filter((row) => populationOpportunityIds.has(row.opportunity_id));

  const identityBad = opportunities.filter((row) => {
    if (row.identity_status !== 'complete') return false;
    if (!nonEmptyString(row.host_session_id) || !nonEmptyString(row.turn_id) || !nonEmptyString(row.native_tool_call_id) || !nonEmptyString(row.identity_key)) return true;
    const tuple = {
      hostKind: row.host_kind,
      sessionId: row.host_session_id,
      turnId: row.turn_id,
      toolCallId: row.native_tool_call_id,
    };
    return row.identity_key !== canonicalJson(tuple)
      || row.opportunity_id !== `pd-opp-v1:${forwardDigest({ domain: 'pd-opp-v1', tuple })}`;
  });
  if (identityBad.length > 0) {
    problems.push(forwardProblem('FORWARD_IDENTITY_FABRICATED', 'observation_opportunities.identity_status', identityBad.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`), 'rows marked complete are missing part of the host-native session/turn/call identity tuple', 'keep the row identity-incomplete; never infer ids from params or time'));
  }
  const completeCount = opportunities.filter((row) => row.identity_status === 'complete').length;
  dimension('opportunityIdentity', identityBad.length === 0 ? 'PASS' : 'BLOCKED', `${completeCount}/${opportunities.length} opportunities carry complete exact identity; incomplete rows remain explicit`, opportunities.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`));

  const matcher = forwardInput.raw.matcherCoverage;
  const matcherCauseClasses = isPlainObject(matcher) && isPlainObject(matcher.codex) && isPlainObject(matcher.codex.causeClasses) ? matcher.codex.causeClasses : null;
  const matcherCausesValid = matcherCauseClasses !== null && ['matcherNotCovered', 'decodeRejected', 'unknownUnmatched'].every((key) => isPlainObject(matcherCauseClasses[key]) && Number.isInteger(matcherCauseClasses[key].count) && nonEmptyString(matcherCauseClasses[key].disposition));
  if (!isPlainObject(matcher) || !isPlainObject(matcher.codex) || !Array.isArray(matcher.codex.coveredToolClasses) || !nonEmptyString(matcher.codex.excludedPopulationDisposition) || !matcherCausesValid) {
    dimension('matcherCoverage', 'INCOMPLETE', 'forward input does not separately bind matcher-not-covered, decode-rejected and unknown-unmatched cause classes');
  } else {
    dimension('matcherCoverage', 'PASS', 'versioned matcher coverage declaration separately binds matcher-not-covered, decode-rejected and unknown-unmatched causes; unmatched Post evidence remains excluded from the controlled opportunity denominator');
  }

  const envCounts = new Map();
  for (const row of environmentRows) envCounts.set(row.opportunity_id, (envCounts.get(row.opportunity_id) ?? 0) + 1);
  const envDuplicated = opportunities.filter((row) => (envCounts.get(row.opportunity_id) ?? 0) > 1);
  const envMissing = opportunities.filter((row) => envByOpportunity.get(row.opportunity_id) === undefined);
  const envBadOrder = opportunities.filter((row) => {
    const env = envByOpportunity.get(row.opportunity_id);
    const capturedAtMs = isoTimeValue(env?.captured_at);
    const gateDecisionAtMs = isoTimeValue(row.gate_decision_at);
    return env !== undefined && capturedAtMs !== null && gateDecisionAtMs !== null && capturedAtMs > gateDecisionAtMs;
  });
  const envNotPre = environmentRows.filter((row) => row.capture_kind !== 'before_tool_call');
  const digestPattern = /^sha256:[0-9a-f]{64}$/;
  const envWrongScope = environmentRows.filter((row) => {
    const opportunity = opportunities.find((item) => item.opportunity_id === row.opportunity_id);
    return opportunity === undefined
      || row.session_id !== opportunity.host_session_id
      || row.host_kind !== opportunity.host_kind
      || row.capture_schema_version !== 'pd-environment-snapshot.v2'
      || isoTimeValue(row.captured_at) === null
      || (() => {
        try {
          const payload = JSON.parse(row.payload_json);
          return !isPlainObject(payload)
            || createHash('sha256').update(row.payload_json, 'utf8').digest('hex') !== row.payload_sha256
            || payload.hostKind !== (row.host_kind ?? null)
            || (payload.runtimeVersion ?? null) !== (row.runtime_version ?? null)
            || (payload.agentConfigDigest ?? null) !== (row.agent_config_digest ?? null)
            || (payload.modelConfigDigest ?? null) !== (row.model_config_digest ?? null)
            || (payload.repoCommit ?? null) !== (row.repo_commit ?? null)
            || (payload.workspaceStateDigest ?? null) !== (row.workspace_state_digest ?? null)
            || (payload.featureFlagsDigest ?? null) !== (row.feature_flags_digest ?? null)
            || (payload.opportunityId ?? null) !== row.opportunity_id;
        } catch {
          return true;
        }
      })()
      || (row.agent_config_digest !== null && !digestPattern.test(row.agent_config_digest))
      || (row.model_config_digest !== null && !digestPattern.test(row.model_config_digest))
      || (row.feature_flags_digest !== null && !digestPattern.test(row.feature_flags_digest));
  });
  if (envMissing.length > 0 || envDuplicated.length > 0 || envBadOrder.length > 0 || envNotPre.length > 0 || envWrongScope.length > 0) {
    problems.push(forwardProblem('FORWARD_ENVIRONMENT_LINKAGE_INVALID', 'environment_snapshots.opportunity_id', [...envMissing, ...envDuplicated, ...envBadOrder].slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`), 'an opportunity lacks exactly one event-scoped snapshot, or the snapshot was not captured before the gate decision', 'capture each event snapshot in the pre-gate opportunity transaction; do not reuse session-level snapshots'));
    dimension('environmentLinkage', 'BLOCKED', `${envMissing.length} missing / ${envDuplicated.length} duplicated / ${envBadOrder.length} late / ${envNotPre.length} wrong-kind / ${envWrongScope.length} wrong-scope-or-malformed event snapshot(s)`);
    dimension('preGateOrdering', 'BLOCKED', 'at least one environment capture is not proven before gate evaluation');
  } else {
    dimension('environmentLinkage', 'PASS', 'every opportunity has exactly one before_tool_call opportunity-linked snapshot', opportunities.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`));
    const missingGateDecision = opportunities.filter((row) => !nonEmptyString(row.gate_decision_at));
    if (missingGateDecision.length > 0) {
      dimension('preGateOrdering', 'INCOMPLETE', `${missingGateDecision.length} opportunity row(s) have no persisted gate_decision_at, so pre-gate ordering cannot be positively verified`, missingGateDecision.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`));
    } else {
      dimension('preGateOrdering', 'PASS', 'event snapshot captured_at <= gate_decision_at for every evaluated opportunity');
    }
  }

  const missingLinkedEvidence = opportunities.filter((row) => {
    if (row.tool_call_rowid === null || row.tool_call_rowid === undefined) return row.correlation_status === 'linked_exact';
    const tool = db.prepare('SELECT session_id, host_kind, turn_id, tool_use_id, tool_name, outcome, params_json FROM tool_calls WHERE rowid = ?').get(row.tool_call_rowid);
    if (tool === undefined) return true;
    return tool.session_id !== row.host_session_id
      || tool.host_kind !== row.host_kind
      || (tool.turn_id ?? null) !== (row.turn_id ?? null)
      || (tool.tool_use_id ?? null) !== (row.native_tool_call_id ?? null)
      || tool.tool_name !== row.tool_name
      || tool.outcome !== row.execution_result
      || (nonEmptyString(tool.params_json) && nonEmptyString(row.params_json) && !jsonEvidenceEquivalent(tool.params_json, row.params_json));
  });
  if (missingLinkedEvidence.length > 0) {
    problems.push(forwardProblem('FORWARD_LINKED_EVIDENCE_MISSING', 'observation_opportunities.tool_call_rowid', missingLinkedEvidence.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`), 'a derived exact link references a tool_calls row that no longer exists; dependent classifications were not recomputed or invalidated', 'run authorized retention/withdrawal invalidation or treat the evidence chain as incomplete; never trust the cached label'));
  }
  const linked = opportunities.filter((row) => row.correlation_status === 'linked_exact');
  const unresolved = opportunities.filter((row) => row.correlation_status === 'unmatched' && row.pd_action !== 'deny');
  const conflicted = opportunities.filter((row) => row.correlation_status === 'ambiguous' || row.invalid_reason === 'conflicting_same_key_post');
  if (missingLinkedEvidence.length > 0) {
    dimension('prePostCorrelation', 'BLOCKED', `${missingLinkedEvidence.length} exact-link row(s) reference deleted tool evidence`);
  } else if (conflicted.length > 0) {
    dimension('prePostCorrelation', 'BLOCKED', `${conflicted.length} row(s) have ambiguous/conflicting exact correlation evidence`);
  } else if (unresolved.length > 0) {
    dimension('prePostCorrelation', 'INCOMPLETE', `${unresolved.length} non-denied opportunity row(s) have no exact Post evidence yet`, unresolved.slice(0, 10).map((row) => `opportunity:${row.opportunity_id}`));
  } else {
    dimension('prePostCorrelation', 'PASS', `${linked.length} opportunity row(s) are exact-linked and denied rows are retained without fabricated execution`);
  }

  const badDeny = opportunities.filter((row) => row.pd_action === 'deny' && row.execution_state !== 'not_executed_pd_blocked');
  const badClose = opportunities.filter((row) => row.close_state === 'CLOSED' && row.pain_state === 'ambiguous');
  if (badDeny.length > 0 || badClose.length > 0 || missingLinkedEvidence.length > 0) {
    dimension('executionClosure', 'BLOCKED', `${badDeny.length} deny rows have fabricated execution state; ${badClose.length} ambiguous-pain rows are closed; ${missingLinkedEvidence.length} rows reference deleted execution evidence`);
  } else {
    dimension('executionClosure', 'PASS', 'deny/execution/close states are internally consistent; INDETERMINATE remains explicit where close evidence is absent');
  }

  const fabricatedNonPain = opportunities.filter((row) => row.behavior_classification === 'NON_PAIN_CONFIRMED');
  const staleAfterPain = opportunities.filter((row) => row.pain_state === 'pain_linked_exact' && ['NO_PAIN_SIGNAL', 'NON_PAIN_CONFIRMED'].includes(row.behavior_classification));
  const deadPainReferences = opportunities.filter((row) => {
    if (row.pain_state !== 'pain_linked_exact') return false;
    const match = /^pain_events:([0-9]+)$/.exec(String(row.pain_reference ?? ''));
    if (match === null) return true;
    const pain = db.prepare('SELECT session_id, host_kind FROM pain_events WHERE rowid = ?').get(Number(match[1]));
    return pain === undefined
      || pain.session_id !== row.host_session_id
      || (pain.host_kind !== null && pain.host_kind !== row.host_kind);
  });
  const staleAfterEvidenceLoss = missingLinkedEvidence;
  if (fabricatedNonPain.length > 0 || staleAfterPain.length > 0 || staleAfterEvidenceLoss.length > 0 || deadPainReferences.length > 0) {
    dimension('painLifecycle', 'BLOCKED', `unapproved NON_PAIN_CONFIRMED, stale no-pain-after-Pain, stale no-pain-after-evidence-loss, or dead Pain reference found (${deadPainReferences.length} dead Pain refs)`);
  } else {
    dimension('painLifecycle', 'PASS', 'Pain linkage is exact when present; late Pain invalidates prior no-pain states; no unapproved positive adjudication is claimed');
  }

  const missingProvenance = opportunities.filter((row) => nonEmptyString(row.host_session_id) && !provenanceBySession.has(`${row.host_kind}\n${row.host_session_id}`));
  const deadFirstEvidence = [];
  const firstEvidenceLookupSql = {
    observation_opportunities: 'SELECT host_kind, host_session_id AS session_id FROM observation_opportunities WHERE rowid = ?',
    tool_calls: 'SELECT host_kind, session_id FROM tool_calls WHERE rowid = ?',
    environment_snapshots: 'SELECT host_kind, session_id FROM environment_snapshots WHERE rowid = ?',
    pain_events: 'SELECT host_kind, session_id FROM pain_events WHERE rowid = ?',
    user_turns: 'SELECT NULL AS host_kind, session_id FROM user_turns WHERE rowid = ?',
    assistant_turns: 'SELECT NULL AS host_kind, session_id FROM assistant_turns WHERE rowid = ?',
  };
  for (const row of provenanceRows) {
    const lookupSql = firstEvidenceLookupSql[row.first_evidence_table];
    if (lookupSql === undefined) {
      deadFirstEvidence.push(`${row.host_kind}/${row.session_id}:unknown_table`);
      continue;
    }
    const alive = db.prepare(lookupSql).get(row.first_evidence_rowid);
    const expectedDigest = forwardDigest({
      domain: 'pd-first-writer-provenance-v1',
      hostKind: row.host_kind,
      sessionId: row.session_id,
      writerKind: row.first_writer_kind,
      evidenceTable: row.first_evidence_table,
      evidenceRowid: String(row.first_evidence_rowid),
      sourceIdentity: row.source_event_identity_json,
      inceptionStatus: row.inception_status,
      earliestObservedWrite: row.earliest_observed_write,
      identityCompleteness: row.identity_completeness,
      identityReason: row.identity_reason,
      writerSchemaVersion: row.writer_schema_version,
      writeTime: row.write_time,
    });
    if (alive === undefined
      || alive.session_id !== row.session_id
      || (alive.host_kind !== null && alive.host_kind !== row.host_kind)
      || expectedDigest !== row.provenance_digest) {
      deadFirstEvidence.push(`${row.host_kind}/${row.session_id}`);
    }
  }
  const unknownInception = provenanceRows.filter((row) => row.inception_status !== 'OBSERVED_FROM_INCEPTION').length;
  if (missingProvenance.length > 0 || deadFirstEvidence.length > 0) {
    dimension('firstWriterProvenance', 'BLOCKED', `${missingProvenance.length} session(s) lack provenance; ${deadFirstEvidence.length} provenance row(s) reference deleted evidence`);
  } else if (unknownInception > 0) {
    dimension('firstWriterProvenance', 'INCOMPLETE', `${unknownInception} provenance row(s) honestly cannot claim observed-from-inception coverage`);
  } else {
    dimension('firstWriterProvenance', 'PASS', 'first-writer rows exist and referenced first evidence survives');
  }

  const groups = forwardInput.raw.sourceGroups;
  if (!isPlainObject(groups) || !Array.isArray(groups.mechanical) || !Array.isArray(groups.reviewed) || !Array.isArray(groups.qualified)) {
    dimension('sourceGroupIndependence', 'NOT_EVALUATED', 'the forward input does not bind frozen mechanical/reviewed/qualified source-group evidence');
  } else {
    const mechanical = new Set(groups.mechanical);
    const overlap = groups.reviewed.filter((id) => mechanical.has(id));
    dimension('sourceGroupIndependence', overlap.length === 0 ? 'PASS' : 'BLOCKED', overlap.length === 0 ? 'mechanical and reviewed/qualified groups are separately declared' : 'mechanical and reviewed source-group membership overlaps');
  }

  const strata = forwardInput.raw.evaluationStrata;
  if (!isPlainObject(strata) || strata.denominatorObservable !== true || typeof strata.adjudicatedObservationCount !== 'number') {
    dimension('stratumEvaluability', 'NOT_EVALUATED', 'the forward input does not bind an observable denominator and adjudicated observation count');
  } else if (strata.adjudicatedObservationCount <= 0) {
    dimension('stratumEvaluability', 'NOT_EVALUATED', 'zero adjudicated observations make the stratum unevaluable rather than passing');
  } else {
    dimension('stratumEvaluability', 'PASS', 'the stratum has an observable denominator and at least one adjudicated observation');
  }
  const classCounts = isPlainObject(strata) && isPlainObject(strata.classCounts) ? strata.classCounts : null;
  const requiredClasses = ['controlOnly', 'deviationOnly', 'mixed', 'unqualified'];
  const classCountsValid = classCounts !== null && requiredClasses.every((key) => isPlainObject(classCounts[key]) && Number.isInteger(classCounts[key].eligible) && classCounts[key].eligible >= 0);
  if (!classCountsValid) {
    dimension('classSeparation', 'NOT_EVALUATED', 'control-only, deviation-only, mixed, and unqualified groups are not separately bound; aggregate-only counting cannot prove class-specific minimums');
  } else {
    const unqualifiedEligible = classCounts.unqualified.eligible;
    dimension('classSeparation', unqualifiedEligible === 0 ? 'PASS' : 'BLOCKED', unqualifiedEligible === 0 ? 'class-specific eligible counts are separate and unresolved/unqualified groups are excluded' : 'unqualified groups are included in eligible class counts');
  }

  if (forwardInput.raw.synthetic === true && forwardInput.raw.formalT7bCountingDecisionId === undefined) {
    dimension('formalCountingIsolation', 'PASS', 'synthetic forward rows are explicitly excluded from formal T7b expansion counting');
  } else if (forwardInput.raw.formalT7bCountingDecisionId !== undefined) {
    dimension('formalCountingIsolation', 'BLOCKED', 'formal T7b counting was claimed without a separately verified counting-order decision in this probe context');
  } else {
    dimension('formalCountingIsolation', 'NOT_EVALUATED', 'non-synthetic forward rows require a separate verified formal counting decision before T7b use');
  }

  dimension('trajectoryContinuity', 'INCOMPLETE', 'hook opportunity rows do not prove complete conversation trajectory or required middle turns');
  const expectationEvidence = forwardInput.raw.expectationVisibility;
  if (!isPlainObject(expectationEvidence) || !nonEmptyString(expectationEvidence.cutoffClass) || !Array.isArray(expectationEvidence.evidenceRefs) || expectationEvidence.evidenceRefs.length === 0) {
    dimension('expectationVisibility', 'NOT_EVALUATED', 'no contemporaneous expectation visibility/cutoff evidence was bound');
  } else if (expectationEvidence.postActionClarificationLeak === true) {
    dimension('expectationVisibility', 'BLOCKED', 'the bound declaration records post-action clarification leakage');
  } else {
    dimension('expectationVisibility', 'NOT_EVALUATED', 'the declaration is structurally bound, but this probe cannot resolve every evidenceRef or prove the evidence was visible at the decision point');
  }
  const actualExpected = forwardInput.raw.actualExpectedDetermination;
  if (!isPlainObject(actualExpected) || !Array.isArray(actualExpected.evidenceAnchors) || actualExpected.evidenceAnchors.length === 0 || !nonEmptyString(actualExpected.scope) || !nonEmptyString(actualExpected.uncertainty)) {
    dimension('actualExpectedDetermination', 'NOT_EVALUATED', 'no evidence-anchored actual-vs-expected determination with scope and uncertainty was bound');
  } else {
    dimension('actualExpectedDetermination', 'PASS', 'evidence-anchored actual-vs-expected determination is bound');
  }
  if (!isPlainObject(forwardInput.raw.principleContext) || !nonEmptyString(forwardInput.raw.principleContext.principleVersion)) {
    dimension('principleVersion', 'NOT_EVALUATED', 'no applicable principle/version context at decision time was bound');
  } else {
    dimension('principleVersion', 'PASS', 'applicable principle/version context is bound');
  }

  const withdrawalRows = opportunities.filter((row) => row.correlation_status === 'evidence_withdrawn');
  const staleWithdrawal = withdrawalRows.filter((row) => ['NO_PAIN_SIGNAL', 'NON_PAIN_CONFIRMED'].includes(row.behavior_classification));
  const declaredWithdrawalExercise = isPlainObject(forwardInput.raw.retentionWithdrawal) && forwardInput.raw.retentionWithdrawal.exercised === true;
  if (staleWithdrawal.length > 0 || missingLinkedEvidence.length > 0 || deadPainReferences.length > 0 || deadFirstEvidence.length > 0) {
    dimension('retentionWithdrawal', 'BLOCKED', `${staleWithdrawal.length} withdrawn-evidence row(s) retain stale no-pain/pass classification; ${missingLinkedEvidence.length} linked-evidence deletion(s) were not invalidated; ${deadPainReferences.length} dead Pain reference(s) survive; ${deadFirstEvidence.length} dead first-evidence provenance reference(s) survive`);
  } else if (withdrawalRows.length > 0) {
    dimension('retentionWithdrawal', 'PASS', 'verifiable withdrawn/deleted linked evidence invalidates derived classifications');
  } else {
    dimension('retentionWithdrawal', 'NOT_EVALUATED', declaredWithdrawalExercise
      ? 'retentionWithdrawal.exercised was declared, but no verifiable withdrawn-evidence row exists; a declaration alone is not proof of invalidation behavior'
      : 'no withdrawn/deleted evidence scenario is present or explicitly bound; absence of a failure is not proof of invalidation behavior');
  }

  const forwardAuthorization = forwardInput.raw.authorization;
  const missingAuthorizationFields = ['purpose', 'effectiveAt', 'expiresAt', 'decisionId'].filter((key) => !nonEmptyString(forwardAuthorization[key]));
  const effectiveAtMs = isoTimeValue(forwardAuthorization.effectiveAt);
  const expiresAtMs = isoTimeValue(forwardAuthorization.expiresAt);
  const coversEvaluation = effectiveAtMs !== null && expiresAtMs !== null && effectiveAtMs <= validationContext.evaluatedAtMs && validationContext.evaluatedAtMs < expiresAtMs;
  if (forwardAuthorization.withdrawnAt !== undefined || forwardAuthorization.withdrawn === true) {
    dimension('authorization', 'BLOCKED', 'the forward authorization records withdrawal and cannot authorize evaluation');
  } else if (missingAuthorizationFields.length > 0) {
    dimension('authorization', 'INCOMPLETE', `forward authorization lacks ${missingAuthorizationFields.join(', ')}`);
  } else if (forwardAuthorization.purpose !== validationContext.studyPurpose || !coversEvaluation) {
    dimension('authorization', 'BLOCKED', 'forward authorization purpose or validity window does not cover this probe run');
  } else if (forwardInput.raw.synthetic === true) {
    dimension('authorization', forwardAuthorization.scope === 'synthetic_fixture' && String(forwardAuthorization.decisionId).startsWith('SYNTHETIC-') ? 'PASS' : 'BLOCKED', 'synthetic forward authorization must exactly declare synthetic_fixture scope, a synthetic decision id, purpose and a live validity window');
  } else if (validationContext.d6Grant === null || forwardAuthorization.decisionId !== validationContext.d6Grant.decisionId) {
    dimension('authorization', 'BLOCKED', "non-synthetic forward authorization is not bound to the run's verified D6 owner decision");
  } else {
    dimension('authorization', 'PASS', 'forward authorization carries exact scope, purpose, decision binding and a live validity window');
  }

  const statuses = Object.values(dimensions).map((item) => item.status);
  const status = statuses.includes('BLOCKED') ? 'BLOCKED' : statuses.includes('INCOMPLETE') ? 'INCOMPLETE' : statuses.includes('NOT_EVALUATED') ? 'NOT_EVALUATED' : 'PASS';
  return {
    status,
    opportunityCount: opportunities.length,
    completeIdentityCount: completeCount,
    provenanceCount: provenanceRows.length,
    dimensions,
    problems,
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (existsSync(options.out)) {
    structuralFailure('out_already_exists', 'output directory already exists; the probe is write-once and never overwrites a previous run', {
      out: options.out,
    });
  }

  const dataset = loadDataset(options.dataset);
  // Phase 1.5 (entry fail-closed, PD-LAB-USAGE.md:92 follow-up): opening the
  // snapshot requires a bound D6 decision or an explicit --fixture
  // declaration — REGARDLESS of dataset redaction (review round 1: the
  // dataset and the snapshot are independent inputs; a redacted public
  // dataset does not prove the --snapshot trajectory.db/blobs are
  // redacted, so dataset markers alone cannot authorize opening them).
  // --fixture is the caller's declaration that this WHOLE input is
  // synthetic; a real snapshot under --fixture would still never produce
  // READY (paths stay structural/NOT_EVALUATED only with valid authorizations,
  // and the report carries fixtureMode + the NOT_PROBED real-data status),
  // but the declaration is an operator assertion, not a probe-verified fact —
  // recorded as such in the report limitations.
  const redaction = detectRedaction(dataset);
  const studyPurpose = typeof options['study-purpose'] === 'string' && options['study-purpose'].trim().length > 0
    ? options['study-purpose'].trim()
    : 'pd-lab-admission-probe'; // this CLI's own declared purpose; an authorization must match it
  const evaluatedAtMs = Date.now();
  const evaluatedAtIso = new Date(evaluatedAtMs).toISOString();
  const revocations = loadDecisionRevocations();
  // P1-6: load and verify the optional D6 decision BEFORE anything else —
  // an invalid supplied decision aborts the run (fail-closed), a missing
  // one leaves the probe in its NOT_RUN_WITHOUT_D6 fixture-exercise mode.
  const d6Grant = options['d6-decision']
    ? loadD6Decision(options['d6-decision'], dataset.sha256, studyPurpose, evaluatedAtMs, revocations)
    : null;
  const expectations = options.expectations ? loadExpectations(options.expectations, dataset) : null;
  const authorizations = options.authorizations ? loadAuthorizations(options.authorizations, dataset) : null;
  const crossSessionReview = options['cross-session-review'] ? loadCrossSessionReview(options['cross-session-review'], dataset) : null;
  if (hasOwn(options, 'forward-input') && options['forward-input'].trim().length === 0) {
    structuralFailure('forward_input_invalid', '--forward-input must name a non-empty file path when present', { file: options['forward-input'] });
  }
  const forwardInput = hasOwn(options, 'forward-input') ? loadForwardInput(options['forward-input'], dataset.sha256, options.fixture === true) : null;

  const snapshotDir = options.snapshot;
  const trajectoryDbPath = path.join(snapshotDir, 'trajectory.db');
  const blobsDir = path.join(snapshotDir, 'blobs');
  if (!existsSync(trajectoryDbPath)) {
    structuralFailure('snapshot_trajectory_missing', 'snapshot dir does not contain trajectory.db', { snapshotDir });
  }
  // Phase 1.5 (false-PASS face R4 / SPEC §R2): the snapshot's fidelity mode
  // is DECLARED via pd-lab-snapshot.v1. The manifest loader validates the
  // declaration against the files on disk (component presence + digests +
  // consistency status + D3/D6 references for FULL_FIDELITY) and fails
  // closed on any disagreement. The old hard "blob-manifest.json or exit"
  // guard is replaced by mode-aware handling: a DB_ONLY declaration runs the
  // blob-independent structural audit and marks blob-dependent evidence
  // NOT_EVALUATED, while a FULL_FIDELITY declaration still requires the full
  // blob contract.
  const snapshotManifest = loadSnapshotManifest(snapshotDir, options['snapshot-manifest']);
  // Event export projects rows through a time cutoff. A dangling reference
  // proves the projection is incomplete, not that the source was swept.
  const logicalSlice = snapshotManifest.fidelityMode === 'DB_ONLY'
    && snapshotManifest.components.blobStore.reason === 'logical_slice_not_full_fidelity_capture';
  // PD Phase 1.5 (review round 2 — WAL binding): a committed trajectory row
  // can live in the -wal sidecar without ever reaching the main file, so the
  // manifest-bound main-db digest alone does NOT bind what this probe will
  // actually read. The snapshot contract therefore declares the WAL: a
  // FULL_FIDELITY manifest without a wal declaration refuses an on-disk WAL
  // sidecar (trajectory_wal_unbound), ABSENT refuses any sidecar file, and
  // CAPTURED asserts the producer captured THIS sidecar as part of the
  // snapshot (copy consistency + the declaration carry the binding; the
  // read-only staging itself is unchanged). Legacy manifests without the
  // field keep working for sidecar-less (checkpointed) snapshots.
  const declaredWal = snapshotManifest.components.trajectoryWal;
  if (declaredWal !== undefined || snapshotManifest.fidelityMode === 'FULL_FIDELITY') {
    const walFingerprint = fingerprintFile(path.join(snapshotDir, 'trajectory.db-wal'));
    const actualWalState = classifyWalSidecar(walFingerprint); // absent | quiet | active | unverifiable
    const walFilePresent = actualWalState === 'quiet' || actualWalState === 'active';
    if (declaredWal === undefined) {
      if (walFilePresent || actualWalState === 'unverifiable') {
        structuralFailure('trajectory_wal_unbound', 'the snapshot manifest declares no WAL binding but a trajectory.db-wal sidecar exists — committed rows in the WAL are not bound to the verified main-db digest; re-take the snapshot with a WAL declaration (or checkpoint before capture)', { snapshotDir, walState: actualWalState });
      }
    } else if (declaredWal === 'ABSENT') {
      if (walFilePresent || actualWalState === 'unverifiable') {
        structuralFailure('trajectory_wal_unbound', 'the snapshot manifest declares the trajectory WAL ABSENT but a sidecar exists on disk — the declaration disagrees with the files', { snapshotDir, walState: actualWalState });
      }
    } else if (declaredWal === 'CAPTURED') {
      if (!walFilePresent) {
        structuralFailure('trajectory_wal_unbound', 'the snapshot manifest declares the trajectory WAL CAPTURED but no sidecar exists on disk — the declaration disagrees with the files', { snapshotDir, walState: actualWalState });
      }
    } else {
      structuralFailure('snapshot_manifest_invalid_structure', 'snapshot-manifest components.trajectoryDb.wal must be "ABSENT" or "CAPTURED" when present', { file: snapshotManifest.file, declared: declaredWal });
    }
  }
  const blobManifest = snapshotManifest.components.blobStore.status === 'CAPTURED'
    ? (() => {
      // Review (CodeRabbit major, round 1): the manifest file was digest-
      // verified inside loadSnapshotManifest, but THIS parse is a second
      // read — a swap between the two would let payload verification run
      // against different bytes than the declared contract. Re-bind the
      // parsed instance to the declared digest at the parse site itself.
      const manifestFile = path.join(snapshotDir, snapshotManifest.components.blobStore.manifestPath);
      const parsed = loadBlobManifest(manifestFile);
      const actualSha = sha256FileOrFailure('blob_manifest', manifestFile);
      if (actualSha !== snapshotManifest.components.blobStore.manifestSha256) {
        structuralFailure('snapshot_manifest_digest_mismatch', 'the blob-manifest.json bytes changed between the snapshot manifest\'s verification and this parse — the declared digest is the contract', {
          declared: snapshotManifest.components.blobStore.manifestSha256,
          actual: actualSha,
        });
      }
      return parsed;
    })()
    : null;
  const expectedTrajectoryDbSha256 =
      d6Grant !== null
        ? (d6Grant.parameters.trajectoryDbSha256 ?? null)
        : (snapshotManifest.components.trajectoryDb.sha256 ?? null);
    const dbAccess = openTrajectoryReadonly(
      trajectoryDbPath,
      expectedTrajectoryDbSha256,
      d6Grant !== null ? 'd6_decision' : 'snapshot_manifest',
    );
    const db = dbAccess.db;

    // Bind the report to the exact file SQLite opened (the staged copy when
    // WAL mode requires one), not to a source path that may have changed.
    // Phase 1.5: the opened bytes are additionally bound to the snapshot
    // manifest's declared trajectoryDb digest — the manifest IS the snapshot
    // contract, so what SQLite opened must be what the manifest declared
    // (they were verified equal at manifest load; the openedSha256 echo
    // keeps the binding observable in the report).
    const trajectorySha256 = dbAccess.openedSha256;
    if (snapshotManifest.components.trajectoryDb.sha256 !== trajectorySha256) {
      db.close();
      if (dbAccess.staged !== null) {
        removeStagingRoot(dbAccess.staged.root);
      }
      structuralFailure('snapshot_manifest_digest_mismatch', 'the trajectory.db opened for this run does not match the snapshot manifest\'s declared digest', {
        declared: snapshotManifest.components.trajectoryDb.sha256,
        opened: trajectorySha256,
      });
    }
    const blobManifestSha256 = blobManifest !== null ? sha256FileOrFailure('blob_manifest', path.join(snapshotDir, snapshotManifest.components.blobStore.manifestPath)) : null;

    const perSample = [];
    const blobHashCache = new Map(); // ref -> safety-verified read outcome ({ok,sha256}|{ok:false,reason,detail})
    // r6 P2: per-source evidence availability, computed once (the schema does
    // not change mid-run) and disclosed in the report. An unavailable source
    // is skipped during reference checks and is NEVER read as "zero missing".
    const referenceSourceCapabilities = buildReferenceSourceCapabilities(db);
    const prefixEvidenceCoverageComplete = referenceSourceCapabilities.every((src) => src.available);
    // Phase 1.5 (SPEC §R2 5.2.1): a FULL_FIDELITY declaration is only true
    // while every DECLARED blob payload actually verifies. Payload-level
    // problems are evidence findings, not input-contract aborts: the run
    // downgrades integrityStatus to FAIL, blocks every path for every
    // sample, and still writes the report (so the evidence-level detail —
    // which blob was missing, which digest mismatched — survives as the
    // per-sample TURN_BLOB_MISSING / DIGEST_MISMATCH problems). A declared
    // FULL_FIDELITY snapshot with broken payloads must never back READY.
    let snapshotIntegrityFailed = false;
    let snapshotIntegrityFailures = [];
    if (snapshotManifest.fidelityMode === 'FULL_FIDELITY' && blobManifest !== null) {
      for (const [ref, entry] of blobManifest.byRef) {
        const outcome = readBlobFileSafely(blobsDir, ref, blobHashCache);
        if (!outcome.ok) {
          snapshotIntegrityFailed = true;
          snapshotIntegrityFailures.push({ ref, reason: outcome.reason, detail: String(outcome.detail ?? '').slice(0, 160) });
          continue;
        }
        if (outcome.sha256 !== entry.sha256) {
          snapshotIntegrityFailed = true;
          snapshotIntegrityFailures.push({ ref, reason: 'digest_mismatch', declared: entry.sha256, actual: outcome.sha256 });
        }
      }
    }
  for (const sample of dataset.samples) {
    let facts;
    try {
      facts = sample.sessionId.length > 0 ? collectSessionFacts(db, sample.sessionId) : null;
    } catch (error) {
      // A query failure on a table that passed the existence check (e.g. a
      // missing column from a divergent schema) must surface as a structured
      // failure — never a raw stack or a silently skipped sample. The staged
      // private copy (if any) is cleaned up on the way out.
      db.close();
      if (dbAccess.staged !== null) {
        removeStagingRoot(dbAccess.staged.root);
      }
      structuralFailure('trajectory_query_failed', 'a trajectory query failed while collecting session facts; the snapshot database has an unexpected shape', {
        sessionId: sample.sessionId,
        caseId: sample.caseId,
        cause: String(error?.message ?? error),
      });
    }
    const problems = [];

    // Pain anchor (P1-1): the frozen pain id must resolve to a real
    // pain_events row agreeing on session and trigger instant.
    let painAnchor;
    try {
      painAnchor = validatePainAnchor(db, sample);
    } catch (error) {
      db.close();
      if (dbAccess.staged !== null) {
        removeStagingRoot(dbAccess.staged.root);
      }
      structuralFailure('trajectory_query_failed', 'the pain anchor query failed; the snapshot database has an unexpected shape', {
        caseId: sample.caseId,
        painId: sample.painId,
        cause: String(error?.message ?? error),
      });
    }
    if (painAnchor.problem !== null) {
      problems.push(painAnchor.problem);
    }

    // Session-start origin (dimension A) + historical prefix completeness
    // (dimension B), computed inside the same guarded query window (r5/r6).
    // Priority (r6 P1-a): positive dangling-reference evidence (N1) outranks
    // every other signal — started_at equality with the earliest surviving
    // trajectory row NEVER upgrades a session that carries dangling
    // references. PROVEN_COMPLETE additionally requires a first-writer
    // identity anchor, which the current schema does not persist (created_at
    // is a timestamp, not identity; bare recordSession creations are legal —
    // prompt.ts:659), so the equality branch and the UNEXPLAINED-diff branch
    // both land in UNKNOWN: an unexplained diff may be a bare session
    // creation, not a swept row.
    let startExplanation = 'NOT_APPLICABLE';
    let prefixCompleteness = 'UNKNOWN';
    let prefixMissingReferences = [];
    if (facts !== null && facts.session !== null && typeof facts.session.started_at === 'string') {
      try {
        const startedAtMs = isoTimeValue(facts.session.started_at);
        const earliestTrajectoryRowMs = earliestTrajectoryRowInstantMs(facts);
        startExplanation = collectStartOrigin(db, sample.sessionId, startedAtMs, earliestTrajectoryRowMs);
        prefixMissingReferences = collectMissingTurnReferences(db, sample.sessionId, referenceSourceCapabilities);
        // Dimension B (three-state, sound evidence only — r6 priority):
        //   PROVEN_INCOMPLETE — first priority: dangling turn references (N1).
        //   PROVEN_COMPLETE — only with a first-writer identity anchor, which
        //     the current schema does not persist → unreachable today.
        //   UNKNOWN — everything else (unexplained diffs may be bare
        //     recordSession creations; timestamp equality cannot identify the
        //     first writer).
        if (prefixMissingReferences.length > 0) {
          prefixCompleteness = 'PROVEN_INCOMPLETE';
        } else if (FIRST_WRITER_IDENTITY_PROVENANCE_AVAILABLE
          && earliestTrajectoryRowMs !== null && startedAtMs !== null && startedAtMs === earliestTrajectoryRowMs
          && prefixEvidenceCoverageComplete) {
          prefixCompleteness = 'PROVEN_COMPLETE';
        } else {
          prefixCompleteness = 'UNKNOWN';
        }
      } catch (error) {
        db.close();
        if (dbAccess.staged !== null) {
          removeStagingRoot(dbAccess.staged.root);
        }
        structuralFailure('trajectory_query_failed', 'the session-start origin/prefix query failed; the snapshot database has an unexpected shape', {
          sessionId: sample.sessionId,
          caseId: sample.caseId,
          cause: String(error?.message ?? error),
        });
      }
    }

    const sessionAnalysis = facts !== null
      ? analyzeSession(sample, facts, startExplanation, prefixCompleteness, prefixMissingReferences, logicalSlice)
      : { problems: [], blobRefs: [], blobRefCount: 0, previewOnlyRows: [], session: null, userTurns: [], assistantTurns: [], toolCalls: [] };

    // TURN_BLOB_MISSING / DIGEST_MISMATCH against the snapshot's manifest,
    // reading blob bytes only through the safety-verified path (P1-3).
    // Phase 1.5: a DB_ONLY snapshot has no blob store — the loop is skipped
    // entirely (there is no manifest to compare against and no bytes to
    // read) and the sample's blob-dependent evidence is marked NOT_EVALUATED
    // by classifySample instead. Never read as "zero missing blobs".
    for (const { ref, row } of (blobManifest !== null ? sessionAnalysis.blobRefs : [])) {
      const manifestEntry = blobManifest.byRef.get(ref);
      if (manifestEntry === undefined) {
        problems.push(
          makeProblem(
            'TURN_BLOB_MISSING',
            `blob:${ref}`,
            [`session:${sample.sessionId}`, row],
            `A turn references blob ${ref}, but the snapshot manifest has no such entry; the long-form body is missing from the snapshot.`,
            'Re-snapshot the source workspace (the blob dir must accompany trajectory.db, TECH §5.1) or restore the blob from the authorized source.',
          ),
        );
        continue;
      }
      const outcome = readBlobFileSafely(blobsDir, ref, blobHashCache);
      if (!outcome.ok) {
        problems.push(
          blobProblem(
            'TURN_BLOB_MISSING',
            `blob:${ref}`,
            [`session:${sample.sessionId}`, row],
            ref,
            outcome,
            outcome.reason === 'symlink' || outcome.reason === 'outside_root' || outcome.reason === 'unsafe_ref'
              ? 'Inspect the snapshot for tampering or link injection; re-take the snapshot from the authorized source. The refused path was never read.'
              : 'Restore the missing blob file into the snapshot and re-run the probe; do not substitute an empty placeholder.',
          ),
        );
        continue;
      }
      if (outcome.sha256 !== manifestEntry.sha256) {
        problems.push(
          makeProblem(
            'DIGEST_MISMATCH',
            `blob:${ref}`,
            [`session:${sample.sessionId}`, row, `blob-manifest:${ref}`],
            `Blob ${ref} hash does not match the snapshot manifest (${outcome.sha256} vs ${manifestEntry.sha256}); the snapshot evidence chain is broken.`,
            'Re-take the snapshot or restore the blob; a mismatched blob must not silently continue as valid evidence.',
          ),
        );
      }
    }

    if (sessionAnalysis.previewOnlyRows.length > 0) {
      problems.push(
        makeProblem(
          'TOOL_RESULT_PREVIEW_ONLY',
          `session:${sample.sessionId}`,
          sessionAnalysis.previewOnlyRows.slice(0, 10).map((id) => `tool_calls:${id}`),
          `${sessionAnalysis.previewOnlyRows.length} tool call(s) in this session carry only a provably partial result preview (the 500-unit RESULT_PREVIEW_MAX_LENGTH truncation form and/or the "__truncated__" object key-pruning marker — OpenClaw after-tool-call-helpers). PIPELINE_REPLAY is NOT blocked — the production entry reads the same preview — but full tool outputs are unavailable to this snapshot.`,
          'For expectation labeling that depends on tool output, recover the full output from the host-native session file under an authorized scope (CONTRACT §2.4).',
        ),
      );
    }

    // P1-01 (r8): a session-bound sample whose host cannot be resolved to
    // openclaw (unknown/empty/null or an explicit other host — same trim+
    // lowercase normalization as the production decision) gets the structured
    // ingress blocker. This mirrors decideHostArg/buildIngressArgs exactly:
    // the A/B runner refuses such a sample BEFORE any CLI invocation
    // (ingress_host_unresolvable — omitting --host would silently attribute
    // openclaw). The raw host attribution is preserved in the report, never
    // converted; only PIPELINE_REPLAY consumes this code.
    const hostKindNormalized = sample.hostKind.trim().toLowerCase();
    if (sample.sessionId.length > 0 && hostKindNormalized !== 'openclaw' && !nativeAnchorMatches(db, sample)) {
      problems.push(
        makeProblem(
          'INGRESS_HOST_UNRESOLVABLE',
          `dataset:${sample.caseId}.painEvent.host_kind`,
          [`dataset:${sample.caseId}`, `session:${sample.sessionId}`, `painEvent:${sample.caseId}.host_kind`],
          `The pain event is bound to session ${sample.sessionId} but its host cannot be resolved to openclaw (host_kind=${JSON.stringify(sample.hostKind)}). The A/B ingress fails closed before any CLI invocation (ingress_host_unresolvable): omitting --host would silently attribute openclaw, and guessing another host would fabricate attribution — so pipeline replay is not executable for this sample.`,
          'Re-derive the true host attribution from the source system under an authorized scope, or keep the sample for the labeling/analysis paths that do not go through the CLI ingress.',
        ),
      );
    }

    const environmentEvidence = analyzeEnvironmentEvidence(db, sample);
    if (environmentEvidence.status !== 'ready') {
      problems.push(
        makeProblem(
          'ENVIRONMENT_UNAVAILABLE',
          `snapshot:${path.basename(snapshotDir)}`,
          [`dataset:${sample.caseId}`],
          environmentEvidence.impact,
          environmentEvidence.nextAction,
        ),
      );
    }

    // A logical export shares the earliest trigger prefix across the group.
    // A later anchor needs its own prefix even if the primary is replayable.
    if (logicalSlice && db.prepare(
      'SELECT 1 FROM pain_events WHERE session_id = ? AND julianday(created_at) < julianday(?) LIMIT 1',
    ).get(sample.sessionId, sample.createdAt) && !sessionAnalysis.problems.some(p => p.code === 'SOURCE_GAP')) {
      problems.push(makeProblem('SOURCE_GAP', `session:${sample.sessionId}`, [`pain:${sample.painId}`],
        'This logical slice stops at an earlier pain in the same session.',
        'Export this trigger with its own time-point prefix before replay.'));
    }
    problems.push(...sessionAnalysis.problems);

    const expectationAnalysis = analyzeExpectations(sample, expectations);
    problems.push(...expectationAnalysis.problems);
    problems.push(...toolReturnEvidenceProblems(
      sample,
      sessionAnalysis.toolCalls,
      sessionAnalysis.previewOnlyRows,
      expectationAnalysis.dependsOnToolOutput,
    ));

    const authorizationAnalysis = analyzeAuthorization(sample, authorizations, studyPurpose, evaluatedAtMs, d6Grant);
    problems.push(...authorizationAnalysis.problems);

    if (facts) {
      problems.push(...analyzeEvidenceRefs(sample, facts, blobManifest, db, blobsDir, blobHashCache));
    }

    // The runner needs both databases. A digest alone cannot prove that
    // mutable rows still represent the state visible at the decision point.
    if (logicalSlice && !redaction.redacted && !snapshotIntegrityFailed
      && !problems.some(p => BASE_BLOCKING_CODES.has(p.code) || p.code === 'INGRESS_HOST_UNRESOLVABLE')) {
      const state = snapshotManifest.components.stateDb;
      if (state.status !== 'CAPTURED') {
        problems.push(makeProblem('SOURCE_GAP', 'snapshot:state.db', [`pain:${sample.painId}`],
          'State snapshot is missing.', 'Capture state and trajectory for the same trigger.'));
      } else {
        const source = path.join(snapshotDir, state.path);
        const root = mkdtempSync(path.join(tmpdir(), 'pd-lab-state-check-'));
        try {
          if (existsSync(source + '-wal')) throw new Error('unbound state WAL');
          buildTimePointDatabase({ source, target: path.join(root, 'state.db'),
            cutoff: sample.createdAt, eventSession: sample.sessionId });
        } catch (error) {
          const refused = error?.code === 'TIME_POINT_ISOLATION_IMPOSSIBLE';
          problems.push(makeProblem('SOURCE_GAP', 'snapshot:state.db', [`pain:${sample.painId}`],
            refused ? 'TIME_POINT_ISOLATION_IMPOSSIBLE: state cannot be projected to the trigger.'
              : 'State projection could not be verified.',
            'Use a verified contemporaneous state capture. Never substitute current task or run values.'));
        } finally {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    }

    const classification = classifySample(
      sample,
      problems,
      {
        dependsOnToolOutput: expectationAnalysis.dependsOnToolOutput,
        // Review round 2: blob-dependence is derived from TURN blob_refs AND
        // the sample's own structured blob: evidenceRefs — a sample that
        // only cites a blob as evidence is just as unevaluable in a DB_ONLY
        // snapshot as one whose turns carry blob_refs.
        blobRefCount: sessionAnalysis.blobRefCount + sample.evidenceRefs.filter((r) => r.startsWith('blob:')).length,
      },
      redaction.redacted,
      facts !== null ? prefixCompleteness : 'UNKNOWN',
      snapshotIntegrityFailed
        ? { fidelityMode: 'FULL_FIDELITY_DEGRADED', payloadIntegrityFailed: true }
        : { fidelityMode: snapshotManifest.fidelityMode, payloadIntegrityFailed: false },
      environmentEvidence,
    );

    perSample.push({
      caseId: sample.caseId,
      hostKind: sample.hostKind,
      sessionId: sample.sessionId,
      completeness: classification.completeness ?? 'INCOMPLETE',
      pathReadiness: classification.pathReadiness,
      pathBlockers: classification.pathBlockers,
      executableForDeclaredPath: classification.executable,
      notEvaluatedReason: classification.notEvaluatedReason ?? null,
      datasetIntegrityFailure: classification.datasetIntegrityFailure === true,
      authorizationStatus: authorizationAnalysis.status,
      sessionStartExplanation: facts !== null ? startExplanation : 'NOT_APPLICABLE',
      prefixCompleteness: facts !== null ? prefixCompleteness : 'UNKNOWN',
      prefixCompletenessReason: facts !== null ? prefixCompletenessReasonFor(prefixCompleteness, prefixMissingReferences, logicalSlice) : null,
      prefixMissingReferenceCount: facts !== null ? prefixMissingReferences.reduce((sum, m) => sum + m.count, 0) : 0,
      expectationBasis: expectationAnalysis.basis,
      expectationDependsOnToolOutput: expectationAnalysis.dependsOnToolOutput,
      problems,
    });
  }
  let forwardValidation = null;
  try {
    forwardValidation = forwardInput !== null ? validateForwardEvidence(db, forwardInput, { evaluatedAtMs, studyPurpose, d6Grant }) : null;
  } catch (error) {
    try { db.close(); } catch { /* preserve the query failure as the structured reason */ }
    if (dbAccess.staged !== null) {
      removeStagingRoot(dbAccess.staged.root);
    }
    structuralFailure('trajectory_query_failed', 'a forward-evidence trajectory query failed; the snapshot database has an unexpected shape', {
      cause: String(error?.message ?? error),
    });
  }
  db.close();
  // P2-4 cleanup: the staged private copy is removed once the read is done.
  let stagedCleanup = 'not_staged';
  if (dbAccess.staged !== null) {
    removeStagingRoot(dbAccess.staged.root);
    stagedCleanup = existsSync(dbAccess.staged.root) ? 'cleanup_failed' : 'removed';
  }

  // Source groups: generate + self-validate, or validate the provided file.
  let sourceGroups;
  let invalidPlanReasons = [];
  if (options['verify-source-groups']) {
    const parsed = readJsonFile('source-groups', options['verify-source-groups']);
    sourceGroups = parsed;
    invalidPlanReasons = validateSourceGroups(parsed, dataset, 'source-groups');
  } else {
    sourceGroups = buildSourceGroups(dataset, crossSessionReview);
    const selfCheck = validateSourceGroups(sourceGroups, dataset, 'generated-source-groups');
    if (selfCheck.length > 0) {
      structuralFailure('generated_source_groups_invalid', 'the generated source-groups mapping failed its own validation — this is a probe bug, not a dataset finding', {
        reasons: selfCheck,
      });
    }
  }

  // Statistics (Stage B3): per-path counts, never pains-as-samples.
  const counts = {
    painCount: dataset.samples.length,
    caseCount: dataset.samples.length,
    sessionCount: new Set(dataset.samples.map((s) => s.sessionId).filter((s) => s.length > 0)).size,
    completeness: { COMPLETE_FOR_ANALYSIS: 0, INCOMPLETE: 0 },
    paths: {},
    problemCodes: {},
    authorizationStatuses: {},
    hostKinds: {},
    remediation: { total: 0, remediable: 0, requiresOwnerDecision: 0 },
  };
  for (const p of PATHS) {
    counts.paths[p] = { total: perSample.length, READY: 0, BLOCKED: 0, NOT_EVALUATED: 0 };
  }
  for (const entry of perSample) {
    counts.completeness[entry.completeness] = (counts.completeness[entry.completeness] ?? 0) + 1;
    for (const p of PATHS) {
      counts.paths[p][entry.pathReadiness[p]] += 1;
    }
    counts.authorizationStatuses[entry.authorizationStatus] = (counts.authorizationStatuses[entry.authorizationStatus] ?? 0) + 1;
    const hostKey = entry.hostKind.length > 0 ? entry.hostKind : '(empty)';
    counts.hostKinds[hostKey] = (counts.hostKinds[hostKey] ?? 0) + 1;
    for (const problem of entry.problems) {
      counts.problemCodes[problem.code] = (counts.problemCodes[problem.code] ?? 0) + 1;
    }
  }

  const remediationQueue = buildRemediationQueue(perSample);
  counts.remediation.total = remediationQueue.length;
  counts.remediation.remediable = remediationQueue.filter((q) => q.remediable).length;
  counts.remediation.requiresOwnerDecision = remediationQueue.filter((q) => q.requiresOwnerDecision).length;

  const groupsPayload = isPlainObject(sourceGroups) ? sourceGroups : {};
  const usedGroups = new Set(Object.values(isPlainObject(groupsPayload.groups) ? groupsPayload.groups : {}));
  const sourceGroupsSummary = {
    file: options['verify-source-groups'] ? options['verify-source-groups'] : 'generated',
    digest: typeof groupsPayload.digest === 'string' ? groupsPayload.digest : null,
    groupCount: usedGroups.size,
    independentSourceGroupCount: usedGroups.size,
    crossSessionMergeCount: Array.isArray(groupsPayload.crossSessionMerges) ? groupsPayload.crossSessionMerges.length : 0,
  };

  // ── Phase 1.5 report state model ─────────────────────────────────────────
  // Every dimension is computed from what this run actually did. "The report
  // file exists" is expressed ONLY by reportGenerated; the admission verdict
  // aggregates the requested paths; ok is true ONLY when every requested
  // path is READY and every required check passed. A report that says
  // ok=true while any path is BLOCKED/NOT_EVALUATED is a bug, not a formality
  // (false-PASS face R1: ok used to be a hardcoded constant).
  const requestedPaths = [...PATHS];
  const pathResults = {};
  for (const p of requestedPaths) {
    const ready = counts.paths[p]?.READY ?? 0;
    const blocked = counts.paths[p]?.BLOCKED ?? 0;
    const notEvaluated = counts.paths[p]?.NOT_EVALUATED ?? 0;
    const total = counts.paths[p]?.total ?? 0;
    pathResults[p] = {
      status: total > 0 && ready === total ? 'READY' : blocked > 0 ? 'BLOCKED' : notEvaluated > 0 ? 'NOT_EVALUATED' : 'NOT_PROBED',
      total,
      ready,
      blocked,
      notEvaluated,
    };
  }
  // Aggregate precedence: FAIL > BLOCKED > NOT_EVALUATED > PASS. An executed
  // negative verdict outranks an un-evaluated one; both outrank PASS.
  let admissionStatus = 'PASS';
  for (const p of requestedPaths) {
    const status = pathResults[p].status;
    if (ADMISSION_STATUS_PRECEDENCE.indexOf(status) > ADMISSION_STATUS_PRECEDENCE.indexOf(admissionStatus)) {
      admissionStatus = status;
    }
  }
  if (forwardValidation !== null) {
    const forwardAggregate = forwardValidation.status === 'PASS' ? 'PASS' : forwardValidation.status === 'BLOCKED' ? 'BLOCKED' : 'NOT_EVALUATED';
    if (ADMISSION_STATUS_PRECEDENCE.indexOf(forwardAggregate) > ADMISSION_STATUS_PRECEDENCE.indexOf(admissionStatus)) admissionStatus = forwardAggregate;
  }
  if (snapshotIntegrityFailed) {
    admissionStatus = 'FAIL';
  }
  const integrityStatus = snapshotIntegrityFailed
    ? 'FAIL'
    : snapshotManifest.fidelityMode === 'DB_ONLY'
      ? 'PASS_WITH_LIMITATIONS' // blob integrity is out of scope for a DB_ONLY snapshot — declared, not verified
      : 'PASS';
  const allRequestedReady = requestedPaths.every((p) => pathResults[p].status === 'READY');
  const authorizationStatus = d6Grant !== null
    ? (counts.authorizationStatuses.granted === dataset.samples.length
      ? 'GRANTED'
      : 'PARTIAL_OR_UNVERIFIED')
    : 'NOT_RUN_WITHOUT_D6';
  const redactionStatus = redaction.redacted ? 'DETECTED_REDACTED_COPY' : 'CLEAN';
  const limitations = [];
  if (d6Grant === null) {
    limitations.push('NOT_RUN_WITHOUT_D6: no verified D6 owner decision was bound to this run; per-case grants cannot be verified without one.');
  } else {
    limitations.push('AUTHORITY_PROVENANCE_UNVERIFIED: the D6 decision record is byte-verified against its declared digest and checked against the revocation registry, but local verification cannot authenticate the external approver (t6-qualification precedent).');
  }
  if (snapshotManifest.fidelityMode === 'DB_ONLY') {
    limitations.push(`DB_ONLY snapshot: blob store NOT_CAPTURED (${snapshotManifest.components.blobStore.reason}); blob-dependent evidence is NOT_EVALUATED, not verified-absent.`);
  }
  if (snapshotIntegrityFailed) {
    limitations.push(`FULL_FIDELITY integrity FAILED: ${snapshotIntegrityFailures.length} declared blob payload(s) missing or digest-mismatched — the declared snapshot is not trustworthy and every path is blocked.`);
  }
  if (redaction.redacted) {
    limitations.push('Redacted public copy: structural audit only; all paths NOT_EVALUATED (SPEC §6.3).');
  }
  if (options.fixture === true) {
    limitations.push('Fixture mode declared: the caller asserts this input is synthetic; the report must not be cited as a real-data probe.');
  }
  // Review round 2: disclose preview-only gaps whenever ANY sample is
  // replay-ready (the earlier gate required ALL paths READY, which hid the
  // gap in mixed batches behind an unrelated blocked sample).
  if (pathResults.PIPELINE_REPLAY.ready > 0 && previewReadyWithPartialToolOutputs(counts)) {
    limitations.push('PIPELINE_REPLAY READY with partial tool outputs: TOOL_RESULT_* codes do not block replay (CONTRACT §2.4 — the production entry reads the same preview); sample completeness is INCOMPLETE and full tool outputs are not in this snapshot.');
  }
  const reportOk = allRequestedReady
    && !snapshotIntegrityFailed
    && d6Grant !== null
    && redaction.redacted === false
    && invalidPlanReasons.length === 0
    && (forwardValidation === null || forwardValidation.status === 'PASS');

  const report = {
    schema: REPORT_SCHEMA,
    ok: reportOk,
    reportGenerated: true,
    executionStatus: 'COMPLETED', // any run that reaches report assembly completed; earlier failures exit before any report exists
    admissionStatus,
    integrityStatus,
    authorizationStatus,
    redactionStatus,
    pathResults,
    limitations,
    evidenceRefs: {
      inputDatasetSha256: dataset.sha256,
      snapshotManifestSha256: snapshotManifest.manifestSha256,
      snapshotManifestFile: snapshotManifest.file,
      blobManifestSha256,
      d6DecisionSha256: d6Grant !== null ? d6Grant.fileSha256 : null,
      decisionRevocationsRegistry: revocations.file,
    },
    inputDatasetSha256: dataset.sha256,
    probe: {
      script: 'scripts/dev/pd-lab/admission-probe.mjs',
      sha256: PROBE_VERSION_SHA256,
      snapshotCoverage: 'openclaw-trajectory-store-first-version (TECH §5.2)',
      fixtureMode: options.fixture === true,
    },
    dataset: {
      file: options.dataset,
      sha256: dataset.sha256,
      frozenAt: dataset.frozenAt,
      sampleCount: dataset.samples.length,
      redactedPublicCopy: redaction.redacted,
      ...(redaction.redacted ? { redactionMarkerFields: redaction.markerFields, redactionMarkerCount: redaction.markerCount } : {}),
    },
    snapshot: {
      dir: snapshotDir,
      manifest: {
        schema: SNAPSHOT_MANIFEST_SCHEMA,
        file: snapshotManifest.file,
        sha256: snapshotManifest.manifestSha256,
        snapshotId: snapshotManifest.snapshotId,
        fidelityMode: snapshotManifest.fidelityMode,
        capturedAt: snapshotManifest.capturedAt,
        consistencyStatus: snapshotManifest.consistencyStatus,
        decisionRefs: snapshotManifest.decisionRefs,
        captureExecutor: snapshotManifest.captureExecutor,
        captureToolVersion: snapshotManifest.captureToolVersion,
      },
      stateDb: {
        declaredSha256: snapshotManifest.components.stateDb.sha256 ?? null,
        sizeBytes: snapshotManifest.components.stateDb.status === 'CAPTURED' ? snapshotManifest.components.stateDb.sizeBytes : null,
        verified: snapshotManifest.components.stateDb.status === 'CAPTURED',
      },
      trajectoryDb: { sha256: trajectorySha256, sizeBytes: statSync(trajectoryDbPath).size },
      blobStore: snapshotManifest.components.blobStore,
      blobManifestSha256,
      blobCount: blobManifest !== null ? blobManifest.byRef.size : 0,
      blobPayloadIntegrity: blobManifest !== null
        ? {
            declared: blobManifest.byRef.size,
            verified: blobManifest.byRef.size - snapshotIntegrityFailures.length,
            failed: snapshotIntegrityFailed,
            failures: snapshotIntegrityFailures.slice(0, 20),
          }
        : null,
      consistencyStatus: blobManifest !== null && typeof blobManifest.raw.consistencyStatus === 'string'
        ? blobManifest.raw.consistencyStatus
        : snapshotManifest.consistencyStatus,
      readPlan: dbAccess.plan,
      stagedRead: {
        used: dbAccess.staged !== null,
        copiedWal: dbAccess.staged !== null ? dbAccess.staged.copyWal : null,
        cleanup: stagedCleanup,
      },
      prefixEvidence: {
        sources: referenceSourceCapabilities.map((src) => ({ source: src.source, available: src.available, tableExists: src.tableExists, columnsPresent: src.columnsPresent })),
        coverageComplete: prefixEvidenceCoverageComplete,
      },
    },
    forwardValidation: forwardValidation === null ? { status: 'NOT_EVALUATED', reason: 'no versioned forward input contract was supplied; historical input semantics unchanged' } : {
      schema: FORWARD_INPUT_SCHEMA,
      file: forwardInput.file,
      sha256: forwardInput.sha256,
      ...forwardValidation,
    },
    inputs: {
      expectationsFile: options.expectations ?? null,
      authorizationsFile: options.authorizations ?? null,
      crossSessionReviewFile: options['cross-session-review'] ?? null,
      verifySourceGroupsFile: options['verify-source-groups'] ?? null,
      studyPurpose,
      authorizationEvaluatedAt: evaluatedAtIso,
    },
    counts,
    sourceGroups: sourceGroupsSummary,
    invalidPlan: invalidPlanReasons,
    realDataProbe: d6Grant !== null
      ? {
          // P1-6 positive path: reached ONLY through a verified D6 decision
          // whose frozen datasetSha256 equals this dataset's digest (the
          // loader fails closed otherwise). The binding is echoed in full
          // so downstream T6 qualification can re-verify report <-> D6
          // consistency mechanically. DV8: a snapshot-pinned decision must
          // match the trajectory.db this run actually opened — checked
          // here, at the single point where the snapshot bytes are known.
          // Review (CodeRabbit major, round 1): a --fixture run is NOT a
          // real-data execution even when it binds a (test) D6 decision —
          // reporting RAN_WITH_D6 would let a synthetic report pass T6's
          // real-data authorization check. The fixture-exercise state is a
          // distinct closed-set value T6 does not recognize, so it fails
          // T6's real-data gate by construction.
          status: options.fixture === true ? 'RAN_WITH_D6_FIXTURE_EXERCISE' : 'RAN_WITH_D6',
          d6Decision: {
            file: d6Grant.file,
            sha256: d6Grant.fileSha256,
            decisionId: d6Grant.decisionId,
            purpose: d6Grant.purpose,
            approvalEvidence: d6Grant.approvalEvidence,
            effectiveAt: d6Grant.effectiveAt,
            expiresAt: d6Grant.expiresAt,
            decidedBy: d6Grant.decidedBy,
            decidedAt: d6Grant.decidedAt,
            datasetSha256: d6Grant.parameters.datasetSha256,
          },
          probeScope: {
            dataset: options.dataset,
            datasetSha256: dataset.sha256,
            sampleCount: dataset.samples.length,
            sampleRange: d6Grant.parameters.sampleRange,
            storageScope: d6Grant.parameters.storageScope,
            dataSource: d6Grant.parameters.dataSource,
            retentionDays: d6Grant.parameters.retentionDays,
            snapshotDir,
            snapshotTrajectorySha256: trajectorySha256,
          },
          result: 'full-fidelity admission probe executed under the bound D6 authorization',
          ...(d6Grant.parameters.trajectoryDbSha256 !== undefined
            ? {
                snapshotBinding: {
                  authorizedTrajectoryDbSha256: d6Grant.parameters.trajectoryDbSha256,
                  matches: true, // a mismatch failed closed before the report
                },
              }
            : {}),
        }
      : options.fixture === true
        ? {
            status: 'NOT_RUN_WITHOUT_D6',
          }
        : {
            status: 'RAN_LOCAL_OWNER',
            result: 'local read-only admission probe executed in single-owner mode without D6 file',
          },
    perSample,
  };

  // Atomic write-once creation: the plain mkdir (no recursive) is the
  // exclusive-create gate — a concurrent run loses loudly here instead of
  // sharing (or overwriting) another run's output directory.
  try {
    mkdirSync(options.out);
  } catch (error) {
    structuralFailure('out_already_exists', 'output directory could not be created exclusively; the probe is write-once and never overwrites a previous run', {
      out: options.out,
      cause: String(error?.message ?? error),
    });
  }
  const queuePath = path.join(options.out, 'remediation-queue.json');
  const groupsOutPath = options['verify-source-groups']
    ? null
    : path.join(options.out, 'source-groups.json');
  writeFileSync(path.join(options.out, 'admission-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(queuePath, `${JSON.stringify({ schema: 'pd-lab-remediation-queue.v1', entries: remediationQueue }, null, 2)}\n`, 'utf8');
  if (groupsOutPath) {
    writeFileSync(groupsOutPath, `${JSON.stringify(sourceGroups, null, 2)}\n`, 'utf8');
  }

  const summary = {
    ok: reportOk,
    admissionStatus,
    integrityStatus,
    authorizationStatus,
    redactionStatus,
    fidelityMode: snapshotManifest.fidelityMode,
    outDir: options.out,
    sampleCount: dataset.samples.length,
    completeness: counts.completeness,
    paths: Object.fromEntries(PATHS.map((p) => [p, counts.paths[p]])),
    sourceGroupCount: sourceGroupsSummary.groupCount,
    independentSourceGroupCount: sourceGroupsSummary.independentSourceGroupCount,
    invalidPlanCount: invalidPlanReasons.length,
    remediationQueueCount: remediationQueue.length,
    redactedPublicCopy: redaction.redacted,
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);

  if (invalidPlanReasons.length > 0) {
    process.exit(3); // CONTRACT §3: incomplete mapping blocks the scoring plan
  }
}

// Run as a CLI only — the module is also imported for its exported helpers
// (sourceGroupsDigestOf is the canonical source-groups digest, reused by
// t6-qualification.mjs for mechanical re-derivation).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
