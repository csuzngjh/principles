import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { RuleEvents } from './RuleEvents.js';
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { PageShell } from "../../components/layout/page-shell.js";
import { PageLoading } from "../../components/layout/page-loading.js";
import { SectionTitle } from "../../components/layout/section-title.js";
import { StatePanel } from "../../components/ui/state-panel.js";
import { TechnicalDetails, TechnicalRow } from "../../components/ui/technical-details.js";
import { describeApiError } from "../../utils/technical-detail.js";
import { Button } from "../../components/ui/button.js";
import {
  fetchAllActivations,
  fetchOwnerDecisionLibrary,
  disableActivation,
  fetchLifecycleMetrics,
  fetchReceiptCounts,
  fetchRuleCodeOwnerReview,
  fetchApprovedRuleRevisionPreview,
  reviseApprovedRuleOnce,
  proposePromptRevision,
  ruleCodeDecision,
  pauseAllRuleCode,
  releaseRuleCodePause,
} from "../../api.js";
import type { ProposeRevisionData } from "../../api.js";
import type {
  ActivationRecord,
  ActivationsData,
  LifecycleMetricsData,
  OwnerDecisionLibraryData,
  ReceiptCountEntryData,
  ReceiptEvidenceCoverageData,
  RuleCodeOwnerReviewData,
} from "../../api.js";
import { ReceiptCoverageDisclosure, getReceiptSourceStatusLabelKey } from "../../components/receipts/ReceiptCoverageDisclosure.js";
import {
  validateLifecycleMetricsData,
  isReversibleChannel,
} from "./ActivationValidators.js";
import {
  isRulePolicyArtifactContent,
  readSuggestedPolicyEnforcement,
  readRuleImpactScope,
  resolvePolicyEnforcementSelection,
} from "./policy-enforcement.js";
import { EnforcementStartSelect, isLevelOffered } from "./EnforcementStartSelect.js";
import { parsePolicyEnforcementOptions } from "./policy-enforcement-options.js";
import { RuleOverview } from "./RuleOverview.js";
import { RulePolicyGovernancePanel, useRulePolicyOverview } from "./RulePolicyGovernancePanel.js";
import { projectEvaluabilityNotice, type EvaluabilityNotice } from "./activation-evaluability-notice.js";

const NO_EVALUABILITY_NOTICE: EvaluabilityNotice = { kind: 'none' };
// PRI-1137 final review (P1-3): the activation page validated its payload
// through a page-local duplicate that silently DROPPED the per-row
// `promptInjection` facts and `promptInjectionRoute` — the injection-status
// lines and the rotation state could never render, so this page could not
// stay consistent with the Focus page. One wire contract, one UI parser: the
// central `validateActivations` (which parses both fields, drop-on-invalid).
import { validateActivations } from "../../utils/validators.js";
import { enumLabel } from "../../utils/enum-labels.js";
import { splitReadingTitleBody } from "../../utils/reading-layout.js";
import { formatDate } from "../../utils/format-date.js";
import type { ApprovedRuleRevisionPreview, ApprovedRuleRevisionRequest } from '../../../shared/approved-rule-revision-contract.js';
import type { PromptProductionRotationName } from '../../../shared/prompt-injection-contract.js';

// SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: per-host fit is a TIER verdict, not
// a bare boolean — "depends on the model" must render as its own state,
// never as a definite yes (fits_all_tiers) or a permanent no (exceeds_max).
type TierFit = "fits_all_tiers" | "model_dependent" | "exceeds_max_tier" | undefined;
type Translate = (key: string, opts?: Record<string, unknown>) => string;
function tierFitLabel(t: Translate, tierFit: TierFit): string {
  if (tierFit === undefined) return t("pages.activation.fitUnknown", { defaultValue: "未知" });
  if (tierFit === "fits_all_tiers") return t("pages.activation.fitYes", { defaultValue: "可装入" });
  if (tierFit === "model_dependent") return t("pages.activation.fitModelDependent", { defaultValue: "视模型而定" });
  return t("pages.activation.fitNo", { defaultValue: "超长" });
}

// Date+time rendering options — mirrors the old default toLocaleString() shape
// (numeric date, hours/minutes/seconds) while following the UI language.
const DATETIME_OPTS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
};

// ── Channel label helper ─────────────────────────────────────────────────────

function getChannelLabel(channel: string, t: (key: string) => string): string {
  return enumLabel('channel', channel, t);
}

// ── Activation action label helper ───────────────────────────────────────────
// Activation records carry machine action ids (`code_tool_hook_shadow_activate`,
// `prompt_activate`, …). They must never reach the Owner verbatim.

const ACTIVATION_ACTION_KEYS: Record<string, string> = {
  code_tool_hook_shadow_activate: 'pages.activation.actions.codeShadow',
  code_tool_hook_live_activate: 'pages.activation.actions.codeLive',
  prompt_activate: 'pages.activation.actions.promptLive',
  prompt_shadow_activate: 'pages.activation.actions.promptShadow',
  defer_archive_activate: 'pages.activation.actions.archive',
};

function activationActionLabel(action: string, t: (key: string) => string): string {
  const key = ACTIVATION_ACTION_KEYS[action];
  return key ? t(key) : t('pages.activation.actions.unknown');
}

// ── Sub-components ───────────────────────────────────────────────────────────

/**
 * PRI-1210: workspace-level RuleHost enforcement state. Before this panel the
 * durable degraded marker was written but never read, so a fail-open gate
 * looked identical to a healthy workspace. `unknown` is rendered as UNKNOWN —
 * it is never folded into "normal" and never into a zero count.
 */
function EnforcementStatusPanel({ enforcement }: { enforcement: ActivationsData['enforcement'] }) {
  const { t } = useTranslation();
  if (enforcement === undefined) {
    return (
      <div className="mt-4 border-l-2 border-amber bg-surface/60 px-3 py-2 text-body text-ink-4" data-testid="enforcement-status-unknown">
        <span className="font-medium text-ink-3">{t("pages.activation.enforcement.unknownTitle")}</span>
        <span className="mt-1 block">{t("pages.activation.enforcement.unknownNoData")}</span>
      </div>
    );
  }
  if (enforcement.state === "healthy") {
    return (
      <div className="inline-flex items-center gap-1.5 text-caption text-ink-2" data-testid="enforcement-status-healthy" role="status">
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-green" aria-hidden="true" />
        <span>{t("pages.activation.enforcement.healthy")}</span>
      </div>
    );
  }
  const degraded = enforcement.state === "degraded";
  return (
    <div
      className={`mt-4 border-l-2 px-3 py-2 text-body ${degraded ? "border-amber bg-surface/60" : "border-danger bg-surface/60"}`}
      data-testid={`enforcement-status-${enforcement.state}`}
      role="alert"
    >
      <div className={`font-medium ${degraded ? "text-amber" : "text-danger"}`}>
        {t(degraded ? "pages.activation.enforcement.degradedTitle" : "pages.activation.enforcement.unknownTitle")}
      </div>
      <div className="mt-1 text-ink-3">
        {degraded
          ? t("pages.activation.enforcement.degradedBody")
          : t("pages.activation.enforcement.unknownBody")}
      </div>
      <div className="mt-2 grid gap-1 text-[12px] text-ink-3">
        {degraded ? (
          <>
            <span>{t("pages.activation.enforcement.reason")}: {enforcement.reason}</span>
            <span>{t("pages.activation.enforcement.firstSeenAt")}: {enforcement.firstSeenAt ?? "—"}</span>
            <span>{t("pages.activation.enforcement.lastSeenAt")}: {enforcement.lastSeenAt ?? "—"}</span>
            <span>{t("pages.activation.enforcement.occurrences")}: {enforcement.occurrences ?? "—"}</span>
          </>
        ) : (
          <span>{t("pages.activation.enforcement.unreadableReason")}: {enforcement.unreadableReason}</span>
        )}
      </div>
      {enforcement.nextAction !== undefined && (
        <div className="mt-2 text-[12px] text-ink-4">{t("pages.activation.enforcement.nextAction")}: {enforcement.nextAction}</div>
      )}
      {enforcement.markerPath !== undefined && (
        <TechnicalDetails testId="enforcement-technical">
          <TechnicalRow label={t("pages.activation.enforcement.markerPath")} value={enforcement.markerPath} />
        </TechnicalDetails>
      )}
    </div>
  );
}

function ApprovedRuleRevisionPanel({ activationId, onChanged }: { activationId: string; onChanged: () => void }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<ApprovedRuleRevisionPreview | null>(null);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  // A concurrent/earlier revision already holds this artifact's budget. That is
  // not this request succeeding, and the feedback just typed was NOT recorded.
  const [alreadyStarted, setAlreadyStarted] = useState(false);
  // Preserve the exact request across a transport retry; a new ID is not a new
  // budget (the server's budget is anchored on the artifact digest + receipt,
  // so editing the feedback and resending cannot spend a second round).
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const load = useCallback(async () => {
    const result = await fetchApprovedRuleRevisionPreview(activationId);
    if (result.success) { setPreview(result.data); setError(null); } else setError(result.error);
  }, [activationId]);
  useEffect(() => { void load(); }, [load]);
  const revise = async () => {
    if (preview?.status !== 'ready') return;
    const input: ApprovedRuleRevisionRequest = {
      expectedArtifactId: preview.expectedArtifactId, expectedArtifactDigest: preview.expectedArtifactDigest,
      expectedBindingRevision: preview.expectedBindingRevision, expectedControlVersion: preview.expectedControlVersion,
      expectedTaskRevisionEpoch: preview.expectedTaskRevisionEpoch,
      requestId: pendingRequestId ?? crypto.randomUUID(), feedback: feedback.trim(),
    };
    setPendingRequestId(input.requestId); setBusy(true); setError(null);
    const result = await reviseApprovedRuleOnce(activationId, input);
    setBusy(false);
    if (!result.success) { setError(result.error); return; }
    if (result.data.status === 'refused') {
      setPendingRequestId(null);
      // Take the server verdict as the current view: if the refresh below also
      // fails, the stale `ready` form must not stay submittable.
      setPreview(result.data);
      setError(result.data.nextAction);
      await load();
      return;
    }
    if (result.data.status === 'already_started') {
      toast.info(t('pages.activation.ruleRevisionAlreadyExists'));
      setAlreadyStarted(true);
      return;
    }
    // Announce before onChanged(): the parent reload unmounts this panel, and a
    // panel-local confirmation would disappear with it.
    toast.success(t('pages.activation.ruleRevisionStarted'));
    setSubmitted(true); onChanged();
  };
  return <div className="mt-3 rounded border border-line p-3 text-[12px] text-ink-3" data-testid={`approved-rule-revision-${activationId}`}>
    <div className="font-medium text-ink">{t('pages.activation.ruleRevisionTitle')}</div>
    <p className="mt-1">{t('pages.activation.ruleRevisionBoundary')}</p>
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    {alreadyStarted ? <div className="mt-2"><p role="status">{t('pages.activation.ruleRevisionAlreadyExists')}</p><Link to="/focus" className="mt-1 inline-block text-gov underline">{t('pages.activation.ruleRevisionReviewQueue')}</Link></div>
      : submitted ? <div className="mt-2"><p role="status" className="text-green">{t('pages.activation.ruleRevisionStarted')}</p><Link to="/focus" className="mt-1 inline-block text-gov underline">{t('pages.activation.ruleRevisionReviewQueue')}</Link></div>
      : preview?.status === 'ready' ? <>
        <label className="mt-2 block">{t('pages.activation.ruleRevisionFeedback')}<textarea value={feedback} maxLength={4000} disabled={busy} onChange={event => { setFeedback(event.target.value); setPendingRequestId(null); }} className="mt-1 min-h-20 w-full rounded border border-line bg-panel px-3 py-2 text-ink" /></label>
        <Button disabled={busy || feedback.trim().length === 0} onClick={() => void revise()}>{t('pages.activation.ruleRevisionOnce')}</Button>
      </> : preview?.status === 'refused' ? <p className="mt-2">{preview.nextAction}</p>
        : <p className="mt-2">{t('pages.activation.ownerDecisionLoading')}</p>}
  </div>;
}

function RuntimeDetails({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <details className="mt-3 border-t border-line pt-3 text-caption">
      <summary className="cursor-pointer text-gov">{t("pages.activation.runtimeBasis")}</summary>
      <div className="mt-2 space-y-3">{children}</div>
    </details>
  );
}

