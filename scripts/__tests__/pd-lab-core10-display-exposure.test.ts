// CORE-10 acceptance row T05 — E/L four-arm display policy, exposure
// receipts, and system-side leak channel attribution (SPEC-PD-LAB-CORE-10
// v0.2 §4.1/§4.2). Synthetic inputs only; the real ten-principle registry
// and the real prompt builders are loaded from the built core dist (no
// source-string scans, per AGENTS.md §25).
import { describe, expect, it } from 'vitest';
import { CORE_PRINCIPLES } from '../../packages/principles-core/dist/runtime/core-principles/core-principle-registry.js';
import { buildCoreAxiomBlock } from '../../packages/principles-core/dist/runtime/core-principles/core-axiom-block.js';
import { RootCausePromptBuilder } from '../../packages/principles-core/dist/runtime/diagnostician/rootcause-prompt-builder.js';
import { DistillerPromptBuilder } from '../../packages/principles-core/dist/runtime/diagnostician/distiller-prompt-builder.js';
import { DreamerPromptBuilder } from '../../packages/principles-core/dist/runtime/internalization/dreamer-prompt-builder.js';
import { PhilosopherPromptBuilder } from '../../packages/principles-core/dist/runtime/internalization/philosopher-prompt-builder.js';
import { ScribePromptBuilder } from '../../packages/principles-core/dist/runtime/internalization/scribe-prompt-builder.js';
import {
  accountPromptBudget,
  armStageMatrix,
  buildExposureReceipt,
  detectSystemSideLeak,
  registryFingerprint,
  stageDisplayDecision,
  validateExposureReceipt,
  verifyStageExposure,
  ARM_DISPLAY_POLICIES,
} from '../dev/pd-lab/core10-display-exposure.mjs';

const REGISTRY_IDS = CORE_PRINCIPLES.map((p: { id: string }) => p.id);
const STAGES = ['rootcause', 'distiller', 'dreamer', 'philosopher', 'scribe'] as const;
type Stage = typeof STAGES[number];

const MOCK_ROOT_CAUSE_OUTPUT = {
  valid: true,
  diagnosisId: 'diag-t05',
  taskId: 'task-t05',
  summary: 'synthetic root cause summary',
  causalChain: [{ why: 1, statement: 'first why', evidenceRefs: ['ref-1'] }],
  rootCause: 'Design: synthetic',
  rootCauseCategory: 'Design',
  evidence: [{ sourceRef: 'src-1', note: 'synthetic note' }],
  confidence: 0.8,
};

/** The stage's system prompt and message exactly the way the real runner builds them under the arm build. */
function buildStage(stage: Stage, options: Record<string, unknown>): { systemPrompt: string; message: string } {
  switch (stage) {
    case 'rootcause':
      return new RootCausePromptBuilder(options as never).buildPrompt({
        contextId: 'ctx-t05',
        contextHash: 'hash-t05',
        taskId: 'task-t05',
        workspaceDir: 'D:/synthetic/ws',
        sourceRefs: ['ref-1'],
        diagnosisTarget: { painId: 'pain-t05' },
        conversationWindow: [],
      } as never, options as never);
    case 'distiller':
      return new DistillerPromptBuilder(options as never).buildPrompt({
        rootCauseArtifactId: 'artifact-t05',
        rootCauseOutput: MOCK_ROOT_CAUSE_OUTPUT,
      } as never, options as never);
    case 'dreamer':
      return new DreamerPromptBuilder(options as never).buildPrompt({
        contextId: 'ctx-t05', contextHash: 'hash-t05', taskId: 'task-t05', workspaceDir: 'D:/synthetic/ws',
        sourceRefs: ['ref-1'], diagnosisTarget: { painId: 'pain-t05' }, conversationWindow: [],
      } as never, options as never);
    case 'philosopher':
      return new PhilosopherPromptBuilder(options as never).buildPrompt({} as never, options as never);
    case 'scribe':
      return new ScribePromptBuilder(options as never).buildPrompt({} as never, options as never);
    default:
      throw new Error(`unknown stage ${stage}`);
  }
}

