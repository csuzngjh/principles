import { createHash } from 'node:crypto';
import { deriveArtifactSummary, type SummaryRunnerKind } from './artifact-summary.js';
import {
  collectOwnerDecisionFacts,
  computeArtifactContentHash,
  deriveOwnerDecisionCapability,
  type DecisionArtifactRecord,
  type OwnerDecisionFactStore,
} from './owner-review.js';
import { hydratePITaskRecord, type OwnerResolutionAction } from './pitask-metadata.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import { renderRulePolicyCard, rulePolicyCardHostFromArtifact } from './rule-policy/rule-policy-card.js';
import {
  FORMATION_CONTEXT_VERSION,
  resolveFormationContext,
  type FormationArtifactReader,
  type FormationArtifactView,
  type FormationDiagnosisProjection,
} from './formation-context.js';

const MAX_TEXT = 600;
const MAX_ITEMS = 3;
const MAX_LINEAGE_ARTIFACTS = 16;
/** Bound for resolver degradation notes (rc-9: observable, but never a dump). */
const MAX_FORMATION_NOTES = 8;

export type DeterministicCheckStatus = 'passed' | 'failed' | 'not_run' | 'unavailable';
export type ReviewEvidenceCompleteness = 'complete' | 'partial' | 'insufficient';
export type EvidenceClass =
  | 'deterministic_check'
  | 'runtime_observation'
  | 'automated_review'
  | 'declared_case'
  | 'provenance';

export interface OwnerDecisionReviewStore extends OwnerDecisionFactStore {
  getArtifactById(artifactId: string): Promise<DecisionArtifactRecord | null>;
}

export interface OwnerEvidenceItem {
  readonly evidenceClass: EvidenceClass;
  readonly label: string;
  readonly value: string;
}

export interface BoundEvidenceManifestV1 {
  readonly schemaVersion: 'owner-review-evidence-v1';
  readonly digestAlgorithm: 'sha256';
  readonly sources: readonly {
    readonly role: 'decision' | 'scribe' | 'artificer' | 'evaluator' | 'rollout';
    readonly stableId: string;
    readonly contentHash: string;
  }[];
  readonly semanticFacts: {
    readonly completeness: ReviewEvidenceCompleteness;
    readonly deterministicStatuses: readonly {
      readonly check: string;
      readonly status: DeterministicCheckStatus;
    }[];
    readonly offeredActions: readonly OwnerResolutionAction[];
    readonly acceptRequirement: string;
    readonly briefSemanticHash: string;
  };
}

export interface EvaluatorDecisionBrief {
  readonly kind: 'evaluator';
  readonly principle: {
    readonly title?: string;
    readonly statement?: string;
    readonly rationale?: string;
    readonly scope: readonly string[];
  };
  readonly implementation: {
    readonly summary?: string;
    readonly affectedTools: readonly string[];
    readonly risks: readonly string[];
  };
  readonly strengths: readonly string[];
  readonly concerns: readonly string[];
  readonly requiredChanges: readonly string[];
  readonly score?: number;
  /**
   * PRI-704 / PRI-703 Phase 4 (Owner decision 2026-09-07): 5-item Principle
   * Quality Checklist — a DETERMINISTIC review aid derived from durable facts
   * (no LLM scoring, no second evaluation pass). Each item answers one Owner
   * question with pass/fail + evidence-based notes; a missing supporting
   * fact = fail with an explicit note (never silently omitted — the Owner
   * sees exactly which quality dimension lacks support). Older snapshots
   * lack the key (forward-compatible read).
   */
  readonly qualityChecklist?: PrincipleQualityChecklist;
  /**
   * PRI-858: bounded formation evidence (pain provenance + source diagnosis).
   * Display-only; never feeds completeness/capability. Absent when the lineage
   * id is missing (legacy) — present-but-degraded when resolution failed
   * (see `OwnerFormationEvidence`).
   */
  readonly formationEvidence?: OwnerFormationEvidence;
}

