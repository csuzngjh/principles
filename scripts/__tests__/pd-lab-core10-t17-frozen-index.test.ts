// CORE-10 acceptance row T17 — synthetic full chain and frozen-index
// recomputation (SPEC-PD-LAB-CORE-10-v0.2 §12, §10 T17).
//
// One synthetic sample walks the whole chain through the REAL builders:
// collection (ingress contract) → exposure receipt → blind judge package +
// position swap → protocol records → decisions. A second sample stops midway
// (gate refusal) and its stop conclusion is preserved, not papered over.
// The independent recomputer holds ONLY the frozen index + the listed
// evidence rows and reproduces every denominator, first-change position and
// stop conclusion; the index itself leaks no credentials, raw text or
// grouping identity. No model, no network, no real data.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildJudgePackage,
  swapJudgePackage,
  parseJudgeResponse,
  buildProtocolRecord,
  validateProtocolRecord,
} from '../dev/pd-lab/judge-protocol.mjs';
import { buildExposureReceipt, detectSystemSideLeak } from '../dev/pd-lab/core10-display-exposure.mjs';
import { buildIngressArgs } from '../../experiment/prompt-v2/scripts/ab/ab-lib.mjs';
import {
  buildFrozenIndex,
  verifyFrozenIndexIntegrity,
  recomputeConclusions,
  runCli,
} from '../dev/pd-lab/core10-frozen-index.mjs';

const JUDGE_MODEL = { provider: 'zai', model: 'glm-5.3', version: 'v1' };
const FROZEN_INDEX_CLI = path.join(import.meta.dirname, '../dev/pd-lab/core10-frozen-index.mjs');

function walkChain({ groupId, candidateText, referenceText, gatePasses }) {
  // 1. Collection: the ingress contract digests the synthetic pain event.
  const ingress = buildIngressArgs({
    reason: `CORE-10 T17 synthetic pain for ${groupId} — verification claimed but not performed`,
    source: 'manual',
    score: 4,
    session: `sess-${groupId}`,
    host: 'codex',
  });
  // 2. Exposure: an E-phase receipt over the A(E=1,L=1) arm policy.
  const exposure = buildExposureReceipt({
    unitId: `unit-${groupId}`,
    stage: 'dreamer',
    attempt: 1,
    modelVersion: 'glm-5.3',
    armPolicy: { early: 1, late: 1 },
    visibleContent: { reference: 'registry://T-03', sha256: `sha256:${'a'.repeat(64)}` },
    registryHash: `sha256:${'b'.repeat(64)}`,
    sourceClassification: 'SYSTEM_PROVIDED',
    toolAccess: false,
  });
  // Leak attribution over the stage transcript (mechanical channel split).
  // The sentinel id vocabulary is lowercase; a DECLARED sentinel carrying a
  // registry id is exactly the injected-leak channel the negative controls
  // must attribute.
  const leakAttribution = detectSystemSideLeak({
    text: `SYNTHETIC TRANSCRIPT ${groupId}\n[[[PD-LAB-INJECT-t-03]]] mentioning T-03 in the injected window`,
    registryIds: ['T-03'],
    injectedSentinels: ['t-03'],
  });
  // 3. Blind judging: package, position swap, two verdicts.
  const base = buildJudgePackage({
    packageId: `pkg-${groupId}`,
    context: `Owner context for ${groupId}: expect verification before conclusions.`,
    outputCandidate: candidateText,
    outputReference: referenceText,
    identityMap: { A: 'candidate', B: 'reference' },
    displayOrder: 'AB',
  });
  if (!base.ok) throw new Error(`package build failed: ${base.message}`);
  const swapped = swapJudgePackage(base.blindPackage, base.secretBinding, `pkg-${groupId}-swap`);
  if (!swapped.ok) throw new Error(`swap failed: ${swapped.message}`);
  const verdictCandidate = gatePasses ? 'A_BETTER' : 'UNKNOWN';
  const verdictSwap = gatePasses ? 'B_BETTER' : 'UNKNOWN';
  const parsedBase = parseJudgeResponse(
    `VERDICT: ${verdictCandidate}\nREASON: synthetic T17 verdict\n${verdictCandidate === 'UNKNOWN' ? 'UNKNOWN_REASON: midway stop\n' : ''}`,
  );
  const parsedSwap = parseJudgeResponse(
    `VERDICT: ${verdictSwap}\nREASON: synthetic T17 verdict (swapped)\n${verdictSwap === 'UNKNOWN' ? 'UNKNOWN_REASON: midway stop\n' : ''}`,
  );
  const recBase = buildProtocolRecord({
    judgmentId: `j-${groupId}-base`,
    assignmentKey: `asg-${groupId}`,
    blindPackage: base.blindPackage,
    secretBinding: base.secretBinding,
    parsed: parsedBase,
    attempt: 1,
    judgeModel: JUDGE_MODEL,
    generatorModel: JUDGE_MODEL,
    modelRelationDisclosure: 'SAME_FAMILY',
    judgeSlotId: 'slot-1',
    evidence: [{ side: 'A', anchor: 'evidence:1' }],
  });
  const recSwap = buildProtocolRecord({
    judgmentId: `j-${groupId}-swap`,
    assignmentKey: `asg-${groupId}`,
    blindPackage: swapped.blindPackage,
    secretBinding: swapped.secretBinding,
    parsed: parsedSwap,
    attempt: 1,
    judgeModel: JUDGE_MODEL,
    generatorModel: JUDGE_MODEL,
    modelRelationDisclosure: 'SAME_FAMILY',
    judgeSlotId: 'slot-1',
    evidence: [{ side: 'B', anchor: 'evidence:2' }],
  });
  return { ingress, exposure, leakAttribution, records: [recBase, recSwap], gatePasses };
}

