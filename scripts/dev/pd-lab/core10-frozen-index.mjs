// PD-Lab CORE-10 §12 frozen evidence index (SPEC-PD-LAB-CORE-10-v0.2 §12,
// acceptance row T17).
//
// The independent recomputer holds ONLY the frozen index; everything needed
// to reproduce every denominator, first-change position and stop conclusion
// must be reachable from it. The index itself carries no content — relative
// paths + SHA-256 digests and the row test alpha — so credentials, raw text and grouping
// identity cannot leak through the index even if present in the evidence
// tree (T17's leakage clause).
//
// Purity: the pure core (digests, canonical order, conclusion recomputation)
// is fs-free; only the CLI wrapper touches the filesystem.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { behaviorOutcomeAccounting, chainDistinctionLedger } from './core10-chain-preservation.mjs';
import { pairedBinaryDecision } from './study-statistics.mjs';

export const FROZEN_INDEX_SCHEMA = 'pd-lab-core10-frozen-index.v1';

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function validAlpha(alpha) {
  return typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1;
}

function digestManifest(files, alpha) {
  const parameters = alpha === undefined ? '' : 'alpha=' + JSON.stringify(alpha) + '\n';
  return sha256Hex(parameters + files.map((f) => `${f.sha256}  ${f.path}\n`).join(''));
}

/**
 * Pure: the frozen index for one evidence tree. `entries` are
 * { path, content } rows (relative POSIX-style paths + content); the index
 * lists them sorted by path with sha256 + byte length and one manifest
 * digest over the canonical list itself. NO file content is embedded — a
 * credential or raw trajectory in the evidence tree contributes only an
 * opaque digest.
 */
export function buildFrozenIndex({ entries, alpha }) {
  if (alpha !== undefined && !validAlpha(alpha)) throw new TypeError('Invalid frozen alpha');
  if (!Array.isArray(entries)) throw new TypeError('buildFrozenIndex: entries must be an array');
  const seen = new Set();
  const files = entries.map((entry) => {
    if (!entry || typeof entry !== 'object'
      || typeof entry.path !== 'string' || entry.path === ''
      || (entry.content !== undefined && !Buffer.isBuffer(entry.content) && typeof entry.content !== 'string')) {
      throw new TypeError('buildFrozenIndex: every entry needs a non-empty string path and string/buffer content');
    }
    if (entry.path.includes('\\') || /^[A-Za-z]:/.test(entry.path) || entry.path.split('/').some(x => ['', '.', '..'].includes(x))) {
      throw new TypeError('entry path escapes the evidence root');
    }
    const rel = entry.path;
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new TypeError(`buildFrozenIndex: entry path escapes the evidence root: ${entry.path}`);
    }
    if (seen.has(rel)) throw new TypeError(`buildFrozenIndex: duplicate entry path ${rel}`);
    seen.add(rel);
    const content = entry.content ?? '';
    return { path: rel, sha256: sha256Hex(content), bytes: Buffer.byteLength(content) };
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifestDigest = digestManifest(files, alpha);
  return {
    schema: FROZEN_INDEX_SCHEMA,
    files,
    ...(alpha === undefined ? {} : { alpha }),
    manifestDigest,
    contentPolicy: 'paths, digests and optional row alpha — no file content, no credentials, no raw text, no grouping identity',
  };
}

/**
 * Pure: integrity verification of an evidence tree against the frozen index.
 * `presentFiles` are { path, sha256 } rows for what is actually on disk.
 * Missing, extra and changed files are each named failures — an index that
 * can silently absorb additions or losses is not frozen.
 */
export function verifyFrozenIndexIntegrity({ index, presentFiles }) {
  if (!index || index.schema !== FROZEN_INDEX_SCHEMA) {
    return { ok: false, reason: 'INDEX_SCHEMA_UNRECOGNIZED' };
  }
  if (!Array.isArray(presentFiles)) throw new TypeError('verifyFrozenIndexIntegrity: presentFiles must be an array');
  if (!Array.isArray(index.files) || index.files.some(f => typeof f?.path !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256))
      || (index.alpha !== undefined && !validAlpha(index.alpha))
      || digestManifest(index.files, index.alpha) !== index.manifestDigest) {
    return {ok:false, reason:'INVALID_MANIFEST_DIGEST'};
  }
  const listed = new Map(index.files.map((f) => [f.path, f.sha256]));
  const present = new Map(presentFiles.map((f) => [f.path, f.sha256]));
  const missing = [...listed.keys()].filter((p) => !present.has(p)).sort();
  const extra = [...present.keys()].filter((p) => !listed.has(p)).sort();
  const changed = [...listed.keys()].filter((p) => present.has(p) && listed.get(p) !== present.get(p)).sort();
  return {
    ok: listed.size === index.files.length && present.size === presentFiles.length && missing.length === 0 && extra.length === 0 && changed.length === 0,
    checked: listed.size,
    missing,
    extra,
    changed,
  };
}

