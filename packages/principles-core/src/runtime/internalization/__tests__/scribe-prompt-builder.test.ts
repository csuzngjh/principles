import { describe, it, expect } from 'vitest';
import { ScribePromptBuilder, buildScribeProtocolInstruction, SCRIBE_PROMPT_CONTRACT_VERSION } from '../scribe-prompt-builder.js';

describe('ScribePromptBuilder (PRI-109)', () => {
  const builder = new ScribePromptBuilder();

  const defaultInput = {
    taskId: 'scribe-001',
    contextHash: 'ctx-abc',
    sourcePhilosopherArtifactId: 'pi-art-phil-001',
    philosopherArtifact: {
      taskId: 'phil-001',
      thesis: 'Test thesis',
      principleCandidate: { title: 'T', rationale: 'R', scope: 'S', confidence: 0.9 },
    },
  };

  // Shared-contract note (PRI-888): message/source-id payload round-trip,
  // JSON-only + confidence directives (against buildScribeProtocolInstruction()),
  // systemPrompt=instruction composition input fields, promptContractVersion and
  // purity for this builder now run in peer-prompt-builder-contract.test.ts.
  // The exact systemPrompt === buildScribeProtocolInstruction() comparator pin
  // stays here (composition contract).

  it('systemPrompt carries the scribe instruction (PRI-633)', () => {
    const { systemPrompt } = builder.buildPrompt(defaultInput);
    const expectedInstruction = buildScribeProtocolInstruction();
    expect(systemPrompt).toBe(expectedInstruction);
  });

  // ── PRI-816 (R-01): authoritative sourceDreamerArtifactId in prompt input ──

  it('promptInput carries sourceDreamerArtifactId when provided (PRI-816)', () => {
    const { promptInput, message } = builder.buildPrompt({
      ...defaultInput,
      sourceDreamerArtifactId: 'pi-art-dreamer-001',
    });
    expect(promptInput.sourceDreamerArtifactId).toBe('pi-art-dreamer-001');
    const parsed = JSON.parse(message) as { sourceDreamerArtifactId?: string };
    expect(parsed.sourceDreamerArtifactId).toBe('pi-art-dreamer-001');
  });

  it('promptInput omits sourceDreamerArtifactId when not provided (pre-PRI-508 compat)', () => {
    const { promptInput, message } = builder.buildPrompt(defaultInput);
    expect(Object.hasOwn(promptInput, 'sourceDreamerArtifactId')).toBe(false);
    const parsed = JSON.parse(message) as { sourceDreamerArtifactId?: string };
    expect(Object.hasOwn(parsed, 'sourceDreamerArtifactId')).toBe(false);
  });

  it('instruction leaves deterministic lineage and time to the runner (PRI-816)', () => {
    const instruction = buildScribeProtocolInstruction();
    expect(instruction).toContain('Do not emit taskId, sourcePhilosopherArtifactId, sourceTrace or generatedAt');
    expect(instruction).toContain('input.sourceDreamerArtifactId');
    for (const field of ['taskId', 'sourcePhilosopherArtifactId', 'sourceTrace', 'generatedAt']) {
      expect(instruction).not.toContain(`"${field}":`);
    }
    // The old "scrape from philosopher artifact" instruction must be gone.
    expect(instruction).not.toContain('from philosopher artifact if available');
  });
});

// ── PRI-838: formation evidence in the scribe prompt contract ───────────────