function RuleCodeOwnerPanel({ record, onChanged, runtimeBasis, pageHandlesPause }: { record: ActivationRecord; onChanged: () => void; runtimeBasis: ReactNode; pageHandlesPause: boolean }) {
  const { t } = useTranslation();
  const [review, setReview] = useState<RuleCodeOwnerReviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigateAfterRepair = useNavigate();
  const [params] = useSearchParams();
  const targeted = params.get('activationId') === record.activationId;
  const [note, setNote] = useState('');
  const [overrideReason, setOverrideReason] = useState('rare_behavior');
  const [enforcementStart, setEnforcementStart] = useState('');
  const [escalateAfterReminders, setEscalateAfterReminders] = useState('');
  const [waiverQuota, setWaiverQuota] = useState('');
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(() => typeof window === 'undefined' || !('IntersectionObserver' in window));
  const load = useCallback(async () => { const result = await fetchRuleCodeOwnerReview(record.activationId); if (result.success) { setReview(result.data); setError(null); } else setError(result.error); }, [record.activationId]);
  useEffect(() => {
    if (nearViewport || targeted) return;
    const element = panelRef.current;
    if (element === null) return;
    if (!('IntersectionObserver' in window)) {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        setNearViewport(true);
        observer.disconnect();
      }
    }, { threshold: 0.25 });
    observer.observe(element);
    return () => observer.disconnect();
  }, [nearViewport, targeted]);
  const shouldLoad = nearViewport || targeted;
  useEffect(() => { if (shouldLoad) void load(); }, [load, shouldLoad]);
  useEffect(() => {
    if (targeted && review) panelRef.current?.scrollIntoView?.({ block: 'start' });
  }, [targeted, review]);
  const artifactContent = review?.artifact.content ?? null;
  const isPolicyArtifact = isRulePolicyArtifactContent(artifactContent);
  const suggestedPolicyEnforcement = readSuggestedPolicyEnforcement(artifactContent);
  const enforcementSelection = resolvePolicyEnforcementSelection({ start: enforcementStart, escalateAfterReminders, waiverQuota });
  // SPEC-PD-RULE-POLICY-IMPACT-001 R1: the levels come from the server. One it does not offer
  // cannot be submitted from here, so a refused level is never a click away.
  const enforcementOptions = parsePolicyEnforcementOptions(review?.policyEnforcementOptions);
  const configuredPolicyEnforcement = review?.policyEnforcement ?? null;
  const enforcementComplete = !isPolicyArtifact
    || (enforcementSelection.complete && isLevelOffered(enforcementOptions, enforcementStart));
  const policyEnforcement = isPolicyArtifact && enforcementComplete ? enforcementSelection.enforcement : null;
  // The level in effect cannot act where this rule is judged. Continuing the observation
  // would carry it forward, so it is not offered: the Owner picks a level and the
  // observation restarts with it.
  const needsLevelChoice = isPolicyArtifact
    && enforcementOptions !== null
    && configuredPolicyEnforcement !== null
    && !isLevelOffered(enforcementOptions, configuredPolicyEnforcement.start);
  const decide = async (action: 'continue-observing' | 'reject-after-shadow' | 'emergency-deactivate' | 'promote' | 'recover-to-shadow', explicitReasonCode?: string) => {
    if (!review || (action === 'promote' && isPolicyArtifact && policyEnforcement === null)) return; setBusy(true);
    const reasonCode = explicitReasonCode
      ?? (action === 'promote' && review.readiness.status === 'evidence_insufficient'
        ? overrideReason
        : action);
    const repair = reasonCode === 'repair_incompatible_live';
    if (repair && (!policyEnforcement || !review.repairHost || !window.confirm(t('pages.activation.policyEnforcement.repairConfirm', {
      host: review.repairHost, level: t(`pages.activation.policyEnforcement.start.${policyEnforcement.start}`),
    })))) { setBusy(false); return; }
    const body: Record<string, unknown> = { idempotencyKey: `${action}-${crypto.randomUUID()}`, reasonCode, note };
    if (repair) body.hostKind = review.repairHost;
    if (action === 'promote' || repair) Object.assign(body, { confirmed: true, artifactId: review.artifact.artifactId, artifactDigest: review.artifact.digest, controlVersion: review.controlState?.version, ...(policyEnforcement === null ? {} : { enforcement: policyEnforcement }) });
    // A restart with no level chosen keeps the level in effect (the server inherits it);
    // with one chosen, the new observation runs that level from its first verdict.
    if (action === 'recover-to-shadow' && !repair) Object.assign(body, { controlVersion: review.controlState?.version, ...(policyEnforcement === null ? {} : { enforcement: policyEnforcement }) });
    const result = await ruleCodeDecision(record.activationId, action, body); setBusy(false);
    if (result.success && action === 'recover-to-shadow' && result.data.shadowActivationId && result.data.sourceActivationId === record.activationId) {
      toast.success(t('pages.activation.policyEnforcement.repaired'));
      navigateAfterRepair(`/activation?activationId=${encodeURIComponent(result.data.shadowActivationId)}`);
      onChanged();
      return;
    }
    if (result.success) { toast.success(t('pages.activation.ownerDecisionRecorded')); onChanged(); await load(); } else { setError(result.error); if (result.nextAction) toast.info(result.nextAction); }
  };
  const releasePause = async () => { if (!review?.globalPause) return; setBusy(true); const result = await releaseRuleCodePause(review.globalPause.pauseId, { idempotencyKey: `release-${crypto.randomUUID()}`, reasonCode: 'owner_releases_global_latch', expectedVersion: review.globalPause.version, note }); setBusy(false); if (result.success) { toast.success(t('pages.activation.globalPauseReleased')); onChanged(); await load(); } else setError(result.error); };
  if (error) return <><div ref={panelRef} className="mt-3 border-l-2 border-danger px-3 text-[12px] text-danger" role="alert">
    <p>{error}</p><Button variant="outline" onClick={() => void load()}>{t('common.refresh')}</Button>
  </div><RuntimeDetails>{runtimeBasis}</RuntimeDetails></>;
  if (!review) return <><div ref={panelRef} className="mt-3 text-[12px] text-ink-4">{t('pages.activation.ownerDecisionLoading')}</div><RuntimeDetails>{runtimeBasis}</RuntimeDetails></>;
  const summary = review.readiness.evidenceSnapshot.shadowSummary;
  const value = (number: number | null) => number === null ? t('pages.activation.notCollected') : String(number);
  const exactReview = review.activation.activationId === record.activationId
    && review.activation.action === record.action
    && review.activation.artifactId === record.artifactId
    && review.artifact.artifactId === record.artifactId;
  const impact = exactReview ? readRuleImpactScope(artifactContent) : null;
  // 5B: the explainable projection is a read-only rendering of the readiness
  // result. Older servers may omit it; the snapshot's gate results remain the
  // fallback so the page never loses information it used to show.
  const rawCheckRows = review.readiness.criteria?.some(item => item.kind === 'hard_check')
    ? review.readiness.criteria.filter(item => item.kind === 'hard_check').map(item => ({ id: item.criterionId, status: item.status, reasonCode: item.reasonCode }))
    : review.readiness.evidenceSnapshot.safetyGateResults.map(check => ({ id: check.checkId, status: check.status as string, reasonCode: check.reasonCode }));
  // B4-02: failed checks come first; the Owner sees what needs attention
  // before the long list of passes.
  const checkRank = (status: string) => status === 'passed' ? 1 : 0;
  const checkRows = [...rawCheckRows].sort((left, right) => checkRank(left.status) - checkRank(right.status));
  const passedChecks = rawCheckRows.filter(check => check.status === 'passed').length;
  const evidenceCriteria = review.readiness.criteria?.filter(item => item.kind === 'evidence') ?? [];
  const trialCriteria = evidenceCriteria.filter(item => item.criterionId === 'shadow_observed');
  const trial = trialCriteria.length === 1 ? trialCriteria[0] : undefined;
  // Put only measured, consistent evidence for this exact pending version up front.
  const sampleShortfall = record.action === 'code_tool_hook_shadow_activate'
    && exactReview
    && review.readiness.status === 'evidence_insufficient'
    && trial?.status === 'failed'
    && typeof trial.current === 'number' && Number.isSafeInteger(trial.current) && trial.current >= 0 && trial.current === summary.observed
    && typeof trial.threshold === 'number' && Number.isSafeInteger(trial.threshold) && trial.threshold > trial.current
    && trial.shortfall === trial.threshold - trial.current ? trial : undefined;
  const criterionStatusClass = (status: string) => status === 'passed' ? 'text-green' : status === 'failed' ? 'text-danger' : 'text-ink-4';
  // PRI-1211: two separate facts. Primary = distinct fault signatures (the
  // producer writes at most one row per process/signature); secondary = raw
  // event rows. An undedupable/unknown window shows UNKNOWN — never 0 and
  // never the raw row count standing in for the signature count.
  const signatureValue = (window: RuleCodeOwnerReviewData['liveMetrics']['last24Hours']) => {
    if (window.unhealthySignatureStatus === 'ok' && window.unhealthySignatures !== null) return String(window.unhealthySignatures);
    return window.unhealthySignatureStatus === 'undedupable'
      ? t('pages.activation.enforcementSignaturesUndedupable')
      : t('pages.activation.enforcementSignaturesUnknown');
  };
  const renderWindow = (title: string, window: RuleCodeOwnerReviewData['liveMetrics']['last24Hours']) => <div className="rounded border border-line p-2"><div className="font-medium text-ink">{title}</div><div className="mt-1 grid grid-cols-2 gap-1 md:grid-cols-4"><span>{t('pages.activation.eligibleEvaluations')}: {value(window.eligible)}</span><span>{t('pages.activation.matched')}: {value(window.matched)}</span><span>{t('pages.activation.blocked')}: {value(window.blocked)}</span><span>{t('pages.activation.circuitTrips')}: {window.circuitTrips}</span></div><div className="mt-1 grid grid-cols-1 gap-1 md:grid-cols-2"><span className="text-ink-2">{t('pages.activation.unhealthySignatures')}: {signatureValue(window)}</span><span className="text-ink-4">{t('pages.activation.unhealthy')}: {value(window.unhealthy)}</span></div><div className="mt-1 text-ink-4">{t('pages.activation.toolDistribution')}: {window.toolDistribution === null ? t('pages.activation.notCollected') : Object.entries(window.toolDistribution).map(([tool, count]) => `${tool} ${count}`).join(', ') || '—'}</div></div>;
  const nonPassedChecks = checkRows.filter(check => check.status !== 'passed');
  // A live rule has nothing to promote, so only hard failures (not "not evaluated" promotion items)
  // are shown for it.
  const liveFailedChecks = checkRows.filter(check => check.status === 'failed');
  const isShadow = record.action === 'code_tool_hook_shadow_activate';
  const canPromote = review.readiness.status === 'ready' || review.readiness.status === 'evidence_insufficient';
  // `policy_shadow_aggregate_only`: the evidence gap check found session history without its detail
  // rows. Since active shadows are exempt from retention this is mostly a window that was pruned
  // before the exemption existed; it never clears on its own, so the Owner restarts the observation.
  const isShadowHistoryIncomplete = isShadow && summary.unavailableReason === 'policy_shadow_aggregate_only';
  const scopePill = impact === null
    ? null
    : impact.kind === 'tools'
      ? t('pages.activation.scopePillTools')
      : impact.values.length === 1 && impact.values[0] === 'turn_end'
        ? t('pages.activation.scopePillTurnEnd')
        : t('pages.activation.scopePillPolicy');
  const suggestedEscalateValue = suggestedPolicyEnforcement?.start === 'remind'
    ? (suggestedPolicyEnforcement.escalateAfterReminders === null ? 'never' : String(suggestedPolicyEnforcement.escalateAfterReminders))
    : '';
  const matchesSuggestion = suggestedPolicyEnforcement !== null
    && enforcementStart === suggestedPolicyEnforcement.start
    && escalateAfterReminders === suggestedEscalateValue
    && waiverQuota === String(suggestedPolicyEnforcement.waiverQuota);
  const applySuggestedEnforcement = () => {
    if (!suggestedPolicyEnforcement) return;
    setEnforcementStart(suggestedPolicyEnforcement.start);
    setEscalateAfterReminders(suggestedEscalateValue);
    setWaiverQuota(String(suggestedPolicyEnforcement.waiverQuota));
  };
  return <div ref={panelRef} className="mt-4 border-t border-line pt-4" data-testid={`owner-review-${record.activationId}`}>
    <div className="flex flex-wrap items-center gap-2">
      <strong className="text-body font-medium text-ink">{t('pages.activation.ownerDecisionTitle')}</strong>
      {scopePill !== null && (
        <span className="rounded-full bg-surface px-2.5 py-0.5 text-caption text-ink-2 border border-line" data-testid={`activation-scope-pill-${record.activationId}`}>
          {scopePill}
        </span>
      )}
      {isShadow && <span className={`rounded-full px-2.5 py-0.5 text-caption ${canPromote ? 'bg-gov/10 text-gov' : 'bg-amber/10 text-amber'}`}>
        {enumLabel('approvalReadiness', review.readiness.status, t)}
      </span>}
      {review.controlState?.enforcement === 'safety_isolated' && (
        <span className="rounded-full bg-danger/10 px-2.5 py-0.5 text-caption text-danger">{t('pages.activation.safetyIsolation')}</span>
      )}
    </div>
    <p className="mt-2.5 max-w-prose break-words text-body text-ink-2 leading-relaxed" data-testid="activation-owner-impact">{impact === null
      ? t('pages.activation.worstImpactUnspecified')
      : impact.kind === 'tools'
        ? t('pages.activation.worstImpact', { tools: impact.values.join(', ') })
        : impact.values.length === 1 && impact.values[0] === 'turn_end'
          ? t('pages.activation.turnEndImpact')
          : t('pages.activation.policyImpact', { actions: impact.values.map(action => t(`pages.activation.policyImpactActions.${action}`)).join(t('pages.activation.policyImpactSeparator')) })}</p>
    {isPolicyArtifact && exactReview && (isShadow || record.action === 'code_tool_hook_live_activate') &&
      <RuleEvents key={record.activationId} activationId={record.activationId} mode={isShadow ? 'shadow' : 'live'} />}
    {isPolicyArtifact && !isShadow && record.action === 'code_tool_hook_live_activate' && !review.repairHost &&
      <p role="status" className="mt-2 text-caption text-amber">{t('ruleEvents.hostUnknown')}</p>}
    {sampleShortfall !== undefined && (
      <p className="mt-2.5 max-w-prose border-l-2 border-amber pl-3 py-1 text-body text-ink" data-testid="activation-owner-evidence-status">
        {t('pages.activation.pendingObservationProgress', { current: sampleShortfall.current, threshold: sampleShortfall.threshold, shortfall: sampleShortfall.shortfall })}
      </p>
    )}
    {isShadowHistoryIncomplete && (
      <div className="mt-3 rounded-[6px] border-l-2 border-amber bg-amber/5 px-3.5 py-2.5 text-body text-ink" role="status" data-testid={`shadow-history-incomplete-${record.activationId}`}>
        {/* Only point at "Restart observation" when the Owner-decision rollout actually renders that button. */}
        {t(review.ownerDecisionEnabled ? 'pages.activation.shadowHistoryRestartNotice' : 'pages.activation.shadowHistoryIncompleteNotice')}
      </div>
    )}
    {isShadow && nonPassedChecks.length > 0 && (
      <div className="mt-3 rounded-[6px] border-l-2 border-amber bg-surface/60 px-3.5 py-2.5 text-caption" role="status">
        <div className="font-medium text-ink" data-testid="activation-check-summary">
          {t('pages.activation.checkSummary', { passed: passedChecks, failed: nonPassedChecks.length })}
        </div>
        <ul className="mt-1.5 space-y-1 text-ink-2" data-testid="activation-failed-checks">
          {nonPassedChecks.map(check => (
            <li key={check.id}>
              <span className={check.status === 'failed' ? 'text-amber font-medium' : 'text-ink-3 font-medium'}>
                {t(`pages.activation.checks.${check.id}`, { defaultValue: check.id })}
              </span>
              <span className="text-ink-4"> ({t(`pages.activation.checkStatus.${check.status}`, { defaultValue: check.status })})</span>
              {check.reasonCode ? <span className="text-ink-3"> · {t(`pages.activation.reasonCodes.${check.reasonCode}`, { defaultValue: check.reasonCode })}</span> : null}
            </li>
          ))}
        </ul>
      </div>
    )}
    {/* A running rule still shows its failed safety checks: inapplicable Shadow promotion items are
        hidden (SPEC R10 §3.2), but a failing check on a live rule is what the Owner most needs to see. */}
    {!isShadow && record.action === 'code_tool_hook_live_activate' && liveFailedChecks.length > 0 && (
      <div className="mt-3 rounded-[6px] border-l-2 border-danger bg-surface/60 px-3.5 py-2.5 text-caption" role="status" data-testid="activation-live-safety">
        <div className="font-medium text-ink" data-testid="activation-check-summary">
          {t('pages.activation.liveSafetyChecks', { failed: liveFailedChecks.length })}
        </div>
        <ul className="mt-1.5 space-y-1 text-ink-2" data-testid="activation-failed-checks">
          {liveFailedChecks.map(check => (
            <li key={check.id}>
              <span className="text-danger font-medium">
                {t(`pages.activation.checks.${check.id}`, { defaultValue: check.id })}
              </span>
              <span className="text-ink-4"> ({t(`pages.activation.checkStatus.${check.status}`, { defaultValue: check.status })})</span>
              {check.reasonCode ? <span className="text-ink-3"> · {t(`pages.activation.reasonCodes.${check.reasonCode}`, { defaultValue: check.reasonCode })}</span> : null}
            </li>
          ))}
        </ul>
      </div>
    )}
    <RuntimeDetails>
      {runtimeBasis}
      {isShadow && <>
        <div className="mt-2 grid grid-cols-2 gap-2 text-[12px] text-ink-3 md:grid-cols-4">
          <span>{t('pages.activation.eligibleEvaluations')}: {value(summary.observed)}</span>
          <span>{t('pages.activation.matched')}: {value(summary.matched)}</span>
          <span>{t('pages.activation.wouldBlock')}: {value(summary.wouldBlock)}</span>
          <span>{t('pages.activation.wouldAllow')}: {value(summary.wouldAllow)}</span>
          <span>{t('pages.activation.requireApproval')}: {value(summary.requireApproval)}</span>
          <span>{t('pages.activation.autoCorrect')}: {value(summary.autoCorrect)}</span>
          <span>{t('pages.activation.neutralControl')}: {value(summary.neutralControl)}</span>
          <span>{t('pages.activation.evaluationErrors')}: {value(summary.errors)}</span>
        </div>
        <div className="mt-2 text-caption text-ink-4">{t('pages.activation.shadowWindow', { first: summary.firstObservedAt ?? t('pages.activation.notCollected'), last: summary.lastObservedAt ?? t('pages.activation.notCollected') })}</div>
        {summary.unavailableReason !== undefined && <div className="mt-1 text-caption text-amber" data-testid="shadow-summary-unavailable-reason">{t('pages.activation.shadowUnavailableReason', { reason: t(`pages.activation.shadowUnavailableReasons.${summary.unavailableReason}`, { defaultValue: summary.unavailableReason }) })}</div>}
      </>}
        <div className="mt-2 text-[12px] text-ink-3">{t('pages.activation.runtimeCapability', { version: review.runtimeCapability.hostRuntimeVersion, supported: t(review.runtimeCapability.shadowEvidence ? 'pages.activation.supported' : 'pages.activation.unsupported') })}</div>
        <div className="mt-3 grid gap-2 text-caption text-ink-3 md:grid-cols-2">{renderWindow(t('pages.activation.live24Hours'), review.liveMetrics.last24Hours)}{renderWindow(t('pages.activation.live7Days'), review.liveMetrics.last7Days)}</div>
        <div className="mt-2 text-caption text-ink-3">{t('pages.activation.behaviorDrift', { approved: value(review.behaviorDrift.approvedBlockRate), live: value(review.behaviorDrift.liveBlockRate), delta: value(review.behaviorDrift.delta) })}</div>
      {isShadow && <div className="mt-3 text-[12px] text-ink-3"><div className="mb-1 font-medium text-ink">{t('pages.activation.hardSafetyChecks')}</div>
        {rawCheckRows.length > 0 && passedChecks === rawCheckRows.length && (
          <p className="mb-1 text-ink-4">{t('pages.activation.checkSummary', { passed: passedChecks, failed: 0 })}</p>
        )}
          {/* B4-02: one-line summary stays visible; the per-check rows are details. */}
        <details data-testid="activation-check-details">
          <summary className="cursor-pointer text-gov">{t('pages.activation.checkDetails')}</summary>
          <div className="mt-1">
            {checkRows.map(check => <div key={check.id} className={criterionStatusClass(check.status)}>{t(`pages.activation.checks.${check.id}`, { defaultValue: check.id })}: {t(`pages.activation.checkStatus.${check.status}`, { defaultValue: check.status })}{check.reasonCode ? ` · ${t(`pages.activation.reasonCodes.${check.reasonCode}`, { defaultValue: check.reasonCode })}` : ''}</div>)}
            {evidenceCriteria.length > 0 && <><div className="mb-1 mt-2 font-medium text-ink">{t('pages.activation.evidenceCriteriaTitle')}</div>{evidenceCriteria.map(item => <div key={item.criterionId} className={criterionStatusClass(item.status)}>{t(`pages.activation.evidenceCriteria.${item.criterionId}`, { defaultValue: item.criterionId })}: {item.current === null || item.current === undefined ? t('pages.activation.notCollected') : item.current} / {item.threshold}{item.shortfall === undefined ? '' : ` · ${t('pages.activation.evidenceCriteriaShortfall', { shortfall: item.shortfall })}`}</div>)}</>}
          </div>
        </details>
      </div>}
      <details className="mt-2 text-[12px]"><summary className="cursor-pointer text-gov">{t('pages.activation.scopeArtifactCode')}</summary><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-ink-3">{JSON.stringify(review.artifact.content, null, 2)}</pre></details>
      {review.liveMetrics.representativeSamples.length > 0 && <details className="mt-2 text-[12px]"><summary className="cursor-pointer text-gov">{t('pages.activation.representativeSamples')}</summary>{review.liveMetrics.representativeSamples.map((sample, index) => <div key={`${sample.toolName}-${index}`} className="font-mono text-ink-3">{sample.toolName} · {sample.decision} · {sample.pathCategory}</div>)}</details>}
      {review.decisions.length > 0 && <details className="mt-2 text-[12px]"><summary className="cursor-pointer text-gov">{t('pages.activation.ownerDecisionHistory')}</summary>{review.decisions.map(decision => <div key={decision.decisionId} className="mt-1 border-l border-line pl-2 text-ink-3"><span className="font-mono">{decision.decidedAt}</span> · {decision.decision} · {decision.principalKind}:{decision.actorId} · {decision.authenticationMethod} · {decision.reasonCode}{decision.note ? ` · ${decision.note}` : ''}</div>)}</details>}
    </RuntimeDetails>
    {review.ownerDecisionEnabled && isShadow && canPromote && review.readiness.status === 'evidence_insufficient' && (
      <label className="mt-3 block max-w-md text-caption text-ink-3">
        {t('pages.activation.overrideReason')}
        <select value={overrideReason} onChange={event => setOverrideReason(event.target.value)} className="mt-1 w-full rounded-[6px] border border-line bg-panel px-3 py-2 text-body text-ink">
          <option value="rare_behavior">{t('pages.activation.overrideRareBehavior')}</option>
          <option value="controlled_rollout">{t('pages.activation.overrideControlledRollout')}</option>
          <option value="owner_accepts_limited_evidence">{t('pages.activation.overrideOwnerAccepts')}</option>
        </select>
      </label>
    )}
    {isPolicyArtifact && ((isShadow && canPromote) || needsLevelChoice) && (
      <fieldset className="mt-4 rounded-[6px] bg-surface/50 p-3.5 text-caption text-ink-3" data-testid="policy-enforcement-choice">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <legend className="font-medium text-ink text-body">{t('pages.activation.policyEnforcement.title')}</legend>
          {suggestedPolicyEnforcement !== null && (
            <Button
              type="button"
              size="sm"
              variant={matchesSuggestion ? 'ghost' : 'outline'}
              disabled={matchesSuggestion || !isLevelOffered(enforcementOptions, suggestedPolicyEnforcement.start)}
              onClick={applySuggestedEnforcement}
              data-testid={`apply-suggestion-${record.activationId}`}
            >
              {t(matchesSuggestion ? 'pages.activation.policyEnforcement.suggestionApplied' : 'pages.activation.policyEnforcement.applySuggestion')}
            </Button>
          )}
        </div>
        <p className="mt-1 text-ink-3">{t('pages.activation.policyEnforcement.ownerChoiceRequired')}</p>
        {configuredPolicyEnforcement !== null && (
          <p className="mt-1 text-ink-2" data-testid="policy-enforcement-configured">
            {t('pages.activation.policyEnforcement.configuredLabel')}: {t(`pages.activation.policyEnforcement.start.${configuredPolicyEnforcement.start}`)}
          </p>
        )}
        {suggestedPolicyEnforcement !== null && (
          <p className="mt-1.5 text-ink-2" data-testid="policy-enforcement-suggestion">
            {t('pages.activation.policyEnforcement.suggestion', {
              start: t(`pages.activation.policyEnforcement.start.${suggestedPolicyEnforcement.start}`),
              escalation: suggestedPolicyEnforcement.escalateAfterReminders === null
                ? t('pages.activation.policyEnforcement.escalateNever')
                : t('pages.activation.policyEnforcement.escalateCount', { count: suggestedPolicyEnforcement.escalateAfterReminders }),
              quota: suggestedPolicyEnforcement.waiverQuota,
            })}
          </p>
        )}
        {enforcementStart === 'remind' && <p className="mt-1 text-amber" role="status">{t('pages.activation.policyEnforcement.remindHosts')}</p>}
        {suggestedPolicyEnforcement === null && <p className="mt-1 text-amber" role="alert">{t('pages.activation.policyEnforcement.suggestionUnavailable')}</p>}
        <div className="mt-3 grid gap-2.5 md:grid-cols-3">
          <label className="text-ink-2">{t('pages.activation.policyEnforcement.startLabel')}<EnforcementStartSelect
            value={enforcementStart}
            onChange={start => { setEnforcementStart(start); if (start !== 'remind') setEscalateAfterReminders(''); }}
            options={enforcementOptions}
            ariaLabel={t('pages.activation.policyEnforcement.startLabel')}
            testId={`policy-enforcement-start-${record.activationId}`}
          /></label>
          <label className="text-ink-2">{t('pages.activation.policyEnforcement.escalateLabel')}<select aria-label={t('pages.activation.policyEnforcement.escalateLabel')} value={escalateAfterReminders} disabled={enforcementStart !== 'remind'} onChange={event => setEscalateAfterReminders(event.target.value)} className="mt-1 w-full rounded-[6px] border border-line bg-panel px-2.5 py-2 text-body text-ink disabled:opacity-50"><option value="">{t('pages.activation.policyEnforcement.choose')}</option><option value="never">{t('pages.activation.policyEnforcement.escalateNever')}</option>{[1, 2, 3, 4, 5].map(count => <option key={count} value={String(count)}>{t('pages.activation.policyEnforcement.escalateCount', { count })}</option>)}</select></label>
          <label className="text-ink-2">{t('pages.activation.policyEnforcement.quotaLabel')}<select aria-label={t('pages.activation.policyEnforcement.quotaLabel')} value={waiverQuota} onChange={event => setWaiverQuota(event.target.value)} className="mt-1 w-full rounded-[6px] border border-line bg-panel px-2.5 py-2 text-body text-ink"><option value="">{t('pages.activation.policyEnforcement.choose')}</option>{[0, 1, 2, 3].map(count => <option key={count} value={String(count)}>{t('pages.activation.policyEnforcement.quotaCount', { count })}</option>)}</select></label>
        </div>
        {!enforcementComplete && <p className="mt-2 text-amber" data-testid="policy-enforcement-incomplete">{t('pages.activation.policyEnforcement.incomplete')}</p>}
        {needsLevelChoice && (
          <div className="mt-2 rounded-[6px] border-l-2 border-amber bg-amber/5 px-3 py-2 text-caption" role="status" data-testid="policy-enforcement-restart">
            <p className="font-medium text-ink">{t('pages.activation.policyEnforcement.restartTitle')}</p>
            <p className="mt-0.5 text-ink-2">{t('pages.activation.policyEnforcement.restartHint')}</p>
            {!isShadow && <p>{t('pages.activation.policyEnforcement.repairGap')}</p>}
            {review.ownerDecisionEnabled && exactReview && (isShadow || (review.repairHost && review.controlState?.enforcement === 'eligible')) && (
              <Button
                className="mt-2"
                disabled={busy || !enforcementComplete}
                data-testid={`restart-with-level-${record.activationId}`}
                onClick={() => void decide('recover-to-shadow', isShadow ? 'restart_shadow_observation' : 'repair_incompatible_live')}
              >
                {t('pages.activation.policyEnforcement.restartButton')}
              </Button>
            )}
          </div>
        )}
      </fieldset>
    )}
    {review.ownerDecisionEnabled && (
      (isShadow && canPromote) || record.action === 'code_tool_hook_live_activate'
      || review.controlState?.enforcement === 'safety_isolated' || review.globalPause?.status === 'paused'
    ) && (
      <label className="mt-3 block max-w-prose text-caption text-ink-3">
        {review.readiness.status === 'evidence_insufficient' && isShadow
          ? t('pages.activation.ownerReviewNoteRequired')
          : t('pages.activation.ownerReviewNote')}
        <input value={note} onChange={event => setNote(event.target.value)} placeholder={t('pages.activation.ownerReviewNote')} className="mt-1 w-full rounded-[6px] border border-line bg-panel px-3 py-2 text-body text-ink" />
      </label>
    )}
    <div className="mt-4 flex flex-wrap items-center gap-2">
      {!pageHandlesPause && review.ownerDecisionEnabled && review.globalPause?.status === 'paused' && <Button disabled={busy} variant="outline" onClick={() => void releasePause()}>{t('pages.activation.releaseGlobalPause')}</Button>}
      {review.ownerDecisionEnabled && isShadow && (
        <>
          {canPromote && (
            <Button disabled={busy || !enforcementComplete || (review.readiness.status === 'evidence_insufficient' && note.trim().length === 0)} onClick={() => void decide('promote')}>
              {t('pages.activation.confirmLive')}
            </Button>
          )}
          {isShadowHistoryIncomplete && !needsLevelChoice && (
            <Button disabled={busy} variant="default" data-testid={`restart-shadow-${record.activationId}`} onClick={() => void decide('recover-to-shadow', 'restart_shadow_observation')}>
              {t('pages.activation.restartShadowObservation')}
            </Button>
          )}
          {!isShadowHistoryIncomplete && <Button disabled={busy || needsLevelChoice} variant="outline" onClick={() => void decide('continue-observing')}>{t('pages.activation.continueObserving')}</Button>}
          <Button disabled={busy} variant="ghost" className="text-ink-3 hover:text-danger hover:bg-danger/5" onClick={() => void decide('reject-after-shadow')}>{t('pages.activation.rejectAfterShadow')}</Button>
        </>
      )}
      {(record.action === 'code_tool_hook_live_activate' || review.controlState?.enforcement === 'safety_isolated') && <Button disabled={busy} variant="destructive" onClick={() => void decide('emergency-deactivate')}>{t('pages.activation.emergencyDeactivate')}</Button>}
      {review.ownerDecisionEnabled && review.controlState?.enforcement === 'safety_isolated' && <Button disabled={busy || (needsLevelChoice && !enforcementComplete)} variant="outline" onClick={() => void decide('recover-to-shadow')}>{t('pages.activation.recoverToShadow')}</Button>}
    </div>
    {isShadow && (
      <details className="mt-4 border-t border-line pt-3 text-caption text-ink-3">
        <summary className="cursor-pointer hover:text-ink transition-colors">{t('pages.activation.ruleRevisionOpen')}</summary>
        <ApprovedRuleRevisionPanel activationId={record.activationId} onChanged={onChanged} />
      </details>
    )}
    {!review.ownerDecisionEnabled && <div className="mt-2 text-caption text-amber">{t('pages.activation.rolloutDisabled')}</div>}
  </div>;
}