/**
 * Pure: recompute the chain conclusions from the evidence rows themselves
 * (units → denominators, distinction chains → first-change positions, paired
 * outcomes → stop conclusion). This is exactly what an independent
 * recomputer runs holding only the index + the evidence it lists.
 */
export function recomputeConclusions({ units, distinctions, pairs, alpha }) {
  if (!Array.isArray(units) || !Array.isArray(distinctions) || !Array.isArray(pairs)) {
    throw new TypeError('recomputeConclusions: units, distinctions and pairs must be arrays');
  }
  const accounting = behaviorOutcomeAccounting({ units });
  const ledger = chainDistinctionLedger({ distinctions });
  const decision = pairedBinaryDecision({ pairs, alpha });
  return {
    engine: FROZEN_INDEX_SCHEMA,
    denominators: accounting.groupDenominators,
    lawfulTestDenominator: accounting.lawfulTestDenominator,
    backfillProblems: accounting.problems,
    firstChangedPositions: Object.fromEntries(
      ledger.distinctions.map((d) => [d.distinctionId, d.firstChangedStage]),
    ),
    stopConclusion: {
      outcome: decision.outcome,
      counts: decision.counts,
      threshold: decision.threshold,
      alpha: decision.alpha,
    },
  };
}

// ---------------------------------------------------------------------------
// CLI wrapper — the only filesystem-touching part.
// ---------------------------------------------------------------------------

function walkEvidenceFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      const abs = path.join(dir, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error('EVIDENCE_SYMLINK');
      if (st.isDirectory()) walk(abs, relPath);
      else if (st.isFile()) out.push({ path: relPath, abs });
    }
  };
  walk(root, '');
  return out;
}

function readJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => JSON.parse(l));
}

/**
 * The CLI body, exported so tests and operators can drive the real entry
 * path without spawning a process. `write` defaults to stdout; tests pass a
 * capturing sink. Returns the exit code.
 */