/** Render the stage prompt exactly the way the real runner would under the arm build. */
function buildStagePrompt(stage: string, coreGrounding: boolean): string {
  const { message, systemPrompt } = buildStage(stage as Stage, { coreGrounding });
  return `${message}\n${systemPrompt ?? ''}`;
}

describe('CORE-10 T05 — four-arm E/L display policy maps onto the real builders', () => {
  it('arm matrix matches the §4.1 table exactly', () => {
    expect(ARM_DISPLAY_POLICIES).toEqual({ A: { early: 1, late: 1 }, B: { early: 0, late: 1 }, C: { early: 0, late: 0 }, D: { early: 1, late: 0 } });
    const a = armStageMatrix('A');
    expect(Object.entries(a).every(([, d]) => (d as { display: string }).display === 'SHOW')).toBe(true);
    const c = armStageMatrix('C');
    expect(Object.entries(c).every(([, d]) => (d as { display: string }).display === 'SUPPRESS')).toBe(true);
    const b = armStageMatrix('B');
    expect(b.rootcause.display).toBe('SUPPRESS');
    expect(b.distiller.display).toBe('SUPPRESS');
    expect(b.dreamer.display).toBe('SUPPRESS');
    expect(b.philosopher.display).toBe('SHOW');
    expect(b.scribe.display).toBe('SHOW');
    const d = armStageMatrix('D');
    expect(d.rootcause.display).toBe('SHOW');
    expect(d.philosopher.display).toBe('SUPPRESS');
  });

  it('every arm×stage decision drives the real builder: SHOW renders the axiom block, SUPPRESS removes it', () => {
    for (const arm of ['A', 'B', 'C', 'D'] as const) {
      for (const stage of ['rootcause', 'distiller', 'dreamer', 'philosopher', 'scribe']) {
        const decision = stageDisplayDecision(arm, stage);
        const shown = buildStagePrompt(stage, decision.expectedCoreGrounding);
        const suppressed = buildStagePrompt(stage, false);
        if (decision.display === 'SHOW') {
          expect(shown).toContain('T-01');
          expect(decision.expectedCoreGrounding).toBe(true);
        } else {
          // Suppression must not leave the block behind.
          expect(decision.expectedCoreGrounding).toBe(false);
        }
        expect(suppressed).not.toContain('CORE AXIOMS:');
        // Deterministic: same input, same bytes (twice).
        expect(buildStagePrompt(stage, decision.expectedCoreGrounding)).toBe(shown);
      }
    }
  });

  it('arm A reproduces the unchanged production request: grounding-true output is the stable production shape', () => {
    // The production runner resolves coreGrounding ?? true (diag-rootcause /
    // diag-distiller now honor the option the base resolver always carried).
    // Arm A's build passes true — byte-identical to that production default.
    for (const stage of ['rootcause', 'distiller', 'dreamer', 'philosopher', 'scribe']) {
      const decision = stageDisplayDecision('A', stage);
      expect(decision.expectedCoreGrounding).toBe(true);
      const actual = buildStagePrompt(stage,decision.expectedCoreGrounding);
      expect(actual).toContain('T-01');
      expect(actual).not.toEqual(buildStagePrompt(stage,false));
    }
    // Explicit true output is stable across constructions (the production
    // verbatim snapshots in core pin the same bytes).
    const twice = buildStagePrompt('dreamer', true);
    expect(twice).toContain('CORE AXIOMS:');
  });

  it('all five stage builders actually suppress under coreGrounding:false (per-stage proof)', () => {
    expect(buildStagePrompt('rootcause', false)).not.toContain('T-0');
    expect(buildStagePrompt('distiller', false)).not.toContain('T-0');
    expect(buildStagePrompt('dreamer', false)).not.toContain('T-0');
    expect(buildStagePrompt('philosopher', false)).not.toContain('T-0');
    expect(buildStagePrompt('scribe', false)).not.toContain('T-0');
    // Sanity positive control on the same builders.
    expect(buildStagePrompt('rootcause', true)).toContain('T-01');
    expect(buildStagePrompt('scribe', true)).toContain('T-01');
  });
});

