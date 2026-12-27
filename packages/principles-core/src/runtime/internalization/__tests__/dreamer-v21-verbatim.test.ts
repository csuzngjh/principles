/**
 * PD-SPEC-001 round 2 — immutable Dreamer V2.1 template / V2.2 wire projection.
 *
 * Owner directive: "Prompt V2.1 必须使用本指令提供的原文。不得让本地 AI 自行
 * 重新创作、缩写、润色、删除或替换任何规则。"
 *
 * The committed snapshot
 * `experiment/prompt-v2/snapshots/dreamer-v2.1-prompt-template.txt` was
 * extracted programmatically from the Owner instruction (no manual
 * transcription; provenance SHA-256 recorded by
 * experiment/prompt-v2/scripts/extract-dreamer-v21-template.mjs). This test
 * rebuilds the instruction across every dynamic-assembly combination and
 * requires byte equality with the immutable snapshot after applying the narrowly
 * Owner-approved V2.2 deterministic output projection (2026-12-26) and then
 * substituting the two dynamic blocks. All other text stays byte-identical;
 * historical experiment snapshots and fingerprints remain V2.1 evidence.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildDreamerProtocolInstruction } from '../dreamer-prompt-builder.js';
import { buildCoreAxiomBlock } from '../../core-principles/core-axiom-block.js';
import { buildLanguageDirective } from '../../language-directive.js';
import type { CoreAxiomBlockOptions } from '../../core-principles/core-axiom-block.js';
import type { OutputLanguage } from '../../language-directive.js';

const SNAPSHOT_URL = new URL(
  '../../../../../../experiment/prompt-v2/snapshots/dreamer-v2.1-prompt-template.txt',
  import.meta.url,
);

// Line-ending normalization only: git checkout may materialize CRLF; the
// template content itself is compared byte-for-byte after this normalization.
const SNAPSHOT = readFileSync(fileURLToPath(SNAPSHOT_URL), 'utf8').replace(/\r\n/g, '\n');

if (!SNAPSHOT.includes('${coreAxiomsBlock}') || !SNAPSHOT.includes('${languageDirective}')) {
  throw new Error(
    'dreamer-v2.1-prompt-template.txt is missing the dynamic placeholders — ' +
      'the snapshot is corrupt or was replaced; regenerate it with ' +
      'extract-dreamer-v21-template.mjs before running this suite.',
  );
}

/**
 * V2.2 is not a replacement golden. Its ONLY authorized changes to the
 * frozen V2.1 template move four deterministic fields from model output to
 * the runner. Remove the corresponding example fields and exact clauses;
 * the model still owns every candidate, contextRefs and sourcePrincipleId.
 * All other characters (including example candidate content) are tested.
 */
function projectV22Template(template: string): string {
  return template
    .replace('{"valid":true,"taskId":"task-dreamer-001",', '{')
    .replace(',"generatedAt":"<current ISO-8601 timestamp>"}', '}')
    .replace('OUTPUT CONTRACT — MUST REMAIN UNCHANGED:', 'MODEL OUTPUT CONTRACT (V2.2) — omit valid, taskId, generatedAt and sourcePainId (runner-owned):')
    .replace('- valid MUST be true on success.\n', '')
    .replace('- taskId MUST match the input taskId exactly.\n', '')
    .replace('- generatedAt MUST be the actual current ISO-8601 timestamp, not a placeholder.\n', '')
    .replace('- Do NOT invent sourcePainId. Only use an identifier supplied by authoritative upstream evidence; otherwise omit it.\n', '');
}

/** Substitute the two dynamic blocks into the precise V2.2 projection. */
function expectedFor(opts: CoreAxiomBlockOptions & { outputLanguage?: OutputLanguage }): string {
  const axioms = buildCoreAxiomBlock(opts);
  const language = buildLanguageDirective(opts.outputLanguage, 'dreamer');
  // Function-form replacement: the dynamic blocks must never be interpreted
  // as replacement patterns ($&, $1, ...).
  return projectV22Template(SNAPSHOT).replace('${coreAxiomsBlock}', () => axioms).replace('${languageDirective}', () => language);
}