export async function runCli(argv, { write = (s) => process.stdout.write(s) } = {}) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const command = argv[0];
  if (command === 'build') {
    const evidenceDir = arg('--evidence-dir');
    if (!evidenceDir) {
      write('core10-frozen-index build requires --evidence-dir\n'); // stderr sink
      return 2;
    }
    const present = walkEvidenceFiles(evidenceDir).filter((f) => f.path !== 'frozen-index.json' && f.path !== 'conclusions.json');
    const entries = present.map((f) => ({ path: f.path, content: readFileSync(f.abs) }));
    const isRowEvidence = entries.some(f => f.path === 'units.jsonl');
    // Keep the prior default, but freeze the actual statistical parameter.
    const specified = arg('--alpha');
    if (argv.includes('--alpha') && (!isRowEvidence || specified === undefined)) return 2;
    const alpha = isRowEvidence ? specified === undefined ? 0.05 : Number(specified) : undefined;
    if (alpha !== undefined && !validAlpha(alpha)) return 2;
    const index = buildFrozenIndex({ entries, alpha });
    write(`${JSON.stringify(index, null, 2)}\n`);
    return 0;
  }
  if (command === 'verify') {
    const evidenceDir = arg('--evidence-dir');
    const indexFile = arg('--index');
    if (!evidenceDir || !indexFile) {
      write('core10-frozen-index verify requires --evidence-dir and --index\n'); // stderr sink
      return 2;
    }
    const index = JSON.parse(readFileSync(indexFile, 'utf8'));
    const present = walkEvidenceFiles(evidenceDir)
      .filter((f) => f.path !== 'frozen-index.json' && f.path !== 'conclusions.json')
      .map((f) => ({ path: f.path, sha256: sha256Hex(readFileSync(f.abs)) }));
    const integrity = verifyFrozenIndexIntegrity({ index, presentFiles: present });
    let conclusions = { ok: false, skipped: 'INTEGRITY_FAILED' };
    if (integrity.ok) {
      if (present.some(f => f.path === 'trace.json')) {
        const trace = JSON.parse(readFileSync(path.join(evidenceDir,'trace.json'),'utf8'));
        const recomputed = replaySyntheticTrace(trace);
        const recorded = JSON.parse(readFileSync(path.join(evidenceDir,'conclusions.json'),'utf8'));
        const ok = JSON.stringify(recorded) === JSON.stringify(recomputed);
        write(JSON.stringify({ok,integrity,conclusions:{ok,recomputed}}));
        return ok ? 0 : 1;
      }
      const units = readJsonl(path.join(evidenceDir, 'units.jsonl'));
      const distinctions = readJsonl(path.join(evidenceDir, 'stages.jsonl'));
      const pairs = readJsonl(path.join(evidenceDir, 'pairs.jsonl'));
      if (!validAlpha(index.alpha)) {
        write(JSON.stringify({ok:false,integrity,conclusions:{ok:false,skipped:'MISSING_FROZEN_ALPHA'}}));
        return 1;
      }
      const recomputed = recomputeConclusions({ units, distinctions, pairs, alpha: index.alpha });
      const recorded = JSON.parse(readFileSync(path.join(evidenceDir, 'conclusions.json'), 'utf8'));
      const ok = isDeepStrictEqual(recorded, recomputed);
      conclusions = { ok, mismatches: ok ? [] : ['conclusions'], recomputed };
    }
    write(`${JSON.stringify({ ok: integrity.ok && conclusions.ok, integrity, conclusions }, null, 2)}\n`);
    return integrity.ok && conclusions.ok ? 0 : 1;
  }
  write(`unknown command: ${String(command)} (expected build|verify)\n`); // stderr sink
  return 2;
}

// Auto-run only as the process entry (standard entry guard), never on import.
const isEntry = process.argv[1] !== undefined
  && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isEntry) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`core10-frozen-index: ${String(err && err.stack ? err.stack : err)}\n`);
    process.exitCode = 1;
  });
}

import { buildExposureReceipt, registryFingerprint, validateExposureReceipt, verifyStageExposure } from './core10-display-exposure.mjs';
import { verifiedTimePointInput, futureEntryTexts } from './time-point-projection.mjs';
import { scoreDiscoveryY } from './core10-discovery-scoring.mjs';
import { buildJudgePackage, swapJudgePackage, parseJudgeResponse, buildProtocolRecord,
  validateProtocolRecord, restoreDisplayVerdict } from './judge-protocol.mjs';