describe('ScribePromptBuilder — PRI-838 formation evidence', () => {
  const builder = new ScribePromptBuilder();

  const baseInput = {
    taskId: 'scribe-838',
    contextHash: 'ctx-838',
    sourcePhilosopherArtifactId: 'pi-art-phil-838',
    sourceDreamerArtifactId: 'pi-art-dreamer-838',
    philosopherArtifact: { taskId: 'phil-838', thesis: 'T', sourceDreamerArtifactId: 'pi-art-dreamer-838' },
  };

  const formationContext = {
    version: 'formation-context.v1',
    dreamerProposals: [
      {
        candidateIndex: 1,
        priorityRank: 1,
        badDecision: 'agent guessed the contract from examples',
        betterDecision: 'read the authoritative contract first',
        rationale: 'guessing drifts silently',
        confidence: 0.9,
        riskLevel: 'low',
        strategicPerspective: 'evidence-first',
      },
    ],
    dreamerContextRefs: ['pi-art-pain-838'],
    sourceDiagnosis: {
      artifactId: 'pi-art-diag-838',
      taskId: 'diag-router-838',
      stage: 'diag_router',
      rootCause: 'Assumption: contract inferred from examples',
      summary: 'contract guessed',
      violatedPrinciples: [{ principleId: 'T-03', title: 'Evidence first', rationale: 'read, do not guess' }],
      evidence: [{ sourceRef: 'trajectory://s-1/t-4', note: 'wrote config without reading contract' }],
      recommendations: ['[principle] read the authoritative contract'],
      confidence: 0.8,
      omittedFields: [],
    },
    provenance: {
      sourceDreamerArtifactId: 'pi-art-dreamer-838',
      sourceDreamerTaskId: 'dreamer-838',
      sourceDiagnosisArtifactId: 'pi-art-diag-838',
      sourceDiagnosisTaskId: 'diag-router-838',
      sourcePainId: 'pain-838',
      lineageArtifactIds: ['pi-art-diag-838'],
    },
    truncationNotes: [],
  };

  it('promptContractVersion v12 preserves Prompt V2 default-first facts with the SIA v1.2 strategic surface', () => {
    expect(SCRIBE_PROMPT_CONTRACT_VERSION).toBe('scribe-output-v1.prompt.v12');
    const instruction = buildScribeProtocolInstruction();
    expect(instruction).toContain('"requiredFacts": []');
    expect(instruction).toContain('The DEFAULT is an empty requiredFacts array');
  });

  // ── prompt.v6 (2026-10-12 r6): Owner-source grounding + narrowing disclosure ──
  // Live-chain evidence (p1-final r4 chain, 2026-10-12): the Dreamer proposed a
  // "persisted Owner write-confirmation records" mechanism that appears NOWHERE
  // in the Owner's pain text; the diagnosis carried it only as an implementation
  // RECOMMENDATION (a design proposal). The scribe then wrote it into
  // intentContract.targetBehavior / validationExpectation as if Owner-mandated;
  // the evaluator (treating the contract as the DEFINITION of correctness)
  // demanded a check the RuleHost input contract cannot express and the chain
  // died at the round cap. The same chain silently narrowed the Owner's
  // "ALL protected/ access (including read-only ls) requires confirmation" to
  // write-only gating with no disclosure. v6 obliges the scribe to:
  //  (a) ground contract requirements in the diagnosis's OWNER-attributed
  //      statements (rootCause / summary / violatedPrinciples / evidence), never
  //      in the diagnosis's implementation recommendations (design proposals);
  //  (b) never present a derived mechanism as Owner-mandated — a carried
  //      mechanism must be marked in risks as derived;
  //  (c) declare every Owner-attributed requirement NOT carried into the
  //      contract with a structured `owner_requirement_gap:` risks entry.
  it('states the OWNER-SOURCE GROUNDING obligations in the intent-contract section (prompt.v7)', () => {
    const instruction = buildScribeProtocolInstruction();
    expect(instruction).toContain('OWNER-SOURCE GROUNDING');
    // r6 review fix (P1-2): gaps go into the STRUCTURED ownerRequirementGaps
    // field (machine-consumed), not a free-text risks prefix.
    expect(instruction).toContain('ownerRequirementGaps');
    expect(instruction).toContain('MUST NOT be presented as Owner-mandated');
  });

  it('grounds the obligations in formation evidence terminology and scope (prompt.v6)', () => {
    const instruction = buildScribeProtocolInstruction();
    // The obligation names the authority hierarchy: Owner-attributed diagnosis
    // statements are the requirement source; implementation recommendations are
    // derivative design proposals.
    expect(instruction).toContain('Owner-attributed statements');
    expect(instruction).toContain('implementation recommendations');
    // The disclosure duty is conditional on evidence presence, mirroring the
    // existing "source intent UNAVAILABLE" idiom.
    expect(instruction).toContain('when formation evidence is present');
  });

  // PD_PROMPT_CAPACITY_V1 R-B1: the statement is the only budget-capped
  // injected text, so the prompt demands the shortest sufficient wording that
  // keeps trigger / action / exception — without a hard cap or truncation.
  it('carries the statement-brevity requirement (R-B1) in the system prompt', () => {
    const { systemPrompt } = builder.buildPrompt(baseInput);
    expect(systemPrompt).toContain('PD_PROMPT_CAPACITY_V1 R-B1');
    expect(systemPrompt).toContain('SHORTEST wording that stays sufficient');
    expect(systemPrompt).toContain('trigger condition');
    expect(systemPrompt).toContain('required action');
    expect(systemPrompt).toContain('necessary exception');
    expect(systemPrompt).toContain('rationale, evidence, and history belong in principleDraft.rationale');
    // 不引入硬性字数上限或静默截断（内容验证与宿主容量预检分离）。
    expect(systemPrompt).not.toMatch(/statement MUST be less than \d+ chars/i);
    expect(systemPrompt).not.toContain('truncate the statement');
  });

  it('carries formationContext in the payload when provided', () => {
    const { promptInput, message } = builder.buildPrompt({ ...baseInput, formationContext });
    expect(promptInput.formationContext).toBeDefined();
    const parsed = JSON.parse(message) as { formationContext?: typeof formationContext };
    expect(parsed.formationContext?.dreamerProposals).toHaveLength(1);
    expect(parsed.formationContext?.sourceDiagnosis?.rootCause).toContain('Assumption:');
    expect(parsed.formationContext?.provenance.sourcePainId).toBe('pain-838');
  });

  it('appends the formation-evidence addendum to the system prompt when provided', () => {
    const { systemPrompt } = builder.buildPrompt({ ...baseInput, formationContext });
    expect(systemPrompt).toContain('ADDITIONAL CONTEXT (formation evidence recovery)');
    expect(systemPrompt).toContain('formationContext.sourceDiagnosis');
    expect(systemPrompt).toContain('formationContext.dreamerProposals');
    expect(systemPrompt).toContain('formationContext.provenance');
  });

  it('reuses the frozen PRI-815 candidate-priority contract verbatim', () => {
    const { systemPrompt } = builder.buildPrompt({ ...baseInput, formationContext });
    expect(systemPrompt).toContain('CANDIDATE PRIORITY (must obey):');
    expect(systemPrompt).toContain(
      'source intent (sourceDiagnosis) > critique conclusions (philosopherArtifact) > proposals as candidate evidence (dreamerProposals).',
    );
    expect(systemPrompt).toContain('do NOT revive a proposal the critique explicitly rejected');
    expect(systemPrompt).toContain('Do NOT merge mutually exclusive proposals into one principle.');
    expect(systemPrompt).toContain('Longer output is not better');
  });

  it('omits formationContext entirely when absent (pre-PRI-838 compat)', () => {
    const { promptInput, message, systemPrompt } = builder.buildPrompt(baseInput);
    expect(Object.hasOwn(promptInput, 'formationContext')).toBe(false);
    const parsed = JSON.parse(message) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, 'formationContext')).toBe(false);
    expect(systemPrompt).not.toContain('formation evidence recovery');
  });

  it('degradation instruction is present for the absent-diagnosis case', () => {
    // Case 2/3: the model must be told to degrade rather than invent the intent.
    const { systemPrompt } = builder.buildPrompt({ ...baseInput, formationContext });
    expect(systemPrompt).toContain('the source intent is UNAVAILABLE');
  });

  it('buildScribeProtocolInstruction gates the addendum on formationEvidence', () => {
    expect(buildScribeProtocolInstruction({ formationEvidence: true })).toContain('CANDIDATE PRIORITY');
    expect(buildScribeProtocolInstruction({ formationEvidence: false })).not.toContain('CANDIDATE PRIORITY');
    expect(buildScribeProtocolInstruction()).not.toContain('CANDIDATE PRIORITY');
  });

  it('does not leak formationEvidence into the core axiom options', () => {
    // Regression guard: the option must be destructured out, not forwarded.
    const withFlag = buildScribeProtocolInstruction({ formationEvidence: true, coreGrounding: true });
    const withoutFlag = buildScribeProtocolInstruction({ coreGrounding: true });
    expect(withFlag.startsWith(withoutFlag)).toBe(true);
  });
});