/**
 * SIA v1.2 is an additive strategic-governance layer around the frozen V2.1
 * Owner template. Strip only that explicitly versioned layer before asserting
 * byte identity with the V2.2 projection; the committed experiment snapshot itself remains immutable.
 */
function stripSiaV12Extensions(instruction: string): string {
  const withoutDualAnchor = instruction.replace(
    /\n\nDUAL ANCHOR \(SIA v1\.2\):\n\n[\s\S]*?\n\n(?=EXPLORATION BEFORE SELECTION:)/,
    '\n\n',
  );
  const withoutOutputConstraint = withoutDualAnchor.replace(
    /^- strategicPerspective MUST be grounded in the strategic basis actually present in predecessorOutput.*\r?\n/m,
    '',
  );
  return withoutOutputConstraint;
}

describe('Dreamer V2.2 output projection of immutable V2.1 Owner template', () => {
  const variants: { name: string; opts: CoreAxiomBlockOptions & { outputLanguage?: OutputLanguage } }[] = [
    { name: 'plain (no axioms, no language directive)', opts: {} },
    { name: 'coreGrounding=true', opts: { coreGrounding: true } },
    { name: 'outputLanguage=en', opts: { outputLanguage: 'en' } },
    { name: 'outputLanguage=zh-CN', opts: { outputLanguage: 'zh-CN' } },
    { name: 'coreGrounding=true + outputLanguage=zh-CN', opts: { coreGrounding: true, outputLanguage: 'zh-CN' } },
  ];

  for (const v of variants) {
    it(`instruction is byte-identical outside the approved V2.2 wire projection: ${v.name}`, () => {
      const actual = buildDreamerProtocolInstruction(v.opts);
      const expected = expectedFor(v.opts);
      expect(stripSiaV12Extensions(actual)).toBe(expected);
    });
  }

  it('SIA v1.2 is an additive layer and does not rewrite the frozen V2.1 semantic template', () => {
    const actual = buildDreamerProtocolInstruction();
    // Pin the entire additive SIA layer, not just the markers stripped from the template below.
    const anchor = actual.match(/DUAL ANCHOR \(SIA v1\.2\):[\s\S]*?(?=\n\nEXPLORATION BEFORE SELECTION:)/)?.[0];
    const constraint = actual.match(/^- strategicPerspective MUST be grounded[^\n]+/m)?.[0];
    expect(createHash('sha256').update([anchor, constraint].join('\n')).digest('hex')).toBe('33ec4f5dd21be312de9fe4cc4684f13683dae7d63127e4e3bab3fb64ecdf9b73');
    expect(actual).toContain('DUAL ANCHOR (SIA v1.2)');
    expect(actual).toContain('Stage A owns strategic relevance');
    expect(actual).toContain('no strategic intent was configured for this run');
    expect(actual).toContain('strategicPerspective MUST be grounded in the strategic basis');
    expect(stripSiaV12Extensions(actual)).toBe(expectedFor({}));
  });

  it('historical V2.1 snapshot retains its original fingerprint and section structure', () => {
    expect(createHash('sha256').update(SNAPSHOT).digest('hex')).toBe('2d5ec3be58a8334cf3fa4e060da37f6f235381fb28b0d0e294392a485e77b3a6');
    expect(SNAPSHOT.length).toBeGreaterThan(5000);
    for (const section of [
      'ROLE BOUNDARY',
      'INPUT AND EVIDENCE DISCIPLINE',
      'EXPLORATION BEFORE SELECTION',
      'CANDIDATE DIVERSITY AND DISTINCTNESS',
      'CANDIDATE COUNT AND SELECTION',
      'CANDIDATE CONSTRUCTION',
      'CANDIDATE QUALITY REVIEW',
      'OUTPUT CONTRACT — MUST REMAIN UNCHANGED',
    ]) {
      expect(SNAPSHOT).toContain(section);
    }
  });
});