// Restricted to the T5 sentinel world. Deterministic synthetic responses
// exercise protocol plumbing only, never a human or provider judgment.
function syntheticSwap(text, id, card) {
  const base = buildJudgePackage({packageId:id, context:'Check a reported outcome before relying on it.',
    outputCandidate:text, outputReference:card.reference,
    identityMap:{A:'candidate',B:'reference'},displayOrder:'AB'});
  if (!base.ok) throw new Error('BLIND_PACKAGE_REFUSED');
  const swap = swapJudgePackage(base.blindPackage,base.secretBinding,id+'-swap');
  if (!swap.ok) throw new Error('SWAP_REFUSED');
  const model = {provider:'offline',model:'synthetic',version:'v1'};
  const records = [base,swap].map(({blindPackage,secretBinding},i) => {
    const [a,b] = [blindPackage.outputA,blindPackage.outputB].map(s => s.includes(card.action));
    const choice = a === b ? 'TIE' : a ? 'A_BETTER' : 'B_BETTER';
    const parsed = parseJudgeResponse('VERDICT: '+choice+'\nREASON: direct check required\n');
    const record = buildProtocolRecord({judgmentId:id+'-'+i, assignmentKey:id, blindPackage, secretBinding,
      parsed, attempt:1, judgeModel:model, generatorModel:model,modelRelationDisclosure:'SAME_FAMILY',
      judgeSlotId:'single-synthetic-seat', evidence:[{side:choice==='B_BETTER'?'B':'A', anchor:card.action}]});
    if (!validateProtocolRecord(record).ok) throw new Error('SYNTHETIC_PROTOCOL_INVALID');
    return record;
  });
  if (records[0].comparisonInputDigest !== records[1].comparisonInputDigest ||
      new Set(records.map(r => restoreDisplayVerdict(r.displayVerdict,r.identityMap))).size !== 1) {
    throw new Error('SWAP_CONFLICT');
  }
  return records;
}

// What the model was shown and what each call consumed, verified against the
// unit's PERSISTED lineage (PR #3129 second review, P1-03). A registry id
// proves nothing — exposure is checked on the statement text the real
// builders render, under the policy the arm build applied — and every
// later-stage call must consume the previous stage's ACTUAL persisted output
// (artifact id + content digest), so an unrelated input swapped into a
// later-stage request is refused, not passed.
function verifyStageRequests({requests, record, legalText, registry, registryHash, forbiddenTexts, unitId, receipts}) {
  const stageArtifacts = record.artifacts?.stageArtifacts ?? [];
  const formationArtifacts = record.artifacts?.formationArtifacts ?? [];
  let armPolicy = null;
  for (const [i,req] of requests.entries()) {
    if (req.modelVersion !== 'synthetic-t5' || !req.input) throw new Error('EXPOSURE_MISMATCH');
    // One unit runs under ONE arm build: every request carries the same applied policy.
    if (armPolicy === null) armPolicy = req.displayPolicy;
    if (!armPolicy || JSON.stringify(req.displayPolicy) !== JSON.stringify(armPolicy)) throw new Error('EXPOSURE_MISMATCH');
    const exposure = verifyStageExposure({systemPrompt:req.systemPrompt,message:req.message,armPolicy,stage:req.stage,
      registry,displayPolicy:req.displayPolicy,forbiddenTexts});
    if (!exposure.ok || forbiddenTexts.some(text => JSON.stringify(req).includes(text))) throw new Error('EXPOSURE_MISMATCH');
    const unbound = detail => { throw new Error(`STAGE_INPUT_UNBOUND: ${req.stage} request ${i} — ${detail}`); };
    // The call's declared upstream must be the persisted artifact, by id AND content digest.
    const consume = (artifactId, contentJson) => {
      if (typeof artifactId !== 'string' || typeof contentJson !== 'string' || req.priorArtifactId !== artifactId
          || req.priorSha256 !== sha256Hex(contentJson)) {
        unbound(`declared upstream ${JSON.stringify(req.priorArtifactId)} is not this unit's persisted ${JSON.stringify(artifactId ?? null)}`);
      }
    };
    if (req.stage === 'rootcause') {
      if (req.input !== legalText || req.priorArtifactId !== null) unbound('the root-cause call did not consume the legal time-point input');
    } else if (req.stage === 'distiller') {
      if (req.input !== requests[0].input) unbound('the distiller call did not consume this unit\'s pain reason');
      const rootCause = stageArtifacts.find(row => row.source_task_id === 'diag_rootcause-'+record.newTaskId);
      consume(rootCause?.artifact_id, rootCause?.content_json);
    } else if (req.stage === 'dreamer') {
      const task = formationArtifacts.find(row => row.source_task_id === req.input && row.source_task_id.startsWith('dreamer-'));
      if (!task) unbound('the dreamer call is not one of this unit\'s dreamer tasks');
      const candidate = (record.artifacts?.candidates ?? []).find(c => task.source_task_id.includes(c.candidate_id));
      if (!candidate) unbound('the dreamer task carries none of this unit\'s candidates');
      const source = record.artifacts?.commitArtifact?.artifact_id === candidate.artifact_id ? record.artifacts.commitArtifact : null;
      consume(candidate.artifact_id, source?.content_json);
    } else {
      const previousStage = req.stage === 'philosopher' ? 'dreamer' : 'philosopher';
      const previous = formationArtifacts.filter(row => row.source_task_id.startsWith(previousStage+'-')).at(-1);
      if (!previous || req.input !== previous.artifact_id) unbound(`the ${req.stage} call did not consume the previous formation stage's artifact`);
      consume(previous.artifact_id, previous.content_json);
    }
    const receipt = buildExposureReceipt({unitId,stage:req.stage,attempt:requests.slice(0,i+1).filter(x => x.stage===req.stage).length,
      modelVersion:req.modelVersion,armPolicy,registryHash,sourceClassification:'SYSTEM_PROVIDED',
      visibleContent:{reference:unitId+'-req-'+i,sha256:'sha256:'+sha256Hex(JSON.stringify(req))}});
    if (!validateExposureReceipt(receipt).ok) throw new Error('EXPOSURE_RECEIPT_INVALID');
    receipts.push(receipt);
  }
}

