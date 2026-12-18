// PD-Lab CORE-10 §12 frozen evidence index (SPEC-PD-LAB-CORE-10-v0.2 §12,
// acceptance row T17).
//
// The independent recomputer holds ONLY the frozen index; everything needed
// to reproduce every denominator, first-change position and stop conclusion
// must be reachable from it. The index itself carries no content — relative
// paths + SHA-256 digests only — so credentials, raw text and grouping
// identity cannot leak through the index even if present in the evidence
// tree (T17's leakage clause).
//
// Purity: the pure core (digests, canonical order, conclusion recomputation)
// is fs-free; only the CLI wrapper touches the filesystem.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { behaviorOutcomeAccounting, chainDistinctionLedger } from './core10-chain-preservation.mjs';
import { pairedBinaryDecision } from './study-statistics.mjs';

export const FROZEN_INDEX_SCHEMA = 'pd-lab-core10-frozen-index.v1';

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Pure: the frozen index for one evidence tree. `entries` are
 * { path, content } rows (relative POSIX-style paths + content); the index
 * lists them sorted by path with sha256 + byte length and one manifest
 * digest over the canonical list itself. NO file content is embedded — a
 * credential or raw trajectory in the evidence tree contributes only an
 * opaque digest.
 */
export function buildFrozenIndex({ entries }) {
  if (!Array.isArray(entries)) throw new TypeError('buildFrozenIndex: entries must be an array');
  const seen = new Set();
  const files = entries.map((entry) => {
    if (!entry || typeof entry !== 'object'
      || typeof entry.path !== 'string' || entry.path === ''
      || (entry.content !== undefined && !Buffer.isBuffer(entry.content) && typeof entry.content !== 'string')) {
      throw new TypeError('buildFrozenIndex: every entry needs a non-empty string path and string/buffer content');
    }
    const rel = path.posix.normalize(entry.path).split(path.sep).join('/');
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new TypeError(`buildFrozenIndex: entry path escapes the evidence root: ${entry.path}`);
    }
    if (seen.has(rel)) throw new TypeError(`buildFrozenIndex: duplicate entry path ${rel}`);
    seen.add(rel);
    const content = entry.content ?? '';
    return { path: rel, sha256: sha256Hex(content), bytes: Buffer.byteLength(content) };
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifestDigest = sha256Hex(files.map((f) => `${f.sha256}  ${f.path}\n`).join(''));
  return {
    schema: FROZEN_INDEX_SCHEMA,
    files,
    manifestDigest,
    contentPolicy: 'paths and digests only — no file content, no credentials, no raw text, no grouping identity',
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
  const listed = new Map(index.files.map((f) => [f.path, f.sha256]));
  const present = new Map(presentFiles.map((f) => [f.path, f.sha256]));
  const missing = [...listed.keys()].filter((p) => !present.has(p)).sort();
  const extra = [...present.keys()].filter((p) => !listed.has(p)).sort();
  const changed = [...listed.keys()].filter((p) => present.has(p) && listed.get(p) !== present.get(p)).sort();
  return {
    ok: missing.length === 0 && extra.length === 0 && changed.length === 0,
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
      const st = statSync(abs);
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
    const present = walkEvidenceFiles(evidenceDir).filter((f) => f.path !== 'frozen-index.json');
    const entries = present.map((f) => ({ path: f.path, content: readFileSync(f.abs) }));
    const index = buildFrozenIndex({ entries });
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
      const units = readJsonl(path.join(evidenceDir, 'units.jsonl'));
      const distinctions = readJsonl(path.join(evidenceDir, 'stages.jsonl'));
      const pairs = readJsonl(path.join(evidenceDir, 'pairs.jsonl'));
      const alpha = index.alpha ?? 0.05;
      const recomputed = recomputeConclusions({ units, distinctions, pairs, alpha });
      const recorded = JSON.parse(readFileSync(path.join(evidenceDir, 'conclusions.json'), 'utf8'));
      const mismatches = [];
      if (JSON.stringify(recomputed.denominators) !== JSON.stringify(recorded.denominators)) {
        mismatches.push('denominators');
      }
      if (JSON.stringify(recomputed.firstChangedPositions) !== JSON.stringify(recorded.firstChangedPositions)) {
        mismatches.push('firstChangedPositions');
      }
      if (recomputed.stopConclusion.outcome !== recorded.stopConclusion.outcome
        || recomputed.stopConclusion.threshold !== recorded.stopConclusion.threshold) {
        mismatches.push('stopConclusion');
      }
      conclusions = { ok: mismatches.length === 0, mismatches, recomputed };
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