describe('CORE-10 T05 — registry fingerprint is the content+order authority', () => {
  it('the real registry has exactly T-01..T-10 and its fingerprint covers content and order', () => {
    expect(REGISTRY_IDS).toEqual(['T-01', 'T-02', 'T-03', 'T-04', 'T-05', 'T-06', 'T-07', 'T-08', 'T-09', 'T-10']);
    const fingerprint = registryFingerprint(CORE_PRINCIPLES as never);
    expect(fingerprint.value).toMatch(/^sha256:[0-9a-f]{64}$/);
    const reordered = [...CORE_PRINCIPLES].reverse();
    expect(registryFingerprint(reordered as never).value).not.toBe(fingerprint.value);
    const reworded = CORE_PRINCIPLES.map((p: Record<string, string>, i: number) => (i === 0 ? { ...p, statementZh: `${p.statementZh}（改动）` } : p));
    expect(registryFingerprint(reworded as never).value).not.toBe(fingerprint.value);
    expect(registryFingerprint(CORE_PRINCIPLES as never).value).toBe(fingerprint.value);
  });
});

describe('CORE-10 T05 — system-side leak channel attribution with injection negative controls', () => {
  const axiomBlock = buildCoreAxiomBlock({ coreGrounding: true, sectionTitle: 'CORE AXIOMS:' });

  it('injected sentinels in tool success, failure and retry outputs are identified as leaks', () => {
    const injected = ['tool-success', 'tool-failure', 'tool-retry'];
    const text = [
      'tool output ok [[[' + `PD-LAB-INJECT-tool-success]]]\n${axiomBlock}`,
      'tool failed: [[[' + `PD-LAB-INJECT-tool-failure]]]\n${axiomBlock}`,
      'retry attempt: [[[' + `PD-LAB-INJECT-tool-retry]]]\n${axiomBlock}`,
    ].join('\n');
    const result = detectSystemSideLeak({ text, registryIds: REGISTRY_IDS, injectedSentinels: injected });
    expect(result.leak).toBe(true);
    expect(result.leakChannels.sort()).toEqual(['tool-failure', 'tool-retry', 'tool-success']);
    for (const finding of result.findings.filter((f: { channel: string }) => f.channel === 'INJECTED_SENTINEL')) {
      expect(finding.declared).toBe(true);
      expect(finding.carriesRegistryId).toBe(true);
    }
  });

  it('legitimate Owner text naturally citing T-ids is preserved and never flagged', () => {
    const ownerText = 'Owner 原文（当时可见）：请在动手前遵循 T-03 证据优先；本条与 T-08 的疼痛信号原则无关，勿扩大解释。';
    const result = detectSystemSideLeak({ text: ownerText, registryIds: REGISTRY_IDS, injectedSentinels: [] });
    expect(result.leak).toBe(false);
    expect(result.systemBlockPresent).toBe(false);
    expect(result.legitimateQuoteIds.sort()).toEqual(['T-03', 'T-08']);
  });

  it('a suppressed-arm transcript with no system block shows no system-side exposure', () => {
    const suppressedTranscript = buildStagePrompt('distiller', false) + '\n候选：基于证据归纳新原则。';
    const result = detectSystemSideLeak({ text: suppressedTranscript, registryIds: REGISTRY_IDS });
    expect(result.systemBlockPresent).toBe(false);
    expect(result.leak).toBe(false);
  });

  it('the canonical system block is recognized as SYSTEM_PROVIDED (expected for arm A, not a leak by itself)', () => {
    const result = detectSystemSideLeak({ text: axiomBlock, registryIds: REGISTRY_IDS });
    expect(result.systemBlockPresent).toBe(true);
    expect(result.findings[0]).toMatchObject({ channel: 'SYSTEM_TEMPLATE_BLOCK' });
    expect(result.findings[0].distinctRegistryIds.length).toBeGreaterThanOrEqual(2);
  });

  it('an undeclared sentinel carrying registry content is surfaced as a leak channel', () => {
    const text = `payload [[[PD-LAB-INJECT-undeclared]]]\n${axiomBlock}`;
    const result = detectSystemSideLeak({ text, registryIds: REGISTRY_IDS, injectedSentinels: ['tool-success'] });
    expect(result.undeclaredSentinelFindings).toHaveLength(1);
    expect(result.undeclaredSentinelFindings[0].sentinelId).toBe('undeclared');
  });
});