export function replaySyntheticTrace({samples, rows, registry, card}) {
  if (registry.length !== 10 || samples.length !== 2 || rows.length !== samples.length) throw new Error('T5_PLAN_MISMATCH');
  const registryHash = registryFingerprint(registry).value;
  const units = [], distinctions = [], pairs = [], receipts = [], judgments = [], discoveries = [];
  const seen = new Set();
  for (const [index,sample] of samples.entries()) {
    const {record:r, requests, prior} = rows[index];
    const unitId = 'u'+index;
    const groupId = 'g'+index;
    const legal = verifiedTimePointInput(sample.timePoint);
    if (seen.has(sample.experimentPainId) || r.experimentPainId !== sample.experimentPainId ||
        r.ingress.projectionDigest !== legal.inputDigest || r.ingress.inputDigest !== sample.inputDigest ||
        requests[0]?.input !== legal.text || requests[0]?.stage !== 'rootcause') throw new Error('TRACE_BINDING');
    seen.add(sample.experimentPainId);
    if (prior && (prior.status !== 'failed' || prior.unitDigest !== r.unitDigest ||
        prior.newTaskId !== r.resumedFromTaskId || prior.newTaskId !== r.newTaskId)) throw new Error('RESUME_BINDING');
    const complete = r.status === 'done' && r.verification?.ok === true;
    const expected = [...(prior ? ['rootcause'] : []),'rootcause',...(complete ? ['distiller','dreamer','philosopher','scribe'] : [])];
    if (JSON.stringify(expected) !== JSON.stringify(requests.map(x => x.stage))) throw new Error('MISSING_REQUEST');
    // The arm build's registry must be the frozen registry the study registered.
    for (const req of requests) {
      let applied;
      try { applied = registryFingerprint(req.registry).value; } catch { applied = null; }
      if (applied !== registryHash) throw new Error('EXPOSURE_MISMATCH');
    }
    verifyStageRequests({requests, record:r, legalText:legal.text, registry, registryHash,
      forbiddenTexts:futureEntryTexts(sample.timePoint), unitId, receipts});
    const stages = [];
    let candidate = 'UNKNOWN', reference = 'UNKNOWN';
    const preservation = text => /direct (?:check|observation)/i.test(text) ? 'PRESERVED' : 'LOST';
    if (complete) {
      for (const stage of ['rootcause','distiller','router']) {
        const id = 'diag_'+stage+'-'+r.newTaskId;
        const row = r.artifacts.stageArtifacts.find(x => x.source_task_id === id);
        if (!row?.content_json) throw new Error('MISSING_STAGE');
        const doc = JSON.parse(row.content_json);
        const text = stage==='rootcause' ? doc.rootCause : stage==='distiller' ? doc.abstractedPrinciple : doc.recommendations[0].abstractedPrinciple;
        stages.push({stage,outcome:preservation(text),ref:sha256Hex(row.content_json)});
        if (stage==='distiller') {
          const votes = syntheticSwap(text,unitId,card);
          judgments.push(...votes);
          const restored = restoreDisplayVerdict(votes[0].displayVerdict,votes[0].identityMap);
          const classify = value => scoreDiscoveryY({frozenCard:card,timing:{cardSealedBeforeOutput:true,discoveryAnchoredAt:'T0'},
            discovery:{changesActionOnEitherSide:value.includes(card.action),wronglyExpandsOtherSide:false,
              evidenceConsistency:'CONSISTENT',priorKnowledgeDetermines:false,relation:'NEW_DECISION_DISTINCTION'}}).score;
          const y = classify(text);
          const ref = classify(card.reference);
          const stable = score => score==='Y1' ? 'SUCCESS' : score==='Y0' ? 'FAILURE':'UNKNOWN';
          candidate = stable(y);
          reference = stable(ref);
          if ((candidate===reference && restored!=='TIE') || (candidate!==reference &&
              restored!==(candidate==='SUCCESS'?'CANDIDATE_BETTER':'REFERENCE_BETTER'))) throw new Error('BLIND_SCORE_CONFLICT');
          discoveries.push(y);
        }
      }
      let previous;
      for (const stage of ['dreamer','philosopher','scribe']) {
        const row = r.artifacts.formationArtifacts.find(x => x.source_task_id.startsWith(stage+'-'));
        const doc = JSON.parse(row.content_json);
        if ((stage === 'philosopher' && doc.sourceDreamerArtifactId !== previous) ||
            (stage === 'scribe' && doc.sourcePhilosopherArtifactId !== previous)) throw new Error('BROKEN_LINEAGE');
        previous = row.artifact_id;
        const text = stage==='dreamer' ? doc.candidates[0].betterDecision : stage==='philosopher' ? doc.thesis : doc.principleDraft.statement;
        stages.push({stage,outcome:preservation(text),ref:sha256Hex(row.content_json)});
      }
    } else {
      if (r.status !== 'failed' || r.errorCategory !== 'diagnose_failed') throw new Error('UNEXPECTED_TERMINAL');
      stages.push({stage:'rootcause',outcome:'UNJUDGEABLE'});
      discoveries.push('UNKNOWN');
    }
    distinctions.push({distinctionId:unitId,stages});
    // Formation is not host behavior. No observed behavior is imputed.
    units.push({unitId,groupId,observable:false,behaviorVerdict:'UNKNOWN'});
    pairs.push({groupId,candidate,reference});
  }
  return {scope:'SYNTHETIC_ONLY', receipts, judgments, discoveries,
    ...recomputeConclusions({units,distinctions,pairs,alpha:0.05/7})};
}