/**
 * The five Owner-facing quality questions (PRI-704):
 *   understandability — can the Owner understand it from the brief alone?
 *   evidence          — does it come from a real pain/diagnosis?
 *   actionability     — would an agent know what to do differently next time?
 *   generalization    — does it avoid over-fitting to a single file/task?
 *   boundary          — is the applicability scope explicit?
 */
interface PrincipleQualityChecklist {
  readonly schemaVersion: 1;
  readonly items: readonly PrincipleQualityChecklistItem[];
}

interface PrincipleQualityChecklistItem {
  readonly id: 'understandability' | 'evidence' | 'actionability' | 'generalization' | 'boundary';
  readonly pass: boolean;
  /** Bounded evidence-based explanation (why pass / what is missing). */
  readonly note: string;
}

/**
 * PRI-858 (CIL-002): bounded formation evidence — the pain/diagnosis that
 * PRODUCED this principle — projected onto the Owner decision snapshot via the
 * existing `resolveFormationContext` contract. OBSERVATION EVIDENCE ONLY:
 * nothing here feeds `completeness`, `allowedActions` or `acceptRequirement`
 * (those stay owned by deriveOwnerDecisionCapability + the deterministic
 * gates). Absent on legacy snapshots and when the scribe artifact carries no
 * authoritative dreamer lineage id (forward-compatible read, same discipline
 * as `qualityChecklist`). When the id exists but resolution fails, the field
 * is present WITHOUT `diagnosis` and the reason is observable in `notes`
 * (rc-9: degradation is never silent).
 */
export interface OwnerFormationEvidence {
  readonly version: string;
  readonly sourcePainId: string | null;
  readonly diagnosis?: FormationDiagnosisProjection;
  readonly provenance: {
    readonly sourceDreamerArtifactId: string;
    readonly sourceDiagnosisArtifactId: string | null;
    readonly sourceDiagnosisTaskId: string | null;
  };
  /** Truncation + resolver degradation notes, bounded (rc-9). */
  readonly notes: readonly string[];
}

export interface RolloutDecisionBrief {
  readonly kind: 'rollout';
  readonly summary?: string;
  readonly requiredChanges: readonly string[];
  readonly risks: readonly string[];
}

export type OwnerDecisionBrief = EvaluatorDecisionBrief | RolloutDecisionBrief;

