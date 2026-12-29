import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { fetchRulePolicyOverview, mutateRulePolicy } from "../../api.js";
import { Button } from "../../components/ui/button.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { RuleOverview, type DecisionBasisPrincipleStatus, type DecisionBasisPrincipleSummaryView, type DecisionBasisSummaryView } from "./RuleOverview.js";
import { renderEnforcementSentence, type TranslateFn } from "./rule-activity.js";
import { EnforcementStartSelect, isLevelOffered } from "./EnforcementStartSelect.js";
import { parsePolicyEnforcementOptions, type PolicyEnforcementOptionsView } from "./policy-enforcement-options.js";

type Enforcement = { start: "observe" | "remind" | "block" | "pushback"; escalateAfterReminders: number | null; waiverQuota: number };
type Lineage = {
  ruleLineageId: string; ruleId: string; activationId: string | null; artifactId: string; enforcement: Enforcement;
  metrics: { status: string; unavailableReason?: string; triggerRate?: { rate: number | null }; complianceRate?: { rate: number | null }; appealRate?: { rate: number | null }; falseBlocks?: number; missedBlocks?: number };
  versions: Array<{ artifactId: string; versionSequence: number | null; ownerApproved: boolean; activeMode: string | null; enforcementOptions: PolicyEnforcementOptionsView | null }>;
};
type Judgment = { decisionId: string; ruleId: string; mode: string; decidedAt: string; conclusion: string; hostSessionId: string; blockLabelEligible: boolean; labels: Array<{ label: string }> };
type RuleFieldDiff = { current: string; proposed: string };
type UnpairedSample = { hostKind: string; hostSessionId: string; toolCallId: string; conclusion: string; decidedAt: string };
type Challenger = {
  activationId: string; artifactId: string; ruleLineageId: string; activatedAt: string; enforcement: Enforcement;
  suggestedEnforcement?: Enforcement | null; currentLive?: { enforcement: Enforcement } | null;
  /** What the server accepts on approval of this challenger; null when it sent no judgement. */
  enforcementOptions: PolicyEnforcementOptionsView | null;
  changeSummary?: string | null;
  ruleDiff?: Record<string, RuleFieldDiff> | null;
  trial: { complete: boolean; reason?: string; applicableJudgments: number; remainingJudgments?: number; remainingMs?: number };
  comparison: {
    reviewedLiveBlocks: number | null; disputedLiveBlocks: number | null; missedCorrectBlocks: number | null; retainedFalsePositives: number | null;
    pairedDecisions: number; unchanged: number; changed: number; moreBlocks: number; fewerBlocks: number; liveDecisions: number; challengerDecisions: number;
    liveOnly: number; challengerOnly: number; liveOnlySamples: UnpairedSample[]; challengerOnlySamples: UnpairedSample[];
  };
};
type CrossCheckEntry = { kind: string; score: number | null };
type PrincipleCrossCheckEntry = { principleId: string; status: Exclude<DecisionBasisPrincipleStatus, "unavailable"> };
type PrincipleCrossCheck = { status: "checked" | "unavailable"; entries: PrincipleCrossCheckEntry[] };
type ModeCrossCheckView = { acts: Record<string, CrossCheckEntry>; principles: PrincipleCrossCheck | null };
type PrincipleRefView = { principleId: string; overridden?: boolean };
type DecisionBasisView = { principles: PrincipleRefView[]; rationale: string; conflictResolution?: string; readOnly?: boolean };
type ResolvedPrincipleView = { principleId: string; displayLabel: string; title: string | null; overridden: boolean; status: DecisionBasisPrincipleStatus };
type DerivedPostureView = "await_owner" | "scoped_write" | "read_only" | "none";
type ConsistencyStatusView = "consistent" | "mismatch" | "not_applicable" | "unproven_target" | "trajectory_unavailable";
type MismatchReasonView =
  | "write_out_of_scope"
  | "write_before_owner_approval"
  | "execute_before_owner_approval"
  | "write_in_read_only"
  | "mutating_execute_in_read_only";
type MismatchDetailView = { tool: string; kind: string; target: string | null; createdAt: string; reason: MismatchReasonView };
type RegistrationStatusView = "not_observed" | "partial" | "complete" | "unavailable" | "unlinked";
type ChoiceEvidenceStatusView = "explicit_comparison" | "declared_choice" | "action_only" | "unknown";
type MissedBlockTargetView = {
  ruleLineageId: string;
  artifactId: string;
  activationId: string;
  decisionId: string;
  toolCallId: number;
};
type DecisionConsistencyView = {
  targetId: string;
  derivedPosture: DerivedPostureView;
  status: ConsistencyStatusView;
  mismatchDetail: MismatchDetailView | null;
  hasPrincipleTension: boolean;
  windowActionCount: number;
  computedAt: string;
  registration?: RegistrationStatusView;
  choiceEvidence?: ChoiceEvidenceStatusView;
  windowTruncated?: boolean;
  unavailableReason?: string;
};
type DeclarationQualityLabel = { ruleLineageId: string; label: string; note: string | null; actorKind: string; createdAt: string };
type Declaration = {
  recordKind: string;
  revision: number;
  recordedAt: string;
  content: unknown;
  crossCheck: ModeCrossCheckView | null;
  qualityLabels: DeclarationQualityLabel[];
  decisionBasis: DecisionBasisView | null;
  principleCrossCheck: PrincipleCrossCheck | null;
  resolvedPrinciples: ResolvedPrincipleView[];
  consistency: DecisionConsistencyView | null;
  mismatchToolCallId: number | null;
  missedBlockTarget: MissedBlockTargetView | null;
  registration: RegistrationStatusView | null;
  choiceEvidence: ChoiceEvidenceStatusView | null;
  windowTruncated: boolean;
  hasAssociatedRule: boolean;
  associatedRuleLineageId: string | null;
  associatedDecisionId: string | null;
  associatedActivationId: string | null;
  associatedArtifactId: string | null;
};
type FactRequest = { requestId: string; observe: string; why: string; possibleSource: string; principleIds: string[]; requestCount: number; status: string; createdAt: string; updatedAt: string };
type Session = { hostKind: string; hostSessionId: string; projectWorkspacePath: string; lastAt: string; decisionCount: number; blockedCount: number; declarations: Declaration[] };
type Overview = {
  strictness: { value: "loose" | "medium" | "strict"; triggerBudget: number; configured: boolean; status?: string; unavailableReason?: string };
  lineages: Lineage[]; challengers: Challenger[]; recentJudgments: Judgment[]; sessions: Session[]; factRequests: FactRequest[];
  decisionBasisSummary?: DecisionBasisSummaryView | null;
  unavailable: Array<{ area: string; reason: string; nextAction: string }>;
};