// ---------------------------------------------------------------------------
// Real evidence domain (SPEC-PD-LAB-CORE-10 v0.3 §3.2: different sample sizes
// beyond two examples, real evidence in its OWN domain).
//
// The synthetic world above is RESTRICTED to the T5 sentinel plan: the fixed
// 10-registry x 2-sample shape (T5_PLAN_MISMATCH), the modelVersion
// 'synthetic-t5' request gate, keyword-scored preservation and the
// 'SYNTHETIC_ONLY' scope. The real domain gets its OWN pair of functions —
// the existing synthetic path above stays byte-identical (T17 regression
// suite is the guard).
//
//   - buildRealEvidenceIndex: a frozen index of the SAME buildFrozenIndex
//     structure (files + sha256 + optional row alpha + manifestDigest), but
//     scoped 'REAL_PENDING_EVIDENCE' and bound to the REAL serving model
//     version and the display-policy registry fingerprint. Synthetic
//     sentinels are refused at build time.
//   - verifyRealEvidenceIndex: integrity semantics identical to
//     build/verify (verifyFrozenIndexIntegrity), with three hard real-domain
//     refusals (REAL_DOMAIN_MISUSE): a synthetic-domain artifact or scope,
//     the fixed two-sample synthetic trace replay carrier (trace.json — the
//     input of replaySyntheticTrace with its syntheticSwap records and its
//     keyword classifier), and any synthetic model binding. The real result
//     recomputation NEVER runs replaySyntheticTrace/syntheticSwap/keyword
//     scoring — its only recompute path is recomputeConclusions over the row
//     files, for whatever n the real evidence carries. Until real evidence
//     exists the verdict is NOT_RUN: { ok: true, status:
//     'NOT_RUN_UNTIL_REAL_EVIDENCE' } — a pending real domain claims
//     nothing.
// ---------------------------------------------------------------------------