export interface OwnerDecisionReviewSnapshot {
  readonly schemaVersion: 'owner-decision-review-v1';
  readonly reviewKey: string;
  readonly taskId: string;
  readonly kind: 'evaluator' | 'rollout';
  readonly brief: OwnerDecisionBrief;
  readonly evidence: {
    readonly completeness: ReviewEvidenceCompleteness;
    readonly deterministicChecks: readonly {
      readonly check: string;
      readonly status: DeterministicCheckStatus;
    }[];
    readonly items: readonly OwnerEvidenceItem[];
    readonly manifest: BoundEvidenceManifestV1;
    readonly digest: string;
  };
  readonly capability: {
    readonly baseAllowedActions: readonly OwnerResolutionAction[];
    readonly finalOfferedActions: readonly OwnerResolutionAction[];
    readonly acceptRequirement:
      | { readonly kind: 'none' }
      | { readonly kind: 'acknowledge_partial_evidence' }
      | { readonly kind: 'forbidden'; readonly reasonCode: string };
  };
  readonly staleBinding: {
    readonly expectedRevisionEpoch: number;
    readonly expectedSourceRunId: string;
    readonly expectedSourceArtifactId: string;
    readonly expectedSourceArtifactHash: string;
    readonly expectedEvidenceDigest: string;
  };
  readonly reasonCode: string;
  readonly createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRecord(contentJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(contentJson);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}


function hasHistoricalImplementationCode(contentJson: string): boolean {
  const parsed = parseRecord(contentJson);
  return parsed !== null && typeof parsed.implementationCode === 'string' && parsed.implementationCode.trim().length > 0;
}


function clamp(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= MAX_TEXT ? trimmed : `${trimmed.slice(0, MAX_TEXT - 1)}…`;
}

function readRecord(source: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return null;
  return isRecord(source[key]) ? source[key] : null;
}

function readString(source: unknown, key: string): string | undefined {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  return typeof value === 'string' && value.trim() !== '' ? clamp(value) : undefined;
}

function readNumber(source: unknown, key: string): number | undefined {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStringArray(source: unknown, key: string, max = MAX_ITEMS): readonly string[] {
  if (!isRecord(source) || !Object.hasOwn(source, key) || !Array.isArray(source[key])) return [];
  return source[key]
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .slice(0, max)
    .map(clamp);
}

function deterministicStatus(content: Record<string, unknown> | null): DeterministicCheckStatus {
  if (content === null) return 'unavailable';
  if (!Object.hasOwn(content, 'adversarialResult')) return 'not_run';
  const result = content.adversarialResult;
  if (!isRecord(result) || !Object.hasOwn(result, 'passed')) return 'unavailable';
  if (result.passed === true) return 'passed';
  if (result.passed === false) return 'failed';
  return 'unavailable';
}


function statusFromPassValue(value: unknown): DeterministicCheckStatus {
  if (value === true) return 'passed';
  if (value === false) return 'failed';
  return 'unavailable';
}

/** Project the deterministic generation evidence already stored inside a policy artifact. */
function policyDeterministicChecks(content: Record<string, unknown> | null): readonly { check: string; status: DeterministicCheckStatus }[] | null {
  if (content === null) return null;
  const artifact = validateRulePolicyArtifactContent(content);
  if (!artifact.ok) return null;
  const final = readRecord(artifact.content.generationReport, 'final');
  if (final === null) {
    return [
      { check: 'policy_artifact_tests', status: 'unavailable' },
      { check: 'policy_fixed_case_matrix', status: 'unavailable' },
      { check: 'policy_replay_source_case', status: 'unavailable' },
    ];
  }
  const test = readRecord(final, 'test');
  const testStatus = test === null || typeof test.passed !== 'number' || typeof test.failed !== 'number' || typeof test.total !== 'number'
    ? 'unavailable'
    : test.failed === 0 && test.passed === test.total ? 'passed' : 'failed';
  const matrixStatus = Array.isArray(final.matrixFailures)
    ? final.matrixFailures.length === 0 ? 'passed' : 'failed'
    : 'unavailable';
  const replay = readRecord(final, 'replay');
  const replayStatus = replay === null ? 'unavailable' : statusFromPassValue(replay.sourceCaseTriggered);
  return [
    { check: 'policy_artifact_tests', status: testStatus },
    { check: 'policy_fixed_case_matrix', status: matrixStatus },
    { check: 'policy_replay_source_case', status: replayStatus },
  ];
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) result[key] = stableValue(value[key]);
  return result;
}

function hashSemantic(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stableValue(value)), 'utf8').digest('hex');
}

async function collectCanonicalArtifacts(
  store: OwnerDecisionReviewStore,
  decision: DecisionArtifactRecord,
): Promise<readonly { artifact: DecisionArtifactRecord; taskKind: string }[]> {
  const collected: { artifact: DecisionArtifactRecord; taskKind: string }[] = [];
  const seen = new Set<string>([decision.artifactId]);
  const queue = [...(decision.lineageArtifactIds ?? [])];
  while (queue.length > 0 && collected.length < MAX_LINEAGE_ARTIFACTS) {
    const artifactId = queue.shift();
    if (artifactId === undefined || seen.has(artifactId)) continue;
    seen.add(artifactId);
    const artifact = await store.getArtifactById(artifactId).catch(() => null);
    if (!artifact) continue;
    const task = artifact.sourceTaskId
      ? await store.getTask(artifact.sourceTaskId).catch(() => null)
      : null;
    collected.push({ artifact, taskKind: task?.taskKind ?? 'unknown' });
    for (const parent of artifact.lineageArtifactIds ?? []) {
      if (!seen.has(parent)) queue.push(parent);
    }
  }
  return collected;
}