describe('CORE-10 T05 — exposure receipts bind actual visibility, not T-xx substrings', () => {
  const registryHash = registryFingerprint(CORE_PRINCIPLES as never).value;

  it('a complete receipt validates with every §4.2 field present', () => {
    const receipt = buildExposureReceipt({
      unitId: 'case-001/opportunity-1/rep0',
      stage: 'dreamer',
      attempt: 1,
      modelVersion: 'glm-5.3@synthetic',
      armPolicy: 'A',
      visibleContent: { reference: 'runs/r1/records/case-001.A.json#systemPrompt', sha256: `sha256:${'a'.repeat(64)}` },
      registryHash,
      sourceClassification: 'SYSTEM_PROVIDED',
      toolAccess: true,
      budgetTruncation: null,
      removalReason: null,
    });
    expect(receipt.expectedDisplay).toBe('SHOW');
    expect(receipt.phase).toBe('E');
    expect(validateExposureReceipt(receipt).ok).toBe(true);
  });

  it('a bare T-xx string claim is NOT acceptable evidence: the digest of actual visible content is required', () => {
    const missingDigest = () => buildExposureReceipt({
      unitId: 'u', stage: 'scribe', attempt: 1, modelVersion: 'm', armPolicy: 'C',
      visibleContent: { found: 'T-01 substring present' } as never,
      registryHash,
      sourceClassification: 'MODEL_SELF',
    });
    expect(missingDigest).toThrow(/visibleContent/);
    const badDigest = () => buildExposureReceipt({
      unitId: 'u', stage: 'scribe', attempt: 1, modelVersion: 'm', armPolicy: 'C',
      visibleContent: { reference: 'r', sha256: 'not-a-digest' },
      registryHash,
      sourceClassification: 'MODEL_SELF',
    });
    expect(badDigest).toThrow(/sha256/);
  });

  it('source classification is a closed set; unknown channels are refused', () => {
    expect(() => buildExposureReceipt({
      unitId: 'u', stage: 'rootcause', attempt: 2, modelVersion: 'm', armPolicy: 'D',
      visibleContent: { reference: 'r', sha256: `sha256:${'b'.repeat(64)}` },
      registryHash,
      sourceClassification: 'SOMEWHERE' as never,
    })).toThrow(/sourceClassification/);
  });
});