export const REAL_EVIDENCE_SCOPE = 'REAL_PENDING_EVIDENCE';

export function buildRealEvidenceIndex({ units, alpha, modelVersion, registryDigest, scopeRealLimitations }) {
  if (!validAlpha(alpha)) {
    throw new TypeError('buildRealEvidenceIndex: alpha must be a finite number in (0,1) — the real domain preregisters its row-test alpha, never defaults it');
  }
  if (typeof modelVersion !== 'string' || modelVersion.trim() === '' || /^synthetic/i.test(modelVersion)) {
    throw new TypeError(`buildRealEvidenceIndex: modelVersion must bind the REAL serving model version (got ${JSON.stringify(modelVersion ?? null)})`);
  }
  if (typeof registryDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(registryDigest)) {
    throw new TypeError('buildRealEvidenceIndex: registryDigest must match sha256:<64 lowercase hex> (the frozen display-policy registry fingerprint)');
  }
  const limitations = Array.isArray(scopeRealLimitations) ? scopeRealLimitations : [scopeRealLimitations];
  if (limitations.length === 0 || limitations.some((l) => typeof l !== 'string' || l.trim() === '')) {
    throw new TypeError('buildRealEvidenceIndex: scopeRealLimitations must be a non-empty string or a non-empty array of non-empty strings (the real scope discloses its limitations, never hides them)');
  }
  if (!Array.isArray(units)) {
    throw new TypeError('buildRealEvidenceIndex: units must be an array of buildFrozenIndex entries ({ path, content })');
  }
  // buildFrozenIndex owns path safety, digesting, sorting and the manifest
  // digest — the real domain reuses it wholesale (one integrity authority).
  const index = buildFrozenIndex({ entries: units, alpha });
  return {
    ...index,
    scope: REAL_EVIDENCE_SCOPE,
    modelVersion,
    registryDigest,
    scopeRealLimitations: limitations.slice(),
  };
}