function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function array<T>(value: unknown, map: (item: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    if (!record(item)) continue;
    const parsed = map(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}
function text(value: unknown): string | null { return typeof value === "string" && value.length > 0 ? value : null; }
function finiteNumber(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function optionalRate(value: unknown): { rate: number | null } | undefined {
  if (!record(value)) return undefined;
  return { rate: finiteNumber(value.rate) };
}
function parseEnforcement(value: unknown): Enforcement | null {
  if (!record(value)) return null;
  const start = value.start;
  if (start !== "observe" && start !== "remind" && start !== "block" && start !== "pushback") return null;
  const escalation = value.escalateAfterReminders;
  if (escalation !== null && (typeof escalation !== "number" || !Number.isInteger(escalation) || escalation < 1 || escalation > 5)) return null;
  const quota = value.waiverQuota;
  if (typeof quota !== "number" || !Number.isInteger(quota) || quota < 0 || quota > 3) return null;
  return { start, escalateAfterReminders: escalation === null ? null : escalation, waiverQuota: quota };
}
function parseVersion(value: Record<string, unknown>): Lineage["versions"][number] | null {
  const artifactId = text(value.artifactId);
  if (artifactId === null) return null;
  return {
    artifactId,
    versionSequence: finiteNumber(value.versionSequence),
    ownerApproved: value.ownerApproved === true,
    activeMode: text(value.activeMode),
    enforcementOptions: parsePolicyEnforcementOptions(value.enforcementOptions),
  };
}
function parseLineage(value: Record<string, unknown>): Lineage | null {
  const ruleLineageId = text(value.ruleLineageId); const ruleId = text(value.ruleId); const artifactId = text(value.artifactId);
  const enforcement = parseEnforcement(value.enforcement);
  if (ruleLineageId === null || ruleId === null || artifactId === null || enforcement === null) return null;
  const metrics = record(value.metrics) ? value.metrics : {};
  return {
    ruleLineageId, ruleId, activationId: text(value.activationId), artifactId, enforcement,
    metrics: {
      status: typeof metrics.status === "string" ? metrics.status : "unavailable",
      unavailableReason: typeof metrics.unavailableReason === "string" ? metrics.unavailableReason : undefined,
      triggerRate: optionalRate(metrics.triggerRate), complianceRate: optionalRate(metrics.complianceRate), appealRate: optionalRate(metrics.appealRate),
      falseBlocks: finiteNumber(metrics.falseBlocks) ?? undefined, missedBlocks: finiteNumber(metrics.missedBlocks) ?? undefined,
    },
    versions: array(value.versions, parseVersion),
  };
}
function parseLabel(value: Record<string, unknown>): { label: string } | null {
  const label = text(value.label);
  return label === null ? null : { label };
}
function parseJudgment(value: Record<string, unknown>): Judgment | null {
  const decisionId = text(value.decisionId); const ruleId = text(value.ruleId); const mode = text(value.mode); const decidedAt = text(value.decidedAt); const conclusion = text(value.conclusion); const hostSessionId = text(value.hostSessionId);
  if (decisionId === null || ruleId === null || mode === null || decidedAt === null || conclusion === null || hostSessionId === null) return null;
  return { decisionId, ruleId, mode, decidedAt, conclusion, hostSessionId, blockLabelEligible: value.blockLabelEligible === true, labels: array(value.labels, parseLabel) };
}
function parseUnpairedSamples(value: unknown): UnpairedSample[] {
  return array(value, (item) => {
    const toolCallId = text(item.toolCallId); const conclusion = text(item.conclusion); const decidedAt = text(item.decidedAt);
    if (toolCallId === null || conclusion === null || decidedAt === null) return null;
    return { hostKind: typeof item.hostKind === "string" ? item.hostKind : "", hostSessionId: typeof item.hostSessionId === "string" ? item.hostSessionId : "", toolCallId, conclusion, decidedAt };
  }).slice(0, 20);
}
function parseRuleDiff(value: unknown): Record<string, RuleFieldDiff> | null {
  if (!record(value)) return null;
  const out: Record<string, RuleFieldDiff> = {};
  for (const [field, raw] of Object.entries(value)) {
    if (!record(raw) || typeof raw.current !== "string" || typeof raw.proposed !== "string") continue;
    out[field] = { current: raw.current, proposed: raw.proposed };
  }
  return Object.keys(out).length > 0 ? out : null;
}
function parseChallenger(value: Record<string, unknown>): Challenger | null {
  const activationId = text(value.activationId); const artifactId = text(value.artifactId); const ruleLineageId = text(value.ruleLineageId); const activatedAt = text(value.activatedAt);
  const enforcement = parseEnforcement(value.enforcement);
  if (activationId === null || artifactId === null || ruleLineageId === null || activatedAt === null || enforcement === null) return null;
  const trial = record(value.trial) ? value.trial : null;
  const comparison = record(value.comparison) ? value.comparison : null;
  const applicableJudgments = trial === null ? null : finiteNumber(trial.applicableJudgments);
  if (trial === null || comparison === null || applicableJudgments === null) return null;
  const numericComparison = ["pairedDecisions","unchanged","changed","moreBlocks","fewerBlocks","liveDecisions","challengerDecisions"].map((key) => finiteNumber(comparison[key]));
  if (numericComparison.some((item) => item === null)) return null;
  const suggestedEnforcement = value.suggestedEnforcement === undefined || value.suggestedEnforcement === null ? null : parseEnforcement(value.suggestedEnforcement);
  const currentLive = record(value.currentLive) ? { enforcement: parseEnforcement(value.currentLive.enforcement) } : null;
  return {
    activationId, artifactId, ruleLineageId, activatedAt, enforcement, suggestedEnforcement,
    currentLive: currentLive !== null && currentLive.enforcement !== null ? { enforcement: currentLive.enforcement } : null,
    enforcementOptions: parsePolicyEnforcementOptions(value.enforcementOptions),
    changeSummary: text(value.changeSummary),
    ruleDiff: parseRuleDiff(value.ruleDiff),
    trial: {
      complete: trial.complete === true,
      reason: typeof trial.reason === "string" ? trial.reason : undefined,
      applicableJudgments,
      remainingJudgments: finiteNumber(trial.remainingJudgments) ?? undefined,
      remainingMs: finiteNumber(trial.remainingMs) ?? undefined,
    },
    comparison: {
      reviewedLiveBlocks: finiteNumber(comparison.reviewedLiveBlocks), disputedLiveBlocks: finiteNumber(comparison.disputedLiveBlocks),
      missedCorrectBlocks: finiteNumber(comparison.missedCorrectBlocks), retainedFalsePositives: finiteNumber(comparison.retainedFalsePositives),
      pairedDecisions: numericComparison[0] ?? 0, unchanged: numericComparison[1] ?? 0, changed: numericComparison[2] ?? 0,
      moreBlocks: numericComparison[3] ?? 0, fewerBlocks: numericComparison[4] ?? 0, liveDecisions: numericComparison[5] ?? 0, challengerDecisions: numericComparison[6] ?? 0,
      liveOnly: finiteNumber(comparison.liveOnly) ?? 0, challengerOnly: finiteNumber(comparison.challengerOnly) ?? 0,
      liveOnlySamples: parseUnpairedSamples(comparison.liveOnlySamples),
      challengerOnlySamples: parseUnpairedSamples(comparison.challengerOnlySamples),
    },
  };
}
const PRINCIPLE_CHECK_STATUSES = new Set<Exclude<DecisionBasisPrincipleStatus, "unavailable">>([
  "active_in_workspace",
  "inactive_in_workspace",
  "unknown_id",
]);
const RESOLVED_PRINCIPLE_STATUSES = new Set<DecisionBasisPrincipleStatus>([
  "active_in_workspace",
  "inactive_in_workspace",
  "unknown_id",
  "unavailable",
]);
const DERIVED_POSTURES = new Set<DerivedPostureView>(["await_owner", "scoped_write", "read_only", "none"]);
const CONSISTENCY_STATUSES = new Set<ConsistencyStatusView>([
  "consistent",
  "mismatch",
  "not_applicable",
  "unproven_target",
  "trajectory_unavailable",
]);
const MISMATCH_REASONS = new Set<MismatchReasonView>([
  "write_out_of_scope",
  "write_before_owner_approval",
  "execute_before_owner_approval",
  "write_in_read_only",
  "mutating_execute_in_read_only",
]);
const REGISTRATION_STATUSES = new Set<RegistrationStatusView>([
  "not_observed",
  "partial",
  "complete",
  "unavailable",
  "unlinked",
]);
const CHOICE_EVIDENCE_STATUSES = new Set<ChoiceEvidenceStatusView>([
  "explicit_comparison",
  "declared_choice",
  "action_only",
  "unknown",
]);

function parseRegistrationStatus(value: unknown): RegistrationStatusView | null {
  return typeof value === "string" && REGISTRATION_STATUSES.has(value as RegistrationStatusView)
    ? (value as RegistrationStatusView)
    : null;
}

function parseChoiceEvidenceStatus(value: unknown): ChoiceEvidenceStatusView | null {
  return typeof value === "string" && CHOICE_EVIDENCE_STATUSES.has(value as ChoiceEvidenceStatusView)
    ? (value as ChoiceEvidenceStatusView)
    : null;
}

function parseMissedBlockTarget(value: unknown): MissedBlockTargetView | null {
  if (!record(value)) return null;
  const ruleLineageId = text(value.ruleLineageId);
  const artifactId = text(value.artifactId);
  const activationId = text(value.activationId);
  const decisionId = text(value.decisionId);
  const toolCallId = typeof value.toolCallId === "number" && Number.isSafeInteger(value.toolCallId) ? value.toolCallId : null;
  if (
    ruleLineageId === null
    || artifactId === null
    || activationId === null
    || decisionId === null
    || toolCallId === null
  ) {
    return null;
  }
  return { ruleLineageId, artifactId, activationId, decisionId, toolCallId };
}

function truncateDisplayId(id: string, maxCodePoints = 12): string {
  const chars = Array.from(id.trim());
  return chars.length > maxCodePoints ? `${chars.slice(0, maxCodePoints).join("")}…` : chars.join("");
}

function parsePrincipleCrossCheck(value: unknown): PrincipleCrossCheck | null {
  if (!record(value)) return null;
  if (value.status !== "checked" && value.status !== "unavailable") return null;
  const entries = array(value.entries, (item) => {
    const principleId = text(item.principleId);
    const status = item.status;
    if (principleId === null || typeof status !== "string" || !PRINCIPLE_CHECK_STATUSES.has(status as Exclude<DecisionBasisPrincipleStatus, "unavailable">)) {
      return null;
    }
    return { principleId, status: status as Exclude<DecisionBasisPrincipleStatus, "unavailable"> };
  });
  return { status: value.status, entries };
}

function parseCrossCheck(value: unknown): ModeCrossCheckView | null {
  if (value === null || value === undefined || !record(value) || !record(value.acts)) return null;
  const acts: Record<string, CrossCheckEntry> = {};
  for (const [act, raw] of Object.entries(value.acts)) {
    if (!record(raw) || typeof raw.kind !== "string") continue;
    acts[act] = { kind: raw.kind, score: finiteNumber(raw.score) };
  }
  const principles = parsePrincipleCrossCheck(value.principles);
  return { acts, principles };
}

function parseDecisionBasis(value: unknown): DecisionBasisView | null {
  if (!record(value)) return null;
  const rationale = text(value.rationale);
  if (rationale === null || !Array.isArray(value.principles)) return null;
  const principles = array(value.principles, (item) => {
    const principleId = text(item.principleId);
    if (principleId === null) return null;
    return typeof item.overridden === "boolean" ? { principleId, overridden: item.overridden } : { principleId };
  });
  const conflictResolution = text(value.conflictResolution);
  return {
    principles,
    rationale,
    ...(conflictResolution === null ? {} : { conflictResolution }),
    ...(typeof value.readOnly === "boolean" ? { readOnly: value.readOnly } : {}),
  };
}

function parseResolvedPrinciples(value: unknown): ResolvedPrincipleView[] {
  return array(value, (item) => {
    const principleId = text(item.principleId);
    const displayLabel = text(item.displayLabel);
    const status = item.status;
    if (principleId === null || displayLabel === null || typeof status !== "string" || !RESOLVED_PRINCIPLE_STATUSES.has(status as DecisionBasisPrincipleStatus)) {
      return null;
    }
    return {
      principleId,
      displayLabel,
      title: text(item.title),
      overridden: item.overridden === true,
      status: status as DecisionBasisPrincipleStatus,
    };
  });
}

function parseConsistency(value: unknown): DecisionConsistencyView | null {
  if (!record(value)) return null;
  const targetId = text(value.targetId);
  const derivedPosture = value.derivedPosture;
  const status = value.status;
  const windowActionCount = finiteNumber(value.windowActionCount);
  const computedAt = text(value.computedAt);
  if (
    targetId === null
    || typeof derivedPosture !== "string" || !DERIVED_POSTURES.has(derivedPosture as DerivedPostureView)
    || typeof status !== "string" || !CONSISTENCY_STATUSES.has(status as ConsistencyStatusView)
    || windowActionCount === null
    || computedAt === null
  ) {
    return null;
  }
  let mismatchDetail: MismatchDetailView | null = null;
  if (record(value.mismatchDetail)) {
    const tool = text(value.mismatchDetail.tool);
    const kind = text(value.mismatchDetail.kind);
    const createdAt = text(value.mismatchDetail.createdAt);
    const reason = value.mismatchDetail.reason;
    if (
      tool !== null && kind !== null && createdAt !== null
      && typeof reason === "string" && MISMATCH_REASONS.has(reason as MismatchReasonView)
    ) {
      mismatchDetail = {
        tool,
        kind,
        target: text(value.mismatchDetail.target),
        createdAt,
        reason: reason as MismatchReasonView,
      };
    }
  }
  const unavailableReason = text(value.unavailableReason);
  const registration = parseRegistrationStatus(value.registration);
  const choiceEvidence = parseChoiceEvidenceStatus(value.choiceEvidence);
  const windowTruncated = typeof value.windowTruncated === "boolean" ? value.windowTruncated : undefined;
  return {
    targetId,
    derivedPosture: derivedPosture as DerivedPostureView,
    status: status as ConsistencyStatusView,
    mismatchDetail,
    hasPrincipleTension: value.hasPrincipleTension === true,
    windowActionCount,
    computedAt,
    ...(registration === null ? {} : { registration }),
    ...(choiceEvidence === null ? {} : { choiceEvidence }),
    ...(windowTruncated === undefined ? {} : { windowTruncated }),
    ...(unavailableReason === null ? {} : { unavailableReason }),
  };
}

function parseDecisionBasisSummary(value: unknown): DecisionBasisSummaryView | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!record(value)) return null;
  const windowDays = finiteNumber(value.windowDays);
  const windowSince = text(value.windowSince);
  const totalDeclarations = finiteNumber(value.totalDeclarations);
  const checkableCount = finiteNumber(value.checkableCount);
  const consistentCount = finiteNumber(value.consistentCount);
  const mismatchCount = finiteNumber(value.mismatchCount);
  const tensionCount = finiteNumber(value.tensionCount);
  const unreadableSessionCount = finiteNumber(value.unreadableSessionCount);
  if (
    windowDays === null || windowSince === null || totalDeclarations === null
    || checkableCount === null || consistentCount === null || mismatchCount === null || tensionCount === null
    || unreadableSessionCount === null
  ) {
    return null;
  }
  const byPrinciple = array(value.byPrinciple, (item): DecisionBasisPrincipleSummaryView | null => {
    const principleId = text(item.principleId);
    const displayLabel = text(item.displayLabel);
    const status = item.status;
    const citationCount = finiteNumber(item.citationCount);
    const overrideCount = finiteNumber(item.overrideCount);
    if (
      principleId === null || displayLabel === null
      || typeof status !== "string" || !RESOLVED_PRINCIPLE_STATUSES.has(status as DecisionBasisPrincipleStatus)
      || citationCount === null || overrideCount === null
    ) {
      return null;
    }
    return { principleId, displayLabel, title: text(item.title), status: status as DecisionBasisPrincipleStatus, citationCount, overrideCount };
  });
  return {
    windowDays,
    windowSince,
    totalDeclarations,
    checkableCount,
    consistentCount,
    mismatchCount,
    tensionCount,
    consistentRate: finiteNumber(value.consistentRate),
    unreadableSessionCount,
    byPrinciple,
  };
}

function parseQualityLabel(value: Record<string, unknown>): DeclarationQualityLabel | null {
  const ruleLineageId = text(value.ruleLineageId); const label = text(value.label); const actorKind = text(value.actorKind); const createdAt = text(value.createdAt);
  if (ruleLineageId === null || label === null || actorKind === null || createdAt === null) return null;
  return { ruleLineageId, label, note: typeof value.note === "string" ? value.note : null, actorKind, createdAt };
}
function parseDeclaration(value: Record<string, unknown>): Declaration | null {
  const recordKind = text(value.recordKind); const revision = finiteNumber(value.revision); const recordedAt = text(value.recordedAt);
  if (recordKind === null || revision === null || recordedAt === null) return null;
  const contentDecisionBasis = record(value.content) ? parseDecisionBasis(value.content.decisionBasis) : null;
  const crossCheck = parseCrossCheck(value.crossCheck);
  const consistency = parseConsistency(value.consistency);
  return {
    recordKind,
    revision,
    recordedAt,
    content: value.content,
    crossCheck,
    qualityLabels: array(value.qualityLabels, parseQualityLabel),
    decisionBasis: parseDecisionBasis(value.decisionBasis) ?? contentDecisionBasis,
    principleCrossCheck: parsePrincipleCrossCheck(value.principleCrossCheck) ?? crossCheck?.principles ?? null,
    resolvedPrinciples: parseResolvedPrinciples(value.resolvedPrinciples),
    consistency,
    mismatchToolCallId: typeof value.mismatchToolCallId === "number" && Number.isSafeInteger(value.mismatchToolCallId) ? value.mismatchToolCallId : null,
    missedBlockTarget: parseMissedBlockTarget(value.missedBlockTarget),
    registration: parseRegistrationStatus(value.registration) ?? consistency?.registration ?? null,
    choiceEvidence: parseChoiceEvidenceStatus(value.choiceEvidence) ?? consistency?.choiceEvidence ?? null,
    windowTruncated: value.windowTruncated === true || consistency?.windowTruncated === true,
    hasAssociatedRule: value.hasAssociatedRule === true,
    associatedRuleLineageId: text(value.associatedRuleLineageId),
    associatedDecisionId: text(value.associatedDecisionId),
    associatedActivationId: text(value.associatedActivationId),
    associatedArtifactId: text(value.associatedArtifactId),
  };
}
function parseFactRequest(value: Record<string, unknown>): FactRequest | null {
  const requestId = text(value.requestId); const observe = text(value.observe); const why = text(value.why); const possibleSource = text(value.possibleSource); const status = text(value.status); const createdAt = text(value.createdAt); const updatedAt = text(value.updatedAt);
  const requestCount = finiteNumber(value.requestCount);
  if (requestId === null || observe === null || why === null || possibleSource === null || status === null || createdAt === null || updatedAt === null || requestCount === null) return null;
  return { requestId, observe, why, possibleSource, status, createdAt, updatedAt, requestCount, principleIds: Array.isArray(value.principleIds) ? value.principleIds.filter((item): item is string => typeof item === "string") : [] };
}
function parseSession(value: Record<string, unknown>): Session | null {
  const hostKind = text(value.hostKind); const hostSessionId = text(value.hostSessionId); const projectWorkspacePath = text(value.projectWorkspacePath); const lastAt = text(value.lastAt);
  const decisionCount = finiteNumber(value.decisionCount); const blockedCount = finiteNumber(value.blockedCount);
  if (hostKind === null || hostSessionId === null || projectWorkspacePath === null || lastAt === null || decisionCount === null || blockedCount === null) return null;
  return { hostKind, hostSessionId, projectWorkspacePath, lastAt, decisionCount, blockedCount, declarations: array(value.declarations, parseDeclaration) };
}
function parseOverview(value: unknown): Overview | null {
  if (!record(value)) return null;
  const strictness = record(value.strictness) ? value.strictness : null;
  if (strictness === null) return null;
  return {
    strictness: {
      value: strictness.value === "loose" || strictness.value === "strict" ? strictness.value : "medium",
      triggerBudget: typeof strictness.triggerBudget === "number" ? strictness.triggerBudget : 0.25,
      configured: strictness.configured === true,
      status: strictness.status === "unavailable" ? "unavailable" : "ok",
      unavailableReason: typeof strictness.unavailableReason === "string" ? strictness.unavailableReason : undefined,
    },
    lineages: array(value.lineages, parseLineage),
    challengers: array(value.challengers, parseChallenger),
    recentJudgments: array(value.recentJudgments, parseJudgment),
    sessions: array(value.sessions, parseSession),
    factRequests: array(value.factRequests, parseFactRequest),
    decisionBasisSummary: parseDecisionBasisSummary(value.decisionBasisSummary),
    unavailable: array(value.unavailable, (x) => ({ area: String(x.area), reason: String(x.reason), nextAction: String(x.nextAction) })),
  };
}

function pct(rate: number | null | undefined): string { return rate === null || rate === undefined ? "—" : `${Math.round(rate * 100)}%`; }
function scoreText(score: number | null): string { return score === null ? "—" : `${Math.round(score * 100)}%`; }

function consistencyBadgeClass(status: ConsistencyStatusView): string {
  if (status === "mismatch") return "border-danger/40 bg-danger/10 text-danger";
  if (status === "consistent") return "border-green/40 bg-green/10 text-green";
  if (status === "unproven_target" || status === "trajectory_unavailable") return "border-amber/40 bg-amber/10 text-amber";
  return "border-line bg-surface text-ink-3";
}

function principleStatusClass(status: DecisionBasisPrincipleStatus): string {
  if (status === "active_in_workspace") return "border-green/30 bg-green/10 text-green";
  if (status === "unknown_id" || status === "unavailable") return "border-amber/40 bg-amber/10 text-amber";
  return "border-line bg-surface text-ink-3";
}

function registrationBadgeClass(status: RegistrationStatusView): string {
  if (status === "complete") return "border-green/40 bg-green/10 text-green";
  if (status === "partial" || status === "unavailable") return "border-amber/40 bg-amber/10 text-amber";
  return "border-line bg-panel text-ink-3";
}

type CausalAction =
  | { kind: "link"; key: string; to: string; label: string; testId: string }
  | { kind: "button"; key: string; label: string; testId: string; onClick: () => void };

function DeclarationCausalCard({
  sessionHostSessionId,
  declaration,
  busy,
  onLabelDeviation,
  t,
}: {
  sessionHostSessionId: string;
  declaration: Declaration;
  busy: boolean;
  onLabelDeviation: (endpoint: string, body: Record<string, unknown>) => Promise<void>;
  t: TranslateFn;
}) {
  const {
    consistency,
    decisionBasis,
    principleCrossCheck,
    missedBlockTarget,
    registration,
    choiceEvidence,
    windowTruncated,
    hasAssociatedRule,
    associatedRuleLineageId,
    associatedActivationId,
  } = declaration;
  const fallbackResolved: ResolvedPrincipleView[] = declaration.resolvedPrinciples.length > 0
    ? declaration.resolvedPrinciples
    : (decisionBasis?.principles ?? []).map((ref) => {
        const matched = principleCrossCheck?.entries.find((entry) => entry.principleId === ref.principleId);
        const status: DecisionBasisPrincipleStatus = matched?.status
          ?? (principleCrossCheck?.status === "unavailable" ? "unavailable" : "unknown_id");
        return {
          principleId: ref.principleId,
          displayLabel: truncateDisplayId(ref.principleId),
          title: null,
          overridden: ref.overridden === true,
          status,
        };
      });

  const isMismatch = consistency?.status === "mismatch";
  const hasOverridden = fallbackResolved.some((item) => item.overridden);
  const hasTension = consistency?.hasPrincipleTension === true || hasOverridden;
  const defaultOpen = isMismatch || hasTension;
  const [expanded, setExpanded] = useState(defaultOpen);
  useEffect(() => {
    if (defaultOpen) setExpanded(true);
  }, [defaultOpen]);

  const cardBorder = isMismatch
    ? "border-danger/40 border-l-[3px] border-l-danger"
    : hasTension
      ? "border-amber/40 border-l-[3px] border-l-amber"
      : "border-line";

  const overriddenKnown = fallbackResolved.find((item) => item.overridden && item.status !== "unknown_id" && item.status !== "unavailable");
  const anyKnownPrinciple = fallbackResolved.find((item) => item.status !== "unknown_id" && item.status !== "unavailable");

  const mismatchNote = consistency?.mismatchDetail === null || consistency?.mismatchDetail === undefined
    ? undefined
    : t("pages.rulePolicy.decisionChain.mismatchNote", {
        reason: t(`pages.rulePolicy.mismatchReason.${consistency.mismatchDetail.reason}`),
        tool: consistency.mismatchDetail.tool,
      });

  const ruleTarget = associatedActivationId !== null
    ? `/activation?activationId=${encodeURIComponent(associatedActivationId)}`
    : (associatedRuleLineageId !== null ? `/activation?ruleLineageId=${encodeURIComponent(associatedRuleLineageId)}` : null);

  const labelAction: CausalAction | null = (() => {
    if (!isMismatch || missedBlockTarget === null) return null;
    return {
      kind: "button",
      key: "deviation-label",
      label: t("pages.rulePolicy.decisionChain.labelDeviation"),
      testId: `causal-action-deviation-${sessionHostSessionId}-${declaration.revision}`,
      onClick: () => void onLabelDeviation("/labels/missed", {
        sessionId: sessionHostSessionId,
        artifactId: missedBlockTarget.artifactId,
        toolCallId: missedBlockTarget.toolCallId,
        ...(mismatchNote === undefined ? {} : { note: mismatchNote }),
      }),
    };
  })();

  const reviewRuleAction: CausalAction | null = ruleTarget === null ? null : {
    kind: "link",
    key: "rule-review",
    to: ruleTarget,
    label: t("pages.rulePolicy.decisionChain.reviewAssociatedRule"),
    testId: `causal-action-rule-${sessionHostSessionId}-${declaration.revision}`,
  };

  const overriddenPrincipleAction: CausalAction | null = hasTension && overriddenKnown !== undefined ? {
    kind: "link",
    key: "overridden-principle",
    to: `/principles/${encodeURIComponent(overriddenKnown.principleId)}`,
    label: t("pages.rulePolicy.decisionChain.viewOverriddenPrinciple"),
    testId: `causal-action-principle-${sessionHostSessionId}-${declaration.revision}`,
  } : null;

  const actions: CausalAction[] = [];
  if (isMismatch && (labelAction !== null || (hasAssociatedRule && associatedRuleLineageId !== null))) {
    if (overriddenPrincipleAction !== null) {
      // Spec C#2: tension + overridden known principle ALWAYS keeps its link, max 2 actions total.
      actions.push(overriddenPrincipleAction);
      if (labelAction !== null) {
        actions.push(labelAction);
      } else if (reviewRuleAction !== null) {
        actions.push(reviewRuleAction);
      }
    } else {
      if (reviewRuleAction !== null) actions.push(reviewRuleAction);
      if (labelAction !== null) actions.push(labelAction);
    }
  } else if (overriddenPrincipleAction !== null) {
    actions.push(overriddenPrincipleAction);
  } else if (anyKnownPrinciple !== undefined) {
    actions.push({
      kind: "link",
      key: "view-principle",
      to: `/principles/${encodeURIComponent(anyKnownPrinciple.principleId)}`,
      label: t("pages.rulePolicy.decisionChain.viewPrinciple"),
      testId: `causal-action-principle-${sessionHostSessionId}-${declaration.revision}`,
    });
  }

  const boundedActions = actions.slice(0, 2);
  const actEntries = declaration.crossCheck === null ? [] : Object.entries(declaration.crossCheck.acts);

  return (
    <details
      className={`mt-2 rounded-[6px] border bg-surface p-2.5 ${cardBorder}`}
      data-testid={`declaration-${sessionHostSessionId}-${declaration.revision}`}
      data-consistency-status={consistency?.status ?? "unknown"}
      data-has-tension={hasTension ? "true" : "false"}
      open={expanded}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-caption [&::-webkit-details-marker]:hidden">
        <span className="flex flex-wrap items-center gap-2 text-ink-2">
          <span className="font-medium text-ink">
            {t(`pages.rulePolicy.recordKind.${declaration.recordKind}`)} · rev {declaration.revision}
          </span>
          <span className="text-ink-3">{declaration.recordedAt}</span>
          {consistency !== null && (
            <span className="rounded-full border border-line bg-panel px-2 py-0.5 text-ink-2">
              {t(`pages.rulePolicy.derivedPosture.${consistency.derivedPosture}`)}
            </span>
          )}
          {hasTension && (
            <span className="rounded-full border border-amber/40 bg-amber/10 px-2 py-0.5 text-amber">
              {t("pages.rulePolicy.decisionChain.tensionBadge")}
            </span>
          )}
          {registration !== null && (
            <span
              className={`rounded-full border px-2 py-0.5 ${registrationBadgeClass(registration)}`}
              data-testid={`causal-registration-${sessionHostSessionId}-${declaration.revision}`}
            >
              {t(`pages.rulePolicy.registrationStatus.${registration}`)}
            </span>
          )}
          {choiceEvidence !== null && (
            <span
              className="rounded-full border border-line bg-panel px-2 py-0.5 text-ink-2"
              data-testid={`causal-choice-evidence-${sessionHostSessionId}-${declaration.revision}`}
            >
              {t(`pages.rulePolicy.choiceEvidenceStatus.${choiceEvidence}`)}
            </span>
          )}
          {windowTruncated && (
            <span
              className="rounded-full border border-amber/40 bg-amber/10 px-2 py-0.5 text-amber"
              data-testid={`causal-window-truncated-${sessionHostSessionId}-${declaration.revision}`}
            >
              {t("pages.rulePolicy.decisionChain.windowTruncatedBadge")}
            </span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          {consistency !== null && (
            <span
              className={`rounded-full border px-2 py-0.5 font-medium ${consistencyBadgeClass(consistency.status)}`}
              data-testid={`causal-status-${sessionHostSessionId}-${declaration.revision}`}
            >
              {t(`pages.rulePolicy.consistencyStatus.${consistency.status}`)}
            </span>
          )}
          {declaration.qualityLabels.length === 0 ? (
            <span className="text-ink-4">{t("pages.rulePolicy.notAudited")}</span>
          ) : (
            declaration.qualityLabels.map((label) => (
              <span key={`${label.ruleLineageId}-${label.createdAt}`} className="border border-line px-1 text-ink-2">
                {t(`pages.rulePolicy.quality.${label.label}`)}
              </span>
            ))
          )}
        </span>
      </summary>

      <div className="mt-3 space-y-2.5 border-t border-line pt-2.5 text-caption" data-testid={`causal-body-${sessionHostSessionId}-${declaration.revision}`}>
        <div className="grid gap-2 md:grid-cols-3">
          {/* Step 1: Principle basis */}
          <div className="rounded-[4px] border border-line bg-panel p-2.5">
            <div className="font-medium text-ink">{t("pages.rulePolicy.decisionChain.stepBasis")}</div>
            {principleCrossCheck?.status === "unavailable" && (
              <p className="mt-1 text-amber">{t("pages.rulePolicy.principleCheckUnavailable")}</p>
            )}
            {fallbackResolved.length === 0 ? (
              <p className="mt-1 text-ink-3">{t("pages.rulePolicy.decisionChain.noPrinciplesCited")}</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {fallbackResolved.map((item) => (
                  <li key={item.principleId} className="flex flex-wrap items-center gap-1.5 text-ink-2">
                    <span className={item.title === null ? "font-mono text-ink-3" : "text-ink"}>{item.displayLabel}</span>
                    <span className={`rounded border px-1 py-0 text-caption ${principleStatusClass(item.status)}`}>
                      {t(`pages.rulePolicy.principleStatus.${item.status}`)}
                    </span>
                    {item.overridden && (
                      <span className="rounded border border-amber/40 bg-amber/10 px-1 py-0 text-caption text-amber">
                        {t("pages.rulePolicy.decisionChain.overriddenBadge")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Step 2: Decision & commitment */}
          <div className="rounded-[4px] border border-line bg-panel p-2.5">
            <div className="font-medium text-ink">{t("pages.rulePolicy.decisionChain.stepDecision")}</div>
            {consistency !== null && (
              <p className="mt-1 text-ink-2">
                <span className="text-ink-3">{t("pages.rulePolicy.decisionChain.postureLabel")}: </span>
                {t(`pages.rulePolicy.derivedPosture.${consistency.derivedPosture}`)}
              </p>
            )}
            {decisionBasis !== null && (
              <p className="mt-1 whitespace-pre-wrap break-words text-ink-2">
                <span className="text-ink-3">{t("pages.rulePolicy.decisionChain.rationaleLabel")}: </span>
                {decisionBasis.rationale}
              </p>
            )}
            {hasTension && decisionBasis?.conflictResolution !== undefined && (
              <div
                className="mt-1.5 rounded-[4px] border-l-2 border-amber bg-amber/5 px-2 py-1.5 text-ink-2"
                data-testid={`causal-conflict-${sessionHostSessionId}-${declaration.revision}`}
              >
                <span className="font-medium text-amber">{t("pages.rulePolicy.decisionChain.conflictResolutionLabel")}: </span>
                <span className="whitespace-pre-wrap break-words">{decisionBasis.conflictResolution}</span>
              </div>
            )}
          </div>

          {/* Step 3: Consistency result */}
          <div className="rounded-[4px] border border-line bg-panel p-2.5">
            <div className="font-medium text-ink">{t("pages.rulePolicy.decisionChain.stepConsistency")}</div>
            {consistency === null ? (
              <p className="mt-1 text-ink-3">{t("pages.rulePolicy.crossCheckUnavailable")}</p>
            ) : (
              <>
                <p className="mt-1 text-ink-2">
                  {t(`pages.rulePolicy.consistencyStatus.${consistency.status}`)}
                </p>
                <p className="mt-0.5 text-ink-3 tabular-nums">
                  {t("pages.rulePolicy.decisionChain.windowCount", { count: consistency.windowActionCount })}
                </p>
                {consistency.status === "trajectory_unavailable" && consistency.unavailableReason !== undefined && (
                  <p className="mt-1 break-all font-mono text-[11px] text-amber" data-testid={`causal-unavailable-${sessionHostSessionId}-${declaration.revision}`}>
                    {consistency.unavailableReason}
                  </p>
                )}
                {consistency.status === "mismatch" && consistency.mismatchDetail !== null && (
                  <div
                    className="mt-1.5 rounded-[4px] border-l-2 border-danger bg-danger/5 px-2 py-1.5 text-ink-2"
                    data-testid={`causal-mismatch-${sessionHostSessionId}-${declaration.revision}`}
                  >
                    <div>
                      <span className="text-ink-3">{t("pages.rulePolicy.decisionChain.mismatchReasonLabel")}: </span>
                      <span className="font-medium text-danger">{t(`pages.rulePolicy.mismatchReason.${consistency.mismatchDetail.reason}`)}</span>
                    </div>
                    <div>
                      <span className="text-ink-3">{t("pages.rulePolicy.decisionChain.mismatchTool")}: </span>
                      <span className="font-mono text-ink">{consistency.mismatchDetail.tool}</span>
                    </div>
                    <div>
                      <span className="text-ink-3">{t("pages.rulePolicy.decisionChain.mismatchTarget")}: </span>
                      <span className="font-mono break-all text-ink-2">
                        {consistency.mismatchDetail.target ?? t("pages.rulePolicy.decisionChain.unknownTarget")}
                      </span>
                    </div>
                    <div className="text-ink-3">
                      {t("pages.rulePolicy.decisionChain.mismatchTime")}: {consistency.mismatchDetail.createdAt}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Act evidence cross-check */}
        <div className="text-ink-3">
          <div className="font-medium text-ink">{t("pages.rulePolicy.crossCheckTitle")}</div>
          {actEntries.length === 0 ? (
            <p>{t("pages.rulePolicy.crossCheckUnavailable")}</p>
          ) : (
            actEntries.map(([act, check]) => (
              <div key={act}>
                {act} · {t(`pages.rulePolicy.crossCheckKind.${check.kind}`, { defaultValue: check.kind })} · {scoreText(check.score)}
              </div>
            ))
          )}
        </div>

        {declaration.qualityLabels.map((label) => (
          label.note !== null && (
            <p key={`${label.ruleLineageId}-note`} className="text-ink-3">
              {t("pages.rulePolicy.auditReason")}: {label.note}
            </p>
          )
        ))}

        {boundedActions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-1" data-testid={`causal-actions-${sessionHostSessionId}-${declaration.revision}`}>
            {boundedActions.map((action) => (
              action.kind === "link" ? (
                <Link
                  key={action.key}
                  to={action.to}
                  data-testid={action.testId}
                  className="rounded-[4px] border border-line bg-panel px-2.5 py-1 text-caption text-gov hover:border-gov/40 hover:underline"
                >
                  {action.label}
                </Link>
              ) : (
                <button
                  key={action.key}
                  type="button"
                  disabled={busy}
                  data-testid={action.testId}
                  onClick={action.onClick}
                  className="rounded-[4px] border border-line bg-panel px-2.5 py-1 text-caption text-gov hover:border-gov/40 hover:underline disabled:opacity-50"
                >
                  {action.label}
                </button>
              )
            ))}
          </div>
        )}

        <details className="pt-1">
          <summary className="cursor-pointer text-gov">{t("pages.rulePolicy.declarationRaw")}</summary>
          <pre className="mt-1 overflow-x-auto border border-line bg-panel p-2 text-[11px]">{JSON.stringify(declaration.content, null, 2)}</pre>
        </details>
      </div>
    </details>
  );
}

/** The starting level is the server's to offer (SPEC-PD-RULE-POLICY-IMPACT-001 R1); escalation and waiver stay the Owner's choice. */
function EnforcementPicker({ value, onChange, prefix, options }: { value: Enforcement; onChange: (value: Enforcement) => void; prefix: string; options: PolicyEnforcementOptionsView | null }) {
  const { t } = useTranslation();
  return <div className="flex flex-wrap items-start gap-2 text-caption">
    {value.start === 'remind' && <p className="w-full text-amber" role="status">{t('pages.activation.policyEnforcement.remindHosts')}</p>}
    <div className="min-w-[14rem] flex-1"><EnforcementStartSelect
      value={value.start}
      onChange={(start) => onChange({ ...value, start, escalateAfterReminders: start === "remind" ? value.escalateAfterReminders : null })}
      options={options}
      ariaLabel={t("pages.rulePolicy.enforcementStart")}
      testId={`${prefix}-start`}
      className="w-full border border-line bg-panel px-2 py-1"
      allowUnset={false}
    /></div>
    <select aria-label={t("pages.rulePolicy.escalation")} data-testid={`${prefix}-escalate`} className="border border-line bg-panel px-2 py-1" value={value.escalateAfterReminders === null ? "never" : String(value.escalateAfterReminders)} onChange={(event) => onChange({ ...value, escalateAfterReminders: event.target.value === "never" ? null : Number(event.target.value) })}>
      <option value="never">{t('pages.activation.policyEnforcement.escalateNever')}</option>{[1,2,3,4,5].map((n) => <option key={n} value={n}>{t('pages.activation.policyEnforcement.escalateCount', { count: n })}</option>)}
    </select>
    <select aria-label={t("pages.rulePolicy.waiverQuota")} data-testid={`${prefix}-quota`} className="border border-line bg-panel px-2 py-1" value={value.waiverQuota} onChange={(event) => onChange({ ...value, waiverQuota: Number(event.target.value) })}>
      {[0,1,2,3].map((n) => <option key={n} value={n}>{t('pages.activation.policyEnforcement.quotaCount', { count: n })}</option>)}
    </select>
  </div>;
}

export function useRulePolicyOverview(enabled: boolean) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const load = useCallback(() => {
    if (inFlight.current !== null) return inFlight.current;
    setRefreshing(true);
    inFlight.current = Promise.resolve().then(async () => {
      try {
        const result = await fetchRulePolicyOverview();
        if (!result.success) { setError(result.error); return; }
        const parsed = parseOverview(result.data);
        if (parsed === null) { setError("unexpected_rule_policy_overview_shape"); return; }
        setOverview(parsed);
        setError(null);
      } catch (error: unknown) {
        setError(error instanceof Error ? error.message : String(error));
      }
    }).finally(() => { inFlight.current = null; setRefreshing(false); });
    return inFlight.current;
  }, []);
  useEffect(() => { if (enabled) void load(); }, [enabled, load]);
  // These are the server's two faults for active policy storage/loading.
  // Missing supplementary history, settings, or trial data stays in its section.
  const activePolicyUnavailable = error !== null || (overview?.unavailable.some(
    item => item.area === "policy activations" || item.area === "policies",
  ) ?? false);
  return { overview, error, refreshing, load, activePolicyUnavailable };
}

type RulePolicyRead = ReturnType<typeof useRulePolicyOverview>;

export function RulePolicyGovernancePanel({ read, showOverview = true }: { read: RulePolicyRead; showOverview?: boolean }) {
  const { t } = useTranslation();
  const translate: TranslateFn = (key, params) => t(key, params);
  const enforcementText = (e: Enforcement) => renderEnforcementSentence(e, translate);
  const { overview, error, refreshing, load, activePolicyUnavailable } = read;
  // Technical details start closed unless a challenger awaits the Owner. They open when one
  // appears after load and are never closed on the Owner's behalf.
  const hasChallengers = (overview?.challengers.length ?? 0) > 0;
  const [technicalOpen, setTechnicalOpen] = useState(hasChallengers);
  useEffect(() => { if (hasChallengers) setTechnicalOpen(true); }, [hasChallengers]);
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [enforcement, setEnforcement] = useState<Record<string, Enforcement>>({});
  const [missedToolCall, setMissedToolCall] = useState<Record<string, string>>({});
  const [missedArtifact, setMissedArtifact] = useState<Record<string, string>>({});
  const [rollbackArtifact, setRollbackArtifact] = useState<Record<string, string>>({});

  useEffect(() => {
    if (overview === null) return;
    setEnforcement((current) => {
      const next = { ...current };
      for (const challenger of overview.challengers) next[challenger.activationId] ??= challenger.currentLive?.enforcement ?? challenger.enforcement;
      for (const lineage of overview.lineages) next[lineage.artifactId] ??= lineage.enforcement;
      return next;
    });
  }, [overview]);

  async function mutate(path: string, body: Record<string, unknown>, okKey: string) {
    setBusy(true);
    try {
      const result = await mutateRulePolicy(path, body);
      if (!result.success) { toast.error(result.error); return; }
      toast.success(t(okKey));
      await load();
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }
  const noteFor = (id: string) => notes[id]?.trim() ?? "";

  if (error !== null) return <>
    {showOverview && <RuleOverview />}
    <section className="mt-8 border border-line bg-panel p-4 rounded-[6px]" data-testid="rule-policy-error"><SectionTitle>{t("pages.rulePolicy.title")}</SectionTitle><p className="mt-2 text-body text-danger">{t("pages.rulePolicy.unavailable", { reason: error })}</p><Button className="mt-3" variant="outline" disabled={refreshing} onClick={() => void load()}>{t("common.retry")}</Button></section>
  </>;
  if (overview === null) return <section className="mt-8 border border-line bg-panel p-4 rounded-[6px]"><SectionTitle>{t("pages.rulePolicy.title")}</SectionTitle><p className="mt-2 text-body text-ink-3">{t("common.loading")}</p></section>;

  return <section className="mt-4 space-y-4" aria-labelledby="rule-policy-title" data-testid="rule-policy-panel">
    {showOverview && (
      <>
        <div><SectionTitle id="rule-policy-title">{t("pages.rulePolicy.title")}</SectionTitle><p className="text-caption text-ink-3">{t("pages.rulePolicy.subtitle")}</p></div>
        <RuleOverview decisionBasisSummary={overview.decisionBasisSummary} />
      </>
    )}
    <details className="group rounded-[8px] border border-line bg-panel/60 px-4 py-3 space-y-6" data-testid="rule-policy-technical-details" open={technicalOpen} onToggle={(event) => { if (event.target === event.currentTarget) setTechnicalOpen(event.currentTarget.open); }}>
    <summary className="flex cursor-pointer list-none items-center justify-between text-body font-medium text-ink-2 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
      <span>{t("pages.rulePolicy.technicalDetails")}</span>
      <span className="text-caption text-ink-4 transition-transform group-open:rotate-90" aria-hidden="true">▸</span>
    </summary>
    {overview.unavailable.map((item) => <div key={`${item.area}-${item.reason}`} className="border-l-2 border-amber px-3 py-2 text-caption text-amber" role="alert">{t("pages.rulePolicy.areaUnavailable", { area: item.area, reason: item.reason })}<span className="block font-mono">{item.nextAction}</span></div>)}

    <div className="border border-line bg-panel rounded-[6px] p-4" data-testid="strictness-card">
      <h3 className="font-medium text-ink">{t("pages.rulePolicy.strictnessTitle")}</h3>
      <p className="mt-1 text-caption text-ink-3">{t("pages.rulePolicy.strictnessBody", { budget: Math.round(overview.strictness.triggerBudget * 100) })}</p>
      {overview.strictness.status === "unavailable" && <p className="mt-2 text-caption text-amber" role="alert">{t("pages.rulePolicy.strictnessUnavailable", { reason: overview.strictness.unavailableReason ?? "unknown" })}</p>}
      <div className="mt-3 flex gap-2">{(["loose","medium","strict"] as const).map((level) => <Button key={level} variant={overview.strictness.value === level ? "default" : "outline"} disabled={busy || overview.strictness.status === "unavailable"} data-testid={`strictness-${level}`} onClick={() => void mutate("/strictness", { strictness: level }, "pages.rulePolicy.strictnessSaved")}>{t(`pages.rulePolicy.strictness.${level}`)}</Button>)}</div>
    </div>

    {overview.challengers.length > 0 && <div className="space-y-3" data-testid="challenger-list"><h3 className="font-medium text-ink">{t("pages.rulePolicy.challengersTitle")}</h3>{overview.challengers.map((challenger) => {
      const id = challenger.activationId;
      const selected = enforcement[id] ?? challenger.currentLive?.enforcement ?? challenger.enforcement;
      const decisionNote = noteFor(id);
      const rawTrialStatus = challenger.trial.complete ? (challenger.trial.reason ?? "complete") : "in_progress";
      const localizedTrialStatus = t(`pages.rulePolicy.trialStatus.${rawTrialStatus}`, { defaultValue: rawTrialStatus });
      return <article key={id} className="rounded-[10px] border border-gov/30 bg-panel p-5 shadow-sm" data-testid={`challenger-${id}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="text-body font-medium text-ink">{t("pages.rulePolicy.challengerState", { status: localizedTrialStatus, judgments: challenger.trial.applicableJudgments })}</div>
            <div className="font-mono text-caption text-ink-4">{challenger.ruleLineageId}</div>
          </div>
          <span className="inline-flex items-center rounded-full border border-amber/30 bg-amber/10 px-2.5 py-0.5 text-caption font-medium text-amber">{t("pages.rulePolicy.notLiveYet")}</span>
        </div>

        <div className="mt-3 rounded-[8px] bg-surface/70 px-3.5 py-2.5 space-y-1 text-caption text-ink-2">
          <div className="font-medium text-ink">{t("pages.rulePolicy.comparisonAgree", { count: challenger.comparison.unchanged, total: challenger.comparison.pairedDecisions })}</div>
          <div>{t("pages.rulePolicy.comparisonDiff", { live: challenger.comparison.fewerBlocks, challenger: challenger.comparison.moreBlocks })}</div>
          {challenger.changeSummary != null && <p className="pt-0.5 text-ink-2">{t("pages.rulePolicy.ruleDiffChangeSummary", { summary: challenger.changeSummary })}</p>}
        </div>

        <p className="mt-2.5 text-caption text-ink-3" data-testid="challenger-label-coverage">
          {t("pages.rulePolicy.reviewCoverage", {
            reviewed: challenger.comparison.reviewedLiveBlocks ?? "—", disputed: challenger.comparison.disputedLiveBlocks ?? "—",
            missed: challenger.comparison.missedCorrectBlocks ?? "—", retained: challenger.comparison.retainedFalsePositives ?? "—",
          })}
        </p>

        <details className="mt-2.5">
          <summary className="cursor-pointer text-caption text-gov hover:underline">{t("pages.rulePolicy.challengerDetailsToggle", { defaultValue: "展开详细对比数据与规则差异" })}</summary>
          <div className="mt-2 grid gap-1 text-caption text-ink-3">
            {(challenger.comparison.liveOnly > 0 || challenger.comparison.challengerOnly > 0) && <span className="text-amber">{t("pages.rulePolicy.comparisonSingleSided", { liveOnly: challenger.comparison.liveOnly, challengerOnly: challenger.comparison.challengerOnly })}</span>}
            {(challenger.comparison.liveOnlySamples?.length ?? 0) > 0 && <span>{t("pages.rulePolicy.singleSidedSamplesLabel")} {challenger.comparison.liveOnlySamples.map((sample) => `${sample.hostSessionId}·${sample.toolCallId}:${sample.conclusion}`).join(", ")}</span>}
            {(challenger.comparison.challengerOnlySamples?.length ?? 0) > 0 && <span>{t("pages.rulePolicy.singleSidedChallengerSamplesLabel")} {challenger.comparison.challengerOnlySamples.map((sample) => `${sample.hostSessionId}·${sample.toolCallId}:${sample.conclusion}`).join(", ")}</span>}
            <span>{t("pages.rulePolicy.currentEnforcement", { value: enforcementText(challenger.currentLive?.enforcement ?? challenger.enforcement) })}</span>
            <span>{challenger.suggestedEnforcement != null && t("pages.rulePolicy.suggestedEnforcement", { value: enforcementText(challenger.suggestedEnforcement) })}</span>
          </div>
          {challenger.ruleDiff != null && <div className="mt-3"><h4 className="text-caption font-medium text-ink">{t("pages.rulePolicy.ruleDiffTitle")}</h4><div className="mt-2 space-y-1">{Object.entries(challenger.ruleDiff).map(([field, values]) => {
            const changed = values.current !== values.proposed;
            return <div key={field} className="grid grid-cols-[10rem_1fr_1fr] gap-2 text-caption"><span className="text-ink-3">{t(`pages.rulePolicy.ruleDiffField.${field}`)}</span><span className="text-ink-3">{values.current}</span><span className={changed ? "text-amber" : "text-ink-3"}>{values.proposed}{changed ? ` · ${t("pages.rulePolicy.ruleDiffChanged")}` : ""}</span></div>;
          })}</div></div>}
        </details>

        <div className="mt-3"><EnforcementPicker prefix={`challenger-enforcement-${id}`} value={selected} onChange={(value) => setEnforcement((current) => ({ ...current, [id]: value }))} options={challenger.enforcementOptions} /></div>
        <input className="mt-2.5 w-full rounded-[6px] border border-line bg-panel px-3 py-1.5 text-caption" placeholder={t("pages.rulePolicy.notePlaceholder")} aria-describedby={`decision-note-hint-${id}`} value={notes[id] ?? ""} onChange={(event) => setNotes((current) => ({ ...current, [id]: event.target.value }))} />
        <p id={`decision-note-hint-${id}`} className="mt-1 text-[11px] text-ink-4">{t("pages.rulePolicy.noteRequiredHint", { defaultValue: "填写决定理由后，才能点击采用或暂不采用。" })}</p>
        <div className="mt-3 flex flex-wrap gap-2"><Button disabled={busy || decisionNote === "" || !isLevelOffered(challenger.enforcementOptions, selected.start)} aria-describedby={`decision-note-hint-${id}`} data-testid={`approve-${id}`} onClick={() => void mutate(`/challenger/${encodeURIComponent(id)}/approve`, { note: decisionNote, enforcement: selected }, "pages.rulePolicy.challengerApproved")}>{t("pages.rulePolicy.approve")}</Button><Button variant="outline" disabled={busy || decisionNote === ""} aria-describedby={`decision-note-hint-${id}`} data-testid={`reject-${id}`} onClick={() => void mutate(`/challenger/${encodeURIComponent(id)}/reject`, { reason: decisionNote }, "pages.rulePolicy.challengerRejected")}>{t("pages.rulePolicy.reject")}</Button></div>
      </article>;
    })}</div>}

    <div className="space-y-3" data-testid="lineage-list"><h3 className="font-medium text-ink">{t("pages.rulePolicy.metricsTitle")}</h3>{overview.lineages.length === 0 ? (!activePolicyUnavailable && <p className="text-body text-ink-3">{t("pages.rulePolicy.noLiveRules")}</p>) : overview.lineages.map((lineage) => {
      const rollbackCandidates = lineage.versions.filter((version) => version.ownerApproved && version.artifactId !== lineage.artifactId && version.activeMode === null);
      const rollbackId = `rollback-${lineage.artifactId}`;
      const rollbackChoice = rollbackArtifact[lineage.ruleLineageId] ?? "";
      const rollbackTarget = rollbackCandidates.find((version) => version.artifactId === rollbackChoice);
      const rollbackNote = notes[rollbackId]?.trim() ?? "";
      const selected = enforcement[lineage.artifactId] ?? lineage.enforcement;
      return <article key={lineage.ruleLineageId} className="border border-line bg-panel rounded-[6px] p-4" data-testid={`lineage-${lineage.ruleLineageId}`}>
        <div className="font-mono text-caption text-ink-3">{lineage.ruleId}</div>
        {lineage.metrics.status !== "ok" ? <p className="mt-2 text-body text-amber">{t("pages.rulePolicy.metricsUnavailable", { reason: lineage.metrics.unavailableReason ?? "unknown" })}</p> : <div className="mt-2 grid grid-cols-2 gap-2 text-body text-ink-2 md:grid-cols-5"><span>{t("pages.rulePolicy.triggerRate")}: {pct(lineage.metrics.triggerRate?.rate)}</span><span>{t("pages.rulePolicy.complianceRate")}: {pct(lineage.metrics.complianceRate?.rate)}</span><span>{t("pages.rulePolicy.appealRate")}: {pct(lineage.metrics.appealRate?.rate)}</span><span>{t("pages.rulePolicy.falseBlocks")}: {lineage.metrics.falseBlocks ?? 0}</span><span>{t("pages.rulePolicy.missedBlocks")}: {lineage.metrics.missedBlocks ?? 0}</span></div>}
        <details className="mt-3"><summary className="cursor-pointer text-caption text-gov">{t("pages.rulePolicy.versionChain")}</summary><div className="mt-2 space-y-1">{lineage.versions.map((version) => <div key={version.artifactId} className="font-mono text-caption text-ink-3">v{version.versionSequence ?? "?"} · {version.artifactId} · {version.activeMode ?? t("pages.rulePolicy.inactiveVersion")}{version.ownerApproved ? ` · ${t("pages.rulePolicy.ownerApproved")}` : ""}</div>)}</div></details>
        {rollbackCandidates.length > 0 && <div className="mt-3 border-t border-line pt-3"><EnforcementPicker prefix={rollbackId} value={selected} onChange={(value) => setEnforcement((current) => ({ ...current, [lineage.artifactId]: value }))} options={rollbackTarget?.enforcementOptions ?? null} /><select aria-label={t("pages.rulePolicy.rollbackVersion")} className="mt-2 w-full border border-line bg-panel px-2 py-1 text-caption" data-testid={`rollback-version-${lineage.ruleLineageId}`} value={rollbackChoice} onChange={(event) => setRollbackArtifact((current) => ({ ...current, [lineage.ruleLineageId]: event.target.value }))}><option value="">{t("pages.rulePolicy.chooseRollbackVersion")}</option>{rollbackCandidates.map((version) => <option key={version.artifactId} value={version.artifactId}>v{version.versionSequence ?? "?"} · {version.artifactId}</option>)}</select><input className="mt-2 w-full border border-line bg-panel px-2 py-1 text-caption" placeholder={t("pages.rulePolicy.rollbackNote")} value={notes[rollbackId] ?? ""} onChange={(event) => setNotes((current) => ({ ...current, [rollbackId]: event.target.value }))} /><Button className="mt-2" variant="outline" disabled={busy || rollbackTarget === undefined || rollbackNote === "" || (rollbackTarget !== undefined && !isLevelOffered(rollbackTarget.enforcementOptions, selected.start))} data-testid={`rollback-${lineage.ruleLineageId}`} onClick={() => rollbackTarget !== undefined && void mutate("/rollback", { targetArtifactId: rollbackTarget.artifactId, currentArtifactId: lineage.artifactId, note: rollbackNote, enforcement: selected }, "pages.rulePolicy.rollbackDone")}>{t("pages.rulePolicy.rollbackTo", { version: rollbackTarget?.versionSequence ?? "?" })}</Button></div>}
      </article>;
    })}</div>

    <div data-testid="recent-judgments"><h3 className="font-medium text-ink">{t("pages.rulePolicy.judgmentsTitle")}</h3>{overview.recentJudgments.length === 0 ? <p className="mt-2 text-body text-ink-3">{t("pages.rulePolicy.noJudgments")}</p> : <div className="mt-2 space-y-2">{overview.recentJudgments.slice(0, 10).map((judgment) => <div key={judgment.decisionId} className="border border-line bg-panel rounded-[4px] p-3" data-testid={`judgment-${judgment.decisionId}`}><div className="flex flex-wrap items-center justify-between gap-2"><div><span className="text-body text-ink" data-testid={`judgment-summary-${judgment.decisionId}`}>{t(`pages.rulePolicy.mode.${judgment.mode}`, { defaultValue: judgment.mode })} · {t(`pages.rulePolicy.conclusion.${judgment.conclusion}`, { defaultValue: judgment.conclusion })}</span><span className="block font-mono text-caption text-ink-3">{judgment.ruleId} · {judgment.decidedAt}</span></div><span className="flex gap-1">{judgment.labels.map((label) => <span key={label.label} className="border border-line px-1 text-caption">{label.label}</span>)}</span></div><div className="mt-2 flex gap-2">{judgment.blockLabelEligible && <><Button size="sm" variant="outline" disabled={busy} onClick={() => void mutate("/labels/decision", { decisionId: judgment.decisionId, label: "correct_block" }, "pages.rulePolicy.labelSaved")}>{t("pages.rulePolicy.correctBlock")}</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => void mutate("/labels/decision", { decisionId: judgment.decisionId, label: "false_positive" }, "pages.rulePolicy.labelSaved")}>{t("pages.rulePolicy.falsePositive")}</Button></>}<Link className="text-caption text-gov hover:underline" to={`/report-problem?source=rule_policy&ruleId=${encodeURIComponent(judgment.ruleId)}&sessionId=${encodeURIComponent(judgment.hostSessionId)}`}>{t("pages.rulePolicy.markPain")}</Link></div></div>)}</div>}</div>

    <div data-testid="fact-requests"><h3 className="font-medium text-ink">{t("pages.rulePolicy.factRequestsTitle")}</h3><p className="mt-1 text-caption text-ink-3">{t("pages.rulePolicy.factRequestsBody")}</p>{overview.factRequests.length === 0 ? <p className="mt-2 text-body text-ink-3">{t("pages.rulePolicy.noFactRequests")}</p> : <div className="mt-2 space-y-2">{overview.factRequests.map((request) => <article key={request.requestId} className="border border-line bg-panel rounded-[4px] p-3" data-testid={`fact-request-${request.requestId}`}><div className="flex flex-wrap justify-between gap-2"><span className="text-body text-ink">{request.observe}</span><span className="border border-line px-1 text-caption text-ink-3">{t(`pages.rulePolicy.factRequestStatus.${request.status}`)}</span></div><div className="mt-2 grid gap-1 text-caption text-ink-3"><span>{t("pages.rulePolicy.factRequestWhy")}: {request.why}</span><span>{t("pages.rulePolicy.factRequestSource")}: {request.possibleSource}</span><span>{t("pages.rulePolicy.factRequestPrinciples")}: {request.principleIds.join(", ")}</span><span>{t("pages.rulePolicy.factRequestCount", { count: request.requestCount })} · {request.updatedAt}</span></div></article>)}</div>}</div>

    <div data-testid="policy-sessions"><h3 className="font-medium text-ink">{t("pages.rulePolicy.sessionsTitle")}</h3>{overview.sessions.length === 0 ? <p className="mt-2 text-body text-ink-3">{t("pages.rulePolicy.noSessions")}</p> : <div className="mt-2 space-y-2">{overview.sessions.map((session, index) => {
      const key = `${session.hostKind}:${session.projectWorkspacePath}:${session.hostSessionId}`;
      const artifactChoice = missedArtifact[key] ?? "";
      return <details key={key} className="border border-line bg-panel rounded-[4px] p-3" data-testid={`session-${session.hostSessionId}`}><summary className="cursor-pointer text-body text-ink">{session.hostKind} · #{index + 1} · {session.lastAt} · {t("pages.rulePolicy.sessionCounts", { decisions: session.decisionCount, blocks: session.blockedCount })}</summary><div className="mt-2 text-caption text-ink-3">{session.projectWorkspacePath} · {session.lastAt}</div><div className="mt-2"><h4 className="text-caption font-medium text-ink">{t("pages.rulePolicy.declarationsTitle")}</h4>{session.declarations.length === 0 ? <p className="text-caption text-ink-4">{t("pages.rulePolicy.noDeclarations")}</p> : session.declarations.map((declaration, index) => declaration.recordKind === "declaration" ? <DeclarationCausalCard key={`${declaration.recordKind}-${declaration.revision}-${index}`} sessionHostSessionId={session.hostSessionId} declaration={declaration} busy={busy} onLabelDeviation={(endpoint, body) => mutate(endpoint, body, "pages.rulePolicy.labelSaved")} t={translate} /> : <article key={`${declaration.recordKind}-${declaration.revision}-${index}`} className="mt-2 border border-line bg-surface p-2" data-testid={`declaration-${session.hostSessionId}-${declaration.revision}`}><div className="flex flex-wrap justify-between gap-2 text-caption text-ink-3"><span>{t(`pages.rulePolicy.recordKind.${declaration.recordKind}`)} · rev {declaration.revision} · {declaration.recordedAt}</span>{declaration.qualityLabels.length === 0 ? <span className="text-ink-4">{t("pages.rulePolicy.notAudited")}</span> : <span className="flex gap-1">{declaration.qualityLabels.map((label) => <span key={`${label.ruleLineageId}-${label.createdAt}`} className="border border-line px-1">{t(`pages.rulePolicy.quality.${label.label}`)}</span>)}</span>}</div>{declaration.qualityLabels.map((label) => label.note !== null && <p key={`${label.ruleLineageId}-note`} className="mt-1 text-caption text-ink-3">{t("pages.rulePolicy.auditReason")}: {label.note}</p>)}{typeof declaration.content === 'object' && declaration.content !== null && Object.hasOwn(declaration.content, 'reason') && 'reason' in declaration.content && typeof declaration.content.reason === 'string' && <p className="mt-2 whitespace-pre-wrap break-words">{declaration.content.reason}</p>}<details className="mt-2"><summary className="cursor-pointer text-caption text-gov">{t("pages.rulePolicy.declarationRaw")}</summary><pre className="mt-1 overflow-x-auto border border-line bg-panel p-2 text-[11px]">{JSON.stringify(declaration.content, null, 2)}</pre></details></article>)}</div><div className="mt-3 flex items-end gap-2"><input className="border border-line bg-panel px-2 py-1 text-caption" placeholder={t("pages.rulePolicy.toolCallId")} value={missedToolCall[key] ?? ""} onChange={(event) => setMissedToolCall((current) => ({ ...current, [key]: event.target.value }))} /><select aria-label={t("pages.rulePolicy.missedRule")} className="border border-line bg-panel px-2 py-1 text-caption" data-testid={`missed-rule-${session.hostSessionId}`} value={artifactChoice} onChange={(event) => setMissedArtifact((current) => ({ ...current, [key]: event.target.value }))}><option value="">{t("pages.rulePolicy.chooseRule")}</option>{overview.lineages.map((lineage) => <option key={lineage.artifactId} value={lineage.artifactId}>{lineage.ruleId}</option>)}</select><Button size="sm" variant="outline" disabled={busy || artifactChoice === "" || !/^\d+$/.test(missedToolCall[key] ?? "")} onClick={() => void mutate("/labels/missed", { sessionId: session.hostSessionId, artifactId: artifactChoice, toolCallId: Number(missedToolCall[key]) }, "pages.rulePolicy.labelSaved")}>{t("pages.rulePolicy.missedBlock")}</Button><Link className="text-caption text-gov hover:underline" to={`/report-problem?source=rule_policy_session&sessionId=${encodeURIComponent(session.hostSessionId)}`}>{t("pages.rulePolicy.markPain")}</Link></div></details>;
    })}</div>}</div>
    </details>
  </section>;
}