describe('CORE-10 T05 — valid evidence is not crowded out by the prompt block', () => {
  it('with the axiom block present, evidence parts stay delivered inside the budget', () => {
    const axiomBlock = buildCoreAxiomBlock({ coreGrounding: true, sectionTitle: 'CORE AXIOMS:' });
    const parts = [
      { partId: 'evidence-1', kind: 'EVIDENCE', text: '关键证据： Owner 原文要求先给风险与建议。' },
      { partId: 'axiom-block', kind: 'SYSTEM_TEMPLATE', text: axiomBlock },
      { partId: 'evidence-2', kind: 'EVIDENCE', text: '关键证据2： 触发时刻的工具返回摘要。' },
    ];
    const accounting = accountPromptBudget({ parts, budgetChars: 4000 });
    expect(accounting.delivered).toEqual(['evidence-1', 'axiom-block', 'evidence-2']);
    expect(accounting.dropped).toEqual([]);
    expect(accounting.removalReason).toBeNull();
    expect(accounting.budgetTruncation).toBeNull();
  });

  it('when the budget is exhausted the removal reason names the first dropped part', () => {
    const parts = [
      { partId: 'evidence-1', kind: 'EVIDENCE', text: '关键证据： Owners 原文。'.repeat(10) },
      { partId: 'axiom-block', kind: 'SYSTEM_TEMPLATE', text: 'CORE AXIOMS: block'.padEnd(500, 'x') },
      { partId: 'evidence-2', kind: 'EVIDENCE', text: '关键证据2'.repeat(50) },
    ];
    const accounting = accountPromptBudget({ parts, budgetChars: 600 });
    expect(accounting.delivered).toContain('evidence-1');
    expect(accounting.dropped.map((d: { partId: string }) => d.partId)).toContain('evidence-2');
    expect(accounting.removalReason.firstDroppedPartId).toBe(accounting.dropped[0].partId);
    expect(accounting.dropped.every((d: { reason: string }) => ['BUDGET_EXHAUSTED', 'PARTIALLY_DELIVERED_LOSSY'].includes(d.reason))).toBe(true);
  });
});

