import { createHash } from 'node:crypto';
import { collectArtifactEvidenceSourceRefs, assertArtifactEvidenceAuthorized } from '../source-authorization-boundary.js';
import { assembleOwnerBriefInput, type BriefSubjectRows } from './owner-brief-input.js';
import { OWNER_BRIEF_GLOSSARY } from './glossary.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from './prompts.js';
import { buildBrieferInput, buildTemplatedBrief, compileGlossary, computeReadGate, splitSentences, validateBriefOutput, validateTemplated } from './ownerbrief.js';

const G = compileGlossary(OWNER_BRIEF_GLOSSARY);
const contract = createHash('sha256').update(JSON.stringify([BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT, OWNER_BRIEF_GLOSSARY, 2])).digest('hex');
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Reconstruct the wire form and run the same validator against CURRENT inputs.
// Stored JSON is never itself a trusted view or a source for an execution note.
function wire(value: unknown) {
  if (!object(value) || !object(value.whatHappened) || !object(value.afterAdoption)
    || !Array.isArray(value.whatHappened.points) || !Array.isArray(value.costAndRisk)) return null;
  return {
    claim: value.claim, lead: value.whatHappened.lead, afterAdoption: value.afterAdoption.text,
    recommendation: value.recommendation, unknowns: value.unknowns,
    points: value.whatHappened.points.map((p: unknown) => object(p) && object(p.ref) && Array.isArray(p.ref.targets)
      ? { text: p.text, evidence: p.ref.targets.map((t: unknown) => object(t) && t.kind === 'incident_sentence' && typeof t.index === 'number' ? 'E' + (t.index + 1) : null) } : null),
    risks: value.costAndRisk.map((r: unknown) => object(r) && Array.isArray(r.sources)
      ? { text: r.text, severity: r.severity, from: r.sources.map((x: unknown) => object(x) ? x.handle : null) } : null),
  };
}

function prepare(rows: BriefSubjectRows) {
  const data = assembleOwnerBriefInput(rows, G);
  if (!data.ok) throw new Error(data.reason);
  const { principle, context, subject } = data;
  const input = buildBrieferInput(principle, context);
  if (input.inputIssues?.length || data.notes.some(n => ['list_entries_dropped','rule_policy_unreadable'].includes(n.code))) throw new Error('owner_brief_input_incomplete');
  const digest = createHash('sha256').update(JSON.stringify([contract, subject, rows.approvalArtifactContentJson,
    principle, input, rows.evidenceSourceRefs])).digest('hex');
  const taskId = 'owner-brief-' + digest;
  const events = splitSentences(principle.incident);
  const risks = [...(principle.gaps ?? []), ...(principle.mismatches ?? []), ...(principle.risks ?? [])];
  function project(stored: unknown, status: 'pending' | 'failed' | 'stale' | 'ready') {
    let brief = buildTemplatedBrief(principle, context, G);
    if (!validateTemplated(brief).ok) throw new Error('owner_brief_template_invalid');
    if (status === 'ready') {
      if (!object(stored) || stored.kind !== 'owner_brief' || stored.schemaVersion !== 1 || !object(stored.subject)
        || stored.subject.approvalId !== subject.approvalId || stored.subject.artifactId !== subject.artifactId
        || stored.subject.principleId !== subject.principleId || stored.subject.channel !== subject.channel
        || !object(stored.generation) || !object(stored.brief) || stored.generation.origin !== stored.brief.origin
        || JSON.stringify(stored.brief.derivedFrom) !== JSON.stringify(input.derivedFrom)) throw new Error('owner_brief_binding_invalid');
      if (stored.brief.origin === 'generated') {
        const valid = validateBriefOutput(wire(stored.brief), input, G);
        if (!valid.ok || (stored.generation.rewritten ? stored.generation.rewriteReviewVerdict : stored.generation.reviewVerdict) !== 'pass') throw new Error('owner_brief_validation_failed');
        ({ brief } = valid);
      } else if (stored.brief.origin !== 'templated') throw new Error('owner_brief_origin_invalid');
    }
    const gate = computeReadGate(brief, { stale: status === 'stale' });
    return { subject, digest, status, brief, gate, events, risks, statement: principle.statement, execution: input.facts.enforcement.text };
  }
  return { taskId, project };
}
export const ownerBrief = { prepare, collectArtifactEvidenceSourceRefs, assertArtifactEvidenceAuthorized };