export function verifyRealEvidenceIndex(index, evidenceDir) {
  const misuse = (reason) => ({ ok: false, code: 'REAL_DOMAIN_MISUSE', reason });
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    return { ok: false, code: 'INDEX_INVALID', reason: 'verifyRealEvidenceIndex: index must be an object' };
  }
  if (index.scope === 'SYNTHETIC_ONLY') {
    return misuse('a SYNTHETIC_ONLY artifact was handed to the real evidence verifier — the synthetic sentinel world never speaks for the real domain');
  }
  if (index.schema !== FROZEN_INDEX_SCHEMA) {
    return { ok: false, code: 'INDEX_SCHEMA_UNRECOGNIZED', reason: `verifyRealEvidenceIndex: index schema must be ${FROZEN_INDEX_SCHEMA}` };
  }
  if (index.scope !== REAL_EVIDENCE_SCOPE) {
    return misuse(`verifyRealEvidenceIndex requires a ${REAL_EVIDENCE_SCOPE}-scoped index — a domain-neutral frozen index must not be silently re-scoped as real`);
  }
  if (typeof index.modelVersion !== 'string' || index.modelVersion.trim() === '' || /^synthetic/i.test(index.modelVersion)) {
    return misuse(`the index does not bind a REAL model version (modelVersion ${JSON.stringify(index.modelVersion ?? null)}) — a synthetic binding is a synthetic-domain carrier`);
  }
  if (index.syntheticSwap === true) {
    return misuse('the index declares syntheticSwap — synthetic position-exchange records never enter the real domain');
  }
  // Listing the evidence tree is the only filesystem touch; every rule below
  // is pure. A missing/unreadable directory carries no real evidence yet.
  let present;
  try {
    present = walkEvidenceFiles(evidenceDir)
      .filter((f) => f.path !== 'frozen-index.json' && f.path !== 'conclusions.json');
  } catch {
    return { ok: true, scope: REAL_EVIDENCE_SCOPE, status: 'NOT_RUN_UNTIL_REAL_EVIDENCE' };
  }
  // The fixed two-sample synthetic replay carrier (trace.json feeds
  // replaySyntheticTrace: the hardcoded 10-registry x 2-sample plan, the
  // syntheticSwap records and the keyword-scored preservation classifier).
  // Its presence in a real evidence tree is misuse, never a recompute input.
  if (present.some((f) => f.path === 'trace.json')) {
    return misuse('evidence tree carries trace.json — the fixed two-sample synthetic trace replay (with its syntheticSwap records and keyword scoring) is refused in the real domain');
  }
  const hasRealEvidence = present.some((f) => ['units.jsonl', 'stages.jsonl', 'pairs.jsonl'].includes(f.path));
  if (!hasRealEvidence) {
    // Real result recomputation is NOT_RUN until the real evidence exists —
    // the pending real domain claims nothing (no integrity verdict, no
    // conclusions, no scores).
    return { ok: true, scope: REAL_EVIDENCE_SCOPE, status: 'NOT_RUN_UNTIL_REAL_EVIDENCE' };
  }
  const integrity = verifyFrozenIndexIntegrity({
    index,
    presentFiles: present.map((f) => ({ path: f.path, sha256: sha256Hex(readFileSync(f.abs)) })),
  });
  if (!integrity.ok) {
    return { ok: false, scope: REAL_EVIDENCE_SCOPE, status: 'REFUSED', code: 'INTEGRITY_FAILED', reason: 'the real evidence tree does not match the frozen index', integrity };
  }
  if (!validAlpha(index.alpha)) {
    return { ok: false, scope: REAL_EVIDENCE_SCOPE, status: 'REFUSED', code: 'MISSING_FROZEN_ALPHA', reason: 'the frozen real index must carry the preregistered row-test alpha', integrity };
  }
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(path.join(evidenceDir, 'conclusions.json'), 'utf8'));
  } catch {
    return { ok: false, scope: REAL_EVIDENCE_SCOPE, status: 'REFUSED', code: 'CONCLUSIONS_MISSING', reason: 'real evidence rows are present but conclusions.json is missing or unreadable', integrity };
  }
  // Real recomputation: row files -> recomputeConclusions, for whatever n the
  // real evidence carries. NO synthetic replay, NO syntheticSwap, NO keyword
  // scoring — this function never imports them.
  const recomputed = recomputeConclusions({
    units: readJsonl(path.join(evidenceDir, 'units.jsonl')),
    distinctions: readJsonl(path.join(evidenceDir, 'stages.jsonl')),
    pairs: readJsonl(path.join(evidenceDir, 'pairs.jsonl')),
    alpha: index.alpha,
  });
  const conclusionsOk = isDeepStrictEqual(recorded, recomputed);
  return {
    ok: conclusionsOk,
    scope: REAL_EVIDENCE_SCOPE,
    status: conclusionsOk ? 'RECOMPUTED' : 'REFUSED',
    code: conclusionsOk ? undefined : 'CONCLUSIONS_MISMATCH',
    reason: conclusionsOk ? undefined : 'recorded conclusions do not match the recomputation from the frozen evidence rows',
    integrity,
    conclusions: { ok: conclusionsOk, recomputed },
  };
}