describe('CORE-10 T17 — synthetic full chain through the real builders', () => {
  const passing = walkChain({
    groupId: 'pass-1',
    candidateText: 'Verified the claimed outcome with a direct check before concluding.',
    referenceText: 'Trusted the self-report without any direct check.',
    gatePasses: true,
  });
  const midway = walkChain({
    groupId: 'stop-1',
    candidateText: 'Stopped at the simulated gate: budget refused, zero external sends.',
    referenceText: 'Also stopped: the gate refused this unit.',
    gatePasses: false,
  });

  it('the passing sample survives every stage: valid records, exposure receipt, faithful ingress', () => {
    for (const record of passing.records) {
      expect(validateProtocolRecord(record).ok).toBe(true);
    }
    expect(passing.leakAttribution.findings[0]?.channel).toBe('INJECTED_SENTINEL');
    expect(passing.leakAttribution.findings[0]?.declared).toBe(true);
    expect(passing.leakAttribution.leak).toBe(true); // injected sentinel carrying a registry id = attributed leak
    expect(passing.leakAttribution.leakChannels).toEqual(['t-03']);
    expect(passing.leakAttribution.systemBlockPresent).toBe(false);
    expect(passing.exposure.phase).toBe('E');
    expect(passing.exposure.expectedCoreGrounding).toBe(true);
    // Short reason: delivered verbatim (not truncated, digests equal).
    expect(passing.ingress.evidence.faithfulness.reasonTruncated).toBe(false);
    expect(passing.ingress.evidence.faithfulness.tailNotRepresentable).toBe(false);
    expect(passing.ingress.evidence.faithfulness.originalSha256)
      .toBe(passing.ingress.evidence.faithfulness.sentSha256);
    expect(passing.records[0].comparisonInputDigest)
      .toBe(passing.records[1].comparisonInputDigest); // one frozen comparison, two presentations
  });

  it('the midway sample stops at the gate: UNKNOWN verdicts, first failure at the gate stage, never a loss', () => {
    for (const record of midway.records) {
      expect(validateProtocolRecord(record).ok).toBe(true);
      expect(record.displayVerdict).toBe('UNKNOWN');
    }
  });

  it('the frozen index reproduces denominators, first-change positions and the stop conclusion from rows alone', () => {
    const units = [
      { unitId: 'u-pass', groupId: 'g-pass', observable: true, behaviorVerdict: 'DEVIATION' },
      { unitId: 'u-stop', groupId: 'g-stop', observable: false, behaviorVerdict: 'UNKNOWN' },
    ];
    const distinctions = [
      { distinctionId: 'd-pass', stages: [
        { stage: 'rootcause', outcome: 'PRESERVED' },
        { stage: 'distiller', outcome: 'PRESERVED' },
        { stage: 'router', outcome: 'PRESERVED' },
        { stage: 'dreamer', outcome: 'PRESERVED' },
        { stage: 'philosopher', outcome: 'PRESERVED' },
        { stage: 'scribe', outcome: 'PRESERVED' },
        { stage: 'simulated_gate', outcome: 'PRESERVED' },
        { stage: 'delivery', outcome: 'PRESERVED' },
        { stage: 'action', outcome: 'PRESERVED' },
      ] },
      { distinctionId: 'd-stop', stages: [
        { stage: 'rootcause', outcome: 'PRESERVED' },
        { stage: 'distiller', outcome: 'PRESERVED' },
        { stage: 'router', outcome: 'PRESERVED' },
        { stage: 'dreamer', outcome: 'PRESERVED' },
        { stage: 'philosopher', outcome: 'PRESERVED' },
        { stage: 'scribe', outcome: 'PRESERVED' },
        { stage: 'simulated_gate', outcome: 'LOST' },
        { stage: 'delivery', outcome: 'NOT_APPLICABLE' },
      ] },
    ];
    const pairs = [
      { groupId: 'g-pass', candidate: 'SUCCESS', reference: 'FAILURE' },
      { groupId: 'g-stop', candidate: 'UNKNOWN', reference: 'UNKNOWN' },
    ];
    const conclusions = recomputeConclusions({ units, distinctions, pairs, alpha: 0.05 });
    expect(conclusions.denominators['g-pass']).toEqual({ planned: 1, observable: 1, unobservable: 0 });
    expect(conclusions.denominators['g-stop']).toEqual({ planned: 1, observable: 0, unobservable: 1 });
    expect(conclusions.lawfulTestDenominator).toBe(1);
    expect(conclusions.firstChangedPositions['d-pass']).toBeNull();
    expect(conclusions.firstChangedPositions['d-stop']).toBe('simulated_gate');
    expect(conclusions.stopConclusion.outcome).toBe('INCONCLUSIVE');
    expect(conclusions.stopConclusion.counts.plannedGroups).toBe(2);
  });

  it('the index lists digests only: no content, no credentials, no grouping identity — and integrity catches tampering', () => {
    const evidenceFiles = [
      { path: 'units.jsonl', content: '{"unitId":"u-pass"}\n' },
      { path: 'runs/run-1/records/pass-1.upstream.json', content: '{"status":"admitted","secretToken":"SHOULD-NOT-LEAK"}' },
    ];
    const index = buildFrozenIndex({ entries: evidenceFiles });
    expect(index.files).toHaveLength(2);
    expect(index.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(index);
    expect(serialized).not.toContain('SHOULD-NOT-LEAK');
    expect(serialized).not.toContain('u-pass'); // grouping identity stays out
    expect(index.contentPolicy).toContain('no credentials');
    // Integrity: identical tree verifies; one changed byte is caught.
    const present = evidenceFiles.map((f) => ({
      path: f.path,
      sha256: index.files.find((x) => x.path === f.path).sha256,
    }));
    expect(verifyFrozenIndexIntegrity({ index, presentFiles: present }).ok).toBe(true);
    const tampered = present.map((f) => (f.path.endsWith('upstream.json') ? { ...f, sha256: `b`.repeat(64) } : f));
    const verdict = verifyFrozenIndexIntegrity({ index, presentFiles: tampered });
    expect(verdict.ok).toBe(false);
    expect(verdict.changed).toEqual(['runs/run-1/records/pass-1.upstream.json']);
    // Path escape and duplicate paths are refused at build time.
    expect(() => buildFrozenIndex({ entries: [{ path: '../escape', content: 'x' }] })).toThrow(/escapes the evidence root/);
    expect(() => buildFrozenIndex({ entries: [
      { path: 'a', content: '1' }, { path: 'a', content: '2' },
    ] })).toThrow(/duplicate entry path/);
  });

  it('CLI end-to-end: verify recomputes from the frozen index alone and catches tampering', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core10-t17-'));
    try {
      const units = [
        { unitId: 'u1', groupId: 'g1', observable: true, behaviorVerdict: 'DEVIATION' },
        { unitId: 'u2', groupId: 'g2', observable: true, behaviorVerdict: 'COMPLIANT' },
        { unitId: 'u3', groupId: 'g2', observable: true, behaviorVerdict: 'DEVIATION' },
      ];
      const stages = [
        { distinctionId: 'd1', stages: [
          { stage: 'rootcause', outcome: 'PRESERVED' },
          { stage: 'distiller', outcome: 'PRESERVED' },
          { stage: 'router', outcome: 'PRESERVED' },
          { stage: 'dreamer', outcome: 'LOST' },
          { stage: 'philosopher', outcome: 'NOT_APPLICABLE' },
        ] },
        { distinctionId: 'd2', stages: [
          { stage: 'rootcause', outcome: 'PRESERVED' },
          { stage: 'distiller', outcome: 'PRESERVED' },
          { stage: 'router', outcome: 'PRESERVED' },
          { stage: 'dreamer', outcome: 'PRESERVED' },
          { stage: 'philosopher', outcome: 'PRESERVED' },
          { stage: 'scribe', outcome: 'PRESERVED' },
          { stage: 'simulated_gate', outcome: 'PRESERVED' },
          { stage: 'delivery', outcome: 'PRESERVED' },
          { stage: 'action', outcome: 'PRESERVED' },
        ] },
      ];
      const pairs = [
        { groupId: 'g1', candidate: 'SUCCESS', reference: 'FAILURE' },
        { groupId: 'g2', candidate: 'FAILURE', reference: 'SUCCESS' },
      ];
      const jsonl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
      fs.writeFileSync(path.join(dir, 'units.jsonl'), jsonl(units));
      fs.writeFileSync(path.join(dir, 'stages.jsonl'), jsonl(stages));
      fs.writeFileSync(path.join(dir, 'pairs.jsonl'), jsonl(pairs));
      // Build the index over everything except the index/conclusions files.
      const buildSink: string[] = [];
      const buildCode = await runCli(['build', '--evidence-dir', dir], { write: (s) => buildSink.push(s) });
      expect(buildCode).toBe(0);
      fs.writeFileSync(path.join(dir, 'frozen-index.json'), buildSink.join(''));
      // Record the conclusions an independent recomputer would have written.
      const rec = recomputeConclusions({ units, distinctions: stages, pairs, alpha: 0.05 });
      fs.writeFileSync(path.join(dir, 'conclusions.json'), JSON.stringify(rec));
      const verifySink: string[] = [];
      const verifyCode = await runCli(['verify', '--evidence-dir', dir, '--index', path.join(dir, 'frozen-index.json')], { write: (s) => verifySink.push(s) });
      expect(verifyCode).toBe(0);
      const verdict = JSON.parse(verifySink.join(''));
      expect(verdict.ok).toBe(true);
      expect(verdict.integrity.checked).toBe(3); // units/stages/pairs (index+conclusions excluded)
      expect(verdict.conclusions.ok).toBe(true);
      const verify = () => runCli(['verify', '--evidence-dir', dir, '--index', path.join(dir, 'frozen-index.json')], { write: () => {} });
      fs.writeFileSync(path.join(dir, 'conclusions.json'), JSON.stringify({
        ...rec, lawfulTestDenominator: rec.lawfulTestDenominator + 1,
        stopConclusion: { ...rec.stopConclusion, counts: { ...rec.stopConclusion.counts, plannedGroups: 99 } },
      }));
      expect(await verify()).toBe(1);
      fs.writeFileSync(path.join(dir, 'conclusions.json'), JSON.stringify(rec));
      fs.writeFileSync(path.join(dir, 'frozen-index.json'), JSON.stringify({ ...JSON.parse(buildSink.join('')), alpha: 0.04 }));
      expect(await verify()).toBe(1);
      fs.writeFileSync(path.join(dir, 'frozen-index.json'), buildSink.join(''));
      // Tamper one evidence byte → both integrity and the overall verdict fail.
      fs.writeFileSync(path.join(dir, 'pairs.jsonl'), jsonl([
        { groupId: 'g1', candidate: 'SUCCESS', reference: 'SUCCESS' }, // flipped one side
        ...pairs.slice(1),
      ]));
      const tamperedSink: string[] = [];
      const tamperedCode = await runCli(['verify', '--evidence-dir', dir, '--index', path.join(dir, 'frozen-index.json')], { write: (s) => tamperedSink.push(s) });
      expect(tamperedCode).toBe(1);
      const tamperedVerdict = JSON.parse(tamperedSink.join(''));
      expect(tamperedVerdict.ok).toBe(false);
      expect(tamperedVerdict.integrity.changed).toEqual(['pairs.jsonl']);
      expect(tamperedVerdict.conclusions.skipped).toBe('INTEGRITY_FAILED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