export function ActivationFactCard({
  record,
  principle,
  lifecycleData,
  receiptCount,
  onDisable,
  disabling,
  onChanged,
  productionRotation,
  pageHandlesPause = false,
}: {
  pageHandlesPause?: boolean;
  record: ActivationRecord;
  principle?: OwnerDecisionLibraryData["entries"][string];
  lifecycleData: LifecycleMetricsData | null | undefined;
  /** PRI-533: per-principle receipt counts. undefined = counts unavailable
   * (row omitted, page-level degraded note shown); null = no records (honest zero). */
  receiptCount?: ReceiptCountEntryData | null;
  onDisable: (record: ActivationRecord) => void;
  disabling: boolean;
  onChanged: () => void;
  /** PRI-1137: the ONE shared production route's rotation truth (from the
   * page-level projection), so a window-excluded row explains queueing vs
   * FIFO vs "no single conclusion" without re-deriving a route per row.
   * Final review P1-1: three-state — absent/'unknown' must NOT render the
   * FIFO starvation copy. */
  productionRotation?: PromptProductionRotationName;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [showConfirm, setShowConfirm] = useState(false);
  const neverActivated = record.activatedAt === null;
  // Only a live activation can be "not running"; a deactivated one never was.
  const evaluabilityNotice = record.status === 'active' ? projectEvaluabilityNotice(record.evaluability, record.action) : NO_EVALUABILITY_NOTICE;
  const actionLabel = activationActionLabel(record.action, t);
  const statusLabel = record.status === "deactivated" && !neverActivated
    ? t("pages.activation.statusDeactivated")
    : record.enforcement === "safety_isolated"
      ? t("pages.activation.safetyIsolation")
      : neverActivated
        ? t("pages.activation.neverActivated")
        : record.status === "active"
          ? actionLabel
        : t("pages.activation.statusInactive");
  const promptVersion = record.channel === 'prompt' && record.action === 'prompt_activate' && !neverActivated;
  const familyTitle = principle?.learnedPrinciple.status === 'known'
    ? splitReadingTitleBody(principle.learnedPrinciple.text).title : '';
  const title = promptVersion
    ? (!record.warning && record.reviewedPromptPreview) || t('pages.activation.versionNotVerified')
    : familyTitle || (statusLabel === actionLabel ? actionLabel : getChannelLabel(record.channel, t));
  const reversible = isReversibleChannel(record.channel);
  // PD_PROMPT_CAPACITY_V1 R-B3: “修改为可注入版本”入口——只对 live prompt 激活开放。
  const canProposeRevision = record.channel === "prompt" && record.status === "active";
  const [showRevisionInput, setShowRevisionInput] = useState(false);
  const [revisionText, setRevisionText] = useState("");
  const [revisionSubmitting, setRevisionSubmitting] = useState(false);
  const [revisionResult, setRevisionResult] = useState<ProposeRevisionData | null>(null);

  const pendingRevision = revisionResult?.approvalId?.trim()
    && revisionResult.newArtifactId?.trim()
    && revisionResult.supersededActivationId === record.activationId
    ? "/workbench?review=" + encodeURIComponent("approval:" + revisionResult.approvalId)
    : null;
  const handleProposeRevision = async () => {
    if (!revisionText.trim() || revisionSubmitting) return;
    setRevisionSubmitting(true);
    try {
      const res = await proposePromptRevision(record.activationId, revisionText.trim());
      if (res.success) {
        if (res.data?.ok === true) {
          // Proposing only queues a revision; it never changes an activation.
          // Reloading the activation list here unmounts this card and loses
          // the one receipt that can take the owner to the exact new draft.
          setRevisionResult(res.data);
          setShowRevisionInput(false);
        } else {
          toast.error(
            t("pages.activation.revisionFailed", {
              defaultValue: "创建修改版本失败：{{reason}}",
              reason: res.data?.reason ?? res.data?.error ?? "unknown",
            }),
          );
        }
      } else {
        toast.error(
          t("pages.activation.revisionFailed", {
            defaultValue: "创建修改版本失败：{{reason}}",
            reason: res.reason ?? res.error ?? "unknown",
          }),
        );
      }
    } catch {
      toast.error(t("pages.activation.revisionFailedNetwork", { defaultValue: "创建修改版本失败，请稍后重试。" }));
    } finally {
      setRevisionSubmitting(false);
    }
  };

  const runtimeBasis = (
    <>
      <dl className="space-y-1 break-all font-mono text-caption text-ink-4" data-testid={`activation-technical-${record.activationId}`}>
          <TechnicalRow label={t("pages.activation.principleLabel")} value={record.principleId} />
          <TechnicalRow label={t("pages.activation.actionLabel")} value={actionLabel} />
          <TechnicalRow label={t("pages.activation.targetLabel")} value={record.targetRef} />
          <TechnicalRow label="activationId" value={record.activationId} />
          <TechnicalRow label={t("pages.activation.activatedAtLabel")} value={record.activatedAt === null ? "—" : formatDate(record.activatedAt, i18n.language, DATETIME_OPTS)} />
      </dl>
      {lifecycleData !== undefined && (
        <section>
          <h3 className="font-medium text-ink">{t("pages.activation.lifecycleToggle")}</h3>
          <div className="mt-2 pl-4 border-l-2 border-line">
            {lifecycleData === null ? (
              <div className="text-ink-4 text-body py-2">
                {t("pages.activation.lifecycleUnavailable")}
              </div>
            ) : lifecycleData.adherence.insufficientData ? (
              <div className="text-ink-4 text-body py-2">
                {t("pages.activation.insufficientData")}
              </div>
            ) : (
              <div className="py-2 space-y-2">
                {/* Adherence rate with honest label */}
                <div className="text-ink-2 text-body">
                  <span className="font-mono font-semibold text-ink tabular-nums">
                    {lifecycleData.adherence.rate !== null
                      ? `${(lifecycleData.adherence.rate * 100).toFixed(0)}%`
                      : "—"}
                  </span>{" "}
                  <span className="text-ink-3">{t("pages.activation.adherenceLabel")}</span>
                  <div className="text-ink-4 text-caption mt-1 font-mono">
                    {t("pages.activation.lifecycleNote")}
                  </div>
                </div>
                {/* Rule metrics */}
                {lifecycleData.ruleMetrics.length > 0 && (
                  <div className="space-y-1">
                    {lifecycleData.ruleMetrics.map((rm) => (
                      <div key={rm.ruleId} className="text-ink-3 text-[12px] font-mono">
                        <span className="text-ink-2">{rm.ruleId}</span>:{" "}
                        {rm.triggered} {t("pages.activation.triggered")}{" "}
                        {rm.lastTriggeredAt && (
                          <span className="text-ink-4">
                            ({formatDate(rm.lastTriggeredAt, i18n.language, DATETIME_OPTS)})
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </>
  );
  const statusTone = record.enforcement === "safety_isolated"
    ? "border-danger/40 bg-danger/10 text-danger"
    : record.action === "code_tool_hook_shadow_activate"
      ? "border-line bg-surface text-ink-2"
      : neverActivated
        ? "border-amber/40 bg-amber/10 text-amber"
        : record.status === "active"
          ? "border-gov/30 bg-gov/5 text-gov"
          : "border-line bg-surface text-ink-3";

  return (
    <article
      className={`relative px-5 py-5 bg-panel border rounded-[8px] transition-colors hover:border-line-2 ${
        neverActivated ? "border-amber/30 border-l-[3px] border-l-amber" : "border-line"
      }`}
      data-testid={`activation-card-${record.activationId}`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Link
            to={`/principles/${encodeURIComponent(record.principleId)}`}
            className="text-reading font-semibold text-ink hover:text-gov hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2 [overflow-wrap:anywhere]"
            data-testid={`principle-link-${record.principleId}`}
          >
            {title}
          </Link>
          {promptVersion && record.activatedAt && !record.reviewedPromptPreview && (
            <p className="mt-1 text-caption text-ink-3">
              {formatDate(record.activatedAt, i18n.language, DATETIME_OPTS)}
            </p>
          )}
        </div>
        {title !== statusLabel && (
          <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-caption font-medium ${statusTone}`}>
            {statusLabel}
          </span>
        )}
      </div>

      {evaluabilityNotice.kind !== 'none' && (
        <div
          role="status"
          className="mt-3 border-l-2 border-amber px-3 text-[12px] leading-relaxed text-amber"
          data-testid={`activation-evaluability-${record.activationId}`}
          data-kind={evaluabilityNotice.kind}
        >
          <div className="font-medium">
            {t(evaluabilityNotice.kind === 'unknown'
              ? 'pages.activation.evaluability.unknownTitle'
              : 'pages.activation.evaluability.notRunningTitle')}
          </div>
          {evaluabilityNotice.kind === 'unknown' ? (
            <div className="mt-1">{t('pages.activation.evaluability.unknownBody')}</div>
          ) : (
            <>
              <div className="mt-1">
                {t('pages.activation.evaluability.reasonLabel')}: {t(evaluabilityNotice.reasonKey, { code: evaluabilityNotice.rawCode })}
              </div>
              <div className="mt-1">
                {t('pages.activation.evaluability.nextLabel')}: {t(evaluabilityNotice.nextActionKey)}
              </div>
            </>
          )}
        </div>
      )}
      {record.legacyDecisionUnknown && <div className="mt-3 border-l-2 border-amber px-3 text-[12px] text-amber">{t('pages.activation.legacyUnknown', { due: record.ownerReviewDueAt ? formatDate(record.ownerReviewDueAt, i18n.language, DATETIME_OPTS) : t('pages.activation.sevenDays') })}</div>}
      {/* 5B-D: per-row server degradation (e.g. orphaned artifact_id). The
          server always computed this; before 5B the browser whitelist dropped
          the field, so the row rendered as if it were healthy. */}
      {record.warning !== undefined && (
        <div
          role="alert"
          className="mt-3 border-l-2 border-danger px-3 text-[12px] leading-relaxed text-danger"
          data-testid={`activation-warning-${record.activationId}`}
        >
          {record.warning}
        </div>
      )}
      <div className="text-ink-3 text-body leading-relaxed space-y-1">
        {/* PD_PROMPT_CAPACITY_V1 R-A3: 当前宿主下的注入状态（正面单条证据）。
            超长/窗口排除/路由未确认各自说明原因；不渲染任何"遵守次数"——
            没有实际日志 ≠ 零次遵守（AC-12 边界）。 */}
        {record.promptInjection !== undefined && (
          <div
            className="mt-2 flex items-center gap-2"
            data-testid={`activation-injection-${record.activationId}`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                record.promptInjection.status === "injectable"
                  ? "bg-gov"
                  : record.promptInjection.status === "window_excluded" || record.promptInjection.status === "model_dependent"
                    ? "bg-amber"
                    : "bg-danger"
              }`}
              aria-hidden="true"
            />
            <span className="sr-only">{t("pages.activation.injectionLabel", { defaultValue: "提醒状态" })}</span>
            <span
              className={`text-caption leading-relaxed ${
                record.promptInjection.status === "injectable"
                  ? "text-ink-3"
                  : record.promptInjection.status === "window_excluded" || record.promptInjection.status === "model_dependent"
                    ? "text-amber font-medium"
                    : "text-danger font-medium"
              }`}
            >
              {record.promptInjection.status === "injectable" &&
                t("pages.activation.injectionInjectable", {
                  defaultValue: "可注入（当前窗口内，{{cost}}/{{budget}} 字符）",
                  cost: record.promptInjection.costChars ?? 0,
                  budget: record.promptInjection.budget ?? 0,
                })}
              {record.promptInjection.status === "window_excluded" &&
                (productionRotation === "rotates"
                  ? t("pages.activation.injectionWindowRotates", {
                      defaultValue: "本轮未入窗口：单条可装入（{{cost}}/{{budget}} 字符）；该宿主支持公平轮转，轮次记录持续成功时后续轮次会轮到（预测，降级轮不前进）",
                      cost: record.promptInjection.costChars ?? 0,
                      budget: record.promptInjection.budget ?? 0,
                    })
                  : productionRotation === "does_not_rotate"
                    ? t("pages.activation.injectionWindowFifo", {
                        defaultValue: "本轮未入窗口：单条可装入（{{cost}}/{{budget}} 字符），当前路由不轮转，需腾出容量才会注入",
                        cost: record.promptInjection.costChars ?? 0,
                        budget: record.promptInjection.budget ?? 0,
                      })
                    // Final review P1-1/P1-3: an unbound multi-host workspace
                    // must NOT be described as FIFO — say no single conclusion
                    // exists and point at the per-host facts.
                    : t("pages.activation.injectionWindowRotationUnknown", {
                        defaultValue: "本轮未入窗口：单条可装入（{{cost}}/{{budget}} 字符）；工作区绑定多个宿主，无法归属单一轮转事实——OpenClaw 会按轮次轮到，Codex/WorkBuddy 需腾出容量",
                        cost: record.promptInjection.costChars ?? 0,
                        budget: record.promptInjection.budget ?? 0,
                      }))}
              {record.promptInjection.status === "oversized" &&
                t("pages.activation.injectionOversized", {
                  defaultValue: "超长不可注入：单条已 {{cost}} 字符 > 上限 {{budget}} 字符，轮转也救不了——需精简正文",
                  cost: record.promptInjection.costChars ?? 0,
                  budget: record.promptInjection.budget ?? 0,
                })}
              {record.promptInjection.status === "model_dependent" &&
                t("pages.activation.injectionModelDependent", {
                  defaultValue: "取决于模型上下文：单条 {{cost}} 字符在最小预算内装不下、但在支持上限内——较小上下文模型会排除它，较大模型可注入",
                  cost: record.promptInjection.costChars ?? 0,
                })}
              {record.promptInjection.status === "resolution_failed" &&
                t("pages.activation.injectionResolutionFailed", {
                  defaultValue: "无法判定：{{reason}}",
                  reason: record.promptInjection.reason ?? "unknown",
                })}
              {record.promptInjection.status === "route_unconfirmed" && (
                <>
                  {t("pages.activation.injectionRouteUnconfirmed", {
                    defaultValue: "当前宿主容量未确认：OpenClaw {{oc}} / Codex {{cx}} / WorkBuddy {{wb}}",
                    oc: tierFitLabel(t, record.promptInjection.perHostFits?.find((f) => f.hostKind === "openclaw")?.tierFit),
                    cx: tierFitLabel(t, record.promptInjection.perHostFits?.find((f) => f.hostKind === "codex")?.tierFit),
                    wb: tierFitLabel(t, record.promptInjection.perHostFits?.find((f) => f.hostKind === "workbuddy")?.tierFit),
                  })}
                  {record.promptInjection.reason !== undefined && (
                    <span className="block text-ink-4 text-caption">{record.promptInjection.reason}</span>
                  )}
                </>
              )}
            </span>
          </div>
        )}

        {/* PD_PROMPT_CAPACITY_V1 R-B3: 修改为可注入版本——创建新工件版本并进入
            正常审批队列；批准后由替换事务原子换版（旧版本停用、账本一致）。 */}
        {canProposeRevision && (
          <div className="mt-2.5" data-testid={`activation-revision-${record.activationId}`}>
            {!showRevisionInput && revisionResult === null && (
              <button
                type="button"
                onClick={() => { setShowRevisionInput(true); setRevisionText(""); }}
                data-testid={`activation-revision-open-${record.activationId}`}
                className={`inline-flex min-h-11 items-center rounded-[6px] border px-3.5 py-1.5 text-caption font-medium transition-colors ${
                  record.promptInjection?.status === "oversized" || record.promptInjection?.status === "model_dependent"
                    ? "border-amber/40 bg-amber/10 text-amber hover:bg-amber/15"
                    : "border-line bg-surface text-ink-2 hover:border-line-2 hover:text-ink"
                }`}
              >
                {t("pages.activation.revisionOpen")}
              </button>
            )}
            {showRevisionInput && (
              <div className="rounded-[3px] border border-line bg-surface/60 p-2">
                <textarea
                  value={revisionText}
                  aria-label={t("pages.activation.revisionOpen")}
                  disabled={revisionSubmitting}
                  onChange={(e) => setRevisionText(e.target.value)}
                  rows={3}
                  className="w-full rounded-[2px] border border-line bg-panel px-2 py-1 text-caption"
                  placeholder={t("pages.activation.revisionPlaceholder")}
                  data-testid={`activation-revision-input-${record.activationId}`}
                />
                <div className="mt-1 flex gap-2">
                  <Button variant="ghost" size="sm" onClick={handleProposeRevision} disabled={revisionSubmitting || revisionText.trim().length === 0} data-testid={`activation-revision-submit-${record.activationId}`}>
                    {revisionSubmitting ? t("common.loading") + "…" : t("pages.activation.revisionSubmit", { defaultValue: "创建待审批的新版本" })}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={revisionSubmitting} onClick={() => setShowRevisionInput(false)}>
                    {t("common.cancel", { defaultValue: "取消" })}
                  </Button>
                </div>
              </div>
            )}
            {revisionResult !== null && (
              <div role="status" className="rounded-[4px] border border-gov/40 bg-gov/5 p-4 text-body leading-relaxed" data-testid={`activation-revision-result-${record.activationId}`}>
                <p>
                  {t(revisionResult.alreadyPending
                    ? "pages.activation.revisionAlreadyPending"
                    : "pages.activation.revisionResultNote")}
                </p>
                {revisionResult.alreadyPending && revisionText && (
                  <blockquote className="mt-3 whitespace-pre-wrap break-words border-l-2 border-line pl-4 text-ink-2" data-testid="revision-unsaved-text">
                    {revisionText}
                  </blockquote>
                )}
                {typeof revisionResult.oldStatement === "string" && revisionResult.oldStatement.length > 0 && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-ink-3">{t("pages.activation.revisionDiff", { defaultValue: "查看正文差异" })}</summary>
                    <dl className="mt-3 space-y-3 leading-relaxed">
                      <div><dt className="text-caption text-gov">{t("pages.reflection.previousWording")}</dt>
                        <dd className="whitespace-pre-wrap break-words text-ink-2">{revisionResult.oldStatement}</dd></div>
                      <div><dt className="text-caption text-gov">{t("pages.reflection.newWording")}</dt>
                        <dd className="whitespace-pre-wrap break-words text-ink">{revisionResult.newStatement}</dd></div>
                    </dl>
                  </details>
                )}
                <Link to={pendingRevision ?? "/workbench"} className="mt-1 inline-flex min-h-11 items-center text-body text-gov hover:underline" data-testid={`activation-revision-goto-approve-${record.activationId}`}>
                  {t(pendingRevision ? "pages.activation.revisionGoApprove" : "pages.reflection.workbench")}
                </Link>
              </div>
            )}
          </div>
        )}
        {record.channel !== 'code_tool_hook' && receiptCount !== undefined && (
          <p className="mt-2 text-body text-ink-2" data-testid={`activation-receipts-${record.activationId}`}>
            {promptVersion && t("pages.activation.principleTotals")}
            {receiptCount?.effectCount
              ? t("pages.activation.observedEffects", { count: receiptCount.effectCount })
              : t("pages.activation.noObservedEffects")}
            {receiptCount?.presenceCount ? ` ${t("pages.activation.observedPresence", { count: receiptCount.presenceCount })}` : null}
          </p>
        )}
      </div>

      {/* Disable / Rollback action (only for active, reversible channels) */}
      {record.status === "active" && reversible && (
        <div className="mt-4">
          {!showConfirm ? (
            <button
              onClick={() => setShowConfirm(true)}
              disabled={disabling}
              className="inline-flex items-center border border-line bg-surface text-ink rounded-[3px] px-[14px] py-[6px] text-caption hover:border-line-2 transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
              data-testid={`disable-btn-${record.activationId}`}
            >
              {t("pages.activation.disableAction")}
            </button>
          ) : (
            <div
              className="flex items-center gap-3 px-[14px] py-[10px] bg-surface border border-amber/25 rounded-[4px]"
              role="alert"
              data-testid={`confirm-bar-${record.activationId}`}
            >
              <span className="text-ink-2 text-body flex-1">
                {t("pages.activation.confirmDisable")}
              </span>
              <button
                onClick={() => {
                  onDisable(record);
                  setShowConfirm(false);
                }}
                disabled={disabling}
                className="inline-flex items-center border border-danger/40 text-danger bg-surface rounded-[3px] px-[14px] py-[6px] text-caption hover:bg-danger/5 transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
                data-testid={`confirm-disable-${record.activationId}`}
              >
                {disabling ? t("pages.activation.disabling") : t("common.confirm")}
              </button>
              <button
                onClick={() => setShowConfirm(false)}
                className="inline-flex items-center border border-line bg-surface text-ink rounded-[3px] px-[14px] py-[6px] text-caption hover:border-line-2 transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
              >
                {t("common.cancel")}
              </button>
            </div>
          )}
        </div>
      )}
      {record.channel === 'code_tool_hook' && record.status === 'active'
        ? <RuleCodeOwnerPanel record={record} onChanged={onChanged} runtimeBasis={runtimeBasis} pageHandlesPause={pageHandlesPause} />
        : <RuntimeDetails>{runtimeBasis}</RuntimeDetails>}
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          className="text-caption text-ink-4 hover:text-ink-2 transition-colors focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
          data-testid={`activation-feedback-${record.activationId}`}
          onClick={() => {
            const params = new URLSearchParams({
              source: "activation_page",
              activationId: record.activationId,
            });
            if (record.principleId) {
              params.set("principleId", record.principleId);
            }
            navigate(`/report-problem?${params.toString()}`);
          }}
        >
          {t("pages.reportProblem.entryFeedback")}
        </button>
      </div>
    </article>
  );
}

// ── Main page component ──────────────────────────────────────────────────────

/**
 * F.5 capability boundary: always visible, including the degraded cases. The
 * declaration is what tells the Owner the counts are retention-bounded and may
 * include agent self-reports; hiding it exactly when evidence is incomplete
 * would leave the strongest claim standing without its boundary.
 */
function CapabilityBoundaryDeclaration() {
  const { t } = useTranslation();
  return (
    <p
      className="mt-2 text-caption text-ink-3 leading-relaxed max-w-prose"
      role="note"
      aria-label={t("pages.activation.boundaryLabel")}
    >
      {t("pages.activation.boundaryText")}
    </p>
  );
}

type LoadingState = "loading" | "loaded" | "error";

/**
 * ActivationHeader — the ONE page header for every read state.
 *
 * Loading, failure and success must not swap the page into a differently
 * shaped surface, so all three branches render this header. The slim copy is
 * the layout this PR restores (no summary line, no second hero block).
 */
function ActivationHeader({ t }: { t: (key: string) => string }) {
  return (
    <>
      <h1 className="text-display font-semibold tracking-tight text-ink mb-2">
        {t("pages.activation.title")}
      </h1>
      <p className="text-ink-3 text-[14px] max-w-[760px] leading-relaxed mb-7">
        {t("pages.activation.subtitle")}
      </p>
    </>
  );
}

function GlobalPausePanel({ state, hasLiveRules, reload }: {
  state: ActivationsData['globalPause'];
  hasLiveRules: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [note, setNote] = useState('');
  if (!state || (state.status === 'clear' && !(state.canPause && hasLiveRules))) return null;
  const release = state.status === 'paused' ? state.release : null;
  const canPause = state.status !== 'paused' && state.canPause && hasLiveRules;

  const submit = async () => {
    if (phase !== 'idle' || (!release && !canPause)) return;
    setPhase('busy');
    try {
      const result = release
        ? await releaseRuleCodePause(release.pauseId, {
          idempotencyKey: `release-${crypto.randomUUID()}`, reasonCode: 'owner_releases_global_latch',
          expectedVersion: release.version, note,
        })
        : await pauseAllRuleCode({ idempotencyKey: `pause-${crypto.randomUUID()}`, reasonCode: 'owner_emergency_pause' });
      if (!result.success || (release
        ? result.data.status !== 'released' || result.data.pauseId !== release.pauseId || result.data.version !== release.version + 1
        : result.data.status !== 'paused')) {
        setPhase('failed');
        return;
      }
      toast.success(t(release ? 'pages.activation.globalPauseReleased' : 'pages.activation.pauseAllSucceeded'));
      await reload();
      setPhase('idle');
      setNote('');
    } catch {
      setPhase('failed');
    }
  };

  if (phase === 'failed') {
    return <div role="alert" className="my-4 flex flex-wrap items-center justify-between gap-3 border-l-2 border-amber bg-surface/60 px-4 py-3 text-body text-ink">
      <p>{t('pages.activation.pauseReadAgain')}</p>
      <Button variant="outline" data-testid="activation-pause-reload" onClick={() => void reload().then(() => setPhase('idle'))}>{t('pages.activation.pauseReload')}</Button>
    </div>;
  }
  return <div className="my-4 space-y-3">
    {state.status === 'paused' ? (
      <div className="flex flex-wrap items-center justify-between gap-3 border-l-2 border-amber bg-surface/60 px-4 py-3" data-testid="activation-global-paused">
        <div>
          <p role="status" className="text-body font-medium text-ink">{t('pages.activation.globalPauseActive')}</p>
          {release ? (
            <details className="mt-1 text-body text-ink-3">
              <summary className="cursor-pointer text-gov">{t('pages.activation.pauseNote')}</summary>
              <input aria-label={t('pages.activation.pauseNote')} disabled={phase === 'busy'} value={note}
                onChange={event => setNote(event.target.value)} className="mt-2 w-full rounded border border-line bg-panel px-3 py-2 text-ink" />
            </details>
          ) : <p className="mt-1 text-body text-ink-3">{t('pages.activation.pauseOwnerRequired')}</p>}
        </div>
        {release && <Button disabled={phase === 'busy'} variant="outline" data-testid="activation-release-global"
          className="h-auto max-w-full whitespace-normal py-2" onClick={() => void submit()}>{t('pages.activation.releaseGlobalPause')}</Button>}
      </div>
    ) : state.status === 'unknown' && (
      <div role="status" className="flex flex-wrap items-center gap-3 text-body text-ink-3">
        <span>{t('pages.activation.pauseUnknown')}</span>
        <Button variant="outline" disabled={phase === 'busy'} onClick={() => void reload()}>{t('pages.activation.pauseReload')}</Button>
      </div>
    )}
    {canPause && <div className="flex justify-end"><Button disabled={phase === 'busy'} variant="destructive"
      data-testid="activation-pause-all" onClick={() => void submit()}>{t('pages.activation.pauseAll')}</Button></div>}
  </div>;
}

export function ActivationPage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  // ?activationId= or ?ruleLineageId= deep link (治理焦点 RuleCode 决策卡直达 / 决策链关联规则跳转):
  // once the list has loaded, scroll the linked card into view and pulse a theme-token ring
  // around it. Unknown id → plain landing (the list itself stays the truth).
  const deepLinkActivationId = searchParams.get("activationId");
  const deepLinkRuleLineageId = searchParams.get("ruleLineageId");
  const requestEpoch = useRef(0);
  const [library, setLibrary] = useState<OwnerDecisionLibraryData["entries"]>({});
  const [activationsData, setActivationsData] = useState<ActivationsData | null>(null);
  const [lifecycleCache, setLifecycleCache] = useState<Record<string, LifecycleMetricsData | null>>({});
  const [receiptCounts, setReceiptCounts] = useState<Record<string, ReceiptCountEntryData> | null>(null);
  const [receiptDegraded, setReceiptDegraded] = useState<{ reason: string; nextAction?: string } | null>(null);
  // PRI-590: page-level coverage disclosure for the receipt counts.
  const [receiptCoverage, setReceiptCoverage] = useState<ReceiptEvidenceCoverageData | null>(null);
  // PRI-594: unknown is never presented as a trustworthy zero — when the ledger
  // is malformed the per-card count rows are omitted and the page-level
  // coverage block carries the "requires recovery" verdict instead.
  const receiptCountsUntrustworthy = receiptCoverage !== null && receiptCoverage.validationStatus === "malformed";
  const [loadingState, setLoadingState] = useState<LoadingState>("loading");
  const policyRead = useRulePolicyOverview(loadingState === "loaded");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [disablingIds, setDisablingIds] = useState<Set<string>>(new Set());
  const [degradedNote, setDegradedNote] = useState<string | null>(null);
  const [activeFilter, setActiveFilter] = useState<"all" | "attention">("all");
  const [searchQuery, setSearchQuery] = useState("");

  const loadReceipts = useCallback(async (epoch: number) => {
    // PRI-533: per-principle receipt counts for the activation cards.
    // Counts are supplementary evidence — a degraded/failed counts API never
    // blocks the page; the cards omit the row and the page surfaces the
    // degraded reason once (ERR-002: no silent fallback).
    try {
      const rResult = await fetchReceiptCounts();
      if (epoch !== requestEpoch.current) return;
      if (!rResult.success) {
        setReceiptDegraded({
          reason: rResult.error,
          ...(rResult.nextAction === undefined ? {} : { nextAction: rResult.nextAction }),
        });
      } else if (rResult.data.status === "ok") {
        const byId: Record<string, ReceiptCountEntryData> = {};
        for (const entry of rResult.data.counts) {
          byId[entry.principleId] = entry;
        }
        setReceiptCounts(byId);
        setReceiptCoverage(rResult.data.coverage);
      } else {
        setReceiptDegraded({
          reason: rResult.data.reason ?? "unknown",
          ...(rResult.data.nextAction === undefined ? {} : { nextAction: rResult.data.nextAction }),
        });
        // Degraded responses still carry coverage — it names the state
        // (disabled vs unavailable) for the localized headline.
        setReceiptCoverage(rResult.data.coverage);
      }
    } catch (err) {
      // EP-03: counts are optional — degrade with reason, never block the page.
      if (epoch !== requestEpoch.current) return;
      setReceiptDegraded({ reason: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  const loadData = useCallback(async () => {
    setLoadingState("loading");
    setErrorMessage(null);
    setDegradedNote(null);
    const epoch = ++requestEpoch.current;
    setLibrary({});
    setReceiptCounts(null);
    setReceiptDegraded(null);
    setReceiptCoverage(null);
    setLifecycleCache({});

    const result = await fetchAllActivations(undefined, 'reviewed-prompts');
    if (epoch !== requestEpoch.current) return;

    if (!result.success) {
      setLoadingState("error");
      setErrorMessage(result.error);
      return;
    }

    const validated = validateActivations(result.data);
    if (validated === null) {
      setLoadingState("error");
      setErrorMessage("Activation data has unexpected shape");
      return;
    }

    setActivationsData(validated);
    if (validated.reason) {
      setDegradedNote(validated.reason);
    }

    setLoadingState("loaded");
    void loadReceipts(epoch);
    // Readable titles are supplementary and must not delay the stop controls.
    void fetchOwnerDecisionLibrary().then((titles) => {
      if (titles.success && epoch === requestEpoch.current) setLibrary(titles.data.entries);
    });

    // Pre-fetch lifecycle metrics for active principles with rules
    // (only for principles that are active, to populate the expandable section)
    const activePrinciples = new Set(
      validated.activations
        .filter((a) => a.status === "active")
        .map((a) => a.principleId)
    );
    const newCache: Record<string, LifecycleMetricsData | null> = {};
    void Promise.all(
      Array.from(activePrinciples).map(async (principleId) => {
        try {
          const lifecycleResult = await fetchLifecycleMetrics(principleId);
          if (lifecycleResult.success) {
            const validatedMetrics = validateLifecycleMetricsData(lifecycleResult.data);
            newCache[principleId] = validatedMetrics;
          } else {
            newCache[principleId] = null;
          }
        } catch {
          // EP-03: graceful degradation — lifecycle metrics are optional
          // Individual principle failure must not block the entire page
          newCache[principleId] = null;
        }
      })
    ).then(() => {
      if (epoch === requestEpoch.current) setLifecycleCache(newCache);
    });
  }, [loadReceipts]);

  useEffect(() => {
    void loadData();
    return () => { requestEpoch.current++; };
  }, [loadData]);

  // Deep link (?activationId= or ?ruleLineageId=): scroll the linked activation
  // card into view and pulse a theme-token ring for a few seconds. Runs once
  // the list has actually rendered; a card that is not on the page degrades to
  // a plain landing (rc-9 — no fabricated focus). The URL param is untrusted
  // (rc-1): CSS.escape (unquoted attribute selector) keeps a crafted id from
  // breaking the selector.
  const resolvedDeepLinkActivationId = deepLinkActivationId
    ?? (deepLinkRuleLineageId === null
      ? null
      : (policyRead.overview?.lineages.find((lineage) => lineage.ruleLineageId === deepLinkRuleLineageId)?.activationId ?? null));
  useEffect(() => {
    if (loadingState !== "loaded") return;
    if (deepLinkActivationId !== null || deepLinkRuleLineageId !== null) {
      setActiveFilter("all");
      setSearchQuery("");
    }
  }, [deepLinkActivationId, deepLinkRuleLineageId, loadingState]);

  useEffect(() => {
    if (resolvedDeepLinkActivationId === null || loadingState !== "loaded") return;
    const card = document.querySelector(
      `[data-testid=${CSS.escape(`activation-card-${resolvedDeepLinkActivationId}`)}]`,
    );
    if (card === null) return;
    card.scrollIntoView({ block: "center" });
    const HIGHLIGHT_CLASSES = ["ring-2", "ring-gov", "ring-offset-2", "ring-offset-paper"];
    card.classList.add(...HIGHLIGHT_CLASSES);
    const timer = window.setTimeout(() => card.classList.remove(...HIGHLIGHT_CLASSES), 3000);
    return () => {
      window.clearTimeout(timer);
      card.classList.remove(...HIGHLIGHT_CLASSES);
    };
  }, [resolvedDeepLinkActivationId, loadingState]);

  const handleDisable = useCallback(async (record: ActivationRecord) => {
    setDisablingIds((prev) => new Set(prev).add(record.activationId));

    const result = await disableActivation(record.activationId);

    if (result.success) {
      toast.success(t("pages.activation.disableSuccess"), {
        description: t("pages.activation.disableSuccessDescription", { id: record.principleId }),
        duration: 5000,
      });

      // Update local state only on real backend success
      setActivationsData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          activations: prev.activations.map((a) =>
            a.activationId === record.activationId ? { ...a, status: "deactivated" } : a
          ),
        };
      });
    } else {
      // EP-03: failure surfaces reason + nextAction
      toast.error(t("pages.activation.disableFailed"), {
        description: result.error,
        duration: 8000,
      });
      if (result.nextAction) {
        toast.info(result.nextAction, { duration: 8000 });
      }
    }

    setDisablingIds((prev) => {
      const next = new Set(prev);
      next.delete(record.activationId);
      return next;
    });
  }, [t]);

  // ── Loading state ────────────────────────────────────────────────────────
  if (loadingState === "loading") {
    return (
      <PageShell width="table">
        <ActivationHeader t={t} />
        <PageLoading cardCount={4} label={t("common.loading")} />
      </PageShell>
    );
  }

  // ── Error state (ERR-002: degradation with reason) ───────────────────────
  if (loadingState === "error") {
    // Same shell and same header as the loaded state: a failed read must not
    // swap the page into a different-looking surface.
    return (
      <PageShell width="table">
        <ActivationHeader t={t} />
        <div className="mt-6">
          <StatePanel
            kind="unreachable"
            title={t("pages.activation.loadError")}
            body={describeApiError(errorMessage).text}
            technical={describeApiError(errorMessage).technical ?? undefined}
            action={{ label: t("common.retry"), onClick: () => { void loadData(); } }}
            testId="activation-error-state"
          />
        </div>
      </PageShell>
    );
  }

  // ── Loaded state ─────────────────────────────────────────────────────────
  const activations = activationsData?.activations ?? [];
  const activeActivations = activations.filter((a) => a.status === "active");
  const pendingRuleCode = activeActivations.filter(record => record.action === 'code_tool_hook_shadow_activate' && record.enforcement !== 'safety_isolated');
  const safetyAlerts = activeActivations.filter(record => record.channel === 'code_tool_hook' && record.enforcement === 'safety_isolated');
  const ordinaryActive = activeActivations.filter(record => !pendingRuleCode.includes(record) && !safetyAlerts.includes(record));
  const inactiveActivations = activations.filter((a) => a.status === "inactive" || a.status === "deactivated");
  const neverActivatedCount = activations.filter((a) => a.activatedAt === null).length;
  const principleFor = (id: string) => Object.hasOwn(library, id) ? library[id] : undefined;
  // One disclosure, still page-level. Incomplete data needs attention before deciding.
  const receiptCoverageBlock = receiptCounts !== null && receiptCoverage !== null && (
    <div className="mt-4 bg-surface/60 border-l-2 border-line px-3 py-2" data-testid="receipt-counts-coverage">
      <ReceiptCoverageDisclosure coverage={receiptCoverage} />
    </div>
  );
  const receiptCoverageNeedsAttention = receiptCoverage !== null && receiptCoverage.validationStatus !== "valid";

  const ATTENTION_INJECTION_STATUSES = new Set([
    "oversized",
    "model_dependent",
    "resolution_failed",
    "route_unconfirmed",
    "window_excluded",
  ]);
  const recordNeedsAttention = (record: ActivationRecord): boolean => (
    record.warning !== undefined
    || record.legacyDecisionUnknown === true
    || ATTENTION_INJECTION_STATUSES.has(record.promptInjection?.status ?? "")
    || projectEvaluabilityNotice(record.evaluability, record.action).kind !== "none"
  );
  const needsAttentionRecords = ordinaryActive.filter(recordNeedsAttention);
  const needsAttentionCount = needsAttentionRecords.length;
  const effectiveFilter = needsAttentionCount > 0 ? activeFilter : "all";
  const showSearchInput = ordinaryActive.length >= 4 || searchQuery.length > 0;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const effectiveQuery = showSearchInput ? normalizedQuery : "";
  const visibleOrdinaryActive = ordinaryActive.filter((record) => {
    if (effectiveFilter === "attention" && !recordNeedsAttention(record)) return false;
    if (!effectiveQuery) return true;
    const entry = principleFor(record.principleId);
    const haystack = [
      record.principleId,
      record.reviewedPromptPreview ?? "",
      entry?.learnedPrinciple.status === "known" ? entry.learnedPrinciple.text : "",
    ].join(" ").toLowerCase();
    return haystack.includes(effectiveQuery);
  });

  const liveCount = ordinaryActive.length;
  const pendingCount = pendingRuleCode.length;
  const alertCount = safetyAlerts.length;
  const showHealthyEnforcement = activationsData?.enforcement?.state === 'healthy'
    && policyRead.overview !== null && !policyRead.refreshing && !policyRead.activePolicyUnavailable
    && (!activationsData?.globalPause || activationsData.globalPause.status === 'clear');

  return (
    <PageShell width="table">
      <div className="max-w-[880px]">
      <ActivationHeader t={t} />

      {/* Quiet at-a-glance status bar */}
      {(showHealthyEnforcement || alertCount > 0 || pendingCount > 0 || liveCount > 0) && (
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-line py-2.5 text-caption tabular-nums" data-testid="activation-status-strip">
          {showHealthyEnforcement && <EnforcementStatusPanel enforcement={activationsData?.enforcement} />}
          {alertCount > 0 && (
            <a href="#section-safety-alerts" className="inline-flex items-center gap-1.5 font-medium text-danger hover:underline">
              <span className="h-1.5 w-1.5 rounded-full bg-danger" aria-hidden="true" />
              {t("pages.activation.summaryAlerts", { count: alertCount })}
            </a>
          )}
          {pendingCount > 0 && (
            <a href="#section-pending-rulecode" className="inline-flex items-center gap-1.5 font-medium text-amber hover:underline">
              <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden="true" />
              {t("pages.activation.summaryPending", { count: pendingCount })}
            </a>
          )}
          {needsAttentionCount > 0 && (
            <a
              href="#section-active"
              onClick={() => setActiveFilter("attention")}
              className="inline-flex items-center gap-1.5 font-medium text-amber hover:underline"
              data-testid="activation-summary-attention"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden="true" />
              {t("pages.activation.summaryNeedsAttention", { count: needsAttentionCount })}
            </a>
          )}
          {liveCount > 0 && (
            <a
              href="#section-active"
              onClick={() => setActiveFilter("all")}
              className="inline-flex items-center gap-1.5 text-ink-2 hover:text-ink hover:underline"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-gov" aria-hidden="true" />
              {t("pages.activation.summaryLive", { count: liveCount })}
            </a>
          )}
        </div>
      )}

      <GlobalPausePanel state={activationsData?.globalPause} reload={loadData}
        hasLiveRules={activeActivations.some(record => record.action === 'code_tool_hook_live_activate')} />

      {/* PRI-1210: Non-healthy RuleHost enforcement state (degraded / unknown) */}
      {activationsData?.enforcement?.state !== 'healthy' &&
        <EnforcementStatusPanel enforcement={activationsData?.enforcement} />}
      {policyRead.activePolicyUnavailable && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-l-2 border-amber bg-surface/60 px-3 py-2 text-body"
          role="alert" data-testid="active-policy-unavailable">
          <p className="text-ink">{t("pages.rulePolicy.activeStatusUnavailable")}</p>
          <Button variant="outline" size="sm" disabled={policyRead.refreshing} onClick={() => void policyRead.load()}>{t("common.retry")}</Button>
        </div>
      )}

      {/* Capability boundary declaration (F.5) — always visible, quiet */}
      <CapabilityBoundaryDeclaration />

      {/* Degraded note (ERR-002) */}
      {degradedNote && (
        <div className="mt-4 text-ink-3 text-body bg-surface/60 border-l-2 border-amber px-3 py-2">
          {degradedNote}
        </div>
      )}

      {/* PRI-533: receipt counts degraded note (ERR-002 — reason, never silent) */}
      {receiptDegraded && (
        <div
          className="mt-4 text-ink-3 text-body bg-surface/60 border-l-2 border-amber px-3 py-2"
          data-testid="receipt-counts-degraded"
        >
          {receiptCoverage !== null && (
            <span className="block font-medium text-ink-2">{t(getReceiptSourceStatusLabelKey(receiptCoverage.sourceStatus))}</span>
          )}
          {t("pages.activation.receiptsUnavailable", { reason: receiptDegraded.reason })}
          {receiptDegraded.nextAction && (
            <span className="mt-1 block font-mono text-[12px]">{receiptDegraded.nextAction}</span>
          )}
        </div>
      )}

      {receiptCoverageNeedsAttention && receiptCoverageBlock}

      {/* 1. Pending decisions & safety alerts first */}
      {safetyAlerts.length > 0 && (
        <section className="mt-8" aria-labelledby="section-safety-alerts">
          <SectionTitle id="section-safety-alerts">{t('pages.activation.safetyAlerts')}</SectionTitle>
          <p className="mb-3 text-caption text-danger">{t('pages.activation.safetyAlertsDescription')}</p>
          <div className="space-y-4">
            {safetyAlerts.map(record => (
              <ActivationFactCard pageHandlesPause key={record.activationId} record={record} principle={principleFor(record.principleId)} lifecycleData={lifecycleCache[record.principleId]} receiptCount={undefined} onDisable={handleDisable} disabling={disablingIds.has(record.activationId)} onChanged={() => void loadData()} productionRotation={activationsData?.promptInjectionRoute?.productionRotation} />
            ))}
          </div>
        </section>
      )}
      {pendingRuleCode.length > 0 && (
        <section className="mt-8" aria-labelledby="section-pending-rulecode">
          <SectionTitle id="section-pending-rulecode">{t('pages.activation.pendingRules')}</SectionTitle>
          <p className="mb-3 text-caption text-ink-3">{t('pages.activation.pendingRulesDescription')}</p>
          <div className="space-y-4">
            {pendingRuleCode.map(record => (
              <ActivationFactCard pageHandlesPause key={record.activationId} record={record} principle={principleFor(record.principleId)} lifecycleData={lifecycleCache[record.principleId]} receiptCount={undefined} onDisable={handleDisable} disabling={disablingIds.has(record.activationId)} onChanged={() => void loadData()} productionRotation={activationsData?.promptInjectionRoute?.productionRotation} />
            ))}
          </div>
        </section>
      )}

      {/* 2. Primary human-readable rule overview (promoted above legacy lists) */}
      <RuleOverview decisionBasisSummary={policyRead.overview?.decisionBasisSummary} />

      {!receiptCoverageNeedsAttention && receiptCoverageBlock}

      {/* 3. Ordinary active activations (prompt / archive / etc.) */}
      <section className="mt-8" aria-labelledby="section-active">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionTitle id="section-active">
            {t("pages.activation.sectionActive")}
          </SectionTitle>
          {showSearchInput && (
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t("pages.activation.searchPlaceholder", { defaultValue: "搜索规矩..." })}
              aria-label={t("pages.activation.searchPlaceholder", { defaultValue: "搜索规矩..." })}
              data-testid="activation-search-input"
              className="w-full sm:w-52 rounded-[8px] border border-line bg-panel px-3 py-1.5 text-caption text-ink placeholder:text-ink-4 focus:border-gov focus:outline-none"
            />
          )}
        </div>

        {ordinaryActive.length > 0 && needsAttentionCount > 0 && (
          <div
            className="mt-3 flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t("pages.activation.filterLabel", { defaultValue: "筛选规矩" })}
            data-testid="activation-filter-bar"
          >
            <button
              type="button"
              onClick={() => setActiveFilter("all")}
              aria-pressed={effectiveFilter === "all"}
              data-testid="activation-filter-all"
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption font-medium transition-colors ${
                effectiveFilter === "all"
                  ? "border-ink bg-ink text-panel"
                  : "border-line bg-panel text-ink-2 hover:border-line-2 hover:text-ink"
              }`}
            >
              <span>{t("pages.activation.filterAll", { defaultValue: "全部生效" })}</span>
              <span className="opacity-75">{ordinaryActive.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveFilter("attention")}
              aria-pressed={effectiveFilter === "attention"}
              data-testid="activation-filter-attention"
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption font-medium transition-colors ${
                effectiveFilter === "attention"
                  ? "border-amber bg-amber/15 text-amber"
                  : "border-line bg-panel text-ink-2 hover:border-amber/40 hover:text-amber"
              }`}
            >
              <span>{t("pages.activation.filterNeedsAttention", { defaultValue: "需要处理" })}</span>
              <span>{needsAttentionCount}</span>
            </button>
          </div>
        )}

        {ordinaryActive.length > 0 ? (
          visibleOrdinaryActive.length > 0 ? (
            <div className="mt-3 space-y-3.5">
              {visibleOrdinaryActive.map((record) => (
                <ActivationFactCard
                  pageHandlesPause
                  key={record.activationId}
                  record={record}
                  principle={principleFor(record.principleId)}
                  lifecycleData={lifecycleCache[record.principleId]}
                  receiptCount={receiptCounts !== null && !receiptCountsUntrustworthy ? (Object.hasOwn(receiptCounts, record.principleId) ? receiptCounts[record.principleId] : null) : undefined}
                  onDisable={handleDisable}
                  disabling={disablingIds.has(record.activationId)}
                  onChanged={() => void loadData()}
                  productionRotation={activationsData?.promptInjectionRoute?.productionRotation}
                />
              ))}
            </div>
          ) : (
            <div className="mt-4 flex flex-wrap items-center gap-3 text-caption text-ink-3" data-testid="activation-filtered-empty">
              <p>{t("pages.activation.emptyFiltered", { defaultValue: "当前筛选下没有匹配的规矩。" })}</p>
              <Button
                variant="outline"
                size="sm"
                data-testid="activation-reset-filters"
                onClick={() => { setActiveFilter("all"); setSearchQuery(""); }}
              >
                {t("pages.activation.resetFilters", { defaultValue: "清除筛选" })}
              </Button>
            </div>
          )
        ) : (
          <div className="text-ink-3 text-body leading-relaxed py-2">
            <p>{t("pages.activation.emptyActive")}</p>
            {pendingRuleCode.length === 0 && safetyAlerts.length === 0 && (
              <Link
                to="/focus"
                className="mt-2 inline-block text-body text-gov underline underline-offset-4"
                data-testid="activation-empty-goto-today"
              >
                {t("pages.activation.emptyActiveGotoToday")}
              </Link>
            )}
          </div>
        )}
      </section>

      {/* 4. Collapsed archive for inactive & never-activated records */}
      {(inactiveActivations.length > 0 || neverActivatedCount > 0) && (
        <details className="group mt-8 rounded-[8px] border border-line bg-panel/60 px-4 py-3">
          <summary className="flex cursor-pointer list-none items-center justify-between text-body font-medium text-ink-2 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
            <span>{t("pages.activation.archiveSummary", { count: inactiveActivations.length + neverActivatedCount })}</span>
            <span className="text-caption text-ink-4 transition-transform group-open:rotate-90" aria-hidden="true">▸</span>
          </summary>
          {inactiveActivations.length > 0 && (
            <section className="mt-4" aria-labelledby="section-inactive">
              <SectionTitle id="section-inactive">
                {t("pages.activation.sectionInactive")}
              </SectionTitle>
              <div className="space-y-3.5">
                {inactiveActivations.map((record) => (
                  <ActivationFactCard
                    pageHandlesPause
                    key={record.activationId}
                    record={record}
                    principle={principleFor(record.principleId)}
                    lifecycleData={lifecycleCache[record.principleId]}
                    receiptCount={receiptCounts !== null && !receiptCountsUntrustworthy ? (Object.hasOwn(receiptCounts, record.principleId) ? receiptCounts[record.principleId] : null) : undefined}
                    onDisable={handleDisable}
                    disabling={disablingIds.has(record.activationId)}
                    onChanged={() => void loadData()}
                    productionRotation={activationsData?.promptInjectionRoute?.productionRotation}
                  />
                ))}
              </div>
            </section>
          )}
          {neverActivatedCount > 0 && (
            <section className="mt-6" aria-labelledby="section-never-activated">
              <SectionTitle id="section-never-activated">
                {t("pages.activation.sectionNeverActivated")}
              </SectionTitle>
              <div className="space-y-2.5">
                {activations
                  .filter((a) => a.activatedAt === null)
                  .map((record) => (
                    <article
                      key={record.activationId}
                      className="relative pl-[22px] py-[14px] pr-[18px] bg-panel border border-amber/20 border-l-[3px] border-l-amber rounded-[6px]"
                    >
                      <div className="text-ink-2 text-sm leading-relaxed">
                        <span className="font-medium text-ink">{t("pages.activation.neverActivatedCard")}</span>{" "}
                        — {activationActionLabel(record.action, t)} · {getChannelLabel(record.channel, t)}
                      </div>
                      <Link
                        to="/debt"
                        className="inline-flex items-center mt-2 text-gov text-body hover:underline focus-visible:outline-2 focus-visible:outline-gov focus-visible:outline-offset-2"
                      >
                        {t("pages.activation.viewDebt")} →
                      </Link>
                    </article>
                  ))}
              </div>
            </section>
          )}
        </details>
      )}

      {/* 5. Technical governance panel (RuleOverview already promoted above) */}
      <RulePolicyGovernancePanel read={policyRead} showOverview={false} />

      <details className="group mt-6 rounded-[8px] border border-line/60 bg-panel/40 px-4 py-2.5">
        <summary className="flex cursor-pointer list-none items-center justify-between text-caption text-ink-3 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
          <span>{t("pages.activation.diagnostics")}</span>
          <span className="text-caption text-ink-4 transition-transform group-open:rotate-90" aria-hidden="true">▸</span>
        </summary>
        {activeActivations.some((record) => record.channel === "code_tool_hook") && (
          <p className="mt-3 text-caption text-ink-3">{t("pages.activation.circuitConditions")}</p>
        )}
        {/* PRI-1017: the per-row budget figures come from the workspace's most
            recent runtime budget OBSERVATION when one exists — label it as a
            past observation, never as a live confirmation. Absent = the honest
            fixed-fallback projection (with its bounded reason). */}
        {(() => {
          const route = activationsData?.promptInjectionRoute;
          if (route?.status !== "confirmed") return null;
          // The "observed" copy names a source + window. Only a CONFIRMED
          // observation carries those facts; a usable observation can itself
          // be the runtime's fallback (no trusted host capacity), and showing
          // window=0 with a host-window label would be a fabricated claim.
          if (
            route.budgetCapacityStatus === "confirmed"
            && route.budgetObservedAt !== undefined
            && route.budgetContextWindowTokens !== undefined
          ) {
            return (
              <p className="mb-3 text-[12px] text-ink-3" data-testid="activation-budget-observed-note">
                {t("pages.activation.budgetObservedNote", {
                  defaultValue: "注入状态中的预算数字取自最近一次运行时观测（来源 {{source}}，上下文 {{window}} tokens，观测于 {{observedAt}}），并非实时确认值。",
                  source: route.budgetCapacitySource === "pi_catalog_exact"
                    ? t("pages.focus.budgetCapacitySourcePiCatalog", { defaultValue: "模型目录精确匹配" })
                    : route.budgetCapacitySource === "pi_catalog_model_id"
                      ? t("pages.focus.budgetCapacitySourcePiCatalogModelId", { defaultValue: "模型目录同名一致匹配" })
                      : route.budgetCapacitySource === "operator_declared"
                        ? t("pages.focus.budgetCapacitySourceOperatorDeclared", { defaultValue: "工作区配置声明" })
                        : t("pages.focus.budgetCapacitySourceHostWindow", { defaultValue: "宿主有效上下文窗口" }),
                  window: route.budgetContextWindowTokens,
                  observedAt: route.budgetObservedAt,
                })}
              </p>
            );
          }
          if (route.budgetCapacityStatus === "unknown" && route.budgetFallbackReason !== undefined) {
            const observedSuffix = route.budgetObservedAt !== undefined
              // The runtime's own most recent injection ALSO fell back — the
              // reason is that observation's, not a console-only guess.
              ? t("pages.focus.promptBudgetFallbackObservedSuffix", {
                  defaultValue: "；运行时最近一次观测于 {{observedAt}}",
                  observedAt: route.budgetObservedAt,
                })
              : "";
            return (
              <p className="mb-3 text-[12px] text-ink-3" data-testid="activation-budget-fallback-note">
                {t("pages.activation.budgetFallbackNote", {
                  defaultValue: "注入状态按固定回退预算估算（{{reason}}{{observed}}）。",
                  reason: t(`pages.focus.budgetFallbackReason.${route.budgetFallbackReason}`, {
                    defaultValue: route.budgetFallbackReason,
                  }),
                  observed: observedSuffix,
                })}
              </p>
            );
          }
          return null;
        })()}

      </details>
      </div>
    </PageShell>
  );
}