function declaredLineageId(
  content: Record<string, unknown> | null,
  directKey: 'sourceArtificerArtifactId' | 'sourceScribeArtifactId',
  traceKey: 'artificerArtifactId' | 'scribeArtifactId',
): string | null | false {
  const direct = readString(content, directKey);
  const traced = readString(readRecord(content, 'sourceTrace'), traceKey);
  if (direct && traced && direct !== traced) return false;
  return direct ?? traced ?? null;
}

function selectLineageArtifact(
  canonical: readonly { artifact: DecisionArtifactRecord; taskKind: string }[],
  taskKind: 'artificer' | 'scribe',
  declaredId: string | null | false,
): DecisionArtifactRecord | null {
  if (declaredId === false) return null;
  const candidates = canonical.filter((entry) => entry.taskKind === taskKind);
  if (declaredId !== null) {
    return candidates.find((entry) => entry.artifact.artifactId === declaredId)?.artifact ?? null;
  }
  return candidates.length === 1 ? candidates[0]?.artifact ?? null : null;
}

function summaryFor(
  taskKind: SummaryRunnerKind,
  artifact: DecisionArtifactRecord | null,
): ReturnType<typeof deriveArtifactSummary> | null {
  if (!artifact) return null;
  const content = parseRecord(artifact.contentJson);
  return content === null ? null : deriveArtifactSummary(taskKind, content);
}

function sourceEntry(
  role: BoundEvidenceManifestV1['sources'][number]['role'],
  artifact: DecisionArtifactRecord,
): BoundEvidenceManifestV1['sources'][number] {
  return {
    role,
    stableId: artifact.artifactId,
    contentHash: computeArtifactContentHash(artifact.contentJson),
  };
}

/**
 * PRI-858: project the formation evidence that PRODUCED this principle, using
 * the same resolver the four runner stages already use. The only adaptation is
 * the store view — the review store is read-only and narrower than
 * `PIArtifactStore`, so it is wrapped rather than widened (AGENTS.md P4: the
 * durable facts stay in `pi_artifacts`; this is a projection).
 *
 * Returns `undefined` only when no authoritative dreamer id exists on the
 * scribe artifact (legacy lineage — same forward-compatible shape as
 * `qualityChecklist`). A present id that fails to resolve yields a field
 * WITHOUT `diagnosis` plus observable notes, never silence (rc-9).
 */