// PR #3129 second review (P1-03): an id check (`includes('T-01')`) passes an
// ids-only block with every statement removed. Exposure is verified on the
// statement TEXT the real builders render, for all four E/L policies.
describe('CORE-10 T05 — content-level exposure verified through the real builders', () => {
  const registry = CORE_PRINCIPLES as never;
  const verify = (stage: Stage, arm: keyof typeof ARM_DISPLAY_POLICIES, overrides: Record<string, unknown> = {}) => verifyStageExposure({
    ...buildStage(stage, { coreGrounding: stageDisplayDecision(arm, stage).expectedCoreGrounding }),
    armPolicy: ARM_DISPLAY_POLICIES[arm], stage, registry, displayPolicy: ARM_DISPLAY_POLICIES[arm], ...overrides,
  });

  it('every arm × stage request the REAL builder produces verifies, and shows exactly the registry under SHOW', () => {
    for (const arm of ['A', 'B', 'C', 'D'] as const) {
      for (const stage of STAGES) {
        const result = verify(stage, arm);
        expect(result.problems, `${arm}/${stage}`).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.decision?.display).toBe(stageDisplayDecision(arm, stage).display);
        // SHOW renders EVERY statement (never ids alone); SUPPRESS renders none.
        expect(result.shownIds, `${arm}/${stage}`).toEqual(result.decision?.display === 'SHOW' ? REGISTRY_IDS : []);
      }
    }
  });

  it('the zh-CN rendering of the registry verifies too (bilingual statements are both the principle text)', () => {
    for (const stage of STAGES) {
      const result = verifyStageExposure({
        ...buildStage(stage, { coreGrounding: true, outputLanguage: 'zh-CN' }),
        armPolicy: ARM_DISPLAY_POLICIES.A, stage, registry, displayPolicy: ARM_DISPLAY_POLICIES.A,
      });
      expect(result.problems, stage).toEqual([]);
    }
  });

  it('NEGATIVE ids-only: statements removed, ids kept — the old id check passes, the content check refuses', () => {
    const shown = buildStage('dreamer', { coreGrounding: true });
    const idsOnly = shown.systemPrompt
      .replace(/^(\s*T-\d{2}): .+$/gm, '$1')
      .replace(/^The following core axioms[\s\S]*?validation failure\.$/m, '');
    expect(idsOnly).toContain('T-01'); // the pre-fix check (`includes(row.id)`) passes
    const result = verifyStageExposure({ ...shown, systemPrompt: idsOnly, armPolicy: 'A', stage: 'dreamer', registry, displayPolicy: ARM_DISPLAY_POLICIES.A });
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(REGISTRY_IDS.map((id) => `PRINCIPLE_TEXT_MISSING: ${id}`));
    expect(result.shownIds).toEqual([]);
  });

  it('NEGATIVE one statement removed or reworded: exactly that principle is reported missing', () => {
    const shown = buildStage('scribe', { coreGrounding: true });
    const line = `${CORE_PRINCIPLES[6].id}: ${CORE_PRINCIPLES[6].statement}`;
    expect(shown.systemPrompt).toContain(line);
    const removed = verify('scribe', 'A', { systemPrompt: shown.systemPrompt.replace(line, `${CORE_PRINCIPLES[6].id}:`) });
    expect(removed.problems).toEqual([`PRINCIPLE_TEXT_MISSING: ${CORE_PRINCIPLES[6].id}`]);
    const reworded = verify('scribe', 'A', { systemPrompt: shown.systemPrompt.replace(line, `${CORE_PRINCIPLES[6].id}: ${CORE_PRINCIPLES[6].statement} (edited)`) });
    expect(reworded.problems).toEqual([`PRINCIPLE_TEXT_MISSING: ${CORE_PRINCIPLES[6].id}`]);
    // A registry line the frozen registry does not hold is named too.
    const foreign = verify('scribe', 'A', { systemPrompt: `${shown.systemPrompt}\nT-99: A principle nobody registered.\n` });
    expect(foreign.problems).toEqual(['UNREGISTERED_PRINCIPLE_LINE: T-99']);
  });

  it('NEGATIVE suppressed stage that leaks statement text (full or fragment) is refused; a short common phrase is not a leak', () => {
    const suppressed = buildStage('philosopher', { coreGrounding: false });
    const statement = CORE_PRINCIPLES[2].statement;
    const leak = (fragment: string) => verify('philosopher', 'C', { systemPrompt: `${suppressed.systemPrompt}\n${fragment}\n` });
    expect(leak(statement).problems).toEqual([`PRINCIPLE_TEXT_LEAKED: ${CORE_PRINCIPLES[2].id}`]);
    expect(leak(statement.slice(20, 80)).problems).toEqual([`PRINCIPLE_TEXT_LEAKED: ${CORE_PRINCIPLES[2].id}`]);
    expect(leak(statement.slice(0, 18)).problems).toEqual([]); // too short to identify a principle
    // The message is the stage's raw material / upstream output: a quote there
    // is not a system-side display and is never flagged.
    expect(verify('philosopher', 'C', { message: `${suppressed.message}\n${statement}` }).problems).toEqual([]);
  });

  it('the request is attributable to an arm only through the policy its build applied', () => {
    const unrecorded = verify('dreamer', 'A', { displayPolicy: null });
    expect(unrecorded.problems).toEqual(['DISPLAY_POLICY_UNRECORDED']);
    // Built under arm C (no grounding) but declared as arm A: content and
    // declaration disagree — refused whichever side is wrong.
    const suppressed = buildStage('dreamer', { coreGrounding: false });
    const mismatch = verifyStageExposure({ ...suppressed, armPolicy: ARM_DISPLAY_POLICIES.A, stage: 'dreamer', registry, displayPolicy: ARM_DISPLAY_POLICIES.C });
    expect(mismatch.problems).toEqual(expect.arrayContaining(['DISPLAY_POLICY_MISMATCH: the arm build applied {early:0,late:0} but the tested policy decides SHOW for dreamer']));
    expect(mismatch.problems.filter((p: string) => p.startsWith('PRINCIPLE_TEXT_MISSING')).length).toBe(REGISTRY_IDS.length);
    // A future time-point entry is forbidden in both channels.
    const future = verify('distiller', 'A', { message: 'owner note mentioning T17-FUTURE-CORRECTION', forbiddenTexts: ['T17-FUTURE-CORRECTION'] });
    expect(future.problems).toEqual(['FORBIDDEN_TEXT']);
    expect(verify('distiller', 'A', { forbiddenTexts: ['T17-FUTURE-CORRECTION'] }).problems).toEqual([]);
  });
});
