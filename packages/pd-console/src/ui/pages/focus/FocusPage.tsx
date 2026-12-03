import { useState, useEffect, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { StatePanel } from "../../components/ui/state-panel.js";
import { FreshnessStamp } from "../../components/layout/freshness-stamp.js";
import {
  fetchGovernanceQueue,
  fetchApprovalsGrouped,
  fetchAllActivations,
  fetchOwnerDecisions,
  fetchRuleBindingQueue,
} from "../../api.js";
import type {
  GovernanceQueueData,
  ApprovalsGroupedData,
  StagnationSignal,
  DegradedSignal,
  ActivationRecord,
} from "../../api.js";
import type { OwnerDecisionItemData, OwnerDecisionReadIssueData } from "../../utils/validators.js";
import { selectApprovalGroupDisplayTitle, showsUnlinkedCandidateNote, validateApprovalsGroupedData } from "./focus-validation.js";
import { splitReadingTitleBody } from "../../utils/reading-layout.js";
import { humanizeRuntimeText, describeApiError } from "../../utils/technical-detail.js";
import { OwnerWorkbench, type OwnerWorkItem, type OwnerWorkItemKind } from "./OwnerWorkbench.js";
import { ApprovalSubjectReading } from "./ApprovalSubjectReading.js";
import type { RuleBindingQueueView } from "../../../shared/rule-candidate-binding-contract.js";
import { OwnerDecisionCard } from "./OwnerDecisionCard.js";
import { RuleCandidateBindingPanel, deriveRuleBindingCardState } from './RuleCandidateBindingPanel.js';
import { PromptCapacitySection } from "./PromptCapacitySection.js";

import { fetchGovernanceExperience, fetchOwnerDecisionInbox, fetchPainInbox, fetchPainPerceptionConfig } from "../../api.js";
import type { OwnerDecisionInboxData } from "../../api.js";
import type {
  GovernanceExperienceSnapshot,
  GovernanceExperienceReasonCode,
  GovernanceExperienceNextActionCode,
  GovernancePrimaryAttention,
  WorkspaceEnvironment,
  GovernanceActivityCategorySummary,
} from "@principles/core/runtime";

type DecisionResult =
  | { success: true; warning?: string }
  | { success: false; error: string; nextAction?: string };

/**
 * PRI-889: 「需要你决定」区的决策卡来源选择。
 * 分组审批数据可用时，activation_approval 决策由 PendingReviewCard（带
 * 批准/拒绝/修订按钮）承载，同名的 OwnerDecisionCard（只剩死链 CTA）不再
 * 重复渲染；分组数据不可用时全部保留 —— 决策不静默消失（rc-9）。
 */
export function selectDecisionSurfaceItems<T extends { kind: string }>(
  ownerDecisionItems: readonly T[],
  groupedAvailable: boolean,
): T[] {
  return groupedAvailable
    ? ownerDecisionItems.filter((item) => item.kind !== "activation_approval")
    : [...ownerDecisionItems];
}

export function summarizeDecisionResults(results: readonly DecisionResult[]): {
  allSucceeded: boolean;
  failedCount: number;
  failureReason?: string;
  successWarnings: string[];
} {
  const failures = results.filter((result): result is Extract<DecisionResult, { success: false }> => !result.success);
  const first = failures[0];
  const successWarnings = results
    .flatMap((result) => (result.success && typeof result.warning === "string" ? [result.warning] : []));
  return {
    allSucceeded: failures.length === 0,
    failedCount: failures.length,
    ...(first
      ? { failureReason: first.nextAction ? `${first.error} ${first.nextAction}` : first.error }
      : {}),
    successWarnings,
  };
}

/**
 * SPEC-PD-UIUX-001 R2: how the owner-inbox display items map onto the Focus
 * page after the reading-order rework. Pure display partitioning — no
 * permission or lifecycle decisions happen here.
 *
 * - decision items whose principleId matches an on-screen action card are NOT
 *   duplicated as full cards (one primary action surface per object); the
 *   match uses the verified principleId association field, never titles;
 * - unmatched decision items are preserved (with their own entry) — objects
 *   are never hidden for visual tidiness;
 * - two different decisions of the same principle are never merged: each
 *   action card keeps its own object; this partition only affects the
 *   display-only inbox projection;
 * - blocked items follow the inbox.attention semantics: 'individual' items
 *   render one card each, everything else gets one aggregate count;
 * - historical unknowns stay an explanatory notice (not part of the todo
 *   count).
 */
export function partitionInboxForDisplay<T extends { principleId: string; inbox: { group: string; attention: string } }>(
  inbox: {
    groups: {
      decision: T[];
      blocked: T[];
      recovery: T[];
    };
    historicalUnknown: { count: number };
  },
  actionCardPrincipleIds: ReadonlySet<string>,
): {
  unmatchedDecisions: T[];
  blockedIndividual: T[];
  blockedAggregate: T[];
  recovery: T[];
  pendingTotal: number;
} {
  const blockedIndividual = inbox.groups.blocked.filter((item) => item.inbox.attention === "individual");
  const blockedAggregate = inbox.groups.blocked.filter((item) => item.inbox.attention !== "individual");
  const unmatchedDecisions = inbox.groups.decision.filter((item) => !actionCardPrincipleIds.has(item.principleId));
  return {
    unmatchedDecisions,
    blockedIndividual,
    blockedAggregate,
    recovery: inbox.groups.recovery,
    // 待处理口径: decision + blocked-individual + recovery (INV-01 lineage).
    pendingTotal: inbox.groups.decision.length + blockedIndividual.length + inbox.groups.recovery.length,
  };
}

/**
 * SPEC-PD-UIUX-001 R2 (Owner review round 2): the conclusion strip's headline
 * must never claim the system is clear when the inbox response cannot back
 * that claim.
 *
 * Modes (display-only; no permission derivation):
 * - 'unavailable' — inbox projection off (feature_disabled surfaces as
 *   ownerInbox===null with NO error) or the request failed.
 * - 'degraded' — the inbox answered HTTP-success but carries
 *   `degraded: { reason, nextAction }` (e.g. principle ledger unreadable, the
 *   server then returns EMPTY groups): the strip shows the server's reason.
 * - 'ok' — the inbox answered without degradation.
 */
export function deriveConclusionDisplay(input: {
  ownerInbox: { groups: { decision: unknown[] }; degraded?: { reason: string; nextAction: string } } | null;
  ownerInboxError: string | null;
}): {
  mode: 'ok' | 'degraded' | 'unavailable';
  degraded?: { reason: string; nextAction: string };
} {
  if (input.ownerInbox === null || input.ownerInboxError !== null) return { mode: 'unavailable' };
  if (input.ownerInbox.degraded !== undefined) return { mode: 'degraded', degraded: input.ownerInbox.degraded };
  return { mode: 'ok' };
}

// ── i18n code mapping helpers ─────────────────────────────────────────────

/** Map a stateReasonCode to an i18n key, with optional interpolation params. */
function getStateReasonText(
  code: string,
  t: (key: string, params?: Record<string, unknown>) => string,
  pendingReviewCount: number,
): string {
  const i18nKey = `pages.focus.stateReason.${code}`;
  const text = t(i18nKey, { count: pendingReviewCount });
  // If i18n key is not found, t() returns the key itself — fall back to code
  return text === i18nKey ? code : text;
}

/** Map a nextActionCode to an i18n key. */
function getNextActionText(
  code: string,
  t: (key: string) => string,
): string {
  const i18nKey = `pages.focus.nextAction.${code}`;
  const text = t(i18nKey);
  return text === i18nKey ? code : text;
}

/** Map a degraded signal reasonCode to an i18n key. */
function getDegradedReasonText(
  code: string,
  t: (key: string) => string,
): string {
  const i18nKey = `pages.focus.degradedReason.${code}`;
  const text = t(i18nKey);
  return text === i18nKey ? code : text;
}

/** Map a degraded signal nextActionCode to an i18n key. */
function getDegradedNextActionText(
  code: string,
  t: (key: string) => string,
): string {
  const i18nKey = `pages.focus.degradedNextAction.${code}`;
  const text = t(i18nKey);
  return text === i18nKey ? code : text;
}

// ── Owner identity configure guide (PRI-578 PR-3-B) ──────────────────────────
// Show a copyable command + doc link whenever the snapshot reports the Owner
// identity as missing — regardless of which issue owns the headline (recovery /
// degraded can outrank setup_required on busy workspaces). Guidance only: no
// persistence, no new write path (host env vars remain the single source).

export interface OwnerConfigureCommand {
  /** i18n key for the shell label, e.g. "pages.focus.experience.ownerGuide.cmdPowerShell". */
  labelKey: string;
  /** Exact multi-line command to set both variables in that shell. */
  command: string;
}

export interface OwnerConfigureGuide {
  docUrl: string;
  commands: readonly OwnerConfigureCommand[];
}

export const OWNER_CONFIGURE_DOC_URL =
  "https://github.com/csuzngjh/principles/blob/main/docs/runbooks/ops/owner-identity-configuration.md";

export const OWNER_CONFIGURE_COMMANDS: readonly OwnerConfigureCommand[] = [
  {
    labelKey: "pages.focus.experience.ownerGuide.cmdPowerShell",
    command:
      "[Environment]::SetEnvironmentVariable('PD_OWNER_ID', '<owner-id>', 'User')\n[Environment]::SetEnvironmentVariable('PD_OWNER_CREDENTIAL_ID', '<credential-id>', 'User')",
  },
  {
    labelKey: "pages.focus.experience.ownerGuide.cmdBash",
    command:
      "echo 'export PD_OWNER_ID=\"<owner-id>\"' >> ~/.bashrc\necho 'export PD_OWNER_CREDENTIAL_ID=\"<credential-id>\"' >> ~/.bashrc\nsource ~/.bashrc",
  },
];

/** Returns the configure guide when the Owner identity is missing, else null. */
export function deriveOwnerConfigureGuide(
  ownerIdentityConfiguration: string | undefined,
): OwnerConfigureGuide | null {
  if (ownerIdentityConfiguration !== "missing") return null;
  return { docUrl: OWNER_CONFIGURE_DOC_URL, commands: OWNER_CONFIGURE_COMMANDS };
}

// ── Sub-components ───────────────────────────────────────────────────────────

function ProseSummary({
  pendingCount,
  deviationCount,
  stagnationCount,
  evidenceCount,
}: {
  pendingCount: number;
  deviationCount: number;
  stagnationCount: number;
  evidenceCount: number;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="text-sm leading-relaxed text-ink-2 mb-7 px-[18px] py-[14px] bg-panel border border-line rounded-[6px]"
      role="status"
      aria-live="polite"
    >
      <span className="text-ink-3">{t("pages.focus.summaryLabel")}</span>{" "}
      <span className="font-mono font-semibold text-ink">{pendingCount}</span>{" "}
      <span className="text-ink-3">{t("pages.focus.summaryPending")}</span>{" "}
      /{" "}
      {evidenceCount > 0 ? (
        <>
          <span className="font-mono font-semibold text-ink">{evidenceCount}</span>{" "}
          <span className="text-ink-3">{t("pages.focus.summaryEvidence")}</span>{" "}
        </>
      ) : (
        <>
          <span className="font-mono font-semibold text-ink">{deviationCount}</span>{" "}
          <span className="text-ink-3">{t("pages.focus.summaryDeviation")}</span>{" "}
        </>
      )}
      /{" "}
      <span className="font-mono font-semibold text-ink">{stagnationCount}</span>{" "}
      <span className="text-ink-3">{t("pages.focus.summaryStagnation")}</span>
    </div>
  );
}

// ── Wave 4: Feedback Stratification ──────────────────────────────────────────
// Shows three feedback layers by timescale, so the Owner sees what the system
// already handled vs. what actually needs their judgment. Implements the
// "feedback latency stratification" principle from the co-evolution article.

function FeedbackStratification({
  gateBlocksToday,
  inProgressCount,
  pendingCount,
}: {
  gateBlocksToday: number;
  inProgressCount: number;
  pendingCount: number;
}) {
  const { t } = useTranslation();
  // Hide entirely when all three are zero — no feedback to stratify.
  if (gateBlocksToday === 0 && inProgressCount === 0 && pendingCount === 0) {
    return null;
  }
  return (
    <div className="mb-7 px-[18px] py-[14px] bg-panel border border-line rounded-[6px]">
      <div className="font-mono text-eyebrow uppercase tracking-[0.08em] text-ink-4 mb-3">
        {t("pages.focus.stratLabel")}
      </div>
      <div className="flex items-stretch gap-3 flex-wrap">
        {/* Layer 1: seconds-level — auto-blocked, sink down */}
        <div className="flex-1 min-w-[140px] px-3 py-2 bg-surface/60 border border-line rounded-[4px]">
          <div className="flex items-baseline gap-1.5">
            <span className="font-mono font-semibold text-subtitle text-ink-4 tabular-nums">{gateBlocksToday}</span>
            <span className="text-[12px] text-ink-3">{t("pages.focus.stratGateBlocks")}</span>
          </div>
          <div className="text-caption text-ink-4 mt-0.5 leading-snug">{t("pages.focus.stratGateBlocksHint")}</div>
        </div>
        {/* Layer 2: minutes/hours — system processing, neutral */}
        <div className="flex-1 min-w-[140px] px-3 py-2 bg-surface/60 border border-line rounded-[4px]">
          <div className="flex items-baseline gap-1.5">
            <span className="font-mono font-semibold text-subtitle text-teal-600 tabular-nums">{inProgressCount}</span>
            <span className="text-[12px] text-ink-3">{t("pages.focus.stratInProgress")}</span>
          </div>
          <div className="text-caption text-ink-4 mt-0.5 leading-snug">{t("pages.focus.stratInProgressHint")}</div>
        </div>
        {/* Layer 3: hours/days — needs Owner judgment, lift up */}
        <div className="flex-1 min-w-[140px] px-3 py-2 bg-gov/5 border border-gov/30 rounded-[4px] relative">
          <div className="flex items-baseline gap-1.5">
            <span className="font-mono font-semibold text-subtitle text-gov tabular-nums">{pendingCount}</span>
            <span className="text-[12px] text-gov">{t("pages.focus.stratPendingReview")}</span>
          </div>
          <div className="text-caption text-ink-4 mt-0.5 leading-snug">{t("pages.focus.stratPendingReviewHint")}</div>
          <span className="absolute -top-2 right-2 inline-flex items-center border border-gov/40 text-gov bg-panel rounded-[2px] px-[6px] py-0.5 font-mono text-caption uppercase tracking-wider">
            {t("pages.focus.stratYouAreHere")}
          </span>
        </div>
      </div>
    </div>
  );
}

function StagnationSignalCard({ signal }: { signal: StagnationSignal }) {
  const { t } = useTranslation();
  const label =
    signal.type === "never_activated"
      ? t("pages.focus.stagnationNeverActivated")
      : t("pages.focus.stagnationNoPain");

  return (
    <article className="relative pl-[22px] py-[14px] pr-[18px] bg-panel border border-amber/20 border-l-[3px] border-l-amber rounded-[6px]">
      <div className="text-ink-2 text-sm leading-relaxed">
        <span className="font-medium text-ink">{label}</span>{" "}
        — {signal.principleId} · {signal.daysSince}{" "}
        {t("pages.focus.stagnationDaysSince")}
      </div>
      <Link
        to={`/activation`}
        className="inline-flex items-center mt-2 text-gov text-body hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
      >
        {t("pages.focus.viewFullChain")} →
      </Link>
    </article>
  );
}

function DegradedSignalCard({ signal }: { signal: DegradedSignal }) {
  const { t } = useTranslation();
  const sourceLabel = signal.source === "internalization_task"
    ? t("pages.focus.degradedSourceInternalization")
    : signal.source === "chain_integrity"
      ? t("pages.focus.degradedSourceChainIntegrity")
      : signal.source === "source_unavailable"
        ? t("pages.focus.degradedSourceUnavailable")
        : signal.source;

  // Use i18n-mapped text from reasonCode/nextActionCode
  const reasonText = getDegradedReasonText(signal.reasonCode, t);
  const nextActionText = getDegradedNextActionText(signal.nextActionCode, t);

  return (
    <article className="relative pl-[22px] py-[14px] pr-[18px] bg-panel border border-amber/20 border-l-[3px] border-l-amber rounded-[6px]">
      {/* Source label */}
      <div className="flex items-center gap-2 mb-2">
        <span className="inline-flex items-center border border-amber/35 text-amber rounded-[2px] px-[7px] py-1 font-mono text-eyebrow uppercase">
          {sourceLabel}
        </span>
      </div>
      {/* Reason (i18n) */}
      <div className="text-ink-2 text-sm leading-relaxed">
        {reasonText}
      </div>
      {/* Raw debug detail — collapsed by default to avoid unsanitized last_error in main view */}
      {signal.reason && (
        <details className="mt-1">
          <summary className="text-ink-4 text-caption font-mono cursor-pointer hover:underline">
            {t("pages.focus.advancedDiagnostics")}
          </summary>
          <div className="text-ink-4 text-[12px] leading-snug mt-1 font-mono bg-surface/40 px-2 py-1 rounded-[3px] break-all">
            {signal.reason}
          </div>
        </details>
      )}
      {/* Next action (i18n) */}
      <div className="mt-2 text-ink-4 text-body leading-snug">
        <span className="font-medium">{t("pages.focus.degradedNextActionLabel")}</span>{" "}
        {nextActionText}
      </div>
    </article>
  );
}

function OnboardingGuide() {
  const { t } = useTranslation();
  const steps = [
    t("pages.focus.onboardingStep1"),
    t("pages.focus.onboardingStep2"),
    t("pages.focus.onboardingStep3"),
    t("pages.focus.onboardingStep4"),
    t("pages.focus.onboardingStep5"),
  ];

  return (
    <div className="bg-panel border border-line rounded-[6px] p-6">
      <SectionTitle>{t("pages.focus.onboardingTitle")}</SectionTitle>
      <ol className="space-y-3">
        {steps.map((step, i) => (
          <li key={i} className="flex gap-3 text-ink-2 text-sm leading-relaxed">
            <span className="font-mono text-ink-4 text-caption mt-0.5 shrink-0">
              {String(i + 1).padStart(2, "0")}
            </span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * PRI-332: Shown when all counts are zero and sources are healthy.
 * Explains to the owner that PD has checked everything — not that PD is broken.
 */
function ZeroStateHealthy() {
  const { t } = useTranslation();
  return (
    <div className="bg-panel border border-line rounded-[6px] p-6">
      <p className="text-ink-2 text-sm leading-relaxed">
        {t("pages.focus.zeroStateHealthy")}
      </p>
    </div>
  );
}

/**
 * PRI-332: Shown when state_db_missing — first-time setup explanation.
 */
function ZeroStateDbMissing() {
  const { t } = useTranslation();
  return (
    <div className="bg-panel border border-line rounded-[6px] p-6">
      <p className="text-ink-2 text-sm leading-relaxed">
        {t("pages.focus.zeroStateDbMissing")}
      </p>
      <div className="mt-3 text-ink-4 text-body">
        <span className="font-medium">{t("pages.focus.nextActionLabel")}</span>{" "}
        {getNextActionText("run_config_doctor", t)}
      </div>
    </div>
  );
}

function InProgressGuide({ summary }: { summary: string }) {
  const { t } = useTranslation();
  return (
    <div className="bg-panel border border-line rounded-[6px] p-6">
      <SectionTitle>{t("pages.focus.inProgressTitle")}</SectionTitle>
      <p className="text-ink-2 text-sm leading-relaxed mt-2">
        {summary}
      </p>
      <p className="text-ink-4 text-body leading-relaxed mt-3">
        {t("pages.focus.inProgressDetail")}
      </p>
    </div>
  );
}

function DegradedSummary({ signals }: { signals: DegradedSignal[] }) {
  const { t } = useTranslation();
  return (
    <div className="bg-panel border border-amber/20 border-l-[3px] border-l-amber rounded-[6px] p-5">
      <SectionTitle>{t("pages.focus.degradedTitle")}</SectionTitle>
      <p className="text-ink-2 text-sm leading-relaxed mt-2">
        {t("pages.focus.degradedStateReason")}
      </p>
      <div className="mt-4 space-y-[10px]">
        {signals.map((signal, i) => (
          <DegradedSignalCard key={`${signal.source}-${i}`} signal={signal} />
        ))}
      </div>
    </div>
  );
}

// ── PRI-586: Governance Experience Snapshot display ─────────────────────────
// Exhaustive Record maps over the snapshot enums (ERR-106: no binary ternaries
// folding union members into a default branch). Exported for the i18n parity
// test; keys must exist in BOTH en.json and zh-CN.json (cr10).

export const EXPERIENCE_ATTENTION: Record<GovernancePrimaryAttention, { labelKey: string; badgeClass: string }> = {
  setup_required: { labelKey: "pages.focus.experience.attention.setupRequired", badgeClass: "bg-amber/10 text-amber border border-amber/20" },
  owner_decision_required: { labelKey: "pages.focus.experience.attention.ownerDecisionRequired", badgeClass: "bg-gov/10 text-gov border border-gov/20" },
  recovery_required: { labelKey: "pages.focus.experience.attention.recoveryRequired", badgeClass: "bg-amber/10 text-amber border border-amber/20" },
  degraded: { labelKey: "pages.focus.experience.attention.degraded", badgeClass: "bg-amber/10 text-amber border border-amber/20" },
  background_processing: { labelKey: "pages.focus.experience.attention.backgroundProcessing", badgeClass: "bg-green/10 text-green border border-green/20" },
  all_clear: { labelKey: "pages.focus.experience.attention.allClear", badgeClass: "text-ink-4 border border-line bg-surface/80" },
};

export const EXPERIENCE_REASON: Record<GovernanceExperienceReasonCode, string> = {
  "governance.exp.reason.owner_identity_missing": "pages.focus.experience.reason.ownerIdentityMissing",
  "governance.exp.reason.owner_identity_invalid": "pages.focus.experience.reason.ownerIdentityInvalid",
  "governance.exp.reason.approval_pending": "pages.focus.experience.reason.approvalPending",
  "governance.exp.reason.rulecode_owner_decision": "pages.focus.experience.reason.rulecodeOwnerDecision",
  "governance.exp.reason.no_pending_decision": "pages.focus.experience.reason.noPendingDecision",
  "governance.exp.reason.owner_decision_available": "pages.focus.experience.reason.ownerDecisionAvailable",
  "governance.exp.reason.break_glass_entry": "pages.focus.experience.reason.breakGlassEntry",
  "governance.exp.reason.recovery_required": "pages.focus.experience.reason.recoveryRequired",
  "governance.exp.reason.source_unavailable": "pages.focus.experience.reason.sourceUnavailable",
  "governance.exp.reason.config_invalid": "pages.focus.experience.reason.configInvalid",
  "governance.exp.reason.processing": "pages.focus.experience.reason.processing",
  "governance.exp.reason.workspace_clear": "pages.focus.experience.reason.workspaceClear",
  "governance.exp.reason.workspace_empty": "pages.focus.experience.reason.workspaceEmpty",
};

export const EXPERIENCE_NEXT_ACTION: Record<GovernanceExperienceNextActionCode, string> = {
  "governance.exp.next.configure_owner": "pages.focus.experience.next.configureOwner",
  "governance.exp.next.review_approvals": "pages.focus.experience.next.reviewApprovals",
  "governance.exp.next.inspect_recovery": "pages.focus.experience.next.inspectRecovery",
  "governance.exp.next.inspect_sources": "pages.focus.experience.next.inspectSources",
  "governance.exp.next.fix_config": "pages.focus.experience.next.fixConfig",
  "governance.exp.next.monitor": "pages.focus.experience.next.monitor",
  "governance.exp.next.none": "pages.focus.experience.next.none",
};

const EXPERIENCE_ENVIRONMENT: Record<WorkspaceEnvironment | "unknown", string> = {
  production: "pages.focus.experience.trust.environment.production",
  development: "pages.focus.experience.trust.environment.development",
  demo: "pages.focus.experience.trust.environment.demo",
  test: "pages.focus.experience.trust.environment.test",
  unknown: "pages.focus.experience.trust.environment.unknown",
};

function ExperienceSummaryCard({ snapshot }: { snapshot: GovernanceExperienceSnapshot }) {
  const { t } = useTranslation();
  const attention = EXPERIENCE_ATTENTION[snapshot.summary.primaryAttention];
  const categoryOf = (category: GovernanceActivityCategorySummary["category"]) =>
    snapshot.activity.categories.find(entry => entry.category === category);
  const decision = categoryOf("needs_decision");
  const recovery = categoryOf("needs_recovery");
  const blocked = categoryOf("blocked");
  const processing = categoryOf("processing");
  const firstIssue = snapshot.dataQuality.issueGroups[0];
  const governanceBlocked = snapshot.readiness.ownerIdentityConfiguration !== "configured";
  const blockerKey = snapshot.readiness.ownerIdentityConfiguration === "invalid"
    ? "pages.focus.experience.blocker.identityInvalid"
    : "pages.focus.experience.blocker.identityMissing";
  return (
    <div className="mb-7 px-[18px] py-[14px] bg-panel border border-line rounded-[6px]" data-testid="experience-summary">
      <div className="flex items-center gap-2 mb-1">
        <span className={`inline-flex items-center rounded-[2px] px-[7px] py-1 font-mono text-eyebrow uppercase ${attention.badgeClass}`} role="status">
          {t(attention.labelKey)}
        </span>
      </div>
      <div className="text-ink-2 text-body leading-relaxed mt-1" data-testid="experience-reason">
        {t(EXPERIENCE_REASON[snapshot.summary.reasonCode])}
      </div>
      <div className="text-ink-4 text-body leading-relaxed mt-1">
        <span className="font-medium">{t("pages.focus.nextActionLabel")}</span>{" "}
        {t(EXPERIENCE_NEXT_ACTION[snapshot.summary.nextActionCode])}
      </div>
      {(decision !== undefined || recovery !== undefined || blocked !== undefined || processing !== undefined) && (
        <div className="text-body text-ink-3 mt-2 leading-relaxed" data-testid="experience-activity">
          {decision !== undefined && (
            <span className="mr-4">{t("pages.focus.experience.activity.needsDecision", { count: decision.count })}</span>
          )}
          {recovery !== undefined && (
            <span className="mr-4">{t("pages.focus.experience.activity.needsRecovery", { count: recovery.count })}</span>
          )}
          {blocked !== undefined && <span className="mr-4">{t("pages.focus.experience.activity.blocked")}</span>}
          {/* Processing counts are deliberately folded — "Background processing", never a raw "Processing 405" headline. */}
          {processing !== undefined && (
            <span>{t("pages.focus.experience.activity.processing", { count: processing.count })}</span>
          )}
        </div>
      )}
      {governanceBlocked && (
        <div className="mt-3 flex items-center justify-between gap-3 border border-amber/30 rounded-[6px] bg-surface px-3 py-2.5" data-testid="owner-configure-guide">
          <p className="text-[12px] text-ink-3 leading-relaxed">{t(blockerKey)}</p>
          <Link to="/settings" className="shrink-0 text-[12px] text-gov underline hover:text-gov-2">
            {t("pages.focus.experience.blocker.goSettings")}
          </Link>
        </div>
      )}
      <div className="mt-1 text-[12px] text-ink-4" data-testid="experience-trust">
        {t(EXPERIENCE_ENVIRONMENT[snapshot.trustContext.environmentContext.environment])}
        {" · "}
        {t(`pages.focus.experience.trust.lineage.${snapshot.trustContext.lineageTransparency.confidence}`)}
      </div>
      {snapshot.dataQuality.degraded && (
        <div className="mt-2 text-[12px] text-amber leading-relaxed" data-testid="experience-data-quality">
          {t("pages.focus.experience.dataQuality.degraded", { count: firstIssue?.count ?? 0, reasonCode: firstIssue?.reasonCode ?? "" })}
        </div>
      )}
    </div>
  );
}

// ── Main page component ──────────────────────────────────────────────────────

type LoadingState = "loading" | "loaded" | "error";
type FocusSource = 'summary' | 'approvals' | 'activations' | 'bindings' | 'decisions' | 'inbox';
function decisionWorkKind(kind: string): OwnerWorkItemKind {
  switch (kind) {
    case 'rulecode_decision': return 'promotion';
    case 'evaluator_review': return 'revision';
    case 'rollout_review': return 'validation';
    case 'activation_approval': return 'approval';
    default: return 'unknown';
  }
}
function approvalWorkKind(channel: string): OwnerWorkItemKind {
  switch (channel) {
    case 'prompt': return 'prompt';
    case 'code_tool_hook': return 'rule';
    case 'defer_archive': return 'archive';
    default: return 'unknown';
  }
}
const FOCUS_SOURCES: FocusSource[] = ['summary', 'approvals', 'activations', 'bindings', 'decisions', 'inbox'];

export interface FocusPageProps {
  /** Feature flags from /api/config/summary — gates the experience snapshot path. */
  featureFlags?: Record<string, { enabled: boolean } | undefined>;
}

export function FocusPage({ featureFlags }: FocusPageProps) {
  const { t } = useTranslation();
  // PRI-586: when governance_experience_v1 is enabled the governance summary
  // comes ONLY from the experience snapshot — the legacy queue endpoint is not
  // consulted (SPEC §14.2 no old-queue + snapshot merge). Approvals and
  // activations remain the MUTATION surface (action cards), not a status source.
  const experienceMode = featureFlags?.governance_experience_v1?.enabled === true;
  // Flags still loading (undefined): fire NEITHER governance status endpoint —
  // otherwise a transient legacy queue request goes out before the flag turns
  // experience mode on (wasted call + legacy-panel flash). Hold in `loading`.
  const flagsResolved = featureFlags !== undefined;
  const [bindingQueue, setBindingQueue] = useState<RuleBindingQueueView | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [completedMessage, setCompletedMessage] = useState<{ key: string; message: string } | null>(null);
  const requestEpoch = useRef(0);
  const [pendingSources, setPendingSources] = useState<FocusSource[]>(FOCUS_SOURCES);
  const [queueData, setQueueData] = useState<GovernanceQueueData | null>(null);
  const [experienceData, setExperienceData] = useState<GovernanceExperienceSnapshot | null>(null);
  const [groupedData, setGroupedData] = useState<ApprovalsGroupedData | null>(null);
  const [loadingState, setLoadingState] = useState<LoadingState>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [groupedErrorReason, setGroupedErrorReason] = useState<string | null>(null);
  const [ruleCodeItems, setRuleCodeItems] = useState<ActivationRecord[]>([]);
  const [ruleCodeErrorReason, setRuleCodeErrorReason] = useState<string | null>(null);
  // PRI-629: 统一 Owner Inbox — 两种模式都加载 (决策与治理摘要模式正交)
  const [ownerDecisionItems, setOwnerDecisionItems] = useState<OwnerDecisionItemData[]>([]);
  const [ownerDecisionReadIssues, setOwnerDecisionReadIssues] = useState<OwnerDecisionReadIssueData[]>([]);
  const [ownerDecisionError, setOwnerDecisionError] = useState<string | null>(null);
  // Owner Decision Experience v1: canonical decision inbox (3 groups + aggregate
  // historical notice). Display-only; degradation is observable, never silent.
  const [ownerInbox, setOwnerInbox] = useState<OwnerDecisionInboxData | null>(null);
  const [ownerInboxError, setOwnerInboxError] = useState<string | null>(null);
  // PD_PROMPT_CAPACITY_V1 R-A1: request-level target host for the prompt
  // capacity forecast + approve precheck. Set from the 未确认 banner when the
  // workspace's applicable hosts would take different routes; request-scoped
  // only — no persisted host configuration is created here.
  const [promptTargetHost, setPromptTargetHost] = useState<"openclaw" | "codex" | "workbuddy" | null>(null);
  // D1: the page reads once per visit and states when; it never polls.
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [painNotice, setPainNotice] = useState<{ kind: 'inbox' | 'paused' | 'workbuddy_consent'; count?: number } | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.all([fetchPainInbox(), fetchPainPerceptionConfig()]).then(([inboxRes, percRes]) => {
      if (!active) return;
      if (inboxRes.success && inboxRes.data.items.length > 0) {
        setPainNotice({ kind: 'inbox', count: inboxRes.data.items.length });
      } else if (percRes.success && !percRes.data.flags.automatic_pain_submission) {
        setPainNotice({ kind: 'paused' });
      } else if (percRes.success && percRes.data.hosts.workbuddy.consentDecision === 'not_present') {
        setPainNotice({ kind: 'workbuddy_consent' });
      } else {
        setPainNotice(null);
      }
    });
    return () => { active = false; };
  }, []);

  const loadData = useCallback(async () => {
    const epoch = ++requestEpoch.current;
    setLoadingState("loaded");
    setPendingSources(FOCUS_SOURCES);
    setExperienceData(null); setQueueData(null); setGroupedData(null);
    setRuleCodeItems([]); setBindingQueue(null); setOwnerDecisionItems([]); setOwnerDecisionReadIssues([]); setOwnerInbox(null);
    setErrorMessage(null);
    setGroupedErrorReason(null);
    setRuleCodeErrorReason(null);
    setBindingError(null); setOwnerDecisionError(null); setOwnerInboxError(null);

    // Each source publishes independently. A stalled history/inbox request must
    // not hide already available decisions; old request epochs cannot publish.
    let sourceCount = 0;
    const transportFailures: string[] = [];
    async function settle<T extends { success: boolean; error?: string; status?: number }>(source: FocusSource, request: Promise<T>, apply: (value: T) => void, fail: (message: string) => void) {
      sourceCount += 1;
      try {
        const result = await request;
        // No HTTP status + a network-shaped message means the console process
        // itself did not answer — that is page-level, not per-section.
        if (result.success === false && result.status === undefined
          && /failed to fetch|network|aborted|econn|load failed/i.test(result.error ?? '')) {
          transportFailures.push(result.error ?? '');
        }
        if (epoch === requestEpoch.current) apply(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : t('pages.focus.loadError');
        transportFailures.push(message);
        if (epoch === requestEpoch.current) fail(message);
      } finally {
        if (epoch === requestEpoch.current) setPendingSources(current => current.filter(item => item !== source));
      }
    }
    await Promise.all([
      experienceMode
        ? settle('summary', fetchGovernanceExperience(), result => {
          if (result.success) setExperienceData(result.data); else setErrorMessage(result.error);
        }, setErrorMessage)
        : settle('summary', fetchGovernanceQueue(), result => {
          if (result.success) setQueueData(result.data); else setErrorMessage(result.error);
        }, setErrorMessage),
      settle('approvals', fetchApprovalsGrouped(promptTargetHost ?? undefined), result => {
        if (!result.success) { setGroupedErrorReason(result.error); return; }
        const data = validateApprovalsGroupedData(result.data);
        setGroupedData(data);
        if (data === null) setGroupedErrorReason(t('pages.focus.workbench.approvalsUnavailable'));
      }, setGroupedErrorReason),
      settle('activations', fetchAllActivations(promptTargetHost ?? undefined), result => {
        if (result.success) setRuleCodeItems(result.data.activations.filter(item => item.channel === 'code_tool_hook' && item.status === 'active'));
        else setRuleCodeErrorReason(result.error);
      }, setRuleCodeErrorReason),
      settle('bindings', fetchRuleBindingQueue(), result => {
        if (result.success) setBindingQueue(result.data); else setBindingError(result.error);
      }, setBindingError),
      settle('decisions', fetchOwnerDecisions(), result => {
        if (result.success) {
          setOwnerDecisionItems(result.data.items);
          // 5B-E: rows the server could not read are part of the payload; keep
          // them so the section can say the list may be incomplete.
          setOwnerDecisionReadIssues(result.data.readIssues);
        } else setOwnerDecisionError(result.error);
      }, setOwnerDecisionError),
      settle('inbox', fetchOwnerDecisionInbox(), result => {
        if (result.success) setOwnerInbox(result.data);
        else if (result.reason !== 'feature_disabled') setOwnerInboxError(result.error);
      }, setOwnerInboxError),
    ]);
    // Every source failed at the transport layer: the console is unreachable,
    // not an empty workspace. Without this the page showed "0 项 + 资料待确认"
    // plus a raw "Failed to fetch", which reads as "nothing to do" (SPEC §7).
    if (epoch === requestEpoch.current && sourceCount > 0 && transportFailures.length === sourceCount) {
      setErrorMessage(transportFailures[0] ?? null);
      setLoadingState('error');
      return;
    }
    if (epoch === requestEpoch.current) setLoadedAt(new Date());
  }, [experienceMode, t, promptTargetHost]);

  function changePromptTargetHost(host: typeof promptTargetHost) {
    if (host === promptTargetHost) return;
    requestEpoch.current++;
    setPendingSources(FOCUS_SOURCES);
    setCompletedMessage(null);
    setPromptTargetHost(host);
  }

  useEffect(() => {
    if (!flagsResolved) return;
    void loadData();
    return () => { requestEpoch.current++; };
  }, [flagsResolved, loadData]);

  // ── Loading state ────────────────────────────────────────────────────────
  if (loadingState === "loading") {
    return (
      <PageShell>
        <PageLoading
          cardCount={3}
          label={t("common.loading")}
          slowLabel={t("pages.focus.loadingHint")}
        />
      </PageShell>
    );
  }

  // ── Error state (ERR-002: degradation with reason) ───────────────────────
  if (loadingState === "error") {
    return (
      <PageShell>
        <div className="font-mono text-eyebrow uppercase tracking-[0.1em] text-ink-3 mb-2">
          {t("pages.focus.eyebrow")}
        </div>
        <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
          {t("pages.focus.title")}
        </h1>
        <div className="mt-6">
          <StatePanel
            kind="unreachable"
            title={t("components.statePanel.unreachableTitle")}
            body={errorMessage ? describeApiError(errorMessage).text : t("components.statePanel.unreachableBody")}
            technical={errorMessage ? (describeApiError(errorMessage).technical ?? undefined) : undefined}
            action={{ label: t("common.retry"), onClick: () => { void loadData(); } }}
            testId="focus-error-state"
          />
        </div>
      </PageShell>
    );
  }

  // ── Loaded state ─────────────────────────────────────────────────────────
  const pendingGroups = groupedData?.groups.filter((g) => g.status === "pending") ?? [];
  const groupedAvailable = groupedData !== null;
  const decisionItems = selectDecisionSurfaceItems(ownerDecisionItems, groupedAvailable);
  const pendingCount = queueData?.pendingReviewCount ?? 0;
  const deviationCount = queueData?.behaviorDeviationCount ?? 0;
  const stagnationSignals = queueData?.stagnationSignals ?? [];
  const stagnationCount = stagnationSignals.length;
  const governanceState = queueData?.governanceState ?? "none";
  const stateReasonCode = queueData?.stateReasonCode ?? "no_pipeline_activity";
  const nextActionCode = queueData?.nextActionCode ?? "wait_for_pipeline";
  const inProgressSummary = queueData?.inProgressSummary;
  const degradedSignals = queueData?.degradedSignals;
  const evidenceCount = queueData?.evidenceInProgressCount ?? 0;
  const gateBlocksToday = queueData?.gateBlocksToday ?? 0;
  const ruleCodePending = ruleCodeItems.filter(item => item.action === 'code_tool_hook_shadow_activate' && item.enforcement !== 'safety_isolated');
  const ruleCodeAlerts = ruleCodeItems.filter(item => item.enforcement === 'safety_isolated');

  // PRI-787: 决策动作被治理就绪门锁定时，必须在卡片上给出可见原因（rc-9 —
  // 未知就绪状态或新宿主的材料仍在读取时，允许阅读，不放行动作。
  const ownerActionsLockedReason = pendingSources.includes('summary') || (experienceMode && experienceData === null)
    ? t("pages.focus.workbench.permissionsUnknown")
    : experienceData === null
    || experienceData.readiness.ownerIdentityConfiguration === "configured"
    ? null
    : t("pages.focus.ownerDecision.actionsLockedIdentity");

  // ── SPEC-PD-UIUX-001 R2: one primary action surface per decision object ──
  // Matching uses the verified principleId association field (never titles).
  // See partitionInboxForDisplay for the semantics.
  const actionCardPrincipleIds = new Set<string>();
  for (const item of decisionItems) {
    if (item.principleId !== undefined) actionCardPrincipleIds.add(item.principleId);
  }
  for (const group of pendingGroups) actionCardPrincipleIds.add(group.principleId);
  const inboxPartition = ownerInbox !== null && ownerInboxError === null
    ? partitionInboxForDisplay(ownerInbox, actionCardPrincipleIds)
    : null;
  const inboxBlockedIndividual = inboxPartition?.blockedIndividual ?? [];
  const inboxBlockedAggregate = inboxPartition?.blockedAggregate ?? [];
  const inboxRecovery = inboxPartition?.recovery ?? [];
  const unmatchedInboxDecisions = inboxPartition?.unmatchedDecisions ?? [];
  // 1B 注意力减法 (F-12): blocked items that all share the same owner-facing
  // reason were rendered one card each — the same sentence seven times. Group
  // them for presentation only; each item keeps its own link and stays reachable.
  // This is a display grouping, NOT a state/classification change (B-3 remains
  // out of scope for this stage).
  const inboxBlockedGroups: (typeof inboxBlockedIndividual)[] = (() => {
    const buckets = new Map<string, typeof inboxBlockedIndividual>();
    for (const item of inboxBlockedIndividual) {
      const key = item.learnedPrinciple.status === 'known'
        ? `principle:${item.principleId}`
        : item.learnedPrinciple.reasonText;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(item); else buckets.set(key, [item]);
    }
    return [...buckets.values()];
  })();
  // 待处理口径 (INV-01 lineage): decision + blocked-individual + recovery —
  // same three groups the inbox renders; historical unknowns stay explanatory.
  // Review round 2 (P2): the headline never claims allClear from the inbox
  // alone; degraded payloads surface their reason — see deriveConclusionDisplay.
  const conclusionDisplay = deriveConclusionDisplay({ ownerInbox, ownerInboxError });

  // Map codes to i18n text
  // Governance Recovery Actions v1: tasks_need_human_review interpolates the
  // needs_human_review task count, not the approvals count.
  const humanReviewCount = queueData?.pendingHumanReviewCount ?? 0;
  const stateReasonCount = stateReasonCode === "tasks_need_human_review" ? humanReviewCount : pendingCount;
  const stateReason = getStateReasonText(stateReasonCode, t, stateReasonCount);
  const nextAction = getNextActionText(nextActionCode, t);

  const sourcesUncertain = pendingSources.length > 0 || conclusionDisplay.mode === 'degraded' || experienceData?.dataQuality.degraded === true
    || ruleCodeErrorReason !== null || errorMessage !== null || ownerDecisionError !== null || groupedErrorReason !== null || bindingError !== null || ownerInboxError !== null;
  const workItems: OwnerWorkItem[] = [
    ...ruleCodePending.filter(item => !decisionItems.some(decision => decision.kind === 'rulecode_decision' && decision.taskId === item.activationId)).map(item => ({ key: `activation:${item.activationId}`, title: splitReadingTitleBody(t('pages.focus.workbench.rulePromotion')).title,
      kind: 'promotion' as const, summary: t('pages.focus.workbench.promotionSummary'), reference: item.activationId,
      content: <div className="text-sm leading-relaxed text-ink-2"><p>{t('pages.focus.workbench.promotionSummary')}</p><Link to={`/activation?activationId=${encodeURIComponent(item.activationId)}`} className="mt-4 inline-block text-gov underline">{t('pages.focus.workbench.openActivation')}</Link></div> })),
    ...decisionItems.map(item => ({ key: `decision:${item.reviewKey}`, title: splitReadingTitleBody(item.title).title,
      kind: decisionWorkKind(item.kind), summary: item.summary, reference: item.taskId,
      content: <OwnerDecisionCard key={`${item.reviewKey}:${promptTargetHost ?? 'default'}`} item={item} governanceReady={ownerActionsLockedReason === null}
        actionsLockedReason={ownerActionsLockedReason ?? undefined} onResolved={() => { setCompletedMessage({ key: `decision:${item.reviewKey}`, message: t('pages.focus.workbench.decisionRecorded') }); void loadData(); }} /> })),
    ...pendingGroups.flatMap(group => group.records.filter(record => record.status === 'pending').map((record, index) => ({
      key: `approval:${record.id}`, title: new Set(group.records.map(entry => entry.artifactId)).size > 1 ? t('pages.focus.workbench.versionNeedsReview', { index: index + 1 }) : splitReadingTitleBody(selectApprovalGroupDisplayTitle(group) ?? t('pages.focus.untitledCandidate')).title,
      kind: approvalWorkKind(record.channel),
      summary: t('pages.focus.workbench.approvalSummary'),
      content: <ApprovalSubjectReading key={`${record.id}:${promptTargetHost ?? 'default'}`} principleId={group.principleId} approvalId={record.id} artifactId={record.artifactId} channel={record.channel} lockedReason={ownerActionsLockedReason ?? undefined}
        targetHost={promptTargetHost ?? undefined} revisionReview={new Set(group.records.filter(entry => entry.status === 'pending').map(entry => entry.artifactId)).size === 1 ? group.revisionReview : undefined}
        revisionReviewUnavailable={record.revisionReviewUnavailable ?? (group.records.some(entry => entry.status === 'pending' && entry.revisionReviewUnavailable === true) ? false : group.revisionReviewUnavailable)}
        sourceUnlinked={showsUnlinkedCandidateNote(group)}
        strategicConflict={record.strategicConflict}
        promptInjection={groupedData?.promptInjection}
        budgetNotice={groupedData?.promptInjection?.truncated === true && groupedData.promptInjection.capacityStatus !== 'unconfirmed' ? t(
          // PRI-1137 final review (P1-1/P1-3): three-state rotation copy —
          // 'unknown' (unbound multi-host) never renders the FIFO-flavoured
          // generic badge; it says a single conclusion cannot be drawn.
          groupedData.promptInjection.productionRotation === 'rotates' ? group.fitsPromptBudget === true ? group.promptBudgetTierFit === 'model_dependent'
            ? 'pages.focus.approveQueueBadgeRotationModelDependent' : 'pages.focus.approveQueueBadgeRotation' : 'pages.focus.approveQueueBadgeOversized' : groupedData.promptInjection.productionRotation === 'does_not_rotate' ? 'pages.focus.approveQueueBadge' : 'pages.focus.approveQueueBadgeRotationUnknown',
          { used: groupedData.promptInjection.usedChars, budget: groupedData.promptInjection.budget }) : undefined}
        onResolved={message => { setCompletedMessage({ key: `approval:${record.id}`, message }); void loadData(); }} />,
    }))),
    ...(bindingQueue?.items ?? []).filter(item => !['bound_generating', 'bound_advanced', 'bound_not_built'].includes(deriveRuleBindingCardState(item))).map(item => ({ key: `binding:${item.candidateId}`, title: splitReadingTitleBody(item.text).title,
      kind: 'binding' as const, summary: item.pain.text ?? t('pages.focus.workbench.bindingSummary'), reference: item.candidateId,
      content: <RuleCandidateBindingPanel key={item.candidateId} candidateId={item.candidateId} onChanged={() => { void loadData(); }} /> })),
  ];

  return (
    <PageShell className="max-w-[1120px] owner-workbench-container py-6">
      <div>
      {/* Layer 1: Conclusion — eyebrow + title + subtitle.
          R1-3: the first work item must sit ≤320px from the top at 1440, so this
          header block is deliberately compact (no decorative whitespace). */}
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <span className="font-mono text-[12px] tracking-[0.14em] text-ink-3 uppercase">
          {t("pages.focus.eyebrow")}
        </span>
        <FreshnessStamp at={loadedAt} />
      </div>
      <h1 className="text-display font-semibold tracking-tight text-ink mb-1">
        {t('pages.focus.workbench.title')}
      </h1>
      <p className="text-ink-3 text-[14px] max-w-[760px] leading-relaxed mb-3">
        {t('pages.focus.workbench.subtitle')}
      </p>

      {/* 1B 注意力减法 (SPEC-PD-UIUX-002 §5): ONE status banner on the first
          screen. Readiness, caveats, connectivity and the action lock used to be
          three separately-boxed messages repeating the same conclusion; they now
          read as one line with one next step. Nothing is hidden — the counts
          explanation stays in its disclosure. */}
      {painNotice !== null && (
        <div
          data-testid="focus-pain-notice"
          className="mb-3 px-4 py-2 bg-panel border border-line rounded-[var(--radius-md)] flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <span className="text-ink-2">
            {painNotice.kind === 'inbox'
              ? t('pages.painPerception.focusNoticeInbox', { count: painNotice.count ?? 0 })
              : painNotice.kind === 'paused'
                ? t('pages.painPerception.focusNoticePaused')
                : t('pages.painPerception.focusNoticeWorkbuddyConsent')}
          </span>
          <Link
            to={painNotice.kind === 'inbox' ? '/pain' : '/ingestion-status'}
            className="text-ink font-medium underline underline-offset-2"
          >
            {painNotice.kind === 'inbox'
              ? t('pages.painPerception.focusActionOpenInbox')
              : t('pages.painPerception.focusActionOpenStatus')}
          </Link>
        </div>
      )}

      <section
        aria-label={t("pages.focus.conclusion.sectionTitle")}
        data-testid="focus-conclusion"
        data-status-banner="focus"
        className="mb-3 px-4 py-2.5 bg-panel border border-line rounded-[6px]"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            className={`inline-flex items-center rounded-[3px] px-[7px] py-1 font-mono text-eyebrow uppercase ${
              experienceMode && experienceData !== null
                ? EXPERIENCE_ATTENTION[experienceData.summary.primaryAttention].badgeClass
                : governanceState === "owner_review_ready"
                  ? "bg-gov/10 text-gov border border-gov/20"
                  : governanceState === "degraded"
                    ? "bg-amber/10 text-amber border border-amber/20"
                    : governanceState === "in_progress"
                      ? "bg-green/10 text-green border border-green/20"
                      : "text-ink-4 border border-line bg-surface/80"
            }`}
            role="status"
            data-testid="focus-conclusion-badge"
          >
            {sourcesUncertain ? t('pages.focus.workbench.sourcesPending') : workItems.length > 0 ? t('pages.focus.workbench.title') : experienceMode && experienceData !== null
              ? t(EXPERIENCE_ATTENTION[experienceData.summary.primaryAttention].labelKey)
              : t(`pages.focus.stateLabel.${governanceState}`)}
          </span>
          <div className="text-ink-2 text-body leading-relaxed" data-testid="focus-conclusion-counts">
            <span className="font-medium">{t('pages.focus.workbench.count', { count: workItems.length })}</span>
          </div>
        </div>
        {(sourcesUncertain || (conclusionDisplay.mode === 'degraded' && conclusionDisplay.degraded) || ownerActionsLockedReason !== null || errorMessage || bindingError || groupedErrorReason) && (
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption leading-relaxed text-ink-3" data-testid="focus-conclusion-note">
            {sourcesUncertain && <span data-testid="focus-conclusion-uncertain" className="text-amber">{t('pages.focus.workbench.uncertain')}</span>}
            {conclusionDisplay.mode === 'degraded' && conclusionDisplay.degraded && (
              <span data-testid="focus-conclusion-degraded">
                · {t("pages.focus.conclusion.degradedLabel")} {humanizeRuntimeText(conclusionDisplay.degraded.reason).text} · {humanizeRuntimeText(conclusionDisplay.degraded.nextAction).text}
              </span>
            )}
            {ownerActionsLockedReason !== null && (
              <span id="focus-global-lock-notice" data-testid="focus-conclusion-lock">· {ownerActionsLockedReason}</span>
            )}
            {/* R1-2: one conclusion per page. The不确定性 wording already appears
                above (focus-conclusion-uncertain); repeating it here would state
                the same conclusion twice. The concrete error text stays. */}
            {(errorMessage || bindingError) && (
              <span role="alert" data-testid="focus-conclusion-error">· {humanizeRuntimeText(errorMessage ?? bindingError ?? '').text}</span>
            )}
            {groupedErrorReason && <span>· {t('pages.focus.workbench.approvalsUnavailable')}</span>}
            {(errorMessage || bindingError) && (
              <button type="button" onClick={() => { void loadData(); }} className="text-gov underline">{t('pages.focus.workbench.retry')}</button>
            )}
            {ownerActionsLockedReason !== null && (
              <Link to="/settings" className="text-gov underline hover:text-gov-2">{t("pages.focus.ownerDecision.goSettingsCta")}</Link>
            )}
          </p>
        )}
        <details className="mt-0.5 text-ink-4 text-caption leading-relaxed"><summary className="cursor-pointer">{t('pages.focus.workbench.countExplanation')}</summary>
          <p className="mt-2" data-testid="focus-conclusion-scope-note">{t("pages.focus.conclusion.countsNote")}</p>
        </details>
      </section>

      {ruleCodeAlerts.length > 0 && <section role="alert" className="mb-5 border-l-2 border-danger pl-3 text-sm text-ink" data-testid="focus-safety-alert">
        <p>{t('pages.focus.workbench.safetyAlert', { count: ruleCodeAlerts.length })}</p>
        <Link to="/activation" className="mt-2 inline-block text-gov underline">{t('pages.focus.workbench.openActivation')}</Link>
      </section>}
      <OwnerWorkbench items={workItems} completed={completedMessage} uncertain={sourcesUncertain} />

      {/* PRI-629: 需要你决定 — 统一 Owner Inbox。两种治理摘要模式下都渲染;
          N = 真实可执行决策数 (INV-01),不是 lifecycle/NHR/failed 计数。 */}
      <section aria-label={t("pages.focus.ownerDecision.sectionTitle")} className="mb-7" data-testid="owner-decisions-section">
        {ownerDecisionError !== null && <p role="alert" className="text-amber text-body">{t('pages.focus.ownerDecision.loadError')}</p>}
        {/* 5B-E: the server reports decision rows it could not read. Before 5B
            the browser parser dropped this array, so "nothing to decide" and
            "could not read" rendered identically. */}
        {ownerDecisionReadIssues.length > 0 && (
          <div
            role="status"
            data-testid="owner-decisions-read-issues"
            className="mb-4 border-l-2 border-amber pl-3 text-body text-amber"
          >
            <p>{t('pages.focus.ownerDecision.readIssuesTitle')}</p>
            <ul className="mt-1 space-y-0.5 font-mono text-[12px]">
              {ownerDecisionReadIssues.map((issue) => (
                <li key={issue.reason} data-testid={`owner-decision-read-issue-${issue.reason}`}>
                  {issue.reason}={issue.count}
                  {issue.sampleActivationIds.length > 0 ? ` (sample: ${issue.sampleActivationIds.join(', ')})` : ''}
                  {issue.detail !== undefined ? ` — ${issue.detail}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        {/* 分组数据不可用时 OwnerDecisionCard 保持原渲染（含降级 CTA），决策不静默消失（rc-9）——见 selectDecisionSurfaceItems。 */}
        {/* PD_PROMPT_CAPACITY_V1 R-A1 / PRI-1066 / PRI-1137: the host picker
            must stay reachable whenever the capacity route is unconfirmed — it
            is the only way to request approvals when the workspace's host
            facts are unusable. The starvation banner is rendered by the
            section only for a true `usedChars === 0` case; `truncated` alone
            is normal rotation. */}
        <PromptCapacitySection
          promptInjection={groupedData?.promptInjection}
          promptTargetHost={promptTargetHost}
          onChangeHost={changePromptTargetHost}
        />
      </section>

      {/* SPEC-PD-UIUX-001 R2 Layer 3: 被阻塞与需要恢复 — from the owner inbox.
          Individual-attention items stay fully exposed (never mechanically
          collapsed); aggregate-attention blocked objects get one count line;
          decision items WITHOUT a rendered action card stay visible here so no
          legal todo disappears. Historical unknowns remain an explanatory
          notice, never a todo card. */}
      <section aria-label={t("pages.focus.ownerAttention.sectionTitle")} className="mb-7" data-testid="owner-attention-section">
        <div className="flex items-baseline gap-2 mb-3">
          <SectionTitle>{t("pages.focus.ownerAttention.sectionTitle")}</SectionTitle>
          {ownerInbox !== null && ownerInboxError === null && (
            <span className="font-mono text-ink-4 text-[12px]" data-testid="owner-attention-counts">
              {`· ${t("pages.focus.ownerAttention.blockedCount", { count: ownerInbox.groups.blocked.length })} · ${t("pages.focus.ownerAttention.recoveryCount", { count: inboxRecovery.length })}`}
            </span>
          )}
        </div>
        {ownerInboxError !== null && (
          <p className="text-ink-4 text-caption">{t("pages.focus.ownerInbox.loadError")}</p>
        )}
        {ownerInbox !== null && ownerInboxError === null && (
          <>
            {ownerInbox.groups.blocked.length === 0
              && inboxRecovery.length === 0
              && unmatchedInboxDecisions.length === 0 && (
              <p className="text-ink-4 text-body">{t("pages.focus.ownerAttention.empty")}</p>
            )}
            {unmatchedInboxDecisions.length > 0 && (
              <p className="mb-2 text-ink-4 text-[12px] leading-relaxed" data-testid="owner-attention-unmatched-note">
                {t("pages.focus.ownerAttention.unmatchedTitle")}
              </p>
            )}
            {unmatchedInboxDecisions.map((item) => (
              <InboxItem key={item.principleId} item={item} t={t} note={t("pages.focus.ownerAttention.unmatchedItemNote")} />
            ))}
            {inboxBlockedGroups.map((group) => group.length === 1
              ? <InboxItem key={group[0]!.principleId} item={group[0]!} t={t} />
              : <RepeatedInboxGroup key={group[0]!.principleId} items={group} t={t} />)}
            {inboxRecovery.map((item) => (
              <InboxItem key={item.principleId} item={item} t={t} />
            ))}
            {inboxBlockedAggregate.length > 0 && (
              <p className="mt-2 text-ink-4 text-caption leading-relaxed" data-testid="owner-attention-aggregate-notice">
                {t("pages.focus.ownerAttention.blockedAggregate", { count: inboxBlockedAggregate.length })}
                {" "}
                <Link to="/principles" className="text-gov hover:underline">
                  {t("pages.focus.ownerInbox.viewLibrary")}
                </Link>
              </p>
            )}
            {ownerInbox.historicalUnknown.count > 0 && (
              <p className="text-ink-4 text-caption leading-relaxed mt-2" data-testid="owner-inbox-aggregate-notice">
                {ownerInbox.historicalUnknown.reasonText}
                {" "}
                <Link to="/principles" className="text-gov hover:underline">
                  {t("pages.focus.ownerInbox.viewLibrary")}
                </Link>
              </p>
            )}
          </>
        )}
      </section>

      <details className="mt-8 border-t border-line pt-5" data-testid="focus-runtime-records">
        <summary className="cursor-pointer text-[14px] text-ink-3">{t('pages.focus.workbench.runtimeRecords')}</summary>
        <div className="mt-5">
          <details className="mb-6"><summary className="cursor-pointer text-sm text-gov">{t('pages.focus.ruleBinding.title')}</summary><RuleCandidateBindingPanel onChanged={() => { void loadData(); }} /></details>
      {/* Governance blocker/recovery follows the actual decision index so the
          first actionable card remains visible in common Companion viewports. */}
      {experienceMode && experienceData !== null && !(experienceData.summary.primaryAttention === 'all_clear' && (sourcesUncertain || workItems.length > 0)) ? (
        <ExperienceSummaryCard snapshot={experienceData} />
      ) : !experienceMode ? (
        <div className="mb-7 px-[18px] py-[14px] bg-panel border border-line rounded-[6px]">
          <div className="flex items-center gap-2 mb-1">
            <span className={`inline-flex items-center rounded-[2px] px-[7px] py-1 font-mono text-eyebrow uppercase ${
              governanceState === "owner_review_ready" ? "bg-gov/10 text-gov border border-gov/20"
                : governanceState === "degraded" ? "bg-amber/10 text-amber border border-amber/20"
                  : governanceState === "in_progress" ? "bg-green/10 text-green border border-green/20"
                    : "text-ink-4 border border-line bg-surface/80"
            }`} role="status">
              {t(`pages.focus.stateLabel.${governanceState}`)}
            </span>
          </div>
          <div className="text-ink-2 text-body leading-relaxed mt-1">{stateReason}</div>
          <div className="text-ink-4 text-body leading-relaxed mt-1">
            <span className="font-medium">{t("pages.focus.nextActionLabel")}</span>{" "}{nextAction}
          </div>
        </div>
      ) : null}

      {/* Queue-derived widgets render only in legacy mode — in experience mode
          their inputs would be stale zeros, which would misinform (SPEC §14.2). */}
      {!experienceMode && (
        <>
      {/* Prose summary — one line, tabular nums */}
      <ProseSummary
        pendingCount={pendingCount}
        deviationCount={deviationCount}
        stagnationCount={stagnationCount}
        evidenceCount={evidenceCount}
      />

      {/* Wave 4: Feedback stratification — three timescale layers */}
      <FeedbackStratification
        gateBlocksToday={gateBlocksToday}
        inProgressCount={evidenceCount}
        pendingCount={pendingCount}
      />

      {/* State-specific guides — PRI-332: distinguish healthy empty from degraded */}
      {!experienceMode && governanceState === "none" && pendingCount === 0 && deviationCount === 0 && stagnationCount === 0 && (
        stateReasonCode === "state_db_missing" ? (
          <ZeroStateDbMissing />
        ) : (
          <>
            <ZeroStateHealthy />
            <div className="mt-4">
              <OnboardingGuide />
            </div>
          </>
        )
      )}

      {governanceState === "in_progress" && inProgressSummary && (
        <InProgressGuide summary={inProgressSummary} />
      )}

      {/* PRI-332: Always show degraded signals when present, regardless of governance state.
          Don't hide degraded sources behind state-specific guides (ERR-002). */}
      {degradedSignals && degradedSignals.length > 0 && (
        <DegradedSummary signals={degradedSignals} />
      )}
        </>
      )}

      {experienceMode && experienceData !== null && experienceData.summary.primaryAttention === "all_clear" && !sourcesUncertain && workItems.length === 0 && (
        <div className="mt-4">
          <OnboardingGuide />
        </div>
      )}

      {/* Layer 2: Why — three sections with evidence summaries */}

      {/* Section 2: Behavior Deviations / Evidence (queue-derived; legacy mode only) */}
      {!experienceMode && (
      <section className="mt-8" aria-labelledby="section-deviation">
        <SectionTitle id="section-deviation">
          {evidenceCount > 0
            ? t("pages.focus.sectionEvidenceInProgress")
            : t("pages.focus.sectionDeviation")}
        </SectionTitle>

        {deviationCount > 0 ? (
          <>
            <div className="text-ink-2 text-sm mb-3">
              <span className="font-mono font-semibold text-ink">{deviationCount}</span>{" "}
              {t("pages.focus.deviationCount", { count: deviationCount })}
            </div>
            {/* Deviation disclaimer (F.2: no fake aggregation) */}
            <div className="text-ink-4 text-body bg-surface/60 border-l-2 border-amber px-3 py-2 mb-4">
              {t("pages.focus.deviationDisclaimer")}
            </div>
            {/* Layer 3: Full trajectory — collapsed by default */}
            <details className="group">
              <summary className="text-gov text-body cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2">
                {t("pages.focus.viewFullChain")}
              </summary>
              <div className="mt-2 pl-4 border-l-2 border-line text-ink-3 text-body">
                {t("pages.focus.deviationDetailPending")}
              </div>
            </details>
          </>
        ) : evidenceCount > 0 ? (
          <div className="text-ink-3 text-body leading-relaxed py-3">
            {t("pages.focus.evidenceInProgress", { count: evidenceCount })}
          </div>
        ) : (
          <div className="text-ink-3 text-body leading-relaxed py-3">
            {t("pages.focus.emptyDeviation")}
          </div>
        )}
      </section>
      )}

      {/* Section 3: System Signals (stagnation) — queue-derived; legacy mode only */}
      {!experienceMode && (
      <section className="mt-8" aria-labelledby="section-signals">
        <SectionTitle id="section-signals">
          {t("pages.focus.sectionSignals")}
        </SectionTitle>

        {stagnationSignals.length > 0 ? (
          <div className="space-y-[10px]">
            {stagnationSignals.map((signal) => (
              <StagnationSignalCard key={signal.principleId} signal={signal} />
            ))}
          </div>
        ) : (
          <div className="text-ink-3 text-body leading-relaxed py-3">
            {t("pages.focus.emptySignals")}
          </div>
        )}
      </section>
      )}

        </div>
      </details>

      {/* Footer — one line (US-1.7) */}
      <footer className="mt-12 pt-6 border-t border-line text-ink-3 text-body">
        {t("pages.focus.footer")}
      </footer>
      </div>
    </PageShell>
  );
}

/**
 * 1B (F-12): blocked entries that share one owner-facing reason collapse into a
 * single line. The reason is stated once; every affected principle stays one
 * click away inside the disclosure. No item is dropped and no state is re-derived.
 */
function RepeatedInboxGroup({ items, t }: { items: OwnerDecisionInboxData['groups']['decision']; t: (key: string, opts?: Record<string, unknown>) => string }) {
  const first = items[0];
  if (!first) return null;
  const reason = first.learnedPrinciple.status === 'known' ? null : first.learnedPrinciple.reasonText;
  return (
    <details className="mb-2 rounded-[var(--radius-md)] border border-line p-3" data-testid="owner-inbox-repeated-group">
      <summary className="cursor-pointer text-body leading-relaxed text-ink-2">
        {t('pages.focus.ownerAttention.repeatedTitle', { count: items.length })}
        {reason && <span className="text-ink-3"> · {reason}</span>}
      </summary>
      <p className="mt-2 text-caption leading-relaxed text-ink-3">{first.nextAction.ownerText}</p>
      <ul className="mt-2 space-y-1">
        {items.map((item, index) => (
          <li key={item.principleId}>
            <Link to={`/principles/${encodeURIComponent(item.principleId)}`} className="text-caption text-gov hover:underline">
              {t('pages.focus.ownerAttention.repeatedOpen', { index: index + 1 })}
            </Link>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Owner Decision Experience v1 inbox item — display-only (SPEC §11.1). */
function InboxItem({ item, t, note }: { item: OwnerDecisionInboxData['groups']['decision'][number]; t: (key: string, opts?: Record<string, unknown>) => string; note?: string }) {
  return (
    <div className="mb-2 rounded-[var(--radius-md)] border border-line p-3" data-testid="owner-inbox-item">
      <div className="flex flex-wrap items-baseline gap-2">
        <Link to={`/principles/${encodeURIComponent(item.principleId)}`} className="text-ink text-[13.5px] font-medium hover:underline">
          {item.learnedPrinciple.status === 'known'
            ? item.learnedPrinciple.text
            : item.learnedPrinciple.reasonText}
        </Link>
        <span className="font-mono text-caption text-ink-4 border border-line rounded-[2px] px-1.5 py-0.5">
          {t(`pages.focus.ownerInbox.group.${item.inbox.group}`)}
        </span>
      </div>
      {/* Review round (P3): unmatched entries have NO action surface, so the
          inbox's review-flavored ownerText ("choose approve or reject") would
          promise actions that do not exist here — use the neutral note. */}
      <p className="mt-1 text-ink-3 text-caption leading-relaxed">{note ?? item.nextAction.ownerText}</p>
    </div>
  );
}