async function resolveOwnerFormationEvidence(
  store: OwnerDecisionReviewStore,
  scribeContent: Record<string, unknown> | null,
  taskId: string,
): Promise<OwnerFormationEvidence | undefined> {
  const sourceDreamerArtifactId = readString(readRecord(scribeContent, 'sourceTrace'), 'dreamerArtifactId');
  if (sourceDreamerArtifactId === undefined) return undefined;

  const degradationNotes: string[] = [];
  const toView = (artifact: DecisionArtifactRecord): FormationArtifactView => ({
    artifactId: artifact.artifactId,
    sourceTaskId: artifact.sourceTaskId ?? '',
    contentJson: artifact.contentJson,
    lineageArtifactIds: artifact.lineageArtifactIds ?? [],
  });
  const artifactStore: FormationArtifactReader = {
    getArtifactById: async (artifactId) => {
      const artifact = await store.getArtifactById(artifactId).catch(() => null);
      return artifact ? toView(artifact) : null;
    },
    listBySourceTaskId: async (sourceTaskId) => {
      const artifacts = await store.listArtifactsBySourceTask(sourceTaskId).catch(() => []);
      return artifacts.map(toView);
    },
  };

  const formationContext = await resolveFormationContext({
    sourceDreamerArtifactId,
    artifactStore,
    lookupTask: async (dependencyTaskId) => {
      const task = await store.getTask(dependencyTaskId).catch(() => null);
      if (!task) return null;
      return {
        taskKind: task.taskKind,
        status: task.status,
        dependencyTaskIds: hydratePITaskRecord(task)?.dependencyTaskIds ?? [],
      };
    },
    emitEvent: (event, _taskId, payload) => {
      if (event === 'formation_context_resolved') return;
      const reason = typeof payload.reason === 'string' ? ` (${payload.reason})` : '';
      degradationNotes.push(`${event}${reason}`);
    },
    taskId,
  });

  const notes = (formationContext
    ? [...degradationNotes, ...formationContext.truncationNotes]
    : degradationNotes.length > 0
      ? degradationNotes
      : ['formation_context_unavailable']
  ).slice(0, MAX_FORMATION_NOTES).map(clamp);

  if (!formationContext) {
    return {
      version: FORMATION_CONTEXT_VERSION,
      sourcePainId: null,
      provenance: {
        sourceDreamerArtifactId,
        sourceDiagnosisArtifactId: null,
        sourceDiagnosisTaskId: null,
      },
      notes,
    };
  }

  return {
    version: formationContext.version,
    sourcePainId: formationContext.provenance.sourcePainId,
    ...(formationContext.sourceDiagnosis ? { diagnosis: formationContext.sourceDiagnosis } : {}),
    provenance: {
      sourceDreamerArtifactId: formationContext.provenance.sourceDreamerArtifactId,
      sourceDiagnosisArtifactId: formationContext.provenance.sourceDiagnosisArtifactId,
      sourceDiagnosisTaskId: formationContext.provenance.sourceDiagnosisTaskId,
    },
    notes,
  };
}

export async function buildOwnerDecisionReview(
  store: OwnerDecisionReviewStore,
  taskId: string,
): Promise<OwnerDecisionReviewSnapshot | null> {
  const facts = await collectOwnerDecisionFacts(store, taskId);
  if (!facts) return null;
  const capability = deriveOwnerDecisionCapability(facts);
  const context = facts.task.humanReviewContext;
  if (!capability.eligible || !capability.reviewKey || !facts.decisionArtifact || !context) return null;

  const listed = await store.listArtifactsBySourceTask(taskId).catch(() => []);
  const decision = listed.find((entry) => entry.artifactId === facts.decisionArtifact?.artifactId)
    ?? await store.getArtifactById(facts.decisionArtifact.artifactId).catch(() => null);
  if (!decision) return null;
  const decisionContent = parseRecord(decision.contentJson);
  const canonical = await collectCanonicalArtifacts(store, decision);
  const artificer = selectLineageArtifact(
    canonical,
    'artificer',
    declaredLineageId(decisionContent, 'sourceArtificerArtifactId', 'artificerArtifactId'),
  );
  const artificerContent = artificer ? parseRecord(artificer.contentJson) : null;
  const policyArtifact = artificerContent === null ? null : validateRulePolicyArtifactContent(artificerContent);
  const policyCard = policyArtifact?.ok === true
    ? renderRulePolicyCard(policyArtifact.content.rulePolicy, policyArtifact.content.rulePolicy.suggestedEnforcement, rulePolicyCardHostFromArtifact(policyArtifact.content), 'zh-CN')
    : null;
  const artificerLineage = artificer ? await collectCanonicalArtifacts(store, artificer) : [];
  const scribe = selectLineageArtifact(
    artificerLineage,
    'scribe',
    declaredLineageId(artificerContent, 'sourceScribeArtifactId', 'scribeArtifactId'),
  );
  const codeBearingArtificer = facts.task.taskKind === 'evaluator'
    && artificer !== null
    && hasHistoricalImplementationCode(artificer.contentJson);

  const policyChecks = policyArtifact?.ok === true ? policyDeterministicChecks(artificerContent) : null;
  const checkStatus = deterministicStatus(decisionContent);
  const deterministicChecks: readonly { check: string; status: DeterministicCheckStatus }[] = policyChecks ?? [{ check: 'adversarial_hard_gate', status: checkStatus }];
  const evaluation = readRecord(decisionContent, 'evaluation');

  let brief: OwnerDecisionBrief;
  let completeness: ReviewEvidenceCompleteness;
  if (facts.task.taskKind === 'evaluator') {
    const scribeContent = scribe ? parseRecord(scribe.contentJson) : null;
    const draft = readRecord(scribeContent, 'principleDraft');
    const scribeSummary = summaryFor('scribe', scribe);
    const artificerSummary = summaryFor('artificer', artificer);
    const principleStatement = scribeSummary?.ok
      ? scribeSummary.value.fields.principleText
      : readString(draft, 'statement');
    const implementationSummary = policyCard?.summary ?? (artificerSummary?.ok
      ? artificerSummary.value.fields.apiSurface
      : readString(artificerContent, 'implementationSummary'));
    const affectedTools = policyArtifact?.ok === true
      ? policyArtifact.content.rulePolicy.appliesTo.map((kind) => `policy action kind: ${kind}`)
      : readStringArray(artificerContent, 'affectedTools', 20);
    // r6 review fix (P2-1): the structured mismatchFindings channel is the
    // governance signal — surface it FIRST on the Owner decision brief so the
    // divergences that routed the run here are the first thing the Owner reads.
    const mismatchFindings = readStringArray(evaluation, 'mismatchFindings');
    const concerns = [...mismatchFindings, ...readStringArray(evaluation, 'concerns')];
    const requiredChanges = readStringArray(evaluation, 'requiredChanges');
    brief = {
      kind: 'evaluator',
      principle: {
        ...(readString(draft, 'title') ? { title: readString(draft, 'title') } : {}),
        ...(principleStatement ? { statement: principleStatement } : {}),
        ...(readString(draft, 'rationale') ? { rationale: readString(draft, 'rationale') } : {}),
        scope: readStringArray(draft, 'applicability', 10),
      },
      implementation: {
        ...(implementationSummary ? { summary: implementationSummary } : {}),
        affectedTools,
        risks: readStringArray(artificerContent, 'risks'),
      },
      strengths: readStringArray(evaluation, 'strengths'),
      concerns,
      requiredChanges,
      ...(readNumber(evaluation, 'score') !== undefined ? { score: readNumber(evaluation, 'score') } : {}),
    };
    const identifiable = Boolean(principleStatement || implementationSummary || affectedTools.length > 0);
    completeness = principleStatement && (implementationSummary || affectedTools.length > 0)
      ? 'complete'
      : identifiable ? 'partial' : 'insufficient';

    // PRI-704 / PRI-703 Phase 4 (Round-2 R3 事实化, Owner 指令 2026-09-08):
    // 5 项 checklist 只报告 **durable 事实**，绝不冒充质量判断。每项 note
    // 陈述检查了什么、发现了什么；pass 的语义是"该事实存在"，不是"质量
    // 优秀"。真正的质量裁决（可理解？泛化是否恰当？）是 Owner 在决策面
    // 上的判断——checklist 只是把判断所需的事实放在一起。
    //
    //   understandability — title 与 statement 字段在场（字段完整性事实）；
    //   evidence — 血缘 BFS 实际解析到 scribe 之外的祖先工件
    //     (philosopher/dreamer/diag_)——lineageResolvable 只证明上游
    //     artificer 任务存在，不足以宣称证据来源（R3 反例 1）；
    //   actionability — implementation summary 与 affected tools 在场；
    //   generalization — applicability 去重后的 distinct 计数（R3 反例 2：
    //     重复同一文件不得计为多上下文）；
    //   boundary — antiPatterns 或 intent contract forbiddenBehavior 在场
    //     （ownerIntent 是目标陈述，不是禁止声明）。
    const intentForbidden = scribeSummary?.ok ? scribeSummary.value.fields.intentForbidden : null;
    const scopeEntries = readStringArray(draft, 'applicability', 10);
    const distinctScopes = [...new Set(scopeEntries.map((entry) => entry.trim()))].filter((entry) => entry !== '');
    const ancestorKindsBeyondScribe = artificerLineage
      .map((entry) => entry.taskKind)
      .filter((kind) => kind === 'philosopher' || kind === 'dreamer' || kind === 'diagnostician' || kind.startsWith('diag_'));
    const hasResolvableAncestor = ancestorKindsBeyondScribe.length > 0;
    const checklistFacts = {
      title: readString(draft, 'title'),
      statement: principleStatement ?? null,
      rationale: readString(draft, 'rationale'),
      antiPatterns: readStringArray(draft, 'antiPatterns', 10),
      scopeDistinctCount: distinctScopes.length,
      intentContractForbidden: intentForbidden,
      ancestorKinds: [...new Set(ancestorKindsBeyondScribe)],
    };
    const qualityChecklist: PrincipleQualityChecklist = {
      schemaVersion: 1,
      items: [
        {
          id: 'understandability',
          pass: Boolean(checklistFacts.title && checklistFacts.statement),
          note: checklistFacts.title && checklistFacts.statement
            ? 'title and statement fields present'
            : `field missing: ${!checklistFacts.title ? 'title' : 'statement'} (field-completeness fact, not a comprehension judgment)`,
        },
        {
          id: 'evidence',
          pass: hasResolvableAncestor,
          note: hasResolvableAncestor
            ? `ancestor artifacts resolvable beyond scribe: ${checklistFacts.ancestorKinds.join(', ')}`
            : 'no ancestor artifact resolvable beyond scribe (only evaluator→artificer→scribe verified) — no pain/diagnosis source in the resolvable lineage',
        },
        {
          id: 'actionability',
          pass: Boolean(implementationSummary && affectedTools.length > 0),
          note: implementationSummary && affectedTools.length > 0
            ? `implementation summary present, ${affectedTools.length} affected tool(s) declared`
            : `field missing: ${!implementationSummary ? 'implementation summary' : 'affected tools'}`,
        },
        {
          id: 'generalization',
          pass: checklistFacts.scopeDistinctCount >= 2,
          note: checklistFacts.scopeDistinctCount >= 2
            ? `distinct applicability entries: ${checklistFacts.scopeDistinctCount} (of ${scopeEntries.length} declared)`
            : checklistFacts.scopeDistinctCount === 1
              ? `distinct applicability entries: 1 (of ${scopeEntries.length} declared; duplicates removed) — single-context declaration`
              : 'no applicability entries declared',
        },
        {
          id: 'boundary',
          pass: checklistFacts.antiPatterns.length > 0 || Boolean(checklistFacts.intentContractForbidden),
          note: checklistFacts.antiPatterns.length > 0
            ? `${checklistFacts.antiPatterns.length} anti-pattern entries present`
            : checklistFacts.intentContractForbidden
              ? 'intent contract forbiddenBehavior present (antiPatterns absent)'
              : 'no antiPatterns and no intent-contract forbiddenBehavior present',
        },
      ],
    };
    const formationEvidence = await resolveOwnerFormationEvidence(store, scribeContent, taskId);
    brief = {
      ...brief,
      qualityChecklist,
      ...(formationEvidence !== undefined ? { formationEvidence } : {}),
    };
  } else {
    const review = readRecord(decisionContent, 'review');
    brief = {
      kind: 'rollout',
      ...(readString(review, 'summary') ? { summary: readString(review, 'summary') } : {}),
      requiredChanges: readStringArray(review, 'requiredChanges'),
      risks: [
        ...readStringArray(review, 'rolloutRisks'),
        ...readStringArray(decisionContent, 'risks'),
      ].slice(0, MAX_ITEMS),
    };
    completeness = brief.summary ? 'complete' : brief.requiredChanges.length > 0 ? 'partial' : 'insufficient';
  }

  const baseAllowedActions = [...capability.allowedActions];
  let finalOfferedActions = [...baseAllowedActions];
  let acceptRequirement: OwnerDecisionReviewSnapshot['capability']['acceptRequirement'] = { kind: 'none' };
  const failedDeterministic = deterministicChecks.find((check) => check.status === 'failed');
  if (failedDeterministic !== undefined) {
    finalOfferedActions = finalOfferedActions.filter((action) => action !== 'accept_current');
    acceptRequirement = { kind: 'forbidden', reasonCode: `${failedDeterministic.check}_failed` };
  } else if (codeBearingArtificer && checkStatus !== 'passed') {
    finalOfferedActions = finalOfferedActions.filter((action) => action !== 'accept_current');
    acceptRequirement = { kind: 'forbidden', reasonCode: 'adversarial_hard_gate_not_passed' };
  } else if (completeness === 'insufficient') {
    finalOfferedActions = finalOfferedActions.filter((action) => action !== 'accept_current');
    acceptRequirement = { kind: 'forbidden', reasonCode: 'review_evidence_insufficient' };
  } else if (completeness === 'partial' && finalOfferedActions.includes('accept_current')) {
    acceptRequirement = { kind: 'acknowledge_partial_evidence' };
  }

  const items: OwnerEvidenceItem[] = [];
  if (brief.kind === 'evaluator') {
    for (const value of brief.strengths) items.push({ evidenceClass: 'automated_review', label: 'strength', value });
    for (const value of brief.concerns) items.push({ evidenceClass: 'automated_review', label: 'concern', value });
  }
  for (const check of deterministicChecks) {
    items.push({
      evidenceClass: 'deterministic_check',
      label: check.check,
      value: check.status,
    });
  }

  const sources: BoundEvidenceManifestV1['sources'][number][] = [
    sourceEntry(facts.task.taskKind === 'evaluator' ? 'evaluator' : 'rollout', decision),
  ];
  if (artificer) sources.push(sourceEntry('artificer', artificer));
  if (scribe) sources.push(sourceEntry('scribe', scribe));
  const briefSemanticHash = hashSemantic(brief);
  const manifest: BoundEvidenceManifestV1 = {
    schemaVersion: 'owner-review-evidence-v1',
    digestAlgorithm: 'sha256',
    sources,
    semanticFacts: {
      completeness,
      deterministicStatuses: deterministicChecks,
      offeredActions: finalOfferedActions,
      acceptRequirement: acceptRequirement.kind,
      briefSemanticHash,
    },
  };
  const digest = hashSemantic(manifest);

  return {
    schemaVersion: 'owner-decision-review-v1',
    reviewKey: capability.reviewKey,
    taskId,
    kind: facts.task.taskKind === 'evaluator' ? 'evaluator' : 'rollout',
    brief,
    evidence: {
      completeness,
      deterministicChecks,
      items,
      manifest,
      digest,
    },
    capability: {
      baseAllowedActions,
      finalOfferedActions,
      acceptRequirement,
    },
    staleBinding: {
      expectedRevisionEpoch: facts.task.revisionCount ?? 0,
      expectedSourceRunId: context.sourceRunId,
      expectedSourceArtifactId: decision.artifactId,
      expectedSourceArtifactHash: facts.decisionArtifact.contentHash,
      expectedEvidenceDigest: digest,
    },
    reasonCode: capability.reasonCode,
    createdAt: facts.task.updatedAt,
  };
}
